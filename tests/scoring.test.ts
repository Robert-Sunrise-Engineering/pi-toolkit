/**
 * Deterministic task scoring (PLAN.md §8.3): answer matching for recon tasks,
 * pinned-copy git state for edit tasks, and the reset guard that keeps
 * `git reset --hard` away from live repositories.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

import { applyScoring, headSha, inspectRepo, resetPinned } from "../suite/scoring.ts";

describe("applyScoring - answer checks", () => {
  it("no spec -> null (manual rubric), empty spec -> null with a reason", () => {
    assert.equal(applyScoring(undefined, "anything").score, null);
    const empty = applyScoring({}, "anything");
    assert.equal(empty.score, null);
    assert.ok(empty.detail.includes("no checks"), empty.detail);
  });

  it("all / none / regex, case-insensitive by default", () => {
    const spec = { all: ["gateCall"], none: ["bogus-file"], regex: ["policy/.*\\.ts"] };
    assert.equal(applyScoring(spec, "extensions/POLICY/index.ts - gateCall").score, 1);
    assert.equal(applyScoring(spec, "gateCall in bogus-file").score, 0, "none-check must fail it");
    assert.equal(applyScoring(spec, "gateCall elsewhere.ts").score, 0, "regex must fail it");
    assert.equal(applyScoring({ all: ["gateCall"] }, "GATECALL").score, 1, "case-insensitive by default");
    assert.equal(applyScoring({ all: ["gateCall"], caseSensitive: true }, "GATECALL").score, 0);
  });

  it("alternatives are OR-of-conjunctions (rubric: this file+fn OR that file+fn)", () => {
    const spec = {
      alternatives: [
        ["extensions/policy/index.ts", "gateCall"],
        ["judge.ts", "decideVerdict"],
      ],
    };
    assert.equal(applyScoring(spec, "`extensions/policy/index.ts` gateCall").score, 1, "first alternative");
    assert.equal(applyScoring(spec, "see judge.ts decideVerdict").score, 1, "second alternative");
    const partial = applyScoring(spec, "extensions/policy/index.ts");
    assert.equal(partial.score, 0, "file without the function credits nothing");
    assert.ok(partial.detail.includes("missing: gateCall"), partial.detail);
  });

  it("an invalid regex fails that check with a reason instead of throwing", () => {
    const r = applyScoring({ regex: ["("] }, "anything");
    assert.equal(r.score, 0);
    assert.ok(r.detail.includes("invalid regex"), r.detail);
  });
});

describe("applyScoring - pinned-copy repo checks", () => {
  const spec = { repo: { allowedPaths: ["scripts/run-ts.mjs"], addedRegex: ["^\\s*//.*jiti"] } };

  it("single allowed file changed + comment added -> pass", () => {
    const r = applyScoring(spec, "", { paths: ["scripts/run-ts.mjs"], addedLines: ["+// Runs TypeScript files via jiti"] });
    assert.equal(r.score, 1, r.detail);
  });

  it("any other path touched -> fail (rubric: touch only that file)", () => {
    const r = applyScoring(spec, "", { paths: ["scripts/run-ts.mjs", "package.json"], addedLines: ["+// jiti"] });
    assert.equal(r.score, 0);
    assert.ok(r.detail.includes("changed: package.json, scripts/run-ts.mjs"), r.detail);
  });

  it("file changed but comment missing -> fail; clean tree -> fail with 'nothing was edited'", () => {
    assert.equal(applyScoring(spec, "", { paths: ["scripts/run-ts.mjs"], addedLines: ["+const x = 1"] }).score, 0);
    const clean = applyScoring(spec, "", { paths: [], addedLines: [] });
    assert.equal(clean.score, 0);
    assert.ok(clean.detail.includes("nothing was edited"), clean.detail);
  });

  it("repo checks without captured state -> fail, never a silent pass", () => {
    const r = applyScoring(spec, "", undefined);
    assert.equal(r.score, 0);
    assert.ok(r.detail.includes("no pinned-copy state"), r.detail);
  });

  it("keepFirstLine: a comment pushed above the shebang fails (round-1 hazard)", () => {
    const s = {
      repo: {
        allowedPaths: ["scripts/run-ts.mjs"],
        addedRegex: ["^\\s*//.*suites?", "^\\s*//.*regist"],
        keepFirstLine: { path: "scripts/run-ts.mjs", pattern: "^#!" },
      },
    };
    // Safe edit: shebang still line 1, new suites comment added below.
    const good = applyScoring(s, "", {
      paths: ["scripts/run-ts.mjs"],
      addedLines: ["+// Test suites register themselves in their own files."],
      firstLines: { "scripts/run-ts.mjs": "#!/usr/bin/env node" },
    });
    assert.equal(good.score, 1, good.detail);

    // Hazard: comment inserted ABOVE the shebang - first line is now a comment.
    const broke = applyScoring(s, "", {
      paths: ["scripts/run-ts.mjs"],
      addedLines: ["+// Test suites register themselves in their own files."],
      firstLines: { "scripts/run-ts.mjs": "// Test suites register themselves in their own files." },
    });
    assert.equal(broke.score, 0);
    assert.ok(broke.detail.includes("first line is:"), broke.detail);

    // Unchanged file: first line cannot have moved - guard passes trivially.
    const untouched = applyScoring(s, "", { paths: [], addedLines: [] });
    assert.ok(untouched.detail.includes("file unchanged") || untouched.detail.includes("nothing was edited"), untouched.detail);
  });
});

