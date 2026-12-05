import assert from "node:assert/strict";
import test from "node:test";

import {
  buildProvider,
  chooseOrder,
  effectivePolicy,
  eligible,
  estimateCost,
  filterRows,
  ineligibleReason,
  isModelId,
  pinFresh,
  providerSlug,
  rankEndpoints,
} from "../src/router.js";

const endpoint = (overrides) => ({
  provider_name: overrides.provider_name,
  tag: overrides.tag,
  quantization: overrides.quantization ?? "fp8",
  status: overrides.status ?? 0,
  service_tier: overrides.service_tier ?? null,
  supports_implicit_caching: true,
  supported_parameters: ["tools"],
  supports_tool_choice: { auto: true, function: true },
  uptime_last_5m: overrides.uptime_last_5m ?? 100,
  pricing: {
    prompt: overrides.prompt,
    completion: overrides.completion,
    input_cache_read: overrides.cache_read,
    discount: overrides.discount ?? 0,
  },
});

// Real shape and prices from GET /api/v1/models/deepseek/deepseek-v4.1-flash-1017/endpoints
// on 2026-12-01. The five providers below were the full fp8 set that passed
// max_price {prompt:0.15, completion:0.5} and had working endpoints.
const FIXTURES = [
  endpoint({
    provider_name: "Tenstorrent",
    tag: "tenstorrent/fp8",
    prompt: "0.000000054",
    completion: "0.0000003",
    cache_read: "0.0000000024",
  }),
  endpoint({
    provider_name: "Pareto Inference",
    tag: "pareto-inference/fp8",
    prompt: "0.000000075",
    completion: "0.0000003",
    cache_read: "0.0000000015",
  }),
  endpoint({
    provider_name: "StreamLake",
    tag: "streamlake/fp8",
    prompt: "0.00000009",
    completion: "0.00000036",
    cache_read: "0.0000000018",
    discount: 0.7,
  }),
  // Both DeepInfra tiers are returned; the default tier is the routable one.
  endpoint({
    provider_name: "DeepInfra",
    tag: "deepinfra/fp8",
    prompt: "0.000000098",
    completion: "0.000000294",
    cache_read: "0.00000000294",
    discount: 0.51,
  }),
  endpoint({
    provider_name: "DeepInfra",
    tag: "deepinfra/fp8/flex",
    service_tier: "flex",
    status: -5,
    uptime_last_5m: 0,
    prompt: "0.0000000784",
    completion: "0.0000002352",
    cache_read: "0.000000002352",
    discount: 0.51,
  }),
  endpoint({
    provider_name: "Cohere",
    tag: "cohere/fp8",
    prompt: "0.000000115",
    completion: "0.0000004",
    cache_read: "0.0000000025",
  }),
  // completion 0.52/M is above max_price.completion 0.5, so it must not be ranked.
  endpoint({
    provider_name: "Morph",
    tag: "morph/fp8",
    prompt: "0.000000059",
    completion: "0.00000052",
    cache_read: "0.000000005",
  }),
  // fp4 is excluded by the config's quantizations filter.
  endpoint({
    provider_name: "Sail Research",
    tag: "sail-research/fp4/us",
    quantization: "fp4",
    prompt: "0.00000002",
    completion: "0.0000002",
    cache_read: "0.000000001",
  }),
  endpoint({
    provider_name: "Pearl Research",
    tag: "pearl-research/fp4",
    quantization: "fp4",
    prompt: "0.00000006",
    completion: "0.0000003",
    cache_read: "0.000000003",
  }),
  endpoint({
    provider_name: "Cloudflare",
    tag: "cloudflare",
    quantization: "unknown",
    prompt: "0.000000075",
    completion: "0.0000003",
    cache_read: "0.000000003",
  }),
  endpoint({
    provider_name: "Wafer",
    tag: "wafer/mxfp4",
    quantization: "mxfp4",
    prompt: "0.000000036",
    completion: "0.0000005",
    cache_read: "0.00000001",
  }),
];

const CONFIG = {
  // The measured cache-heavy mix behind the expected bill below.
  usage: {
    uncachedInput: 192_020_000,
    cacheRead: 1_088_460_000,
    output: 7_730_000,
  },
  quantizations: ["fp8"],
  maxPrice: { prompt: 0.15, completion: 0.5 },
  requireTools: true,
  requireImplicitCaching: true,
};

