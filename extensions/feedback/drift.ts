/**
 * Model drift detection (PLAN.md §8.2, M6): compare the roles.json catalog
 * snapshot against the live catalog and propose - never auto-swap.
 *
 * Flags: role model missing, a pinned version tag (PINNED), price changed,
 * context window changed, and new unassigned models. Pure module: pi's
 * registry output is passed in as plain entries, so tests and the suite
 * harness can drive it. Presence matching is id-scheme-insensitive via
 * pricing.ts normalizeModelKey (provider prefix, `:cloud`/`-cloud` aliases,
 * pinned tags) - exact-id matching silently misses Ollama's pinned ids.
 *
 * Price sources, in order (see feedback/pricing.ts for WHY the registry alone
 * cannot fire this alarm):
 *   1. `livePrices` - the published ollama.com table, when the caller could
 *      fetch/cache it. This is the independent source that makes the alarm
 *      possible.
 *   2. pi's registry price, when the provider actually reports one (> 0).
 *   3. Neither -> the comparison is SKIPPED (priceCheckSkipped), never guessed.
 */

import { normalizeModelKey, type RolesFile } from "../router/roles.ts";

export interface LiveEntry {
  provider: string;
  id: string;
  contextWindow?: number;
  input?: number;
  output?: number;
  /** Where this entry was observed. Undefined = treat as cloud (test fixtures, older callers). */
  source?: "cloud" | "local" | "registry";
  /** The local daemon has this model pulled (annotation, never drift). */
  pulled?: boolean;
}

