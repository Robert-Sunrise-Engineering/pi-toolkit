/**
 * Quota tracking (PLAN.md §5.9): history, burn rate (OLS over the CURRENT
 * reset window only), and the RISK projection (time-to-zero vs time-to-reset).
 *
 * The refill-at-reset case is the trap: snapshots from an older window must
 * never make a burning quota look flat or refilling.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeOffPeakMetering,
  computePlanDrift,
  computeQuotaReport,
  computeValuePerPercent,
  formatOffPeakMetering,
  formatPlanDrift,
  formatQuota,
  formatValuePerPercent,
  readQuotaHistory,
  recordQuota,
  trackQuota,
  type QuotaSnapshot,
} from "../extensions/feedback/quota.ts";
import { isOffPeak, DEFAULT_OFFPEAK } from "../extensions/router/roles.ts";

const HOUR = 3_600_000;
const RESET = "2026-12-24T01:00:00Z";
const WEEKLY_RESET = "2026-12-28T00:00:00Z";

function snap(isoTs: string, sessionPct: number, opts: { resetsAt?: string; weeklyPct?: number } = {}): QuotaSnapshot {
  return {
    ts: isoTs,
    session: { remaining_percent: sessionPct, resets_at: opts.resetsAt ?? RESET },
    weekly: { remaining_percent: opts.weeklyPct ?? 74, resets_at: WEEKLY_RESET },
    purchasedUsd: 0,
  };
}

describe("recordQuota / readQuotaHistory", () => {
  it("round-trips whole lines and skips corrupt ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-toolkit-quota-"));
    const path = join(dir, "balance-history.jsonl");
    try {
      recordQuota(snap("2026-12-23T20:00:00Z", 90), path);
      recordQuota(snap("2026-12-23T21:00:00Z", 88), path);
      appendFileSync(path, "{not json\n", "utf8");
      const history = readQuotaHistory(path);
      assert.equal(history.length, 2);
      assert.equal(history[1].session?.remaining_percent, 88);

      // rotation: tiny cap must move the file aside instead of growing forever
      recordQuota(snap("2026-12-23T22:00:00Z", 86), path, 10);
      assert.ok(readFileSync(`${path}.1`, "utf8").length > 0, "rotated generation must exist");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("computeQuotaReport", () => {
  const now = new Date("2026-12-23T23:00:00Z");

  it("empty history -> no windows, no risk, no lines", () => {
    const r = computeQuotaReport([], now);
    assert.deepEqual(r.windows, []);
    assert.equal(r.risk, undefined);
    assert.deepEqual(formatQuota(r), []);
  });

  it("one sample is 'not enough history', never a rate", () => {
    const r = computeQuotaReport([snap("2026-12-23T22:45:00Z", 79)], now);
    assert.equal(r.risk, undefined);
    const session = r.windows.find((w) => w.label === "session")!;
    assert.match(session.note!, /not enough history yet \(1\/3/);
    assert.deepEqual(formatQuota(r).length, 2);
  });

  it("fits a steady burn and projects OK when the reset is far enough away", () => {
    // 79% -> 71% over 4h = 2 pp/h; reset is 2h away at 79% left -> 39.5h of
    // quota... wait: remaining 71% / 2pp/h = 35.5h > 2h reset => no risk.
    const history = [
      snap("2026-12-23T19:00:00Z", 79),
      snap("2026-12-23T20:00:00Z", 77),
      snap("2026-12-23T21:00:00Z", 75),
      snap("2026-12-23T22:00:00Z", 73),
      snap("2026-12-23T23:00:00Z", 71),
    ];
    const r = computeQuotaReport(history, now);
    const session = r.windows.find((w) => w.label === "session")!;
    assert.ok(Math.abs((session.burnPerHour ?? 0) - 2) < 1e-9, `burn=${session.burnPerHour}`);
    assert.ok(Math.abs((session.zeroInHours ?? 0) - 71 / 2) < 1e-9);
    assert.ok(Math.abs((session.resetInHours ?? 0) - 2) < 1e-9);
    assert.equal(session.risk, false);
    assert.equal(r.risk, undefined);
    const lines = formatQuota(r);
    assert.ok(lines.some((l) => l.startsWith("session burn: -2.00 pp/h")), lines.join(" | "));
    assert.ok(!lines.some((l) => l.includes("RISK")));
  });

  it("RISK when quota would hit 0% before the reset", () => {
    // 9% left, burning 5 pp/h -> 1.8h of quota, reset in 2h.
    const history = [
      snap("2026-12-23T21:00:00Z", 19),
      snap("2026-12-23T22:00:00Z", 14),
      snap("2026-12-23T23:00:00Z", 9),
    ];
    const r = computeQuotaReport(history, now, { minSpanHours: 0.5 });
    const session = r.windows.find((w) => w.label === "session")!;
    assert.ok(Math.abs((session.burnPerHour ?? 0) - 5) < 1e-9, `burn=${session.burnPerHour}`);
    assert.ok(Math.abs((session.zeroInHours ?? 0) - 9 / 5) < 1e-9, `zeroIn=${session.zeroInHours}`);
    assert.equal(session.risk, true);
    assert.ok(r.risk?.startsWith("session: burning 5.00 pp/h"), r.risk);
    assert.ok(formatQuota(r).some((l) => l.includes("<- RISK: quota would run out before reset")));
  });

  it("snapshots from a previous reset window are excluded (refill != negative burn)", () => {
    const history = [
      snap("2026-12-22T20:00:00Z", 5, { resetsAt: "2026-12-23T01:00:00Z" }), // old window, nearly empty
      snap("2026-12-22T23:00:00Z", 1, { resetsAt: "2026-12-23T01:00:00Z" }),
      snap("2026-12-23T02:00:00Z", 100), // refill: new window
      snap("2026-12-23T20:00:00Z", 96),
      snap("2026-12-23T21:00:00Z", 94),
      snap("2026-12-23T23:00:00Z", 92),
    ];
    const r = computeQuotaReport(history, now, { minSamples: 3, minSpanHours: 0.5 });
    const session = r.windows.find((w) => w.label === "session")!;
    // Window points: 100@02:00, 96@20:00, 94@21:00, 92@23:00 -> slight
    // negative slope would only appear if the old 5%/1% points leaked in.
    assert.ok((session.burnPerHour ?? 0) > 0 && (session.burnPerHour ?? 99) < 5, `burn=${session.burnPerHour}`);
    assert.equal(session.samples, 4, "only current-window snapshots count");
    assert.equal(r.risk, undefined);
  });

  it("span too short (snapshots seconds apart) is 'not enough elapsed time'", () => {
    const history = [
      snap("2026-12-23T22:59:00Z", 80),
      snap("2026-12-23T22:59:30Z", 80),
      snap("2026-12-23T23:00:00Z", 79.9),
    ];
    const r = computeQuotaReport(history, now, { minSpanHours: 0.25 });
    const session = r.windows.find((w) => w.label === "session")!;
    assert.match(session.note!, /not enough elapsed time/);
    assert.equal(r.risk, undefined);
  });

  it("flat metering (slope ~0) reports 'not burning', not a fake risk", () => {
    const history = [
      snap("2026-12-23T19:00:00Z", 80),
      snap("2026-12-23T20:00:00Z", 80),
      snap("2026-12-23T21:00:00Z", 80),
      snap("2026-12-23T23:00:00Z", 80),
    ];
    const r = computeQuotaReport(history, now);
    const session = r.windows.find((w) => w.label === "session")!;
    assert.match(session.note!, /not burning/);
    assert.equal(r.risk, undefined);
  });

  it("carries the latest cash balance (purchased credits)", () => {
    const r = computeQuotaReport([snap("2026-12-23T23:00:00Z", 80)], now);
    assert.equal(r.cashUsd, 0);
  });
});

describe("trackQuota", () => {
  it("records and analyzes in one call (history grows, lines come back)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-toolkit-quota-"));
    const path = join(dir, "balance-history.jsonl");
    const now = new Date("2026-12-23T23:00:00Z");
    try {
      for (const [h, pct] of [[-4, 83], [-3, 81], [-2, 79], [-1, 77]] as Array<[number, number]>) {
        const res = trackQuota(snap(new Date(now.getTime() + h * HOUR).toISOString(), pct), { path, now });
        assert.ok(Array.isArray(res.lines));
      }
      const res = trackQuota(snap(new Date(now.getTime() - 0 * HOUR).toISOString(), 75), { path, now });
      assert.equal(readQuotaHistory(path).length, 5);
      const session = res.report.windows.find((w) => w.label === "session")!;
      assert.ok(Math.abs((session.burnPerHour ?? 0) - 2) < 1e-9, `burn=${session.burnPerHour}`);
      assert.ok(res.lines.some((l) => l.includes("session burn: -2.00 pp/h")), res.lines.join(" | "));
      // The other §5.9 analyses ride along (pending-data notes count as lines).
      assert.ok(res.lines.some((l) => l.startsWith("value/quotum:")), res.lines.join(" | "));
      assert.ok(res.lines.some((l) => l.startsWith("H6a off-peak metering:")), res.lines.join(" | "));
      assert.ok(res.lines.some((l) => l.startsWith("plan terms:")), res.lines.join(" | "));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- H6b: value-per-percent calibration --------------------------------------

describe("computeValuePerPercent", () => {
  const v = (ts: string, pct: number, valueUsd: number, over: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
    ts,
    sessionId: "s1",
    session: { remaining_percent: pct, resets_at: RESET },
    valueUsd,
    ...over,
  });

  it("pools same-session intervals into $ per 1% of quota", () => {
    const r = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 80, 0),
      v("2026-12-23T20:00:00Z", 79, 0.01),
      v("2026-12-23T21:00:00Z", 78, 0.02),
    ]);
    assert.equal(r.intervals, 2);
    assert.ok(Math.abs((r.usdPerPercent ?? 0) - 0.01) < 1e-9, `got ${r.usdPerPercent}`);
    const lines = formatValuePerPercent(r);
    assert.ok(lines[0].includes("$0.0100 per 1% of session quota"), lines[0]);
    assert.ok(lines[0].includes("full quota ~ $1.00"), lines[0]);
    assert.ok(lines[1].includes("gate budget: 10k judge checks"), lines[1]);
    assert.ok(lines[1].includes("76% of a full session quota"), lines[1]);
  });

  it("excludes cross-session pairs (value counter is per pi session)", () => {
    const r = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 80, 0.05),
      v("2026-12-23T20:00:00Z", 79, 0.01, { sessionId: "s2" }), // new session: counter rebased
      v("2026-12-23T21:00:00Z", 78, 0.02, { sessionId: "s2" }),
    ]);
    assert.equal(r.intervals, 1, "only the s2-s2 pair counts");
    assert.equal(r.usdPerPercent, undefined, "1 interval < minIntervals -> pending");
    assert.ok(r.note?.includes("pending"), r.note);
  });

  it("excludes cross-window pairs and snapshots without value", () => {
    const r = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 80, 0),
      v("2026-12-23T20:00:00Z", 79, 0.01, { session: { remaining_percent: 79, resets_at: "2026-12-25T01:00:00Z" } }),
      v("2026-12-23T21:00:00Z", 78, 0.02), // different window than #2 anyway
      v("2026-12-23T22:00:00Z", 77, 0.03),
    ]);
    // pairs: (1,2) cross-window, (2,3) cross-window, (3,4) same window + value -> 1 interval
    assert.equal(r.intervals, 1);
    assert.equal(r.usdPerPercent, undefined);

    const keyless = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 80, 0),
      v("2026-12-23T20:00:00Z", 79, 0.01),
      v("2026-12-23T21:00:00Z", 78, 0.02),
    ].map(({ valueUsd: _v, ...rest }) => rest)); // suite snapshots carry no value
    assert.equal(keyless.intervals, 0);
  });

  it("pairs inside each session's own stream when sessions interleave (2026-12-30 bug)", () => {
    // Two pi sessions writing snapshots into the same file: adjacency in the
    // file is NOT adjacency in a session - the old adjacent-only check found
    // zero same-id pairs here and value/quotum stayed at "0/2" forever.
    const r = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 80, 0, { sessionId: "a" }),
      v("2026-12-23T19:10:00Z", 99, 0, { sessionId: "b" }), // b's baseline interleaves
      v("2026-12-23T19:20:00Z", 79, 0.02, { sessionId: "a" }),
      v("2026-12-23T19:30:00Z", 98, 0.04, { sessionId: "b" }),
    ]);
    // a: 1pp/$0.02, b: 1pp/$0.04 -> 2 intervals, $0.06 / 2pp.
    assert.equal(r.intervals, 2);
    assert.ok(Math.abs((r.usdPerPercent ?? 0) - 0.03) < 1e-9, `got ${r.usdPerPercent}`);
  });

  it("session_start baseline (value 0) + a mid-session sample forms the first interval", () => {
    const r = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 95, 0), // start snapshot, counter just reset
      v("2026-12-23T19:10:00Z", 90, 0.15), // periodic message_end sample
      v("2026-12-23T19:20:00Z", 85, 0.30),
    ]);
    assert.equal(r.intervals, 2);
    assert.ok(Math.abs((r.usdPerPercent ?? 0) - 0.03) < 1e-9, `got ${r.usdPerPercent}`);
  });

  it("id-less CLI snapshots interleaved never break session pairs (and never pair themselves)", () => {
    const cli = (ts: string, pct: number): QuotaSnapshot => ({ ts, session: { remaining_percent: pct, resets_at: RESET } });
    const r = computeValuePerPercent([
      v("2026-12-23T19:00:00Z", 80, 0),
      cli("2026-12-23T19:05:00Z", 79.5),
      v("2026-12-23T19:10:00Z", 79, 0.01),
      cli("2026-12-23T19:15:00Z", 78.5),
      v("2026-12-23T19:20:00Z", 78, 0.02),
    ]);
    assert.equal(r.intervals, 2, "the session's own pairs survive the CLI interleave");
    assert.ok(Math.abs((r.usdPerPercent ?? 0) - 0.01) < 1e-9, `got ${r.usdPerPercent}`);
  });
});

// --- H6a: off-peak metering --------------------------------------------------

const METER_RESET = "2026-02-10T01:00:00Z";
const T0 = Date.parse("2026-02-04T00:00:00Z"); // Wednesday: on-peak 12:00-18:00 UTC

/** Hourly-cumulative synthetic history: burn rate per hour -> snapshots at offsets. */
function synthHistory(rateFn: (hourStart: number) => number, offsets: number[], resetsAt = METER_RESET): QuotaSnapshot[] {
  let pp = 100;
  const cum = new Map<number, number>([[T0, pp]]);
  const end = T0 + Math.max(...offsets) * HOUR;
  for (let h = T0; h < end; h += HOUR) {
    pp -= rateFn(h);
    cum.set(h + HOUR, pp);
  }
  return offsets.map((off) => ({
    ts: new Date(T0 + off * HOUR).toISOString(),
    session: { remaining_percent: Number(cum.get(T0 + off * HOUR)!.toFixed(6)), resets_at: resetsAt },
    sessionId: "s1",
  }));
}

