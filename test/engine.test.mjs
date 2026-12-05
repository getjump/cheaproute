import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readPins, readSnapshot, readStatus } from "../src/state.js";
import {
  CACHE_HEAVY,
  MODEL,
  catalog,
  clock,
  endpoint,
  fakeFetch,
  makeEngine,
  tempDir,
} from "./helpers.mjs";

const MINUTE = 60_000;

test("a new session pins the cheapest endpoint and records its status", async () => {
  const { engine, dir } = makeEngine();
  try {
    const decision = await engine.route({ model: MODEL, sessionID: "s1", hasTools: true });
    assert.deepEqual(decision.order, ["cheap/fp8", "fast/fp8", "wide/bf16", "pricey/fp8"]);
    assert.equal(decision.provider.order[0], "cheap/fp8");
    assert.equal(decision.pinned, true);

    const pin = readPins(dir, "opencode").pins[`s1|${MODEL}`];
    assert.equal(pin.provider, "cheap");
    assert.equal(pin.endpoint, "cheap/fp8");

    const row = readStatus(dir).sessions.s1;
    assert.equal(row.provider, "cheap");
    assert.equal(row.providerName, "CHEAP");
    assert.equal(row.endpoint, "cheap/fp8");
    assert.equal(row.harness, "opencode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pinned session keeps its endpoint when a refresh makes another cheaper", async () => {
  const fetch = fakeFetch();
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time });
  try {
    await engine.route({ model: MODEL, sessionID: "s1" });
    fetch.state.endpoints = catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } });
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);

    const kept = await engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(kept.selected.slug, "cheap");
    assert.equal(kept.best.slug, "fast");

    const fresh = await engine.route({ model: MODEL, sessionID: "s2" });
    assert.equal(fresh.selected.slug, "fast");
    assert.match(readFileSync(join(dir, "router.log"), "utf8"), /pin kept s1 .* \(cache protected\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pinned endpoint that becomes ineligible forces a new pin", async () => {
  const fetch = fakeFetch();
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time });
  try {
    await engine.route({ model: MODEL, sessionID: "s1" });
    fetch.state.endpoints = catalog({ cheap: { status: -1 } });
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);

    const forced = await engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(forced.selected.slug, "fast");
    assert.equal(readPins(dir, "opencode").pins[`s1|${MODEL}`].provider, "fast");
    assert.match(
      readFileSync(join(dir, "router.log"), "utf8"),
      /pin forced s1 .* cheap -> fast \| pinned provider not eligible/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an idle pin expires and the session takes the current best", async () => {
  const fetch = fakeFetch();
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time });
  try {
    await engine.route({ model: MODEL, sessionID: "s1" });
    fetch.state.endpoints = catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } });
    time.advance(61 * MINUTE);
    await engine.refresh(MODEL);

    const next = await engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(next.selected.slug, "fast");
    assert.match(readFileSync(join(dir, "router.log"), "utf8"), /pin expired s1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("request preferences win and are reflected in the ranking", async () => {
  const raw = {
    ...CACHE_HEAVY,
    request: { quantizations: ["fp8"], dataCollection: "deny", allowFallbacks: false },
  };
  const { engine, dir } = makeEngine({ raw });
  try {
    const fromConfig = await engine.route({ model: MODEL, sessionID: "a" });
    assert.ok(!fromConfig.order.includes("wide/bf16"));
    assert.deepEqual(fromConfig.provider.quantizations, ["fp8"]);
    assert.equal(fromConfig.provider.data_collection, "deny");
    assert.equal(fromConfig.provider.allow_fallbacks, false);

    const fromRequest = await engine.route({
      model: MODEL,
      sessionID: "b",
      provider: {
        quantizations: ["bf16"],
        data_collection: "allow",
        allow_fallbacks: true,
        sort: "price",
        order: ["pricey"],
      },
    });
    assert.deepEqual(fromRequest.order, ["wide/bf16"]);
    assert.deepEqual(fromRequest.provider.quantizations, ["bf16"]);
    assert.equal(fromRequest.provider.data_collection, "allow");
    assert.equal(fromRequest.provider.allow_fallbacks, true);
    assert.equal(fromRequest.provider.sort, undefined);

    const restricted = await engine.route({
      model: MODEL,
      sessionID: "c",
      provider: { only: ["fast", "pricey"], ignore: ["fast/fp8"] },
    });
    assert.deepEqual(restricted.order, ["pricey/fp8"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usageByModel changes the ranking for that model only", async () => {
  const raw = {
    ...CACHE_HEAVY,
    usageByModel: {
      [MODEL]: { uncachedInput: 50_000_000, cacheRead: 50_000_000 },
    },
  };
  const { engine, dir } = makeEngine({ raw });
  try {
    const decision = await engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(decision.selected.slug, "fast");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a catalog failure leaves the request untouched and is logged", async () => {
  const fetch = fakeFetch();
  fetch.state.fail = true;
  const { engine, dir } = makeEngine({ fetch });
  try {
    assert.equal(await engine.route({ model: MODEL, sessionID: "s1" }), null);
    assert.match(readFileSync(join(dir, "router.log"), "utf8"), /refresh-failed .* network down/);
    assert.equal(existsSync(join(dir, "pins.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no eligible endpoint leaves the request untouched", async () => {
  const raw = { ...CACHE_HEAVY, request: { quantizations: ["fp4"] } };
  const { engine, dir } = makeEngine({ raw });
  try {
    assert.equal(await engine.route({ model: MODEL, sessionID: "s1" }), null);
    assert.match(readFileSync(join(dir, "router.log"), "utf8"), /no-eligible/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a second process reuses the shared catalog instead of fetching", async () => {
  const dir = tempDir();
  const time = clock();
  try {
    const first = makeEngine({ dir, time });
    await first.engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(first.fetch.state.calls, 1);

    const second = makeEngine({ dir, time, harness: "omp" });
    const decision = await second.engine.route({ model: MODEL, sessionID: "o1" });
    assert.equal(decision.selected.slug, "cheap");
    assert.equal(second.fetch.state.calls, 0);
    assert.ok(readSnapshot(dir).models[MODEL]);
    assert.equal(readPins(dir, "omp").pins[`o1|${MODEL}`].provider, "cheap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pin written by one process is honored by the next", async () => {
  const dir = tempDir();
  const time = clock();
  try {
    const first = makeEngine({ dir, time });
    await first.engine.route({ model: MODEL, sessionID: "s1" });

    const changed = fakeFetch(catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } }));
    time.advance(31 * MINUTE);
    const second = makeEngine({ dir, time, fetch: changed });
    await second.engine.refresh(MODEL);
    const decision = await second.engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(decision.selected.slug, "cheap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent first requests fetch the catalog once", async () => {
  const { engine, dir, fetch } = makeEngine();
  try {
    await Promise.all([
      engine.route({ model: MODEL, sessionID: "a" }),
      engine.route({ model: MODEL, sessionID: "b" }),
      engine.route({ model: MODEL, sessionID: "c" }),
    ]);
    assert.equal(fetch.state.calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requests without a session use hysteresis instead of a pin", async () => {
  const fetch = fakeFetch();
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time });
  try {
    const first = await engine.route({ model: MODEL });
    assert.equal(first.selected.slug, "cheap");
    assert.equal(first.pinned, false);
    assert.deepEqual(readPins(dir, "opencode").pins, {});
    assert.ok(readStatus(dir).sessions["opencode:process"]);

    // fast becomes about 4% cheaper: inside the 5% hysteresis, the choice stays.
    fetch.state.endpoints = catalog({ fast: { prompt: 0.05, cacheRead: 0.002 } });
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);
    const second = await engine.route({ model: MODEL });
    assert.equal(second.best.slug, "fast");
    assert.equal(second.selected.slug, "cheap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the model allowlist and a disabled config skip routing", async () => {
  const listed = makeEngine({ raw: { ...CACHE_HEAVY, models: ["other/model"] } });
  const disabled = makeEngine({ raw: { ...CACHE_HEAVY, enabled: false } });
  try {
    assert.equal(await listed.engine.route({ model: MODEL, sessionID: "s" }), null);
    assert.equal(listed.fetch.state.calls, 0);
    assert.equal(await disabled.engine.route({ model: MODEL, sessionID: "s" }), null);
    assert.equal(await listed.engine.route({ model: "no-slash", sessionID: "s" }), null);
  } finally {
    rmSync(listed.dir, { recursive: true, force: true });
    rmSync(disabled.dir, { recursive: true, force: true });
  }
});

test("log: false writes no log file", async () => {
  const { engine, dir } = makeEngine({ raw: { ...CACHE_HEAVY, log: false } });
  try {
    await engine.route({ model: MODEL, sessionID: "s1" });
    assert.equal(existsSync(join(dir, "router.log")), false);
    assert.ok(existsSync(join(dir, "status.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the snapshot keeps only the fields the ranking reads", async () => {
  const full = catalog().map((entry) => ({
    ...entry,
    name: "noise",
    latency_last_30m: { p50: 1 },
    pricing: { ...entry.pricing, discount: 0.5, overrides: [{ x: 1 }] },
  }));
  const { engine, dir } = makeEngine({ fetch: fakeFetch(full) });
  try {
    await engine.route({ model: MODEL, sessionID: "s1" });
    const stored = readSnapshot(dir).models[MODEL].endpoints[0];
    assert.equal(stored.name, undefined);
    assert.equal(stored.latency_last_30m, undefined);
    assert.equal(stored.pricing.discount, undefined);
    assert.equal(stored.tag, "cheap/fp8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pins written by 0.1 (no endpoint tag) are honored", async () => {
  const dir = tempDir();
  const time = clock();
  try {
    writeFileSync(
      join(dir, "pins.json"),
      JSON.stringify({
        version: 1,
        pins: {
          [`old|${MODEL}`]: {
            provider: "fast",
            createdAt: time.now() - 1000,
            lastSeenAt: time.now() - 1000,
            score: 1,
          },
        },
      })
    );
    const { engine } = makeEngine({ dir, time });
    const decision = await engine.route({ model: MODEL, sessionID: "old" });
    assert.equal(decision.selected.slug, "fast");
    assert.equal(decision.order[0], "fast/fp8");
    assert.equal(decision.best.slug, "cheap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed catalog fetch is not retried on every request", async () => {
  const fetch = fakeFetch();
  fetch.state.fail = true;
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time });
  try {
    for (let index = 0; index < 4; index += 1) {
      assert.equal(await engine.route({ model: MODEL, sessionID: "s" }), null);
    }
    assert.equal(fetch.state.calls, 1);
    fetch.state.fail = false;
    time.advance(3 * MINUTE);
    assert.equal((await engine.route({ model: MODEL, sessionID: "s" })).selected.slug, "cheap");
    assert.equal(fetch.state.calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a long-stale snapshot is refreshed before a new session is pinned", async () => {
  const dir = tempDir();
  const time = clock();
  try {
    const first = makeEngine({ dir, time });
    await first.engine.route({ model: MODEL, sessionID: "s1" });

    time.advance(7 * 24 * 60 * MINUTE);
    const changed = fakeFetch(catalog({ cheap: { prompt: 0.5, cacheRead: 0.05 } }));
    const second = makeEngine({ dir, time, fetch: changed });
    const decision = await second.engine.route({ model: MODEL, sessionID: "s2" });
    assert.equal(changed.state.calls, 1);
    assert.equal(decision.selected.slug, "fast");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pin keeps its exact variant when another variant becomes cheaper", async () => {
  const variants = (fp4Prompt) => [
    endpoint({ slug: "x", quant: "fp8", prompt: 0.05, cacheRead: 0.001 }),
    endpoint({ slug: "x", quant: "fp4", prompt: fp4Prompt, cacheRead: 0.001 }),
    endpoint({ slug: "y", prompt: 0.2, cacheRead: 0.01 }),
  ];
  const fetch = fakeFetch(variants(0.09));
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time });
  try {
    assert.equal((await engine.route({ model: MODEL, sessionID: "s" })).order[0], "x/fp8");
    fetch.state.endpoints = variants(0.01);
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);
    assert.equal((await engine.route({ model: MODEL, sessionID: "s" })).order[0], "x/fp8");
    assert.equal((await engine.route({ model: MODEL, sessionID: "new" })).order[0], "x/fp4");

    fetch.state.endpoints = variants(0.01).filter((entry) => entry.tag !== "x/fp8");
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);
    assert.equal((await engine.route({ model: MODEL, sessionID: "s" })).order[0], "x/fp4");
    assert.match(readFileSync(join(dir, "router.log"), "utf8"), /pin variant s .* x\/fp8 -> x\/fp4/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool-less first request does not pin an endpoint without tools", async () => {
  const fetch = fakeFetch(catalog({ cheap: { tools: false } }));
  const { engine, dir } = makeEngine({ fetch });
  try {
    const first = await engine.route({ model: MODEL, sessionID: "s", hasTools: false });
    assert.equal(first.selected.slug, "fast");
    const second = await engine.route({ model: MODEL, sessionID: "s", hasTools: true });
    assert.equal(second.selected.slug, "fast");
    assert.doesNotMatch(readFileSync(join(dir, "router.log"), "utf8"), /pin forced/);

    const sessionless = await engine.route({ model: MODEL, hasTools: false });
    assert.equal(sessionless.selected.slug, "cheap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a side request starts on its parent session's endpoint", async () => {
  const fetch = fakeFetch();
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time, harness: "omp" });
  try {
    await engine.route({ model: MODEL, sessionID: "main" });
    fetch.state.endpoints = catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } });
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);

    const side = await engine.route({
      model: MODEL,
      sessionID: "main:side:1",
      parentSessionID: "main",
    });
    assert.equal(side.selected.slug, "cheap");
    assert.equal(readPins(dir, "omp").pins[`main:side:1|${MODEL}`].provider, "cheap");
    assert.match(readFileSync(join(dir, "omp-router.log"), "utf8"), /pin new main:side:1 .* \| from main/);

    const orphan = await engine.route({
      model: MODEL,
      sessionID: "other:side:1",
      parentSessionID: "other",
    });
    assert.equal(orphan.selected.slug, "fast");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a side request ignores an ineligible or expired parent pin", async () => {
  const fetch = fakeFetch();
  const time = clock();
  const { engine, dir } = makeEngine({ fetch, time, harness: "omp" });
  try {
    await engine.route({ model: MODEL, sessionID: "main" });
    fetch.state.endpoints = catalog({ cheap: { status: -1 } });
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);
    const side = await engine.route({ model: MODEL, sessionID: "main:side:1", parentSessionID: "main" });
    assert.equal(side.selected.slug, "fast");

    fetch.state.endpoints = catalog();
    time.advance(61 * MINUTE);
    await engine.refresh(MODEL);
    fetch.state.endpoints = catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } });
    time.advance(31 * MINUTE);
    await engine.refresh(MODEL);
    const late = await engine.route({ model: MODEL, sessionID: "main:side:2", parentSessionID: "main" });
    assert.equal(late.selected.slug, "fast");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