export interface DriftRow {
  role: string;
  model: string;
  status: "ok" | "MISSING" | "PINNED" | "PRICE CHANGED" | "CONTEXT CHANGED";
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
  /** Where presence came from, e.g. "https://ollama.com/api/tags (30 models) + local pulled aliases (7)". */
  presenceSource?: string;
  /** Models the local daemon has pulled (the "pulled locally" annotation). */
  pulledLocal?: string[];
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

const MONEY = (n: number | undefined) => (typeof n === "number" ? `$${n.toFixed(3)}` : "?");

/** A live entry that answers for a role's model ref. */
interface LiveMatch {
  entry: LiveEntry;
  /** The cloud catalog serves this ref only under a pinned version tag. */
  pinned: boolean;
  /** Other pinned variants present alongside `entry.id`. */
  variants?: string[];
}

function pickExact(list: LiveEntry[], provider: string, id: string): LiveEntry | undefined {
  const n = normalizeModelKey(id);
  return list.find((e) => e.provider === provider && normalizeModelKey(e.id) === n) ?? list.find((e) => normalizeModelKey(e.id) === n);
}

/** Authoritative cloud id first; registry/local metadata (contextWindow, cost) merged in. */
function enrich(cloud: LiveEntry, meta?: LiveEntry): LiveEntry {
  if (!meta || meta === cloud) return cloud;
  return {
    ...cloud,
    contextWindow: cloud.contextWindow ?? meta.contextWindow,
    input: cloud.input ?? meta.input,
    output: cloud.output ?? meta.output,
    ...(cloud.pulled || meta.pulled ? { pulled: true } : {}),
  };
}
/**
 * Resolve a role ref against the live catalog. Matching is id-scheme-insensitive
 * (provider prefix, `:cloud` / `-cloud` aliases - normalizeModelKey). Order:
 *   1. cloud exact  - present on the cloud catalog as-is.
 *   2. cloud pinned - an untagged ref served under a version tag
 *      ("deepseek-v4-pro" -> "deepseek-v4-pro:0813"). Untagged refs only, so
 *      "gpt-oss:120b" can never match "gpt-oss:20b". Reported as PINNED until
 *      roles.json records the pin as catalog.resolvedId.
 *   3. local/registry exact - the daemon still serves a local copy (or the
 *      cloud catalog was unreachable), so the model works regardless.
 */
function findLive(live: LiveEntry[], provider: string, id: string): LiveMatch | undefined {
  const n = normalizeModelKey(id);
  const isCloud = (e: LiveEntry) => (e.source ?? "cloud") === "cloud";
  const cloud = live.filter(isCloud);
  // Any entry (registry/local included) that can donate metadata to the match.
  const metaMatch = pickExact(live, provider, id);

  const cloudExact = pickExact(cloud, provider, id);
  if (cloudExact) return { entry: enrich(cloudExact, metaMatch), pinned: false };

  if (!n.includes(":")) {
    const pins = cloud.filter((e) => normalizeModelKey(e.id).split(":")[0] === n);
    if (pins.length > 0) {
      return {
        entry: enrich(pins[0], metaMatch),
        pinned: true,
        ...(pins.length > 1 ? { variants: pins.slice(1).map((e) => e.id) } : {}),
      };
    }
  }
  if (metaMatch) return { entry: metaMatch, pinned: false };
  return undefined;
}

export interface DriftOptions {
  /** Published per-1M prices keyed by model name (ollama.com/pricing). */
  livePrices?: Record<
    string,
    { input: number; output?: number; offPeakInput?: number; offPeakOutput?: number }
  >;
  /** Provenance string for PRICE CHANGED details. */
  priceSource?: string;
  /** Provenance string for the presence check (cloud catalog vs pulled list). */
  presenceSource?: string;
  /** Spend cross-check result (from feedback/spend.ts); shown as its own section. */
  spendRows?: DriftReport["spendRows"];
  spendSource?: string;
  spendContext?: string[];
}

/**
 * Published-price lookup tolerant of date-style version pins (`:1214`): the
 * ollama.com table has one row per model, keyed by the base id, while a
 * pinned role ref keeps its tag after normalizeModelKey. Without this, pinned
 * refs silently fell through to "price check skipped". Size/name tags
 * (`:120b`, `:20b`, `:35b-a3b`) are distinct models and are NEVER stripped.
 */
function publishedPriceFor(
  livePrices: DriftOptions["livePrices"],
  id: string,
): NonNullable<DriftOptions["livePrices"]>[string] | undefined {
  const key = normalizeModelKey(id);
  const hit = livePrices?.[key] ?? livePrices?.[id];
  if (hit) return hit;
  const m = /^(.+):\d{3,8}$/.exec(key);
  return m ? livePrices?.[m[1]] : undefined;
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
      const published = publishedPriceFor(opts.livePrices, id);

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
        // Off-peak prices are part of the price (only deepseek-likes have an
        // (Off-Peak) row; a flat model's value math ignores these fields).
        const offPeakInputChanged =
          typeof snap.offPeakInput === "number" &&
          typeof published.offPeakInput === "number" &&
          snap.offPeakInput !== published.offPeakInput;
        const offPeakOutputChanged =
          typeof snap.offPeakOutput === "number" &&
          typeof published.offPeakOutput === "number" &&
          snap.offPeakOutput !== published.offPeakOutput;
        const offPeakMissing = typeof published.offPeakInput === "number" && snap.offPeakInput === undefined;
        if (offPeakInputChanged || offPeakOutputChanged) {
          rows.push({
            role: roleName,
            model: ref,
            status: "PRICE CHANGED",
            detail: `off-peak ${MONEY(snap.offPeakInput ?? snap.input)} -> ${MONEY(published.offPeakInput ?? published.input)} per 1M input (${opts.priceSource ?? "published price"}; off-peak value accounting is now wrong)`,
          });
          continue;
        }
        if (offPeakMissing) {
          rows.push({
            role: roleName,
            model: ref,
            status: "PRICE CHANGED",
            detail: `${MONEY(published.offPeakInput!)} per 1M input published (off-peak) but roles.json records no offPeakInput - record it or off-peak value undercounts (${opts.priceSource ?? "published price"})`,
          });
          continue;
        }
      }

      if (!found) {
        rows.push({ role: roleName, model: ref, status: "MISSING", detail: "not in the live catalog (deprecated id?)" });
        continue;
      }