test("providerSlug comes from the tag prefix, with a name fallback", () => {
  assert.equal(providerSlug({ tag: "pareto-inference/fp8" }), "pareto-inference");
  assert.equal(providerSlug({ tag: "sail-research/fp4/us" }), "sail-research");
  assert.equal(providerSlug({ provider_name: "Sail Research" }), "sail-research");
});

test("fp8 plus max_price yields exactly the five known providers", () => {
  const ranked = rankEndpoints(FIXTURES, CONFIG);
  assert.deepEqual(
    ranked.map((row) => row.slug),
    ["tenstorrent", "pareto-inference", "streamlake", "deepinfra", "cohere"]
  );
});

test("projected weekly cost matches the measured bill", () => {
  const ranked = rankEndpoints(FIXTURES, CONFIG);
  const scores = Object.fromEntries(ranked.map((row) => [row.slug, row.score]));
  const close = (actual, expected) =>
    assert.ok(
      Math.abs(actual - expected) < 1e-6,
      `${actual} not close to ${expected}`
    );
  close(scores["tenstorrent"], 15.300384);
  close(scores["pareto-inference"], 18.35319);
  close(scores["streamlake"], 22.023828);
  close(scores["deepinfra"], 24.2906524);
  close(scores["cohere"], 27.89545);
});

test("the advertised discount is not a billing discount", () => {
  const deepinfra = FIXTURES.find((row) => row.tag === "deepinfra/fp8");
  const discounted = { ...deepinfra, pricing: { ...deepinfra.pricing, discount: 0.51 } };
  const full = { ...deepinfra, pricing: { ...deepinfra.pricing, discount: 0 } };
  assert.equal(estimateCost(discounted), estimateCost(full));
});

test("max_price is compared per million, not per token", () => {
  // $0.000001 per million would accept only free endpoints; if prices were
  // compared per token this cap would accept every fixture instead.
  const tiny = rankEndpoints(FIXTURES, {
    ...CONFIG,
    maxPrice: { prompt: 0.000001, completion: 0.5 },
  });
  assert.equal(tiny.length, 0);

  const tight = rankEndpoints(FIXTURES, {
    ...CONFIG,
    maxPrice: { prompt: 0.15, completion: 0.35 },
  });
  assert.deepEqual(
    tight.map((row) => row.slug),
    ["tenstorrent", "pareto-inference", "deepinfra"]
  );
});

test("fp4 is only excluded when the request asks for fp8", () => {
  const withoutQuantFilter = rankEndpoints(FIXTURES, {
    ...CONFIG,
    quantizations: null,
  });
  assert.equal(withoutQuantFilter[0].slug, "sail-research");
});

test("a dead endpoint is not eligible", () => {
  const dead = FIXTURES.find((row) => row.tag === "deepinfra/fp8/flex");
  assert.equal(eligible(dead, CONFIG), false);
});

test("a missing tool support is rejected when tools are present", () => {
  const noTools = endpoint({
    provider_name: "NoTools",
    tag: "no-tools/fp8",
    prompt: "0.00000001",
    completion: "0.0000001",
    cache_read: "0.000000001",
  });
  noTools.supported_parameters = [];
  noTools.supports_tool_choice = { auto: false, function: false };
  assert.equal(eligible(noTools, CONFIG), false);
  assert.equal(eligible(noTools, { ...CONFIG, requireTools: false }), true);
});

test("sticky choice survives a change smaller than the hysteresis", () => {
  const ranked = [
    { slug: "a", score: 100 },
    { slug: "b", score: 104 },
  ];
  const order = chooseOrder(ranked, {
    chosen: { slug: "b", score: 104 },
    hysteresis: 0.05,
  });
  assert.equal(order[0].slug, "b");
});

test("session pin keeps a provider even when it is much more expensive", () => {
  const ranked = [
    { slug: "pareto-inference", score: 41 },
    { slug: "tenstorrent", score: 100 },
  ];
  const order = chooseOrder(ranked, { sessionPin: "tenstorrent" });
  assert.equal(order[0].slug, "tenstorrent");
  assert.deepEqual(
    order.map((row) => row.slug),
    ["tenstorrent", "pareto-inference"]
  );
});

