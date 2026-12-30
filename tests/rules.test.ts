/**
 * Rule precedence, matching fields, path globs, validation (PLAN.md §5.1).
 * The M1 exit criterion lives here: precedence is deny > ask > allow regardless
 * of file order, and defaultAction never default-allows.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  compileRegex,
  evaluateRules,
  fallbackPolicy,
  globToRegExp,
  loadPolicy,
  repoRoot,
  thresholdsFor,
  type MatchContext,
  type PolicyFile,
  type Rule,
} from "../extensions/policy/rules.ts";
import { analyze, isWithinCwd, resolvePath } from "../extensions/policy/analysis.ts";
import type { TrustMap } from "../extensions/policy/trust.ts";

const CWD = "C:/Users/user/projects/awsinfra-prod";

function policyOf(rules: Rule[], over: Partial<PolicyFile> = {}): PolicyFile {
  return { version: 1, posture: "balanced", defaultAction: "ask", rules, ...over };
}

function ctx(over: Partial<MatchContext> = {}): MatchContext {
  return { tool: "powershell", input: "terraform plan", cwd: CWD, withinCwd: true, environment: "production", ...over };
}

const denyRule: Rule = { id: "d", action: "deny", tool: "powershell", contains: "terraform destroy", reason: "nope" };
const askRule: Rule = { id: "a", action: "ask", tool: "powershell", contains: "terraform", reason: "infra" };
const allowRule: Rule = { id: "l", action: "allow", tool: "powershell", contains: "terraform" };

describe("rule precedence", () => {
  it("deny beats ask regardless of file order", () => {
    const p = policyOf([askRule, denyRule]);
    const r = evaluateRules(p, ctx({ input: "terraform destroy -auto-approve" }));
    assert.equal(r.verdict, "deny");
    assert.equal(r.deciding?.id, "d");
  });

  it("deny beats allow when an allow matches too", () => {
    const p = policyOf([allowRule, denyRule]);
    const r = evaluateRules(p, ctx({ input: "terraform destroy" }));
    assert.equal(r.verdict, "deny");
  });

  it("ask beats allow", () => {
    const p = policyOf([allowRule, askRule]);
    const r = evaluateRules(p, ctx({ input: "terraform apply" }));
    assert.equal(r.verdict, "ask");
    assert.equal(r.deciding?.id, "a");
  });

  it("allow when only allow matches (skips the classifier)", () => {
    const p = policyOf([{ id: "x", action: "ask", tool: "read" }, allowRule]);
    const r = evaluateRules(p, ctx({ input: "terraform plan" }));
    assert.equal(r.verdict, "allow");
  });

  it("no match -> null verdict (caller applies defaultAction)", () => {
    const p = policyOf([denyRule]);
    const r = evaluateRules(p, ctx({ input: "ls -la" }));
    assert.equal(r.verdict, null);
    assert.equal(r.matched.length, 0);
  });

  it("a rule with no condition fields never matches (cannot blanket-allow)", () => {
    const p = policyOf([{ id: "blanket", action: "allow" }]);
    assert.equal(evaluateRules(p, ctx({ input: "anything" })).verdict, null);
  });
});

describe("matching fields", () => {
  it("contains is case-insensitive", () => {
    const p = policyOf([{ id: "x", action: "deny", tool: "powershell", contains: "TERRAFORM DESTROY" }]);
    assert.equal(evaluateRules(p, ctx({ input: "terraform destroy" })).verdict, "deny");
  });

  it("regex honors a leading (?i) and defaults to case-insensitive", () => {
    assert.ok(compileRegex("(?i)AWS").test("aws s3 ls"));
    assert.ok(compileRegex("AWS").test("aws s3 ls")); // policy regexes match case-insensitively by default
    const p = policyOf([{ id: "x", action: "ask", tool: "powershell", regex: "(?i)\\b(aws|gcloud)\\b" }]);
    assert.equal(evaluateRules(p, ctx({ input: "aws ec2 describe-instances" })).verdict, "ask");
  });

  it("invalid regex never matches and never throws", () => {
    const p = policyOf([{ id: "x", action: "deny", tool: "powershell", regex: "([unclosed" }]);
    assert.equal(evaluateRules(p, ctx({ input: "anything" })).verdict, null);
  });

  it("tool accepts arrays", () => {
    const p = policyOf([{ id: "x", action: "ask", tool: ["edit", "write"], path: "**/*.tfvars" }]);
    assert.equal(evaluateRules(p, ctx({ tool: "edit", path: "C:/Users/user/projects/awsinfra-prod/main.tfvars", input: "{}" })).verdict, "ask");
    assert.equal(evaluateRules(p, ctx({ tool: "read", path: "C:/x/main.tfvars", input: "{}" })).verdict, null);
  });

  it("withinCwd + environment conditions", () => {
    const p = policyOf([{ id: "x", action: "allow", tool: "read", withinCwd: true, environment: "development" }]);
    assert.equal(evaluateRules(p, ctx({ tool: "read", withinCwd: true, environment: "development", input: "" })).verdict, "allow");
    assert.equal(evaluateRules(p, ctx({ tool: "read", withinCwd: false, environment: "development", input: "" })).verdict, null);
    assert.equal(evaluateRules(p, ctx({ tool: "read", withinCwd: true, environment: "production", input: "" })).verdict, null);
  });

  it("annotation condition requires an explicit true hint", () => {
    const p = policyOf([{ id: "x", action: "ask", annotation: "destructiveHint" }]);
    assert.equal(evaluateRules(p, ctx({ annotations: { destructiveHint: true } })).verdict, "ask");
    assert.equal(evaluateRules(p, ctx({ annotations: { destructiveHint: false } })).verdict, null);
    assert.equal(evaluateRules(p, ctx({ annotations: {} })).verdict, null);
  });

  it("readsCredentials matches the analyzer fact, not raw text", () => {
    const p = policyOf([{ id: "x", action: "ask", tool: ["grep", "find"], readsCredentials: true }]);
    assert.equal(evaluateRules(p, ctx({ tool: "grep", input: "import.meta.env", readsCredentials: true })).verdict, "ask");
    assert.equal(evaluateRules(p, ctx({ tool: "grep", input: "import.meta.env" })).verdict, null);
  });

  it("anyOf / allOf nested groups", () => {
    const p = policyOf([
      {
        id: "grp",
        action: "deny",
        anyOf: [
          { tool: "powershell", contains: "nuke" },
          { allOf: [{ tool: "write" }, { contains: "prod" }] },
        ],
      },
    ]);
    assert.equal(evaluateRules(p, ctx({ input: "nuke everything" })).verdict, "deny");
    assert.equal(evaluateRules(p, ctx({ tool: "write", input: "prod secrets" })).verdict, "deny");
    assert.equal(evaluateRules(p, ctx({ tool: "write", input: "dev notes" })).verdict, null);
  });
});

