/**
 * Quota tracking (PLAN.md §5.9) - the missing middle currency.
 *
 * Your Ollama plan is an ALLOWANCE with session/weekly reset windows, not
 * per-token cash: `purchased.balance_usd` is $0 and the scarce resource is
 * `included.{session,weekly}.remaining_percent`. The gateway reports the
 * current percentage but keeps no history, so WE keep it (keyless, localhost)
 * to answer the only question that can actually stop work:
 *
 *     "will the quota last until the next reset?"
 *
 * Burn rate = ordinary least-squares slope of remaining_percent over time,
 * computed over snapshots of the CURRENT reset window only (grouped by
 * `resets_at`, so a window's refill can never look like negative burn).
 * RISK = projected time-to-zero < time-to-reset.
 *
 * Keyless by design: data comes from `GET 127.0.0.1:11434/api/balance` (the
 * daemon forwards its signed-in session). History lives OUTSIDE the repo at
 * ~/.pi/agent/pi-toolkit/balance-history.jsonl - never versioned (PLAN.md
 * §11 Q6: local machine data stays local).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir } from "../policy/rules.ts";
import { rotateLedger } from "../policy/ledger.ts";
import { isOffPeak, DEFAULT_OFFPEAK, type OffPeak } from "../router/roles.ts";

export interface QuotaWindow {
  remaining_percent?: number;
  resets_at?: string;
}

export interface QuotaSnapshot {
  ts: string;
  sessionId?: string;
  session?: QuotaWindow;
  weekly?: QuotaWindow;
  /** Purchased credits in USD ($0 while the included allowance lasts). */
  purchasedUsd?: number;
  /** Gateway request count for the 24h range, as coarse activity context. */
  requests24h?: number;
  /**
   * Cumulative VALUE (list-price USD) consumed in the recording pi session
   * (PLAN.md §5.9) - fed by message_end usage x roles catalog price. Paired
   * with `sessionId` above: value intervals require matching ids.
   */
  valueUsd?: number;
  /** Where the snapshot came from, e.g. the gateway host. */
  source?: string;
}

export function quotaHistoryPath(): string {
  return join(agentDir(), "pi-toolkit", "balance-history.jsonl");
}

/** Append one whole-line snapshot; rotation is best-effort, never throws. */
export function recordQuota(snapshot: QuotaSnapshot, path = quotaHistoryPath(), cap = 2 * 1024 * 1024): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    rotateLedger(path, cap);
    appendFileSync(path, `${JSON.stringify(snapshot)}\n`, "utf8");
  } catch {
    /* history loss must never break a caller */
  }
}