describe("computeOffPeakMetering (H6a)", () => {
  it("flat metering: on-peak and off-peak rates equal -> ratio ~1", () => {
    const h = synthHistory(() => 1, [0, 6, 12, 18, 24, 30, 36, 42, 48]);
    const m = computeOffPeakMetering(h, { offPeak: DEFAULT_OFFPEAK });
    assert.equal(m.status, "flat", m.note);
    assert.ok(Math.abs((m.ratio ?? 0) - 1) < 1e-6, `ratio=${m.ratio}`);
    assert.ok(m.note.includes("does NOT save quota"), m.note);
    assert.ok(formatOffPeakMetering(m)[0].startsWith("H6a off-peak metering: flat"));
  });

  it("discounted metering: on-peak burns 2x the off-peak rate -> ratio ~2", () => {
    const h = synthHistory((hour) => (isOffPeak(new Date(hour), DEFAULT_OFFPEAK) ? 1 : 2), [0, 6, 12, 18, 24, 30, 36, 42, 48]);
    const m = computeOffPeakMetering(h, { offPeak: DEFAULT_OFFPEAK });
    assert.equal(m.status, "discounted", m.note);
    assert.ok(Math.abs((m.ratio ?? 0) - 2) < 1e-6, `ratio=${m.ratio}`);
    assert.ok(m.note.includes("H6 premise holds"), m.note);
  });

  it("identical on/off mix in every interval -> no-contrast, not a fake answer", () => {
    // Exactly 24h intervals always contain 6 on-peak + 18 off-peak hours.
    const h = synthHistory(() => 1, [8, 32, 56, 80]);
    const m = computeOffPeakMetering(h, { offPeak: DEFAULT_OFFPEAK });
    assert.equal(m.status, "no-contrast", m.note);
    assert.ok(m.note.includes("sample across distinct windows"), m.note);
  });

  it("too few intervals / too little burn -> honest pending states", () => {
    const one = synthHistory(() => 1, [0, 6]);
    assert.equal(computeOffPeakMetering(one).status, "insufficient");
    const tiny = synthHistory(() => 0.001, [0, 6, 12, 18]);
    const m = computeOffPeakMetering(tiny);
    assert.equal(m.status, "no-burn", m.note);
    assert.ok(m.note.includes("flat or samples are too coarse"), m.note);
  });
});

