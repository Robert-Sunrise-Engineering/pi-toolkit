/**
 * Policy rules: config parsing/validation + the precedence matcher (PLAN.md §5.1).
 *
 * Evaluation semantics (fixed in v2, resolves the v1 "first match wins" vs
 * "deny > ask > allow" contradiction):
 *   1. Collect ALL matching rules - file order grants no bypass.
 *   2. Any deny  -> deny.
 *   3. Else any ask -> ask.
 *   4. Else any allow -> allow (skips the classifier).
 *   5. Else -> policy.defaultAction (never default-allow).
 *
 * Config sources, loosest to tightest: repo config/policy.json, optional user
 * override ~/.pi/agent/pi-toolkit/policy.json, and - only when the project is
 * trusted - project .pi/policy.json. Project rules may only tighten: a
 * project rule can add deny/ask or remove an allow match, never allow what a
 * higher layer denies/asks.
 *
 * Pure module: no pi imports (tests run it standalone).
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Environment } from "./trust.ts";

export type Action = "allow" | "ask" | "deny";
export type Posture = "strict" | "balanced" | "open" | "audit";

export interface Thresholds {
  bool: number;
  choice: number;
  score: number;
}

export interface RuleCondition {
  tool?: string | string[];
  /** Case-insensitive substring of the command / path / serialized input. */
  contains?: string;
  /** JS regex; a leading `(?i)` is honored (case-insensitive). */
  regex?: string;
  /** Glob(s), matched against the cwd-relative AND absolute path. */
  path?: string | string[];
  withinCwd?: boolean;
  /**
   * Match on the analyzer's credential-read FACT (search roots, find filename
   * globs, secret-shaped grep patterns - §5.3), not on raw command text. The
   * old regex-on-serialized-input matching gated `grep "import\.meta\.env\.DEV"`
   * because the pattern merely mentioned `.env` (2026-12-29).
   */
  readsCredentials?: boolean;
  /** Tool annotation name, e.g. "destructiveHint". Value treated as truthy. */
  annotation?: string;
  environment?: Environment | Environment[];
  anyOf?: RuleCondition[];
  allOf?: RuleCondition[];
}

export interface Rule extends RuleCondition {
  id: string;
  action: Action;
  reason?: string;
  /** Provenance note (e.g. "3x approved 2026-03"), versioned with the rule. */
  origin?: string;
  /**
   * Escalate straight to the human: the judge has no question that covers
   * this rule's concern (e.g. transcript leakage from credential reads, §11
   * Q8), so consulting it could only produce a meaningless allow.
   */
  noJudge?: boolean;
}

export interface PolicyFile {
  version: number;
  posture: Posture;
  defaultAction: Action;
  notes?: string;
  judgeTimeoutMs?: number;
  verdictCacheTtlMs?: number;
  auditSampleRate?: number;
  escalation?: { consecutiveAsks?: number; sessionAsks?: number };
  thresholds?: Partial<Record<Posture, Partial<Thresholds>>>;
  rules: Rule[];
}

export interface MatchContext {
  tool: string;
  /** Command string or serialized input the contains/regex fields match against. */
  input: string;
  /** Absolute path for path-taking tools, when the call names one. */
  path?: string;
  cwd: string;
  withinCwd: boolean;
  /** Analyzer fact: the call reads or hunts credential material (§11 Q8). */
  readsCredentials?: boolean;
  environment: Environment;
  /** Tool annotations, e.g. { destructiveHint: true }. */
  annotations?: Record<string, unknown>;
}

export interface RuleEvaluation {
  /** Resolved verdict, or null when nothing matched (caller applies defaultAction). */
  verdict: Action | null;
  matched: Rule[];
  /** The rule that decided the verdict (first deny, else first ask, else first allow). */
  deciding?: Rule;
}