/** Chronological snapshots (oldest first); corrupt lines skipped. */
export function readQuotaHistory(path = quotaHistoryPath(), limit = 5_000): QuotaSnapshot[] {
  if (!existsSync(path)) return [];
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const out: QuotaSnapshot[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        const s = JSON.parse(line) as QuotaSnapshot;
        if (typeof s?.ts === "string") out.push(s);
      } catch {
        /* skip corrupt line */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface WindowBurn {
  label: "session" | "weekly";
  remaining?: number;
  resetsAt?: string;
  samples: number;
  spanHours?: number;
  /** Percentage points per hour burned (positive = consuming quota). */
  burnPerHour?: number;
  zeroInHours?: number;
  resetInHours?: number;
  risk?: boolean;
  /** Why there is no rate yet (not enough history / no time variation / stale). */
  note?: string;
}

export interface QuotaReport {
  latest?: QuotaSnapshot;
  cashUsd?: number;
  windows: WindowBurn[];
  /** Human summary when any window is projected to hit 0% before its reset. */
  risk?: string;
}

/** OLS slope of y on x; undefined when x does not vary. */
function olsSlope(pts: Array<{ x: number; y: number }>): number | undefined {
  const n = pts.length;
  if (n < 2) return undefined;
  let sx = 0;
  let sy = 0;
  let sxy = 0;
  let sxx = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
    sxy += p.x * p.y;
    sxx += p.x * p.x;
  }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return undefined;
  return (n * sxy - sx * sy) / denom;
}

const fmtH = (h: number | undefined): string =>
  h === undefined ? "?" : h >= 100 ? `${Math.round(h)}h` : h >= 10 ? `${h.toFixed(1)}h` : `${(h * 60).toFixed(0)}m`;

export function computeQuotaReport(
  history: QuotaSnapshot[],
  now: Date = new Date(),
  opts: { minSamples?: number; minSpanHours?: number } = {},
): QuotaReport {
  const minSamples = opts.minSamples ?? 3;
  const minSpanHours = opts.minSpanHours ?? 0.25;
  const latest = history.length ? history[history.length - 1] : undefined;
  if (!latest) return { windows: [] };

  const analyze = (label: "session" | "weekly", pick: (s: QuotaSnapshot) => QuotaWindow | undefined): WindowBurn => {
    const resetsAt = pick(latest)?.resets_at;
    // Same-window grouping only: a refill at reset must not read as negative burn.
    const inWindow = history.filter((s) => pick(s)?.resets_at === resetsAt);
    const pts: Array<{ t: number; pct: number }> = [];
    for (const s of inWindow) {
      const t = Date.parse(s.ts);
      const pct = pick(s)?.remaining_percent;
      if (Number.isFinite(t) && typeof pct === "number") pts.push({ t, pct });
    }
    const w: WindowBurn = { label, samples: pts.length, remaining: pick(latest)?.remaining_percent, resetsAt };
    if (pts.length < minSamples) {
      w.note = `not enough history yet (${pts.length}/${minSamples} snapshots in this reset window)`;
      return w;
    }
    const t0 = Math.min(...pts.map((p) => p.t));
    const t1 = Math.max(...pts.map((p) => p.t));
    const spanHours = (t1 - t0) / 3_600_000;
    w.spanHours = spanHours;
    if (spanHours < minSpanHours) {
      w.note = `not enough elapsed time (${spanHours.toFixed(2)}h sampled, need ${minSpanHours}h)`;
      return w;
    }
    const slope = olsSlope(pts.map((p) => ({ x: (p.t - t0) / 3_600_000, y: p.pct })));
    if (slope === undefined) {
      w.note = "snapshots show no time variation";
      return w;
    }
    const burn = -slope;
    w.burnPerHour = burn;
    const resetInHours = resetsAt ? (Date.parse(resetsAt) - now.getTime()) / 3_600_000 : undefined;
    w.resetInHours = resetInHours;
    if (burn <= 0.001) {
      w.note = `not burning (slope ${slope.toFixed(3)} pp/h - refill, noise, or flat metering)`;
      return w;
    }
    w.zeroInHours = (w.remaining ?? 0) / burn;
    if (resetInHours !== undefined && resetInHours >= 0) {
      w.risk = w.zeroInHours < resetInHours;
    } else if (resetInHours !== undefined) {
      w.note = "reset time has passed - waiting for a fresh snapshot of the new window";
    }
    return w;
  };

  const windows: WindowBurn[] = [
    analyze("session", (s) => s.session),
    analyze("weekly", (s) => s.weekly),
  ];
  const risky = windows.filter((w) => w.risk);
  const risk = risky.length
    ? risky
        .map(
          (w) =>
            `${w.label}: burning ${w.burnPerHour!.toFixed(2)} pp/h - ${w.remaining?.toFixed(1)}% lasts ${fmtH(w.zeroInHours)}, but reset is ${fmtH(w.resetInHours)} away`,
        )
        .join("; ")
    : undefined;

  return { latest, cashUsd: latest.purchasedUsd, windows, risk };
}

/** Trend lines only - current % and cash are formatBalance's job (no duplication). */
export function formatQuota(report: QuotaReport): string[] {
  if (!report.latest) return [];
  return report.windows.map((w) => {
    const label = `${w.label} burn`;
    if (w.note) return `${label}: ${w.note}`;
    const tail = w.risk ? "  <- RISK: quota would run out before reset" : "";
    return `${label}: -${w.burnPerHour!.toFixed(2)} pp/h over ${w.samples} snapshots / ${w.spanHours!.toFixed(1)}h -> 0% in ${fmtH(w.zeroInHours)}, reset in ${fmtH(w.resetInHours)}${tail}`;
  });
}

// ---------------------------------------------------------------------------
// H6b: value-per-percent calibration (PLAN.md §5.9) - keyless plan sizing
// ---------------------------------------------------------------------------

/** Both sides are in the same session window with numeric percentages. */
function sameWindow(a: QuotaSnapshot | undefined, b: QuotaSnapshot | undefined): boolean {
  const ra = a?.session?.resets_at;
  return (
    !!ra &&
    ra === b?.session?.resets_at &&
    typeof a?.session?.remaining_percent === "number" &&
    typeof b?.session?.remaining_percent === "number"
  );
}

export interface ValuePerPercent {
  /** USD of list VALUE consumed per 1 percentage point of session quota. */
  usdPerPercent?: number;
  intervals: number;
  totalPp: number;
  totalValueUsd: number;
  note?: string;
}

/**
 * Pool same-session, same-window snapshot pairs: usdPerPercent = sum(dValue)
 * / sum(dPp). Pooled (not averaged ratios) so tiny intervals cannot dominate.
 * Value is cumulative-per-pi-session, so pairs must share `sessionId` and the
 * value counter must not decrease.
 */
export function computeValuePerPercent(
  history: QuotaSnapshot[],
  opts: { minIntervals?: number; minTotalPp?: number; minIntervalPp?: number } = {},
): ValuePerPercent {
  const minIntervals = opts.minIntervals ?? 2;
  const minTotalPp = opts.minTotalPp ?? 0.5;
  const minIntervalPp = opts.minIntervalPp ?? 0.05;
  const out: ValuePerPercent = { intervals: 0, totalPp: 0, totalValueUsd: 0 };

  // Value is cumulative per pi session, and sessions INTERLEAVE in this file
  // (overlapping interactive sessions + suite task spawns each write their own
  // id), so pairing runs inside each session's own snapshot stream - adjacency
  // in the shared file is not adjacency in a session. Fixed 2026-12-30: with
  // 6 overlapping sessions the adjacency check found ZERO same-id pairs ever,
  // which is why value/quotum sat at "0/2 intervals" no matter how long it
  // ran. Snapshots without an id (CLI `suite drift` runs) carry no
  // per-session counter and can never pair - each gets a unique key.
  const streams = new Map<string, QuotaSnapshot[]>();
  history.forEach((s, i) => {
    const key = s.sessionId ?? `\u0000no-session-${i}`;
    const arr = streams.get(key);
    if (arr) arr.push(s);
    else streams.set(key, [s]);
  });

  for (const stream of streams.values()) {
    for (let i = 1; i < stream.length; i++) {
      const prev = stream[i - 1];
      const cur = stream[i];
      if (!sameWindow(prev, cur)) continue;
      if (typeof prev.valueUsd !== "number" || typeof cur.valueUsd !== "number") continue;
      const dpp = (prev.session!.remaining_percent as number) - (cur.session!.remaining_percent as number);
      const dval = cur.valueUsd - prev.valueUsd;
      if (dpp < minIntervalPp || dval < 0) continue;
      out.intervals++;
      out.totalPp += dpp;
      out.totalValueUsd += dval;
    }
  }

  if (out.intervals < minIntervals || out.totalPp < minTotalPp) {
    out.note = `${out.intervals}/${minIntervals} same-session intervals, ${out.totalPp.toFixed(2)}pp burned (need ${minTotalPp}pp) - value/quotum calibration pending`;
    return out;
  }
  out.usdPerPercent = out.totalValueUsd / out.totalPp;
  return out;
}

export function formatValuePerPercent(v: ValuePerPercent): string[] {
  if (v.usdPerPercent === undefined) return v.note ? [`value/quotum: ${v.note}`] : [];
  const full = v.usdPerPercent * 100;
  const lines = [
    `value/quotum: $${v.usdPerPercent.toFixed(4)} per 1% of session quota (${v.intervals} intervals, ${v.totalPp.toFixed(2)}pp / $${v.totalValueUsd.toFixed(4)}) -> full quota ~ $${full.toFixed(2)} of list value`,
  ];
  // Gate budget (PLAN.md §5.4): ~10k judge checks ~ $0.76 of value at ~316-token states.
  const gatePct = 0.76 / v.usdPerPercent;
  if (Number.isFinite(gatePct) && gatePct > 0) {
    lines.push(`gate budget: 10k judge checks ~ $0.76 value ~ ${gatePct < 10 ? gatePct.toFixed(2) : Math.round(gatePct)}% of a full session quota`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// H6a: does the plan meter off-peak at a discount? (PLAN.md §5.9)
// ---------------------------------------------------------------------------

export interface OffPeakMetering {
  status: "insufficient" | "no-contrast" | "no-burn" | "flat" | "discounted" | "inconclusive";
  intervals: number;
  onPeakPpPerHour?: number;
  offPeakPpPerHour?: number;
  /** on-peak pp/h divided by off-peak pp/h: ~1 = flat, ~2 = 0.5x discount. */
  ratio?: number;
  note: string;
}

const HOUR_MS = 3_600_000;

/** Overlap-weighted on/off-peak hours inside [t0, t1), classified by hour start. */
function hourSplit(t0: number, t1: number, offPeak: OffPeak): { on: number; off: number } {
  let on = 0;
  let off = 0;
  for (let h = Math.floor(t0 / HOUR_MS) * HOUR_MS; h < t1; h += HOUR_MS) {
    const overlap = Math.min(t1, h + HOUR_MS) - Math.max(t0, h);
    if (overlap <= 0) continue;
    if (isOffPeak(new Date(h), offPeak)) off += overlap / HOUR_MS;
    else on += overlap / HOUR_MS;
  }
  return { on, off };
}

/**
 * Fit dPp = a*onHours + b*offHours (no intercept: idle time does not burn)
 * across same-window snapshot intervals, then read a/b.
 *
 * Honest failure modes: too few intervals -> insufficient; every interval has
 * the same on/off mix (collinear design) -> no-contrast, with advice; no
 * measurable burn -> no-burn. Never invents a discount.
 */
export function computeOffPeakMetering(
  history: QuotaSnapshot[],
  opts: { offPeak?: OffPeak; minIntervals?: number; minTotalPp?: number } = {},
): OffPeakMetering {
  const offPeak = opts.offPeak ?? DEFAULT_OFFPEAK;
  const minIntervals = opts.minIntervals ?? 3;
  const minTotalPp = opts.minTotalPp ?? 0.5;

  let sOO = 0,
    sFF = 0,
    sOF = 0,
    sOD = 0,
    sFD = 0;
  let intervals = 0;
  let totalPp = 0;

  for (let i = 1; i < history.length; i++) {
    const prev = history[i - 1];
    const cur = history[i];
    if (!sameWindow(prev, cur)) continue;
    const t0 = Date.parse(prev.ts);
    const t1 = Date.parse(cur.ts);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) continue;
    const dpp = (prev.session!.remaining_percent as number) - (cur.session!.remaining_percent as number);
    if (dpp <= 0) continue;
    const { on, off } = hourSplit(t0, t1, offPeak);
    if (on <= 0 && off <= 0) continue;
    intervals++;
    totalPp += dpp;
    sOO += on * on;
    sFF += off * off;
    sOF += on * off;
    sOD += on * dpp;
    sFD += off * dpp;
  }

  const base = { intervals };
  if (intervals < minIntervals) {
    return { ...base, status: "insufficient", note: `insufficient (${intervals}/${minIntervals} same-window intervals with burn)` };
  }
  if (totalPp < minTotalPp) {
    return { ...base, status: "no-burn", note: `no measurable burn (${totalPp.toFixed(2)}pp total - quota is flat or samples are too coarse)` };
  }
  const det = sOO * sFF - sOF * sOF;
  if (!(Math.abs(det) > 1e-9)) {
    return {
      ...base,
      status: "no-contrast",
      note: `no contrast: every sampled interval mixes on/off-peak identically - sample across distinct windows (one run inside 12:00-18:00 UTC, one overnight) to separate the rates`,
    };
  }
  const a = Math.max(0, (sOD * sFF - sFD * sOF) / det);
  const b = Math.max(0, (sFD * sOO - sOD * sOF) / det);
  if (a + b <= 0.01) {
    return { ...base, status: "no-burn", note: "no measurable burn in either window" };
  }
  const ratio = b > 1e-9 ? a / b : Number.POSITIVE_INFINITY;
  const nums = `on ${a.toFixed(2)} pp/h vs off ${b.toFixed(2)} pp/h (ratio ${Number.isFinite(ratio) ? ratio.toFixed(2) : "inf"}, ${intervals} intervals)`;

  if (ratio >= 0.8 && ratio <= 1.25) {
    return { ...base, status: "flat", onPeakPpPerHour: a, offPeakPpPerHour: b, ratio, note: `flat: ${nums} - off-peak does NOT save quota; off-peak routing saves list value only (H6 economic premise fails for this plan)` };
  }
  if (ratio >= 1.6) {
    return { ...base, status: "discounted", onPeakPpPerHour: a, offPeakPpPerHour: b, ratio, note: `discounted: ${nums} - off-peak meters cheaper, so off-peak routing saves quota too (H6 premise holds)` };
  }
  return { ...base, status: "inconclusive", onPeakPpPerHour: a, offPeakPpPerHour: b, ratio, note: `inconclusive: ${nums} - neither flat nor a clean 0.5x; need more/contrasting samples` };
}

export function formatOffPeakMetering(m: OffPeakMetering): string[] {
  return [`H6a off-peak metering: ${m.note}`];
}

// ---------------------------------------------------------------------------
// Plan-terms drift (PLAN.md §5.9): your deal is itself a price
// ---------------------------------------------------------------------------

export interface PlanRow {
  kind: "session-cadence" | "weekly-cadence" | "cash";
  /** `unverified` = the gap spans days with no snapshots, so a cadence deviation cannot be distinguished from missed sampling - never an alarm. */
  status: "ok" | "unverified" | "PLAN CHANGED" | "CASH STARTED";
  detail: string;
}

export interface PlanDrift {
  rows: PlanRow[];
  note?: string;
}

function distinctResets(history: QuotaSnapshot[], pick: (s: QuotaSnapshot) => string | undefined): string[] {
  const set = new Set<string>();
  for (const s of history) {
    const v = pick(s);
    if (v) set.add(v);
  }
  return [...set].sort((a, b) => Date.parse(a) - Date.parse(b));
}

/** Distinct UTC days holding at least one snapshot strictly inside (t0, t1). */
function sampledDaysBetween(history: QuotaSnapshot[], t0: number, t1: number): number {
  const days = new Set<string>();
  for (const s of history) {
    const t = Date.parse(s.ts);
    if (Number.isFinite(t) && t > t0 && t < t1) days.add(s.ts.slice(0, 10));
  }
  return days.size;
}

/**
 * Detect changes to the allowance TERMS: reset cadence (a moved reset hour or
 * a non-multiple gap = the plan itself changed) and the cash transition (the
 * moment purchased credits start being spent). Gaps that are exact multiples
 * of the expected cadence mean we simply did not observe a boundary - noted,
 * never reported as a change. A NON-multiple gap only reads as PLAN CHANGED
 * when the window was densely sampled; with days holding no snapshots at all
 * it is `unverified` (the Dec 24 -> 28 115h gap was an outage of sampling,
 * not a change of terms).
 */
export function computePlanDrift(
  history: QuotaSnapshot[],
  opts: { sessionHours?: number; weeklyHours?: number; toleranceHours?: number } = {},
): PlanDrift {
  const sessionHours = opts.sessionHours ?? 24;
  const weeklyHours = opts.weeklyHours ?? 168;
  const tol = opts.toleranceHours ?? 1;
  const rows: PlanRow[] = [];
  const notes: string[] = [];

  const cadence = (kind: "session-cadence" | "weekly-cadence", label: string, expected: number, resets: string[]): void => {
    if (resets.length < 2) return;
    let stable = 0;
    for (let i = 1; i < resets.length; i++) {
      const gapH = (Date.parse(resets[i]) - Date.parse(resets[i - 1])) / 3_600_000;
      if (Math.abs(gapH - expected) <= tol) {
        stable++;
      } else if (Math.abs(gapH % expected) <= tol || Math.abs((gapH % expected) - expected) <= tol) {
        notes.push(`${label} cadence unverified across a ${Math.round(gapH)}h gap (a reset boundary was not observed)`);
      } else {
        // Sampling gap vs real change: a hidden boundary can only live in days
        // that hold no snapshots. Fewer sampled days than expected boundaries
        // -> a terms change is indistinguishable from missed sampling.
        const expectedBoundaries = Math.max(1, Math.floor(gapH / expected));
        const sampled = sampledDaysBetween(history, Date.parse(resets[i - 1]), Date.parse(resets[i]));
        if (gapH > expected && sampled < expectedBoundaries) {
          rows.push({
            kind,
            status: "unverified",
            detail: `${label} cadence unverified: ${Math.round(gapH)}h gap (expected ${expected}h) but only ${sampled}/${expectedBoundaries} expected boundaries fall on days with snapshots - sampling gap, not a terms change; keep sampling`,
          });
          return;
        }
        rows.push({ kind, status: "PLAN CHANGED", detail: `${label} reset cadence moved: ${Math.round(gapH)}h gap between observed resets (expected ${expected}h) - your allowance terms changed; treat as the real PRICE CHANGED` });
        return;
      }
    }
    if (stable > 0) {
      const last = resets[resets.length - 1];
      const hh = last.slice(11, 16);
      rows.push({ kind, status: "ok", detail: `${label} cadence stable: ${expected}h (reset ${hh}Z, ${stable} verified gap${stable > 1 ? "s" : ""})` });
    }
  };

  const sessionResets = distinctResets(history, (s) => s.session?.resets_at);
  const weeklyResets = distinctResets(history, (s) => s.weekly?.resets_at);
  cadence("session-cadence", "session", sessionHours, sessionResets);
  cadence("weekly-cadence", "weekly", weeklyHours, weeklyResets);

  // A reset landing at a different hour than earlier observations reads as a
  // cadence change; surface it as a verify-at-the-next-reset note either way.
  const sessionTod = [...new Set(sessionResets.map((r) => r.slice(11, 16)))];
  if (sessionTod.length > 1) {
    notes.push(`session reset time-of-day moved across observations (${sessionTod.join(" -> ")}) - confirm at the next reset before treating it as a terms change`);
  }

  // Cash transition: the included allowance ran out and credits are in use.
  const firstPaid = history.findIndex((s, i) => (s.purchasedUsd ?? 0) > 0 && history.slice(0, i).some((p) => (p.purchasedUsd ?? 0) === 0));
  if (firstPaid >= 0) {
    rows.push({ kind: "cash", status: "CASH STARTED", detail: `purchased credits now in use ($${(history[firstPaid].purchasedUsd ?? 0).toFixed(2)}) at ${history[firstPaid].ts} - value now equals cash out of pocket` });
  }

  const note =
    sessionResets.length < 2
      ? `plan shape unverified: need snapshots spanning >=1 session reset (next observed boundary: ${sessionResets[0] ?? "unknown"})`
      : notes.length
        ? notes.join("; ")
        : undefined;
  return { rows, note };
}

export function formatPlanDrift(d: PlanDrift): string[] {
  const oks = d.rows.filter((r) => r.status === "ok").map((r) => `plan terms: ${r.detail}`);
  const alerts = d.rows.filter((r) => r.status !== "ok").map((r) => `plan terms: ${r.status} - ${r.detail}`);
  const note = d.note ? [`plan terms: ${d.note}`] : [];
  return [...alerts, ...oks, ...note];
}

/** Record the snapshot, then analyze the whole history (best-effort, never throws). */
export function trackQuota(
  snapshot: QuotaSnapshot,
  opts: { path?: string; now?: Date; minSamples?: number; minSpanHours?: number; offPeak?: OffPeak } = {},
): { lines: string[]; risk?: string; report: QuotaReport } {
  recordQuota(snapshot, opts.path);
  const history = readQuotaHistory(opts.path);
  const report = computeQuotaReport(history, opts.now, opts);
  const lines = report.latest
    ? [
        ...formatQuota(report),
        ...formatValuePerPercent(computeValuePerPercent(history)),
        ...formatOffPeakMetering(computeOffPeakMetering(history, { offPeak: opts.offPeak })),
        ...formatPlanDrift(computePlanDrift(history)),
      ]
    : [];
  return { lines, risk: report.risk, report };
}
