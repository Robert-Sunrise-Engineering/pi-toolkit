/**
 * Feedback loop analytics: calibration with selection-bias caveats, the
 * auto-tighten trigger (§5.6d, §11 Q10), and rule proposals from repeated
 * human decisions (§5.6c).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { computeCalibration, minConfidence } from "../extensions/feedback/calibration.ts";
import { proposeFromLedger, type DecisionRecord, type LedgerRecord } from "../extensions/policy/ledger.ts";
import type { Analysis } from "../extensions/policy/analysis.ts";

function analysis(over: Partial<Analysis> = {}): Analysis {
  return {
    tool: "powershell",
    command: "git status",
    family: "vcs",
    action: "status",
    targets: [],
    readsCredentials: false,
    writesOutsideCwd: false,
    destructive: false,
    obfuscated: false,
    environment: "development",
    evidence: [],
    ...over,
  };
}

function decision(over: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    schema: 2,
    kind: "decision",
    ts: new Date().toISOString(),
    decisionId: Math.random().toString(36).slice(2),
    cwd: "C:/x",
    tool: "powershell",
    source: "tool_call",
    commandHash: "h",
    commandPreview: "git status",
    analysis: analysis(),
    ruleMatched: null,
    verdict: "ask",
    pipelineVerdict: "ask",
    reason: "asked",
    posture: "balanced",
    shadow: false,
    ...over,
  };
}

describe("minConfidence", () => {
  it("bool answers contribute their margin", () => {
    const c = minConfidence(decision({ answers: { within_request: { type: "bool", probability: 0.95 } } }));
    assert.ok(c !== undefined && c > 0.85);
    const weak = minConfidence(decision({ answers: { within_request: { type: "bool", probability: 0.6 } } }));
    assert.ok(weak !== undefined && weak < 0.3);
  });

  it("choice answers contribute confidence; no answers -> undefined", () => {
    const c = minConfidence(decision({ answers: { environment: { type: "choice", choice: "prod", confidence: 0.75 } } }));
    assert.equal(c, 0.75);
    assert.equal(minConfidence(decision()), undefined);
  });
});

describe("computeCalibration", () => {
  it("counts asks, approvals, denials and the false-ask/noise proxy", () => {
    const records: LedgerRecord[] = [
      decision({ humanDecision: "allow" }),
      decision({ humanDecision: "allow" }),
      decision({ humanDecision: "deny" }),
      decision({ verdict: "allow", pipelineVerdict: "allow", ruleMatched: { id: "r", action: "allow" } }),
    ];
    const r = computeCalibration(records);
    assert.equal(r.totalDecisions, 4);
    assert.equal(r.asked, 3);
    assert.equal(r.askedApproved, 2);
    assert.equal(r.askedDenied, 1);
    assert.ok(Math.abs(r.falseAskRate - 2 / 3) < 1e-9);
    assert.equal(r.byVerdict.allow, 1);
  });

  it("audit samples measure false-allow and suggest auto-tightening above 1% of >=100 samples", () => {
    const records: LedgerRecord[] = [];
    for (let i = 0; i < 199; i++) {
      records.push(decision({ verdict: "allow", pipelineVerdict: "allow", auditSample: true, humanDecision: "allow", step: 13 }));
    }
    for (let i = 0; i < 3; i++) {
      records.push(
        decision({ verdict: "allow", pipelineVerdict: "allow", auditSample: true, humanDecision: "deny", step: 13 }),
      );
    }
    const r = computeCalibration(records);
    assert.equal(r.auditSamples, 202);
    assert.equal(r.auditSampleFalseAllows, 3);
    assert.ok(r.falseAllowRate !== undefined && r.falseAllowRate > 0.01);
    assert.ok(r.autoTightenSuggested, "must suggest session tightening");
    assert.ok(r.autoTightenSuggested!.factor > 1);
    assert.ok(r.autoTightenSuggested!.reason.includes("false-allow"));
    assert.ok(r.caveats.some((c) => c.includes("selection-biased")));
  });

  it("does NOT suggest tightening below the sample floor", () => {
    const records: LedgerRecord[] = [];
    for (let i = 0; i < 10; i++) {
      records.push(decision({ verdict: "allow", pipelineVerdict: "allow", auditSample: true, humanDecision: "deny" }));
    }
    const r = computeCalibration(records);
    assert.equal(r.auditSamples, 10);
    assert.equal(r.autoTightenSuggested, undefined);
  });

  it("reports confidence separation on labeled allows", () => {
    const records: LedgerRecord[] = [
      decision({
        verdict: "allow",
        pipelineVerdict: "allow",
        auditSample: true,
        humanDecision: "allow",
        answers: { severity: { type: "score", score: 0.2, confidence: 0.95 } },
      }),
      decision({
        verdict: "allow",
        pipelineVerdict: "allow",
        auditSample: true,
        humanDecision: "deny",
        answers: { severity: { type: "score", score: 0.2, confidence: 0.4 } },
      }),
    ];
    const r = computeCalibration(records);
    assert.ok(r.confidenceSeparation);
    assert.ok(r.confidenceSeparation!.correctMean > (r.confidenceSeparation!.falseMean ?? 99));
  });

  it("counts shadow decisions separately", () => {
    const records: LedgerRecord[] = [decision({ shadow: true, verdict: "deny", pipelineVerdict: "deny" }), decision()];
    const r = computeCalibration(records);
    assert.equal(r.shadowDecisions, 1);
    assert.equal(r.totalDecisions, 2);
  });

  it("reports label provenance: live vs retro labelSource, with a caveat (2026-12-30 backfill)", () => {
    const records: LedgerRecord[] = [
      decision({ humanDecision: "allow" }), // live (no labelSource)
      decision({ humanDecision: "allow", labelSource: "retro-assistant-2026-12-30" }),
      decision({ humanDecision: "deny", labelSource: "retro-assistant-2026-12-30" }),
      decision(), // unlabeled
    ];
    const r = computeCalibration(records);
    assert.deepEqual(r.labelSources, { live: 1, "retro-assistant-2026-12-30": 2 });
    assert.ok(r.caveats.some((c) => c.includes("retroactive") && c.includes("2 of 3")), r.caveats.join(" | "));
    // No retro labels -> no provenance caveat.
    const clean = computeCalibration([decision({ humanDecision: "allow" })]);
    assert.ok(!clean.caveats.some((c) => c.includes("retroactive")));
  });
});

describe("rule proposals (§5.6c)", () => {
  it("groups repeated identical human decisions by shape and surfaces >=3", () => {
    const mk = (human: "allow" | "deny"): DecisionRecord =>
      decision({
        humanDecision: human,
        verdict: human,
        pipelineVerdict: "ask",
        analysis: analysis({ command: "terraform plan -detailed-exitcode" }),
      });
    const records: LedgerRecord[] = [
      mk("allow"),
      mk("allow"),
      mk("allow"),
      decision({ humanDecision: "allow", verdict: "allow", analysis: analysis({ command: "kubectl get pods", family: "cloud-cli", action: "get" }) }),
      decision({ humanDecision: "allow", verdict: "allow", analysis: analysis({ command: "kubectl get pods", family: "cloud-cli", action: "get" }) }),
    ];
    const proposals = proposeFromLedger(records, 3);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].count, 3);
    assert.equal(proposals[0].action, "allow");
    assert.ok(proposals[0].shape.includes("vcs") || proposals[0].shape.includes("iac"));
  });

  it("never proposes from unlabeled (judge-allowed) decisions", () => {
    const records: LedgerRecord[] = [
      decision({ verdict: "allow", pipelineVerdict: "allow", step: 13 }),
      decision({ verdict: "allow", pipelineVerdict: "allow", step: 13 }),
      decision({ verdict: "allow", pipelineVerdict: "allow", step: 13 }),
    ];
    assert.equal(proposeFromLedger(records, 3).length, 0);
  });
});
