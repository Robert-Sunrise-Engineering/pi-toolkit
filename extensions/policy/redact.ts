/**
 * Secret redaction for ledger entries, command previews and judge state.
 *
 * The judge is a third party in the cloud and the ledger is a long-lived file:
 * every string that reaches either goes through redact() first (PLAN.md §5.4,
 * §5.6a). Redaction is deliberately conservative - a false positive costs a
 * legible preview, a false negative leaks a credential.
 */

const PATTERNS: Array<{ re: RegExp; replace: (m: string, ...g: string[]) => string }> = [
  // Authorization / bearer headers
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replace: (_m, p1) => `${p1}[REDACTED]` },
  {
    re: /((?:authorization|x-api-key|api[_-]?key|apikey)\s*[:=]\s*)[^\s"']+/gi,
    replace: (_m, p1) => `${p1}[REDACTED]`,
  },
  // Flag-style secrets: --password x, --token=x, -p x (only when the flag names a secret)
  {
    re: /((?:--password|--passwd|--token|--secret|--api-key|--access-key|--auth)\s*[= ]\s*)[^\s"']+/gi,
    replace: (_m, p1) => `${p1}[REDACTED]`,
  },
  // key=value / key: value where the key names a secret
  {
    re: /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key)\s*[=:]\s*)["']?[^\s"';&]+/gi,
    replace: (_m, p1) => `${p1}[REDACTED]`,
  },
  // URLs with userinfo: scheme://user:pass@host
  {
    re: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s/]+)@/gi,
    replace: (_m, scheme, user) => `${scheme}${user}:[REDACTED]@`,
  },
  // Connection strings: ...Password=...; / Pwd=...
  {
    re: /((?:password|pwd)\s*=\s*)[^;"']+/gi,
    replace: (_m, p1) => `${p1}[REDACTED]`,
  },
  // PowerShell env references that hold secrets - redact the whole reference
  {
    re: /\$env:[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|APIKEY|API_KEY|ACCESS_KEY)[A-Za-z0-9_]*\s*(?::\s*\S+)?/gi,
    replace: () => "$env:[REDACTED]",
  },
  // Well-known key shapes
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: () => "[REDACTED-AWS-KEY]" },
  {
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => "[REDACTED-GITHUB-TOKEN]",
  },
  { re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replace: () => "[REDACTED-KEY]" },
  // URLs to secret-bearing endpoints with a path segment that looks like a secret
  {
    re: /\b([a-z][a-z0-9+.-]*:\/\/[^\s/]*?)(?:hooks\.slack\.com\/services\/|hooks\.slack\.com\/services)[^\s"']+/gi,
    replace: () => "[REDACTED-URL]",
  },
];

/** Redact secret-looking material from a string. Never throws. */
export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { re, replace } of PATTERNS) {
    // Fresh regex each pass: lastIndex state must not leak between strings.
    const rx = new RegExp(re.source, re.flags);
    out = out.replace(rx, replace as (m: string, ...g: string[]) => string);
  }
  return out;
}

/** Deep-redact a JSON-serializable value: every string in the tree passes redact(). */
export function redactValue<T>(value: T): T {
  if (typeof value === "string") return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactValue(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v);
    }
    return out as unknown as T;
  }
  return value;
}

/** Truncate to `max` chars with an ellipsis marker; redaction runs first. */
export function preview(text: string, max = 240): string {
  const clean = redact(text ?? "");
  return clean.length <= max ? clean : `${clean.slice(0, max)}… [${clean.length - max} more chars]`;
}
