/**
 * Behavior cases shared by the JavaScript engine and its Python port for
 * Hermes. `node scripts/parity.mjs --write` records the JavaScript results in
 * test/fixtures/parity.json; both test suites replay that file.
 */

import { CACHE_HEAVY, MODEL, catalog, endpoint } from "./helpers.mjs";

const route = (args, extra = {}) => ({ route: { model: MODEL, ...args }, ...extra });

function variants(fp4Prompt) {
  return [
    endpoint({ slug: "x", quant: "fp8", prompt: 0.05, cacheRead: 0.001 }),
    endpoint({ slug: "x", quant: "fp4", prompt: fp4Prompt, cacheRead: 0.001 }),
    endpoint({ slug: "y", prompt: 0.2, cacheRead: 0.01 }),
  ];
}

function edgeCatalog() {
  const flex = { ...endpoint({ slug: "a", prompt: 0.01, cacheRead: 0.0001 }), tag: "a/fp8/flex", service_tier: "flex" };
  const noCache = endpoint({ slug: "b", prompt: 0.05, cacheRead: 0 });
  delete noCache.pricing.input_cache_read;
  return [
    endpoint({ slug: "a", prompt: 0.06, cacheRead: 0.002 }),
    flex,
    noCache,
    { ...endpoint({ slug: "c", prompt: 0.001, cacheRead: 0.0001 }), supports_implicit_caching: false },
    { ...endpoint({ slug: "d", prompt: 0.002, cacheRead: 0.0001 }), uptime_last_5m: 80 },
    endpoint({ slug: "e", prompt: 0.003, cacheRead: 0.0001, status: -1 }),
    endpoint({ slug: "f", quant: "fp4", prompt: 0.004, cacheRead: 0.0001 }),
    endpoint({ slug: "g", prompt: 0.005, cacheRead: 0.0001 }),
    endpoint({ slug: "i", prompt: 0.07, cacheRead: 0.002 }),
    endpoint({ slug: "h", prompt: 0.07, cacheRead: 0.002 }),
    { ...endpoint({ slug: "j", prompt: 0.07, cacheRead: 0.002 }), pricing: { prompt: "", completion: "0.0000003" } },
    { ...endpoint({ slug: "k", prompt: 0.07, cacheRead: 0.002 }), supported_parameters: [], supports_tool_choice: { auto: true } },
  ];
}

