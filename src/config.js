/**
 * Configuration loading and harness views.
 *
 * One file answers for every harness. Top-level keys are the defaults;
 * `opencode`, `omp` and `hermes` may override any routing or display key
 * without duplicating the rest. Every harness gets the same view shape, so
 * the routing engine never needs to know which harness it serves.
 * hermes/cheaproute/config.py mirrors the routing part for Hermes.
 */

import { readFileSync } from "node:fs";
import { DEFAULT_USAGE } from "./router.js";
import { configPath } from "./paths.js";

export const HARNESSES = Object.freeze(["opencode", "omp", "hermes"]);

export const REQUEST_DEFAULTS = Object.freeze({
  quantizations: [],
  maxPrice: null,
  dataCollection: null,
  allowFallbacks: null,
});

const ROUTING_DEFAULTS = Object.freeze({
  nanoGPT: false,
  refreshMinutes: 30,
  firstRequestTimeoutMs: 8000,
  hysteresis: 0.05,
  maxCandidates: 8,
  maxSnapshotModels: 12,
  minUptime: 0,
  requireImplicitCaching: true,
  pinSessions: true,
  pinIdleMinutes: 60,
  openrouterFee: 0.055,
});

const NUMBER_KEYS = [
  "refreshMinutes",
  "firstRequestTimeoutMs",
  "hysteresis",
  "maxCandidates",
  "maxSnapshotModels",
  "minUptime",
  "pinIdleMinutes",
  "openrouterFee",
];

const BOOLEAN_KEYS = ["log", "debug", "requireImplicitCaching", "pinSessions", "nanoGPT"];

const DEFAULT_LABEL = "via {providerName}";

export const DEFAULTS = Object.freeze({
  enabled: true,
  log: true,
  debug: false,
  ...ROUTING_DEFAULTS,
  models: null,
  exclude: [],
  byok: [],
  pins: {},
  usage: { ...DEFAULT_USAGE },
  usageByModel: {},
  request: { ...REQUEST_DEFAULTS },
  requestByModel: {},
  providerNames: {},
  opencode: { enabled: true, statusBar: true, label: DEFAULT_LABEL },
  omp: { enabled: true, status: true, label: DEFAULT_LABEL },
  hermes: { enabled: true },
});

const TOP_LEVEL_KEYS = new Set(Object.keys(DEFAULTS));
const SECTION_KEYS = new Set([
  ...TOP_LEVEL_KEYS,
  "statusBar",
  "status",
  "label",
]);
const USAGE_KEYS = ["uncachedInput", "cacheRead", "output"];

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

function has(source, key) {
  return Object.prototype.hasOwnProperty.call(source, key);
}

/** Finite numbers or numeric strings; null, booleans and junk fall back. */
function number(value, fallback) {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function bool(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function strings(value, fallback) {
  return Array.isArray(value) ? value.map((item) => String(item)) : fallback;
}

function modelList(value, fallback) {
  if (value === null) return null;
  return strings(value, fallback);
}

function priceCap(value) {
  const raw = object(value);
  const cap = {};
  for (const key of ["prompt", "completion"]) {
    const parsed = number(raw[key], null);
    if (parsed !== null) cap[key] = parsed;
  }
  return Object.keys(cap).length ? cap : null;
}

/** Usage weights over a base; a missing or invalid weight keeps the base. */
export function normalizeUsage(raw, base = DEFAULT_USAGE) {
  const usage = object(raw);
  const result = {};
  for (const key of USAGE_KEYS) {
    result[key] = number(usage[key], base[key]);
  }
  return result;
}

/**
 * Request policy over a base. Only keys present in `raw` override the base,
 * so a per-model or per-harness entry can change one filter and keep the rest.
 * `null` clears a filter.
 */
export function normalizeRequest(raw, base = REQUEST_DEFAULTS) {
  const request = object(raw);
  const result = { ...REQUEST_DEFAULTS, ...base };
  if (has(request, "quantizations")) {
    result.quantizations =
      request.quantizations === null ? [] : strings(request.quantizations, []);
  }
  const priceKey = has(request, "maxPrice")
    ? "maxPrice"
    : has(request, "max_price")
      ? "max_price"
      : null;
  if (priceKey) result.maxPrice = priceCap(request[priceKey]);
  const dataKey = has(request, "dataCollection")
    ? "dataCollection"
    : has(request, "data_collection")
      ? "data_collection"
      : null;
  if (dataKey) {
    result.dataCollection =
      typeof request[dataKey] === "string" ? request[dataKey] : null;
  }
  const fallbackKey = has(request, "allowFallbacks")
    ? "allowFallbacks"
    : has(request, "allow_fallbacks")
      ? "allow_fallbacks"
      : null;
  if (fallbackKey) result.allowFallbacks = bool(request[fallbackKey], null);
  return result;
}

function routingLayer(raw, base) {
  const source = object(raw);
  const layer = {};
  for (const key of NUMBER_KEYS) layer[key] = number(source[key], base[key]);
  for (const key of BOOLEAN_KEYS) layer[key] = bool(source[key], base[key]);
  layer.models = has(source, "models")
    ? modelList(source.models, base.models)
    : base.models;
  layer.exclude = strings(source.exclude, base.exclude);
  layer.byok = strings(source.byok, base.byok);
  layer.pins = { ...base.pins, ...object(source.pins) };
  layer.usage = normalizeUsage(source.usage, base.usage);
  layer.usageByModel = { ...base.usageByModel, ...object(source.usageByModel) };
  layer.request = normalizeRequest(source.request, base.request);
  layer.requestByModel = {
    ...base.requestByModel,
    ...object(source.requestByModel),
  };
  layer.providerNames = {
    ...base.providerNames,
    ...object(source.providerNames),
  };
  return layer;
}

/** The routing view one harness runs with. */
export function harnessView(raw, harness) {
  const file = object(raw);
  const top = {
    enabled: bool(file.enabled, DEFAULTS.enabled),
    ...routingLayer(file, DEFAULTS),
  };
  const section = object(file[harness]);
  const sectionDefaults = DEFAULTS[harness] || {};
  const view = {
    harness,
    enabled: top.enabled && bool(section.enabled, true),
    ...routingLayer(section, top),
    label:
      typeof section.label === "string" ? section.label : DEFAULT_LABEL,
  };
  if (harness === "opencode") {
    view.statusBar = bool(section.statusBar, sectionDefaults.statusBar);
  }
  if (harness === "omp") {
    view.status = bool(section.status, sectionDefaults.status);
  }
  return view;
}

/** Top-level values plus the resolved view of each harness. */
export function normalizeConfig(raw) {
  const file = object(raw);
  const top = {
    enabled: bool(file.enabled, DEFAULTS.enabled),
    ...routingLayer(file, DEFAULTS),
  };
  return {
    ...top,
    opencode: harnessView(file, "opencode"),
    omp: harnessView(file, "omp"),
    hermes: harnessView(file, "hermes"),
  };
}

/** Read the raw file. A missing file is not an error; a broken one is. */
export function readConfigFile(file = configPath()) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { raw: {}, exists: false, error: error.code === "ENOENT" ? null : error };
  }
  try {
    return { raw: JSON.parse(text), exists: true, error: null };
  } catch (error) {
    return { raw: {}, exists: true, error };
  }
}

