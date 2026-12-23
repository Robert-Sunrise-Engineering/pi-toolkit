/**
 * Spend cross-check (extensions/feedback/spend.ts): derive what we were
 * ACTUALLY charged from ollama.com/api/usage and compare it with the
 * roles.json snapshot. Key properties under test:
 *
 *  - the math recovers the true input price from a known bill;
 *  - an unknown on/off-peak mix produces an INTERVAL that overlaps the list
 *    band -> never a false alarm;
 *  - genuinely disjoint spend -> SPEND DRIFT (both directions);
 *  - only full, non-partial ON-PEAK hours feed the precise path;
 *  - too little spend -> "insufficient", never a verdict;
 *  - no OLLAMA_API_KEY -> skipped without touching the network.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  compareSpend,
  computeSpendDrift,
  deriveInputPrice,
  loadSpendReport,
  onPeakBuckets,
  type UsageBucket,
  type UsageResponse,
} from "../extensions/feedback/spend.ts";
import type { RolesFile } from "../extensions/router/roles.ts";

/** mimo-v2.6-flash list prices from config/roles.json. */
const PRICES = { input: 0.14, cached: 0.0028, output: 0.28 };

/** Build a bill that a given input price would produce (m = 1, on-peak). */
function billAt(inputPrice: number, input = 100_000, cached = 40_000, output = 20_000): number {
  return ((input - cached) * inputPrice + cached * PRICES.cached + output * PRICES.output) / 1e6;
}

const roles: RolesFile = {
  version: 1,
  offPeak: { weekdayStartUtc: 12, weekdayEndUtc: 18, weekendsAllDay: true, multiplier: 0.5 },
  roles: { driver: { model: "ollama/mimo-v2.6-flash:cloud" } },
  catalog: {
    "ollama/mimo-v2.6-flash:cloud": { input: 0.14, cached: 0.0028, output: 0.28 },
    "ollama/beam:cloud": { input: 0.125, cached: 0.015, output: 0.4 },
  },
};

function usage24(buckets: UsageBucket[]): UsageResponse {
  return {
    range: "24h",
    granularity: "hour",
    from: "2026-02-04T00:00:00Z",
    until: "2026-02-05T00:00:00Z",
    totals: { request_count: 1, usage_usd: 1 },
    buckets,
  };
}

function bucket(from: string, until: string, group: { model: string; usage_usd: number; input_tokens: number; cached_input_tokens?: number; output_tokens?: number }, partial?: boolean): UsageBucket {
  return {
    from,
    until,
    ...(partial ? { partial: true } : {}),
    groups: [{ cached_input_tokens: 0, output_tokens: 0, ...group }],
  };
}

describe("deriveInputPrice", () => {
  it("recovers the exact input price from a known bill at m = 1", () => {
    const d = deriveInputPrice(
      { usage_usd: billAt(0.14), input_tokens: 100_000, cached_input_tokens: 40_000, output_tokens: 20_000 },
      PRICES,
      1,
    );
    assert.ok(d);
    assert.ok(Math.abs(d!.lo - 0.14) < 1e-9 && Math.abs(d!.hi - 0.14) < 1e-9, `got ${d!.lo}..${d!.hi}`);
    assert.equal(d!.nonCached, 60_000);
  });

  it("an unknown peak mix widens the interval (never narrows past the truth)", () => {
    const d = deriveInputPrice(
      { usage_usd: billAt(0.14), input_tokens: 100_000, cached_input_tokens: 40_000, output_tokens: 20_000 },
      PRICES,
      0.5,
    );
    assert.ok(d && d.lo <= 0.14 + 1e-9 && d.hi > d.lo, `lo=${d?.lo} hi=${d?.hi}`);
  });

  it("refuses to guess without cached/output prices or with no non-cached tokens", () => {
    assert.equal(deriveInputPrice({ usage_usd: 1, input_tokens: 1000, cached_input_tokens: 1000 }, { input: 0.14 }, 1), undefined);
    assert.equal(deriveInputPrice({ usage_usd: 1, input_tokens: 1000, cached_input_tokens: 10, output_tokens: 5 }, { input: 0.14 }, 1), undefined);
    assert.equal(deriveInputPrice({ usage_usd: 0, input_tokens: 1000 }, PRICES, 1), undefined);
  });
});

describe("compareSpend", () => {
  const derived = deriveInputPrice({ usage_usd: billAt(0.14), input_tokens: 100_000, cached_input_tokens: 40_000, output_tokens: 20_000 }, PRICES, 0.5)!;

  it("overlap with the list band is ok (peak mix unknown => never a false alarm)", () => {
    assert.equal(compareSpend(derived, 0.14, { mult: 0.5 }).status, "ok");
  });

  it("spend above the on-peak list is SPEND DRIFT", () => {
    const hot = deriveInputPrice({ usage_usd: billAt(0.6), input_tokens: 100_000, cached_input_tokens: 40_000, output_tokens: 20_000 }, PRICES, 1)!;
    const v = compareSpend(hot, 0.14, { mult: 0.5, precise: true });
    assert.equal(v.status, "SPEND DRIFT");
    assert.ok(v.detail?.includes("MORE"), v.detail);
  });

  it("spend below even the off-peak list is SPEND DRIFT (stale/high snapshot)", () => {
    // Cache/output-heavy bills can't prove "cheaper" (the off-peak assumption
    // doubles the tail), so the low-side alarm needs an input-dominated bill:
    // interval [P, 2P] must clear the band's floor of 0.14*0.5*0.85 = 0.0595.
    const cheap = deriveInputPrice({ usage_usd: 100_000 * 0.01 / 1e6, input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0 }, PRICES, 0.5)!;
    assert.ok(cheap.hi < 0.14 * 0.5 * 0.85, `hi=${cheap.hi}`);
    const v = compareSpend(cheap, 0.14, { mult: 0.5 });
    assert.equal(v.status, "SPEND DRIFT");
    assert.ok(v.detail?.includes("LESS"), v.detail);
  });
});

