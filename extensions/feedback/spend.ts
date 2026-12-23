/**
 * Spend cross-check (optional second signal for the drift alarm, PLAN.md §8.2).
 *
 * WHAT IT IS: Ollama's official usage API reports what we were ACTUALLY
 * CHARGED per model (`GET /api/usage?group_by=model`, bearer key):
 *
 *   { totals: { usage_usd, input_tokens, cached_input_tokens, output_tokens,
 *               groups: [ { model, usage_usd, input_tokens, ... } ] },
 *     buckets: [ { from, until, partial?, ...groups } ], granularity: hour|day }
 *
 * We subtract the part of the bill we can predict from the snapshot (cached
 * and output tokens at snapshot prices) and solve the rest for the INPUT
 * price. That derived price is compared with the roles.json snapshot:
 *
 *   S = m * (I_nc*P_in + C*P_cached + O*P_output) / 1e6
 *   => P_in(m) = (S*1e6/m - C*P_cached - O*P_output) / I_nc
 *
 * `m` is the on/off-peak multiplier (roles.json offPeak.multiplier = 0.5).
 * Because P_in decreases as m grows, the unknown peak-mix gives an INTERVAL
 * [P_in(1), P_in(mult)] instead of a point - we alarm only when that interval
 * is DISJOINT from the snapshot's plausible band [mult*P_snap, P_snap], so an
 * unknown on/off-peak mix can never manufacture a false alarm.
 *
 * The `24h` range has HOUR granularity, so full on-peak hours (weekday
 * 12:00-18:00 UTC) can be isolated: there m == 1 is KNOWN and the interval
 * collapses to a point - much more sensitive. That path is preferred when it
 * has enough non-cached tokens; otherwise we fall back to the 30d band test.
 *
 * Requires OLLAMA_API_KEY (created at ollama.com/settings/keys). Without it -
 * or if the API fails - the spend cross-check is SKIPPED and only the
 * list-price alarm (feedback/pricing.ts, ollama.com/pricing) runs. This module
 * must never fail the drift check.
 */

import { isOffPeak, DEFAULT_OFFPEAK, type OffPeak } from "../router/roles.ts";
import type { RolesFile } from "../router/roles.ts";

export const USAGE_URL = "https://ollama.com/api/usage";

export interface UsageMetrics {
  request_count?: number;
  usage_usd?: number;
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
}

export interface UsageGroup extends UsageMetrics {
  model: string;
}

export interface UsageBucket extends UsageMetrics {
  from: string;
  until: string;
  partial?: boolean;
  groups?: UsageGroup[];
}

export interface UsageResponse {
  range: string;
  granularity: "hour" | "day";
  group_by?: string;
  from: string;
  until: string;
  totals: UsageMetrics & { groups?: UsageGroup[]; remainder?: UsageMetrics };
  buckets: UsageBucket[];
}

/** Per-1M USD prices from the roles.json catalog snapshot. */
export interface SnapshotPrices {
  input?: number;
  cached?: number;
  output?: number;
}

// --- transport ---------------------------------------------------------------

/** Fetch usage for one range. Throws on auth/network/shape errors. */
export async function fetchOllamaUsage(
  apiKey: string,
  range: "24h" | "7d" | "30d",
  timeoutMs = 5000,
): Promise<UsageResponse> {
  const res = await fetch(`${USAGE_URL}?range=${range}&group_by=model`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`usage api ${res.status} (OLLAMA_API_KEY rejected)`);
  if (!res.ok) throw new Error(`usage api ${res.status}`);
  const body = (await res.json()) as UsageResponse;
  if (!body || typeof body !== "object" || !body.totals || !Array.isArray(body.buckets)) {
    throw new Error("usage api: unexpected shape (no totals/buckets)");
  }
  return body;
}

export function apiKeyFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  const key = env.OLLAMA_API_KEY?.trim();
  return key ? key : undefined;
}

// --- pure math ---------------------------------------------------------------

export interface DerivedInputPrice {
  /** Cheapest plausible input price (assumes m = 1, all on-peak). */
  lo: number;
  /** Dearest plausible input price (assumes m = off-peak multiplier). */
  hi: number;
  /** Non-cached input tokens the estimate rests on. */
  nonCached: number;
}

/**
 * Solve the spend equation for the input price over the plausible multiplier
 * range [mult, 1]. Undefined when the data cannot support an estimate.
 */
export function deriveInputPrice(m: UsageMetrics, prices: SnapshotPrices, mult = 0.5): DerivedInputPrice | undefined {
  const input = m.input_tokens ?? 0;
  const cached = m.cached_input_tokens ?? 0;
  const output = m.output_tokens ?? 0;
  const usd = m.usage_usd ?? 0;
  const nonCached = input - cached;
  if (nonCached <= 0 || usd <= 0) return undefined;
  if (cached > 0 && typeof prices.cached !== "number") return undefined; // cannot subtract the cache part
  if (output > 0 && typeof prices.output !== "number") return undefined; // cannot subtract the output part
  const tail = cached * (prices.cached ?? 0) + output * (prices.output ?? 0);
  const at = (mFactor: number): number => ((usd * 1e6) / mFactor - tail) / nonCached;
  const lo = Math.max(0, at(1)); // m = 1 -> smallest plausible price
  const hi = Math.max(0, at(Math.min(1, Math.max(mult, 1e-6)))); // m = mult -> largest
  return { lo: Math.min(lo, hi), hi: Math.max(lo, hi), nonCached };
}

