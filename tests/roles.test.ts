/**
 * Router role bindings: id schemes, on/off-peak resolution, drift detection
 * (PLAN.md §5.5, §8.2, §8.5).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  catalogPriceFor,
  catalogValueUsd,
  effectivePriceFor,
  idSchemes,
  isOffPeak,
  loadRoles,
  roleCandidates,
  splitModel,
  DEFAULT_OFFPEAK,
  type RolesFile,
} from "../extensions/router/roles.ts";
import { computeDrift, formatDrift, type LiveEntry } from "../extensions/feedback/drift.ts";

describe("model refs and id schemes", () => {
  it("splits provider/id at the first slash", () => {
    assert.deepEqual(splitModel("ollama/mimo-v2.6-flash:cloud"), { provider: "ollama", id: "mimo-v2.6-flash:cloud" });
    assert.deepEqual(splitModel("openrouter/cloudflare/clef"), { provider: "openrouter", id: "cloudflare/clef" });
    assert.equal(splitModel("noprovider"), undefined);
  });

  it("handles both Ollama cloud id schemes", () => {
    assert.deepEqual(idSchemes("mimo-v2.6-flash:cloud"), ["mimo-v2.6-flash:cloud", "cloud/mimo-v2.6-flash"]);
    assert.deepEqual(idSchemes("cloud/clef-2"), ["cloud/clef-2", "clef-2:cloud"]);
    assert.deepEqual(idSchemes("gemma4:12b"), ["gemma4:12b"]);
  });

  it("catalogPriceFor matches every id spelling and resolves pinned event ids", () => {
    const catalog = {
      "ollama/gpt-oss:120b-cloud": { input: 0.15, output: 0.6 },
      "ollama/deepseek-v4-pro:cloud": { input: 1.32, resolvedId: "deepseek-v4-pro:0813" },
    };
    // pi events say ":cloud", the daemon says "-cloud", the cloud catalog says bare.
    for (const id of ["gpt-oss:120b:cloud", "gpt-oss:120b-cloud", "gpt-oss:120b", "ollama/gpt-oss:120b-cloud"]) {
      assert.equal(catalogPriceFor(catalog, id)?.input, 0.15, id);
    }
    // A pinned event id answers through the entry that recorded the pin.
    assert.equal(catalogPriceFor(catalog, "deepseek-v4-pro:0813")?.input, 1.32);
    // A different size never matches through a tagged base.
    assert.equal(catalogPriceFor(catalog, "gpt-oss:20b"), undefined);
  });
});

describe("per-model off-peak pricing (2026-12-30 fix)", () => {
  // Only models with a published "(Off-Peak)" row discount off-peak (deepseek
  // today). Flat-priced models MUST keep their list price - the old blanket
  // multiplier halved them and inverted H3's off-peak reading.
  const catalog = {
    "ollama/deepseek-v4.1-flash:1214:cloud": {
      input: 0.3,
      cached: 0.006,
      output: 1.2,
      offPeakInput: 0.15,
      offPeakCached: 0.003,
      offPeakOutput: 0.6,
    },
    "ollama/mimo-v2.6-flash:cloud": { input: 0.14, cached: 0.0028, output: 0.28 },
    "ollama/beam:cloud": { input: 0.125, cached: 0.015, output: 0.4, offPeakInput: 0.1 },
  };

  it("applies the published off-peak row only when offPeak is true", () => {
    const peak = effectivePriceFor(catalog, "deepseek-v4.1-flash:1214:cloud", false)!;
    assert.deepEqual(peak, { input: 0.3, cached: 0.006, output: 1.2, offPeakApplied: false });
    const off = effectivePriceFor(catalog, "deepseek-v4.1-flash:1214:cloud", true)!;
    assert.deepEqual(off, { input: 0.15, cached: 0.003, output: 0.6, offPeakApplied: true });
  });

  it("never discounts a flat-priced model off-peak (regression pin for the H3 bug)", () => {
    assert.deepEqual(effectivePriceFor(catalog, "mimo-v2.6-flash:cloud", true), {
      input: 0.14,
      cached: 0.0028,
      output: 0.28,
      offPeakApplied: false,
    });
  });

  it("partial off-peak rows override only the fields they carry", () => {
    const eff = effectivePriceFor(catalog, "beam:cloud", true)!;
    assert.equal(eff.input, 0.1); // off-peak override
    assert.equal(eff.output, 0.4); // no offPeakOutput -> list price
    assert.equal(eff.offPeakApplied, true);
  });

  it("catalogValueUsd charges flat models at list off-peak and deepseek at its off-peak row", () => {
    const usage = { input: 1_000_000, output: 100_000, cacheRead: 500_000 };
    // deepseek off-peak: 1M*0.15 + 0.1M*0.6 + 0.5M*0.003 = 0.15 + 0.06 + 0.0015
    assert.ok(Math.abs((catalogValueUsd(catalog, "deepseek-v4.1-flash:1214:cloud", usage, true) ?? 0) - 0.2115) < 1e-9);
    // mimo is flat: same value on and off peak (was halved by the old multiplier)
    const peak = catalogValueUsd(catalog, "mimo-v2.6-flash:cloud", usage, false)!;
    const off = catalogValueUsd(catalog, "mimo-v2.6-flash:cloud", usage, true)!;
    assert.ok(Math.abs(peak - (0.14 + 0.028 + 0.0014)) < 1e-9, `peak=${peak}`);
    assert.equal(off, peak);
  });

  it("no catalog price -> undefined, never a silent 0", () => {
    assert.equal(catalogValueUsd(catalog, "some-new-model", { input: 1000 }, true), undefined);
  });
});

describe("on/off-peak", () => {
  it("weekday 12-18 UTC is on-peak, everything else off-peak", () => {
    assert.equal(isOffPeak(new Date("2026-02-04T13:00:00Z"), DEFAULT_OFFPEAK), false); // Wed 13:00
    assert.equal(isOffPeak(new Date("2026-02-04T09:00:00Z"), DEFAULT_OFFPEAK), true); // Wed 09:00
    assert.equal(isOffPeak(new Date("2026-02-04T18:00:00Z"), DEFAULT_OFFPEAK), true); // Wed 18:00 (end exclusive)
    assert.equal(isOffPeak(new Date("2026-02-08T13:00:00Z"), DEFAULT_OFFPEAK), true); // Sun 13:00
  });

  it("planner prefers the off-peak binding outside 12-18 UTC and on weekends", () => {
    const roles: RolesFile = {
      version: 1,
      roles: {
        planner: {
          model: "ollama/deepseek-v4-pro:cloud",
          onPeakModel: "ollama/mistral-large-4:cloud",
          offPeakModel: "ollama/deepseek-v4-pro:cloud",
        },
      },
    };
    const planner = roles.roles!.planner;
    const onPeak = roleCandidates(planner, new Date("2026-02-04T13:00:00Z"));
    assert.equal(onPeak[0], "ollama/mistral-large-4:cloud");
    const offPeak = roleCandidates(planner, new Date("2026-02-04T03:00:00Z"));
    assert.equal(offPeak[0], "ollama/deepseek-v4-pro:cloud");
    const weekend = roleCandidates(planner, new Date("2026-02-08T13:00:00Z"));
    assert.equal(weekend[0], "ollama/deepseek-v4-pro:cloud");
  });

  it("a role without peak bindings just uses its model", () => {
    const refs = roleCandidates({ model: "ollama/beam:cloud" }, new Date("2026-02-04T13:00:00Z"));
    assert.deepEqual(refs, ["ollama/beam:cloud"]);
  });
});

describe("the shipped roles.json", () => {
  it("loads with driver/scout/planner/reviewer/executor/judge and a judge fallback", () => {
    const roles = loadRoles();
    assert.ok(roles.roles?.driver?.model?.startsWith("ollama/"));
    assert.equal(roles.roles?.scout?.model, "ollama/mimo-v2.6-flash:cloud", "scout dropped beam (AA index 15, H2: 19x slower)");
    const planner = roles.roles?.planner;
    assert.equal(planner?.model, "ollama/deepseek-v4.1-flash:1214:cloud", "planner = deepseek-v4.1-flash (2026-12-30 decision)");
    assert.equal(planner?.offPeakModel, undefined, "deepseek is the model at both peak and off-peak; price resolver applies the off-peak row");
    const onPeak = roleCandidates(planner!, new Date("2026-02-04T13:00:00Z"));
    assert.equal(onPeak[0], planner?.model, "on-peak planner resolves through the base binding");
    assert.deepEqual(planner?.fallbacks, ["ollama/mimo-v2.6-pro:cloud", "ollama/hy4:cloud"], "fallback ladder = mimo-pro then hy4");
    assert.equal(roles.roles?.reviewer?.model, "ollama/deepseek-v4.1-flash:1214:cloud");
    assert.deepEqual(roles.roles?.reviewer?.fallbacks, ["ollama/mimo-v2.6-pro:cloud"]);
    assert.equal(roles.roles?.executor?.model, "ollama/mimo-v2.6-flash:cloud", "executor = planned subagent default (M7)");
    assert.equal(roles.roles?.judge?.provider, "ollama-decisions");
    assert.equal(roles.roles?.judge?.id, "clef-2:cloud");
    assert.equal(roles.roles?.judge?.fallbacks?.[0]?.id, "clef:cloud");
    assert.ok(roles.offPeak, "off-peak block required for H6 accounting");
    const hy4 = roles.catalog?.["ollama/hy4:cloud"];
    assert.ok(hy4 && hy4.contextWindow === 1048576 && hy4.input === 0.834 && hy4.output === 2.501, "hy4 catalog snapshot for drift");
    assert.ok(roles.catalog && Object.keys(roles.catalog).length >= 8, "catalog snapshot for drift detection");
  });
});

describe("drift detection (§8.5)", () => {
  const roles: RolesFile = {
    version: 1,
    roles: {
      driver: { model: "ollama/mimo-v2.6-flash:cloud" },
      planner: { model: "ollama/deepseek-v4-pro:cloud", onPeakModel: "ollama/mistral-large-4:cloud" },
      judge: { provider: "ollama-decisions", id: "clef-2:cloud" },
    },
    catalog: {
      "ollama/mimo-v2.6-flash:cloud": { contextWindow: 1000000, input: 0.14 },
      "ollama/deepseek-v4-pro:cloud": { contextWindow: 1000000, input: 1.32 },
      "ollama/mistral-large-4:cloud": { contextWindow: 1000000, input: 0.7 },
      "ollama-decisions/clef-2:cloud": { input: 0.24 },
    },
  };

  const liveOk: LiveEntry[] = [
    { provider: "ollama", id: "mimo-v2.6-flash:cloud", contextWindow: 1000000, input: 0.14 },
    { provider: "ollama", id: "deepseek-v4-pro:cloud", contextWindow: 1000000, input: 1.32 },
    { provider: "ollama", id: "mistral-large-4:cloud", contextWindow: 1000000, input: 0.7 },
    { provider: "ollama-decisions", id: "clef-2:cloud", input: 0.24 },
  ];

  it("all present and unchanged -> ok, no new models", () => {
    const r = computeDrift(roles, liveOk);
    assert.equal(r.changed, false);
    assert.ok(r.rows.every((row) => row.status === "ok"));
    assert.deepEqual(r.newUnassigned, []);
  });

  it("missing model is flagged (renamed id never silently swaps)", () => {
    const r = computeDrift(roles, liveOk.filter((e) => e.id !== "deepseek-v4-pro:cloud"));
    assert.equal(r.changed, true);
    const row = r.rows.find((x) => x.model.includes("deepseek-v4-pro"));
    assert.equal(row?.status, "MISSING");
  });

  it("price change is flagged with both numbers", () => {
    const live = liveOk.map((e) => (e.id === "deepseek-v4-pro:cloud" ? { ...e, input: 1.6 } : e));
    const r = computeDrift(roles, live);
    const row = r.rows.find((x) => x.status === "PRICE CHANGED");
    assert.ok(row);
    assert.ok(row!.detail?.includes("$1.320") && row!.detail?.includes("$1.600"));
  });

  it("provider-reported cost 0 is 'unknown', not a price change (Ollama hardcodes 0)", () => {
    const live = liveOk.map((e) => (e.id === "deepseek-v4-pro:cloud" ? { ...e, input: 0 } : e));
    const r = computeDrift(roles, live);
    assert.equal(r.rows.some((x) => x.status === "PRICE CHANGED"), false, "cost 0 must not flag PRICE CHANGED");
    assert.equal(r.changed, false);
    assert.equal(r.priceCheckSkipped, 1);
    assert.ok(formatDrift(r).includes("price check skipped"));
  });

  it("context window shrink is flagged", () => {
    const live = liveOk.map((e) => (e.id === "mimo-v2.6-flash:cloud" ? { ...e, contextWindow: 500000 } : e));
    const r = computeDrift(roles, live);
    assert.ok(r.rows.some((x) => x.status === "CONTEXT CHANGED"));
  });

  it("new catalog models are listed as unassigned, never auto-bound", () => {
    const live = [...liveOk, { provider: "ollama", id: "qwen3.5-coder-30b:cloud" }];
    const r = computeDrift(roles, live);
    assert.deepEqual(r.newUnassigned, ["ollama/qwen3.5-coder-30b:cloud"]);
    assert.equal(r.changed, false);
  });

  it("a pinned cloud tag resolves as PINNED, not MISSING; resolvedId records it; a moved pin is drift", () => {
    const pinned = liveOk.map((e) => (e.id === "deepseek-v4-pro:cloud" ? { ...e, id: "deepseek-v4-pro:0813" } : e));

    const r1 = computeDrift(roles, pinned);
    const row1 = r1.rows.find((x) => x.model.includes("deepseek-v4-pro"));
    assert.equal(row1?.status, "PINNED", row1?.detail);
    assert.ok(row1?.detail?.includes("deepseek-v4-pro:0813"), row1?.detail);
    assert.equal(r1.changed, true, "an unrecorded pin is drift worth reviewing");

    const recorded: RolesFile = {
      ...roles,
      catalog: {
        ...roles.catalog!,
        "ollama/deepseek-v4-pro:cloud": { ...roles.catalog!["ollama/deepseek-v4-pro:cloud"], resolvedId: "deepseek-v4-pro:0813" },
      },
    };
    const r2 = computeDrift(recorded, pinned);
    assert.equal(r2.rows.find((x) => x.model.includes("deepseek-v4-pro"))?.status, "ok");
    assert.equal(r2.changed, false);

    const moved = computeDrift(
      recorded,
      pinned.map((e) => (e.id === "deepseek-v4-pro:0813" ? { ...e, id: "deepseek-v4-pro:0901" } : e)),
    );
    const row3 = moved.rows.find((x) => x.model.includes("deepseek-v4-pro"));
    assert.equal(row3?.status, "PINNED");
    assert.ok(row3?.detail?.includes("pin moved"), row3?.detail);
    assert.ok(row3?.detail?.includes("re-run the judged set"), row3?.detail);
  });

  it("a tagged ref never matches a different tag of the same base (gpt-oss:120b vs :20b)", () => {
    const r = computeDrift(roles, [...liveOk, { provider: "ollama", id: "gpt-oss:20b" }]);
    assert.deepEqual(r.newUnassigned, ["ollama/gpt-oss:20b"], "a different size is genuinely new");
    const r2 = computeDrift(
      { ...roles, roles: { ...roles.roles, scout: { model: "ollama/gpt-oss:120b:cloud" } } },
      [{ provider: "ollama", id: "gpt-oss:20b" }],
    );
    assert.equal(r2.rows.find((x) => x.model.includes("gpt-oss"))?.status, "MISSING", ":120b must not resolve through :20b");
  });

  it("local pulls and registry views are never 'new in catalog'; a local copy still answers presence", () => {
    const live: LiveEntry[] = [
      ...liveOk,
      { provider: "ollama", id: "gemma4:12b", source: "local", pulled: true },
      { provider: "ollama", id: "gpt-oss:120b-cloud", source: "registry" },
      { provider: "ollama", id: "deepseek-v4-pro:0901" }, // pinned variant of an assigned base
    ];
    const r = computeDrift(roles, live);
    assert.deepEqual(r.newUnassigned, []);
    assert.deepEqual(r.pulledLocal, ["gemma4:12b"]);

    const degraded = computeDrift(roles, [{ provider: "ollama", id: "mimo-v2.6-flash:cloud", source: "local" }]);
    assert.equal(degraded.rows.find((x) => x.model.includes("mimo"))?.status, "ok", "cloud down: local copy still counts");
  });

  it("formats the §8.5 report", () => {
    const r = computeDrift(roles, liveOk.filter((e) => e.id !== "mistral-large-4:cloud"));
    const text = formatDrift(r);
    assert.ok(text.includes("role"));
    assert.ok(text.includes("MISSING"));
    assert.ok(text.includes("DRIFT DETECTED"));
  });
});
