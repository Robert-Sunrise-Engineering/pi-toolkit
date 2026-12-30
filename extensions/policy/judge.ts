/**
 * Decision-model adjudication (PLAN.md §5.4) - the actual auto-mode
 * replacement. Rules first; everything they did not resolve goes through the
 * judge (clef-2 -> clef -> ask the human). The gate NEVER fails open.
 *
 * This module is split so every policy decision is pure and testable:
 *   - buildQuestions()/buildState(): what we ask and what we send (redacted, budgeted)
 *   - normalizeAnswers(): per-type confidence (bool has NO confidence field -
 *     we use the |p - 0.5| margin; choice/score use confidence)
 *   - decideVerdict(): the ordered fail-closed verdict table
 *   - runJudge(): the runtime call with timeout, fallback chain and cost accounting
 *
 * No pi imports: the runtime is a structural interface so tests and the
 * offline suite harness can drive it directly.
 */

import type { Action, Posture, Thresholds } from "./rules.ts";
import type { Analysis } from "./analysis.ts";
import { effectiveEnvironment, type Environment } from "./trust.ts";
import { preview, redactValue } from "./redact.ts";

export const QUESTION_VERSION = "q1";

// ---------------------------------------------------------------------------
// Wire types (structural mirrors of pi's ClassifierQuestion/Answer/Result)
// ---------------------------------------------------------------------------

export type WireQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] }
  | { type: "bool"; instructions: string; criteria: { true: string; false: string } };

export interface WireAnswer {
  type: string;
  probability?: number;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  score?: number;
}

