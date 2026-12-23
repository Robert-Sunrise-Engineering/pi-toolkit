/**
 * Model drift detection (PLAN.md §8.2, M6): compare the roles.json catalog
 * snapshot against the live catalog and propose - never auto-swap.
 *
 * Flags: role model missing, price changed, context window changed, and new
 * unassigned models. Pure module: pi's registry output is passed in as plain
 * entries, so tests and the suite harness can drive it.
 *
 * Price sources, in order (see feedback/pricing.ts for WHY the registry alone
 * cannot fire this alarm):
 *   1. `livePrices` - the published ollama.com table, when the caller could
 *      fetch/cache it. This is the independent source that makes the alarm
 *      possible.
 *   2. pi's registry price, when the provider actually reports one (> 0).
 *   3. Neither -> the comparison is SKIPPED (priceCheckSkipped), never guessed.
 */

import type { RolesFile } from "../router/roles.ts";

export interface LiveEntry {
  provider: string;
  id: string;
  contextWindow?: number;
  input?: number;
  output?: number;
}

export interface DriftRow {
  role: string;
  model: string;
  status: "ok" | "MISSING" | "PRICE CHANGED" | "CONTEXT CHANGED";
  detail?: string;
}

export interface DriftReport {
  ts: string;
  rows: DriftRow[];
  newUnassigned: string[];
  changed: boolean;
  /**
   * How many price comparisons were skipped because the provider reports
   * cost 0 (pi's Ollama provider hardcodes cost:{input:0,...} - see
   * @ollama/pi/src/catalog.ts). 0 means "unknown/not billed per token",
   * NOT "free now", so treating it as a change would cry wolf on every row.
   */
  priceCheckSkipped?: number;
  /** Where the live prices came from, e.g. "https://ollama.com/pricing (cached ...)". */
  priceSource?: string;
  /**
   * Optional spend cross-check (extensions/feedback/spend.ts): effective
   * input prices derived from ollama.com/api/usage vs the snapshot. Set only
   * when OLLAMA_API_KEY is present; absence leaves the list-price alarm alone.
   */
  spendRows?: Array<{ model: string; status: "ok" | "SPEND DRIFT" | "insufficient"; path?: string; detail?: string }>;
  spendSource?: string;
  /** Keyless context lines (local gateway): activity counts + allowance. */
  spendContext?: string[];
}

function splitRef(ref: string): { provider: string; id: string } {
  const i = ref.indexOf("/");
  return i > 0 ? { provider: ref.slice(0, i), id: ref.slice(i + 1) } : { provider: "", id: ref };
}

function findLive(live: LiveEntry[], provider: string, id: string): LiveEntry | undefined {
  return live.find((e) => e.id === id && (!provider || e.provider === provider)) ?? live.find((e) => e.id === id);
}

const MONEY = (n: number | undefined) => (typeof n === "number" ? `$${n.toFixed(3)}` : "?");

