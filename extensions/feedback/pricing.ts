/**
 * Independent price source for the drift alarm (PLAN.md §8.2 "price changed").
 *
 * WHY THIS FILE EXISTS: there are exactly three price sources in the loop and
 * none of them can detect a change by itself -
 *
 *   1. pi's model registry for Ollama chat models is HARDCODED to
 *      `cost: {input: 0, output: 0, ...}` (@ollama/pi/src/catalog.ts) - it
 *      will always say "0", so comparing snapshot vs registry flags every
 *      model (the false alarm we just fixed) or, if we skip 0, never fires.
 *   2. Classifier (clef) costs come from OUR OWN ~/.pi/agent/models.json,
 *      which is a copy of config/models.json - comparing it to the roles.json
 *      snapshot is comparing the file to itself.
 *   3. The local daemon (/api/tags) carries no pricing at all.
 *
 * The only source outside our own repo is https://ollama.com/pricing - a
 * single HTML table: one row per model, `/library/<name>` link, then Input /
 * Cached input / Output columns, plus occasional "(Off-Peak)" rows at half
 * price. So the alarm fetches that (or reads its cache) and diffs it against
 * config/roles.json `catalog`.
 *
 * Failure policy: a fetch/parse failure must NEVER read as "price unchanged"
 * and never as "price changed" - it degrades to "price check skipped" with
 * the cache age (see drift.ts priceCheckSkipped).
 *
 * Nothing here writes to roles.json: a change is reported for human review
 * (PLAN.md §8.2: propose, never auto-swap).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir } from "../policy/rules.ts";
import { normalizeModelKey } from "../router/roles.ts";

export { normalizeModelKey };

export const PRICING_URL = "https://ollama.com/pricing";

/** Per-1M-token USD prices for one model, as published by ollama.com. */
export interface PriceRow {
  input: number;
  cached?: number;
  output?: number;
  /**
   * Present when the page has a separate "(Off-Peak)" row for this model.
   * Only peak-priced models carry one (deepseek-v4.1-flash, deepseek-v4-pro
   * as of 2026-12-30); its cells are input/cached/output like the main row.
   */
  offPeakInput?: number;
  offPeakCached?: number;
  offPeakOutput?: number;
}

export type PriceTable = Record<string, PriceRow>;

/**
 * Parse the pricing table. Pure + fixture-testable (markup WILL change).
 *
 * Row shape (verified 2026-12):
 *   <tr> <td><a href="/library/deepseek-v4-pro">deepseek-v4-pro</a></td>
 *        <td>$1.32</td> <td>$0.044</td> <td>$3.96</td> </tr>
 *   <tr> <td><a ...>deepseek-v4-pro (Off-Peak)</a></td> <td>$0.66</td> ... </tr>
 *
 * Cells are positional [model, input, cached, output] and a cell may hold a
 * literal "-" instead of a price (clef has no cached/output price), so values
 * are read per cell - never by collecting every "$" in the row, which would
 * shift a missing cached price onto the output column.
 */
export function parsePricingHtml(html: string): PriceTable {
  const out: PriceTable = {};
  const offPeakPending: Array<{ name: string; input: number; cached?: number; output?: number }> = [];
  const rows = html.match(/<tr[\s\S]*?<\/tr>/g) ?? [];

  const cellMoney = (cells: string[], i: number): number | undefined => {
    const cell = cells[i];
    if (cell === undefined) return undefined;
    const m = /\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)/.exec(cell);
    return m ? Number.parseFloat(m[1].replace(/,/g, "")) : undefined;
  };

  for (const row of rows) {
    const link = /href="\/library\/([^"#?]+)"/.exec(row);
    if (!link) continue;
    const name = link[1];
    const cells = [...row.matchAll(/<td[\s\S]*?<\/td>/g)].map((m) => m[0].replace(/<[^>]+>/g, " ").trim());
    if (cells.length < 2) continue; // header rows use <th>
    const input = cellMoney(cells, 1);
    if (input === undefined) continue;

    if (/off-peak/i.test(cells[0])) {
      offPeakPending.push({ name, input, cached: cellMoney(cells, 2), output: cellMoney(cells, 3) });
      continue;
    }
    if (out[name]) continue; // first occurrence wins
    out[name] = { input, cached: cellMoney(cells, 2), output: cellMoney(cells, 3) };
  }

  for (const p of offPeakPending) {
    if (!out[p.name]) continue;
    out[p.name].offPeakInput = p.input;
    out[p.name].offPeakCached = p.cached;
    out[p.name].offPeakOutput = p.output;
  }
  return out;
}