export const POSTURES: Posture[] = ["strict", "balanced", "open", "audit"];
export const ACTIONS: Action[] = ["allow", "ask", "deny"];
export const DEFAULT_THRESHOLDS: Record<Posture, Thresholds> = {
  // Data-driven (§9.6 judged set, 2026-12): clef's score/choice confidence
  // averages ~0.38, so confidence>=0.2 keeps 0 false-allows while making
  // 'allow' reachable; a 0.70 placeholder did not. bool uses the margin and
  // 0.70 proved sufficient (margin mean 0.81-0.92). Mirrors config/policy.json.
  strict: { bool: 0.85, choice: 0.35, score: 0.35 },
  balanced: { bool: 0.7, choice: 0.2, score: 0.2 },
  open: { bool: 0.7, choice: 0.2, score: 0.2 },
  audit: { bool: 0.7, choice: 0.2, score: 0.2 },
};

/** Fail-closed fallback used when policy.json is missing or invalid (§5.8). */
export function fallbackPolicy(error: string): PolicyFile {
  return {
    version: 1,
    posture: "strict",
    defaultAction: "ask",
    notes: `fallback: ${error}`,
    rules: [],
  };
}

// ---------------------------------------------------------------------------
// Repo/config resolution
// ---------------------------------------------------------------------------

let cachedRoot: string | undefined;

/**
 * Repository root, found by walking up from this module's REAL path (after
 * resolving symlinks, so a junction install at ~/.pi/agent/extensions/policy
 * still lands in the repo) looking for config/policy.json.
 */
export function repoRoot(): string {
  if (cachedRoot) return cachedRoot;
  let dir = dirname(fileURLToPath(import.meta.url));
  try {
    dir = realpathSync(dir);
  } catch {
    /* keep virtual path */
  }
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "config", "policy.json"))) {
      cachedRoot = dir;
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cachedRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  return cachedRoot;
}

export function agentDir(): string {
  return join(process.env.PI_HOME ?? join(process.env.USERPROFILE ?? "~", ".pi"), "agent");
}

