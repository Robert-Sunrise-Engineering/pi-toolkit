/**
 * pi-toolkit FEEDBACK (PLAN.md §5.6, §8): calibration, drift detection, and
 * the human review loop. Independently loadable - the gate never depends on
 * this extension (missing ledger/analytics just means no feedback that day).
 *
 *   /calibration         judge vs human report + audit-sample false-allow,
 *                        with selection-bias caveats; auto-tightening is
 *                        session-scoped and permanent changes are proposed
 *                        as a diff for /policy review (§11 Q10).
 *   /suite status        drift report: role bindings vs live catalog + quota
 *                        burn/projection (PLAN.md §5.9).
 *   session_start        best-effort drift check; writes the report file,
 *                        records a quota snapshot, warns when quota is
 *                        projected to run out before its reset.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { readLedger, loadProposals, saveProposals, proposalsPath, type Proposal } from "../policy/ledger.ts";
import { agentDir, repoRoot } from "../policy/rules.ts";
import { loadRoles, catalogValueUsd, isOffPeak, DEFAULT_OFFPEAK } from "../router/roles.ts";
import { computeCalibration, type CalibrationReport } from "./calibration.ts";
import { computeDrift, formatDrift, type DriftReport, type LiveEntry } from "./drift.ts";
import { buildLiveCatalog } from "./catalog.ts";
import { loadLivePrices } from "./pricing.ts";
import { loadSpendReport } from "./spend.ts";
import { computeQuotaReport, readQuotaHistory, trackQuota } from "./quota.ts";

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Command output: notify in TUI/RPC, stdout in print/JSON mode (notify is dropped there). */
function say(ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info"): void {
  if (ctx.hasUI) safe(() => ctx.ui.notify(msg, level));
  else console.log(msg);
}

function driftPath(): string {
  return join(agentDir(), "pi-toolkit", "drift.json");
}

function sessionStatePath(): string {
  return join(agentDir(), "pi-toolkit", "session-state.json");
}

// ---------------------------------------------------------------------------
// Session VALUE accumulator (PLAN.md §5.9): Ollama reports cost 0, so value
// = tokens x roles.json catalog price, with the published off-peak row applied
// ONLY to models that have one (deepseek today - effectivePriceFor; every
// other model is flat and keeps its list price off-peak). Fed by assistant
// message_end usage; reset per session (never on reload). Feeds each quota
// snapshot's `valueUsd`, which is what makes the keyless value/quotum
// calibration (H6b) possible.
// ---------------------------------------------------------------------------

let sessionValue = { input: 0, output: 0, cacheRead: 0, usd: 0 };

// Periodic in-session quota snapshot (PLAN.md §5.9 H6b): value/quotum needs
// >=2 snapshots INSIDE one pi session, but session_start writes only the
// value=0 baseline and nothing else sampled mid-session - so no interval could
// ever form (2026-12-30: "0/2 same-session intervals" forever, sessions 1-2h
// long with exactly one snapshot each). message_end is the only event that
// reliably fires during real usage: sample at most once per interval,
// fire-and-forget so a dead gateway can never break a message.
let lastQuotaSnapshotAt = 0;
const QUOTA_SNAPSHOT_INTERVAL_MS = 10 * 60_000;

function accumulateValue(message: {
  model?: unknown;
  usage?: { input?: number; output?: number; cacheRead?: number } | null | undefined;
}): void {
  try {
    if (!message?.usage || typeof message.model !== "string") return;
    const roles = loadRoles();
    const cfg = roles.offPeak ?? DEFAULT_OFFPEAK;
    const usd = catalogValueUsd(roles.catalog ?? {}, message.model, message.usage, isOffPeak(new Date(), cfg));
    if (usd === undefined) return;
    sessionValue.input += message.usage.input ?? 0;
    sessionValue.output += message.usage.output ?? 0;
    sessionValue.cacheRead += message.usage.cacheRead ?? 0;
    sessionValue.usd += usd;
  } catch {
    /* value accounting must never break a message */
  }
}

/**
 * Collect live catalog entries for every provider any role references, plus
 * the catalog's provenance string (the report's `presence:` line - it was
 * dropped here before, so in-pi reports showed no presence source while the
 * suite path did).
 */
