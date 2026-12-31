/**
 * pi-toolkit GATE (PLAN.md §5, M1-M3).
 *
 * Intercepts tool_call and user_bash and returns a verdict:
 *   0. audit/shadow posture -> log only, never block, never prompt
 *   1. policy rules (deny > ask > allow > defaultAction; file order grants no bypass)
 *   2. trust map + static analysis -> grounded state (analyzer may only raise)
 *   3. decision model (clef-2 -> clef -> ask) for anything rules did not resolve
 *   4. human via ctx.ui.select when the verdict is still "ask"
 *   5. fail-closed on every error (invalid config, timeout, abort, no UI)
 *
 * Coverage (§5.7): built-in tools, extension/MCP tools (unknown -> ask),
 * nested tool calls (each fires tool_call again), codemode (top-level ask),
 * and human-typed ! commands via user_bash (warned, never hard-blocked, §11 Q9).
 *
 * Exactly one ledger record per gated tool_call, written by the tool_call
 * handler after the pipeline resolves - shadow/headless/human mapping already
 * applied (verdict = pipeline verdict, enforced = what actually happened).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { analyze, commandShape, isWithinCwd, resolvePath, type Analysis } from "./analysis.ts";
import {
  agentDir,
  evaluateRules,
  loadPolicy,
  POSTURES,
  readJsonFile,
  repoRoot,
  thresholdsFor,
  type Action,
  type MatchContext,
  type PolicyFile,
  type Posture,
  type Rule,
} from "./rules.ts";
import { loadTrustMap, type Environment, type TrustMap } from "./trust.ts";
import { preview } from "./redact.ts";
import {
  buildRuleProposal,
  ledgerPath,
  loadProposals,
  newId,
  proposalsPath,
  recordDecision,
  recordOutcome,
  saveProposals,
  sha256,
  type DecisionRecord,
  type Proposal,
} from "./ledger.ts";
import {
  applyHeadless,
  buildQuestions,
  buildState,
  decideVerdict,
  normalizeAnswers,
  QUESTION_IDS,
  QUESTION_VERSION,
  runJudge,
  VerdictCache,
  type JudgeBinding,
  type NormalizedAnswers,
  type WireAnswer,
} from "./judge.ts";
import { DEFAULT_OFFPEAK, effectivePriceFor, isOffPeak, type RolesFile } from "../router/roles.ts";

// ---------------------------------------------------------------------------
// Session state (reset on session_start)
// ---------------------------------------------------------------------------

interface SessionState {
  postureOverride?: Posture;
  askAlways: boolean;
  consecutiveAsks: number;
  sessionAsks: number;
  sessionAllows: number;
  sessionDenies: number;
  judgeCalls: number;
  judgeLatencies: number[];
  spendUsd: number;
  tightenedFactor?: number;
  tightenedReason?: string;
}

function freshState(): SessionState {
  return {
    askAlways: false,
    consecutiveAsks: 0,
    sessionAsks: 0,
    sessionAllows: 0,
    sessionDenies: 0,
    judgeCalls: 0,
    judgeLatencies: [],
    spendUsd: 0,
  };
}

const state: SessionState = freshState();
const cache = new VerdictCache();
const sampledShapes = new Set<string>();
const sessionAllowShapes = new Set<string>();
const sessionRules: Rule[] = [];
const toolCallDecisions = new Map<string, string>();
const recentToolNamesCache: string[] = [];
let errorsNotified = false;
let piApi: ExtensionAPI | undefined;

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Command output channel: notify() in TUI/RPC, stdout in print/JSON mode
 * (notify is silently dropped when ctx.hasUI is false).
 */
function say(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) safe(() => ctx.ui.notify(msg, level));
  else console.log(msg);
}

function sessionStatePath(): string {
  return join(agentDir(), "pi-toolkit", "session-state.json");
}

/** Tightened thresholds written by /calibration live here (§11 Q10). */
function readSharedSessionState(): { tightenedFactor?: number; tightenedReason?: string } {
  try {
    const p = sessionStatePath();
    if (!existsSync(p)) return {};
    const raw = JSON.parse(readFileSync(p, "utf8")) as { tightenedFactor?: number; tightenedReason?: string };
    return { tightenedFactor: raw.tightenedFactor, tightenedReason: raw.tightenedReason };
  } catch {
    return {};
  }
}

function effectivePosture(policy: PolicyFile): Posture {
  const env = process.env.PI_TOOLKIT_POSTURE as Posture | undefined;
  if (env && POSTURES.includes(env)) return env;
  return state.postureOverride ?? policy.posture;
}

function sessionPolicy(policy: PolicyFile): PolicyFile {
  if (sessionRules.length === 0) return policy;
  return { ...policy, rules: [...sessionRules, ...policy.rules] };
}

// ---------------------------------------------------------------------------
// Roles / judge binding (single source of truth: config/roles.json, §5.4)
// ---------------------------------------------------------------------------

function loadRoles(): Record<string, unknown> | undefined {
  return readJsonFile(join(repoRoot(), "config", "roles.json")) as Record<string, unknown> | undefined;
}

function judgeBinding(): JudgeBinding | undefined {
  const roles = loadRoles() as
    | { roles?: { judge?: { provider?: string; id?: string; fallbacks?: Array<{ provider: string; id: string }> } } }
    | undefined;
  const j = roles?.roles?.judge;
  if (j?.provider && j?.id) return { provider: j.provider, id: j.id, fallbacks: j.fallbacks };
  return undefined;
}

/**
 * Effective judge input price + multiplier for ledger cost accounting (§1.4,
 * §5.9). Per-model off-peak: only models with a published "(Off-Peak)" row
 * (deepseek today) get an off-peak price - clef/clef-2 are flat, so the
 * multiplier returned here is always 1 (fixed 2026-12-30: the blanket 0.5
 * undercounted every non-deepseek model off-peak).
 */
