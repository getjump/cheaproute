import { effectivePolicy, isModelId } from "./router.js";

const ORIGIN = "https://api.nano-gpt.com";
const HOSTS = new Set([ORIGIN, "https://nano-gpt.com"]);
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._~@+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~@+-]*)?$/;
const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const QUANTIZATIONS = new Set([
  "int4", "fp4", "fp6", "int8", "fp8", "fp16", "bf16", "fp32", "unknown",
]);
const REQUEST_PATH = /^\/api\/v1\/(?:chat\/completions|completions|messages|responses)\/?$/;
const ROUTING_FIELDS = [
  "models", "routing", "provider_order", "caching", "stickyProvider", "stickyprovider",
  "promptCaching", "prompt_caching", "privacy", "zdr", "zero_data_retention",
  "zeroDataRetention", "data_collection", "dataCollection", "eu_inference", "euInference",
  "byok", "billing_mode", "billingMode", "background", "previous_response_id",
];
const ROUTING_HEADER = /^x-(?:provider|billing-mode|use-byok|byok-.+|zdr|zero-data-retention|eu-inference)$/i;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isBackendModelId(backend, model) {
  if (backend === "openrouter") return isModelId(model);
  // Colons introduce provider overrides, routing preferences and other variants.
  return backend === "nanogpt" && typeof model === "string" &&
    model.length <= 200 && MODEL_ID.test(model);
}

export function isNanoGPTProvider(id) {
  return id === "nano-gpt" || id === "nanogpt";
}

function nanoGPTURL(rawURL) {
  try {
    const url = new URL(rawURL);
    return HOSTS.has(url.origin) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function isNanoGPTHost(rawURL) {
  return nanoGPTURL(rawURL) !== null;
}

export function isNanoGPTRequest(rawURL) {
  const url = nanoGPTURL(rawURL);
  return url !== null && REQUEST_PATH.test(url.pathname);
}

export function nanoGPTCatalogURL(model) {
  return `${ORIGIN}/api/models/${encodeURIComponent(model)}/providers`;
}

function rate(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Normalize public NanoGPT provider-selection prices to USD per token. */
export function nanoGPTEndpoints(catalog) {
  if (catalog?.supportsProviderSelection === false) return [];
  if (catalog?.supportsProviderSelection !== true || !Array.isArray(catalog.providers)) return null;
  const endpoints = [];
  for (const row of catalog.providers) {
    if (row?.available !== true || typeof row.provider !== "string" || !PROVIDER_ID.test(row.provider)) continue;
    const effective = row.effectivePricing;
    if (effective !== undefined && (effective?.currency !== "USD" || effective.unit !== "per_1k_tokens")) continue;
    const pricing = effective === undefined ? row.pricing : effective.effective_price;
    const prompt = rate(pricing?.inputPer1kTokens);
    const completion = rate(pricing?.outputPer1kTokens);
    if (prompt === null || completion === null) continue;
    const caching = row.features?.promptCaching;
    const legacyCaching = row.supportsPromptCaching;
    const supportsCaching = caching !== false && legacyCaching !== false &&
      (caching === true || legacyCaching === true);
    const cacheRead = supportsCaching ? rate(pricing.cacheReadInputPer1kTokens) : null;
    if (supportsCaching && pricing.cacheReadInputPer1kTokens != null && cacheRead === null) continue;
    endpoints.push({
      provider_name: typeof row.displayName === "string" ? row.displayName : row.provider,
      tag: row.provider,
      quantization: typeof row.quantization === "string" ? row.quantization : undefined,
      pricing: {
        prompt: prompt / 1000,
        completion: completion / 1000,
        input_cache_read: (cacheRead ?? prompt) / 1000,
      },
      supports_implicit_caching: supportsCaching,
      supported_parameters: row.features?.toolCalling === true ? ["tools"] : undefined,
      max_output_tokens: Number.isSafeInteger(row.maxOutputTokens) && row.maxOutputTokens > 0
        ? row.maxOutputTokens : undefined,
    });
  }
  return endpoints;
}

/** Explicit routing overrides are left entirely to NanoGPT. */
export function hasNanoGPTIntent(body, ...headers) {
  if (ROUTING_FIELDS.some((key) => body[key] != null)) return true;
  // Native Responses tools may not be routed through the ranked providers.
  if (Array.isArray(body.tools) && body.tools.some((tool) =>
    typeof tool?.type === "string" && tool.type !== "function" && tool.type !== "custom"
  )) return true;
  for (const value of headers) {
    const names = value instanceof Headers ? value.keys() : Object.keys(value || {});
    for (const name of names) if (ROUTING_HEADER.test(name)) return true;
  }
  return false;
}

export function nanoGPTRequestOptions(body) {
  const hasTools = (Array.isArray(body.tools) && body.tools.length > 0) ||
    (Array.isArray(body.functions) && body.functions.length > 0) ||
    (body.tool_choice != null && body.tool_choice !== "none") ||
    (body.function_call != null && body.function_call !== "none");
  let outputBudget = 0;
  for (const value of [body.max_tokens, body.max_completion_tokens, body.max_output_tokens]) {
    if (Number.isSafeInteger(value) && value > outputBudget) outputBudget = value;
  }
  return { hasTools, outputBudget };
}

/** Build only the subset of CheapRoute's request policy NanoGPT can enforce. */
export function nanoGPTPolicy(existing, configured, minUptime = 0) {
  if (existing != null && (!isObject(existing) || Object.keys(existing).length)) return null;
  if (minUptime > 0 || configured.dataCollection != null ||
    configured.quantizations?.some((q) => !QUANTIZATIONS.has(q)) ||
    (configured.maxPrice && Object.values(configured.maxPrice).some((value) => rate(value) === null))) {
    return null;
  }
  return effectivePolicy(null, configured);
}