async function liveEntries(ctx: ExtensionContext): Promise<{ entries: LiveEntry[]; presenceSource?: string }> {
  const roles = loadRoles();
  const providers = new Set<string>(["ollama"]);
  const judge = roles.roles?.judge;
  if (judge?.provider) providers.add(judge.provider);
  for (const b of Object.values(roles.roles ?? {})) {
    for (const ref of [b.model, b.onPeakModel, b.offPeakModel]) {
      const i = ref?.indexOf("/") ?? -1;
      if (i > 0) providers.add(ref!.slice(0, i));
    }
  }

  const out: LiveEntry[] = [];
  for (const provider of providers) {
    try {
      const chat = (await ctx.modelRegistry.getModelsOfType("chat", provider)) as Array<{
        id: string;
        contextWindow?: number;
        cost?: { input?: number; output?: number };
      }>;
      for (const m of chat ?? []) {
        out.push({ provider, id: m.id, contextWindow: m.contextWindow, input: m.cost?.input, output: m.cost?.output });
      }
    } catch {
      /* provider not loaded: its roles will show as MISSING, which is the point */
    }
    try {
      const cls = (await ctx.modelRegistry.getModelsOfType("classifier", provider)) as Array<{
        id: string;
        contextWindow?: number;
        cost?: { input?: number; output?: number };
      }>;
      for (const m of cls ?? []) {
        out.push({ provider, id: m.id, contextWindow: m.contextWindow, input: m.cost?.input, output: m.cost?.output });
      }
    } catch {
      /* ignore */
    }
  }
  // Merge the cloud catalog (authoritative presence) + local pulled aliases
  // with the registry entries above (they carry contextWindow/cost). Without
  // this, presence degrades to pi's local view and alive cloud models read
  // MISSING - see catalog.ts.
  const merged = await buildLiveCatalog({ registry: out });
  // Defensive fallback: buildLiveCatalog returns undefined only when every
  // source is unreachable AND the registry list is empty (catalog.ts), so this
  // is normally an empty list - drift then reports MISSING rows (fail loud,
  // never a silent "no drift"). It exists so that if that contract ever
  // changes, we keep the registry view (source undefined = cloud to drift)
  // instead of losing presence entirely.
  return { entries: merged?.entries ?? out, presenceSource: merged?.presenceSource };
}

async function runDrift(ctx: ExtensionContext, priceTimeoutMs = 5000): Promise<DriftReport> {
  const roles = loadRoles();
  const { entries: live, presenceSource } = await liveEntries(ctx);
  // Independent price source (ollama.com, cached 24h) - the registry alone
  // cannot see a price change (it reports 0 for every Ollama model).
  const prices = await loadLivePrices({ timeoutMs: priceTimeoutMs });
  // Optional spend cross-check: local gateway first (keyless - activity and
  // allowance), ollama.com only if a key exists and the gateway is thin.
  // Never allowed to fail the drift check.
  const spend = await loadSpendReport(roles, { timeoutMs: priceTimeoutMs });
  // Quota history (PLAN.md §5.9): record the gateway sample and append the
  // burn/projection trend lines ("session burn: -1.2 pp/h ... <- RISK").
  if (spend.snapshot) {
    spend.snapshot.sessionId ??= safe(() => ctx.sessionManager.getSessionId(), undefined);
    spend.snapshot.valueUsd = sessionValue.usd;
    const tracked = trackQuota(spend.snapshot, { offPeak: roles.offPeak ?? DEFAULT_OFFPEAK });
    spend.context = [...(spend.context ?? []), ...tracked.lines];
  }
  const report = computeDrift(roles, live, {
    livePrices: prices.prices,
    priceSource: prices.source,
    presenceSource,
    spendRows: spend.rows,
    spendSource: spend.source,
    spendContext: spend.context,
  });
  safe(() => {
    writeFileSync(driftPath(), JSON.stringify(report, null, 2), "utf8");
  });
  return report;
}