function judgePrice(): { price: number; offPeakMultiplier: number } {
  const roles = loadRoles() as unknown as RolesFile | undefined;
  const binding = judgeBinding();
  const offPeak = isOffPeak(new Date(), roles?.offPeak ?? DEFAULT_OFFPEAK);
  const key = binding ? `${binding.provider}/${binding.id}` : undefined;
  const effective = key ? effectivePriceFor(roles?.catalog ?? {}, key, offPeak) : undefined;
  return { price: effective?.input ?? 0.24, offPeakMultiplier: 1 };
}

// ---------------------------------------------------------------------------
// Config assembly per call (read fresh - never cache stale rules, §5.8)
// ---------------------------------------------------------------------------

interface LoadedConfig {
  policy: PolicyFile;
  posture: Posture;
  trust: TrustMap;
  trustEnv: Environment;
  errors: string[];
}

function loadConfig(ctx: ExtensionContext): LoadedConfig {
  const cwd = ctx.cwd;
  const trusted = safe(() => ctx.isProjectTrusted(), false);
  const policyLoad = loadPolicy({ cwd, projectTrusted: trusted });
  const trustLoad = loadTrustMap({ cwd, projectTrusted: trusted });
  const errors = [...policyLoad.errors, ...trustLoad.errors];
  if (errors.length > 0 && !errorsNotified) {
    errorsNotified = true;
    safe(() => ctx.ui.notify(`policy gate config problems (fail-closed to strict/ask):\n${errors.join("\n")}`, "error"));
  }
  return {
    policy: sessionPolicy(policyLoad.policy),
    posture: effectivePosture(policyLoad.policy),
    trust: trustLoad.trust,
    trustEnv: trustLoad.env,
    errors,
  };
}

function allTools(): Array<{ name: string; annotations?: Record<string, unknown> }> {
  return safe(() => piApi?.getAllTools() ?? [], []);
}

// ---------------------------------------------------------------------------
// Human summary (for the within_request question)
// ---------------------------------------------------------------------------

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: string }).text ?? "") : ""))
      .join("\n");
  }
  return "";
}

function lastUserSummary(ctx: ExtensionContext): string {
  return safe(() => {
    const entries = ctx.sessionManager.getBranch() as unknown as Array<{
      type?: string;
      message?: { role?: string; content?: unknown };
    }>;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === "message" && e.message?.role === "user") {
        const text = extractText(e.message.content).trim();
        if (text) return text.slice(0, 500);
      }
    }
    return "";
  }, "");
}

// ---------------------------------------------------------------------------
// The gate pipeline
// ---------------------------------------------------------------------------

interface GateParams {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  hasUI: boolean;
  ctx: ExtensionContext;
  source: "tool_call" | "user_bash";
  /** Prompt the human on "ask" (false for /policy why dry-runs). */
  interactive: boolean;
}

interface GateOutcome {
  /** What the pipeline computed (what the ledger records as `verdict`). */
  pipelineVerdict: Action;
  /** What the gate actually enforces (shadow/headless/human mapping applied). */
  verdict: Action;
  reason: string;
  step?: number;
  auditSample: boolean;
  humanDecision?: "allow" | "deny";
  analysis: Analysis;
  ruleMatched: { id: string; action: Action; origin?: string } | null;
  recordExtra: Partial<DecisionRecord>;
  decisionId: string;
  posture: Posture;
  env: Environment;
}

const PATH_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);
/** pi's built-in tools - everything else (extension/MCP/codemode) is opaque. */
const BUILTIN_TOOLS = new Set([...PATH_TOOLS, "powershell", "bash"]);

function matchContextFor(
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
  trustEnv: Environment,
  annotations: Record<string, unknown> | undefined,
  analysis: Analysis,
): MatchContext {
  if (PATH_TOOLS.has(tool)) {
    // Path-taking tools always resolve to a concrete path (cwd when the call
    // names none) so withinCwd and path-glob rules can match at all.
    const raw = typeof input.path === "string" ? input.path : undefined;
    const abs = analysis.targets[0] ?? (raw ? resolvePath(raw, cwd) : cwd);
    return {
      tool,
      input: `${raw ?? ""} ${JSON.stringify(input)}`,
      path: abs,
      cwd,
      withinCwd: isWithinCwd(abs, cwd),
      readsCredentials: analysis.readsCredentials,
      environment: trustEnv,
      annotations,
    };
  }
  const command = typeof input.command === "string" ? input.command : JSON.stringify(input ?? {});
  return {
    tool,
    input: command,
    cwd,
    withinCwd: !analysis.writesOutsideCwd,
    readsCredentials: analysis.readsCredentials,
    environment: trustEnv,
    annotations,
  };
}