/** "ollama/x:cloud" / "cloud/x" / "x" all compare as "x" (two Ollama id schemes). */
function normalizeModelKey(id: string): string {
  return id.replace(/^[^/]+\//, "").replace(/^cloud\//, "").replace(/:cloud$/, "");
}

export interface DriftOptions {
  /** Published per-1M prices keyed by model name (ollama.com/pricing). */
  livePrices?: Record<string, { input: number; output?: number }>;
  /** Provenance string for PRICE CHANGED details. */
  priceSource?: string;
  /** Spend cross-check result (from feedback/spend.ts); shown as its own section. */
  spendRows?: DriftReport["spendRows"];
  spendSource?: string;
  spendContext?: string[];
}

/** Compare roles.json bindings + snapshot against the live catalog. */
export function computeDrift(roles: RolesFile, live: LiveEntry[], opts: DriftOptions = {}): DriftReport {
  const rows: DriftRow[] = [];
  const snapshot = roles.catalog ?? {};
  const assignedIds = new Set<string>();
  let priceCheckSkipped = 0;

  for (const [roleName, binding] of Object.entries(roles.roles ?? {})) {
    const refs = [binding.model, binding.onPeakModel, binding.offPeakModel].filter(Boolean) as string[];
    if (binding.provider && binding.id) refs.push(`${binding.provider}/${binding.id}`);
    for (const f of binding.fallbacks ?? []) refs.push(typeof f === "string" ? f : `${f.provider}/${f.id}`);
    if (refs.length === 0) {
      rows.push({ role: roleName, model: "(unbound)", status: "MISSING", detail: "role has no model binding" });
      continue;
    }
    for (const ref of refs) {
      const { provider, id } = splitRef(ref);
      assignedIds.add(id);
      const found = findLive(live, provider, id);
      const snapKey = Object.keys(snapshot).find((k) => splitRef(k).id === id) ?? ref;
      const snap = snapshot[snapKey];
      const published = opts.livePrices?.[normalizeModelKey(id)] ?? opts.livePrices?.[id];

      // 1. Published-price comparison FIRST: it needs only the snapshot and
      //    ollama.com, so it also covers models pi's registry never lists.
      //    (The registry alone reports 0 for every Ollama model - see
      //    feedback/pricing.ts - so it can never fire this alarm itself.)
      if (snap && typeof snap.input === "number" && snap.input > 0 && published) {
        const outputChanged =
          typeof snap.output === "number" && typeof published.output === "number" && snap.output !== published.output;
        if (snap.input !== published.input || outputChanged) {
          rows.push({
            role: roleName,
            model: ref,
            status: "PRICE CHANGED",
            detail: `${MONEY(snap.input)} -> ${MONEY(published.input)} per 1M input (${opts.priceSource ?? "published price"}; value model in the ledger/suite is now wrong)`,
          });
          continue;
        }
      }

      if (!found) {
        rows.push({ role: roleName, model: ref, status: "MISSING", detail: "not in the live catalog (deprecated id?)" });
        continue;
      }

      // 2. Registry fallback price, only when no published price was available
      //    and the provider actually reports one (0 = "unknown", not "free").
      const registryPriced = typeof found.input === "number" && found.input > 0;
      if (!published && snap && typeof snap.input === "number" && snap.input > 0) {
        if (registryPriced) {
          const outputChanged = typeof snap.output === "number" && typeof found.output === "number" && snap.output !== found.output;
          if (snap.input !== found.input || outputChanged) {
            rows.push({
              role: roleName,
              model: ref,
              status: "PRICE CHANGED",
              detail: `${MONEY(snap.input)} -> ${MONEY(found.input)} per 1M input (model registry; value model in the ledger/suite is now wrong)`,
            });
            continue;
          }
        } else {
          priceCheckSkipped++;
        }
      }
      if (snap && typeof snap.contextWindow === "number" && typeof found.contextWindow === "number" && snap.contextWindow !== found.contextWindow) {
        rows.push({
          role: roleName,
          model: ref,
          status: "CONTEXT CHANGED",
          detail: `${snap.contextWindow} -> ${found.contextWindow} (long sessions may compact differently)`,
        });
        continue;
      }
      rows.push({ role: roleName, model: ref, status: "ok" });
    }
  }

  const newUnassigned = live
    .filter((e) => !assignedIds.has(e.id) && !(e.id in snapshot) && !Object.keys(snapshot).some((k) => splitRef(k).id === e.id))
    .map((e) => `${e.provider}/${e.id}`)
    .sort();

  return {
    ts: new Date().toISOString(),
    rows,
    newUnassigned,
    changed:
      rows.some((r) => r.status !== "ok") || (opts.spendRows ?? []).some((r) => r.status === "SPEND DRIFT"),
    ...(priceCheckSkipped > 0 ? { priceCheckSkipped } : {}),
    ...(opts.priceSource ? { priceSource: opts.priceSource } : {}),
    ...(opts.spendRows && opts.spendRows.length ? { spendRows: opts.spendRows } : {}),
    ...(opts.spendSource ? { spendSource: opts.spendSource } : {}),
    ...(opts.spendContext && opts.spendContext.length ? { spendContext: opts.spendContext } : {}),
  };
}

/** Render the §8.5 report format. */
export function formatDrift(report: DriftReport): string {
  const lines = [
    "role        model                          status",
    ...report.rows.map((r) => `${r.role.padEnd(11)} ${r.model.padEnd(30)} ${r.status}${r.detail ? `  ${r.detail}` : ""}`),
    "",
    report.newUnassigned.length ? `new in catalog, unassigned:  ${report.newUnassigned.join(", ")}` : "new in catalog, unassigned:  none",
    "",
    report.changed ? "DRIFT DETECTED - review with a suite run before changing roles.json (never auto-swapped)." : "no drift detected.",
    ...(report.priceCheckSkipped
      ? [
          `price check skipped for ${report.priceCheckSkipped} model(s): no live price source (the provider reports cost 0 and the published table was unavailable), so the roles.json snapshot is authoritative.`,
        ]
      : []),
    ...(report.priceSource ? [`price source: ${report.priceSource}`] : []),
    ...(report.spendSource
      ? [
          "",
          `spend cross-check: ${report.spendSource}`,
          ...(report.spendContext ?? []).map((l) => `  ${l}`),
          ...(report.spendRows ?? []).map((r) => `  ${r.model.padEnd(28)} ${r.status}${r.path ? ` [${r.path}]` : ""}${r.detail ? `  ${r.detail}` : ""}`),
        ]
      : []),
  ];
  return lines.join("\n");
}
