/**
 * Pure routing math for cheaproute.
 *
 * OpenRouter's endpoint API reports prices in USD per token. Workload weights are
 * token counts, so a score is the projected USD cost of that workload on one
 * endpoint. The `discount` field is deliberately ignored: it is an advertised
 * discount, not the billed rate (verified against actual charges).
 * Time-windowed and context-tiered `pricing.overrides` are also ignored; the base
 * price is the documented default and keeps the ranking predictable.
 */

export const PER_MILLION = 1_000_000;

export const DEFAULT_USAGE = Object.freeze({
  // A cache-heavy 15/85 mix, normalized to 100M input tokens and 1M output.
  // Replace with your own totals; the ranking only depends on the ratio
  // between these weights.
  uncachedInput: 15_000_000,
  cacheRead: 85_000_000,
  output: 1_000_000,
});

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function lowerList(values) {
  return (Array.isArray(values) ? values : []).map((value) =>
    String(value).toLowerCase()
  );
}

/** Numbers or numeric strings; null/empty/invalid becomes null. */
export function toNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const MODEL_ID = /^[A-Za-z0-9~@][A-Za-z0-9._~@+-]*\/[A-Za-z0-9][A-Za-z0-9._~@:+-]*$/;

export function isModelId(value) {
  return typeof value === "string" && value.length <= 200 && MODEL_ID.test(value);
}

