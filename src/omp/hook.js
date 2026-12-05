/**
 * cheaproute omp hook (oh-my-pi).
 *
 * Rewrites the final provider request body with the engine's
 * decision: the cheapest eligible endpoint for a new session, the pinned
 * endpoint for an active one.
 *
 * Fail-open: any error leaves the payload untouched and the static models.yml
 * order remains the fallback.
 */

import { loadOmpConfig } from "../config.js";
import { createEngine } from "../engine.js";
import {
  hasNanoGPTIntent,
  isNanoGPTHost,
  isNanoGPTProvider,
  nanoGPTRequestOptions,
} from "../nanogpt.js";

const NANO_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

/** The most specific session identity omp exposes for this request. */
export function sessionKey(payload, ctx) {
  if (typeof payload?.session_id === "string" && payload.session_id) {
    return payload.session_id;
  }
  if (typeof payload?.prompt_cache_key === "string" && payload.prompt_cache_key) {
    return payload.prompt_cache_key;
  }
  for (const read of [
    () => ctx?.sessionManager?.getSessionId?.(),
    () => ctx?.sessionId?.(),
  ]) {
    try {
      const id = read();
      if (typeof id === "string" && id) return id;
    } catch {
      /* optional accessor */
    }
  }
  return null;
}

/**
 * omp derives side requests (handoff, aside) from the session they branch
 * off as `<sessionId>:side:<id>`; they share that session's prompt prefix.
 */
export function parentSessionKey(key) {
  if (typeof key !== "string") return null;
  const index = key.indexOf(":side:");
  return index > 0 ? key.slice(0, index) : null;
}

/** Handle one `before_provider_request` event. Exported for tests. */
export async function handleProviderRequest(
  openrouter,
  event,
  ctx,
  nanogpt = openrouter?.backend === "nanogpt" ? openrouter : null
) {
  let router;
  try {
    const model = ctx?.model;
    const nano = isNanoGPTProvider(model?.provider);
    if (nano) {
      router = nanogpt;
      if (!router || router.config?.nanoGPT !== true ||
        (model.baseUrl && !isNanoGPTHost(model.baseUrl)) ||
        (model.api && !NANO_APIS.has(model.api)) || model.resolveHeaders) return undefined;
    } else {
      if (model?.provider !== "openrouter" || openrouter?.backend === "nanogpt") return undefined;
      router = openrouter;
    }
    const payload = event?.payload;
    if (!payload || typeof payload !== "object") return undefined;
    if (nano && hasNanoGPTIntent(payload, event.headers, model.headers)) return undefined;

    const sessionID = sessionKey(payload, ctx);
    const decision = await router.route({
      model: payload.model,
      provider: payload.provider,
      ...(nano ? nanoGPTRequestOptions(payload) : {
        hasTools: Array.isArray(payload.tools) && payload.tools.length > 0,
      }),
      sessionID,
      parentSessionID: parentSessionKey(sessionID),
    });
    if (!decision) return undefined;
    return { ...payload, provider: decision.provider };
  } catch (error) {
    router?.log(`hook-error ${error?.stack || error}`);
    return undefined;
  }
}

let engine = null;
let nanoEngine = null;

export default function cheaprouteHook(pi, options = {}) {
  const config = loadOmpConfig();
  if (engine) engine.setConfig(config);
  if (nanoEngine) {
    nanoEngine.setConfig(config);
    if (!config.enabled || !config.nanoGPT) nanoEngine.stop();
  }
  if (!config.enabled) return;
  if (!engine) engine = createEngine({ harness: "omp", config, ...options });
  engine.setup();
  if (config.nanoGPT) {
    if (!nanoEngine) nanoEngine = createEngine({ harness: "omp", config, ...options, backend: "nanogpt" });
    nanoEngine.setup();
  }
  pi.on("before_provider_request", (event, ctx) =>
    handleProviderRequest(engine, event, ctx, nanoEngine)
  );
}