      // Pinned tag: the cloud catalog serves this ref only under a version
      // pin. First sighting or a moved pin is drift worth recording - a pin
      // move is a model version change under a stable id (re-run the judged
      // set after updating resolvedId). NOTE: while a pin is unrecorded this
      // row takes precedence and the price check below is skipped for this
      // ref - a one-run grace by design (one status per ref keeps the report
      // readable; the price check resumes once resolvedId is recorded).
      if (found.pinned && snap?.resolvedId !== found.entry.id) {
        const variants = found.variants?.length ? ` (also present: ${found.variants.join(", ")})` : "";
        rows.push({
          role: roleName,
          model: ref,
          status: "PINNED",
          detail: snap?.resolvedId
            ? `${id} pin moved ${snap.resolvedId} -> ${found.entry.id} - model version changed under the same id; re-run the judged set and update roles.json${variants}`
            : `${id} is served as ${found.entry.id} (pinned tag) - record it in roles.json as catalog resolvedId${variants}`,
        });
        continue;
      }

      // 2. Registry fallback price, only when no published price was available
      //    and the provider actually reports one (0 = "unknown", not "free").
      const registryPriced = typeof found.entry.input === "number" && found.entry.input > 0;
      if (!published && snap && typeof snap.input === "number" && snap.input > 0) {
        if (registryPriced) {
          const outputChanged = typeof snap.output === "number" && typeof found.entry.output === "number" && snap.output !== found.entry.output;
          if (snap.input !== found.entry.input || outputChanged) {
            rows.push({
              role: roleName,
              model: ref,
              status: "PRICE CHANGED",
              detail: `${MONEY(snap.input)} -> ${MONEY(found.entry.input)} per 1M input (model registry; value model in the ledger/suite is now wrong)`,
            });
            continue;
          }
        } else {
          priceCheckSkipped++;
        }
      }
      if (snap && typeof snap.contextWindow === "number" && typeof found.entry.contextWindow === "number" && snap.contextWindow !== found.entry.contextWindow) {
        rows.push({
          role: roleName,
          model: ref,
          status: "CONTEXT CHANGED",
          detail: `${snap.contextWindow} -> ${found.entry.contextWindow} (long sessions may compact differently)`,
        });
        continue;
      }
      rows.push({ role: roleName, model: ref, status: "ok" });
    }
  }

  const assignedNorm = new Set<string>();
  const assignedBase = new Set<string>();
  const addAssigned = (raw: string): void => {
    const n = normalizeModelKey(raw);
    assignedNorm.add(n);
    if (!n.includes(":")) assignedBase.add(n);
  };
  for (const id of assignedIds) addAssigned(id);
  for (const k of Object.keys(snapshot)) addAssigned(splitRef(k).id);
  for (const c of Object.values(snapshot)) if (c.resolvedId) assignedNorm.add(normalizeModelKey(c.resolvedId));

  // "New" = on the cloud catalog, not a local pull or a registry view, and
  // not covered by an assigned id - including pinned variants of an untagged
  // assigned base (deepseek-v4.1-flash:1017 belongs to deepseek-v4.1-flash),
  // while a different size under a tagged base (gpt-oss:20b vs gpt-oss:120b)
  // stays genuinely new.
  const newUnassigned = live
    .filter((e) => (e.source ?? "cloud") === "cloud")
    .filter((e) => {
      const n = normalizeModelKey(e.id);
      if (assignedNorm.has(n)) return false;
      if (assignedBase.has(n.split(":")[0])) return false;
      return true;
    })
    .map((e) => `${e.provider}/${e.id}`)
    .sort();

  const pulledLocal = live.filter((e) => e.pulled).map((e) => e.id).sort();

  return {
    ts: new Date().toISOString(),
    rows,
    newUnassigned,
    changed:
      rows.some((r) => r.status !== "ok") || (opts.spendRows ?? []).some((r) => r.status === "SPEND DRIFT"),
    ...(priceCheckSkipped > 0 ? { priceCheckSkipped } : {}),
    ...(opts.priceSource ? { priceSource: opts.priceSource } : {}),
    ...(opts.presenceSource ? { presenceSource: opts.presenceSource } : {}),
    ...(pulledLocal.length ? { pulledLocal } : {}),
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
    ...(report.presenceSource ? [`presence: ${report.presenceSource}`] : []),
    ...(report.pulledLocal?.length ? [`pulled locally: ${report.pulledLocal.join(", ")}`] : []),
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