async function gateCall(p: GateParams): Promise<GateOutcome> {
  const cfg = loadConfig(p.ctx);
  const posture = cfg.posture;

  const toolMeta = allTools().find((t) => t.name === p.tool);
  const annotations = toolMeta?.annotations as Record<string, unknown> | undefined;

  const analysis = analyze({
    tool: p.tool,
    input: p.input,
    cwd: p.cwd,
    trust: cfg.trust,
    annotations,
    knownTool: toolMeta !== undefined,
  });
  // Effective environment: trust-map ground truth, possibly RAISED by a known
  // production endpoint/account in the command - never lowered.
  const env: Environment =
    cfg.trustEnv !== "unknown" ? cfg.trustEnv : analysis.environment !== "unknown" ? analysis.environment : "unknown";

  const mctx = matchContextFor(p.tool, p.input, p.cwd, cfg.trustEnv, annotations, analysis);
  const evalResult = evaluateRules(cfg.policy, mctx);
  const deciding = evalResult.deciding;
  let resolved: Action = evalResult.verdict ?? cfg.policy.defaultAction;
  let resolvedReason = deciding?.reason ?? `No rule matched; defaultAction is '${cfg.policy.defaultAction}'.`;
  const ruleMatched = deciding ? { id: deciding.id, action: deciding.action, origin: deciding.origin } : null;

  // Analyzer raise (never lowers): obfuscation forces at least ask except in
  // the open posture; strict also raises destructive work back to ask.
  if (resolved === "allow" && posture !== "open" && analysis.obfuscated) {
    resolved = "ask";
    resolvedReason = "Obfuscated/untraceable command escalates an allow to ask (§5.3).";
  }
  if (resolved === "allow" && posture === "strict" && analysis.destructive) {
    resolved = "ask";
    resolvedReason = "Destructive action escalates an allow to ask under the strict posture (§5.4 step 10).";
  }

  const shapeKey = `${p.tool}::${commandShape(analysis)}`;
  const decisionId = newId();

  const base: GateOutcome = {
    pipelineVerdict: resolved,
    verdict: resolved,
    reason: resolvedReason,
    auditSample: false,
    analysis,
    ruleMatched,
    recordExtra: {},
    decisionId,
    posture,
    env,
  };

  // --- 1. Rule deny (the judge is never consulted) --------------------------
  if (resolved === "deny") {
    return settle(p, cfg, posture, base, { computed: "deny", action: "deny", reason: resolvedReason, recordExtra: {} });
  }

  // --- 2. Rule allow / session allow-list -----------------------------------
  if (resolved === "allow" || sessionAllowShapes.has(shapeKey)) {
    return settle(p, cfg, posture, base, {
      computed: resolved === "allow" ? "allow" : "ask",
      action: "allow",
      reason: resolved === "allow" ? resolvedReason : "Allowed: session allow-list.",
      recordExtra: {},
    });
  }

  // --- 3. Ask: human or judge (identical resolution in every posture) -------
  const v = await resolveAsk(p, cfg, posture, analysis, env, resolvedReason, deciding);

  // Audit sampling (§5.6d): label 1% of confident judge-allows with a real
  // human decision so false-allows are observable despite selection bias.
  if (v.computed === "allow" && shouldSampleAudit(posture, shapeKey) && p.hasUI && p.interactive) {
    return askHuman(p, cfg, analysis, v.reason, {
      pipelineVerdict: "allow",
      step: v.step,
      auditSample: true,
      recordExtra: v.recordExtra,
      ruleMatched,
    });
  }

  return settle(p, cfg, posture, base, v);
}

/** What the pipeline computes (rules + analyzer + judge), before any human mapping. */
interface PipelineResult {
  /** Recorded as the ledger `verdict` - what the pipeline computed (§5.8). */
  computed: Action;
  /** Pre-human resolution after session user-mappings: allow / deny / ask. */
  action: Action;
  reason: string;
  step?: number;
  recordExtra: Partial<DecisionRecord>;
}

/**
 * Resolve an "ask" (rules and allow-lists did not resolve the call): a
 * human-only concern goes straight to the human, everything else is
 * adjudicated by the judge (§5.4 steps 2-13).
 *
 * SHARED VERBATIM by the shadow and enforcing paths - resolution logic belongs
 * here, never in a posture branch. The audit week (2026-12-23..30) found the
 * old shadow branch resolving on its own: it consulted the judge for `noJudge`
 * rules and let it lower a rule `ask` to `allow`, logging "would allow" where
 * an enforcing posture would have prompted (decision my8y3apk-muardd).
 */
async function resolveAsk(
  p: GateParams,
  cfg: LoadedConfig,
  posture: Posture,
  analysis: Analysis,
  env: Environment,
  ruleReason: string,
  deciding: Rule | undefined,
): Promise<PipelineResult> {
  // Human-only (never the judge): a noJudge rule - credential transcript
  // leakage (§11 Q8) - or an opaque tool whose behaviour we cannot ground
  // (extension/MCP/codemode, §5.7). Also the ask-always escalation fallback
  // (§5.4) and the open posture. Rules can still explicitly allow-list an
  // opaque tool by name; that path never reaches here.
  const humanOnly = deciding?.noJudge === true || !BUILTIN_TOOLS.has(p.tool);
  const skipJudge = posture === "open" || state.askAlways || humanOnly;
  if (skipJudge) {
    const reason = state.askAlways
      ? `${ruleReason} [ask-always fallback active]`
      : humanOnly
        ? `${ruleReason} [human-only: the judge has no question for this concern]`
        : ruleReason;
    // decideVerdict(humanOnly) is a second line of defence: whatever answers
    // are handed in, it can never lower this to allow (tests pin that).
    const outcome = decideVerdict({
      posture,
      ruleVerdict: "ask",
      ruleReason: reason,
      judge: "not-consulted",
      analysis,
      env,
      humanOnly: true,
    });
    return { computed: "ask", action: "ask", reason: outcome.reason, step: outcome.step, recordExtra: {} };
  }

  const judged = await judgePhase(p, cfg, posture, analysis, env);
  const outcome = decideVerdict({
    posture,
    ruleVerdict: "ask",
    ruleReason,
    judge: judged.ok ? "ok" : "failed",
    judgeError: judged.error,
    answers: judged.answers,
    analysis,
    env,
    humanOnly,
  });
  return {
    computed: outcome.verdict,
    action: outcome.verdict,
    reason: outcome.reason,
    step: outcome.step,
    recordExtra: judged.recordExtra,
  };
}

/**
 * Map the pipeline result to what the gate enforces: audit/shadow logs the
 * would-be verdict and never blocks (§5.8), `ask` reaches the human (headless
 * fail-closed mapping lives inside askHuman). Session bookkeeping only runs
 * when the gate really enforces - shadow must NOT simulate the escalation
 * ladder, because no human answers exist there to break ask-streaks and
 * ask-always would over-trigger, poisoning the audit numbers.
 */
