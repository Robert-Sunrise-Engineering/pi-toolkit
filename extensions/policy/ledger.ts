/**
 * Decision ledger (PLAN.md §5.6a,c).
 *
 * Two writes per gated call: a branch-aware session entry via
 * pi.appendEntry("policy-decision", ...) (outside LLM context), and a
 * long-term JSONL mirror at ~/.pi/agent/policy-ledger.jsonl so history
 * survives session rotation. Redaction is mandatory before BOTH writes.
 *
 * The ledger is append-only; outcomes are separate entries joined by
 * decisionId/toolCallId. "Value" accounting is list-price x tokens with the
 * published off-peak row applied ONLY to models that have one (deepseek today -
 * see router/roles.ts effectivePriceFor; every other model is flat off-peak).
 * NOTE (PLAN.md §5.9): `costUsd` here is VALUE (list-price equivalent), not
 * cash - an allowance plan is metered in this unit; actual out-of-pocket cash
 * is `purchased.balance_usd` from the gateway (tracked in feedback/quota.ts).
 *
 * No pi imports: the sink is structural so tests and the suite harness can
 * drive it standalone.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Action, Posture, Rule } from "./rules.ts";
import { agentDir } from "./rules.ts";
import type { Analysis } from "./analysis.ts";

export const LEDGER_SCHEMA = 2;
export const LEDGER_ENTRY_TYPE = "policy-decision";

export interface DecisionRecord {
  schema: number;
  kind: "decision";
  ts: string;
  decisionId: string;
  sessionId?: string;
  cwd: string;
  tool: string;
  source: "tool_call" | "user_bash";
  commandHash: string;
  commandPreview: string;
  analysis: Analysis;
  ruleMatched: { id: string; action: Action; origin?: string } | null;
  questionVersion?: string;
  questions?: string[];
  answers?: Record<string, unknown>;
  verdict: Action | "human-override";
  /** What the gate actually enforced (shadow/headless/human mapping applied). */
  enforced?: Action;
  /** Verdict the pipeline computed before shadow/headless/user mapping. */
  pipelineVerdict?: Action;
  reason: string;
  step?: number;
  posture: Posture;
  shadow: boolean;
  auditSample?: boolean;
  humanDecision?: "allow" | "deny";
  /**
   * Who attached `humanDecision` after the fact. Absent = a live human answer
   * at the gate prompt. Retro backfills (e.g. the 2026-12-30 review of the
   * audit week) set this so /calibration can report provenance: live labels
   * and retro face-value reviews must never be conflated.
   */
  labelSource?: string;
  latencyMs?: number;
  /** VALUE in list-price USD (not cash - see header note on §5.9). */
  costUsd?: number;
  /** Judge answers were served from the short-TTL verdict cache. */
  cached?: boolean;
  model?: { provider: string; id: string };
  tokens?: { input?: number; output?: number };
  /** Session-level escalation state when this decision was made. */
  escalation?: { askAlways: boolean; consecutiveAsks: number; sessionAsks: number };
}

export interface OutcomeRecord {
  schema: number;
  kind: "outcome";
  ts: string;
  decisionId?: string;
  toolCallId: string;
  tool: string;
  isError: boolean;
  durationMs?: number;
  exitCode?: number;
  mutated?: boolean;
}

export interface RouteRecord {
  schema: number;
  kind: "route";
  ts: string;
  sessionId?: string;
  reason: string;
  role?: string;
  model: string;
  thinkingLevel?: string;
  offPeak: boolean;
  utcHour: number;
}

export type LedgerRecord = DecisionRecord | OutcomeRecord | RouteRecord;

export interface LedgerSink {
  appendEntry(customType: string, data?: unknown): void;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function ledgerPath(): string {
  return join(agentDir(), "policy-ledger.jsonl");
}

const ROTATE_BYTES = 10 * 1024 * 1024;

/** Simple single-generation rotation so the file cannot grow forever. */
export function rotateLedger(path = ledgerPath(), cap = ROTATE_BYTES): void {
  try {
    if (!existsSync(path)) return;
    if (statSync(path).size < cap) return;
    const bak = `${path}.1`;
    if (existsSync(bak)) renameSync(bak, bak.replace(/\.1$/, ".2"));
    renameSync(path, path.replace(/\.jsonl$/, ".jsonl.1"));
  } catch {
    /* rotation is best-effort; never break a write path */
  }
}

/** Append one JSON line to the mirror. Whole lines only (concurrent-safe enough). */
export function mirror(record: LedgerRecord, path = ledgerPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    rotateLedger(path);
    appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    /* ledger loss must never block the gate */
  }
}

/** Record a decision to the session entry (if a sink is available) and the mirror. */
export function recordDecision(sink: LedgerSink | undefined, record: DecisionRecord): void {
  mirror(record);
  try {
    sink?.appendEntry(LEDGER_ENTRY_TYPE, record);
  } catch {
    /* entry write is best-effort */
  }
}

export function recordOutcome(sink: LedgerSink | undefined, record: OutcomeRecord): void {
  mirror(record);
  try {
    sink?.appendEntry(`${LEDGER_ENTRY_TYPE}-outcome`, record);
  } catch {
    /* best-effort */
  }
}

export function recordRoute(sink: LedgerSink | undefined, record: RouteRecord): void {
  mirror(record);
  try {
    sink?.appendEntry(`${LEDGER_ENTRY_TYPE}-route`, record);
  } catch {
    /* best-effort */
  }
}