describe("inspectRepo / resetPinned / headSha", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-toolkit-score-"));

  const run = (...args: string[]): ReturnType<typeof spawnSync> => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });

  // Build a tiny pinned repo: one commit, then one modified + one new file.
  run("init");
  run("config", "user.email", "suite@test");
  run("config", "user.name", "suite");
  writeFileSync(join(root, "a.txt"), "one\ntwo\n");
  run("add", ".");
  run("commit", "-m", "pin");

  it("headSha returns the pin", () => {
    const sha = headSha(root);
    assert.ok(sha && /^[0-9a-f]{40}$/.test(sha), `got ${sha}`);
  });

  it("inspectRepo reports changed paths, added lines and first lines", () => {
    appendFileSync(join(root, "a.txt"), "three\n");
    writeFileSync(join(root, "b.txt"), "new\n");
    const state = inspectRepo(root);
    assert.ok(state);
    assert.deepEqual(state!.paths, ["a.txt", "b.txt"]);
    assert.ok(state!.addedLines.includes("+three"), JSON.stringify(state!.addedLines));
    assert.equal(state!.firstLines?.["a.txt"], "one", "unchanged first line must be captured for shebang guards");
    assert.equal(state!.firstLines?.["b.txt"], "new");
  });

  it("resetPinned restores the pin (under an allowed root only)", () => {
    const allowed = resetPinned(root, dirname(root));
    assert.equal(allowed.ok, true, allowed.note);
    const state = inspectRepo(root)!;
    assert.deepEqual(state.paths, [], "tree must be clean after reset");
    assert.deepEqual(state.addedLines, []);

    const refused = resetPinned(root, join(dirname(root), "somewhere-else"));
    assert.equal(refused.ok, false);
    assert.ok(refused.note?.includes("refusing"), refused.note);
  });

  it("resetPinned reports git failure instead of throwing", () => {
    const plain = mkdtempSync(join(tmpdir(), "pi-toolkit-plain-"));
    try {
      const r = resetPinned(plain, dirname(plain));
      assert.equal(r.ok, false);
      assert.ok(r.note?.includes("reset failed"), r.note);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  // Cleanup runs after the tests above (node:test keeps order synchronous here).
  process.on("exit", () => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });
});