test("a new session without a pin takes the current best", () => {
  const ranked = [
    { slug: "pareto-inference", score: 41 },
    { slug: "tenstorrent", score: 100 },
  ];
  const order = chooseOrder(ranked, { sessionPin: null });
  assert.equal(order[0].slug, "pareto-inference");
});

test("a session pin that is no longer eligible falls back to the best", () => {
  const ranked = [
    { slug: "pareto-inference", score: 41 },
    { slug: "tenstorrent", score: 100 },
  ];
  const order = chooseOrder(ranked, { sessionPin: "cohere" });
  assert.equal(order[0].slug, "pareto-inference");
});

test("session pins last only inside their idle window", () => {
  const now = 1_000_000;
  assert.equal(pinFresh({ lastSeenAt: now - 1000 }, now, 60_000), true);
  assert.equal(pinFresh({ lastSeenAt: now - 120_000 }, now, 60_000), false);
  assert.equal(pinFresh(null, now, 60_000), false);
  assert.equal(pinFresh({ lastSeenAt: now }, now, 0), false);
});

test("sticky choice yields to a clearly cheaper provider", () => {
  const ranked = [
    { slug: "a", score: 100 },
    { slug: "b", score: 106 },
  ];
  const order = chooseOrder(ranked, {
    chosen: { slug: "b", score: 106 },
    hysteresis: 0.05,
  });
  assert.equal(order[0].slug, "a");
});

test("pins win over price and ignore/only are respected", () => {
  const ranked = [
    { slug: "a", score: 100 },
    { slug: "b", score: 200 },
    { slug: "c", score: 300 },
  ];
  assert.equal(chooseOrder(ranked, { pins: ["b"] })[0].slug, "b");
  assert.equal(chooseOrder(ranked, { ignore: ["a"] })[0].slug, "b");
  assert.deepEqual(
    chooseOrder(ranked, { only: ["a", "c"] }).map((row) => row.slug),
    ["a", "c"]
  );
});

test("buildProvider replaces order and keeps the other preferences", () => {
  const next = buildProvider(
    {
      order: ["cohere"],
      sort: "price",
      quantizations: ["fp8"],
      data_collection: "deny",
      max_price: { prompt: 0.15, completion: 0.5 },
    },
    ["tenstorrent", "pareto-inference"]
  );
  assert.deepEqual(next.order, ["tenstorrent", "pareto-inference"]);
  assert.equal(next.sort, undefined);
  assert.equal(next.allow_fallbacks, undefined);
  assert.deepEqual(next.quantizations, ["fp8"]);
  assert.equal(next.data_collection, "deny");
  assert.deepEqual(next.max_price, { prompt: 0.15, completion: 0.5 });
});

test("ranked rows carry the exact endpoint tag", () => {
  const ranked = rankEndpoints(FIXTURES, CONFIG);
  assert.equal(ranked[0].tag, "tenstorrent/fp8");
  assert.ok(ranked.every((row) => row.tag.startsWith(`${row.slug}/`)));
});

test("only/ignore and pins match a base slug or a full tag", () => {
  const ranked = [
    { slug: "a", tag: "a/fp8", score: 1 },
    { slug: "b", tag: "b/fp8", score: 2 },
    { slug: "c", tag: "c/bf16", score: 3 },
  ];
  assert.deepEqual(
    filterRows(ranked, { only: ["b/fp8", "c"] }).map((row) => row.slug),
    ["b", "c"]
  );
  assert.deepEqual(
    filterRows(ranked, { ignore: ["A/FP8"] }).map((row) => row.slug),
    ["b", "c"]
  );
  assert.equal(chooseOrder(ranked, { pins: ["c/bf16"] })[0].slug, "c");
});

