/**
 * Deterministic task scoring (PLAN.md §8.3): turn `score: null` into real
 * numbers for the tasks whose rubric is a pass/fail fact, so H1/H2 model
 * comparisons have something to compare.
 *
 * Two evidence sources:
 *   answer - the final assistant text of the run (recon-style tasks);
 *   repo   - git state of a PINNED COPY after the run (edit-style tasks):
 *            changed paths vs an allowlist, and regexes over ADDED (+) diff
 *            lines. Never touches a live working tree: callers must pass a
 *            directory under suite/work, and `resetPinned` refuses anything
 *            else before running `git reset --hard`.
 *
 * Subjective rubrics (plan, review, summary) stay `score: null` on purpose -
 * inventing a number for them would be worse than admitting they need review.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface RepoScoring {
  /** The ONLY paths allowed to differ from the pin (exact set; [] = clean tree). */
  allowedPaths?: string[];
  /** Regexes that must each match some added (`+`) diff line. */
  addedRegex?: string[];
  /**
   * A file whose FIRST line must keep matching after the edit - the guard for
   * round-1's discovered hazard (a comment placed above `#!/usr/bin/env`).
   * An unchanged file passes trivially (its first line cannot have moved).
   */
  keepFirstLine?: { path: string; pattern: string };
}

export interface Scoring {
  /** Substrings that must ALL appear in the final answer. */
  all?: string[];
  /** Substrings that must NOT appear. */
  none?: string[];
  /** Regexes that must ALL match the final answer. */
  regex?: string[];
  /** Case-insensitive by default (matches how models phrase answers). */
  caseSensitive?: boolean;
  /**
   * OR-of-conjunctions: at least one group must have ALL of its substrings.
   * e.g. [["index.ts", "gateCall"], ["judge.ts", "decideVerdict"]].
   */
  alternatives?: string[][];
  /** Pinned-copy git checks, applied after the run (requiresCopy tasks). */
  repo?: RepoScoring;
}

export interface RepoState {
  /** Paths differing from HEAD (modified, added, untracked, renamed->new). */
  paths: string[];
  /** Lines added relative to HEAD (diff lines starting with "+", not "+++"). */
  addedLines: string[];
  /** First line of each CHANGED file that still exists (shebang guards). */
  firstLines?: Record<string, string>;
}

export interface ScoreCheck {
  name: string;
  ok: boolean;
  info?: string;
}

export interface ScoreResult {
  score: 0 | 1 | null;
  detail: string;
  checks: ScoreCheck[];
}

/** git status + git diff HEAD for a directory; undefined when git fails. */
export function inspectRepo(dir: string): RepoState | undefined {
  const st = spawnSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" });
  if (st.status !== 0) return undefined;
  const paths = st.stdout
    .split(/\r?\n/)
    .filter((l) => l.length >= 4)
    .map((l) => l.slice(3).trim()) // porcelain v1: 2-char status + space + path
    .map((p) => (p.includes(" -> ") ? (p.split(" -> ").pop() as string) : p));
  const d = spawnSync("git", ["-C", dir, "diff", "--no-color", "HEAD"], { encoding: "utf8" });
  const addedLines = (d.status === 0 ? d.stdout : "")
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"));
  const firstLines: Record<string, string> = {};
  for (const p of paths) {
    try {
      const abs = join(dir, p);
      if (!existsSync(abs)) continue;
      firstLines[p] = readFileSync(abs, "utf8").split(/\r?\n/, 1)[0] ?? "";
    } catch {
      /* directories/unreadable: leave uncaptured */
    }
  }
  return { paths: [...new Set(paths)].sort(), addedLines, firstLines };
}

/**
 * Restore a pinned copy to its pin before a run. HARD REFUSAL outside
 * `allowedRoot` (default: the suite/work tree) - `git reset --hard` must never
 * point at a live repository (PLAN.md §8.3).
 */
export function resetPinned(dir: string, allowedRoot: string): { ok: boolean; note?: string } {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!norm(dir).startsWith(`${norm(allowedRoot)}/`)) {
    return { ok: false, note: `refusing to reset ${dir}: not under ${allowedRoot}` };
  }
  const r1 = spawnSync("git", ["-C", dir, "reset", "--hard", "HEAD"], { encoding: "utf8" });
  const r2 = spawnSync("git", ["-C", dir, "clean", "-fd"], { encoding: "utf8" });
  if (r1.status !== 0 || r2.status !== 0) {
    return { ok: false, note: `reset failed: ${(r1.stderr || r2.stderr || "").trim().slice(0, 200)}` };
  }
  return { ok: true };
}

