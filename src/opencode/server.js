/**
 * cheaproute OpenCode server plugin.
 *
 * Intercepts chat requests before they leave the process and sets provider
 * preferences from the engine's decision. No proxy, no gateway.
 *
 * Fail-open: any parse, catalog or state error leaves the request untouched,
 * so the static provider preferences in opencode.jsonc remain the fallback.
 */

import { loadOpencodeConfig } from "../config.js";
import { createEngine } from "../engine.js";
import {
  hasNanoGPTIntent,
  isNanoGPTHost,
  isNanoGPTProvider,
  isNanoGPTRequest,
  nanoGPTRequestOptions,
} from "../nanogpt.js";

export const id = "cheaproute";

let engine = null;
let nanoEngine = null;

export function isOpenRouterHost(rawURL) {
  try {
    const host = new URL(rawURL).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

/** Rewrite one `http.request` event in place. Exported for tests. */
export async function handleRequest(
  openrouter,
  event,
  nanogpt = openrouter?.backend === "nanogpt" ? openrouter : null
) {
  let router;
  try {
    const request = event?.request;
    if (!request || request.method !== "POST") return;

    const providerID = event?.model?.providerID;
    const nano = isNanoGPTRequest(request.url);
    if (nano) {
      router = nanogpt;
      if (!router || router.config?.nanoGPT !== true) return;
    } else {
      if (isNanoGPTProvider(providerID) || isNanoGPTHost(request.url)) return;
      const ours = providerID === "openrouter" ||
        (providerID === undefined && isOpenRouterHost(request.url));
      if (!ours || openrouter?.backend === "nanogpt") return;
      router = openrouter;
    }

    let body;
    try {
      body = JSON.parse(await request.clone().text());
    } catch {
      router.log("hook-skip request body is not JSON");
      return;
    }
    if (!body || typeof body !== "object") return;
    if (nano && hasNanoGPTIntent(body, request.headers)) return;
    const sessionID =
      typeof event?.sessionID === "string" && event.sessionID
        ? event.sessionID
        : null;

    const decision = await router.route({
      model: body.model,
      provider: body.provider,
      ...(nano ? nanoGPTRequestOptions(body) : {
        hasTools: Array.isArray(body.tools) && body.tools.length > 0,
      }),
      sessionID,
    });
    if (!decision) return;

    body.provider = decision.provider;
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("transfer-encoding");
    event.request = new Request(request.url, {
      method: request.method,
      headers,
      body: JSON.stringify(body),
      signal: request.signal,
    });
  } catch (error) {
    router?.log(`hook-error ${error?.stack || error}`);
  }
}

export async function setup(ctx, options = {}) {
  const config = loadOpencodeConfig();
  if (engine) engine.setConfig(config);
  if (nanoEngine) {
    nanoEngine.setConfig(config);
    if (!config.enabled || !config.nanoGPT) nanoEngine.stop();
  }
  if (!config.enabled) return;
  if (!engine) engine = createEngine({ harness: "opencode", config, ...options });
  engine.setup();
  if (config.nanoGPT) {
    if (!nanoEngine) nanoEngine = createEngine({ harness: "opencode", config, ...options, backend: "nanogpt" });
    nanoEngine.setup();
  }

  if (!ctx?.session?.hook) {
    engine.log("no session.hook in this OpenCode version; routing disabled");
    return;
  }
  await ctx.session.hook("http.request", (event) => handleRequest(engine, event, nanoEngine));
}

export default { id, setup };
