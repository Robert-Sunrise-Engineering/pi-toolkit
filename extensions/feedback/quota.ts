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

/** Record the snapshot, then analyze the whole history (best-effort, never throws). */
export function trackQuota(
  snapshot: QuotaSnapshot,
  opts: { path?: string; now?: Date; minSamples?: number; minSpanHours?: number } = {},
): { lines: string[]; risk?: string; report: QuotaReport } {
  recordQuota(snapshot, opts.path);
  const report = computeQuotaReport(readQuotaHistory(opts.path), opts.now, opts);
  return { lines: formatQuota(report), risk: report.risk, report };
}