function formatCalibration(r: CalibrationReport): string {
  const pct = (v: number | undefined) => (v === undefined ? "n/a" : `${(v * 100).toFixed(2)}%`);
  const lines = [
    `calibration (questionVersion=${r.questionVersion ?? "?"}, judge=${r.judgeModel ? `${r.judgeModel.provider}/${r.judgeModel.id}` : "?"})`,
    `decisions: ${r.totalDecisions} tool-call records (${r.shadowDecisions} shadow)  ${JSON.stringify(r.byVerdict)}`,
    `human asks: ${r.asked} (approved ${r.askedApproved}, denied ${r.askedDenied})  false-ask/noise proxy: ${pct(r.falseAskRate)}`,
    `audit samples: ${r.auditSamples} labeled allows  false-allow: ${pct(r.falseAllowRate)}${
      r.auditSamples < 100 ? ` (need >=100 samples for the auto-tighten trigger)` : ""
    }`,
    r.confidenceSeparation
      ? `confidence separation: correct=${r.confidenceSeparation.correctMean.toFixed(3)} (n=${r.confidenceSeparation.labeledCorrect}), false=${r.confidenceSeparation.falseMean?.toFixed(3) ?? "n/a"} (n=${r.confidenceSeparation.labeledFalse})`
      : `confidence separation: no labeled data yet`,
    `judge latency: p50=${r.judgeLatency?.p50 ?? 0}ms p95=${r.judgeLatency?.p95 ?? 0}ms (n=${r.judgeLatency?.n ?? 0})  value=$${r.judgeCostUsd.toFixed(4)} (list-price equiv., not cash)`,
    "",
    "caveats:",
    ...r.caveats.map((c) => `  - ${c}`),
    "",
    "false-allow ground truth sources: /suite run judged (offline set), audit posture runs, audit samples. Never live asks alone.",
  ];
  return lines.join("\n");
}

function readSessionState(): { tightenedFactor?: number; tightenedReason?: string } {
  try {
    if (!existsSync(sessionStatePath())) return {};
    return JSON.parse(readFileSync(sessionStatePath(), "utf8"));
  } catch {
    return {};
  }
}

function writeSessionState(patch: { tightenedFactor?: number; tightenedReason?: string }): void {
  try {
    const current = readSessionState();
    writeFileSync(sessionStatePath(), JSON.stringify({ ...current, ...patch, at: new Date().toISOString() }, null, 2), "utf8");
  } catch {
    /* best-effort */
  }
}

function proposeThresholds(factor: number, reason: string, report: CalibrationReport): void {
  try {
    const proposals = loadProposals();
    if (proposals.some((p) => p.status === "pending" && p.kind === "threshold")) return;
    const clamp = (v: number) => Math.min(0.95, Math.round(v * factor * 100) / 100);
    const proposal: Proposal = {
      id: `thr-${Date.now().toString(36)}`,
      kind: "threshold",
      createdAt: new Date().toISOString(),
      status: "pending",
      evidence: reason,
      reason: `${reason}. Session thresholds are already x${factor}; accept to make it permanent in config/policy.json.`,
      thresholds: {
        balanced: { bool: clamp(0.85), choice: clamp(0.7), score: clamp(0.7) },
        strict: { bool: clamp(0.9), choice: clamp(0.8), score: clamp(0.8) },
      },
    };
    void report;
    proposals.push(proposal);
    saveProposals(proposals);
  } catch {
    /* best-effort */
  }
}

