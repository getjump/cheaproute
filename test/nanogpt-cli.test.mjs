import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { formatRanking, rankModel } from "../src/rank.js";
import { statusText } from "../src/omp/status.js";
import { backendStateDir } from "../src/paths.js";
import { saveStatus } from "../src/state.js";
import { MODEL, tempDir } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../bin/cheaproute.js", import.meta.url));

test("preview and cached CLI use NanoGPT's marked-up rates, not OpenRouter credits or direct prices", async (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ openrouterFee: 0.9, byok: ["cheap"], usage: { uncachedInput: 1000, cacheRead: 2000, output: 1000 } }));
  const prior = process.env.CHEAPROUTE_CONFIG;
  process.env.CHEAPROUTE_CONFIG = config;
  t.after(() => { if (prior === undefined) delete process.env.CHEAPROUTE_CONFIG; else process.env.CHEAPROUTE_CONFIG = prior; });
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => ({ canonicalId: MODEL, supportsProviderSelection: true, providers: [{
      provider: "cheap", available: true, features: { toolCalling: true, promptCaching: true },
      pricing: { inputPer1kTokens: 0.02, cacheReadInputPer1kTokens: 0.005, outputPer1kTokens: 0.04 },
    }] }) };
  };
  const ranking = await rankModel({ model: MODEL, backend: "nanogpt", fetch, dir });
  assert.deepEqual(calls, [`https://api.nano-gpt.com/api/models/${encodeURIComponent(MODEL)}/providers`]);
  assert.equal(ranking.rows[0].byok, false);
  assert.ok(Math.abs(ranking.rows[0].score - 0.07) < 1e-12);
  assert.doesNotMatch(formatRanking(ranking), /BYOK|models\.dev|credits/i);
  const args = [cli, "rank", MODEL, "--backend", "nanogpt", "--cached", "--json"];
  const cached = JSON.parse(execFileSync(process.execPath, args, { env: { ...process.env, CHEAPROUTE_STATE: dir } }));
  assert.equal(cached.source, "snapshot");
  assert.deepEqual(cached.rows, ranking.rows);
  assert.equal((await rankModel({ model: MODEL, dir, cached: true })).error, "no cached catalog; run without --cached");
});

test("same session ID on two backends shows each backend's own preferred provider", (t) => {
  const root = tempDir();
  const previous = process.env.CHEAPROUTE_STATE;
  process.env.CHEAPROUTE_STATE = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CHEAPROUTE_STATE; else process.env.CHEAPROUTE_STATE = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const label = (provider, nanoGPT) => statusText({ model: { provider }, sessionManager: { getSessionId: () => "same" } }, { nanoGPT });
  for (const [backend, provider] of [["openrouter", "first"], ["nanogpt", "second"]]) {
    saveStatus(backendStateDir(backend), { same: { provider, model: MODEL, harness: "omp", updatedAt: Date.now() } });
  }
  assert.equal(label("openrouter", true), "via first");
  assert.equal(label("nanogpt", true), "via second");
  assert.equal(label("nanogpt", false), "");
  const rows = JSON.parse(execFileSync(process.execPath, [cli, "status", "--json"]));
  assert.deepEqual(rows.map((r) => [r.backend ?? "openrouter", r.provider]).sort(), [["nanogpt", "second"], ["openrouter", "first"]]);
});
