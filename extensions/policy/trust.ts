/**
 * Trust map: project path -> environment ground truth (PLAN.md §5.2).
 *
 * File: config/environments.json (NEVER trust.json - pi owns
 * ~/.pi/agent/trust.json for project trust). Pure module: no pi imports, so
 * the test suite can run it standalone.
 */

export type Environment = "production" | "staging" | "development" | "unknown";

export interface TrustEntry {
  environment: Environment;
  /** Optional ground truth: writes are forbidden in this project. */
  write?: boolean;
}

export interface TrustMap {
  version: number;
  notes?: string;
  projects?: Record<string, TrustEntry>;
  endpoints?: Record<string, TrustEntry>;
  accounts?: Record<string, TrustEntry>;
}

export interface Resolution {
  environment: Environment;
  source: "exact" | "ancestor" | "glob" | "unknown";
  /** The trust entry key that matched, when there was one. */
  matched?: string;
  /** True when the trust map has no entry covering this path at all. */
  unlisted?: boolean;
  write?: boolean;
}

/** Case-insensitive, forward-slash, no trailing slash. Windows-first. */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function split(p: string): string[] {
  return normalizePath(p).split("/").filter(Boolean);
}

/** Globs in the trust map: `*` (no separator) and `**` (any depth). */
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++; // ** / swallows the separator too
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

/**
 * Resolution order (PLAN.md §5.2): exact project path -> nearest ancestor
 * project path -> glob pattern -> unknown. "unknown" is deliberately treated
 * as production-adjacent by callers (fail closed).
 */
export function resolveEnvironment(trust: TrustMap, cwd: string): Resolution {
  const projects = trust.projects ?? {};
  const norm = normalizePath(cwd);

  // 1. Exact match.
  for (const [key, entry] of Object.entries(projects)) {
    if (normalizePath(key) === norm) {
      return { environment: entry.environment, source: "exact", matched: key, write: entry.write };
    }
  }

  // 2. Nearest ancestor: longest matching prefix wins.
  const cwdParts = split(cwd);
  let best: { key: string; entry: TrustEntry; depth: number } | undefined;
  for (const [key, entry] of Object.entries(projects)) {
    const parts = split(key);
    if (parts.length === 0 || parts.length >= cwdParts.length) continue;
    if (cwdParts.slice(0, parts.length).join("/") === parts.join("/")) {
      if (!best || parts.length > best.depth) best = { key, entry, depth: parts.length };
    }
  }
  if (best) {
    return { environment: best.entry.environment, source: "ancestor", matched: best.key, write: best.entry.write };
  }

  // 3. Glob patterns (endpoints-style globs applied to the path itself).
  for (const [key, entry] of Object.entries(projects)) {
    if (key.includes("*")) {
      try {
        if (globToRegExp(key).test(norm)) {
          return { environment: entry.environment, source: "glob", matched: key, write: entry.write };
        }
      } catch {
        /* invalid glob: skip, never throw out of the trust map */
      }
    }
  }

  // 4. Unknown -> escalate like production, flagged so /policy can surface it.
  return { environment: "unknown", source: "unknown", unlisted: true };
}

/**
 * Whether command text references a registered production endpoint or account
 * (raises the effective environment; the analyzer may only raise suspicion).
 */
