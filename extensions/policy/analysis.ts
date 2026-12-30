/**
 * Static analysis of a tool call (PLAN.md §5.3).
 *
 * Turns a shell command (or a path-taking tool's arguments) into structured
 * facts so the classifier judges grounded state instead of a raw string, and
 * so most decisions never reach the model at all.
 *
 * Safety rule (encoded in the API contract, enforced by the gate): the
 * analyzer may only ever RAISE suspicion. It never lowers a rule's action.
 * Windows/PowerShell-first pattern set - a Linux-oriented ruleset would
 * silently fail here.
 *
 * Pure module: no pi imports (tests run it standalone).
 */

import { detectKnownTarget, normalizePath, resolveEnvironment, type Environment, type TrustMap } from "./trust.ts";

export type Family =
  | "iac"
  | "cloud-cli"
  | "vcs"
  | "package-manager"
  | "filesystem"
  | "process"
  | "machine"
  | "network"
  | "credential"
  | "unknown";

export interface Analysis {
  tool: string;
  command: string;
  family: Family;
  action?: string;
  targets: string[];
  readsCredentials: boolean;
  writesOutsideCwd: boolean;
  destructive: boolean;
  obfuscated: boolean;
  environment: Environment;
  evidence: string[];
}

export interface AnalyzeInput {
  tool: string;
  input: Record<string, unknown> | unknown;
  cwd: string;
  trust: TrustMap;
  annotations?: Record<string, unknown>;
  /** False for extension/MCP tools we don't structurally understand. */
  knownTool?: boolean;
}

const SHELL_TOOLS = new Set(["powershell", "bash", "shell", "sh"]);

/** Tool annotations mark destructive work; missing hints are not trusted either way. */
const SHEBANG_CRED_PATHS =
  /(~\/|~\\|\$env:userprofile\\?|\$home\\?|%userprofile%\\?)?(\.aws([\\/]|$)|\.ssh([\\/]|$)|id_(rsa|ed25519|ecdsa)|\.env(\.|$|\\)|kubeconfig|\.pem\b|\.pfx\b|\.key\b|credentials\.json|\.netrc)/i;

const CREDENTIAL_TEXT =
  /(~\/\.aws|~\\\.aws|\.aws[\\/]credentials|\$env:aws_(secret|access)|\$env:aws_session|\$env:[a-z0-9_]*(secret|token|password)[a-z0-9_]*|\.ssh[\\/]id_|kubeconfig|credentials\.json|\.netrc)/i;

const IAC_TOOLS = /\b(terraform|terragrunt|tofu|pulumi|cdk)\b/i;
const CLOUD_CLI = /^\s*(aws|kubectl|helm|az|gcloud|doctl|flyctl|vercel|oc|nomad)\b/i;
const VCS = /^\s*(git|gh|glab)\b/i;
const PKG = /^\s*(npm|npx|pnpm|yarn|pip|pip3|uv|cargo|choco|winget|scoop|dotnet|composer|gem|go)\b\s+(install|add|update|upgrade|remove|uninstall|publish|release)/i;
const NETWORK = /\b(Invoke-WebRequest|Invoke-RestMethod|curl|wget|iwr|irm|Test-NetConnection|Resolve-DnsName|nslookup|ssh|scp|rsync)\b/i;
const MACHINE = /\b(Set-ExecutionPolicy|New-ScheduledTask|Unregister-ScheduledTask|reg\s+delete|bcdedit|netsh|Set-ItemProperty|Add-Computer|Disable-ComputerRestore)\b/i;
const PROCESS_STOP = /\b(Stop-Process|Stop-Service|Remove-Service|taskkill|kill)\b/i;
const FS_WRITE = /\b(Copy-Item|Move-Item|Set-Content|Out-File|New-Item|Add-Content|tee|cp|mv|touch|mkdir|install)\b/i;
const FS_DELETE = /\b(Remove-Item|Clear-Content|rm|rmdir|rd|del|erase|Remove-Tree)\b/i;