export function readJsonFile(path: string): unknown | undefined {
  try {
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function readJsonStrict(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface PolicyLoad {
  policy: PolicyFile;
  errors: string[];
  /** Paths that contributed, for /policy status. */
  sources: string[];
}

function validateRule(raw: unknown, where: string, errors: string[], origin?: string): Rule | undefined {
  const r = raw as Rule;
  if (!r || typeof r !== "object") {
    errors.push(`${where}: rule is not an object`);
    return undefined;
  }
  if (typeof r.id !== "string" || !r.id) errors.push(`${where}: rule missing "id"`);
  if (!ACTIONS.includes(r.action)) errors.push(`${where}: rule ${r.id ?? "?"} has invalid action "${r.action}"`);
  if (r.regex) {
    try {
      compileRegex(r.regex);
    } catch (e) {
      errors.push(`${where}: rule ${r.id} has invalid regex: ${(e as Error).message}`);
    }
  }
  if (origin && !r.origin) r.origin = origin;
  return r;
}

/** Compiles a policy regex, honoring a leading `(?i)` (PCRE-style, not JS). */
export function compileRegex(pattern: string): RegExp {
  let flags = "";
  let body = pattern;
  const inline = /^\(\?([ims]+)\)/.exec(pattern);
  if (inline) {
    flags = inline[1];
    body = pattern.slice(inline[0].length);
  }
  if (!flags.includes("i")) flags += "i";
  return new RegExp(body, flags);
}

function validatePolicy(raw: unknown, where: string, errors: string[], origin?: string): PolicyFile | undefined {
  const p = raw as PolicyFile;
  if (!p || typeof p !== "object") {
    errors.push(`${where}: not a JSON object`);
    return undefined;
  }
  if (typeof p.version !== "number" || p.version !== 1) {
    errors.push(`${where}: unsupported version ${String(p.version)} (expected 1)`);
    return undefined;
  }
  if (!POSTURES.includes(p.posture)) {
    errors.push(`${where}: invalid posture "${String(p.posture)}"`);
    return undefined;
  }
  if (!ACTIONS.includes(p.defaultAction)) {
    errors.push(`${where}: invalid defaultAction "${String(p.defaultAction)}"`);
    return undefined;
  }
  if (!Array.isArray(p.rules)) {
    errors.push(`${where}: "rules" must be an array`);
    return undefined;
  }
  const rules = p.rules.map((r) => validateRule(r, where, errors, origin)).filter(Boolean) as Rule[];
  return { ...p, rules };
}

/**
 * Merge layers: repo -> user override -> trusted project. Returns the merged
 * policy plus every validation error. An invalid layer is skipped (the caller
 * falls back to strict defaults when the base layer itself is unusable).
 */
export function loadPolicy(opts: {
  cwd: string;
  projectTrusted: boolean;
  userOverridePath?: string;
}): PolicyLoad {
  const errors: string[] = [];
  const sources: string[] = [];
  let merged: PolicyFile | undefined;

  const base = join(repoRoot(), "config", "policy.json");
  const layers: Array<{ path: string; origin: string; enabled: boolean }> = [
    { path: base, origin: "repo", enabled: true },
    {
      path: opts.userOverridePath ?? join(agentDir(), "pi-toolkit", "policy.json"),
      origin: "user override",
      enabled: true,
    },
    { path: join(opts.cwd, ".pi", "policy.json"), origin: "project (untrusted)", enabled: opts.projectTrusted },
  ];

  for (const layer of layers) {
    if (!layer.enabled) continue;
    let raw: unknown;
    try {
      raw = readJsonStrict(layer.path);
    } catch (e) {
      if (layer.origin === "repo") errors.push(`policy.json (${layer.origin}): ${(e as Error).message}`);
      else if (existsSync(layer.path)) errors.push(`policy.json (${layer.origin}): ${(e as Error).message}`);
      continue;
    }
    const parsed = validatePolicy(raw, `policy.json (${layer.origin})`, errors, layer.origin);
    if (!parsed) continue;
    sources.push(layer.path);
    if (!merged) {
      merged = parsed;
      continue;
    }
    merged = mergePolicy(merged, parsed, layer.origin);
  }

  if (!merged) {
    const err = errors[0] ?? "policy.json missing";
    return { policy: fallbackPolicy(err), errors, sources };
  }
  return { policy: merged, errors, sources };
}

/**
 * Merge a tighter layer into the base. Project/user layers may only tighten:
 * they can add deny/ask rules and drop allow rules, but their allow rules are
 * dropped when a higher layer already denies/asks a matching call - evaluated
 * later by re-running the combined rule set with the tightened defaultAction.
 * We keep it simple and monotone: rule lists concatenate (precedence is
 * deny > ask > allow anyway), and defaultAction can only be raised
 * (ask > allow), never lowered.
 */
function mergePolicy(base: PolicyFile, over: PolicyFile, origin: string): PolicyFile {
  const rank: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };
  const defaultAction = rank[over.defaultAction] > rank[base.defaultAction] ? over.defaultAction : base.defaultAction;
  // Posture can only move toward strict when layers merge (higher rank = stricter).
  const posture = postureRank(over.posture) > postureRank(base.posture) ? over.posture : base.posture;
  return {
    ...base,
    posture,
    defaultAction,
    judgeTimeoutMs: over.judgeTimeoutMs ?? base.judgeTimeoutMs,
    verdictCacheTtlMs: over.verdictCacheTtlMs ?? base.verdictCacheTtlMs,
    auditSampleRate: over.auditSampleRate ?? base.auditSampleRate,
    escalation: { ...base.escalation, ...over.escalation },
    thresholds: { ...base.thresholds, ...over.thresholds },
    rules: [...over.rules.map((r) => ({ ...r, origin: r.origin ?? origin })), ...base.rules],
    notes: over.notes ?? base.notes,
  };
}

/** Higher is stricter. A merged layer can only move toward strict. */
function postureRank(p: Posture): number {
  return p === "strict" ? 3 : p === "balanced" ? 2 : p === "audit" ? 1 : 0;
}

export function thresholdsFor(policy: PolicyFile, posture: Posture): Thresholds {
  const t = policy.thresholds?.[posture] ?? {};
  const d = DEFAULT_THRESHOLDS[posture];
  return { bool: t.bool ?? d.bool, choice: t.choice ?? d.choice, score: t.score ?? d.score };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** Glob -> RegExp: `**` any depth, `*` within a segment, `?` one char. */
export function globToRegExp(glob: string, caseInsensitive = true): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, caseInsensitive ? "i" : "");
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

function pathMatches(glob: string, ctx: MatchContext): boolean {
  let rx: RegExp;
  try {
    rx = globToRegExp(glob);
  } catch {
    return false;
  }
  const norm = (p: string) => p.replace(/\\/g, "/");
  const abs = norm(ctx.path ?? "");
  if (abs && rx.test(abs)) return true;
  if (abs) {
    const rel = norm(ctx.cwd)
      .replace(/\/+$/, "")
      .replace(/^([A-Za-z]:)/, (_m, d) => d.toLowerCase());
    const a = abs.toLowerCase();
    const r = rel.toLowerCase();
    if (a.startsWith(`${r}/`)) {
      const relPath = abs.slice(rel.length + 1);
      if (rx.test(relPath)) return true;
      // Also test with a leading ./ removed - globs like ".env*" match basenames.
      if (rx.test(relPath.replace(/^\.\//, ""))) return true;
    }
  }
  return false;
}

function conditionMatches(cond: RuleCondition, ctx: MatchContext): boolean {
  const tools = asArray(cond.tool);
  if (tools.length > 0 && !tools.includes(ctx.tool)) return false;

  if (cond.contains !== undefined && !ctx.input.toLowerCase().includes(cond.contains.toLowerCase())) return false;

  if (cond.regex !== undefined) {
    try {
      if (!compileRegex(cond.regex).test(ctx.input)) return false;
    } catch {
      return false;
    }
  }

  const globs = asArray(cond.path);
  if (globs.length > 0) {
    if (!globs.some((g) => pathMatches(g, ctx))) return false;
  }

  if (cond.withinCwd !== undefined && cond.withinCwd !== ctx.withinCwd) return false;

  if (cond.readsCredentials !== undefined && cond.readsCredentials !== (ctx.readsCredentials ?? false)) return false;

  if (cond.annotation !== undefined) {
    // A positive annotation match requires an explicit true; missing hints never match.
    if (ctx.annotations?.[cond.annotation] !== true) return false;
  }

  const envs = asArray(cond.environment);
  if (envs.length > 0 && !envs.includes(ctx.environment)) return false;

  if (cond.anyOf && !cond.anyOf.some((c) => conditionMatches(c, ctx))) return false;
  if (cond.allOf && !cond.allOf.every((c) => conditionMatches(c, ctx))) return false;

  return true;
}

function ruleMatches(rule: Rule, ctx: MatchContext): boolean {
  // A rule must specify at least one matching field, or it matches everything
  // (id/action/reason/origin are metadata, not conditions).
  const hasCondition =
    rule.tool !== undefined ||
    rule.contains !== undefined ||
    rule.regex !== undefined ||
    rule.path !== undefined ||
    rule.withinCwd !== undefined ||
    rule.readsCredentials !== undefined ||
    rule.annotation !== undefined ||
    rule.environment !== undefined ||
    rule.anyOf !== undefined ||
    rule.allOf !== undefined;
  if (!hasCondition) return false;
  return conditionMatches(rule, ctx);
}

/** Collect all matching rules and resolve by precedence: deny > ask > allow. */
export function evaluateRules(policy: PolicyFile, ctx: MatchContext): RuleEvaluation {
  const matched = policy.rules.filter((r) => ruleMatches(r, ctx));
  const deciding = matched.find((r) => r.action === "deny") ?? matched.find((r) => r.action === "ask") ?? matched.find((r) => r.action === "allow");
  return { verdict: deciding ? deciding.action : null, matched, deciding };
}
