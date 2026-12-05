#!/usr/bin/env node
/**
 * Record the JavaScript engine's decisions for the shared parity cases.
 *   node scripts/parity.mjs          check that the fixture is current
 *   node scripts/parity.mjs --write  rewrite test/fixtures/parity.json
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { cases } from "../test/parity-cases.mjs";
import { runCase } from "../test/parity-runner.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "test", "fixtures", "parity.json");

const recorded = [];
for (const entry of cases) {
  recorded.push({ ...entry, expect: await runCase(entry) });
}
const text = `${JSON.stringify({ version: 1, cases: recorded }, null, 1)}\n`;

if (process.argv.includes("--write")) {
  mkdirSync(dirname(FIXTURE), { recursive: true });
  writeFileSync(FIXTURE, text);
  console.log(`parity: wrote ${recorded.length} cases to ${FIXTURE}`);
} else {
  let current = "";
  try {
    current = readFileSync(FIXTURE, "utf8");
  } catch {
    /* missing fixture */
  }
  if (current !== text) {
    console.error("parity: test/fixtures/parity.json is stale; run node scripts/parity.mjs --write");
    process.exit(1);
  }
  console.log(`parity ok: ${recorded.length} cases`);
}
