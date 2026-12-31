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
 * `m` is the peak multiplier (roles.json offPeak.multiplier = 0.5) and applies
 * ONLY to models with a published "(Off-Peak)" row (deepseek today, see
 * router/roles.ts effectivePriceFor) - a flat-priced model always uses m = 1.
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
import type { QuotaSnapshot } from "./quota.ts";

export const USAGE_URL = "https://ollama.com/api/usage";
export const DEFAULT_LOCAL_HOST = "http://127.0.0.1:11434";

/** OLLAMA_HOST convention: bare host, host:port, or a full URL. */
export function localHost(env: Record<string, string | undefined> = process.env): string {
  const h = env.OLLAMA_HOST?.trim().replace(/\/+$/, "");
  if (!h) return DEFAULT_LOCAL_HOST;
  return /^https?:\/\//.test(h) ? h : `http://${h}`;
}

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
  /** Present only for models with a published "(Off-Peak)" row. */
  offPeakInput?: number;
  offPeakCached?: number;
  offPeakOutput?: number;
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

// --- local gateway (no API key: the daemon forwards its signed-in session) ---

/**
 * `GET http://127.0.0.1:11434/api/usage?range=...&group_by=model` works
 * WITHOUT a bearer key (verified on daemon 0.40.25) and returns the same
 * envelope as ollama.com - but on this daemon the groups carry only
 * `{model, request_count}`: no usage_usd, no tokens. So the gateway is the
 * source for ACTIVITY and ALLOWANCE, while price derivation needs either a
 * daemon that relays usage_usd/tokens or the API-key path below.
 */
export async function fetchLocalUsage(range: "24h" | "7d" | "30d", host = DEFAULT_LOCAL_HOST, timeoutMs = 5000): Promise<UsageResponse> {
  const res = await fetch(`${host}/api/usage?range=${range}&group_by=model`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`local usage api ${res.status}`);
  const body = (await res.json()) as UsageResponse;
  if (!body || typeof body !== "object" || !body.totals || !Array.isArray(body.buckets)) {
    throw new Error("local usage api: unexpected shape");
  }
  return body;
}

/** Both response shapes: the daemon's {included,purchased} and the documented {balance_usd,allowance_usd,period}. */
export interface BalanceInfo {
  included?: {
    session?: { remaining_percent?: number; resets_at?: string };
    weekly?: { remaining_percent?: number; resets_at?: string };
  };
  purchased?: { balance_usd?: number };
  balance_usd?: number;
  allowance_usd?: number;
  period?: string;
}

export async function fetchLocalBalance(host = DEFAULT_LOCAL_HOST, timeoutMs = 5000): Promise<BalanceInfo> {
  const res = await fetch(`${host}/api/balance`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`local balance api ${res.status}`);
  return (await res.json()) as BalanceInfo;
}

/** Usage metrics are "usable" for price derivation only when they carry dollars AND tokens. */
export function hasUsableMetrics(usage: UsageResponse | undefined): boolean {
  return (usage?.totals.groups ?? []).some(
    (g) => (g.usage_usd ?? 0) > 0 && (g.input_tokens ?? 0) > 0,
  );
}

function shortUtc(s: string | undefined): string {
  if (!s) return "";
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):(\d{2})/.exec(s);
  return m ? `${m[1]}Z` : s;
}

/** "session 80.5% left (resets ...), weekly 74.2% left, purchased balance $0.00" */
export function formatBalance(b: BalanceInfo | undefined): string | undefined {
  if (!b) return undefined;
  const parts: string[] = [];
  const sess = b.included?.session;
  const week = b.included?.weekly;
  if (typeof sess?.remaining_percent === "number") {
    parts.push(`session ${sess.remaining_percent.toFixed(1)}% left${sess.resets_at ? ` (resets ${shortUtc(sess.resets_at)})` : ""}`);
  }
  if (typeof week?.remaining_percent === "number") {
    parts.push(`weekly ${week.remaining_percent.toFixed(1)}% left${week.resets_at ? ` (resets ${shortUtc(week.resets_at)})` : ""}`);
  }
  if (typeof b.purchased?.balance_usd === "number") parts.push(`purchased balance $${b.purchased.balance_usd.toFixed(2)}`);
  if (typeof b.balance_usd === "number") parts.push(`balance $${b.balance_usd.toFixed(2)}`);
  if (typeof b.allowance_usd === "number") parts.push(`allowance $${b.allowance_usd.toFixed(2)}${b.period ? ` ${b.period}` : ""}`);
  return parts.length ? parts.join(", ") : undefined;
}

