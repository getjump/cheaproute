/**
 * Direct (non-OpenRouter) prices from models.dev, for `cheaproute rank` only.
 * The routing path never fetches this catalog.
 */

import { PER_MILLION, estimateCost, toNumber } from "./router.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";

const PROVIDER_IDS = Object.freeze({
  together: "togetherai",
  fireworks: "fireworks-ai",
  novita: "novita-ai",
  "z-ai": "zai",
  "google-ai-studio": "google",
  qwen: "alibaba",
  "x-ai": "xai",
  mistralai: "mistral",
});

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function own(source, key) {
  return isObject(source) && Object.prototype.hasOwnProperty.call(source, key)
    ? source[key]
    : undefined;
}

export function modelsDevProvider(catalog, slug) {
  const name = String(slug || "").toLowerCase();
  const id = own(PROVIDER_IDS, name) || name;
  return isObject(own(own(catalog, id), "models")) ? id : null;
}

function asEndpoint(cost) {
  const input = toNumber(cost?.input);
  const output = toNumber(cost?.output);
  if (input === null || output === null || input < 0 || output < 0) return null;
  if (input === 0 && output === 0) return null;
  const cacheRead = toNumber(cost.cache_read);
  return {
    pricing: {
      prompt: input / PER_MILLION,
      completion: output / PER_MILLION,
      input_cache_read: cacheRead === null || cacheRead < 0 ? null : cacheRead / PER_MILLION,
    },
  };
}

function directFor(catalog, providerId, canonical, usage) {
  let best = null;
  for (const entry of Object.values(own(own(catalog, providerId), "models"))) {
    if (!isObject(entry) || entry.canonical_model_id !== canonical) continue;
    const endpoint = asEndpoint(entry.cost);
    const cost = endpoint && estimateCost(endpoint, usage);
    if (cost === null || cost === undefined) continue;
    if (!best || cost < best.cost) {
      best = { provider: providerId, model: String(entry.id), cost };
    }
  }
  return best;
}

export function directPrices(catalog, model, slugs, usage) {
  const canonical = own(own(own(catalog, "openrouter"), "models"), model)?.canonical_model_id;
  if (typeof canonical !== "string" || !canonical) {
    return { canonical: null, author: null, bySlug: {} };
  }
  const bySlug = {};
  for (const slug of slugs) {
    const id = modelsDevProvider(catalog, slug);
    const direct = id && directFor(catalog, id, canonical, usage);
    if (direct) bySlug[slug] = direct;
  }
  const vendor = String(model).split("/")[0];
  const authorId = modelsDevProvider(catalog, vendor);
  const author = authorId ? directFor(catalog, authorId, canonical, usage) : null;
  return { canonical, author, bySlug };
}

export async function fetchModelsDev(fetchImpl = globalThis.fetch, timeoutMs = 15_000) {
  try {
    const response = await fetchImpl(MODELS_DEV_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return isObject(body) ? body : null;
  } catch {
    return null;
  }
}
