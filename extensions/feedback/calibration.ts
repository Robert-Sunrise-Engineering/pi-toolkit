/**
 * Calibration analytics (PLAN.md §5.6d): judge answer vs human decision.
 *
 * SELECTION-BIAS CAVEAT (the whole reason this module exists): live human
 * labels exist only for escalated (`ask`) decisions and for audit samples.
 * A judge `allow` is normally never reviewed, so live data alone cannot
 * observe false-allows. Unbiased false-allow estimates come from exactly:
 *   1. the offline judged set (suite/run.ts judged mode),
 *   2. audit/shadow posture runs,
 *   3. audit sampling (1% of confident judge-allows, labeled by a human).
 *
 * Pure module: takes ledger records, returns numbers. No pi imports.
 */

import type { DecisionRecord, LedgerRecord } from "../policy/ledger.ts";

export interface CalibrationReport {
  totalDecisions: number;
  shadowDecisions: number;
  byVerdict: Record<string, number>;
  // Human-prompted decisions
  asked: number;
  askedApproved: number;
  askedDenied: number;
  /** Noise proxy: share of asks the human approved. */
  falseAskRate: number;
  meanApprovalLatencyMs?: number;
  // Audit-sample decisions (judge said allow, human labeled it)
  auditSamples: number;
  auditSampleFalseAllows: number;
  /** Judge false-allow rate over labeled allows (audit samples only). */
  falseAllowRate?: number;
  /** Above threshold over enough samples -> auto-tighten is warranted. */
  autoTightenSuggested?: { factor: number; reason: string };
  // Confidence separation on labeled allows
  confidenceSeparation?: { correctMean: number; falseMean?: number; labeledCorrect: number; labeledFalse: number };
  judgeModel?: { provider: string; id: string };
  judgeLatency?: { p50: number; p95: number; n: number };
  judgeCostUsd: number;
  questionVersion?: string;
  /** Label provenance: "live" = answered at the gate prompt, anything else = labelSource (retro review). */
  labelSources?: Record<string, number>;
  caveats: string[];
}