/** A missing or broken config file means defaults; routing never fails on it. */
export function loadConfig(file = configPath()) {
  return normalizeConfig(readConfigFile(file).raw);
}

export function loadOpencodeConfig(file = configPath()) {
  return harnessView(readConfigFile(file).raw, "opencode");
}

export function loadOmpConfig(file = configPath()) {
  return harnessView(readConfigFile(file).raw, "omp");
}

/** Usage weights for one model: `usageByModel[model]` over `usage`. */
export function usageFor(view, model) {
  return normalizeUsage(object(view.usageByModel)[model], view.usage);
}

/** Request policy for one model: `requestByModel[model]` over `request`. */
export function requestFor(view, model) {
  return normalizeRequest(object(view.requestByModel)[model], view.request);
}

function checkLayer(layer) {
  const warnings = [];
  const usage = layer.usage;
  for (const key of USAGE_KEYS) {
    if (!(usage[key] >= 0)) {
      warnings.push(`usage.${key} must be a non-negative number`);
    }
  }
  if (!(usage.uncachedInput > 0 || usage.cacheRead > 0)) {
    warnings.push("usage input weights are zero; ranking would be meaningless");
  }
  for (const [model, entry] of Object.entries(object(layer.usageByModel))) {
    const merged = normalizeUsage(entry, usage);
    if (!(merged.uncachedInput > 0 || merged.cacheRead > 0)) {
      warnings.push(`usageByModel["${model}"] input weights are zero`);
    }
  }
  const policies = [
    ["request", layer.request],
    ...Object.entries(object(layer.requestByModel)).map(([model, entry]) => [
      `requestByModel["${model}"]`,
      normalizeRequest(entry, layer.request),
    ]),
  ];
  for (const [name, policy] of policies) {
    if (
      policy.dataCollection !== null &&
      !["deny", "allow"].includes(policy.dataCollection)
    ) {
      warnings.push(
        `${name}.dataCollection is "${policy.dataCollection}"; expected "deny", "allow" or null`
      );
    }
  }
  if (layer.pinSessions && !(layer.pinIdleMinutes > 0)) {
    warnings.push("pinIdleMinutes must be > 0 when pinSessions is true");
  }
  if (!(layer.refreshMinutes >= 0)) {
    warnings.push("refreshMinutes must be >= 0");
  }
  if (!(layer.openrouterFee >= 0 && layer.openrouterFee < 1)) {
    warnings.push("openrouterFee must be a fraction in [0, 1), e.g. 0.055");
  }
  if (!(layer.maxCandidates >= 1)) {
    warnings.push("maxCandidates must be >= 1");
  }
  if (Array.isArray(layer.models) && layer.models.length === 0) {
    warnings.push("models is an empty list; nothing will be routed");
  }
  return warnings;
}

/**
 * Warnings for `cheaproute doctor`, computed from the raw file so unknown
 * keys (usually typos) and prototype keys can be reported.
 */
export function validateConfig(raw = readConfigFile().raw) {
  const file = object(raw);
  const warnings = [];
  for (const key of Object.keys(file)) {
    if (!TOP_LEVEL_KEYS.has(key)) warnings.push(`unknown key "${key}"`);
  }
  for (const harness of HARNESSES) {
    const section = object(file[harness]);
    for (const key of Object.keys(section)) {
      if (["quantizations", "maxPrice", "dataCollection"].includes(key)) {
        warnings.push(
          `${harness}.${key} is a prototype key; move it to ${harness}.request.${key}`
        );
      } else if (!SECTION_KEYS.has(key) || HARNESSES.includes(key)) {
        warnings.push(`unknown key "${harness}.${key}"`);
      }
    }
  }
  const normalized = normalizeConfig(file);
  const shared = checkLayer(normalized);
  warnings.push(...shared);
  for (const harness of HARNESSES) {
    for (const warning of checkLayer(normalized[harness])) {
      if (!shared.includes(warning)) warnings.push(`${harness}: ${warning}`);
    }
  }
  return warnings;
}
