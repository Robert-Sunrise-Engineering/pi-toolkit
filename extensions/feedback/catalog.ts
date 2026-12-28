/**
 * Live catalog sources for drift presence (PLAN.md §8.2).
 *
 * WHY THIS FILE EXISTS: presence used to be checked against the LOCAL
 * daemon's /api/tags - that lists only *pulled* models, so beam and
 * mistral-large-4 read MISSING for weeks while both were alive on the cloud.
 * The authoritative list is https://ollama.com/api/tags, which answers
 * KEYLESS (verified 2026-12-28) with every cloud model under its bare id
 * ("beam", "clef-2:35b-a3b", "deepseek-v4-pro:0813").
 *
 * Three sources, one merged list (drift.ts treats `source` accordingly):
 *   cloud    ollama.com/api/tags          authoritative presence + "new models"
 *   local    :11434/api/tags              pulled aliases ("x:cloud"/"x-cloud");
 *                                          annotation only, never "new", and a
 *                                          local copy still counts as present
 *   registry pi's model registry (in-pi)  contextWindow/cost metadata to merge
 *
 * Failure policy: either endpoint may be missing - the other still answers.
 * Only when everything is unreachable does buildLiveCatalog return undefined
 * (the caller degrades the report or errors; it never reads as "no drift").
 */

import { normalizeModelKey } from "./pricing.ts";
import type { LiveEntry } from "./drift.ts";

export const CLOUD_TAGS_URL = "https://ollama.com/api/tags";
export const LOCAL_TAGS_URL = "http://127.0.0.1:11434/api/tags";

interface TagsFetch {
  entries: LiveEntry[];
  error?: string;
}

async function fetchTags(url: string, timeoutMs: number): Promise<TagsFetch> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { entries: [], error: `HTTP ${res.status}` };
    const payload = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    const entries: LiveEntry[] = [];
    for (const m of payload.models ?? []) {
      const id = m.name ?? m.model ?? "";
      if (id) entries.push({ provider: "ollama", id });
    }
    if (entries.length === 0) return { entries: [], error: "empty model list" };
    return { entries };
  } catch (e) {
    return { entries: [], error: (e as Error).message };
  }
}

/**
 * Merge the three lists. Key = normalizeModelKey, first occurrence wins for
 * the id (registry first in buildLiveCatalog, so alias ids keep pi's
 * metadata); later lists only FILL missing metadata and OR the flags.
 */
export function mergeEntries(lists: LiveEntry[][]): LiveEntry[] {
  const out = new Map<string, LiveEntry>();
  for (const list of lists) {
    for (const e of list) {
      const k = normalizeModelKey(e.id);
      const prev = out.get(k);
      if (!prev) {
        out.set(k, { ...e });
        continue;
      }
      if (prev.contextWindow === undefined && e.contextWindow !== undefined) prev.contextWindow = e.contextWindow;
      if (prev.input === undefined && e.input !== undefined) prev.input = e.input;
      if (prev.output === undefined && e.output !== undefined) prev.output = e.output;
      if (e.pulled) prev.pulled = true;
      if (e.source) prev.source = e.source;
    }
  }
  return [...out.values()];
}

/**
 * Pure assembly (network-free, so tests can drive it): cloud is the base,
 * pulled flags come from the local list, local entries without an exact cloud
 * counterpart stay as `source: "local"` (they still count for presence via
 * drift's local-exact step, but never as "new in catalog").
 */
export function assembleCatalog(cloud: LiveEntry[], local: LiveEntry[], registry: LiveEntry[] = []): LiveEntry[] {
  const cloudKeys = new Set(cloud.map((e) => normalizeModelKey(e.id)));
  const localKeys = new Set(local.map((e) => normalizeModelKey(e.id)));
  const cloudTaggedPulled = (n: string) => n.includes(":") && localKeys.has(n.split(":")[0]);

  return [
    ...registry.map((e) => ({ ...e, source: "registry" as const })),
    ...cloud.map((e) => {
      const n = normalizeModelKey(e.id);
      const pulled = localKeys.has(n) || cloudTaggedPulled(n);
      return { ...e, source: "cloud" as const, ...(pulled ? { pulled: true } : {}) };
    }),
    ...local
      .filter((e) => !cloudKeys.has(normalizeModelKey(e.id)))
      .map((e) => ({ ...e, source: "local" as const, pulled: true })),
  ];
}

export interface LiveCatalog {
  entries: LiveEntry[];
  /** Provenance string for the drift report's `presence:` line. */
  presenceSource: string;
  cloudOk: boolean;
}

/**
 * Fetch cloud + local tags and merge with optional pi-registry entries.
 * Returns undefined only when every source is unreachable AND no registry
 * entries were supplied (nothing to check presence against).
 */
export async function buildLiveCatalog(
  opts: { registry?: LiveEntry[]; cloudTimeoutMs?: number; localTimeoutMs?: number } = {},
): Promise<LiveCatalog | undefined> {
  const [cloud, local] = await Promise.all([
    fetchTags(CLOUD_TAGS_URL, opts.cloudTimeoutMs ?? 5000),
    fetchTags(LOCAL_TAGS_URL, opts.localTimeoutMs ?? 3000),
  ]);
  const registry = opts.registry ?? [];
  if (cloud.entries.length === 0 && local.entries.length === 0 && registry.length === 0) return undefined;

  const parts: string[] = [];
  parts.push(
    cloud.entries.length > 0
      ? `${CLOUD_TAGS_URL} (${cloud.entries.length} models)`
      : `cloud catalog unreachable (${cloud.error ?? "no data"})`,
  );
  if (local.entries.length > 0) parts.push(`local pulled aliases (${local.entries.length})`);
  else parts.push(`local daemon unreachable (${local.error ?? "no data"})`);
  if (cloud.entries.length === 0 && local.entries.length === 0 && registry.length > 0) parts.push("pi model registry only");

  return {
    entries: assembleCatalog(cloud.entries, local.entries, registry),
    presenceSource: parts.join(" + "),
    cloudOk: cloud.entries.length > 0,
  };
}
