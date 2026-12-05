import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { harnessView } from "../src/config.js";
import { createEngine } from "../src/engine.js";
import { setup } from "../src/opencode/server.js";
import cheaprouteHook, { handleProviderRequest } from "../src/omp/hook.js";
import { readPins, readSnapshot, readStatus } from "../src/state.js";
import { clock, fakeFetch, tempDir } from "./helpers.mjs";

const MODEL = "moonshotai/kimi-k2.6";
const ALIAS = "kimi-k2.6";
const URL_CHAT = "https://api.nano-gpt.com/api/v1/chat/completions";

function provider(id, input, overrides = {}) {
  return {
    provider: id,
    displayName: `${id} Labs`,
    available: true,
    quantization: "fp8",
    pricing: { inputPer1kTokens: input, outputPer1kTokens: 0.002 },
    features: { toolCalling: true, promptCaching: true },
    ...overrides,
  };
}

function fixture(t, raw = {}, harness = "opencode") {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const time = clock();
  const urls = [];
  const state = {
    canonicalId: MODEL,
    supportsProviderSelection: true,
    providers: [provider("First", 0.002), provider("second", 0.003)],
  };
  const fetch = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => state };
  };
  const config = (patch) => harnessView({ nanoGPT: true, log: false, ...raw, ...patch }, harness);
  const create = (override) => createEngine({
    harness, backend: "nanogpt", dir, fetch, now: time.now, config: config(), ...override,
  });
  return { dir, time, urls, state, config, fetch, create };
}

function chatRequest(body, url = URL_CHAT, headers = {}) {
  return new Request(url, { method: "POST", body: JSON.stringify(body), headers });
}

function configFile(t, dir) {
  const path = join(dir, "config.json");
  const original = process.env.CHEAPROUTE_CONFIG;
  process.env.CHEAPROUTE_CONFIG = path;
  t.after(() => {
    if (original === undefined) delete process.env.CHEAPROUTE_CONFIG;
    else process.env.CHEAPROUTE_CONFIG = original;
  });
  return (config) => writeFileSync(path, JSON.stringify({ log: false, refreshMinutes: 0, ...config }));
}

test("NanoGPT ranks valid billed rates per token; cache and tool claims must be explicit", async (t) => {
  const { create, state, urls } = fixture(t, {
    byok: ["plain"], openrouterFee: 10,
    usage: { uncachedInput: 1000, cacheRead: 9000, output: 1000 },
  });
  const effective = {
    currency: "USD", unit: "per_1k_tokens",
    effective_price: {
      inputPer1kTokens: 0.004, outputPer1kTokens: 0.002, cacheReadInputPer1kTokens: 0.0004,
    },
  };
  state.providers = [
    provider("plain", 0.002),
    provider("Discounted", 0.1, { effectivePricing: effective }),
    provider("down", 0, { available: false }),
    provider("unpriced", 0, { pricing: {} }),
    provider("currency", 0, { effectivePricing: { ...effective, currency: "EUR" } }),
    provider("unit", 0, { effectivePricing: { ...effective, unit: "per_token" } }),
    provider("missing-effective", 0, { effectivePricing: { ...effective, effective_price: null } }),
    provider("negative", -0.01),
    provider("invalid-cache", 0, {
      pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0, cacheReadInputPer1kTokens: -1 },
    }),
    provider("undocumented-tools", 0, { features: { promptCaching: true } }),
    provider("undocumented-cache", 0, { features: { toolCalling: true } }),
  ];
  const engine = create();
  const decision = await engine.route({ model: MODEL, hasTools: true });
  assert.deepEqual(urls, ["https://api.nano-gpt.com/api/models/moonshotai%2Fkimi-k2.6/providers"]);
  assert.deepEqual(decision.provider, { order: ["Discounted", "plain"], only: ["Discounted", "plain"] });
  assert.equal(decision.selected.prompt, 0.004 / 1000);
  assert.equal(decision.selected.cacheRead, 0.0004 / 1000);
  assert.equal(decision.selected.score, decision.selected.cost);
  assert.equal(decision.selected.byok, false);
  state.providers = [provider("plain", 0.002)];
  const alias = await engine.route({ model: ALIAS, hasTools: true });
  assert.equal(urls[1], "https://api.nano-gpt.com/api/models/kimi-k2.6/providers");
  assert.equal(alias.selected.cacheRead, alias.selected.prompt);
});

test("NanoGPT never rewrites an explicit override or an unsupported configured constraint", async (t) => {
  const { create, config, urls } = fixture(t);
  const engine = create();
  for (const model of ["../test", "x/y/z", "x%2fy", `${MODEL}:cheap`, `${ALIAS}:deepinfra`]) {
    assert.equal(await engine.route({ model }), null);
  }
  for (const provider of ["deepinfra", "", { allow_fallbacks: false, order: ["deepinfra"] }, { zdr: true }, { sort: "price" }]) {
    assert.equal(await engine.route({ model: MODEL, provider }), null);
  }
  for (const patch of [
    { nanoGPT: false }, { minUptime: 99 }, { request: { dataCollection: "deny" } },
    { request: { quantizations: ["awq"] } }, { request: { maxPrice: { prompt: -1 } } },
  ]) {
    engine.setConfig(config(patch));
    assert.equal(await engine.route({ model: MODEL }), null);
  }
  assert.deepEqual(urls, []);
});