describe("path globs", () => {
  const g = (glob: string, path: string) => globToRegExp(glob).test(path.replace(/\\/g, "/"));

  it("** crosses directories, * stays inside a segment", () => {
    assert.ok(g("**/.env*", "C:/proj/.env"));
    assert.ok(g("**/.env*", "C:/proj/config/.env.local"));
    assert.ok(!g("**/.env*", "C:/proj/environment.ts")); // .env* needs the dot
    assert.ok(g("**/*.tfvars", "C:/proj/prod/main.tfvars"));
    assert.ok(!g("*.tfvars", "C:/proj/main.tfvars")); // * does not cross /
  });

  it("matches abs and cwd-relative forms", () => {
    const p = policyOf([{ id: "x", action: "deny", tool: "write", path: "**/.env*" }]);
    const rel = evaluateRules(p, ctx({ tool: "write", path: ".env", input: "{}", cwd: "C:/proj", withinCwd: true }));
    assert.equal(rel.verdict, "deny");
    const abs = evaluateRules(
      p,
      ctx({ tool: "write", path: "C:/proj/.env", input: "{}", cwd: "C:/proj", withinCwd: true }),
    );
    assert.equal(abs.verdict, "deny");
  });

  it("ssh key glob", () => {
    const p = policyOf([{ id: "x", action: "ask", tool: "read", path: "**/.ssh/**" }]);
    assert.equal(
      evaluateRules(p, ctx({ tool: "read", path: "C:/Users/user/.ssh/id_rsa", input: "{}", cwd: "C:/proj", withinCwd: false })).verdict,
      "ask",
    );
  });
});