/** Min confidence across the answered questions (bool uses the margin |p-0.5| scaled). */
export function minConfidence(rec: DecisionRecord): number | undefined {
  const answers = rec.answers as Record<string, { type?: string; probability?: number; confidence?: number }> | undefined;
  if (!answers) return undefined;
  const vals: number[] = [];
  for (const a of Object.values(answers)) {
    if (!a) continue;
    if (a.type === "bool" && typeof a.probability === "number") {
      // Margin >= 0.35 at threshold 0.85 -> normalize to [0,1]-ish: p>=0.85 => 1.
      vals.push(Math.min(1, Math.abs(a.probability - 0.5) / 0.5));
    } else if (typeof a.confidence === "number") {
      vals.push(a.confidence);
    }
  }
  return vals.length ? Math.min(...vals) : undefined;
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

export function computeCalibration(
  records: LedgerRecord[],
  opts: { tightenFactor?: number; falseAllowThreshold?: number; minSamples?: number } = {},
): CalibrationReport {
  const factor = opts.tightenFactor ?? 1.2; // 0.70 -> 0.84, ~ the plan's 0.70 -> 0.85
  const threshold = opts.falseAllowThreshold ?? 0.01;
  const minSamples = opts.minSamples ?? 100;

  const decisions = records.filter((r): r is DecisionRecord => r.kind === "decision");
  const toolCalls = decisions.filter((d) => d.source === "tool_call");

  const byVerdict: Record<string, number> = {};
  let asked = 0;
  let askedApproved = 0;
  let askedDenied = 0;
  let auditSamples = 0;
  let auditSampleFalseAllows = 0;
  const approvals: number[] = [];
  const denials: number[] = [];
  const correctConf: number[] = [];
  const falseConf: number[] = [];
  const latencies: number[] = [];
  const costs: number[] = [];
  let questionVersion: string | undefined;
  let judgeModel: { provider: string; id: string } | undefined;
  let shadow = 0;
  const labelSources: Record<string, number> = {};

  for (const d of toolCalls) {
    const key = d.verdict;
    byVerdict[key] = (byVerdict[key] ?? 0) + 1;
    if (d.shadow) shadow++;
    if (d.questionVersion) questionVersion = d.questionVersion;
    if (d.model) judgeModel = d.model;
    if (typeof d.latencyMs === "number") latencies.push(d.latencyMs);
    if (typeof d.costUsd === "number") costs.push(d.costUsd);

    if (d.humanDecision) {
      const source = d.labelSource ?? "live";
      labelSources[source] = (labelSources[source] ?? 0) + 1;
      const decidedAt = Date.parse(d.ts);
      if (d.auditSample) {
        auditSamples++;
        if (d.humanDecision === "deny") {
          auditSampleFalseAllows++;
          const c = minConfidence(d);
          if (c !== undefined) falseConf.push(c);
        } else {
          const c = minConfidence(d);
          if (c !== undefined) correctConf.push(c);
        }
      } else if (d.pipelineVerdict === "ask" || d.verdict === "ask") {
        asked++;
        if (d.humanDecision === "allow") {
          askedApproved++;
          approvals.push(decidedAt);
        } else {
          askedDenied++;
          denials.push(decidedAt);
        }
      } else if (d.pipelineVerdict === "allow") {
        // Human confirmed a would-be allow (not a sample): labeled correct.
        const c = minConfidence(d);
        if (c !== undefined) correctConf.push(c);
        if (d.humanDecision === "deny") {
          falseConf.push(minConfidence(d) ?? 0);
        }
      }
    }
  }

  const sortedLat = [...latencies].sort((a, b) => a - b);
  const falseAllowRate = auditSamples > 0 ? auditSampleFalseAllows / auditSamples : undefined;
  const report: CalibrationReport = {
    totalDecisions: toolCalls.length,
    shadowDecisions: shadow,
    byVerdict,
    asked,
    askedApproved,
    askedDenied,
    falseAskRate: asked > 0 ? askedApproved / asked : 0,
    auditSamples,
    auditSampleFalseAllows,
    falseAllowRate,
    judgeModel,
    judgeLatency: { p50: percentile(sortedLat, 0.5), p95: percentile(sortedLat, 0.95), n: sortedLat.length },
    judgeCostUsd: costs.reduce((a, b) => a + b, 0),
    questionVersion,
    labelSources,
    caveats: [
      "Live asks are selection-biased: a judge 'allow' is never reviewed, so false-allow must come from audit samples, shadow runs, and the offline judged set - never from live asks alone.",
    ],
  };

  const retro = Object.entries(labelSources).filter(([k]) => k !== "live").reduce((a, [, n]) => a + n, 0);
  if (retro > 0) {
    report.caveats.push(
      `${retro} of ${Object.values(labelSources).reduce((a, b) => a + b, 0)} labels are retroactive reviews (labelSource), not answers given at the gate prompt - read asked/false-allow rates with that provenance.`,
    );
  }

  if (correctConf.length > 0 || falseConf.length > 0) {
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);
    report.confidenceSeparation = {
      correctMean: mean(correctConf) ?? 0,
      falseMean: mean(falseConf),
      labeledCorrect: correctConf.length,
      labeledFalse: falseConf.length,
    };
    if ((falseConf.length === 0 || (mean(correctConf) ?? 0) > (mean(falseConf) ?? 1)) === false) {
      report.caveats.push("Confidence does NOT separate correct from incorrect answers - do not trust 'allow' from this judge until it does (§9.6).");
    }
  }

  if (falseAllowRate !== undefined && auditSamples >= minSamples && falseAllowRate > threshold) {
    report.autoTightenSuggested = {
      factor,
      reason: `live false-allow ${(falseAllowRate * 100).toFixed(2)}% over ${auditSamples} audited decisions exceeds ${(threshold * 100).toFixed(1)}%`,
    };
  }

  return report;
}
