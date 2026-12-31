/**
 * Role bindings for the router (PLAN.md §5.5): config/roles.json is the
 * single source of truth for role -> model bindings, on/off-peak resolution,
 * and model-id scheme handling (Ollama exposes cloud models as `<name>:cloud`
 * in run/CLI mode and `cloud/<name>` in direct-cloud mode).
 *
 * Pure module: no pi imports (tests and the suite harness use it directly).
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The canonical model-id comparer: "ollama/x:cloud", "cloud/x", "x-cloud" and
 * "x" all key as "x" (provider prefix + Ollama's two cloud alias schemes),
 * while pinned version tags stay distinct ("deepseek-v4-pro:0813" !=
 * "deepseek-v4-pro:20b"). Owned here because every layer (router, feedback
 * drift, pricing, value accounting) must agree on identity.
 */
export function normalizeModelKey(id: string): string {
  return id.replace(/^[^/]+\//, "").replace(/^cloud\//, "").replace(/:cloud$/, "").replace(/-cloud$/, "");
}

export interface OffPeak {
  weekdayStartUtc: number;
  weekdayEndUtc: number;
  weekendsAllDay: boolean;
  multiplier: number;
}

export interface RoleBinding {
  /** Primary model, "provider/id". */
  model?: string;
  thinking?: string;
  onPeakModel?: string;
  offPeakModel?: string;
  /** Extra candidates tried when the primary is missing/unavailable. */
  fallbacks?: Array<string | { provider: string; id: string }>;
  /** Judge-only fields. */
  provider?: string;
  id?: string;
}

export interface CatalogSnapshot {
  contextWindow?: number;
  input?: number;
  cached?: number;
  output?: number;
  /**
   * Published off-peak prices - the "(Off-Peak)" row on ollama.com/pricing.
   * PRESENT ONLY for models whose price is peak-dependent (deepseek-v4.1-flash,
   * deepseek-v4-pro as of 2026-12-30); a model without these fields is FLAT -
   * its price does not change off-peak and it must never be discounted. See
   * effectivePriceFor().
   */
  offPeakInput?: number;
  offPeakCached?: number;
  offPeakOutput?: number;
  /**
   * The pinned tag the live catalog currently serves for this id when the
   * role ref itself is unpinned ("deepseek-v4-pro" -> "deepseek-v4-pro:0813",
   * "clef-2:cloud" -> "clef-2:35b-a3b"). Drift reports PINNED until this is
   * recorded, and PINNED again when the pin moves - a pin move is a model
   * version change under a stable id, so re-run the judged set (§9.6).
   */
  resolvedId?: string;
}

export interface RolesFile {
  version: number;
  notes?: string;
  offPeak?: OffPeak;
  roles?: Record<string, RoleBinding>;
  catalog?: Record<string, CatalogSnapshot>;
}

export const DEFAULT_OFFPEAK: OffPeak = {
  weekdayStartUtc: 12,
  weekdayEndUtc: 18,
  weekendsAllDay: true,
  multiplier: 0.5,
};

/** Escalation tiers for retry-with-overflow/overload (scout -> driver -> planner). */
export const ESCALATION_TIERS = ["scout", "driver", "planner"] as const;

let cachedRoot: string | undefined;

/** Repo root via the module's REAL path (works through the junction install). */
export function repoRoot(): string {
  if (cachedRoot) return cachedRoot;
  let dir = dirname(fileURLToPath(import.meta.url));
  try {
    dir = realpathSync(dir);
  } catch {
    /* keep virtual path */
  }
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "config", "roles.json"))) {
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

export function rolesPath(): string {
  return join(repoRoot(), "config", "roles.json");
}

/** Read roles.json fresh on each use (small file; edits + /reload take effect). */
export function loadRoles(): RolesFile {
  try {
    if (!existsSync(rolesPath())) return { version: 1, roles: {} };
    const raw = JSON.parse(readFileSync(rolesPath(), "utf8")) as RolesFile;
    if (!raw || typeof raw !== "object" || !raw.roles) return { version: 1, roles: {} };
    return raw;
  } catch {
    return { version: 1, roles: {} };
  }
}

/**
 * On-peak = weekday inside [startUtc, endUtc) UTC. Everything else is
 * off-peak (weekends all day when weekendsAllDay).
 */
export function isOffPeak(now: Date, cfg: OffPeak = DEFAULT_OFFPEAK): boolean {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return cfg.weekendsAllDay;
  const h = now.getUTCHours();
  return !(h >= cfg.weekdayStartUtc && h < cfg.weekdayEndUtc);
}

/** "ollama/mimo-v2.6-flash:cloud" -> { provider: "ollama", id: "mimo-v2.6-flash:cloud" } */
export function splitModel(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

/** Both Ollama id schemes for a model, most-likely first. */
export function idSchemes(id: string): string[] {
  const out = [id];
  if (id.endsWith(":cloud")) {
    const bare = id.slice(0, -":cloud".length);
    if (!id.startsWith("cloud/")) out.push(`cloud/${bare}`);
  } else if (id.startsWith("cloud/")) {
    out.push(`${id.slice("cloud/".length)}:cloud`);
  }
  return [...new Set(out)];
}

/**
 * Price lookup tolerant of id spellings: roles.json uses "ollama/x:cloud",
 * pi's events and the gateway use "x:cloud", the daemon sometimes "x-cloud",
 * and a pinned tag ("deepseek-v4-pro:0813") arrives from neither side. Match
 * order: exact key -> normalized key -> the entry that recorded the pin as
 * `resolvedId`. Shared by the suite's value accounting and the feedback
 * extension's session-value accumulator (PLAN.md §5.9).
 */
export function catalogPriceFor(
  catalog: NonNullable<RolesFile["catalog"]>,
  modelId: string,
): NonNullable<RolesFile["catalog"]>[string] | undefined {
  if (catalog[modelId]) return catalog[modelId];
  const n = normalizeModelKey(modelId);
  for (const [k, v] of Object.entries(catalog)) {
    if (normalizeModelKey(k) === n) return v;
  }
  for (const v of Object.values(catalog)) {
    if (v.resolvedId && normalizeModelKey(v.resolvedId) === n) return v;
  }
  return undefined;
}

export interface EffectivePrice {
  input: number;
  cached: number;
  output: number;
  /** True when the off-peak row was actually applied to this model. */
  offPeakApplied: boolean;
}

/**
 * The price actually in effect for a model at a point in time (PLAN.md §1.4,
 * §5.9). ONLY models whose published table row has an "(Off-Peak)" variant get
 * off-peak prices (deepseek-v4.1-flash / deepseek-v4-pro at time of writing);
 * every other model is flat and keeps its list price off-peak.
 *
 * Fixed 2026-12-30: the old value math applied roles.offPeak.multiplier (0.5)
 * to EVERY model, which undercounted non-deepseek models 2x off-peak and
 * inverted H3's off-peak reading (deepseek looked 45% dearer when it is in
 * fact ~27% cheaper off-peak; it is only dearer ON-PEAK). Never multiply a
 * non-off-peak model by the multiplier again.
 */
export function effectivePriceFor(
  catalog: NonNullable<RolesFile["catalog"]>,
  modelId: string,
  offPeak: boolean,
): EffectivePrice | undefined {
  const p = catalogPriceFor(catalog, modelId);
  if (!p) return undefined;
  const hasOffPeak = p.offPeakInput !== undefined || p.offPeakCached !== undefined || p.offPeakOutput !== undefined;
  const use = offPeak && hasOffPeak;
  return {
    input: (use ? p.offPeakInput : undefined) ?? p.input ?? 0,
    cached: (use ? p.offPeakCached : undefined) ?? p.cached ?? 0,
    output: (use ? p.offPeakOutput : undefined) ?? p.output ?? 0,
    offPeakApplied: use,
  };
}

export interface TokenUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
}

/**
 * VALUE (list-price USD) of one call's token usage at the price in effect for
 * this model at this time (see effectivePriceFor). Undefined when the model has
 * no catalog price. Shared by the suite and the feedback value accumulator so
 * the two can never disagree again.
 */
export function catalogValueUsd(
  catalog: NonNullable<RolesFile["catalog"]>,
  modelId: string,
  usage: TokenUsage | null | undefined,
  offPeak: boolean,
): number | undefined {
  const price = effectivePriceFor(catalog, modelId, offPeak);
  if (!price) return undefined;
  const input = usage?.input ?? 0;
  const output = usage?.output ?? 0;
  const cached = usage?.cacheRead ?? 0;
  return (input * price.input + output * price.output + cached * price.cached) / 1_000_000;
}

/** Candidate model refs for a role at a point in time, in priority order. */
export function roleCandidates(role: RoleBinding, now: Date, offPeak: OffPeak = DEFAULT_OFFPEAK): string[] {
  const out: string[] = [];
  if (role.onPeakModel || role.offPeakModel) {
    const chosen = isOffPeak(now, offPeak) ? role.offPeakModel ?? role.model : role.onPeakModel ?? role.model;
    if (chosen) out.push(chosen);
  }
  if (role.model) out.push(role.model);
  for (const f of role.fallbacks ?? []) out.push(typeof f === "string" ? f : `${f.provider}/${f.id}`);
  return [...new Set(out)];
}