describe("onPeakBuckets", () => {
  const keep = bucket("2026-02-04T13:00:00Z", "2026-02-04T14:00:00Z", { model: "mimo-v2.6-flash", usage_usd: 1, input_tokens: 1 }); // Wed 13:00 on-peak
  const early = bucket("2026-02-04T09:00:00Z", "2026-02-04T10:00:00Z", { model: "mimo-v2.6-flash", usage_usd: 1, input_tokens: 1 }); // Wed 09:00 off-peak
  const weekend = bucket("2026-02-08T13:00:00Z", "2026-02-08T14:00:00Z", { model: "mimo-v2.6-flash", usage_usd: 1, input_tokens: 1 }); // Sun 13:00
  const partial = bucket("2026-02-04T17:00:00Z", "2026-02-04T17:30:00Z", { model: "mimo-v2.6-flash", usage_usd: 1, input_tokens: 1 }, true);
  const day = bucket("2026-02-04T00:00:00Z", "2026-02-05T00:00:00Z", { model: "mimo-v2.6-flash", usage_usd: 1, input_tokens: 1 });

  it("keeps only full, non-partial on-peak hours", () => {
    const kept = onPeakBuckets([keep, early, weekend, partial, day], roles.offPeak);
    assert.deepEqual(kept.map((b) => b.from), ["2026-02-04T13:00:00Z"]);
  });
});

describe("computeSpendDrift", () => {
  it("precise path (on-peak hours) alarms when actual charges exceed the list, ignoring off-peak noise", () => {
    const u = usage24([
      // on-peak hour billed at 3x list -> must alarm with derived $0.420
      bucket("2026-02-04T13:00:00Z", "2026-02-04T14:00:00Z", { model: "mimo-v2.6-flash", usage_usd: 30_000 * 0.42 / 1e6, input_tokens: 30_000 }),
      // off-peak hour with absurd spend -> must be EXCLUDED (m unknown there)
      bucket("2026-02-04T09:00:00Z", "2026-02-04T10:00:00Z", { model: "mimo-v2.6-flash", usage_usd: 100, input_tokens: 1_000_000 }),
    ]);
    const rows = computeSpendDrift(roles, u, undefined, { minTokens: 20_000 });
    const row = rows.find((r) => r.model.includes("mimo"));
    assert.equal(row?.status, "SPEND DRIFT");
    assert.equal(row?.path, "on-peak 24h");
    assert.ok(row?.detail?.includes("$0.420"), row?.detail);
  });

  it("band path: charges at 2x list are disjoint from the list band -> SPEND DRIFT", () => {
    const u30: UsageResponse = {
      range: "30d",
      granularity: "day",
      from: "2026-01-05T00:00:00Z",
      until: "2026-02-04T00:00:00Z",
      totals: {
        groups: [{ model: "mimo-v2.6-flash", usage_usd: billAt(0.28), input_tokens: 100_000, cached_input_tokens: 40_000, output_tokens: 20_000 }],
      },
      buckets: [],
    };
    const rows = computeSpendDrift(roles, undefined, u30, { minTokens: 20_000 });
    const row = rows.find((r) => r.model.includes("mimo"));
    assert.equal(row?.status, "SPEND DRIFT");
    assert.equal(row?.path, "band 30d");
  });

  it("band path: charges at list price are ok", () => {
    const u30: UsageResponse = {
      range: "30d",
      granularity: "day",
      from: "2026-01-05T00:00:00Z",
      until: "2026-02-04T00:00:00Z",
      totals: {
        groups: [{ model: "mimo-v2.6-flash", usage_usd: billAt(0.14), input_tokens: 100_000, cached_input_tokens: 40_000, output_tokens: 20_000 }],
      },
      buckets: [],
    };
    const rows = computeSpendDrift(roles, undefined, u30, { minTokens: 20_000 });
    assert.equal(rows.find((r) => r.model.includes("mimo"))?.status, "ok");
  });

  it("too little spend -> insufficient, never a verdict", () => {
    const u30: UsageResponse = {
      range: "30d",
      granularity: "day",
      from: "x",
      until: "y",
      totals: { groups: [{ model: "mimo-v2.6-flash", usage_usd: 0.001, input_tokens: 5_000, cached_input_tokens: 0, output_tokens: 0 }] },
      buckets: [],
    };
    const rows = computeSpendDrift(roles, undefined, u30, { minTokens: 20_000 });
    const row = rows.find((r) => r.model.includes("mimo"));
    assert.equal(row?.status, "insufficient");
    assert.ok(row?.detail?.includes("5000"), row?.detail);
  });

  it("models with no snapshot price are not reported (nowhere to compare)", () => {
    const u30: UsageResponse = {
      range: "30d",
      granularity: "day",
      from: "x",
      until: "y",
      totals: { groups: [{ model: "some-new-model", usage_usd: 9, input_tokens: 500_000, cached_input_tokens: 0, output_tokens: 0 }] },
      buckets: [],
    };
    assert.deepEqual(computeSpendDrift(roles, undefined, u30), []);
  });
});

describe("loadSpendReport", () => {
  it("without OLLAMA_API_KEY: skipped with a note, no network, no failure", async () => {
    const report = await loadSpendReport(roles, { env: {} });
    assert.deepEqual(report.rows, []);
    assert.ok(report.source.includes("OLLAMA_API_KEY"), report.source);
  });
});
