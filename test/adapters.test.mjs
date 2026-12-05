import assert from "node:assert/strict";
import test from "node:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { handleRequest, isOpenRouterHost, setup } from "../src/opencode/server.js";
import { handleProviderRequest, parentSessionKey, sessionKey } from "../src/omp/hook.js";
import { statusText } from "../src/omp/status.js";
import { MODELS_DEV_URL } from "../src/direct.js";
import { formatRanking, rankModel } from "../src/rank.js";
import { CACHE_HEAVY, MODEL, fakeFetch, makeEngine, tempDir } from "./helpers.mjs";

const URL_CHAT = "https://openrouter.ai/api/v1/chat/completions";

function chatRequest(body, url = URL_CHAT) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "999" },
    body: JSON.stringify(body),
  });
}

test("OpenCode: the request body gets the engine's provider order", async () => {
  const { engine, dir } = makeEngine();
  try {
    const event = {
      sessionID: "ses_1",
      model: { providerID: "openrouter" },
      request: chatRequest({
        model: MODEL,
        messages: [],
        tools: [{ type: "function" }],
        provider: { sort: "price", quantizations: ["fp8"] },
      }),
    };
    await handleRequest(engine, event);
    const body = JSON.parse(await event.request.text());
    assert.equal(body.provider.order[0], "cheap/fp8");
    assert.equal(body.provider.sort, undefined);
    assert.deepEqual(body.provider.quantizations, ["fp8"]);
    assert.equal(body.messages.length, 0);
    assert.equal(event.request.headers.get("content-length"), null);
    assert.equal(event.request.headers.get("content-type"), "application/json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode: other providers, GETs and junk bodies pass through", async () => {
  const { engine, dir, fetch } = makeEngine();
  try {
    const other = { model: { providerID: "anthropic" }, request: chatRequest({ model: MODEL }) };
    const original = other.request;
    await handleRequest(engine, other);
    assert.equal(other.request, original);

    const get = { request: new Request(URL_CHAT) };
    const getOriginal = get.request;
    await handleRequest(engine, get);
    assert.equal(get.request, getOriginal);

    const junk = {
      model: { providerID: "openrouter" },
      request: new Request(URL_CHAT, { method: "POST", body: "not json" }),
    };
    const junkOriginal = junk.request;
    await handleRequest(engine, junk);
    assert.equal(junk.request, junkOriginal);
    assert.equal(fetch.state.calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode: host detection without a provider id", () => {
  assert.equal(isOpenRouterHost(URL_CHAT), true);
  assert.equal(isOpenRouterHost("https://eu.openrouter.ai/api"), true);
  assert.equal(isOpenRouterHost("https://openrouter.ai.evil.example/api"), false);
  assert.equal(isOpenRouterHost("not a url"), false);
});

test("omp: the payload gets the provider order and keeps everything else", async () => {
  const { engine, dir } = makeEngine({ harness: "omp" });
  try {
    const payload = { model: MODEL, messages: [1], session_id: "omp-s1" };
    const result = await handleProviderRequest(
      engine,
      { payload },
      { model: { provider: "openrouter" } }
    );
    assert.equal(result.provider.order[0], "cheap/fp8");
    assert.deepEqual(result.messages, [1]);
    assert.equal(payload.provider, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omp: other providers and failures return undefined", async () => {
  const fetch = fakeFetch();
  fetch.state.fail = true;
  const { engine, dir } = makeEngine({ harness: "omp", fetch });
  try {
    assert.equal(
      await handleProviderRequest(engine, { payload: { model: MODEL } }, { model: { provider: "x" } }),
      undefined
    );
    assert.equal(
      await handleProviderRequest(engine, { payload: { model: MODEL } }, { model: { provider: "openrouter" } }),
      undefined
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omp: session identity prefers the payload, then the session manager", () => {
  const throwing = { sessionManager: { getSessionId: () => { throw new Error("gone"); } } };
  assert.equal(sessionKey({ session_id: "a", prompt_cache_key: "b" }, {}), "a");
  assert.equal(sessionKey({ prompt_cache_key: "b" }, {}), "b");
  assert.equal(sessionKey({}, { sessionManager: { getSessionId: () => "c" } }), "c");
  assert.equal(sessionKey({}, { ...throwing, sessionId: () => "d" }), "d");
  assert.equal(sessionKey({}, throwing), null);
});

test("omp status: a known session shows only its own row", () => {
  const config = { label: "via {providerName}", providerNames: {} };
  const now = Date.now();
  const sessions = {
    mine: { provider: "cheap", providerName: "Cheap Inc", harness: "omp", updatedAt: now - 1000 },
    other: { provider: "fast", harness: "omp", updatedAt: now },
  };
  const ctx = (id, provider = "openrouter") => ({
    model: { provider },
    sessionManager: { getSessionId: () => id },
  });
  assert.equal(statusText(ctx("mine"), config, sessions), "via Cheap Inc");
  assert.equal(statusText(ctx("fresh"), config, sessions), "");
  assert.equal(statusText(ctx(null), config, sessions), "via fast");
  assert.equal(statusText(ctx("mine", "anthropic"), config, sessions), "");
});

test("rank explains the ranking with the harness configuration", async () => {
  const dir = tempDir();
  const configFile = join(dir, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify({
      usage: { uncachedInput: 3_000_000, cacheRead: 97_000_000, output: 1_000_000 },
      request: { quantizations: ["fp8"] },
    })
  );
  const previous = process.env.CHEAPROUTE_CONFIG;
  process.env.CHEAPROUTE_CONFIG = configFile;
  try {
    const fetch = fakeFetch();
    const result = await rankModel({ model: MODEL, fetch: fetch.fetch, dir });
    assert.deepEqual(
      result.rows.map((row) => row.tag),
      ["cheap/fp8", "fast/fp8", "pricey/fp8"]
    );
    assert.deepEqual(result.filtered, { "quantization bf16": ["wide"] });
    assert.equal(result.source, "live");
    const text = formatRanking(result);
    assert.match(text, /1\tcheap\/fp8\t\$0\.71\tcredits/);
    assert.match(text, /byok: a cheap key in OpenRouter would bill \$0\.67 instead of \$0\.71 \(-5\.2%\)/);
    assert.match(text, /quantization bf16 \(1\): wide/);

    fetch.state.fail = true;
    const offline = await rankModel({ model: MODEL, fetch: fetch.fetch, dir });
    assert.equal(offline.source, "snapshot");
    assert.equal(offline.rows.length, 3);
  } finally {
    if (previous === undefined) delete process.env.CHEAPROUTE_CONFIG;
    else process.env.CHEAPROUTE_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rank counts BYOK keys and shows direct prices from models.dev", async () => {
  const dir = tempDir();
  const configFile = join(dir, "config.json");
  writeFileSync(
    configFile,
    JSON.stringify({ ...CACHE_HEAVY, byok: ["fast"], request: { quantizations: ["fp8"] } })
  );
  const modelsDev = {
    openrouter: { models: { [MODEL]: { id: MODEL, canonical_model_id: "vendor/model-a" } } },
    vendor: {
      models: {
        "model-a": { id: "model-a", canonical_model_id: "vendor/model-a", cost: { input: 0.06, output: 0.3, cache_read: 0.001 } },
      },
    },
    cheap: {
      models: {
        "Model-A": { id: "Model-A", canonical_model_id: "vendor/model-a", cost: { input: 0.075, output: 0.3 } },
        free: { id: "free", canonical_model_id: "vendor/model-a", cost: { input: 0, output: 0 } },
      },
    },
  };
  const catalogFetch = fakeFetch();
  const fetch = async (url, init) =>
    String(url) === MODELS_DEV_URL
      ? { ok: true, status: 200, json: async () => modelsDev }
      : catalogFetch.fetch(url, init);
  const previous = process.env.CHEAPROUTE_CONFIG;
  process.env.CHEAPROUTE_CONFIG = configFile;
  try {
    const result = await rankModel({ model: MODEL, fetch, dir });
    assert.deepEqual(
      result.rows.map((row) => [row.tag, row.byok]),
      [["fast/fp8", true], ["cheap/fp8", false], ["pricey/fp8", false]]
    );
    assert.equal(result.direct.author.provider, "vendor");
    assert.equal(result.direct.bySlug.cheap.model, "Model-A");
    assert.equal(result.direct.bySlug.fast, undefined);
    const text = formatRanking(result);
    assert.match(text, /1\tfast\/fp8\t\$0\.69\tbyok\t-\t/);
    assert.match(text, /2\tcheap\/fp8\t\$0\.71\tcredits\t\$7\.80\t/);
    assert.match(text, /direct from the author: \$0\.58 at vendor \(model-a, models\.dev\)/);
    assert.match(text, /^byok: a cheap key in OpenRouter would bill \$0\.67 instead of \$0\.71 \(-5\.2%\)$/m);

    const offline = await rankModel({ model: MODEL, fetch, dir, cached: true });
    assert.equal(offline.direct, null);
    assert.match(formatRanking(offline), /direct: models\.dev prices not loaded/);
  } finally {
    if (previous === undefined) delete process.env.CHEAPROUTE_CONFIG;
    else process.env.CHEAPROUTE_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode: disabling the config after setup stops the registered hook", async () => {
  const dir = tempDir();
  const configFile = join(dir, "config.json");
  const previous = process.env.CHEAPROUTE_CONFIG;
  process.env.CHEAPROUTE_CONFIG = configFile;
  try {
    writeFileSync(configFile, JSON.stringify({ ...CACHE_HEAVY, log: false, refreshMinutes: 0 }));
    const hooks = [];
    const ctx = { session: { hook: async (name, fn) => hooks.push(fn) } };
    const { fetch } = fakeFetch();
    await setup(ctx, { dir, fetch });
    const routed = { model: { providerID: "openrouter" }, request: chatRequest({ model: MODEL }) };
    await hooks[0](routed);
    assert.equal(JSON.parse(await routed.request.text()).provider.order[0], "cheap/fp8");

    writeFileSync(configFile, JSON.stringify({ enabled: false }));
    await setup(ctx, { dir, fetch });
    assert.equal(hooks.length, 1);
    const untouched = { model: { providerID: "openrouter" }, request: chatRequest({ model: MODEL }) };
    const original = untouched.request;
    await hooks[0](untouched);
    assert.equal(untouched.request, original);
  } finally {
    if (previous === undefined) delete process.env.CHEAPROUTE_CONFIG;
    else process.env.CHEAPROUTE_CONFIG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omp: side request keys resolve to their parent session", async () => {
  assert.equal(parentSessionKey("0190-abc:side:15e4"), "0190-abc");
  assert.equal(parentSessionKey("0190-abc:side:conversation:x"), "0190-abc");
  assert.equal(parentSessionKey("0190-abc"), null);
  assert.equal(parentSessionKey(":side:x"), null);
  assert.equal(parentSessionKey(null), null);

  const { engine, dir } = makeEngine({ harness: "omp" });
  try {
    const calls = [];
    const spy = { ...engine, route: (args) => (calls.push(args), engine.route(args)), log: engine.log };
    await handleProviderRequest(
      spy,
      { payload: { model: MODEL, prompt_cache_key: "main:side:9" } },
      { model: { provider: "openrouter" } }
    );
    assert.equal(calls[0].sessionID, "main:side:9");
    assert.equal(calls[0].parentSessionID, "main");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
