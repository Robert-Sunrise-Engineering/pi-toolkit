/**
 * Router role bindings: id schemes, on/off-peak resolution, drift detection
 * (PLAN.md §5.5, §8.2, §8.5).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  catalogPriceFor,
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
    assert.ok(roles.roles?.scout?.model);
    const planner = roles.roles?.planner;
    assert.ok(planner?.offPeakModel, "planner needs an off-peak binding");
    assert.notEqual(planner?.offPeakModel, planner?.model, "on-peak (base) and off-peak planner must differ");
    // On-peak resolves through the base binding when onPeakModel is omitted
    // (model == onPeakModel would be pure duplication; roleCandidates dedups anyway).
    const onPeak = roleCandidates(planner!, new Date("2026-02-04T13:00:00Z"));
    assert.equal(onPeak[0], planner?.model, "on-peak planner resolves through the base binding");
    assert.ok(onPeak.includes("ollama/mistral-large-4:cloud"), "mistral stays as the emergency fallback");
    assert.equal(roles.roles?.executor?.model, "ollama/mimo-v2.6-flash:cloud", "executor = planned subagent default (M7)");
    assert.equal(roles.roles?.judge?.provider, "ollama-decisions");
    assert.equal(roles.roles?.judge?.id, "clef-2:cloud");
    assert.equal(roles.roles?.judge?.fallbacks?.[0]?.id, "clef:cloud");
    assert.ok(roles.offPeak, "off-peak block required for H6 accounting");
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