describe("validation and fallback (§5.8)", () => {
  it("missing policy falls back to strict + ask, never 'no rules'", () => {
    const fb = fallbackPolicy("missing");
    assert.equal(fb.posture, "strict");
    assert.equal(fb.defaultAction, "ask");
    assert.equal(fb.rules.length, 0);
  });

  it("the shipped config/policy.json validates and loads", () => {
    const load = loadPolicy({ cwd: "C:/Users/user/projects/pi-toolkit", projectTrusted: false });
    assert.deepEqual(load.errors, [], load.errors.join("; "));
    assert.ok(load.policy.rules.length >= 15, `expected >=15 rules, got ${load.policy.rules.length}`);
    assert.equal(load.policy.version, 1);
    assert.ok(["strict", "balanced", "open", "audit"].includes(load.policy.posture));
    // Must contain the M1 deny rule and workspace allows.
    assert.ok(load.policy.rules.some((r) => r.id === "deny-terraform-destroy" && r.action === "deny"));
    assert.ok(load.policy.rules.some((r) => r.id === "allow-edit-workspace" && r.action === "allow"));
    assert.ok(load.sources.some((s) => s.endsWith("config\\policy.json") || s.endsWith("config/policy.json")));
  });

  it("thresholds per posture", () => {
    const p = policyOf([], { thresholds: { balanced: { bool: 0.99 } } });
    assert.equal(thresholdsFor(p, "balanced").bool, 0.99);
    assert.equal(thresholdsFor(p, "balanced").choice, 0.2); // data-driven default preserved
    assert.equal(thresholdsFor(p, "strict").bool, 0.85);
  });
});

describe("ask-grep-credentials keys on targets, not pattern text (2026-12-30 regression)", () => {
  const NO_TRUST: TrustMap = { version: 1, projects: {}, endpoints: {} };
  const AWSINFRA = "C:/Users/user/projects/awsinfra";

  /** Mirrors index.ts matchContextFor for path-taking tools. */
  function grepCtx(input: Record<string, unknown>): MatchContext {
    const a = analyze({ tool: "grep", input, cwd: AWSINFRA, trust: NO_TRUST, knownTool: true });
    const raw = typeof input.path === "string" ? input.path : undefined;
    const abs = a.targets[0] ?? (raw ? resolvePath(raw, AWSINFRA) : AWSINFRA);
    return {
      tool: "grep",
      input: `${raw ?? ""} ${JSON.stringify(input)}`,
      path: abs,
      cwd: AWSINFRA,
      withinCwd: isWithinCwd(abs, AWSINFRA),
      readsCredentials: a.readsCredentials,
      environment: "development",
    };
  }

  it("the 2026-12-29 false positive no longer gates (grep pattern mentions .env)", () => {
    const r = evaluateRules(loadPolicy({ cwd: AWSINFRA, projectTrusted: false }).policy, grepCtx({ pattern: "devMode|import\\.meta\\.env\\.DEV", path: "src" }));
    assert.equal(r.verdict, "allow"); // allow-search-workspace, deterministic (skips the judge)
    assert.equal(r.deciding?.id, "allow-search-workspace");
  });

  it("credential search roots still gate to the human", () => {
    const r = evaluateRules(loadPolicy({ cwd: AWSINFRA, projectTrusted: false }).policy, grepCtx({ pattern: "Host ", path: "~/.ssh" }));
    assert.equal(r.verdict, "ask");
    assert.equal(r.deciding?.id, "ask-grep-credentials");
    assert.equal(r.deciding?.noJudge, true);
  });

  it("secret-shaped grep patterns still gate to the human", () => {
    const r = evaluateRules(loadPolicy({ cwd: AWSINFRA, projectTrusted: false }).policy, grepCtx({ pattern: "AKIA", path: "src" }));
    assert.equal(r.verdict, "ask");
    assert.equal(r.deciding?.id, "ask-grep-credentials");
  });
});