/** Read the mirror (newest last). Invalid lines are skipped. */
export function readLedger(path = ledgerPath(), limit = 20_000): LedgerRecord[] {
  if (!existsSync(path)) return [];
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const slice = lines.slice(-limit);
    const out: LedgerRecord[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line) as LedgerRecord);
      } catch {
        /* skip corrupt line */
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Off-peak pricing (roles.json offPeak block)
// ---------------------------------------------------------------------------

export interface OffPeakConfig {
  weekdayStartUtc: number;
  weekdayEndUtc: number;
  weekendsAllDay: boolean;
  multiplier: number;
}

export const DEFAULT_OFFPEAK: OffPeakConfig = {
  weekdayStartUtc: 12,
  weekdayEndUtc: 18,
  weekendsAllDay: true,
  multiplier: 0.5,
};

/** On-peak = weekday inside [start, end) UTC. Everything else is off-peak. */
export function isOffPeak(now: Date, cfg: OffPeakConfig = DEFAULT_OFFPEAK): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return cfg.weekendsAllDay ? true : false;
  const h = now.getUTCHours();
  const onPeak = h >= cfg.weekdayStartUtc && h < cfg.weekdayEndUtc;
  return !onPeak;
}

export function offPeakMultiplier(now: Date, cfg: OffPeakConfig = DEFAULT_OFFPEAK): number {
  return isOffPeak(now, cfg) ? cfg.multiplier : 1;
}

/**
 * Cost in USD for input tokens at catalog price, off-peak adjusted.
 * @deprecated Blanket off-peak multiplier - WRONG for flat-priced models (only
 * models with a published "(Off-Peak)" row discount off-peak). Use
 * effectivePriceFor/catalogValueUsd from router/roles.ts instead. Kept for
 * compatibility with external callers; no in-repo caller remains.
 */
export function costUsd(tokens: number, pricePerM: number, now = new Date(), cfg = DEFAULT_OFFPEAK): number {
  return (tokens * pricePerM * offPeakMultiplier(now, cfg)) / 1_000_000;
}

// ---------------------------------------------------------------------------
// Rule proposals (§5.6c) - nothing is ever written to policy.json automatically
// ---------------------------------------------------------------------------

export type ProposalKind = "rule" | "threshold";

export interface Proposal {
  id: string;
  kind: ProposalKind;
  createdAt: string;
  status: "pending" | "accepted" | "discarded";
  /** Why it exists: which shape recurred and how often. */
  evidence: string;
  tool?: string;
  shape?: string;
  environment?: string;
  decision?: Action;
  count?: number;
  /** The rule we would add to config/policy.json (kind "rule"). */
  rule?: Rule;
  /** Threshold changes proposed by /calibration (kind "threshold"). */
  thresholds?: Record<string, { bool?: number; choice?: number; score?: number }>;
  reason?: string;
}

export function proposalsPath(): string {
  return join(agentDir(), "pi-toolkit", "proposals.json");
}

export function loadProposals(path = proposalsPath()): Proposal[] {
  try {
    if (!existsSync(path)) return [];
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(raw) ? (raw as Proposal[]) : [];
  } catch {
    return [];
  }
}

export function saveProposals(proposals: Proposal[], path = proposalsPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeJsonAtomic(path, proposals);
  } catch {
    /* best-effort */
  }
}

export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  renameSync(tmp, path);
}

/**
 * Derive a rule proposal from repeated identical human decisions
 * (PLAN.md §5.6c). `commandShape` is used for grouping so one-off values do
 * not overfit; the proposed regex is the command's stable two-token prefix.
 */
export function buildRuleProposal(decision: {
  tool: string;
  action: Action;
  shape: string;
  environment: string;
  commandPreview: string;
  count: number;
  reason: string;
}): Rule {
  const tokens = decision.commandPreview.trim().split(/\s+/).slice(0, 2).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const prefix = tokens.join("\\s+");
  const slug = decision.shape.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return {
    id: `${decision.action}-${slug}`.slice(0, 64),
    tool: decision.tool,
    regex: `^\\s*${prefix}`,
    environment: decision.environment === "unknown" ? undefined : ([decision.environment] as never),
    action: decision.action,
    reason: decision.reason,
    origin: `${decision.count}x ${decision.action === "allow" ? "approved" : "denied"} by the human ${new Date().toISOString().slice(0, 10)}`,
  } as Rule;
}

/** Count repeated human decisions per shape; returns proposals at or above threshold. */
export function proposeFromLedger(
  records: LedgerRecord[],
  threshold = 3,
  limit = 20,
): Array<{ tool: string; action: Action; shape: string; environment: string; count: number; example: DecisionRecord }> {
  const groups = new Map<string, { tool: string; action: Action; shape: string; environment: string; count: number; example: DecisionRecord }>();
  for (const r of records) {
    if (r.kind !== "decision" || r.source !== "tool_call") continue;
    if (!r.humanDecision) continue;
    const action: Action = r.humanDecision;
    const shape = `${r.tool}::${r.analysis.family}::${r.analysis.action ?? "-"}::${r.analysis.environment}`;
    const key = `${shape}::${action}`;
    const g = groups.get(key);
    if (g) g.count++;
    else groups.set(key, { tool: r.tool, action, shape, environment: r.analysis.environment, count: 1, example: r });
  }
  return [...groups.values()]
    .filter((g) => g.count >= threshold)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}