export const cases = [
  {
    name: "cache-heavy pick fills the configured policy",
    config: {
      ...CACHE_HEAVY,
      request: {
        quantizations: ["fp8", "bf16"],
        maxPrice: { prompt: 0.1, completion: 0.5 },
        dataCollection: "deny",
        allowFallbacks: true,
      },
    },
    catalog: catalog(),
    steps: [route({ hasTools: true, sessionID: "s1" })],
  },
  {
    name: "fields in the request win over the config",
    config: {
      ...CACHE_HEAVY,
      request: { quantizations: ["fp8"], maxPrice: { prompt: 0.06 }, dataCollection: "deny" },
    },
    catalog: catalog(),
    steps: [
      route({
        hasTools: true,
        sessionID: "s1",
        provider: {
          quantizations: ["bf16", "fp8"],
          max_price: { prompt: 1 },
          ignore: ["cheap"],
          only: ["cheap", "wide", "fast/fp8"],
          sort: "price",
          order: ["old/fp8"],
          data_collection: "allow",
        },
      }),
    ],
  },
  {
    name: "a session pin is kept when another endpoint gets cheaper",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "s1" }),
      { catalog: catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } }) },
      { advanceMinutes: 31 },
      { refresh: true },
      route({ hasTools: true, sessionID: "s1" }),
      route({ hasTools: true, sessionID: "s2" }),
    ],
  },
  {
    name: "a pin expires after pinIdleMinutes",
    config: { ...CACHE_HEAVY, pinIdleMinutes: 10 },
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "s1" }),
      { catalog: catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } }) },
      { refresh: true },
      { advanceMinutes: 9 },
      route({ hasTools: true, sessionID: "s1" }),
      { advanceMinutes: 11 },
      route({ hasTools: true, sessionID: "s1" }),
    ],
  },
  {
    name: "a pinned provider that goes down forces a switch",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "s1" }),
      { catalog: catalog({ cheap: { status: -1 } }) },
      { refresh: true },
      route({ hasTools: true, sessionID: "s1" }),
    ],
  },
  {
    name: "a pin keeps its variant until it is gone",
    config: CACHE_HEAVY,
    catalog: variants(0.09),
    steps: [
      route({ hasTools: true, sessionID: "s" }),
      { catalog: variants(0.01) },
      { refresh: true },
      route({ hasTools: true, sessionID: "s" }),
      route({ hasTools: true, sessionID: "new" }),
      { catalog: variants(0.01).filter((entry) => entry.tag !== "x/fp8") },
      { refresh: true },
      route({ hasTools: true, sessionID: "s" }),
    ],
  },
  {
    name: "a tool-less first request pins an endpoint with tools",
    config: CACHE_HEAVY,
    catalog: catalog({ cheap: { tools: false } }),
    steps: [
      route({ hasTools: false, sessionID: "s" }),
      route({ hasTools: true, sessionID: "s" }),
      route({ hasTools: false }),
    ],
  },
  {
    name: "a session falls back to tool-less endpoints when none has tools",
    config: CACHE_HEAVY,
    catalog: catalog({ cheap: { tools: false }, fast: { tools: false }, pricey: { tools: false }, wide: { tools: false } }),
    steps: [route({ hasTools: false, sessionID: "s" }), route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "sessionless requests keep their endpoint inside the hysteresis",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      route({ hasTools: true }),
      { catalog: catalog({ fast: { prompt: 0.05, cacheRead: 0.002 } }) },
      { refresh: true },
      route({ hasTools: true }),
      { catalog: catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } }) },
      { refresh: true },
      route({ hasTools: true }),
    ],
  },
  {
    name: "config pins win over a session pin",
    config: { ...CACHE_HEAVY, pins: { [MODEL]: ["pricey"] }, maxCandidates: 2 },
    catalog: catalog(),
    steps: [route({ hasTools: true, sessionID: "s" }), route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "models outside the allowlist and unrouteable requests are untouched",
    config: { ...CACHE_HEAVY, models: ["other/model"] },
    catalog: catalog(),
    steps: [route({ hasTools: true, sessionID: "s" }), { route: { model: "no-slash", sessionID: "s" } }],
  },
  {
    name: "no eligible endpoint leaves the request untouched",
    config: { ...CACHE_HEAVY, request: { maxPrice: { prompt: 0.001 } } },
    catalog: catalog(),
    steps: [route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "the hermes section overrides usage and request per model",
    config: {
      usage: { uncachedInput: 90_000_000, cacheRead: 10_000_000, output: 1_000_000 },
      hermes: {
        usageByModel: { [MODEL]: CACHE_HEAVY.usage },
        requestByModel: { [MODEL]: { quantizations: ["bf16"], allow_fallbacks: false } },
      },
    },
    catalog: catalog(),
    steps: [route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "a disabled hermes section is untouched",
    config: { ...CACHE_HEAVY, hermes: { enabled: false } },
    catalog: catalog(),
    steps: [route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "a child session starts on its parent's endpoint",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "main" }),
      { catalog: catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } }) },
      { refresh: true },
      route({ hasTools: true, sessionID: "main:side:1", parentSessionID: "main" }),
      route({ hasTools: true, sessionID: "other:side:1", parentSessionID: "other" }),
    ],
  },
  {
    name: "eligibility, dedupe and tie-break edge cases",
    config: { ...CACHE_HEAVY, exclude: ["f/fp4", "g"], minUptime: 95, maxCandidates: 12 },
    catalog: edgeCatalog(),
    steps: [route({ hasTools: true, sessionID: "s" }), route({ hasTools: false })],
  },
  {
    name: "requireImplicitCaching false admits endpoints without it",
    config: { ...CACHE_HEAVY, requireImplicitCaching: false, maxCandidates: 3 },
    catalog: edgeCatalog(),
    steps: [route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "a failed fetch backs off before it is retried",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      { fail: true },
      route({ hasTools: true, sessionID: "s" }),
      route({ hasTools: true, sessionID: "s" }),
      { fail: false },
      { advanceMinutes: 1 },
      route({ hasTools: true, sessionID: "s" }),
      { advanceMinutes: 2 },
      route({ hasTools: true, sessionID: "s" }),
    ],
  },
  {
    name: "a stale catalog is used while it refreshes, a hard-stale one is awaited",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "s1" }),
      { catalog: catalog({ cheap: { prompt: 0.5, cacheRead: 0.05 } }) },
      { advanceMinutes: 31 },
      route({ hasTools: true, sessionID: "s2" }),
      route({ hasTools: true, sessionID: "s3" }),
      { catalog: catalog() },
      { advanceMinutes: 7 * 24 * 60 },
      route({ hasTools: true, sessionID: "s4" }),
      { catalog: catalog({ cheap: { prompt: 0.5, cacheRead: 0.05 } }) },
      { advanceMinutes: 61 },
      route({ hasTools: true, sessionID: "s5" }),
    ],
  },
  {
    name: "unknown quantization, a price at the cap and negative prices",
    config: {
      ...CACHE_HEAVY,
      request: { quantizations: ["fp8", "unknown"], maxPrice: { prompt: 0.57 } },
    },
    catalog: [
      { ...endpoint({ slug: "u", prompt: 0.2, cacheRead: 0.004 }), quantization: null, tag: "u" },
      endpoint({ slug: "cap", prompt: 0.57, cacheRead: 0.001 }),
      endpoint({ slug: "over", prompt: 0.58, cacheRead: 0.0001 }),
      { ...endpoint({ slug: "neg", prompt: 0.01, cacheRead: 0.0001 }), pricing: { prompt: "-1", completion: "-1" } },
      endpoint({ slug: "low", quant: "fp4", prompt: 0.01, cacheRead: 0.0001 }),
    ],
    steps: [route({ hasTools: true, sessionID: "s1" })],
  },
  {
    name: "refreshMinutes 0 turns off the timer, not the catalog cache",
    config: { ...CACHE_HEAVY, refreshMinutes: 0 },
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "s1" }),
      { advanceMinutes: 3 },
      route({ hasTools: true, sessionID: "s2" }),
      { advanceMinutes: 3 },
      route({ hasTools: true, sessionID: "s3" }),
    ],
  },
  {
    name: "malformed model ids are left untouched",
    config: CACHE_HEAVY,
    catalog: catalog(),
    steps: [
      route({ model: "vendor/.." }),
      route({ model: "vendor/model\nforged" }),
      route({ model: "vendor/model/endpoints" }),
      route({ model: "vendor/ model" }),
    ],
  },
  {
    name: "pinSessions false ranks without pins",
    config: { ...CACHE_HEAVY, pinSessions: false, hysteresis: 0 },
    catalog: catalog(),
    steps: [
      route({ hasTools: true, sessionID: "s" }),
      { catalog: catalog({ fast: { prompt: 0.01, cacheRead: 0.0001 } }) },
      { refresh: true },
      route({ hasTools: true, sessionID: "s" }),
    ],
  },
  {
    name: "a byok provider within the credit fee beats a cheaper shared one",
    config: { ...CACHE_HEAVY, byok: ["fast"], hysteresis: 0 },
    catalog: catalog(),
    steps: [route({ hasTools: true }), route({ hasTools: true, sessionID: "s" })],
  },
  {
    name: "a harness openrouterFee of 0 leaves byok without effect",
    config: { ...CACHE_HEAVY, byok: ["fast"], hysteresis: 0, hermes: { openrouterFee: 0 } },
    catalog: catalog(),
    steps: [route({ hasTools: true })],
  },
  {
    name: "NanoGPT ranks a cache-heavy mix at provider rates, without an OpenRouter credit fee",
    backend: "nanogpt",
    config: { ...CACHE_HEAVY, nanoGPT: true, byok: ["cold"], openrouterFee: 0.9 },
    catalog: {
      canonicalId: MODEL, supportsProviderSelection: true,
      providers: [
        { provider: "cold", available: true, features: { toolCalling: true, promptCaching: true },
          pricing: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.001 } },
        { provider: "warm", available: true, features: { toolCalling: true, promptCaching: true },
          pricing: { inputPer1kTokens: 0.002, outputPer1kTokens: 0.001, cacheReadInputPer1kTokens: 0.0006 } },
      ],
    },
    steps: [route({ hasTools: true, sessionID: "s" }), route({ provider: "cold", sessionID: "s" })],
  },
].map((entry) => ({ harness: "hermes", ...entry }));
