import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { harnessView } from "../src/config.js";
import { createEngine } from "../src/engine.js";

export const MODEL = "vendor/model-a";

export function endpoint({
  slug,
  quant = "fp8",
  prompt,
  cacheRead,
  completion = 0.3,
  status = 0,
  tools = true,
  name,
}) {
  return {
    provider_name: name || slug.toUpperCase(),
    tag: `${slug}/${quant}`,
    quantization: quant,
    status,
    supports_implicit_caching: true,
    supported_parameters: tools ? ["tools"] : [],
    pricing: {
      prompt: String(prompt / 1e6),
      completion: String(completion / 1e6),
      input_cache_read: String(cacheRead / 1e6),
    },
  };
}

/** cheap is best for a cache-heavy mix, fast has the lowest list price. */
export function catalog(overrides = {}) {
  return [
    endpoint({ slug: "cheap", prompt: 0.075, cacheRead: 0.0015, ...overrides.cheap }),
    endpoint({ slug: "fast", prompt: 0.054, cacheRead: 0.0024, ...overrides.fast }),
    endpoint({ slug: "pricey", prompt: 0.115, cacheRead: 0.0025, ...overrides.pricey }),
    endpoint({ slug: "wide", quant: "bf16", prompt: 0.07, cacheRead: 0.002, ...overrides.wide }),
  ];
}

/** A fetch stub serving a mutable catalog and counting calls. */
export function fakeFetch(initial = catalog(), backend = "openrouter") {
  const state = { endpoints: initial, calls: 0, fail: false };
  const fetch = async () => {
    state.calls += 1;
    if (state.fail) throw new Error("network down");
    return {
      ok: true,
      status: 200,
      json: async () => backend === "nanogpt" ? state.endpoints : { data: { endpoints: state.endpoints } },
    };
  };
  return { fetch, state };
}

export function tempDir(prefix = "cheaproute-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function clock(start = 1_800_000_000_000) {
  const value = { now: start };
  return {
    now: () => value.now,
    advance(ms) {
      value.now += ms;
    },
  };
}

/** A cache-heavy mix: 3% uncached input, so `cheap` wins on projected cost. */
export const CACHE_HEAVY = {
  usage: { uncachedInput: 3_000_000, cacheRead: 97_000_000, output: 1_000_000 },
};

export function makeEngine({
  raw = CACHE_HEAVY,
  harness = "opencode",
  dir = tempDir(),
  fetch = fakeFetch(),
  time = clock(),
} = {}) {
  const engine = createEngine({
    harness,
    config: harnessView(raw, harness),
    dir,
    fetch: fetch.fetch,
    now: time.now,
  });
  return { engine, dir, fetch, time };
}
