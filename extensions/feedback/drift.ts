/**
 * Model drift detection (PLAN.md §8.2, M6): compare the roles.json catalog
 * snapshot against the live catalog and propose - never auto-swap.
 *
 * Flags: role model missing, price changed, context window changed, and new
 * unassigned models. Pure module: pi's registry output is passed in as plain
 * entries, so tests and the suite harness can drive it.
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
}

function splitRef(ref: string): { provider: string; id: string } {
  const i = ref.indexOf("/");
  return i > 0 ? { provider: ref.slice(0, i), id: ref.slice(i + 1) } : { provider: "", id: ref };
}

function findLive(live: LiveEntry[], provider: string, id: string): LiveEntry | undefined {
  return live.find((e) => e.id === id && (!provider || e.provider === provider)) ?? live.find((e) => e.id === id);
}

const MONEY = (n: number | undefined) => (typeof n === "number" ? `$${n.toFixed(3)}` : "?");

/** Compare roles.json bindings + snapshot against the live catalog. */
export function computeDrift(roles: RolesFile, live: LiveEntry[]): DriftReport {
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
      if (!found) {
        rows.push({ role: roleName, model: ref, status: "MISSING", detail: "not in the live catalog (deprecated id?)" });
        continue;
      }
      const snapKey = Object.keys(snapshot).find((k) => splitRef(k).id === id) ?? ref;
      const snap = snapshot[snapKey];
      // found.input === 0 means the provider does not report a per-token
      // price (Ollama) - the snapshot stays authoritative, so skip instead
      // of flagging every model as PRICE CHANGED.
      const priceKnown = typeof found.input === "number" && found.input > 0;
      if (snap && typeof snap.input === "number" && snap.input > 0 && !priceKnown) priceCheckSkipped++;
      if (snap && typeof snap.input === "number" && priceKnown && snap.input !== found.input) {
        rows.push({
          role: roleName,
          model: ref,
          status: "PRICE CHANGED",
          detail: `${MONEY(snap.input)} -> ${MONEY(found.input)} per 1M input (cost model in the ledger is now wrong)`,
        });
        continue;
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
    changed: rows.some((r) => r.status !== "ok"),
    ...(priceCheckSkipped > 0 ? { priceCheckSkipped } : {}),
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
      ? [`price check skipped for ${report.priceCheckSkipped} model(s): the provider reports cost 0 (not billed per token), so the roles.json catalog snapshot is authoritative for pricing.`]
      : []),
  ];
  return lines.join("\n");
}
