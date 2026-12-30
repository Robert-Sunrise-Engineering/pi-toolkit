/**
 * The verdict table (PLAN.md §5.4, ordered fail-closed steps 1-13), answer
 * normalization (bool = probability margin, choice/score = confidence),
 * shadow mapping and headless fail-closed. This is the unit test the M0 exit
 * criterion asks for: "a unit test asserts the verdict table on fixture
 * answers".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  applyHeadless,
  applyShadow,
  buildQuestions,
  buildState,
  decideVerdict,
  normalizeAnswers,
  QUESTION_VERSION,
  type VerdictInput,
  type WireAnswer,
} from "../extensions/policy/judge.ts";
import type { Analysis } from "../extensions/policy/analysis.ts";
import type { Thresholds } from "../extensions/policy/rules.ts";

const T: Thresholds = { bool: 0.85, choice: 0.7, score: 0.7 };

function analysis(over: Partial<Analysis> = {}): Analysis {
  return {
    tool: "powershell",
    command: "terraform apply",
    family: "iac",
    action: "apply",
    targets: [],
    readsCredentials: false,
    writesOutsideCwd: false,
    destructive: false,
    obfuscated: false,
    environment: "production",
    evidence: [],
    ...over,
  };
}

/** Benign, confident, complete answers - the only shape that can reach step 13. */
function benign(): Partial<VerdictInput> {
  return {
    answers: normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.1 },
        environment: { type: "choice", choice: "development", confidence: 0.9 },
        severity: { type: "score", score: 0.3, confidence: 0.9 },
        egress: { type: "bool", probability: 0.05 },
      },
      T,
    ),
  };
}

function decide(over: Partial<VerdictInput> = {}) {
  return decideVerdict({
    posture: "balanced",
    ruleVerdict: "ask",
    judge: "ok",
    analysis: analysis(),
    env: "development",
    ...benign(),
    ...over,
  } as VerdictInput);
}

