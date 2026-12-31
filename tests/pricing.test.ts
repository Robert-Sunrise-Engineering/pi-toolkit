/**
 * Pricing parser + cache (PLAN.md §8.2 "price changed").
 *
 * The alarm's whole point is that it compares the roles.json snapshot against
 * a source OUTSIDE our repo, so these tests pin the parser to the real
 * ollama.com markup (verified 2026-12) and to the id normalization both
 * sides need.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { normalizeModelKey, parsePricingHtml, priceFor, type PriceTable } from "../extensions/feedback/pricing.ts";
import { computeDrift, formatDrift } from "../extensions/feedback/drift.ts";
import type { RolesFile } from "../extensions/router/roles.ts";

/** Real markup: one priced row, one "(Off-Peak)" row, one "-" row (clef). */
const FIXTURE = `
<table class="w-full text-sm border-separate border-spacing-0">
  <thead><tr>
    <th class="px-4 py-3 text-left font-semibold">Model</th>
    <th class="border-l border-neutral-200 px-4 py-3 text-right font-semibold">Input</th>
    <th class="border-l border-neutral-200 px-4 py-3 text-right font-semibold">Cached input</th>
    <th class="border-l border-neutral-200 px-4 py-3 text-right font-semibold">Output</th>
  </tr></thead>
  <tbody>
    <tr>
      <td class="border-t border-neutral-200 px-4 py-3"><a href="/library/deepseek-v4-pro" class="hover:underline">deepseek-v4-pro</a></td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$1.32</td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$0.044</td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$3.96</td>
    </tr>
    <tr>
      <td class="border-t border-neutral-200 px-4 py-3"><a href="/library/deepseek-v4-pro" class="hover:underline">deepseek-v4-pro (Off-Peak)</a></td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$0.66</td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$0.022</td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$1.98</td>
    </tr>
    <tr>
      <td class="border-t border-neutral-200 px-4 py-3"><a href="/library/clef-2" class="hover:underline">clef-2</a></td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">$0.24</td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">-</td>
      <td class="border-l border-t border-neutral-200 px-4 py-3 text-right">-</td>
    </tr>
  </tbody>
</table>`;

describe("parsePricingHtml", () => {
  it("reads input/cached/output positionally (off-peak row folded in)", () => {
    const t = parsePricingHtml(FIXTURE);
    assert.deepEqual(t["deepseek-v4-pro"], {
      input: 1.32,
      cached: 0.044,
      output: 3.96,
      offPeakInput: 0.66,
      offPeakCached: 0.022,
      offPeakOutput: 1.98,
    });
  });

  it("folds the (Off-Peak) row into offPeak* fields instead of a separate model", () => {
    const t = parsePricingHtml(FIXTURE);
    assert.equal(Object.keys(t).length, 2, "off-peak row must not become its own key");
    assert.equal(t["deepseek-v4-pro"]?.offPeakInput, 0.66);
    assert.equal(t["deepseek-v4-pro"]?.offPeakCached, 0.022);
    assert.equal(t["deepseek-v4-pro"]?.offPeakOutput, 1.98);
    // Flat models carry NO off-peak fields - that absence is what tells the
    // value math not to discount them off-peak (2026-12-30).
    assert.equal(t["clef-2"]?.offPeakInput, undefined);
  });

  it("a '-' cell is undefined, never a shifted price", () => {
    const t = parsePricingHtml(FIXTURE);
    assert.deepEqual(t["clef-2"], { input: 0.24, cached: undefined, output: undefined });
  });

  it("header rows and non-library rows are ignored", () => {
    assert.deepEqual(parsePricingHtml("<table><thead><tr><th>Model</th><th>Input</th></tr></thead></table>"), {});
  });
});

describe("id normalization", () => {
  it("both Ollama cloud id schemes and the provider prefix match the page name", () => {
    assert.equal(normalizeModelKey("ollama/mimo-v2.6-flash:cloud"), "mimo-v2.6-flash");
    assert.equal(normalizeModelKey("cloud/deepseek-v4-pro"), "deepseek-v4-pro");
    assert.equal(normalizeModelKey("clef-2"), "clef-2");
    const t: PriceTable = { "deepseek-v4-pro": { input: 1.32 } };
    assert.equal(priceFor(t, "ollama/deepseek-v4-pro:cloud")?.input, 1.32);
    assert.equal(priceFor(t, "cloud/deepseek-v4-pro")?.input, 1.32);
    assert.equal(priceFor(t, "ollama/beam:cloud"), undefined);
  });
});