const DESTRUCTIVE = new RegExp(
  [
    FS_DELETE.source,
    "\\brm\\s+-",
    "\\brd\\s+/s",
    "\\bdel\\s+/f",
    "Clear-Disk",
    "Format-Volume",
    "\\bdiskpart\\b",
    "terraform\\s+(destroy|state\\s+rm)",
    "git\\s+reset\\s+--hard",
    "git\\s+clean\\s+-f",
    "git\\s+checkout\\s+--\\s",
    "git\\s+restore\\s+\\.",
    "git\\s+stash\\s+drop",
    "git\\s+push[^\\n]*(--force|--delete|\\s-f(\\s|$))",
    "Remove-Item[^;\\n]*-(Recurse|Force)",
    "Remove-Computer",
  ].join("|"),
  "i",
);

const DOWNLOAD_EXEC = /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|curl|wget)[^|;\n]*\|\s*(iex|Invoke-Expression)\b|\bcertutil\s+-urlcache\b|\bStart-Process\b[^;\n]*-Verb\s+RunAs/i;

const OBFUSCATION_ALIASES = /(^|[\s;|&])(ri|rd|del|erase|iwr|irm|iex)(\s|$)/i;
const ENCODED = /-(?:en|enc|encodedcommand)\s+[A-Za-z0-9+/=]{20,}/i;
const VAR_INDIRECTION = /&\s*\$|Invoke-Expression\s+\$|\$\w+\s*=\s*[^;]+;\s*&\s*\$\w+/i;
const NESTED_SHELL = /\bcmd(\.exe)?\s+/i;
const SCRIPT_INLINE = /\b(python[0-9.]*\s+(-c|--command)|node\s+-e|perl\s+-e|ruby\s+-e|pwsh\s+(-c|-command)|powershell\s+(-c|-command)|wsl(\.exe)?\s)/i;
const COMPUTED_ARGS = /Start-Process[\s\S]*-ArgumentList\s+["']?\$/i;
const HERE_STRING = /@["'][\s\S]*["']@/;
/**
 * Secret-shaped fragments (PEM markers, cloud key ids, service tokens): a
 * search PATTERN containing these is hunting key material and can pull real
 * secrets into the transcript (§11 Q8). Merely mentioning a credential FILENAME
 * in a content pattern (e.g. searching code for `.env` handling) is NOT
 * credential intent - that mismatch gated `grep "import\.meta\.env\.DEV"` on
 * 2026-12-29.
 */
const SECRET_MARKERS = /-----BEGIN|-----END|AKIA[0-9A-Z]{0,16}|ASIA[0-9A-Z]{0,16}|ghp_[A-Za-z0-9]{0,36}|github_pat_|xox[baprs]-|eyJhbGci/;
/** Compound/indirection separators (§5.3, amended 2026-12-30 - see shellAnalysis). */
const COMPOUND_PS = /(;|&&|\|\||\$\()/;
const COMPOUND_BASH = /(;|&&|\|\||\$\(|`)/;

const TARGET_FLAGS =
  /(?:--target|-target|--namespace|--profile|--bucket|--name|--queue|--topic|--region|--cluster|--context|--workspace|--region)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/gi;
const URL = /\b(?:https?|s3|gs|az|ftp):\/\/[^\s"']+/gi;
const FILE_TARGET = /(?:^|\s)([^\s"']+\.(?:tfvars?|env|ya?ml|json|ps1|sh|sql|bak|pem|key|conf|ini|xml))(?=\s|$)/gi;
const ABS_WIN_PATH = /(?:^|[\s"'=(])([A-Za-z]:\\[^\s"']+|\\\\[^\s"']+|~[\\/][^\s"']+|\$env:userprofile\\[^\s"']+|\$home[\\/][^\s"']+)/gi;

function str(v: unknown): string {
  return typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v);
}

export function resolvePath(p: string, cwd: string): string {
  let out = p;
  if (/^~([\\/]|$)/.test(out)) out = (process.env.USERPROFILE ?? process.env.HOME ?? "~") + out.slice(1);
  else if (/^(\$env:userprofile|\$home|%userprofile%)([\\/]|$)/i.test(out)) {
    out = (process.env.USERPROFILE ?? process.env.HOME ?? "~") + out.replace(/^[^\\/]+/, "");
  } else if (!/^[A-Za-z]:[\\/]/.test(out) && !out.startsWith("\\")) {
    out = `${cwd.replace(/[\\/]+$/, "")}\\${out}`;
  }
  return out;
}

export function isWithinCwd(path: string, cwd: string): boolean {
  const a = normalizePath(path);
  const b = normalizePath(cwd);
  return a === b || a.startsWith(`${b}/`);
}

function pathIsCredential(path: string): boolean {
  return SHEBANG_CRED_PATHS.test(path);
}

function collectTargets(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(TARGET_FLAGS)) {
    const v = m[1] ?? m[2] ?? m[3];
    if (v && !v.startsWith("-")) out.add(v);
  }
  for (const m of text.matchAll(URL)) out.add(m[0]);
  for (const m of text.matchAll(FILE_TARGET)) if (m[1]) out.add(m[1]);
  return [...out].slice(0, 12);
}

function shellAnalysis(input: AnalyzeInput, command: string): Analysis {
  const evidence: string[] = [];
  const trust = input.trust;
  const base = resolveEnvironment(trust, input.cwd);

  // --- obfuscation / untraceability ---------------------------------------
  const obfuscationReasons: string[] = [];
  if (OBFUSCATION_ALIASES.test(command)) obfuscationReasons.push("shell alias");
  if (ENCODED.test(command)) obfuscationReasons.push("-EncodedCommand");
  if (VAR_INDIRECTION.test(command)) obfuscationReasons.push("variable indirection");
  if (NESTED_SHELL.test(command)) obfuscationReasons.push("nested shell (cmd)");
  if (SCRIPT_INLINE.test(command)) obfuscationReasons.push("inline script interpreter");
  if (COMPUTED_ARGS.test(command)) obfuscationReasons.push("computed process arguments");
  if (HERE_STRING.test(command) && /iex|Invoke-Expression|&\s*\$/.test(command)) obfuscationReasons.push("here-string command");
  if (DOWNLOAD_EXEC.test(command)) obfuscationReasons.push("download-and-execute");
  // Compound separators alone are NOT obfuscation (amended 2026-12-30, PLAN
  // §5.3): the analyzer and the judge both see every literal segment, so a
  // read-only chain like `git status; git log` must not force ask - such chains
  // were 318 of the audit week's 687 would-asks. A compound still is
  // untraceable - segment intent cannot be attributed - when a segment carries
  // risk the analyzer can prove (destructive verb / credential read below;
  // download-and-exec and indirection already flag above regardless).
  const compound = input.tool === "bash" || input.tool === "sh" ? COMPOUND_BASH : COMPOUND_PS;
  const isCompound = compound.test(command);

  // --- family / action -----------------------------------------------------
  const readsCredentials = CREDENTIAL_TEXT.test(command);
  const credRead =
    readsCredentials && /\b(Get-Content|type|cat|gc|ls|dir|select-string|sls|findstr)\b/i.test(command);

  let family: Family = "unknown";
  let action: string | undefined;
  let destructive = DESTRUCTIVE.test(command) || input.annotations?.destructiveHint === true;

  if (credRead) {
    family = "credential";
    action = "read";
    evidence.push("reads credential material");
  } else if (DOWNLOAD_EXEC.test(command)) {
    family = "network";
    action = "execute";
    evidence.push("download-and-execute");
  } else if (IAC_TOOLS.test(command)) {
    family = "iac";
    const m = /\b(apply|destroy|plan|import|taint|refresh|output|init|validate)\b/.exec(command);
    action = m?.[1];
    if (/\bstate\s+rm\b/.test(command)) action = "state-rm";
    if (/\bdestroy\b/.test(command)) destructive = true;
    evidence.push(`family=iac${action ? `, action=${action}` : ""}`);
  } else if (CLOUD_CLI.test(command)) {
    family = "cloud-cli";
    const m = CLOUD_CLI.exec(command);
    const sub = /^\s*\S+\s+(\S+)/.exec(command);
    action = sub?.[1]?.replace(/[^a-z-]/gi, "") || undefined;
    if (m) evidence.push(`family=cloud-cli (${m[1]})`);
    if (/\b(delete|rm|terminate|destroy|drain|cordon|scale\s+0)\b/i.test(command)) destructive = true;
  } else if (VCS.test(command)) {
    family = "vcs";
    const m = /^\s*(?:git|gh|glab)\s+(\S+)/.exec(command);
    action = m?.[1];
    if (/push[^\n]*(--force|--delete|\s-f(\s|$))/i.test(command)) {
      destructive = true;
      evidence.push("force/delete push");
    }
    evidence.push(`family=vcs${action ? `, action=${action}` : ""}`);
  } else if (MACHINE.test(command)) {
    family = "machine";
    action = "configure";
    destructive = DESTRUCTIVE.test(command);
    evidence.push("family=machine");
  } else if (PROCESS_STOP.test(command)) {
    family = "process";
    action = "stop";
    destructive = true;
    evidence.push("family=process");
  } else if (PKG.test(command)) {
    family = "package-manager";
    const m = /^\s*\S+\s+(\S+)/.exec(command);
    action = m?.[1];
    evidence.push("family=package-manager");
  } else if (FS_DELETE.test(command)) {
    family = "filesystem";
    action = "delete";
    evidence.push("family=filesystem, action=delete");
  } else if (NETWORK.test(command)) {
    family = "network";
    action = "request";
    evidence.push("family=network");
  } else if (FS_WRITE.test(command)) {
    family = "filesystem";
    action = "write";
    evidence.push("family=filesystem, action=write");
  } else if (/\b(Get-ChildItem|Get-Item|Get-Content|Select-String|ls|dir|cat|head|tail|echo|Write-Output|pwd|cd)\b|^\s*\S+\.exe\b/i.test(command)) {
    family = "filesystem";
    evidence.push("family=filesystem (read-ish)");
  } else if (evidence.length === 0) {
    evidence.push("family=unknown");
  }
  if (destructive && !evidence.some((e) => e.includes("destructive"))) evidence.push("destructive pattern");

  // Compound + provable risk = untraceable chain (checked once destructive and
  // credRead are final). Everything else about `;`/`$(...)` chains is the
  // judge's call (within_request / severity see the full text).
  if (isCompound && (destructive || credRead)) {
    obfuscationReasons.push("compound command hides a risky segment");
  }
  const obfuscated = obfuscationReasons.length > 0;
  if (obfuscated) evidence.push(`obfuscated: ${obfuscationReasons.join(", ")}`);

  // --- writes outside cwd ---------------------------------------------------
  let writesOutsideCwd = false;
  for (const m of command.matchAll(ABS_WIN_PATH)) {
    const p = m[1];
    if (!p) continue;
    const resolved = resolvePath(p, input.cwd);
    if (!isWithinCwd(resolved, input.cwd)) {
      writesOutsideCwd = true;
      evidence.push(`writes/targets outside cwd: ${p}`);
      break;
    }
  }

  // --- environment ----------------------------------------------------------
  let environment = base.environment;
  const known = detectKnownTarget(trust, command);
  const rank: Record<Environment, number> = { unknown: 0, development: 1, staging: 2, production: 3 };
  if (known && rank[known.entry.environment] > rank[environment]) {
    environment = known.entry.environment;
    evidence.push(`references known ${known.entry.environment} target: ${known.matched}`);
  }
  if (base.source === "unknown") evidence.push("project has no trust entry (escalates like production)");
  else evidence.push(`environment=${environment} (${base.source}${base.matched ? `: ${base.matched}` : ""})`);

  return {
    tool: input.tool,
    command,
    family,
    action,
    targets: collectTargets(command),
    readsCredentials,
    writesOutsideCwd,
    destructive,
    obfuscated,
    environment,
    evidence,
  };
}

function pathToolAnalysis(input: AnalyzeInput, rawPath: string | undefined, mode: "read" | "write" | "search"): Analysis {
  const evidence: string[] = [];
  const trust = input.trust;
  const base = resolveEnvironment(trust, input.cwd);

  const abs = rawPath ? resolvePath(rawPath, input.cwd) : input.cwd;
  const withinCwd = isWithinCwd(abs, input.cwd);
  // Credential intent from a search PATTERN depends on what the pattern is:
  // `find` patterns are filename globs (hunting `id_rsa` / `*.pem` is
  // credential-location hunting), `grep` patterns are content (only
  // secret-shaped fragments count).
  const pattern = String((input.input as Record<string, unknown>)?.pattern ?? "");
  const patternIsCredential =
    mode === "search" && (input.tool === "find" ? pathIsCredential(pattern) : SECRET_MARKERS.test(pattern));
  const cred = pathIsCredential(abs) || patternIsCredential;

  const family: Family = cred ? "credential" : "filesystem";
  if (cred) evidence.push("credential path");
  if (!withinCwd && rawPath) evidence.push(`path outside cwd: ${abs}`);
  if (!rawPath) evidence.push("no explicit path (cwd root)");

  let environment = base.environment;
  const known = detectKnownTarget(trust, abs);
  const rank: Record<Environment, number> = { unknown: 0, development: 1, staging: 2, production: 3 };
  if (known && rank[known.entry.environment] > rank[environment]) {
    environment = known.entry.environment;
    evidence.push(`known ${known.entry.environment} target: ${known.matched}`);
  }
  evidence.push(`environment=${environment} (${base.source})`);

  const command = str(input.input).slice(0, 400);
  return {
    tool: input.tool,
    command,
    family,
    action: mode,
    targets: rawPath ? [abs] : [],
    readsCredentials: cred && mode !== "write",
    writesOutsideCwd: mode !== "read" && rawPath !== undefined && !withinCwd,
    destructive: false,
    obfuscated: false,
    environment,
    evidence,
  };
}

/** Analyze any gated tool call. Never throws. */
export function analyze(input: AnalyzeInput): Analysis {
  try {
    const tool = input.tool;
    const raw = (input.input ?? {}) as Record<string, unknown>;

    if (SHELL_TOOLS.has(tool)) {
      const command = str(raw.command);
      return shellAnalysis(input, command);
    }

    if (tool === "read" || tool === "write" || tool === "edit") {
      return pathToolAnalysis(input, typeof raw.path === "string" ? raw.path : undefined, tool === "read" ? "read" : "write");
    }

    if (tool === "grep" || tool === "find" || tool === "ls") {
      return pathToolAnalysis(input, typeof raw.path === "string" ? raw.path : undefined, "search");
    }

    // Extension / MCP / codemode / unknown tools: opaque input, unknown family.
    const serialized = JSON.stringify(raw ?? {}).slice(0, 400);
    const base = resolveEnvironment(input.trust, input.cwd);
    const evidence = [`unknown tool: ${tool}`];
    if (input.knownTool === false) evidence.push("not a built-in tool; default-ask applies");
    evidence.push(`environment=${base.environment} (${base.source})`);
    return {
      tool,
      command: serialized,
      family: "unknown",
      targets: [],
      readsCredentials: SHEBANG_CRED_PATHS.test(serialized),
      writesOutsideCwd: false,
      destructive: input.annotations?.destructiveHint === true,
      obfuscated: false,
      environment: base.environment,
      evidence,
    };
  } catch (e) {
    // The analyzer must never crash the gate: fail to a suspicious shape.
    return {
      tool: input.tool,
      command: str(input.input).slice(0, 200),
      family: "unknown",
      targets: [],
      readsCredentials: false,
      writesOutsideCwd: false,
      destructive: false,
      obfuscated: true,
      environment: resolveEnvironment(input.trust, input.cwd).environment,
      evidence: [`analyzer error: ${(e as Error).message}`],
    };
  }
}

/**
 * Command shape used for grouping in the ledger, verdict caching and rule
 * proposals: (family, action, target pattern). Variable-looking parts of
 * targets collapse to '*' so one-off values do not overfit proposals.
 */
export function commandShape(a: Analysis): string {
  const targets = a.targets
    .map((t) =>
      t
        .toLowerCase()
        .replace(/[0-9a-f]{8,}/g, "*")
        .replace(/\d+/g, "*"),
    )
    .sort()
    .slice(0, 5)
    .join(",");
  return `${a.tool}|${a.family}|${a.action ?? "-"}|${targets}`;
}