export interface SpendCompareOptions {
  /** Relative tolerance (default 15%). */
  tol?: number;
  /** Off-peak multiplier from roles.json (default 0.5). */
  mult?: number;
  /** True when m == 1 is known (on-peak hour buckets): compare tightly. */
  precise?: boolean;
}

export interface SpendVerdict {
  status: "ok" | "SPEND DRIFT" | "insufficient";
  detail?: string;
}

const fmt = (n: number) => `$${n.toFixed(3)}`;

/**
 * Alarm only when the derived interval and the snapshot band are DISJOINT.
 * Overlap (including "we can't tell which peak mix this was") = ok.
 */
export function compareSpend(
  derived: DerivedInputPrice,
  snapshotInput: number,
  opts: SpendCompareOptions = {},
): SpendVerdict {
  const tol = opts.tol ?? 0.15;
  const mult = opts.mult ?? 0.5;
  const precise = opts.precise === true;

  const bandLo = precise ? snapshotInput * (1 - tol) : snapshotInput * mult * (1 - tol);
  const bandHi = snapshotInput * (1 + tol);
  const where = precise ? "on-peak hours (m=1 known)" : `peak mix m in [${mult}, 1]`;

  if (derived.hi < bandLo) {
    return {
      status: "SPEND DRIFT",
      detail: `we were charged LESS than the snapshot allows: derived ${fmt(derived.lo)}-${fmt(derived.hi)} vs list band ${fmt(bandLo)}-${fmt(bandHi)} (${where}) - snapshot price is stale/high`,
    };
  }
  if (derived.lo > bandHi) {
    return {
      status: "SPEND DRIFT",
      detail: `we were charged MORE than the snapshot allows: derived ${fmt(derived.lo)}-${fmt(derived.hi)} vs list band ${fmt(bandLo)}-${fmt(bandHi)} (${where}) - price rose, update the roles.json snapshot`,
    };
  }
  return { status: "ok", detail: `derived ${fmt(derived.lo)}-${fmt(derived.hi)} overlaps list band ${fmt(bandLo)}-${fmt(bandHi)} (${where})` };
}

// --- bucket helpers ----------------------------------------------------------

const HOUR_MS = 3_600_000;

/** Full, non-partial buckets whose START HOUR is on-peak (m == 1 known). */
export function onPeakBuckets(buckets: UsageBucket[], cfg: OffPeak = DEFAULT_OFFPEAK): UsageBucket[] {
  return (buckets ?? []).filter((b) => {
    const start = Date.parse(b.from);
    const end = Date.parse(b.until);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    if (end - start !== HOUR_MS) return false; // day buckets / trimmed buckets: peak mix unknown
    if (b.partial) return false;
    return !isOffPeak(new Date(start), cfg); // isOffPeak === false means on-peak
  });
}