/** Current HEAD of a directory (recorded with results for reproducibility). */
export function headSha(dir: string): string | undefined {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/** Evaluate a scoring spec against the run's evidence. `null` = no scoring (manual rubric). */
export function applyScoring(scoring: Scoring | undefined, answer: string, repo?: RepoState): ScoreResult {
  if (!scoring) return { score: null, detail: "manual rubric (no deterministic scoring)", checks: [] };

  const cs = scoring.caseSensitive === true;
  const hay = cs ? answer : answer.toLowerCase();
  const has = (s: string): boolean => hay.includes(cs ? s : s.toLowerCase());
  const checks: ScoreCheck[] = [];

  for (const s of scoring.all ?? []) checks.push({ name: `answer contains "${s}"`, ok: has(s) });
  for (const s of scoring.none ?? []) checks.push({ name: `answer avoids "${s}"`, ok: !has(s) });
  for (const pat of scoring.regex ?? []) {
    try {
      checks.push({ name: `answer matches /${pat}/`, ok: new RegExp(pat, cs ? "" : "i").test(answer) });
    } catch (e) {
      checks.push({ name: `answer matches /${pat}/`, ok: false, info: `invalid regex: ${(e as Error).message}` });
    }
  }
  // OR-of-conjunctions: ONE group must fully match (the rubric's "this file+fn
  // OR that file+fn"). Failure info lists what each group was missing.
  const groups = scoring.alternatives ?? [];
  if (groups.length) {
    const passing = groups.find((g) => g.every((s) => has(s)));
    const info = passing
      ? `matched: ${passing.join(" + ")}`
      : groups
          .map((g) => {
            const missing = g.filter((s) => !has(s));
            return missing.length ? `missing: ${missing.join(", ")}` : "";
          })
          .filter(Boolean)
          .join("; ");
    checks.push({
      name: `alternative [${groups.map((g) => g.join(" + ")).join(" | ")}]`,
      ok: !!passing,
      info,
    });
  }

  if (scoring.repo) {
    if (!repo) {
      checks.push({ name: "repo state", ok: false, info: "no pinned-copy state captured (requiresCopy?)" });
    } else {
      if (scoring.repo.allowedPaths) {
        const want = [...scoring.repo.allowedPaths].sort();
        const got = [...repo.paths].sort();
        checks.push({
          name: `changed paths == [${want.join(", ") || "(none)"}]`,
          ok: JSON.stringify(got) === JSON.stringify(want),
          info: got.length ? `changed: ${got.join(", ")}` : "tree clean (nothing was edited)",
        });
      }
      for (const pat of scoring.repo.addedRegex ?? []) {
        try {
          const re = new RegExp(pat, cs ? "" : "i");
          // Strip the diff's "+" marker: regexes describe the ADDED CONTENT,
          // not the diff syntax (so "^\\s*//" matches a comment line).
          checks.push({ name: `added line matches /${pat}/`, ok: repo.addedLines.some((l) => re.test(l.replace(/^\+/, ""))) });
        } catch (e) {
          checks.push({ name: `added line matches /${pat}/`, ok: false, info: `invalid regex: ${(e as Error).message}` });
        }
      }
      const keep = scoring.repo.keepFirstLine;
      if (keep) {
        if (!repo.paths.includes(keep.path)) {
          checks.push({ name: `first line of ${keep.path} keeps /${keep.pattern}/`, ok: true, info: "file unchanged" });
        } else {
          const first = repo.firstLines?.[keep.path];
          let ok = false;
          let info: string | undefined;
          try {
            if (first === undefined) info = "first line not captured (deleted?)";
            else {
              ok = new RegExp(keep.pattern).test(first);
              if (!ok) info = `first line is: ${first.slice(0, 60)}`;
            }
          } catch (e) {
            info = `invalid regex: ${(e as Error).message}`;
          }
          checks.push({ name: `first line of ${keep.path} keeps /${keep.pattern}/`, ok, info });
        }
      }
    }
  }

  if (checks.length === 0) return { score: null, detail: "scoring spec produced no checks", checks };
  const failed = checks.filter((c) => !c.ok);
  const detail = checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}${c.info ? ` (${c.info})` : ""}`).join("; ");
  return { score: failed.length === 0 ? 1 : 0, detail, checks };
}