test("request preferences win over the configured policy", () => {
  const configured = {
    quantizations: ["fp8"],
    maxPrice: { prompt: 0.15, completion: 0.5 },
    dataCollection: "deny",
    allowFallbacks: false,
  };
  const fromConfig = effectivePolicy({}, configured);
  assert.deepEqual(fromConfig.quantizations, ["fp8"]);
  assert.deepEqual(fromConfig.fill, {
    quantizations: ["fp8"],
    max_price: { prompt: 0.15, completion: 0.5 },
    data_collection: "deny",
    allow_fallbacks: false,
  });

  const fromRequest = effectivePolicy(
    {
      quantizations: ["bf16"],
      max_price: { prompt: 1 },
      data_collection: "allow",
      allow_fallbacks: true,
    },
    configured
  );
  assert.deepEqual(fromRequest.quantizations, ["bf16"]);
  assert.deepEqual(fromRequest.maxPrice, { prompt: 1 });
  assert.deepEqual(fromRequest.fill, {});
});

test("an empty policy adds nothing and filters nothing", () => {
  const policy = effectivePolicy({}, {
    quantizations: [],
    maxPrice: null,
    dataCollection: null,
    allowFallbacks: null,
  });
  assert.equal(policy.quantizations, null);
  assert.equal(policy.maxPrice, null);
  assert.deepEqual(policy.fill, {});
});

test("an endpoint without a disclosed quantization matches 'unknown'", () => {
  const row = endpoint({ tag: "u", quantization: "", prompt: "0.0000001", completion: "0.0000003", cache_read: "0.00000001" });
  row.quantization = null;
  assert.equal(ineligibleReason(row, { quantizations: ["fp8", "unknown"] }), null);
  assert.equal(ineligibleReason(row, { quantizations: ["fp8"] }), "quantization unknown");
});

test("a price exactly at max_price is eligible despite float rounding", () => {
  const row = endpoint({ tag: "a/fp8", prompt: "0.00000057", completion: "0.0000003", cache_read: "0.00000001" });
  assert.equal(ineligibleReason(row, { maxPrice: { prompt: 0.57 } }), null);
  assert.equal(ineligibleReason(row, { maxPrice: { prompt: 0.56 } }), "prompt price above max_price");
});

test("negative prices are not prices", () => {
  for (const pricing of [
    { prompt: "-1", completion: "0.0000003", cache_read: "0.00000001" },
    { prompt: "0.0000001", completion: "-1", cache_read: "0.00000001" },
    { prompt: "0.0000001", completion: "0.0000003", cache_read: "-1" },
  ]) {
    assert.equal(ineligibleReason(endpoint({ tag: "n/fp8", ...pricing }), {}), "no price");
  }
});

test("only well-formed model ids are routed", () => {
  for (const id of [
    "deepseek/deepseek-v4.1-flash-1017",
    "openai/gpt-5:extended",
    "~anthropic/claude-latest",
    "Qwen/Qwen3-Coder-480B-A35B",
  ]) {
    assert.equal(isModelId(id), true, id);
  }
  for (const id of [
    "vendor/..",
    "../credits",
    "vendor/model/endpoints",
    "vendor/model\nforged",
    "vendor/ model",
    "vendor/model?x=1",
    "model",
    "",
    null,
    "a/" + "b".repeat(300),
  ]) {
    assert.equal(isModelId(id), false, String(id));
  }
});

test("the credit fee applies only to endpoints outside byok", () => {
  const usage = { uncachedInput: 0, cacheRead: 0, output: 1_000_000 };
  const shared = endpoint({ provider_name: "A", tag: "a/fp8", prompt: "0.000001", completion: "0.000001" });
  const own = endpoint({ provider_name: "B", tag: "b/fp8", prompt: "0.000001", completion: "0.00000104" });
  const plain = rankEndpoints([shared, own], { usage });
  assert.deepEqual(plain.map((row) => [row.slug, row.score, row.cost, row.byok]), [
    ["a", 1, 1, false],
    ["b", 1.04, 1.04, false],
  ]);
  const bySlug = rankEndpoints([shared, own], { usage, fee: 0.055, byok: ["B"] });
  assert.deepEqual(bySlug.map((row) => [row.slug, row.byok]), [["b", true], ["a", false]]);
  assert.equal(bySlug[0].score, bySlug[0].cost);
  assert.equal(bySlug[1].score, 1 * 1.055);
  const byTag = rankEndpoints([shared, own], { usage, fee: 0.055, byok: ["b/fp8"] });
  assert.equal(byTag[0].slug, "b");
  const negative = rankEndpoints([shared, own], { usage, fee: -1, byok: ["b"] });
  assert.deepEqual(negative.map((row) => row.slug), ["a", "b"]);
});