// --- Plan-terms drift --------------------------------------------------------

describe("computePlanDrift", () => {
  const w = (ts: string, sessionReset: string, purchasedUsd = 0): QuotaSnapshot => ({
    ts,
    session: { remaining_percent: 90, resets_at: sessionReset },
    weekly: { remaining_percent: 70, resets_at: "2026-12-28T00:00:00Z" },
    purchasedUsd,
  });

  it("stable cadence -> ok row, no alerts", () => {
    const d = computePlanDrift([
      w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z"),
      w("2026-12-24T00:00:00Z", "2026-12-24T01:00:00Z"),
      w("2026-12-24T02:00:00Z", "2026-12-25T01:00:00Z"),
      w("2026-12-25T02:00:00Z", "2026-12-26T01:00:00Z"),
    ]);
    const session = d.rows.find((r) => r.kind === "session-cadence")!;
    assert.equal(session.status, "ok");
    assert.ok(session.detail.includes("24h") && session.detail.includes("01:00Z"), session.detail);
    assert.equal(d.rows.some((r) => r.status === "PLAN CHANGED"), false);
  });

  it("a moved reset hour is PLAN CHANGED (your terms really changed)", () => {
    const d = computePlanDrift([
      w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z"),
      w("2026-12-24T02:00:00Z", "2026-12-25T05:00:00Z"), // 28h gap
    ]);
    const row = d.rows.find((r) => r.status === "PLAN CHANGED")!;
    assert.ok(row?.detail.includes("28h gap"), row?.detail);
    assert.ok(row?.detail.includes("PRICE CHANGED"), row?.detail);
    const lines = formatPlanDrift(d);
    assert.ok(lines.some((l) => l.includes("plan terms: PLAN CHANGED")), lines.join(" | "));
  });

  it("a gap that is an exact multiple means an unobserved boundary, never an alarm", () => {
    const d = computePlanDrift([
      w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z"),
      w("2026-12-26T02:00:00Z", "2026-12-26T01:00:00Z"), // 48h gap: we missed one reset
    ]);
    assert.equal(d.rows.some((r) => r.status === "PLAN CHANGED"), false);
    assert.ok(d.note?.includes("48h gap"), d.note);
  });

  it("a long gap over unsampled days is 'unverified', not PLAN CHANGED (Dec 24 -> 28 outage of sampling)", () => {
    const d = computePlanDrift([
      w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z"),
      w("2026-12-28T17:00:00Z", "2026-12-28T20:00:00Z"), // 115h; only Dec 28 has a snapshot inside
    ]);
    assert.equal(d.rows.some((r) => r.status === "PLAN CHANGED"), false, "a sampling gap must never alarm");
    const row = d.rows.find((r) => r.status === "unverified");
    assert.ok(row?.detail.includes("115h gap"), row?.detail);
    assert.ok(row?.detail.includes("sampling gap"), row?.detail);
    assert.ok(d.note?.includes("01:00 -> 20:00"), `reset-hour move must be surfaced as a note: ${d.note}`);
    assert.ok(formatPlanDrift(d).some((l) => l.includes("plan terms: unverified")), formatPlanDrift(d).join(" | "));
  });

  it("a non-multiple gap on densely sampled days stays PLAN CHANGED", () => {
    const d = computePlanDrift([
      w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z"),
      w("2026-12-24T12:00:00Z", "2026-12-25T10:00:00Z"), // 33h, Dec 24 sampled inside the window
    ]);
    const row = d.rows.find((r) => r.status === "PLAN CHANGED");
    assert.ok(row?.detail.includes("33h gap"), row?.detail);
  });

  it("purchased credits appearing = CASH STARTED", () => {
    const d = computePlanDrift([
      w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z", 0),
      w("2026-12-23T21:00:00Z", "2026-12-24T01:00:00Z", 3.5),
    ]);
    const row = d.rows.find((r) => r.status === "CASH STARTED")!;
    assert.ok(row?.detail.includes("$3.50"), row?.detail);
  });

  it("before a reset boundary is observed the shape stays unverified", () => {
    const d = computePlanDrift([w("2026-12-23T20:00:00Z", "2026-12-24T01:00:00Z")]);
    assert.ok(d.note?.includes("plan shape unverified"), d.note);
    assert.equal(formatPlanDrift(d).length, 1);
  });
});