/** "mimo-v2.6-flash 1055, clef-2:35b-a3b 227, ... +2 more (total 1677 requests, 24h)" */
export function summarizeCounts(usage: UsageResponse | undefined, limit = 6): string | undefined {
  const groups = usage?.totals.groups;
  if (!groups?.length) return undefined;
  const sorted = [...groups].sort((a, b) => (b.request_count ?? 0) - (a.request_count ?? 0));
  const top = sorted.slice(0, limit).map((g) => `${g.model} ${g.request_count ?? 0}`);
  const extra = sorted.length > limit ? ` +${sorted.length - limit} more` : "";
  const total = typeof usage?.totals.request_count === "number" ? ` (total ${usage.totals.request_count} requests, ${usage.range})` : "";
  return `${top.join(", ")}${extra}${total}`;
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
  const where = precise
    ? "on-peak hours (m=1 known)"
    : mult >= 1
      ? "flat price (no off-peak row)"
      : `peak mix m in [${mult}, 1]`;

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
  /** Keyless context from the local gateway: activity counts + allowance. */
  context?: string[];
  /** Raw gateway balance/usage sample for quota history (feedback/quota.ts). */
  snapshot?: QuotaSnapshot;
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
    // Only a model with a published off-peak row can bill below list off-peak;
    // flat-priced models always use m = 1 (2026-12-30: the blanket multiplier
    // wrongly widened every flat model's band and could mask real drift).
    const hasOffPeak = prices.offPeakInput !== undefined || prices.offPeakOutput !== undefined;
    const mult = hasOffPeak ? offPeak.multiplier : 1;
    // 1. Precise path: full on-peak hours in the 24h range -> m == 1 known.
    if (usage24?.granularity === "hour") {
      const onPeak = metricsForModel(onPeakBuckets(usage24.buckets, offPeak), modelId);
      const derived = deriveInputPrice(onPeak, prices, 1);
      if (derived && derived.nonCached >= minTokens && typeof prices.input === "number") {
        const v = compareSpend(derived, prices.input, { tol, mult, precise: true });
        rows.push({ model: key, status: v.status, path: "on-peak 24h", detail: v.detail });
        continue;
      }
    }
    // 2. Band path: 30d totals (or 24h totals) with unknown peak mix.
    const total = groupForModel(usage30?.totals ?? usage24?.totals ?? {}, modelId);
    const derived = deriveInputPrice(total ?? {}, prices, mult);
    if (!derived || derived.nonCached < minTokens) {
      rows.push({
        model: key,
        status: "insufficient",
        detail: `only ${derived?.nonCached ?? total?.input_tokens ?? 0} non-cached input tokens (need ${minTokens}) - not enough spend data to derive a price`,
      });
      continue;
    }
    const v = compareSpend(derived, prices.input as number, { tol, mult });
    rows.push({ model: key, status: v.status, path: usage30 ? "band 30d" : "band 24h", detail: v.detail });
  }

  return rows;
}

/**
 * Layered source selection (never throws):
 *   1. local gateway, no key needed - context (activity + allowance) always,
 *      derivation too IF it relays usage_usd/tokens;
 *   2. ollama.com/api/usage with OLLAMA_API_KEY - derivation when the gateway
 *      only reports request counts (the case on daemon 0.40.25);
 *   3. neither -> rows stay empty and `source` says why. The list-price
 *      alarm (feedback/pricing.ts) is unaffected either way.
 */
export interface BuildSpendInput {
  roles: RolesFile;
  local?: { u24?: UsageResponse; u30?: UsageResponse; balance?: BalanceInfo; error?: string };
  remote?: { u24?: UsageResponse; u30?: UsageResponse; error?: string };
  hasApiKey?: boolean;
  spend?: SpendOptions;
  snapshot?: QuotaSnapshot;
}