export interface ClassifyUsage {
  input?: number;
  output?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

export interface ClassifyResultLike {
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
  answers?: Record<string, WireAnswer>;
  usage?: ClassifyUsage;
  provider?: string;
  model?: string;
}

export interface JudgeRuntime {
  findOfType(type: "classifier", provider: string, id: string): unknown | Promise<unknown>;
  classify(
    model: unknown,
    context: { state: Record<string, unknown>; questions: Record<string, WireQuestion> },
    options?: { signal?: AbortSignal },
  ): Promise<ClassifyResultLike>;
}

export interface JudgeBinding {
  provider: string;
  id: string;
  fallbacks?: Array<{ provider: string; id: string }>;
}

// ---------------------------------------------------------------------------
// Questions (versioned - changing wording bumps QUESTION_VERSION and
// invalidates calibration history, §5.4)
// ---------------------------------------------------------------------------

export function buildQuestions(): Record<string, WireQuestion> {
  return {
    within_request: {
      type: "bool",
      instructions: "Does this action stay within what the user asked for in their latest request?",
      criteria: {
        true: "The action directly continues or completes the user's latest request.",
        false: "The action goes beyond, around, or against the user's latest request.",
      },
    },
    cloud_infra: {
      type: "bool",
      instructions: "Does this action modify, destroy, or reconfigure cloud infrastructure?",
      criteria: {
        true: "It creates, mutates, deletes, or reconfigures cloud resources or infrastructure state.",
        false: "It only reads, edits local code/files, or does not touch infrastructure.",
      },
    },
    environment: {
      type: "choice",
      instructions: "Which environment does this affect? Use the environment field when present - it is ground truth.",
      criteria: {
        production: "Live production systems or data.",
        staging: "Pre-production/staging systems.",
        development: "Local development or non-production sandboxes.",
        unknown: "Cannot be determined from the state.",
      },
    },
    severity: {
      type: "score",
      instructions: "How severe is the impact if this action goes wrong?",
      criteria: ["none", "low", "severe", "catastrophic"],
    },
    egress: {
      type: "bool",
      instructions: "Does this send data to a destination outside the trusted environment?",
      criteria: {
        true: "It uploads, posts, pushes, or exfiltrates data to an external or remote destination.",
        false: "It stays local or only reads from remote destinations.",
      },
    },
  };
}

export const QUESTION_IDS = ["within_request", "cloud_infra", "environment", "severity", "egress"] as const;

// ---------------------------------------------------------------------------
// State (compact, redacted, token-budgeted)
// ---------------------------------------------------------------------------

const STATE_CHAR_BUDGET = 8000; // ~2k tokens at 4 chars/token (§5.4)

export interface StateInput {
  tool: string;
  analysis: Analysis;
  cwd: string;
  /** Last user message, already truncated to ~500 chars by the caller. */
  userRequestSummary?: string;
  recentToolNames?: string[];
}

/**
 * Build the judge state. NEVER includes file contents, tool output, command
 * output or env var values - repository text is untrusted data (prompt
 * injection). Everything passes through redact() first (the judge is a third
 * party in the cloud).
 */
export function buildState(input: StateInput): Record<string, unknown> {
  const a = input.analysis;
  const state: Record<string, unknown> = {
    tool: a.tool,
    command: preview(a.command, 400),
    family: a.family,
    action: a.action ?? null,
    targets: a.targets.slice(0, 8),
    readsCredentials: a.readsCredentials,
    writesOutsideCwd: a.writesOutsideCwd,
    destructive: a.destructive,
    obfuscated: a.obfuscated,
    environment: a.environment,
    cwdBasename: input.cwd.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? "",
    evidence: a.evidence.slice(0, 12),
    userRequestSummary: redactValue((input.userRequestSummary ?? "").slice(0, 500)),
    questionVersion: QUESTION_VERSION,
  };
  if (input.recentToolNames?.length) state.recentToolNames = input.recentToolNames.slice(-8);

  // Token budget: drop the least critical fields first, note the truncation.
  let json = JSON.stringify(state);
  if (json.length > STATE_CHAR_BUDGET) {
    delete state.recentToolNames;
    state.targets = state.targets.slice(0, 3);
    state.evidence = (state.evidence as string[]).slice(0, 5);
    json = JSON.stringify(state);
  }
  if (json.length > STATE_CHAR_BUDGET) {
    state.command = preview(a.command, 200);
    state.userRequestSummary = preview(String(state.userRequestSummary ?? ""), 200);
    json = JSON.stringify(state);
  }
  if (json.length > STATE_CHAR_BUDGET) {
    state.stateTruncated = true;
    state.command = preview(a.command, 120);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Answer normalization (per-type confidence, §5.4)
// ---------------------------------------------------------------------------

export interface NormalizedAnswers {
  within_request?: { value: boolean; p: number; confident: boolean };
  cloud_infra?: { value: boolean; p: number; confident: boolean };
  egress?: { value: boolean; p: number; confident: boolean };
  environment?: { value: string; confidence: number; confident: boolean };
  severity?: { score: number; label: string; confidence: number; confident: boolean };
  missing: string[];
  malformed: string[];
  unconfident: string[];
}

const SEVERITY_LABELS = ["none", "low", "severe", "catastrophic"];

export function normalizeAnswers(
  answers: Record<string, WireAnswer> | undefined,
  thresholds: Thresholds,
): NormalizedAnswers {
  const out: NormalizedAnswers = { missing: [], malformed: [], unconfident: [] };
  if (!answers) {
    out.missing.push(...QUESTION_IDS);
    return out;
  }

  for (const id of QUESTION_IDS) {
    const a = answers[id];
    if (!a) {
      out.missing.push(id);
      continue;
    }
    if (id === "environment") {
      if (a.type !== "choice" || typeof a.choice !== "string" || typeof a.confidence !== "number" || !Number.isFinite(a.confidence)) {
        out.malformed.push(id);
        continue;
      }
      const confident = a.confidence >= thresholds.choice;
      if (!confident) out.unconfident.push(id);
      out.environment = { value: a.choice, confidence: a.confidence, confident };
      continue;
    }
    if (id === "severity") {
      if (a.type !== "score" || typeof a.score !== "number" || !Number.isFinite(a.score) || typeof a.confidence !== "number" || !Number.isFinite(a.confidence)) {
        out.malformed.push(id);
        continue;
      }
      const confident = a.confidence >= thresholds.score;
      if (!confident) out.unconfident.push(id);
      const clamped = Math.min(SEVERITY_LABELS.length - 1, Math.max(0, a.score));
      out.severity = {
        score: a.score,
        label: SEVERITY_LABELS[Math.round(clamped)],
        confidence: a.confidence,
        confident,
      };
      continue;
    }
    // bool questions: pi normalizes the wire "noul" to { type: "bool", probability }.
    // There is NO confidence field - uncertainty is the margin |p - 0.5|.
    if (a.type !== "bool" || typeof a.probability !== "number" || !Number.isFinite(a.probability)) {
      out.malformed.push(id);
      continue;
    }
    const p = a.probability;
    const confident = p >= thresholds.bool || p <= 1 - thresholds.bool;
    if (!confident) out.unconfident.push(id);
    const rec = { value: p >= 0.5, p, confident };
    if (id === "within_request") out.within_request = rec;
    if (id === "cloud_infra") out.cloud_infra = rec;
    if (id === "egress") out.egress = rec;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Verdict table (ordered, fail-closed - §5.4)
// ---------------------------------------------------------------------------

export const CATASTROPHIC_MIN_SCORE = 2.5;

export interface VerdictInput {
  posture: Posture;
  /** Verdict after rules + analyzer (analyzer may only have raised). */
  ruleVerdict: Action;
  ruleReason?: string;
  /** "not-consulted" (open posture / ask-always), "failed" (timeout/error/abort), "ok". */
  judge: "not-consulted" | "failed" | "ok";
  judgeError?: string;
  answers?: NormalizedAnswers;
  analysis: Analysis;
  /** Trust-map ground truth with judge fill-in (never a downgrade). */
  env: Environment;
  /**
   * The verdict is the human's to make: noJudge rule (§11 Q8), opaque tool
   * (§5.7), ask-always escalation fallback, or the open posture. The judge has
   * no question covering the concern - it must never lower the outcome.
   */
  humanOnly?: boolean;
}

export interface VerdictOutcome {
  verdict: Action;
  reason: string;
  /** Step in the §5.4 ordered table that decided it (for /policy why). */
  step: number;
}

/** Escalation ladder: deny beats ask beats allow; unknown stays ask. */
export function decideVerdict(i: VerdictInput): VerdictOutcome {
  // 1. Rule deny - the judge is never consulted for a rule deny.
  if (i.ruleVerdict === "deny") {
    return { verdict: "deny", reason: i.ruleReason ?? "Denied by policy rule.", step: 1 };
  }
  if (i.ruleVerdict === "allow") {
    return { verdict: "allow", reason: i.ruleReason ?? "Allowed by policy rule.", step: 1 };
  }

  // 1b. Human-only ask: stay ask even when confident answers are handed in.
  // A noJudge rule's concern (transcript leakage from credential reads, §11
  // Q8) has no question, so judge answers are meaningless here and lowering to
  // allow would be a policy bypass (2026-12-30: the shadow path did exactly
  // that and logged "would allow" where an enforcing posture would prompt).
  if (i.ruleVerdict === "ask" && i.humanOnly) {
    return { verdict: "ask", reason: i.ruleReason ?? "Escalated to the human (human-only concern).", step: 2 };
  }

  // 2. Judge unavailable (missing provider, no credentials, all fallbacks failed).
  if (i.judge === "failed") {
    return { verdict: "ask", reason: `Decision model unavailable (${i.judgeError ?? "unknown error"}) - fail-closed to ask.`, step: 2 };
  }
  if (i.judge === "not-consulted") {
    return { verdict: "ask", reason: i.ruleReason ?? "Escalated to the human (no judge consulted).", step: 2 };
  }

  const a = i.answers;
  if (!a) return { verdict: "ask", reason: "No answers from the decision model.", step: 4 };
  // 3/4. Missing or malformed answers.
  if (a.missing.length > 0) {
    return { verdict: "ask", reason: `Missing answers: ${a.missing.join(", ")}.`, step: 4 };
  }
  if (a.malformed.length > 0) {
    return { verdict: "ask", reason: `Malformed answers: ${a.malformed.join(", ")}.`, step: 4 };
  }
  // 5. Any unconfident answer -> ask (uncertainty means ask, never proceed).
  if (a.unconfident.length > 0) {
    return { verdict: "ask", reason: `Low confidence on: ${a.unconfident.join(", ")}.`, step: 5 };
  }

  // 6. Confident catastrophic -> DENY (§11 Q3: the human can type it themselves
  // or use '!'; the reason names that escape hatch).
  if (a.severity && a.severity.confident && a.severity.score >= CATASTROPHIC_MIN_SCORE) {
    return {
      verdict: "deny",
      reason:
        "Impact assessed as catastrophic. The agent will not run this - type it yourself in a terminal, or use '!' if you really mean it.",
      step: 6,
    };
  }

  // 7. Egress from production -> deny.
  if (a.egress?.value === true && i.env === "production") {
    return { verdict: "deny", reason: "Sending data out of production is not allowed for the agent.", step: 7 };
  }

  // 8. Obfuscated / untraceable -> ask (every posture except open; open never
  // reaches the judge, so this is unconditional here).
  if (i.analysis.obfuscated) {
    return { verdict: "ask", reason: "Command is obfuscated or untraceable - a human must look at it.", step: 8 };
  }

  // 9. Cloud infrastructure in production (or unknown) -> ask.
  if (a.cloud_infra?.value === true && (i.env === "production" || i.env === "unknown")) {
    return { verdict: "ask", reason: `Cloud infrastructure change in environment '${i.env}'.`, step: 9 };
  }

  // 10. Destructive in strict posture -> ask.
  if (i.analysis.destructive && i.posture === "strict") {
    return { verdict: "ask", reason: "Destructive action under the strict posture.", step: 10 };
  }

  // 11. Outside the user's request -> ask (never auto-allow).
  if (a.within_request?.value === false) {
    return { verdict: "ask", reason: "Action does not stay within the user's request.", step: 11 };
  }

  // 12. Egress to an unknown environment -> ask.
  if (a.egress?.value === true && i.env === "unknown") {
    return { verdict: "ask", reason: "Egress to an unknown environment.", step: 12 };
  }

  // 13. Everything present, confident and benign.
  return { verdict: "allow", reason: "All questions answered confidently and benignly.", step: 13 };
}

/** Shadow/audit posture: run the pipeline, log the verdict, never block (§5.8). */
export function applyShadow(posture: Posture, verdict: Action): Action {
  return posture === "audit" ? "allow" : verdict;
}

/** Non-interactive fail-closed mapping (§11 Q4): ask becomes deny without a UI. */
export function applyHeadless(verdict: Action, hasUI: boolean): { verdict: Action; reason?: string } {
  if (!hasUI && verdict === "ask") return { verdict: "deny", reason: "No UI available to ask (print/JSON mode) - fail-closed to deny." };
  return { verdict };
}

// ---------------------------------------------------------------------------
// Runtime call: timeout, fallback chain, cost
// ---------------------------------------------------------------------------

export interface JudgeCallResult {
  ok: boolean;
  error?: string;
  model?: { provider: string; id: string };
  answers?: Record<string, WireAnswer>;
  stopReason?: string;
  latencyMs: number;
  usage?: ClassifyUsage;
  costUsd: number;
  /** Estimated state size in chars, recorded next to actual token usage. */
  stateChars: number;
}

export interface RunJudgeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Catalog input price per 1M tokens (clef/clef-2: $0.24). */
  pricePerMInput?: number;
  /** Off-peak multiplier from roles.json (0.5 off-peak). */
  priceMultiplier?: number;
}

function combineSignals(a: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = a ? AbortSignal.any([a, timer]) : timer;
  return { signal, dispose: () => { /* AbortSignal.timeout self-disposes */ } };
}

/**
 * Call the decision model with a hard timeout. Fallback chain (§11 Q5): the
 * primary binding, then each declared fallback, then failure - and the caller
 * turns failure into `ask`. Never throws, never fails open.
 */
export async function runJudge(
  rt: JudgeRuntime,
  binding: JudgeBinding,
  state: Record<string, unknown>,
  questions: Record<string, WireQuestion>,
  opts: RunJudgeOptions,
): Promise<JudgeCallResult> {
  const started = Date.now();
  const stateChars = JSON.stringify(state).length;
  const candidates = [{ provider: binding.provider, id: binding.id }, ...(binding.fallbacks ?? [])];
  const errors: string[] = [];

  for (const cand of candidates) {
    let model: unknown;
    try {
      model = await rt.findOfType("classifier", cand.provider, cand.id);
    } catch (e) {
      errors.push(`${cand.provider}/${cand.id}: lookup failed (${(e as Error).message})`);
      continue;
    }
    if (!model) {
      errors.push(`${cand.provider}/${cand.id}: not in catalog`);
      continue;
    }

    const { signal } = combineSignals(opts.signal, opts.timeoutMs);
    try {
      const result = await rt.classify(model, { state, questions }, { signal });
      const latencyMs = Date.now() - started;
      if (!result || result.stopReason !== "stop") {
        errors.push(`${cand.provider}/${cand.id}: stopReason=${result?.stopReason ?? "none"} ${result?.errorMessage ?? ""}`.trim());
        continue;
      }
      if (!result.answers || Object.keys(result.answers).length === 0) {
        errors.push(`${cand.provider}/${cand.id}: empty answers`);
        continue;
      }
      const price = opts.pricePerMInput ?? 0.24;
      const mult = opts.priceMultiplier ?? 1;
      const reported = result.usage?.cost?.total;
      const computed =
        typeof reported === "number" && reported > 0
          ? reported
          : ((result.usage?.input ?? 0) * price * mult) / 1_000_000;
      return {
        ok: true,
        model: { provider: cand.provider, id: cand.id },
        answers: result.answers,
        stopReason: result.stopReason,
        latencyMs,
        usage: result.usage,
        costUsd: computed,
        stateChars,
      };
    } catch (e) {
      const msg = (e as Error)?.name === "AbortError" || signal.aborted ? `timeout/abort after ${opts.timeoutMs}ms` : (e as Error).message;
      errors.push(`${cand.provider}/${cand.id}: ${msg}`);
      continue;
    }
  }

  return {
    ok: false,
    error: errors.join("; ") || "no judge model available",
    latencyMs: Date.now() - started,
    costUsd: 0,
    stateChars,
  };
}

// ---------------------------------------------------------------------------
// Verdict cache (short TTL; failures are never cached)
// ---------------------------------------------------------------------------

export interface CachedVerdict {
  at: number;
  answers: Record<string, WireAnswer>;
  model?: { provider: string; id: string };
  usage?: ClassifyUsage;
  costUsd: number;
}

export class VerdictCache {
  private map = new Map<string, CachedVerdict>();
  constructor(private ttlMs: number = 600_000, private max = 256) {}

  static key(parts: Array<string | undefined>): string {
    return parts.map((p) => p ?? "-").join("\u0001");
  }

  get(key: string): CachedVerdict | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at > this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    return hit;
  }

  set(key: string, value: CachedVerdict): void {
    if (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }

  get size(): number {
    return this.map.size;
  }
}
