/**
 * Catalog assembly (extensions/feedback/catalog.ts): three sources, one
 * merged list - the cloud catalog is authoritative for presence and "new
 * models", the local pulled list is annotation/fallback, pi's registry only
 * contributes metadata. See catalog.ts for why the pulled list alone lied.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { assembleCatalog } from "../extensions/feedback/catalog.ts";
import { computeDrift, formatDrift, type LiveEntry } from "../extensions/feedback/drift.ts";
import { normalizeModelKey } from "../extensions/feedback/pricing.ts";
import type { RolesFile } from "../extensions/router/roles.ts";

describe("normalizeModelKey across every id scheme", () => {
  it("provider prefix, :cloud, cloud/ and the daemon's -cloud alias all land on the bare id", () => {
    assert.equal(normalizeModelKey("ollama/mimo-v2.6-flash:cloud"), "mimo-v2.6-flash");
    assert.equal(normalizeModelKey("cloud/deepseek-v4-pro"), "deepseek-v4-pro");
    assert.equal(normalizeModelKey("gpt-oss:120b-cloud"), "gpt-oss:120b");
    assert.equal(normalizeModelKey("deepseek-v4.1-flash:1017-cloud"), "deepseek-v4.1-flash:1017");
    assert.equal(normalizeModelKey("clef-2:35b-a3b"), "clef-2:35b-a3b", "pinned tags are not aliases");
  });
});

describe("assembleCatalog", () => {
  const cloud: LiveEntry[] = [
    { provider: "ollama", id: "beam" },
    { provider: "ollama", id: "deepseek-v4-pro:0813" },
    { provider: "ollama", id: "gemma4:31b" },
  ];
  const local: LiveEntry[] = [
    { provider: "ollama", id: "beam:cloud" },
    { provider: "ollama", id: "deepseek-v4-pro:cloud" },
    { provider: "ollama", id: "gemma4:12b" },
  ];

  it("a local alias merges into its cloud entry and marks it pulled", () => {
    const out = assembleCatalog(cloud, local);
    const beam = out.find((e) => normalizeModelKey(e.id) === "beam");
    assert.ok(beam && beam.source === "cloud");
    assert.equal(beam.pulled, true);
    assert.equal(out.some((e) => e.id === "beam:cloud"), false, "the alias itself must not duplicate the cloud entry");
  });

  it("an unpinned local alias never masks a pinned cloud id (the pin stays visible to drift)", () => {
    const out = assembleCatalog(cloud, local);
    const pin = out.find((e) => e.id === "deepseek-v4-pro:0813");
    assert.ok(pin, "the pinned cloud entry must survive");
    assert.equal(pin.pulled, true, "local alias of the same base means the model is pulled");
    const alias = out.find((e) => e.id === "deepseek-v4-pro:cloud");
    assert.ok(alias && alias.source === "local", "alias stays a separate local entry so PINNED detection can see the cloud id");
  });

  it("local-only models stay local (annotation, never 'new in catalog')", () => {
    const out = assembleCatalog(cloud, local);
    const g = out.find((e) => e.id === "gemma4:12b");
    assert.ok(g && g.source === "local");
    assert.equal(g.pulled, true);
  });

  it("registry entries come first so pi's metadata survives the merge", () => {
    const registry: LiveEntry[] = [{ provider: "ollama", id: "mimo-v2.6-flash:cloud", contextWindow: 1000000, input: 0 }];
    const out = assembleCatalog(cloud, local, registry);
    assert.equal(out[0].id, "mimo-v2.6-flash:cloud");
    assert.equal(out[0].source, "registry");
    assert.equal(out[0].contextWindow, 1000000);
  });
});

describe("presence report provenance", () => {
  const roles: RolesFile = {
    version: 1,
    roles: { scout: { model: "ollama/beam:cloud" } },
    catalog: { "ollama/beam:cloud": { input: 0.125, output: 0.4 } },
  };

  it("renders the presence source and pulled list; only cloud models count as new", () => {
    const entries = assembleCatalog(
      [
        { provider: "ollama", id: "beam" },
        { provider: "ollama", id: "kimi-k3" },
      ],
      [
        { provider: "ollama", id: "beam:cloud" },
        { provider: "ollama", id: "gemma4:12b" },
      ],
    );
    const r = computeDrift(roles, entries, {
      presenceSource: "https://ollama.com/api/tags (2 models) + local pulled aliases (2)",
    });
    const text = formatDrift(r);
    assert.equal(r.rows.find((x) => x.model.includes("beam"))?.status, "ok");
    assert.deepEqual(r.newUnassigned, ["ollama/kimi-k3"], "local-only gemma4:12b must not be listed");
    assert.deepEqual(r.pulledLocal, ["beam", "gemma4:12b"]);
    assert.ok(text.includes("presence: https://ollama.com/api/tags"), text);
    assert.ok(text.includes("pulled locally: beam, gemma4:12b"), text);
    assert.equal(r.changed, false);
  });
});
