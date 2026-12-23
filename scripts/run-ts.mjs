#!/usr/bin/env node
// Runs a TypeScript entry file outside pi, using jiti (the same loader pi uses).
// Usage: node scripts/run-ts.mjs <file.ts> [args...]
import { createJiti } from "jiti";
import { resolve } from "node:path";

const target = process.argv[2];
if (!target) {
  console.error("usage: node scripts/run-ts.mjs <file.ts> [args...]");
  process.exit(2);
}

const jiti = createJiti(import.meta.url, { interopDefault: true });
await jiti.import(resolve(target));