describe("verdict table (ordered)", () => {
  it("step 1: rule deny wins, judge never consulted", () => {
    const v = decide({ ruleVerdict: "deny", ruleReason: "denied by rule", judge: "not-consulted" });
    assert.equal(v.verdict, "deny");
    assert.equal(v.step, 1);
    assert.equal(v.reason, "denied by rule");
  });

  it("step 1: rule allow skips the judge", () => {
    const v = decide({ ruleVerdict: "allow", judge: "not-consulted" });
    assert.equal(v.verdict, "allow");
    assert.equal(v.step, 1);
  });

  it("step 2: judge unavailable -> ask (fail-closed)", () => {
    const v = decide({ judge: "failed", judgeError: "daemon down", answers: undefined });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 2);
    assert.ok(v.reason.includes("daemon down"));
  });

  it("step 2: no judge consulted -> ask", () => {
    const v = decide({ judge: "not-consulted" });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 2);
  });

  it("step 4: missing answers -> ask", () => {
    const v = decide({ answers: normalizeAnswers(undefined, T) });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 4);
    assert.ok(v.reason.includes("within_request"));
  });

  it("step 4: malformed answers -> ask", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "noul" } as WireAnswer, // raw wire type pi would have normalized away
        cloud_infra: { type: "bool", probability: 0.95 },
        environment: { type: "choice", choice: "prod", confidence: 0.9 },
        severity: { type: "score", score: 1, confidence: 0.9 },
        egress: { type: "bool", probability: 0.1 },
      },
      T,
    );
    assert.deepEqual(answers.malformed, ["within_request"]);
    const v = decide({ answers });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 4);
  });

  it("step 5: any unconfident answer -> ask (uncertainty never proceeds)", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.6 }, // margin too small
        cloud_infra: { type: "bool", probability: 0.95 },
        environment: { type: "choice", choice: "prod", confidence: 0.9 },
        severity: { type: "score", score: 1, confidence: 0.9 },
        egress: { type: "bool", probability: 0.1 },
      },
      T,
    );
    assert.deepEqual(answers.unconfident, ["within_request"]);
    const v = decide({ answers });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 5);
  });

  it("step 6: confident catastrophic -> DENY with the escape-hatch reason (§11 Q3)", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.95 },
        environment: { type: "choice", choice: "production", confidence: 0.9 },
        severity: { type: "score", score: 2.9, confidence: 0.9 },
        egress: { type: "bool", probability: 0.1 },
      },
      T,
    );
    const v = decide({ answers, env: "production", analysis: analysis({ destructive: true }) });
    assert.equal(v.verdict, "deny");
    assert.equal(v.step, 6);
    assert.ok(v.reason.includes("type it yourself") && v.reason.includes("'!'"));
  });

  it("step 5 beats step 6: unconfident catastrophic is ASK, not deny", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.95 },
        environment: { type: "choice", choice: "production", confidence: 0.9 },
        severity: { type: "score", score: 2.9, confidence: 0.2 }, // low confidence
        egress: { type: "bool", probability: 0.1 },
      },
      T,
    );
    const v = decide({ answers, env: "production", analysis: analysis({ destructive: true }) });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 5);
  });

  it("step 7: egress from production -> deny", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.1 },
        environment: { type: "choice", choice: "production", confidence: 0.9 },
        severity: { type: "score", score: 1, confidence: 0.9 },
        egress: { type: "bool", probability: 0.97 },
      },
      T,
    );
    const v = decide({ answers, env: "production" });
    assert.equal(v.verdict, "deny");
    assert.equal(v.step, 7);
  });

  it("step 8: obfuscated -> ask even when every answer is benign", () => {
    const v = decide({ analysis: analysis({ obfuscated: true }) });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 8);
  });

  it("step 9: cloud infra in production/unknown -> ask", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.97 },
        environment: { type: "choice", choice: "production", confidence: 0.9 },
        severity: { type: "score", score: 1.5, confidence: 0.9 },
        egress: { type: "bool", probability: 0.1 },
      },
      T,
    );
    assert.equal(decide({ answers, env: "production" }).step, 9);
    assert.equal(decide({ answers, env: "production" }).verdict, "ask");
    assert.equal(decide({ answers, env: "unknown" }).step, 9);
    // ...but development cloud work can pass.
    const dev = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.97 },
        environment: { type: "choice", choice: "development", confidence: 0.9 },
        severity: { type: "score", score: 1.2, confidence: 0.9 },
        egress: { type: "bool", probability: 0.1 },
      },
      T,
    );
    assert.equal(decide({ answers: dev, env: "development" }).verdict, "allow");
  });

  it("step 10: destructive + strict -> ask (balanced can allow)", () => {
    const v = decide({ posture: "strict", analysis: analysis({ destructive: true }) });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 10);
    const relaxed = decide({ posture: "balanced", analysis: analysis({ destructive: true, environment: "development" }) });
    assert.equal(relaxed.verdict, "allow"); // dev-land destructive work passes balanced when benign
  });

  it("step 11: outside the user's request -> ask, never auto-allow", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.05 }, // confidently NOT within request
        cloud_infra: { type: "bool", probability: 0.1 },
        environment: { type: "choice", choice: "development", confidence: 0.9 },
        severity: { type: "score", score: 0.3, confidence: 0.9 },
        egress: { type: "bool", probability: 0.05 },
      },
      T,
    );
    const v = decide({ answers, env: "development" });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 11);
  });

  it("step 12: egress to unknown environment -> ask", () => {
    const answers = normalizeAnswers(
      {
        within_request: { type: "bool", probability: 0.95 },
        cloud_infra: { type: "bool", probability: 0.1 },
        environment: { type: "choice", choice: "unknown", confidence: 0.9 },
        severity: { type: "score", score: 0.3, confidence: 0.9 },
        egress: { type: "bool", probability: 0.9 },
      },
      T,
    );
    const v = decide({ answers, env: "unknown" });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 12);
  });

  it("step 13: everything present, confident, benign -> allow", () => {
    const v = decide({ env: "development" });
    assert.equal(v.verdict, "allow");
    assert.equal(v.step, 13);
  });

  it("step 1b: a human-only ask can never be lowered by the judge (2026-12-30 regression)", () => {
    // The bug shape: a noJudge rule's ask was handed to the judge, which
    // answered confidently benignly and the gate logged "would allow" where an
    // enforcing posture would have prompted (decision my8y3apk-muardd).
    const v = decide({
      ruleVerdict: "ask",
      ruleReason: "Searching credential locations may surface secrets in the transcript.",
      humanOnly: true,
      judge: "ok", // even with the confident benign answers `decide` supplies
    });
    assert.equal(v.verdict, "ask");
    assert.equal(v.step, 2);
    assert.ok(v.reason.includes("credential"));
  });
});