test("NanoGPT keeps the shortlist inside configured prices, quantization and output budget", async (t) => {
  const { create, state } = fixture(t, {
    request: { maxPrice: { prompt: 3 }, quantizations: ["fp8"], allowFallbacks: false },
    exclude: ["excluded"],
  });
  state.providers = [
    provider("short", 0, { maxOutputTokens: 1000 }),
    provider("excluded", 0),
    provider("bf16", 0, { quantization: "bf16" }),
    provider("expensive", 0.004),
    provider("eligible", 0.003, { maxOutputTokens: 2000 }),
  ];
  const decision = await create().route({ model: MODEL, hasTools: true, outputBudget: 2000 });
  assert.deepEqual(decision.provider, {
    order: ["eligible"], only: ["eligible"], max_price: { prompt: 3 },
    quantizations: ["fp8"], allow_fallbacks: false,
  });
});

test("Backends do not share catalogs, pins or status for the same model and session", async (t) => {
  const { create, config, dir, state, time } = fixture(t);
  const openrouter = createEngine({
    harness: "opencode", config: config(), dir, now: time.now, fetch: fakeFetch().fetch,
  });
  const req = { model: MODEL, sessionID: "shared" };
  const or = await openrouter.route(req);
  const nano = await create().route(req);
  assert.equal(nano.order[0], "First");
  assert.equal(readSnapshot(dir).models[MODEL].endpoints[0].tag, "cheap/fp8");
  const child = join(dir, "nanogpt");
  assert.equal(readSnapshot(child).models[MODEL].endpoints[0].tag, "First");
  for (const [path, decision] of [[dir, or], [child, nano]]) {
    assert.equal(readPins(path).pins[`shared|${MODEL}`].provider, decision.selected.slug);
    assert.equal(readStatus(path).sessions.shared.endpoint, decision.order[0]);
  }
  state.providers = [provider("First", 0.002), provider("second", 0)];
  const restarted = create();
  await restarted.refresh(MODEL);
  const pinned = await restarted.route(req);
  assert.equal(pinned.best.slug, "second");
  assert.equal(pinned.selected.slug, "first");
});

test("Authoritative unsupported NanoGPT catalogs replace previous selectable routes", async (t) => {
  const { create, state, time } = fixture(t);
  const engine = create();
  for (const unsupported of [{ supportsProviderSelection: false }, { providers: [] }]) {
    Object.assign(state, { supportsProviderSelection: true, providers: [provider("previous", 0.002)] });
    time.advance(60_000);
    await engine.refresh(MODEL);
    assert.equal((await engine.route({ model: MODEL })).order[0], "previous");
    Object.assign(state, unsupported);
    time.advance(60_000);
    await engine.refresh(MODEL);
    const restarted = create({ fetch: () => { throw new Error("offline"); } });
    assert.equal(await engine.route({ model: MODEL }), null);
    assert.equal(await restarted.route({ model: MODEL }), null);
  }
});

test("OpenCode routes only on a real NanoGPT chat endpoint after opting in", async (t) => {
  const { dir, fetch, time, urls } = fixture(t);
  const writeConfig = configFile(t, dir);
  const hooks = [];
  const ctx = { session: { hook: async (name, fn) => hooks.push(fn) } };
  const options = { dir, fetch, now: time.now };
  const event = { model: { providerID: "nano-gpt" }, request: chatRequest({ model: ALIAS, messages: [] }) };
  const original = event.request;
  writeConfig({});
  await setup(ctx, options);
  await hooks[0](event);
  assert.equal(event.request, original);
  assert.deepEqual(urls, []);

  writeConfig({ nanoGPT: true });
  await setup(ctx, options);
  for (const request of [
    chatRequest({ model: ALIAS }, "https://api.nano-gpt.com.evil.example/api/v1/chat/completions"),
    chatRequest({ model: ALIAS }, "https://api.nano-gpt.com/api/v1/embeddings"),
    chatRequest({ model: ALIAS }, URL_CHAT, { "X-PROVIDER": "picked" }),
    chatRequest({ model: ALIAS, provider: "picked" }),
    chatRequest({ model: ALIAS, provider: { zdr: true } }),
    chatRequest({ model: ALIAS, caching: true }),
    chatRequest({ model: ALIAS, stickyProvider: true }),
    chatRequest({ model: `${ALIAS}:fast` }),
  ]) {
    const untouched = { ...event, request };
    await hooks[0](untouched);
    assert.equal(untouched.request, request);
  }
  assert.deepEqual(urls, []);
  await hooks[0](event);
  assert.deepEqual(await event.request.json(), {
    model: ALIAS, messages: [], provider: { order: ["First", "second"], only: ["First", "second"] },
  });
  writeConfig({ nanoGPT: false });
  await setup(ctx, options);
  const disabled = { ...event, request: original };
  await hooks[0](disabled);
  assert.equal(disabled.request, original);
});

test("omp honors NanoGPT's transport and configured header overrides", async (t) => {
  const { dir, fetch, time, urls, create } = fixture(t, {}, "omp");
  configFile(t, dir)({ nanoGPT: true });
  let hook;
  cheaprouteHook({ on: (_name, fn) => { hook = fn; } }, { dir, fetch, now: time.now });
  const payload = { model: ALIAS, messages: [], session_id: "omp" };
  const model = { provider: "nanogpt", api: "openai-completions", baseUrl: "https://nano-gpt.com/api/v1" };
  for (const patch of [
    { baseUrl: "https://nano-gpt.com.example/api/v1" },
    { api: "openai-embeddings" },
    { headers: { "x-Provider": "picked" } },
  ]) {
    assert.equal(await hook({ payload }, { model: { ...model, ...patch } }), undefined);
  }
  assert.deepEqual(urls, []);
  assert.deepEqual(await hook({ payload }, { model }), {
    ...payload, provider: { order: ["First", "second"], only: ["First", "second"] },
  });
  assert.equal(payload.provider, undefined);
  assert.equal(await handleProviderRequest(create(), { payload: { ...payload, models: [MODEL] } }, { model }), undefined);
});