function settle(p: GateParams, cfg: LoadedConfig, posture: Posture, base: GateOutcome, v: PipelineResult): GateOutcome {
  const common = { pipelineVerdict: v.computed, reason: v.reason, step: v.step, recordExtra: v.recordExtra };
  if (posture === "audit") {
    return { ...base, ...common, verdict: "allow", reason: `audit: would ${v.computed} - ${v.reason}` };
  }
  if (v.action === "allow") {
    state.sessionAllows++;
    state.consecutiveAsks = 0;
    return { ...base, ...common, verdict: "allow" };
  }
  if (v.action === "deny") {
    state.sessionDenies++;
    state.consecutiveAsks = 0;
    return { ...base, ...common, verdict: "deny" };
  }
  return askHuman(p, cfg, base.analysis, v.reason, {
    pipelineVerdict: v.computed,
    step: v.step,
    recordExtra: v.recordExtra,
    ruleMatched: base.ruleMatched,
  });
}

function shouldSampleAudit(posture: Posture, shapeKey: string): boolean {
  if (posture === "audit" || posture === "open") return false;
  if (sampledShapes.has(shapeKey)) return false; // one sample per shape per session
  const raw = readJsonFile(join(repoRoot(), "config", "policy.json")) as { auditSampleRate?: number } | undefined;
  const rate = raw?.auditSampleRate ?? 0.01;
  if (rate <= 0) return false;
  if (Math.random() >= rate) return false;
  sampledShapes.add(shapeKey);
  return true;
}

interface JudgePhase {
  ok: boolean;
  error?: string;
  answers?: NormalizedAnswers;
  recordExtra: Partial<DecisionRecord>;
}

async function judgePhase(
  p: GateParams,
  cfg: LoadedConfig,
  posture: Posture,
  analysis: Analysis,
  env: Environment,
): Promise<JudgePhase> {
  const binding = judgeBinding();
  if (!binding) {
    return { ok: false, error: "roles.judge not configured in config/roles.json", recordExtra: {} };
  }

  const thresholds = thresholdsFor(cfg.policy, posture);
  const factor = state.tightenedFactor ?? 1;
  const tight = {
    bool: Math.min(0.95, thresholds.bool * factor),
    choice: Math.min(0.95, thresholds.choice * factor),
    score: Math.min(0.95, thresholds.score * factor),
  };

  const stateObj = buildState({
    tool: p.tool,
    analysis,
    cwd: p.cwd,
    userRequestSummary: lastUserSummary(p.ctx),
    recentToolNames: [...recentToolNamesCache],
  });

  // Verdict cache: identical questionVersion + shape + env + posture + threshold
  // factor within TTL (§5.4). Failures are never cached; deny is only ever a
  // rule verdict here (cached answers still re-run the full verdict table).
  const cacheKey = VerdictCache.key([
    QUESTION_VERSION,
    p.tool,
    commandShape(analysis),
    env,
    posture,
    String(factor),
  ]);
  const hit = cache.get(cacheKey);
  if (hit) {
    const norm = normalizeAnswers(hit.answers, tight);
    state.judgeCalls++;
    return {
      ok: true,
      answers: norm,
      recordExtra: {
        questionVersion: QUESTION_VERSION,
        questions: [...QUESTION_IDS],
        answers: hit.answers as unknown as Record<string, unknown>,
        model: hit.model,
        costUsd: 0,
        latencyMs: 0,
        tokens: hit.usage ? { input: hit.usage.input, output: hit.usage.output } : undefined,
        cached: true,
      },
    };
  }

  const price = judgePrice();
  const timeout = cfg.policy.judgeTimeoutMs ?? 2500;
  const result = await runJudge(
    {
      findOfType: (type, provider, id) => p.ctx.modelRegistry.findOfType(type, provider, id),
      classify: (model, context, options) =>
        p.ctx.modelRegistry.classify(model as never, context as never, options as never),
    },
    binding,
    stateObj,
    buildQuestions(),
    {
      timeoutMs: timeout,
      signal: safe(() => p.ctx.signal, undefined),
      pricePerMInput: price.price,
      priceMultiplier: price.offPeakMultiplier,
    },
  );

  state.judgeCalls++;
  state.judgeLatencies.push(result.latencyMs);
  if (state.judgeLatencies.length > 500) state.judgeLatencies.shift();
  state.spendUsd += result.costUsd;

  if (!result.ok) {
    return { ok: false, error: result.error, recordExtra: { latencyMs: result.latencyMs, costUsd: 0 } };
  }

  cache.set(cacheKey, {
    at: Date.now(),
    answers: result.answers as Record<string, WireAnswer>,
    model: result.model,
    usage: result.usage,
    costUsd: result.costUsd,
  });
  const norm = normalizeAnswers(result.answers, tight);
  return {
    ok: true,
    answers: norm,
    recordExtra: {
      questionVersion: QUESTION_VERSION,
      questions: [...QUESTION_IDS],
      answers: result.answers as unknown as Record<string, unknown>,
      latencyMs: result.latencyMs,
      costUsd: result.costUsd,
      model: result.model,
      tokens: { input: result.usage?.input, output: result.usage?.output },
    },
  };
}

interface AskExtra {
  pipelineVerdict: Action;
  step?: number;
  auditSample?: boolean;
  recordExtra: Partial<DecisionRecord>;
  ruleMatched: { id: string; action: Action; origin?: string } | null;
}

