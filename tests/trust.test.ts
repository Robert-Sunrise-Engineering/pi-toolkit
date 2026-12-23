/**
 * Trust map resolution and layering (PLAN.md §5.2). Note: NEVER trust.json -
 * pi owns that file; our ground truth is environments.json.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  detectKnownTarget,
  effectiveEnvironment,
  loadTrustMap,
  normalizePath,
  resolveEnvironment,
  type TrustMap,
} from "../extensions/policy/trust.ts";

const TRUST: TrustMap = {
  version: 1,
  projects: {
    "C:/Users/user/projects": { environment: "development" },
    "C:\\Users\\user\\projects\\awsinfra-prod": { environment: "production", write: false },
    "C:/Users/user/projects/awsinfra-staging": { environment: "staging" },
    "C:/Users/user/projects/*": { environment: "development" },
  },
  endpoints: { "*.prod.acme-internal": { environment: "production" } },
  accounts: { "prod-admin@acme-aws": { environment: "production" } },
};

describe("path normalization", () => {
  it("case-insensitive, forward slashes, no trailing slash", () => {
    assert.equal(normalizePath("C:\\Users\\user\\projects\\awsinfra\\"), "c:/users/user/projects/awsinfra");
  });
});

describe("resolution order (exact -> ancestor -> glob -> unknown)", () => {
  it("exact match wins, backslash entries match forward-slash queries", () => {
    const r = resolveEnvironment(TRUST, "C:/Users/user/projects/awsinfra-prod");
    assert.equal(r.environment, "production");
    assert.equal(r.source, "exact");
    assert.equal(r.write, false);
  });

  it("nearest ancestor wins over a shallower one", () => {
    const r = resolveEnvironment(TRUST, "C:/Users/user/projects/awsinfra-staging/terraform");
    assert.equal(r.environment, "staging");
    assert.equal(r.source, "ancestor");
    assert.equal(r.matched, "C:/Users/user/projects/awsinfra-staging");
  });

  it("projects root catches unlisted repos as development", () => {
    const r = resolveEnvironment(TRUST, "C:/Users/user/projects/some-new-repo");
    assert.equal(r.environment, "development");
    assert.equal(r.source, "ancestor");
  });

  it("glob patterns work when nothing else matches", () => {
    const r = resolveEnvironment(TRUST, "D:/elsewhere/project");
    // 'C:/Users/user/projects/*' does not match D:/... -> unknown
    assert.equal(r.source, "unknown");
    assert.equal(r.unlisted, true);
    const g = resolveEnvironment({ version: 1, projects: { "D:/**": { environment: "staging" } } }, "D:/work/app");
    assert.equal(g.environment, "staging");
    assert.equal(g.source, "glob");
  });

  it("no entry at all -> unknown (escalates like production, flagged)", () => {
    const r = resolveEnvironment({ version: 1 }, "C:/whatever");
    assert.equal(r.environment, "unknown");
    assert.equal(r.unlisted, true);
  });
});

describe("known targets", () => {
  it("glob endpoint matches inside command text", () => {
    const hit = detectKnownTarget(TRUST, "curl https://api.prod.acme-internal/health");
    assert.equal(hit?.entry.environment, "production");
  });

  it("account literal matches", () => {
    const hit = detectKnownTarget(TRUST, "aws sts assume-role --role prod-admin@acme-aws");
    assert.equal(hit?.entry.environment, "production");
  });

  it("nothing matches -> undefined", () => {
    assert.equal(detectKnownTarget(TRUST, "echo hello"), undefined);
  });
});

describe("effective environment never downgrades", () => {
  it("trust map wins over a conflicting judge answer", () => {
    assert.equal(effectiveEnvironment("development", "production", true), "development");
    assert.equal(effectiveEnvironment("production", "development", true), "production");
  });

  it("judge fills the gap only when confident and non-unknown", () => {
    assert.equal(effectiveEnvironment("unknown", "staging", true), "staging");
    assert.equal(effectiveEnvironment("unknown", "staging", false), "unknown");
    assert.equal(effectiveEnvironment("unknown", "unknown", true), "unknown");
  });
});

describe("layered loading", () => {
  it("loads the repo environments.json and resolves the real cwd", () => {
    const load = loadTrustMap({ cwd: "C:/Users/user/projects/awsinfra-prod", projectTrusted: false });
    assert.deepEqual(load.errors, [], load.errors.join("; "));
    assert.equal(load.env, "production");
    assert.ok(Object.keys(load.trust.projects ?? {}).length >= 3);
    assert.ok(load.sources.some((s) => s.includes("environments.json")));
    // We must never have written pi's trust.json - that file is pi's.
    assert.ok(!load.sources.some((s) => s.endsWith("trust.json")));
  });

  it("development repos resolve as development via the projects root entry", () => {
    const load = loadTrustMap({ cwd: "C:/Users/user/projects/awsinfra", projectTrusted: false });
    assert.equal(load.env, "development");
  });
});