/** Fetch + parse. Throws on network error, non-200, or an empty table. */
export async function fetchOllamaPrices(url = PRICING_URL, timeoutMs = 5000): Promise<PriceTable> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "pi-toolkit drift check" } });
  if (!res.ok) throw new Error(`pricing fetch ${res.status}`);
  const table = parsePricingHtml(await res.text());
  if (Object.keys(table).length === 0) throw new Error("pricing table parsed to 0 rows (markup changed?)");
  return table;
}

// --- cache: ~/.pi/agent/pi-toolkit/prices.json ------------------------------

export interface PriceCache {
  fetchedAt: string;
  url: string;
  prices: PriceTable;
}

export const PRICE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function pricesPath(): string {
  return join(agentDir(), "pi-toolkit", "prices.json");
}

export function readPriceCache(path = pricesPath()): PriceCache | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const raw = JSON.parse(readFileSync(path, "utf8")) as PriceCache;
    if (!raw?.prices || typeof raw.fetchedAt !== "string") return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export function writePriceCache(prices: PriceTable, path = pricesPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const cache: PriceCache = { fetchedAt: new Date().toISOString(), url: PRICING_URL, prices };
    writeFileSync(path, JSON.stringify(cache, null, 2), "utf8");
  } catch {
    /* a broken cache must not break the drift check */
  }
}

export interface LivePrices {
  prices: PriceTable;
  /** Human-readable provenance for the drift report, e.g. "ollama.com/pricing @ 2026-12-23T..." */
  source: string;
  /** Set when the live fetch failed and a (stale) cache was used instead. */
  stale?: boolean;
  error?: string;
}

/**
 * Cache-first: reuse a fresh cache, otherwise fetch, otherwise fall back to a
 * stale cache. Never throws - an unavailable price source degrades to the
 * stale cache or to an empty table + error, which the drift check renders as
 * "price check skipped", never as a false alarm.
 */
export async function loadLivePrices(opts: { maxAgeMs?: number; timeoutMs?: number; path?: string } = {}): Promise<LivePrices> {
  const { maxAgeMs = PRICE_CACHE_MAX_AGE_MS, timeoutMs = 5000, path = pricesPath() } = opts;
  const cached = readPriceCache(path);
  const age = cached ? Date.now() - Date.parse(cached.fetchedAt) : Number.POSITIVE_INFINITY;

  if (cached && age <= maxAgeMs) {
    return { prices: cached.prices, source: `${PRICING_URL} (cached ${new Date(cached.fetchedAt).toISOString()})` };
  }
  try {
    const prices = await fetchOllamaPrices(PRICING_URL, timeoutMs);
    writePriceCache(prices, path);
    return { prices, source: `${PRICING_URL} (fetched just now)` };
  } catch (e) {
    const error = (e as Error)?.message ?? String(e);
    if (cached) {
      return {
        prices: cached.prices,
        source: `${PRICING_URL} (STALE cache ${new Date(cached.fetchedAt).toISOString()})`,
        stale: true,
        error,
      };
    }
    return { prices: {}, source: `${PRICING_URL} unavailable (${error})`, error };
  }
}

/**
 * Look a model id up in a price table. Both sides key via normalizeModelKey
 * (roles.ts - the canonical comparer), because roles.json uses
 * "ollama/mimo-v2.6-flash:cloud" while the page says "mimo-v2.6-flash".
 */
export function priceFor(table: PriceTable, id: string): PriceRow | undefined {
  return table[normalizeModelKey(id)] ?? table[id];
}
