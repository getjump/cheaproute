/**
 * `cheaproute rank <model>`: show how a model's endpoints rank for one
 * harness's configuration, without touching any request. The same engine
 * code paths are used (catalog cache, effective policy, scoring), so the
 * output explains what the plugin would choose for a new session.
 */

import { harnessView, readConfigFile, requestFor, usageFor } from "./config.js";
import { directPrices, fetchModelsDev } from "./direct.js";
import { createEngine } from "./engine.js";
import { isBackendModelId, nanoGPTPolicy } from "./nanogpt.js";
import {
  PER_MILLION,
  effectivePolicy,
  ineligibleReason,
  providerSlug,
  rankEndpoints,
} from "./router.js";

function price(value) {
  return Number.isFinite(value) ? (value * PER_MILLION).toFixed(4) : "n/a";
}

function byokHint(rows) {
  const cheapest = rows.reduce(
    (best, row) => (!best || row.cost < best.cost ? row : best),
    null
  );
  if (!cheapest || cheapest.byok || !(cheapest.score > cheapest.cost)) return null;
  return {
    slug: cheapest.slug,
    from: cheapest.score,
    to: cheapest.cost,
    first: rows[0] === cheapest || cheapest.cost < rows[0].score,
  };
}

function usd(value) {
  return Number.isFinite(value) ? `$${value.toFixed(2)}` : "-";
}

export async function rankModel({
  model,
  harness = "opencode",
  backend = "openrouter",
  tools = true,
  provider = {},
  cached = false,
  fetch: fetchImpl,
  dir,
} = {}) {
  const nano = backend === "nanogpt";
  if (!nano && backend !== "openrouter") {
    return { model, harness, error: `unknown backend: ${backend}`, rows: [] };
  }
  if (!isBackendModelId(backend, model)) {
    return { model, harness, error: nano ? "not a routable NanoGPT model id" : "not an OpenRouter model id (vendor/model)", rows: [] };
  }
  const view = harnessView(readConfigFile().raw, harness);
  const configured = requestFor(view, model);
  const policy = nano ? nanoGPTPolicy(provider, configured, view.minUptime) : effectivePolicy(provider, configured);
  if (!policy) {
    return { model, harness, error: "provider policy is not managed by cheaproute on NanoGPT", rows: [] };
  }
  const engine = createEngine({
    backend,
    harness,
    config: { ...view, log: false },
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    ...(dir ? { dir } : {}),
  });
  const snapshot = engine.cached(model);
  const meta = cached ? snapshot : (await engine.refresh(model)) || snapshot;
  if (!meta) {
    return {
      model,
      harness,
      error: cached ? "no cached catalog; run without --cached" : "catalog unavailable",
      rows: [],
    };
  }
  const usage = usageFor(view, model);
  const options = {
    usage,
    quantizations: policy.quantizations,
    maxPrice: policy.maxPrice,
    exclude: view.exclude,
    byok: nano ? [] : view.byok,
    fee: nano ? 0 : view.openrouterFee,
    minUptime: view.minUptime,
    requireImplicitCaching: view.requireImplicitCaching,
    requireTools: tools,
  };
  const rows = rankEndpoints(meta.endpoints, options);
  const modelsDev = cached || nano ? null : await fetchModelsDev(fetchImpl);
  const direct = modelsDev
    ? directPrices(modelsDev, model, rows.map((row) => row.slug), usage)
    : null;
  const kept = new Set(rows.map((row) => row.slug));
  const filtered = {};
  for (const endpoint of meta.endpoints) {
    const slug = providerSlug(endpoint);
    if (kept.has(slug)) continue;
    const reason = ineligibleReason(endpoint, options) || "duplicate tier";
    (filtered[reason] ||= new Set()).add(slug);
  }
  return {
    model,
    harness,
    ...(nano ? { backend } : {}),
    usage,
    fee: Math.max(0, options.fee || 0),
    byok: options.byok,
    direct,
    byokHint: byokHint(rows),
    filters: { quantizations: policy.quantizations, maxPrice: policy.maxPrice },
    endpoints: meta.endpoints.length,
    fetchedAt: meta.fetchedAt,
    source: meta === snapshot ? "snapshot" : "live",
    rows,
    filtered: Object.fromEntries(
      Object.entries(filtered)
        .map(([reason, slugs]) => [reason, [...slugs].sort()])
        .sort((a, b) => b[1].length - a[1].length)
    ),
  };
}

export function formatRanking(result) {
  if (result.error) return `${result.model}: ${result.error}`;
  const nano = result.backend === "nanogpt";
  const lines = [
    `${result.model} (${nano ? "NanoGPT, " : ""}${result.harness}): ${result.rows.length} eligible of ${result.endpoints} endpoints, ${result.source} catalog from ${new Date(result.fetchedAt).toISOString()}`,
    `usage weights: uncached=${result.usage.uncachedInput} cache_read=${result.usage.cacheRead} output=${result.usage.output}`,
    `filters: quantizations=${JSON.stringify(result.filters.quantizations)} max_price=${JSON.stringify(result.filters.maxPrice)}`,
    nano ? "NanoGPT pay-as-you-go rates include provider selection markup." :
      `credit fee: ${(result.fee * 100).toFixed(1)}% on endpoints without a BYOK key; byok=${JSON.stringify(result.byok)}`,
    "",
    ["#", "endpoint", "projected", ...(nano ? [] : ["key", "direct"]), "prompt/M", "cache/M", "output/M"].join("\t"),
  ];
  const bySlug = result.direct?.bySlug || {};
  result.rows.forEach((row, index) => {
    lines.push(
      [
        index + 1,
        row.tag,
        usd(row.score),
        ...(nano ? [] : [row.byok ? "byok" : "credits", usd(bySlug[row.slug]?.cost)]),
        price(row.prompt),
        price(row.cacheRead),
        price(row.completion),
      ].join("\t")
    );
  });
  if (!result.rows.length) {
    lines.push("(none: the request would be left unchanged)");
  }
  if (result.rows.length && !nano) {
    lines.push("");
    if (!result.direct) {
      lines.push("direct: models.dev prices not loaded");
    } else if (!result.direct.canonical) {
      lines.push("direct: model not found on models.dev");
    } else {
      const author = result.direct.author;
      lines.push(
        author
          ? `direct from the author: ${usd(author.cost)} at ${author.provider} (${author.model}, models.dev)`
          : `direct from the author: no models.dev price for ${result.direct.canonical}`
      );
    }
    const hint = result.byokHint;
    if (hint) {
      const saved = ((1 - hint.to / hint.from) * 100).toFixed(1);
      lines.push(
        `byok: a ${hint.slug} key in OpenRouter would bill ${usd(hint.to)} instead of ${usd(hint.from)} (-${saved}%)` +
          (hint.first ? "" : ", still not first")
      );
    }
  }
  const reasons = Object.entries(result.filtered);
  if (reasons.length) {
    lines.push("", "filtered out:");
    for (const [reason, slugs] of reasons) {
      lines.push(`  ${reason} (${slugs.length}): ${slugs.join(", ")}`);
    }
  }
  return lines.join("\n");
}