export function detectKnownTarget(trust: TrustMap, text: string): { matched: string; entry: TrustEntry } | undefined {
  const hay = text.toLowerCase();
  for (const [key, entry] of Object.entries({ ...(trust.endpoints ?? {}), ...(trust.accounts ?? {}) })) {
    const k = key.toLowerCase();
    if (k.includes("*")) {
      try {
        if (globToRegExp(k).test(hay) || new RegExp(`^.*${globToRegExp(k).source.slice(1, -1)}.*$`, "i").test(hay))
          return { matched: key, entry };
      } catch {
        /* skip */
      }
    } else if (hay.includes(k)) return { matched: key, entry };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Layered loading: repo config -> user override -> trusted project file
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./rules.ts";

export interface TrustLoad {
  trust: TrustMap;
  env: Environment;
  errors: string[];
  sources: string[];
}

const VALID_ENVS: Environment[] = ["production", "staging", "development"];

function readTrustFile(path: string, label: string, errors: string[]): TrustMap | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const raw = JSON.parse(readFileSync(path, "utf8")) as TrustMap;
    if (!raw || typeof raw !== "object") {
      errors.push(`environments.json (${label}): not an object`);
      return undefined;
    }
    for (const [k, v] of Object.entries({ ...raw.projects, ...raw.endpoints, ...raw.accounts })) {
      if (!v || !VALID_ENVS.includes(v.environment)) {
        errors.push(`environments.json (${label}): entry '${k}' has invalid environment '${String(v?.environment)}'`);
      }
    }
    return raw;
  } catch (e) {
    errors.push(`environments.json (${label}): ${(e as Error).message}`);
    return undefined;
  }
}

function mergeTrust(base: TrustMap, over: TrustMap, opts: { dropDevProjects: boolean }): TrustMap {
  const projects = { ...base.projects };
  for (const [k, v] of Object.entries(over.projects ?? {})) {
    // A project may not declare itself development (a staging/prod checkout
    // cannot claim to be dev) unless user overrides explicitly allow it.
    if (opts.dropDevProjects && v?.environment === "development") continue;
    projects[k] = v;
  }
  return {
    version: over.version ?? base.version ?? 1,
    projects,
    endpoints: { ...base.endpoints, ...(over.endpoints ?? {}) },
    accounts: { ...base.accounts, ...(over.accounts ?? {}) },
  };
}

/**
 * Load the trust map with precedence: repo config/environments.json < user
 * override (~/.pi/agent/pi-toolkit/environments.json) < trusted project
 * .pi/environments.json. `env` is the effective environment for the cwd.
 */
export function loadTrustMap(opts: {
  cwd: string;
  projectTrusted: boolean;
  userOverridePath?: string;
}): TrustLoad {
  const errors: string[] = [];
  const sources: string[] = [];
  let trust: TrustMap | undefined;

  const base = join(repoRoot(), "config", "environments.json");
  const parsed = readTrustFile(base, "repo", errors);
  if (parsed) {
    trust = parsed;
    sources.push(base);
  }

  const userPath = opts.userOverridePath ?? join(
    process.env.PI_HOME ?? join(process.env.USERPROFILE ?? "~", ".pi"),
    "agent",
    "pi-toolkit",
    "environments.json",
  );
  const user = readTrustFile(userPath, "user override", errors);
  if (user) {
    trust = trust ? mergeTrust(trust, user, { dropDevProjects: false }) : user;
    sources.push(userPath);
  }

  if (opts.projectTrusted) {
    const projectPath = join(opts.cwd, ".pi", "environments.json");
    const project = readTrustFile(projectPath, "project (trusted)", errors);
    if (project) {
      const allowProjectDev = Boolean(user?.notes && /allowProjectDev/i.test(user.notes));
      trust = trust ? mergeTrust(trust, project, { dropDevProjects: !allowProjectDev }) : project;
      sources.push(projectPath);
    }
  }

  trust = trust ?? { version: 1, projects: {}, endpoints: {}, accounts: {} };
  const env = resolveEnvironment(trust, opts.cwd).environment;
  return { trust, env, errors, sources };
}

/**
 * Effective environment for an analysis: trust-map ground truth first; when
 * the trust map says nothing, a confident judge answer may fill the gap, but a
 * judge answer NEVER downgrades a trust-map entry (analyzer may only raise).
 */
export function effectiveEnvironment(
  trustEnv: Environment,
  judgeEnv: string | undefined,
  judgeConfident: boolean,
): Environment {
  if (trustEnv !== "unknown") return trustEnv;
  if (judgeConfident && judgeEnv && judgeEnv !== "unknown") return judgeEnv as Environment;
  return "unknown";
}