/** Sum a model's metrics across buckets (groups are top-10 + per-bucket). */
export function metricsForModel(buckets: UsageBucket[], modelId: string): UsageMetrics {
  const out: UsageMetrics = { request_count: 0, usage_usd: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
  for (const b of buckets) {
    for (const g of b.groups ?? []) {
      if (normalize(g.model) !== modelId) continue;
      out.request_count = (out.request_count ?? 0) + (g.request_count ?? 0);
      out.usage_usd = (out.usage_usd ?? 0) + (g.usage_usd ?? 0);
      out.input_tokens = (out.input_tokens ?? 0) + (g.input_tokens ?? 0);
      out.cached_input_tokens = (out.cached_input_tokens ?? 0) + (g.cached_input_tokens ?? 0);
      out.output_tokens = (out.output_tokens ?? 0) + (g.output_tokens ?? 0);
    }
  }
  return out;
}

export function groupForModel(totals: UsageResponse["totals"], modelId: string): UsageGroup | undefined {
  return (totals.groups ?? []).find((g) => normalize(g.model) === modelId);
}

/** "ollama/x:cloud" / "cloud/x" / "x" all compare as "x". */
export function normalize(id: string): string {
  return id.replace(/^[^/]+\//, "").replace(/^cloud\//, "").replace(/:cloud$/, "");
}

// --- report ------------------------------------------------------------------

export interface SpendRow {
  model: string;
  status: "ok" | "SPEND DRIFT" | "insufficient";
  /** Which signal produced the verdict. */
  path?: "on-peak 24h" | "band 30d" | "band 24h";
  detail?: string;
}

export interface SpendReport {
  rows: SpendRow[];
  source: string;
}

export interface SpendOptions {
  /** Minimum non-cached input tokens before we trust an estimate. */
  minTokens?: number;
  tol?: number;
  offPeak?: OffPeak;
}

/**
 * Pure analysis: for every catalog model that shows up in the usage data,
 * derive its effective input price and compare with the snapshot.
 * Prefer the precise on-peak-hour path; fall back to the band test.
 */
export function computeSpendDrift(
  roles: RolesFile,
  usage24: UsageResponse | undefined,
  usage30: UsageResponse | undefined,
  opts: SpendOptions = {},
): SpendRow[] {
  const minTokens = opts.minTokens ?? 20_000;
  const tol = opts.tol ?? 0.15;
  const offPeak = opts.offPeak ?? roles.offPeak ?? DEFAULT_OFFPEAK;
  const catalog = roles.catalog ?? {};
  const rows: SpendRow[] = [];

  // Which models appear in usage AND have a snapshot price to check against?
  const candidates = new Map<string, { key: string; prices: SnapshotPrices }>();
  const consider = (model: string): void => {
    for (const [key, snap] of Object.entries(catalog)) {
      if (normalize(key) !== normalize(model)) continue;
      if (typeof snap.input !== "number") continue;
      if (!candidates.has(normalize(key))) candidates.set(normalize(key), { key, prices: snap });
    }
  };
  for (const g of usage24?.totals.groups ?? []) consider(g.model);
  for (const g of usage30?.totals.groups ?? []) consider(g.model);
  // Hour buckets carry the per-model groups too (totals.groups may be absent
  // in some responses) - the precise path reads them.
  for (const b of usage24?.buckets ?? []) for (const g of b.groups ?? []) consider(g.model);
  for (const b of usage30?.buckets ?? []) for (const g of b.groups ?? []) consider(g.model);

  for (const [modelId, { key, prices }] of candidates) {
    // 1. Precise path: full on-peak hours in the 24h range -> m == 1 known.
    if (usage24?.granularity === "hour") {
      const onPeak = metricsForModel(onPeakBuckets(usage24.buckets, offPeak), modelId);
      const derived = deriveInputPrice(onPeak, prices, 1);
      if (derived && derived.nonCached >= minTokens && typeof prices.input === "number") {
        const v = compareSpend(derived, prices.input, { tol, mult: offPeak.multiplier, precise: true });
        rows.push({ model: key, status: v.status, path: "on-peak 24h", detail: v.detail });
        continue;
      }
    }
    // 2. Band path: 30d totals (or 24h totals) with unknown peak mix.
    const total = groupForModel(usage30?.totals ?? usage24?.totals ?? {}, modelId);
    const derived = deriveInputPrice(total ?? {}, prices, offPeak.multiplier);
    if (!derived || derived.nonCached < minTokens) {
      rows.push({
        model: key,
        status: "insufficient",
        detail: `only ${derived?.nonCached ?? total?.input_tokens ?? 0} non-cached input tokens (need ${minTokens}) - not enough spend data to derive a price`,
      });
      continue;
    }
    const v = compareSpend(derived, prices.input as number, { tol, mult: offPeak.multiplier });
    rows.push({ model: key, status: v.status, path: usage30 ? "band 30d" : "band 24h", detail: v.detail });
  }

  return rows;
}

/**
 * Best-effort: fetch (24h + 30d, in parallel, one may fail), analyze, and
 * NEVER throw - an absent key or a failed call degrades to a note in `source`,
 * leaving the list-price alarm untouched.
 */
export async function loadSpendReport(
  roles: RolesFile,
  opts: { apiKey?: string; timeoutMs?: number; env?: Record<string, string | undefined>; spend?: SpendOptions } = {},
): Promise<SpendReport> {
  const apiKey = opts.apiKey ?? apiKeyFromEnv(opts.env);
  if (!apiKey) return { rows: [], source: "skipped (set OLLAMA_API_KEY to enable the spend cross-check)" };

  const timeoutMs = opts.timeoutMs ?? 5000;
  const [r24, r30] = await Promise.allSettled([fetchOllamaUsage(apiKey, "24h", timeoutMs), fetchOllamaUsage(apiKey, "30d", timeoutMs)]);
  const u24 = r24.status === "fulfilled" ? r24.value : undefined;
  const u30 = r30.status === "fulfilled" ? r30.value : undefined;
  if (!u24 && !u30) {
    const why = r24.status === "rejected" ? r24.reason : r30.status === "rejected" ? r30.reason : "no data";
    return { rows: [], source: `ollama.com/api/usage unavailable: ${(why as Error)?.message ?? why}` };
  }
  const rows = computeSpendDrift(roles, u24, u30, opts.spend);
  const notes: string[] = [];
  if (!u24) notes.push("24h range failed (on-peak path skipped)");
  if (!u30) notes.push("30d range failed (band path skipped)");
  return {
    rows,
    source: `ollama.com/api/usage (${u24 ? "24h on-peak" : "24h n/a"} + ${u30 ? "30d band" : "30d n/a"}${notes.length ? "; " + notes.join("; ") : ""})`,
  };
}
