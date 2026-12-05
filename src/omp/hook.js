/**
 * cheaproute omp hook (oh-my-pi).
 *
 * Rewrites the final OpenRouter provider request body with the engine's
 * decision: the cheapest eligible endpoint for a new session, the pinned
 * endpoint for an active one.
 *
 * Fail-open: any error leaves the payload untouched and the static models.yml
 * order remains the fallback.
 */

import { loadOmpConfig } from "../config.js";
import { createEngine } from "../engine.js";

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
export async function handleProviderRequest(router, event, ctx) {
  try {
    if (ctx?.model?.provider !== "openrouter") return undefined;
    const payload = event?.payload;
    if (!payload || typeof payload !== "object") return undefined;

    const sessionID = sessionKey(payload, ctx);
    const decision = await router.route({
      model: payload.model,
      provider: payload.provider,
      hasTools: Array.isArray(payload.tools) && payload.tools.length > 0,
      sessionID,
      parentSessionID: parentSessionKey(sessionID),
    });
    if (!decision) return undefined;
    return { ...payload, provider: decision.provider };
  } catch (error) {
    router.log(`hook-error ${error?.stack || error}`);
    return undefined;
  }
}

let engine = null;

export default function cheaprouteHook(pi, options = {}) {
  const config = loadOmpConfig();
  if (engine) engine.setConfig(config);
  if (!config.enabled) return;
  if (!engine) engine = createEngine({ harness: "omp", config, ...options });
  engine.setup();
  const router = engine;
  pi.on("before_provider_request", (event, ctx) =>
    handleProviderRequest(router, event, ctx)
  );
}