/** OpenRouter provider slug (the tag prefix), used for pins and filters. */
export function providerSlug(endpoint) {
  const tag = String(endpoint?.tag || "");
  const head = tag.split("/")[0].trim();
  if (head) return head.toLowerCase();
  const name = String(endpoint?.provider_name || "");
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Base per-token rates. A missing cache-read price means "billed as input". */
export function baseRates(endpoint) {
  const pricing = endpoint?.pricing || {};
  const prompt = toNumber(pricing.prompt);
  const completion = toNumber(pricing.completion);
  const cacheRead = toNumber(pricing.input_cache_read);
  return {
    prompt,
    completion,
    cacheRead: cacheRead === null ? prompt : cacheRead,
  };
}

/** Projected USD cost for the configured workload, or null if the price is unusable. */
export function estimateCost(endpoint, usage = DEFAULT_USAGE) {
  const rates = baseRates(endpoint);
  if (rates.prompt === null || rates.completion === null) return null;
  if (rates.cacheRead === null) return null;
  const weights = isObject(usage) ? usage : DEFAULT_USAGE;
  const score =
    (toNumber(weights.uncachedInput) ?? 0) * rates.prompt +
    (toNumber(weights.cacheRead) ?? 0) * rates.cacheRead +
    (toNumber(weights.output) ?? 0) * rates.completion;
  return Number.isFinite(score) ? score : null;
}

function aboveCap(perToken, perMillionCap) {
  const price = perToken * PER_MILLION;
  return price - perMillionCap > 1e-9 * Math.max(1, Math.abs(perMillionCap));
}

/**
 * Why an endpoint is not eligible, or null when it is.
 * `maxPrice` is USD per million tokens; endpoint prices are USD per token.
 */
export function ineligibleReason(endpoint, options = {}) {
  if (!isObject(endpoint)) return "malformed endpoint";
  const status = toNumber(endpoint.status);
  if (status !== null && status < 0) return "endpoint down";

  const rates = baseRates(endpoint);
  if (rates.prompt === null || rates.completion === null) return "no price";
  if (rates.prompt < 0 || rates.completion < 0 || rates.cacheRead < 0) return "no price";

  if (
    options.requireImplicitCaching !== false &&
    endpoint.supports_implicit_caching === false
  ) {
    return "no implicit caching";
  }

  const wanted = lowerList(options.quantizations);
  if (wanted.length) {
    const actual = String(endpoint.quantization || "unknown").toLowerCase();
    if (!wanted.includes(actual)) return `quantization ${actual}`;
  }

  const excluded = lowerList(options.exclude);
  if (excluded.length) {
    const slug = providerSlug(endpoint);
    const tag = String(endpoint.tag || "").toLowerCase();
    if (excluded.includes(slug) || (tag && excluded.includes(tag))) return "excluded";
  }

  const maxPrice = isObject(options.maxPrice) ? options.maxPrice : {};
  const maxPrompt = toNumber(maxPrice.prompt);
  const maxCompletion = toNumber(maxPrice.completion);
  if (maxPrompt !== null && aboveCap(rates.prompt, maxPrompt)) {
    return "prompt price above max_price";
  }
  if (maxCompletion !== null && aboveCap(rates.completion, maxCompletion)) {
    return "completion price above max_price";
  }

  const minUptime = toNumber(options.minUptime);
  if (minUptime !== null && minUptime > 0) {
    const uptime =
      toNumber(endpoint.uptime_last_5m) ?? toNumber(endpoint.uptime_last_30m);
    if (uptime !== null && uptime < minUptime) return "uptime below minUptime";
  }

  if (options.requireTools) {
    const params = Array.isArray(endpoint.supported_parameters)
      ? endpoint.supported_parameters
      : [];
    const choice = endpoint.supports_tool_choice;
    const toolsOk =
      params.includes("tools") ||
      (choice && (choice.auto === true || choice.function === true));
    if (!toolsOk) return "no tool support";
  }

  return null;
}

export function eligible(endpoint, options = {}) {
  return ineligibleReason(endpoint, options) === null;
}

/**
 * Filter, dedupe by provider slug and sort cheapest-first.
 * A provider with several tiers keeps its default (non-flex) endpoint.
 * `score` adds the credit purchase `fee` to every endpoint outside `byok`;
 * `cost` is the catalog price alone.
 */
export function rankEndpoints(endpoints, options = {}) {
  const usage = options.usage || DEFAULT_USAGE;
  const byok = new Set(lowerList(options.byok));
  const fee = Math.max(0, toNumber(options.fee) ?? 0);
  const bySlug = new Map();

  for (const endpoint of Array.isArray(endpoints) ? endpoints : []) {
    if (!eligible(endpoint, options)) continue;
    const slug = providerSlug(endpoint);
    if (!slug) continue;
    const cost = estimateCost(endpoint, usage);
    if (cost === null) continue;
    const rates = baseRates(endpoint);
    const tag = endpoint.tag ? String(endpoint.tag) : slug;
    const ownKey = byok.has(slug) || byok.has(tag.toLowerCase());
    const row = {
      slug,
      tag,
      providerName: endpoint.provider_name || slug,
      score: ownKey ? cost : cost * (1 + fee),
      cost,
      byok: ownKey,
      prompt: rates.prompt,
      completion: rates.completion,
      cacheRead: rates.cacheRead,
      quantization: endpoint.quantization || null,
      serviceTier: endpoint.service_tier || null,
      uptime5m: toNumber(endpoint.uptime_last_5m),
    };

    const previous = bySlug.get(slug);
    if (!previous) {
      bySlug.set(slug, row);
      continue;
    }
    const tier = (candidate) => (candidate.serviceTier ? 1 : 0);
    if (
      tier(row) < tier(previous) ||
      (tier(row) === tier(previous) && row.score < previous.score)
    ) {
      bySlug.set(slug, row);
    }
  }

  return [...bySlug.values()].sort(
    (a, b) => a.score - b.score || a.slug.localeCompare(b.slug)
  );
}

function matches(row, values) {
  return values.has(row.slug) || values.has(String(row.tag).toLowerCase());
}

/**
 * Apply the request's own `only` / `ignore` lists. OpenRouter matches a base
 * slug against every endpoint of that provider and a full tag against one.
 */
export function filterRows(ranked, { only, ignore } = {}) {
  const onlySet = new Set(lowerList(only));
  const ignoreSet = new Set(lowerList(ignore));
  return (Array.isArray(ranked) ? ranked : []).filter(
    (row) =>
      !matches(row, ignoreSet) && (!onlySet.size || matches(row, onlySet))
  );
}

/**
 * Turn the ranked list into a request order.
 * Config pins win; otherwise a session pin keeps the current provider for the
 * life of the session; without a session pin the process choice survives unless
 * the best provider beats it by more than `hysteresis`.
 */
export function chooseOrder(ranked, options = {}) {
  let filtered = filterRows(ranked, options);
  if (!filtered.length) return [];

  const pins = new Set(lowerList(options.pins));
  if (pins.size && filtered.some((row) => matches(row, pins))) {
    filtered = [
      ...filtered.filter((row) => matches(row, pins)),
      ...filtered.filter((row) => !matches(row, pins)),
    ];
  } else if (options.sessionPin) {
    // A session pin is the cache. Keep it even when another provider is
    // cheaper; only a provider that is no longer eligible can force a switch.
    const wanted = String(options.sessionPin).toLowerCase();
    const pinned = filtered.find((row) => row.slug === wanted);
    if (pinned) {
      filtered = [pinned, ...filtered.filter((row) => row !== pinned)];
    }
  } else if (options.chosen && options.chosen.slug) {
    const best = filtered[0];
    const current = filtered.find((row) => row.slug === options.chosen.slug);
    const hysteresis = toNumber(options.hysteresis) ?? 0;
    if (
      current &&
      current.slug !== best.slug &&
      current.score <= best.score * (1 + hysteresis)
    ) {
      filtered = [current, ...filtered.filter((row) => row.slug !== current.slug)];
    }
  }

  const limit = Math.max(1, toNumber(options.maxCandidates) ?? 8);
  return filtered.slice(0, limit);
}

/** True when a session pin is still inside its idle window. */
export function pinFresh(pin, now = Date.now(), idleMs = 0) {
  if (!pin || !Number.isFinite(pin.lastSeenAt)) return false;
  if (!Number.isFinite(idleMs) || idleMs <= 0) return false;
  return now - pin.lastSeenAt <= idleMs;
}

function hasPriceCap(value) {
  return (
    isObject(value) &&
    (toNumber(value.prompt) !== null || toNumber(value.completion) !== null)
  );
}

/**
 * Resolve the provider filters that will actually apply to a request.
 *
 * Preferences already present in the request (the harness's static provider
 * options) win; cheaproute's configured request policy only fills the gaps.
 * The ranking uses the effective values, so the endpoint it picks is one
 * OpenRouter will accept. `fill` holds the fields cheaproute must add.
 */
export function effectivePolicy(existing, configured = {}) {
  const request = isObject(existing) ? existing : {};
  const policy = isObject(configured) ? configured : {};
  const fill = {};

  let quantizations = null;
  if (Array.isArray(request.quantizations)) {
    quantizations = request.quantizations;
  } else if (
    Array.isArray(policy.quantizations) &&
    policy.quantizations.length
  ) {
    quantizations = policy.quantizations;
    fill.quantizations = policy.quantizations;
  }

  let maxPrice = null;
  if (isObject(request.max_price)) {
    maxPrice = request.max_price;
  } else if (hasPriceCap(policy.maxPrice)) {
    maxPrice = policy.maxPrice;
    fill.max_price = policy.maxPrice;
  }

  if (
    typeof request.data_collection !== "string" &&
    (policy.dataCollection === "deny" || policy.dataCollection === "allow")
  ) {
    fill.data_collection = policy.dataCollection;
  }

  if (
    typeof request.allow_fallbacks !== "boolean" &&
    typeof policy.allowFallbacks === "boolean"
  ) {
    fill.allow_fallbacks = policy.allowFallbacks;
  }

  return { quantizations, maxPrice, fill };
}

/** Merge the computed order into the request's existing provider preferences. */
export function buildProvider(existing, order) {
  const next = { ...(isObject(existing) ? existing : {}) };
  if (Array.isArray(order) && order.length) {
    next.order = order;
    delete next.sort;
  }
  return next;
}