describe("PRICE CHANGED against the published table (§8.2)", () => {
  const roles: RolesFile = {
    version: 1,
    roles: {
      driver: { model: "ollama/mimo-v2.6-flash:cloud" },
      judge: { provider: "ollama-decisions", id: "clef-2:cloud" },
    },
    catalog: {
      "ollama/mimo-v2.6-flash:cloud": { input: 0.14, output: 0.28 },
      "ollama-decisions/clef-2:cloud": { input: 0.24 },
    },
  };
  // What pi's registry says for Ollama: every price is 0 (catalog.ts).
  const live = [
    { provider: "ollama", id: "mimo-v2.6-flash:cloud", contextWindow: 1000000, input: 0 },
    { provider: "ollama-decisions", id: "clef-2:cloud", input: 0.24 },
  ];
  const published = { "mimo-v2.6-flash": { input: 0.14, output: 0.28 }, "clef-2": { input: 0.24 } };

  it("fires when the published price differs from the snapshot, even though the registry says 0", () => {
    const r = computeDrift(roles, live, { livePrices: { ...published, "clef-2": { input: 0.3 } }, priceSource: "ollama.com/pricing" });
    const row = r.rows.find((x) => x.model.includes("clef-2"));
    assert.equal(row?.status, "PRICE CHANGED");
    assert.ok(row?.detail?.includes("$0.240") && row?.detail?.includes("$0.300"), row?.detail);
    assert.ok(row?.detail?.includes("ollama.com/pricing"), "detail must name the source");
    assert.equal(r.changed, true);
    assert.equal(r.priceSource, "ollama.com/pricing");
  });

  it("stays ok when published prices match the snapshot (registry 0 must not fire)", () => {
    const r = computeDrift(roles, live, { livePrices: published });
    assert.equal(r.rows.some((x) => x.status === "PRICE CHANGED"), false);
    assert.equal(r.changed, false);
    assert.equal(r.priceCheckSkipped, undefined, "a live source was available - nothing skipped");
  });

  it("with no live source at all: skip the comparison, never guess (no false alarm)", () => {
    const r = computeDrift(roles, live.map((e) => ({ ...e, input: 0 })));
    assert.equal(r.rows.some((x) => x.status === "PRICE CHANGED"), false);
    assert.equal(r.changed, false);
    assert.ok((r.priceCheckSkipped ?? 0) >= 1);
    assert.ok(formatDrift(r).includes("price check skipped"));
  });
});

describe("off-peak prices are part of the price (2026-12-30)", () => {
  const build = (catalog: RolesFile["catalog"]): RolesFile => ({
    version: 1,
    roles: { driver: { model: "ollama/deepseek-v4.1-flash:cloud" } },
    catalog,
  });
  const live = [{ provider: "ollama", id: "deepseek-v4.1-flash:cloud", input: 0 }];
  const published = {
    "deepseek-v4.1-flash": { input: 0.3, output: 1.2, offPeakInput: 0.15, offPeakOutput: 0.6 },
  };

  it("ok when the snapshot records the published off-peak row", () => {
    const roles = build({
      "ollama/deepseek-v4.1-flash:cloud": {
        input: 0.3,
        output: 1.2,
        offPeakInput: 0.15,
        offPeakOutput: 0.6,
      },
    });
    const r = computeDrift(roles, live, { livePrices: published });
    assert.equal(r.rows.some((x) => x.status === "PRICE CHANGED"), false);
    assert.equal(r.changed, false);
  });

  it("fires when the published off-peak price differs from the snapshot", () => {
    const roles = build({
      "ollama/deepseek-v4.1-flash:cloud": {
        input: 0.3,
        output: 1.2,
        offPeakInput: 0.15,
        offPeakOutput: 0.6,
      },
    });
    const r = computeDrift(roles, live, {
      livePrices: { "deepseek-v4.1-flash": { input: 0.3, output: 1.2, offPeakInput: 0.2, offPeakOutput: 0.6 } },
      priceSource: "ollama.com/pricing",
    });
    const row = r.rows.find((x) => x.status === "PRICE CHANGED");
    assert.ok(row?.detail?.includes("off-peak"), row?.detail);
    assert.ok(row?.detail?.includes("$0.150") && row?.detail?.includes("$0.200"), row?.detail);
  });

  it("fires when a model gains an off-peak row the snapshot doesn't record (would undercount off-peak)", () => {
    const roles = build({ "ollama/deepseek-v4.1-flash:cloud": { input: 0.3, output: 1.2 } });
    const r = computeDrift(roles, live, { livePrices: published, priceSource: "ollama.com/pricing" });
    const row = r.rows.find((x) => x.status === "PRICE CHANGED");
    assert.ok(row?.detail?.includes("no offPeakInput"), row?.detail);
  });

  it("price-checks a date-pinned ref (:1214) against the base model's published row, never skips", () => {
    const roles: RolesFile = {
      version: 1,
      roles: { planner: { model: "ollama/deepseek-v4.1-flash:1214:cloud" } },
      catalog: {
        "ollama/deepseek-v4.1-flash:1214:cloud": {
          input: 0.3,
          output: 1.2,
          offPeakInput: 0.15,
          offPeakOutput: 0.6,
        },
      },
    };
    const live1214 = [{ provider: "ollama", id: "deepseek-v4.1-flash:1214", input: 0 }];
    // Matching prices -> ok, and no skip (the table is keyed by the base id).
    const ok = computeDrift(roles, live1214, { livePrices: published });
    assert.equal(ok.priceCheckSkipped, undefined, "pinned ref must not degrade to price-check-skipped");
    assert.equal(ok.rows.some((x) => x.status === "PRICE CHANGED"), false);
    // A base-row price change still fires through the pin.
    const changed = computeDrift(roles, live1214, {
      livePrices: { "deepseek-v4.1-flash": { input: 0.4, output: 1.2, offPeakInput: 0.2, offPeakOutput: 0.6 } },
    });
    assert.equal(changed.rows.find((x) => x.model.includes(":1214"))?.status, "PRICE CHANGED");
    // Size tags are distinct models: never stripped to a base row.
    const sizeTag: RolesFile = {
      version: 1,
      roles: { driver: { model: "ollama/gpt-oss:120b:cloud" } },
      catalog: { "ollama/gpt-oss:120b:cloud": { input: 99, output: 99 } },
    };
    const noMerge = computeDrift(sizeTag, [{ provider: "ollama", id: "gpt-oss:120b", input: 0 }], {
      livePrices: { "gpt-oss": { input: 0.15, output: 0.6 } },
    });
    assert.equal(noMerge.priceCheckSkipped, 1, ":120b must not resolve to a 'gpt-oss' price row");
  });
});
