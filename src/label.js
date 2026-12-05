/**
 * Status label formatting. The template is user configuration; the default is
 * `via {providerName}`. The display name comes from, in order: the user's
 * `providerNames`, the catalog's `provider_name` recorded with the decision,
 * a small built-in table for rows written by older versions, and the slug.
 */

const FALLBACK_NAMES = {
  tenstorrent: "Tenstorrent",
  "pareto-inference": "Pareto",
  streamlake: "StreamLake",
  deepinfra: "DeepInfra",
  cohere: "Cohere",
};

export function providerName(slug, config = {}, row = {}) {
  if (!slug) return "";
  const names = config.providerNames || {};
  return names[slug] || row.providerName || FALLBACK_NAMES[slug] || slug;
}

export function formatLabel(template, row, config = {}) {
  if (!row || !row.provider) return "";
  const values = {
    provider: row.provider,
    providerName: providerName(row.provider, config, row),
    endpoint: row.endpoint || row.provider,
    model: row.model || "",
    harness: row.harness || "",
    pinned: row.pinned ? "pinned" : "",
  };
  let text = template || "via {providerName}";
  for (const [key, value] of Object.entries(values)) {
    text = text.replaceAll(`{${key}}`, value);
  }
  return text.replace(/\s+/g, " ").trim();
}
