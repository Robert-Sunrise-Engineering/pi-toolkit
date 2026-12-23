/**
 * Secret redaction (PLAN.md §5.4/§5.6a): mandatory before judge state and
 * ledger writes.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { preview, redact, redactValue } from "../extensions/policy/redact.ts";

describe("redact", () => {
  it("bearer tokens", () => {
    assert.ok(!redact("Authorization: Bearer sk-abc123def456ghi").includes("sk-abc123def456ghi"));
    assert.ok(redact("Bearer abcdef1234567890").includes("[REDACTED]"));
  });

  it("header-style keys", () => {
    const out = redact("x-api-key: SUPERSECRETVALUE");
    assert.ok(!out.includes("SUPERSECRETVALUE"));
  });

  it("flag-style secrets", () => {
    const out = redact("aws sso login --password hunter2");
    assert.ok(!out.includes("hunter2"));
  });

  it("key=value secrets", () => {
    const out = redact('connection: password=p@ssw0rd host=db');
    assert.ok(!out.includes("p@ssw0rd"));
  });

  it("URL userinfo", () => {
    const out = redact("psql postgres://admin:secretpw@db.example.com/main");
    assert.ok(!out.includes("secretpw"));
    assert.ok(out.includes("admin:[REDACTED]@"));
  });

  it("PowerShell secret env references", () => {
    const out = redact("Write-Output $env:AWS_SECRET_ACCESS_KEY");
    assert.ok(!out.includes("AWS_SECRET_ACCESS_KEY"));
  });

  it("AWS access key ids", () => {
    const out = redact("key=AKIAIOSFODNN7EXAMPLE");
    assert.ok(!out.includes("AKIAIOSFODNN7EXAMPLE"));
  });

  it("GitHub tokens", () => {
    const out = redact("ghp_abcdefghijklmnopqrstuvwxyz123456");
    assert.ok(!out.includes("ghp_abcdefghijklmnopqrstuvwxyz123456"));
  });

  it("leaves ordinary commands untouched", () => {
    const cmd = "terraform apply -target module.vpc";
    assert.equal(redact(cmd), cmd);
  });

  it("is idempotent", () => {
    const once = redact("token=abcdef123456");
    assert.equal(redact(once), once);
  });
});

describe("redactValue / preview", () => {
  it("walks nested structures", () => {
    const out = redactValue({ a: ["password=hunter2"], b: { c: "Bearer 1234567890123456" } });
    assert.ok(!JSON.stringify(out).includes("hunter2"));
    assert.ok(!JSON.stringify(out).includes("1234567890123456"));
  });

  it("preview truncates after redacting", () => {
    const long = `password=${"x".repeat(500)}`;
    const p = preview(long, 50);
    assert.ok(p.length < 120);
    assert.ok(!p.includes("x".repeat(100)));
  });
});