export function buildSpendReport(input: BuildSpendInput): SpendReport {
  const { roles, local, remote, spend } = input;
  const carry = input.snapshot ? { snapshot: input.snapshot } : {};
  const context: string[] = [];

  if (local?.error) context.push(`local gateway: ${local.error}`);
  const counts = summarizeCounts(local?.u24) ?? summarizeCounts(local?.u30);
  if (counts) context.push(`activity by model: ${counts}`);
  const balance = formatBalance(local?.balance);
  if (balance) context.push(`allowance: ${balance}`);

  const localRich = hasUsableMetrics(local?.u24) || hasUsableMetrics(local?.u30);
  const remoteRich = hasUsableMetrics(remote?.u24) || hasUsableMetrics(remote?.u30);

  if (localRich) {
    return { rows: computeSpendDrift(roles, local?.u24, local?.u30, spend), source: "local gateway (relays usage_usd + tokens, no API key needed)", context, ...carry };
  }
  if (remoteRich) {
    const notes: string[] = ["ollama.com/api/usage with OLLAMA_API_KEY (gateway reports request counts only)"];
    if (!remote?.u24) notes.push("24h range failed, on-peak path skipped");
    if (!remote?.u30) notes.push("30d range failed, band path skipped");
    return { rows: computeSpendDrift(roles, remote?.u24, remote?.u30, spend), source: notes.join("; "), context, ...carry };
  }

  let source: string;
  if (remote?.error) source = `price derivation unavailable: ${remote.error}`;
  else if (input.hasApiKey) source = "price derivation unavailable (no usage_usd/tokens in either source)";
  else if (local && (local.u24 || local.u30))
    source =
      "price derivation skipped: the gateway reports request counts only (no usage_usd/tokens) - set OLLAMA_API_KEY for dollar-level checks";
  else source = "skipped (local gateway unreachable and no OLLAMA_API_KEY)";
  return { rows: [], source, context, ...carry };
}

/**
 * Best-effort entry point: query the local gateway first (keyless), fall back
 * to ollama.com only when a key exists AND the gateway cannot derive prices.
 * Never throws - a failed call degrades to a note in `source`/`context`.
 */
export async function loadSpendReport(
  roles: RolesFile,
  opts: {
    apiKey?: string;
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    localHost?: string;
    sessionId?: string;
    spend?: SpendOptions;
  } = {},
): Promise<SpendReport> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const apiKey = opts.apiKey ?? apiKeyFromEnv(opts.env);
  const host = opts.localHost ?? localHost(opts.env);

  const [r24, r30, rb] = await Promise.allSettled([
    fetchLocalUsage("24h", host, timeoutMs),
    fetchLocalUsage("30d", host, timeoutMs),
    fetchLocalBalance(host, timeoutMs),
  ]);
  const local = {
    u24: r24.status === "fulfilled" ? r24.value : undefined,
    u30: r30.status === "fulfilled" ? r30.value : undefined,
    balance: rb.status === "fulfilled" ? rb.value : undefined,
    error: r24.status === "rejected" ? String((r24.reason as Error)?.message ?? r24.reason) : undefined,
  };

  // Raw balance+usage sample for quota history (PLAN.md §5.9) - recorded by
  // callers via feedback/quota.ts, never inside this pure-ish fetch path.
  const snapshot: QuotaSnapshot | undefined = local.balance
    ? {
        ts: new Date().toISOString(),
        sessionId: opts.sessionId,
        session: local.balance.included?.session,
        weekly: local.balance.included?.weekly,
        purchasedUsd: local.balance.purchased?.balance_usd ?? local.balance.balance_usd,
        requests24h: local.u24?.totals.request_count,
        source: host,
      }
    : undefined;

  let remote: BuildSpendInput["remote"];
  const localRich = hasUsableMetrics(local.u24) || hasUsableMetrics(local.u30);
  if (apiKey && !localRich) {
    const [q24, q30] = await Promise.allSettled([
      fetchOllamaUsage(apiKey, "24h", timeoutMs),
      fetchOllamaUsage(apiKey, "30d", timeoutMs),
    ]);
    remote = {
      u24: q24.status === "fulfilled" ? q24.value : undefined,
      u30: q30.status === "fulfilled" ? q30.value : undefined,
      error:
        q24.status === "rejected" && q30.status === "rejected"
          ? `ollama.com/api/usage: ${String((q24.reason as Error)?.message ?? q24.reason)}`
          : undefined,
    };
  }

  return buildSpendReport({ roles, local, remote, hasApiKey: !!apiKey, spend: opts.spend, snapshot });
}