async function askHuman(
  p: GateParams,
  cfg: LoadedConfig,
  analysis: Analysis,
  reason: string,
  extra: AskExtra,
): Promise<GateOutcome> {
  const decisionId = newId();
  const base: GateOutcome = {
    pipelineVerdict: extra.pipelineVerdict,
    verdict: "ask",
    reason,
    step: extra.step,
    auditSample: extra.auditSample ?? false,
    analysis,
    ruleMatched: extra.ruleMatched,
    recordExtra: extra.recordExtra,
    decisionId,
    posture: cfg.posture,
    env: analysis.environment,
  };

  // Fail closed: no UI (print/JSON mode) -> deny (§11 Q4).
  if (!p.interactive) {
    return { ...base, verdict: extra.pipelineVerdict === "allow" ? "allow" : "ask" };
  }
  if (!p.hasUI) {
    const headless = applyHeadless("ask", false);
    state.sessionDenies++;
    state.consecutiveAsks = 0;
    return { ...base, verdict: headless.verdict, reason: `${reason} - ${headless.reason}` };
  }

  const choice = await promptHuman(p.ctx, {
    analysis,
    reason,
    auditSample: extra.auditSample ?? false,
    posture: cfg.posture,
  });

  bumpEscalation(p, cfg);

  switch (choice) {
    case "allow-once":
      state.sessionAllows++;
      state.consecutiveAsks = 0;
      return { ...base, verdict: "allow", humanDecision: "allow", reason: `${reason} (allowed once by the human)` };
    case "allow-session":
      sessionAllowShapes.add(`${p.tool}::${commandShape(analysis)}`);
      state.sessionAllows++;
      state.consecutiveAsks = 0;
      return { ...base, verdict: "allow", humanDecision: "allow", reason: `${reason} (allowed for session by the human)` };
    case "always-allow":
      proposeRule(p, analysis, "allow");
      state.sessionAllows++;
      state.consecutiveAsks = 0;
      return { ...base, verdict: "allow", humanDecision: "allow", reason: `${reason} (always allowed by the human; rule proposed)` };
    case "deny-always":
      proposeRule(p, analysis, "deny");
      state.sessionDenies++;
      state.consecutiveAsks = 0;
      return { ...base, verdict: "deny", humanDecision: "deny", reason: `${reason} (denied by the human; rule proposed)` };
    case "deny":
    default:
      state.sessionDenies++;
      state.consecutiveAsks = 0;
      return { ...base, verdict: "deny", humanDecision: "deny", reason: `${reason} (blocked by the human)` };
  }
}

async function promptHuman(
  ctx: ExtensionContext,
  opts: { analysis: Analysis; reason: string; auditSample: boolean; posture: Posture },
): Promise<"allow-once" | "allow-session" | "always-allow" | "deny" | "deny-always"> {
  const a = opts.analysis;
  const lines = [
    `${opts.auditSample ? "[sample audit] " : ""}${a.tool} in ${a.environment} (${a.family}${a.action ? `/${a.action}` : ""})`,
    `  ${preview(a.command, 220)}`,
    `why: ${opts.reason}`,
    a.readsCredentials ? "warning: credential material may leak into the transcript." : undefined,
    `posture: ${opts.posture}`,
  ].filter((x): x is string => Boolean(x));

  const options = ["Allow once", "Allow for session", "Always allow (propose rule)", "Deny", "Deny always (propose rule)"];
  const choice = await ctx.ui.select(lines.join("\n"), options, { blockedKind: "permission" });
  switch (choice) {
    case "Allow once":
      return "allow-once";
    case "Allow for session":
      return "allow-session";
    case "Always allow (propose rule)":
      return "always-allow";
    case "Deny always (propose rule)":
      return "deny-always";
    default:
      return "deny"; // cancel/Esc/timeout -> deny (§5.8)
  }
}

/** Repeated-escalation fallback (§5.4): 3 in a row or 20 in a session. */
function bumpEscalation(p: GateParams, cfg: LoadedConfig): void {
  state.sessionAsks++;
  state.consecutiveAsks++;
  const consecutiveLimit = cfg.policy.escalation?.consecutiveAsks ?? 3;
  const sessionLimit = cfg.policy.escalation?.sessionAsks ?? 20;
  if (state.askAlways) return;
  if (state.consecutiveAsks >= consecutiveLimit || state.sessionAsks >= sessionLimit) {
    state.askAlways = true;
    safe(() =>
      p.ctx.ui.notify(
        `policy gate: escalation fallback ON (ask-always) after ${
          state.consecutiveAsks >= consecutiveLimit
            ? `${state.consecutiveAsks} asks in a row`
            : `${state.sessionAsks} asks this session`
        }. Every non-allow-listed call now prompts (headless: denies). Rule-allow-listed calls keep working.`,
        "warning",
      ),
    );
  }
}