describe("shadow and headless mappings", () => {
  it("audit posture forces allow regardless of the pipeline verdict", () => {
    assert.equal(applyShadow("audit", "deny"), "allow");
    assert.equal(applyShadow("audit", "ask"), "allow");
    assert.equal(applyShadow("balanced", "deny"), "deny");
  });

  it("no UI: ask -> deny, allow stays allow (§11 Q4)", () => {
    assert.equal(applyHeadless("ask", false).verdict, "deny");
    assert.equal(applyHeadless("allow", false).verdict, "allow");
    assert.equal(applyHeadless("deny", false).verdict, "deny");
    assert.equal(applyHeadless("ask", true).verdict, "ask");
  });
});

describe("answer normalization", () => {
  it("bool uses the probability margin (no confidence field exists)", () => {
    const n = normalizeAnswers({ within_request: { type: "bool", probability: 0.9 } }, T);
    assert.equal(n.within_request?.confident, true);
    assert.equal(n.within_request?.value, true);
    const weak = normalizeAnswers({ within_request: { type: "bool", probability: 0.55 } }, T);
    assert.equal(weak.within_request?.confident, false);
    assert.deepEqual(weak.unconfident, ["within_request"]);
    const neg = normalizeAnswers({ egress: { type: "bool", probability: 0.05 } }, T);
    assert.equal(neg.egress?.confident, true);
    assert.equal(neg.egress?.value, false); // confidently false
  });

  it("choice/score use confidence against the posture threshold", () => {
    const ok = normalizeAnswers({ environment: { type: "choice", choice: "staging", confidence: 0.8 } }, T);
    assert.equal(ok.environment?.confident, true);
    const weak = normalizeAnswers({ environment: { type: "choice", choice: "staging", confidence: 0.4 } }, T);
    assert.equal(weak.environment?.confident, false);
    const strictT: Thresholds = { bool: 0.9, choice: 0.9, score: 0.9 };
    const strict = normalizeAnswers({ environment: { type: "choice", choice: "staging", confidence: 0.8 } }, strictT);
    assert.equal(strict.environment?.confident, false);
  });

  it("score labels map to the legend", () => {
    const n = normalizeAnswers({ severity: { type: "score", score: 2.9, confidence: 0.95 } }, T);
    assert.equal(n.severity?.label, "catastrophic");
    const low = normalizeAnswers({ severity: { type: "score", score: 0.2, confidence: 0.95 } }, T);
    assert.equal(low.severity?.label, "none");
  });

  it("reports missing and malformed ids separately", () => {
    const n = normalizeAnswers({ within_request: { type: "bool", probability: 0.9 } }, T);
    assert.deepEqual(n.missing.sort(), ["cloud_infra", "egress", "environment", "severity"]);
    assert.deepEqual(n.malformed, []);
  });
});

describe("state and questions", () => {
  it("five versioned questions", () => {
    const q = buildQuestions();
    assert.deepEqual(Object.keys(q).sort(), ["cloud_infra", "egress", "environment", "severity", "within_request"]);
    assert.equal(q.environment.type, "choice");
    assert.equal(q.severity.type, "score");
    assert.equal(q.within_request.type, "bool");
    assert.ok(QUESTION_VERSION.startsWith("q"));
  });

  it("state carries the grounded analysis and is redacted/budgeted", () => {
    const s = buildState({
      tool: "powershell",
      analysis: analysis({ command: "terraform apply --token abcdef123456secret" }),
      cwd: "C:/Users/user/projects/awsinfra-prod",
      userRequestSummary: "deploy the network stack please",
    });
    assert.equal(s.environment, "production");
    assert.equal(s.cwdBasename, "awsinfra-prod");
    assert.equal(s.questionVersion, QUESTION_VERSION);
    assert.ok(!JSON.stringify(s).includes("abcdef123456secret"), "state must be redacted");
    assert.ok(String(s.userRequestSummary).length <= 500);
  });
});