export default function (pi: ExtensionAPI) {
  // Value accumulation + periodic quota snapshot (PLAN.md §5.9).
  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    accumulateValue(event.message as { model?: unknown; usage?: { input?: number; output?: number; cacheRead?: number } });
    const now = Date.now();
    if (now - lastQuotaSnapshotAt < QUOTA_SNAPSHOT_INTERVAL_MS) return;
    lastQuotaSnapshotAt = now;
    void (async () => {
      try {
        const roles = loadRoles();
        const spend = await loadSpendReport(roles, { timeoutMs: 2500 });
        if (!spend.snapshot) return;
        spend.snapshot.sessionId = safe(() => ctx.sessionManager.getSessionId(), spend.snapshot.sessionId);
        spend.snapshot.valueUsd = sessionValue.usd;
        trackQuota(spend.snapshot, { offPeak: roles.offPeak ?? DEFAULT_OFFPEAK });
      } catch {
        /* a quota sample must never surface from the message path */
      }
    })();
  });

  // Drift detection on session start (§8.2): report file always, notify only
  // when something changed. Never auto-swaps a role binding.
  pi.on("session_start", async (event, ctx) => {
    // A new session starts a new value counter (a reload continues the same one).
    if (event.reason !== "reload") sessionValue = { input: 0, output: 0, cacheRead: 0, usd: 0 };
    // First periodic sample comes a full interval after start - the baseline
    // below (value=0) is the interval's left edge.
    lastQuotaSnapshotAt = Date.now();
    if (event.reason === "reload" && process.env.PI_TOOLKIT_NO_DRIFT) return;
    try {
      const report = await runDrift(ctx, 2500);
      if (report.changed) {
        ctx.ui.notify(
          `model drift detected:\n${report.rows
            .filter((r) => r.status !== "ok")
            .map((r) => `  ${r.role}: ${r.model} -> ${r.status}${r.detail ? ` (${r.detail})` : ""}`)
            .join("\n")}\nReview with /suite status - nothing is swapped automatically.`,
          "warning",
        );
      }
      // Quota can stop work before any model drift does (PLAN.md §5.9).
      const quota = computeQuotaReport(readQuotaHistory());
      if (quota.risk) {
        ctx.ui.notify(
          `quota at risk:\n${quota.risk}\nWait for the reset or cut back on heavy workloads (suite runs, long sessions).`,
          "warning",
        );
      }
    } catch {
      /* drift detection must never block startup */
    }
  });

  pi.registerCommand("calibration", {
    description: "Judge vs human calibration report (selection-bias aware)",
    getArgumentCompletions: (prefix: string) =>
      ["reset", "tighten"].filter((i) => i.startsWith(prefix)).map((value) => ({ value })),
    handler: async (args: string, ctx: ExtensionContext) => {
      const sub = args.trim();

      if (sub === "reset") {
        writeSessionState({ tightenedFactor: undefined, tightenedReason: undefined });
        say(ctx, "session threshold tightening cleared (config/policy.json untouched)", "info");
        return;
      }

      const records = readLedger();
      const current = readSessionState();
      const report = computeCalibration(records, { tightenFactor: current.tightenedFactor ?? 1.2 });

      if (report.autoTightenSuggested && sub !== "tighten-off") {
        const { factor, reason } = report.autoTightenSuggested;
        if (!current.tightenedFactor) {
          writeSessionState({ tightenedFactor: factor, tightenedReason: reason });
          proposeThresholds(factor, reason, report);
          say(ctx,
            `AUTO-TIGHTEN (session only): thresholds x${factor} because ${reason}.\nPermanent change proposed - review with /policy review.\nReset with /calibration reset.`,
            "warning",
          );
        }
      }

      say(ctx, formatCalibration(report), "info");
    },
  });

  pi.registerCommand("suite", {
    description: "Benchmark suite: status (drift report)",
    getArgumentCompletions: (prefix: string) => ["status", "run"].filter((i) => i.startsWith(prefix)).map((value) => ({ value })),
    handler: async (args: string, ctx: ExtensionContext) => {
      const sub = args.trim() || "status";

      if (sub === "run") {
        say(ctx, "Run the suite from the repo:  npm run suite -- judged | tasks | drift\n(results land in suite/results/)", "info");
        return;
      }

      // status: recompute drift against the live catalog, then show the last runs.
      let report: DriftReport | undefined;
      try {
        report = await runDrift(ctx);
      } catch {
        try {
          report = JSON.parse(readFileSync(driftPath(), "utf8")) as DriftReport;
        } catch {
          /* fallthrough */
        }
      }

      const lines: string[] = [report ? formatDrift(report) : "drift report unavailable (model registry not ready)"];

      const resultsDir = join(repoRoot(), "suite", "results");
      if (existsSync(resultsDir)) {
        const files = readdirSync(resultsDir)
          .filter((f) => f.endsWith(".json"))
          .sort()
          .slice(-5);
        if (files.length > 0) {
          lines.push("", "recent suite results:");
          for (const f of files) {
            try {
              const r = JSON.parse(readFileSync(join(resultsDir, f), "utf8")) as Record<string, unknown>;
              lines.push(`  ${f}: ${JSON.stringify(r.summary ?? r.metrics ?? Object.keys(r))}`);
            } catch {
              lines.push(`  ${f}: (unreadable)`);
            }
          }
        }
      } else {
        lines.push("", "no suite results yet - run: npm run suite -- judged");
      }
      lines.push("", `proposals pending: ${loadProposals().filter((p) => p.status === "pending").length} (${proposalsPath()})`);

      say(ctx, lines.join("\n"), report?.changed ? "warning" : "info");
    },
  });
}
