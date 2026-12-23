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
  computeQuotaReport,
  formatQuota,
  readQuotaHistory,
  recordQuota,
  trackQuota,
  type QuotaSnapshot,
} from "../extensions/feedback/quota.ts";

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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