function proposeRule(p: GateParams, analysis: Analysis, decision: Action): void {
  try {
    const shape = commandShape(analysis);
    const proposals = loadProposals();
    if (proposals.some((pr) => pr.status === "pending" && pr.shape === shape && pr.decision === decision)) return;
    const rule = buildRuleProposal({
      tool: p.tool,
      action: decision,
      shape,
      environment: analysis.environment,
      commandPreview: preview(analysis.command, 200),
      count: 1,
      reason: `Human ${decision === "allow" ? "approved" : "denied"} this shape; pending confirmation via /policy propose.`,
    });
    proposals.push({
      id: newId(),
      kind: "rule",
      createdAt: new Date().toISOString(),
      status: "pending",
      evidence: `1x ${decision} decision on shape ${shape}`,
      tool: p.tool,
      shape,
      environment: analysis.environment,
      decision,
      count: 1,
      rule,
    } satisfies Proposal);
    saveProposals(proposals);
    // Applies for this session immediately; the durable rule still needs approval.
    sessionRules.unshift(rule);
    safe(() => p.ctx.ui.notify(`Rule proposed (pending /policy propose): ${rule.id}`, "info"));
  } catch {
    /* proposals must never break the gate */
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  piApi = pi;

  pi.on("session_start", (event, ctx) => {
    Object.assign(state, freshState());
    sampledShapes.clear();
    sessionAllowShapes.clear();
    sessionRules.length = 0;
    recentToolNamesCache.length = 0;
    errorsNotified = false;
    const shared = readSharedSessionState();
    state.tightenedFactor = shared.tightenedFactor;
    state.tightenedReason = shared.tightenedReason;

    const load = loadPolicy({ cwd: ctx.cwd, projectTrusted: safe(() => ctx.isProjectTrusted(), false) });
    const posture = effectivePosture(load.policy);
    const envOverride = process.env.PI_TOOLKIT_POSTURE ? ` (PI_TOOLKIT_POSTURE=${process.env.PI_TOOLKIT_POSTURE})` : "";
    safe(() =>
      ctx.ui.notify(
        `policy gate loaded: posture=${posture}${envOverride}${
          state.tightenedFactor ? ` thresholds x${state.tightenedFactor}` : ""
        }, rules=${load.policy.rules.length}, ${load.errors.length ? `${load.errors.length} config error(s)` : "config ok"} (${event.reason})`,
        load.errors.length ? "warning" : "info",
      ),
    );
  });

  pi.on("tool_call", async (event, ctx) => {
    let outcome: GateOutcome | undefined;
    try {
      const input = (event as unknown as { input: Record<string, unknown> }).input;
      outcome = await gateCall({
        tool: event.toolName,
        input,
        cwd: ctx.cwd,
        hasUI: ctx.hasUI,
        ctx,
        source: "tool_call",
        interactive: true,
      });

      // Exactly one ledger record per gated call (redaction already applied).
      recordDecision(undefined, buildRecord(ctx, outcome));

      toolCallDecisions.set(event.toolCallId, outcome.decisionId);
      if (recentToolNamesCache[recentToolNamesCache.length - 1] !== event.toolName) {
        recentToolNamesCache.push(event.toolName);
        if (recentToolNamesCache.length > 16) recentToolNamesCache.shift();
      }

      if (outcome.verdict === "deny") return { block: true, reason: outcome.reason };
      return undefined;
    } catch (e) {
      // Fail closed on gate errors (§5.8): ask the human, deny headless.
      const msg = (e as Error)?.message ?? String(e);
      safe(() => ctx.ui.notify(`policy gate error (fail-closed): ${msg}`, "error"));
      if (!ctx.hasUI) return { block: true, reason: `policy gate error (fail-closed, no UI): ${msg}` };
      try {
        const ok = await ctx.ui.confirm("Policy gate error", `The gate failed: ${msg}\n\nAllow this tool call anyway?`);
        return ok ? undefined : { block: true, reason: `Blocked: policy gate error (${msg})` };
      } catch {
        return { block: true, reason: `Blocked: policy gate error (${msg})` };
      }
    }
  });

  // Human-typed ! / !! commands: rules + analyzer + log; never hard-blocked
  // (§11 Q9). A matching rule shows a confirmation naming the rule and reason;
  // on confirm the command runs as typed. Every user_bash is logged.
  pi.on("user_bash", async (event, ctx) => {
    try {
      const cfg = loadConfig(ctx);
      const cwd = event.cwd || ctx.cwd;
      const analysis = analyze({
        tool: "powershell",
        input: { command: event.command },
        cwd,
        trust: cfg.trust,
        knownTool: true,
      });
      const mctx: MatchContext = {
        tool: "powershell",
        input: event.command,
        cwd,
        withinCwd: !analysis.writesOutsideCwd,
        environment: cfg.trustEnv,
      };
      const { verdict, deciding } = evaluateRules(cfg.policy, mctx);
      const resolved = verdict ?? cfg.policy.defaultAction;
      const posture = effectivePosture(cfg.policy);
      const reason = deciding?.reason ?? `defaultAction '${cfg.policy.defaultAction}'`;

      const record = (finalVerdict: DecisionRecord["verdict"], humanDecision?: "allow" | "deny", note?: string): void => {
        recordDecision(undefined, {
          schema: 2,
          kind: "decision",
          ts: new Date().toISOString(),
          decisionId: newId(),
          sessionId: safe(() => ctx.sessionManager.getSessionId(), undefined),
          cwd,
          tool: "user_bash",
          source: "user_bash",
          commandHash: sha256(event.command),
          commandPreview: preview(event.command, 240),
          analysis,
          ruleMatched: deciding ? { id: deciding.id, action: deciding.action, origin: deciding.origin } : null,
          verdict: finalVerdict,
          enforced: finalVerdict === "human-override" && humanDecision === "deny" ? "deny" : finalVerdict === "human-override" ? "allow" : finalVerdict,
          reason: note ?? reason,
          posture,
          shadow: posture === "audit",
          humanDecision,
        });
      };

      // Shadow posture: log only. Rule allow: log + run. No UI: the human
      // typed it deliberately - log + run (never hard-block a human command).
      if (posture === "audit" || resolved === "allow" || !ctx.hasUI) {
        record(resolved);
        return undefined;
      }

      const title = resolved === "deny" ? "rule says DENY" : "rule says ASK";
      const body =
        `Policy gate: ${title}\nrule: ${deciding?.id ?? "(default action)"}\nreason: ${reason}\n` +
        `command: ${preview(event.command, 220)}\n\nYou typed this yourself - it is never hard-blocked. Run it?`;
      const ok = await ctx.ui.confirm("Policy gate", body, { blockedKind: "permission" });
      if (ok) {
        record("human-override", "allow", `${reason} (human-override: confirmed and run as typed)`);
        return undefined;
      }
      record(resolved, "deny", `${reason} (cancelled by the human)`);
      return {
        result: { output: "Cancelled by policy gate (human declined the warning).", exitCode: 130, cancelled: true, truncated: false },
      };
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      safe(() => ctx.ui.notify(`policy gate user_bash error (running it - a human typed it): ${msg}`, "warning"));
      return undefined;
    }
  });

  // Outcome capture (§5.6b): every finalized call, including blocked ones.
  pi.on("tool_execution_end", async (event) => {
    try {
      const decisionId = toolCallDecisions.get(event.toolCallId);
      toolCallDecisions.delete(event.toolCallId);
      const details = (event.result as { details?: Record<string, unknown> } | undefined)?.details;
      const exitCode =
        typeof details?.exitCode === "number" ? details.exitCode : typeof details?.code === "number" ? details.code : undefined;
      const mutating = ["write", "edit", "powershell", "bash"].includes(event.toolName);
      recordOutcome(undefined, {
        schema: 2,
        kind: "outcome",
        ts: new Date().toISOString(),
        decisionId,
        toolCallId: event.toolCallId,
        tool: event.toolName,
        isError: Boolean(event.isError),
        durationMs: event.durationMs,
        exitCode,
        mutated: mutating && !event.isError,
      });
    } catch {
      /* outcome logging must never break execution */
    }
  });

  registerPolicyCommand(pi);
}

function buildRecord(ctx: ExtensionContext, o: GateOutcome): DecisionRecord {
  return {
    schema: 2,
    kind: "decision",
    ts: new Date().toISOString(),
    decisionId: o.decisionId,
    sessionId: safe(() => ctx.sessionManager.getSessionId(), undefined),
    cwd: ctx.cwd,
    tool: o.analysis.tool,
    source: "tool_call",
    commandHash: sha256(o.analysis.command),
    commandPreview: preview(o.analysis.command, 240),
    analysis: o.analysis,
    ruleMatched: o.ruleMatched,
    verdict: o.pipelineVerdict,
    enforced: o.verdict,
    reason: o.reason,
    step: o.step,
    posture: o.posture,
    shadow: o.posture === "audit",
    auditSample: o.auditSample || undefined,
    humanDecision: o.humanDecision,
    escalation: { askAlways: state.askAlways, consecutiveAsks: state.consecutiveAsks, sessionAsks: state.sessionAsks },
    ...o.recordExtra,
  };
}

// ---------------------------------------------------------------------------
// /policy command
// ---------------------------------------------------------------------------

function registerPolicyCommand(pi: ExtensionAPI): void {
  pi.registerCommand("policy", {
    description: "Policy gate: status, posture, dry-run (why), proposals",
    getArgumentCompletions: (prefix: string) => {
      const items = [
        "status",
        "posture strict",
        "posture balanced",
        "posture open",
        "posture audit",
        "posture reset",
        "why ",
        "why --judge ",
        "propose",
        "propose accept ",
        "propose discard ",
        "review",
      ];
      return items
        .filter((i) => i.startsWith(prefix))
        .map((value) => ({ value }));
    },
    handler: async (args: string, ctx: ExtensionContext) => {
      const [sub, ...rest] = args.trim().split(/\s+/);
      const cfg = loadConfig(ctx);

      if (sub === "posture") {
        const target = rest[0] as Posture | "reset" | undefined;
        if (!target) {
          say(ctx, `posture: ${cfg.posture} (session override: ${state.postureOverride ?? "none"})`, "info");
          return;
        }
        if (target === "reset") {
          state.postureOverride = undefined;
          say(ctx, "posture session override cleared", "info");
          return;
        }
        if (!POSTURES.includes(target)) {
          say(ctx, `unknown posture '${target}' - use strict|balanced|open|audit|reset`, "error");
          return;
        }
        state.postureOverride = target;
        say(ctx, `posture set to '${target}' for this session (policy.json unchanged - edit the file to make it durable)`, "info");
        return;
      }

      if (sub === "why") {
        const useJudge = rest[0] === "--judge";
        const command = rest.slice(useJudge ? 1 : 0).join(" ");
        if (!command) {
          say(ctx, "usage: /policy why [--judge] <command>", "error");
          return;
        }
        const analysis = analyze({ tool: "powershell", input: { command }, cwd: ctx.cwd, trust: cfg.trust, knownTool: true });
        const env: Environment = cfg.trustEnv !== "unknown" ? cfg.trustEnv : analysis.environment;
        const mctx: MatchContext = {
          tool: "powershell",
          input: command,
          cwd: ctx.cwd,
          withinCwd: !analysis.writesOutsideCwd,
          environment: cfg.trustEnv,
        };
        const evalResult = evaluateRules(cfg.policy, mctx);
        const posture = effectivePosture(cfg.policy);
        const resolved = evalResult.verdict ?? cfg.policy.defaultAction;
        const lines = [
          `posture=${posture} env=${env} family=${analysis.family}${analysis.action ? `/${analysis.action}` : ""}`,
          `destructive=${analysis.destructive} obfuscated=${analysis.obfuscated} creds=${analysis.readsCredentials} outsideCwd=${analysis.writesOutsideCwd}`,
          `rules: ${
            evalResult.matched.length ? evalResult.matched.map((r) => `${r.id}(${r.action})`).join(", ") : "none"
          } -> ${evalResult.verdict ?? `defaultAction ${cfg.policy.defaultAction}`}`,
          `evidence: ${analysis.evidence.join("; ")}`,
        ];
        if (useJudge && resolved === "ask" && posture !== "open") {
          const judged = await judgePhase(
            { tool: "powershell", input: { command }, cwd: ctx.cwd, hasUI: ctx.hasUI, ctx, source: "tool_call", interactive: false },
            cfg,
            posture,
            analysis,
            env,
          );
          if (judged.ok && judged.answers) {
            const outcome = decideVerdict({ posture, ruleVerdict: "ask", judge: "ok", answers: judged.answers, analysis, env });
            const q = judged.answers;
            lines.push(
              `judge: wr=${fmt(q.within_request)} infra=${fmt(q.cloud_infra)} env=${
                q.environment ? `${q.environment.value}(${q.environment.confidence.toFixed(2)})` : "-"
              } sev=${q.severity ? `${q.severity.label}(${q.severity.score.toFixed(2)}@${q.severity.confidence.toFixed(2)})` : "-"} egress=${fmt(
                q.egress,
              )}`,
              `verdict: ${outcome.verdict} at step ${outcome.step} - ${outcome.reason}`,
            );
          } else {
            lines.push(`judge: FAILED - ${judged.error} -> ask (fail-closed)`);
          }
        } else if (!useJudge) {
          lines.push("judge: not consulted (use /policy why --judge <cmd> to adjudicate)");
        }
        say(ctx, lines.join("\n"), "info");
        return;
      }

      if (sub === "propose" || sub === "review") {
        const proposals = loadProposals();
        if (rest[0] === "accept" && rest[1]) return decideProposal(ctx, proposals, rest[1], "accepted");
        if (rest[0] === "discard" && rest[1]) return decideProposal(ctx, proposals, rest[1], "discarded");
        const pending = proposals.filter((pr) => pr.status === "pending");
        if (pending.length === 0) {
          say(ctx, `no pending proposals (${proposalsPath()})`, "info");
          return;
        }
        const body = pending
          .map((pr) =>
            pr.kind === "rule"
              ? `${pr.id}  ${pr.decision}  tool=${pr.tool}\n    ${JSON.stringify(pr.rule)}\n    accept: /policy propose accept ${pr.id}   discard: /policy propose discard ${pr.id}`
              : `${pr.id}  thresholds ${JSON.stringify(pr.thresholds)}\n    ${pr.reason ?? pr.evidence}\n    accept: /policy propose accept ${pr.id}   discard: /policy propose discard ${pr.id}`,
          )
          .join("\n\n");
        say(ctx, `${pending.length} pending proposal(s) - nothing is written to config/ until accepted:\n\n${body}`, "info");
        return;
      }

      // default: status
      const lat = [...state.judgeLatencies].sort((a, b) => a - b);
      const pct = (q: number) => (lat.length ? lat[Math.min(lat.length - 1, Math.floor(q * lat.length))] : 0);
      const binding = judgeBinding();
      const sources = loadPolicy({ cwd: ctx.cwd, projectTrusted: safe(() => ctx.isProjectTrusted(), false) }).sources;
      const lines = [
        `gate: loaded  posture=${cfg.posture}${process.env.PI_TOOLKIT_POSTURE ? " (env override)" : ""}${
          state.postureOverride ? ` (session: ${state.postureOverride})` : ""
        }`,
        `policy: ${cfg.policy.rules.length} rules, defaultAction=${cfg.policy.defaultAction}, sources=${sources.join(" + ") || "repo only"}`,
        `trust: cwd -> ${cfg.trustEnv} (${Object.keys(cfg.trust.projects ?? {}).length} project entries)`,
        `judge: ${
          binding
            ? `${binding.provider}/${binding.id} -> ${binding.fallbacks?.map((f) => `${f.provider}/${f.id}`).join(" -> ") ?? "(no fallback)"} -> ask human`
            : "NOT CONFIGURED (always ask)"
        }`,
        `thresholds: ${JSON.stringify(thresholdsFor(cfg.policy, cfg.posture))}${
          state.tightenedFactor ? ` x${state.tightenedFactor} tightened (${state.tightenedReason ?? ""})` : ""
        }`,
        `session: allows=${state.sessionAllows} denies=${state.sessionDenies} asks=${state.sessionAsks} judgeCalls=${state.judgeCalls} p50=${pct(
          0.5,
        )}ms p95=${pct(0.95)}ms spend=$${state.spendUsd.toFixed(4)}${state.askAlways ? " [ASK-ALWAYS]" : ""}`,
        `ledger: ${ledgerPath()}`,
        cfg.errors.length ? `errors:\n  ${cfg.errors.join("\n  ")}` : "config: ok",
        `next: /policy why <cmd> | /policy posture <p> | /policy propose | /calibration | /suite status`,
      ];
      say(ctx, lines.join("\n"), cfg.errors.length ? "warning" : "info");
    },
  });
}

function fmt(v: { value: boolean; p: number; confident: boolean } | undefined): string {
  return v ? `${v.value ? "T" : "F"}(${v.p.toFixed(2)}${v.confident ? "" : "?"})` : "-";
}

async function decideProposal(
  ctx: ExtensionContext,
  proposals: Proposal[],
  id: string,
  status: "accepted" | "discarded",
): Promise<void> {
  const p = proposals.find((x) => x.id === id || x.id.startsWith(id));
  if (!p) {
    say(ctx, `no proposal '${id}'`, "error");
    return;
  }
  p.status = status;
  if (status === "accepted" && p.rule) {
    try {
      const path = join(repoRoot(), "config", "policy.json");
      const policy = JSON.parse(readFileSync(path, "utf8")) as PolicyFile;
      if (!policy.rules.some((r) => r.id === p.rule!.id)) policy.rules.push(p.rule!);
      writeFileSync(path, JSON.stringify(policy, null, 2), "utf8");
      saveProposals(proposals);
      say(ctx, `accepted: rule ${p.rule.id} written to config/policy.json (review the diff, then /reload)`, "info");
      return;
    } catch (e) {
      p.status = "pending";
      saveProposals(proposals);
      say(ctx, `failed to write rule: ${(e as Error).message}`, "error");
      return;
    }
  }
  if (status === "accepted" && p.thresholds) {
    try {
      const path = join(repoRoot(), "config", "policy.json");
      const policy = JSON.parse(readFileSync(path, "utf8")) as PolicyFile & { thresholds?: Record<string, unknown> };
      policy.thresholds = { ...policy.thresholds, ...p.thresholds };
      writeFileSync(path, JSON.stringify(policy, null, 2), "utf8");
      saveProposals(proposals);
      say(ctx, "accepted: thresholds written to config/policy.json", "info");
      return;
    } catch (e) {
      p.status = "pending";
      saveProposals(proposals);
      say(ctx, `failed to write thresholds: ${(e as Error).message}`, "error");
      return;
    }
  }
  saveProposals(proposals);
  say(ctx, `proposal ${p.id} ${status}`, "info");
}
