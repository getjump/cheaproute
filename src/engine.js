/**
 * The routing engine shared by the OpenCode plugin and the omp hook.
 *
 * Adapters only translate their harness's request shape. Everything else
 * lives here: the endpoint catalog cache, ranking, session pins, the status
 * row read by both status bars, and the decision log.
 *
 * The engine never throws into a request path: a catalog, ranking or state
 * failure returns `null`, and the adapter leaves the request untouched.
 */

import {
  PER_MILLION,
  buildProvider,
  chooseOrder,
  effectivePolicy,
  filterRows,
  ineligibleReason,
  pinFresh,
  rankEndpoints,
} from "./router.js";
import { requestFor, usageFor } from "./config.js";
import { backendStateDir } from "./paths.js";
import {
  isBackendModelId,
  nanoGPTCatalogURL,
  nanoGPTEndpoints,
  nanoGPTPolicy,
} from "./nanogpt.js";
import {
  logFile,
  logLine,
  readPins,
  readSnapshot,
  saveSnapshotModel,
  savePins,
  saveStatus,
} from "./state.js";

const CATALOG_URL = "https://openrouter.ai/api/v1/models";
const FETCH_TIMEOUT_MS = 10_000;
const PIN_PERSIST_MS = 60_000;
const STATUS_PERSIST_MS = 60_000;
const KICK_DELAY_MS = 2000;
const FAILURE_BACKOFF_MS = 2 * 60_000;
const HARD_STALE_PERIODS = 2;
const DEFAULT_REFRESH_MINUTES = 30;

const ENDPOINT_FIELDS = [
  "provider_name",
  "tag",
  "quantization",
  "status",
  "service_tier",
  "pricing",
  "supports_implicit_caching",
  "supported_parameters",
  "supports_tool_choice",
  "uptime_last_5m",
  "uptime_last_30m",
];

export function endpointURL(model) {
  const slug = String(model)
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `${CATALOG_URL}/${slug}/endpoints`;
}

/** Keep only what the ranking reads, so the shared snapshot stays small. */
export function slimEndpoint(endpoint) {
  const slim = {};
  for (const key of ENDPOINT_FIELDS) {
    if (endpoint && endpoint[key] !== undefined) slim[key] = endpoint[key];
  }
  if (slim.pricing && typeof slim.pricing === "object") {
    const { prompt, completion, input_cache_read } = slim.pricing;
    slim.pricing = { prompt, completion, input_cache_read };
  }
  return slim;
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function list(value) {
  if (Array.isArray(value)) return value.map(String);
  return typeof value === "string" && value ? [value] : [];
}

function usd(value) {
  return Number.isFinite(value) ? `$${value.toFixed(2)}` : "n/a";
}

function perMillion(value) {
  return Number.isFinite(value) ? (value * PER_MILLION).toFixed(4) : "n/a";
}

function endpointRef(row) {
  return row.tag || row.slug;
}

function withTimeout(promise, milliseconds) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

function unref(timer) {
  if (timer && typeof timer.unref === "function") timer.unref();
  return timer;
}

export function createEngine({
  harness,
  backend = "openrouter",
  config,
  dir: root,
  fetch: fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const dir = backendStateDir(backend, root);
  const nano = backend === "nanogpt";
  const usable = (entry) =>
    isObject(entry) && Array.isArray(entry.endpoints) && (nano || entry.endpoints.length > 0);
  let cfg = config;
  const logName = logFile(harness);
  const models = Object.create(null);
  let pins = {};
  const inflight = new Map();
  const failures = new Map();
  const chosen = new Map();
  const seen = new Set();
  const notices = new Set();
  const statusWritten = new Map();
  let lastPinPersist = 0;
  let timers = [];

  try {
    Object.assign(models, readSnapshot(dir).models);
    pins = { ...readPins(dir, harness).pins };
  } catch {
    /* state is optional */
  }

  const log = (line) => {
    if (cfg.log) logLine(logName, line, dir);
  };
  const once = (key, line) => {
    if (notices.has(key) && !cfg.debug) return;
    notices.add(key);
    log(line);
  };
  const refreshMs = () =>
    (Number(cfg.refreshMinutes) > 0 ? Number(cfg.refreshMinutes) : DEFAULT_REFRESH_MINUTES) * 60_000;
  const idleMs = () => Math.max(0, Number(cfg.pinIdleMinutes) || 0) * 60_000;
  const fresh = (entry) =>
    usable(entry) && now() - (entry.fetchedAt || 0) < refreshMs();
  const coolingDown = (model) =>
    failures.has(model) && now() - failures.get(model) < FAILURE_BACKOFF_MS;
  const waitFor = (pending) => {
    const timeout = Math.max(0, Number(cfg.firstRequestTimeoutMs) || 0);
    return timeout ? withTimeout(pending, timeout) : pending;
  };

  /** Memory first; a stale entry is replaced by a fresher one on disk. */
  function cached(model) {
    let entry = models[model];
    if (fresh(entry)) return entry;
    try {
      const disk = readSnapshot(dir).models[model];
      if (
        usable(disk) &&
        (!usable(entry) || (disk.fetchedAt || 0) > (entry.fetchedAt || 0))
      ) {
        models[model] = disk;
        entry = disk;
      }
    } catch {
      /* the disk snapshot is only a cache */
    }
    return usable(entry) ? entry : null;
  }

  function refresh(model) {
    if (inflight.has(model)) return inflight.get(model);
    const pending = Promise.resolve().then(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const url = nano ? nanoGPTCatalogURL(model) : endpointURL(model);
        const response = await fetchImpl(url, {
          headers: { accept: "application/json" },
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = await response.json();
        const endpoints = nano ? nanoGPTEndpoints(json) : json?.data?.endpoints;
        if (!Array.isArray(endpoints) || (!nano && endpoints.length === 0)) {
          throw new Error("no endpoints");
        }
        const entry = {
          endpoints: nano ? endpoints : endpoints.map(slimEndpoint),
          fetchedAt: now(),
        };
        models[model] = entry;
        failures.delete(model);
        try {
          saveSnapshotModel(dir, model, entry, cfg.maxSnapshotModels);
        } catch (error) {
          log(`snapshot-write-failed ${error?.message || error}`);
        }
        log(`refresh ${model}: ${endpoints.length} endpoints`);
        return entry;
      } catch (error) {
        failures.set(model, now());
        log(`refresh-failed ${model}: ${error?.message || error}`);
        return null;
      } finally {
        clearTimeout(timer);
        inflight.delete(model);
      }
    });
    inflight.set(model, pending);
    return pending;
  }

  /**
   * The catalog for a model. Fresh: returned. Stale: returned while a
   * background refresh runs. Older than HARD_STALE_PERIODS refreshes or
   * missing: the caller waits (bounded) so a new pin is not made on old
   * prices. A recent fetch failure skips both the wait and the refetch.
   */
  async function ensureModel(model, wait = true) {
    const entry = cached(model);
    if (entry && fresh(entry)) return entry;
    if (coolingDown(model)) return entry;
    const pending = refresh(model);
    const hardStale =
      !entry || now() - (entry.fetchedAt || 0) >= refreshMs() * HARD_STALE_PERIODS;
    if (!wait || !hardStale) return entry;
    return (await waitFor(pending)) || cached(model);
  }

  function refreshAll() {
    if (nano && (!cfg.enabled || cfg.nanoGPT !== true)) return;
    const known = Object.keys(models).filter(
      (model) => !cfg.models || cfg.models.includes(model)
    );
    const candidates = [...new Set([...seen, ...known])].slice(
      0,
      Math.max(1, Number(cfg.maxSnapshotModels) || 1)
    );
    for (const model of candidates) {
      if (!fresh(cached(model)) && !coolingDown(model)) refresh(model);
    }
  }

  function persistPins(force) {
    const t = now();
    if (!force && t - lastPinPersist < PIN_PERSIST_MS) return;
    lastPinPersist = t;
    try {
      pins = { ...savePins(dir, pins, t, idleMs(), harness) };
    } catch (error) {
      log(`pins-write-failed ${error?.message || error}`);
    }
  }

  function writeStatus(key, row) {
    const signature = `${row.model}|${row.order.join(",")}|${row.pinned}`;
    const last = statusWritten.get(key);
    if (
      last &&
      last.signature === signature &&
      row.updatedAt - last.at < STATUS_PERSIST_MS
    ) {
      return;
    }
    try {
      saveStatus(dir, { [key]: row }, row.updatedAt);
      statusWritten.set(key, { signature, at: row.updatedAt });
    } catch (error) {
      log(`status-write-failed ${error?.message || error}`);
    }
  }

  function setup() {
    const t = now();
    let expired = false;
    for (const [key, pin] of Object.entries(pins)) {
      if (!pinFresh(pin, t, idleMs())) {
        delete pins[key];
        expired = true;
      }
    }
    if (expired) persistPins(true);
    log(
      `setup ${harness} cached=${Object.keys(models).length} ` +
        `pins=${Object.keys(pins).length} refresh=${cfg.refreshMinutes}m ` +
        `pinIdle=${cfg.pinIdleMinutes}m models=${
          cfg.models ? cfg.models.join(",") : "all"
        }`
    );
    if (Number(cfg.refreshMinutes) > 0 && !timers.length) {
      timers = [
        unref(setTimeout(refreshAll, KICK_DELAY_MS)),
        unref(
          setInterval(refreshAll, Math.max(5, Number(cfg.refreshMinutes)) * 60_000)
        ),
      ];
    }
  }

  function stop() {
    for (const timer of timers) clearTimeout(timer);
    timers = [];
  }

  /**
   * Decide the provider preferences for one request.
   * Returns null when the request should be left untouched.
   */
  async function route({
    model,
    provider,
    hasTools = false,
    outputBudget = 0,
    sessionID = null,
    parentSessionID = null,
  } = {}) {
    if (!cfg.enabled || (nano && cfg.nanoGPT !== true)) return null;
    if (!isBackendModelId(backend, model)) return null;
    if (cfg.models && !cfg.models.includes(model)) return null;
    const configured = requestFor(cfg, model);
    const existing = isObject(provider) ? provider : {};
    const policy = nano
      ? nanoGPTPolicy(provider, configured, cfg.minUptime)
      : effectivePolicy(existing, configured);
    if (!policy) return null;
    seen.add(model);

    const meta = await ensureModel(model, true);
    if (!meta) return null;

    const endpoints = nano && outputBudget > 0
      ? meta.endpoints.filter((endpoint) => !(endpoint.max_output_tokens < outputBudget))
      : meta.endpoints;
    const key = sessionID && cfg.pinSessions ? `${sessionID}|${model}` : null;
    const rankOptions = (requireTools) => ({
      usage: usageFor(cfg, model),
      quantizations: policy.quantizations,
      maxPrice: policy.maxPrice,
      exclude: cfg.exclude,
      byok: nano ? undefined : cfg.byok,
      fee: nano ? undefined : cfg.openrouterFee,
      minUptime: cfg.minUptime,
      requireImplicitCaching: cfg.requireImplicitCaching,
      requireTools,
    });
    const filters = { only: existing.only, ignore: existing.ignore };
    let options = rankOptions(hasTools || Boolean(key));
    let candidates = filterRows(rankEndpoints(endpoints, options), filters);
    if (!candidates.length && key && !hasTools) {
      options = rankOptions(false);
      candidates = filterRows(rankEndpoints(endpoints, options), filters);
    }
    if (!candidates.length) {
      once(`no-eligible|${model}`, `no-eligible ${model}: request left unchanged`);
      return null;
    }

    const t = now();
    let pin = key ? pins[key] : null;
    if (pin && !pinFresh(pin, t, idleMs())) {
      delete pins[key];
      persistPins(true);
      log(`pin expired ${sessionID} ${model} -> ${pin.provider}`);
      pin = null;
    }

    let inherited = null;
    if (key && !pin && parentSessionID) {
      const parent = pins[`${parentSessionID}|${model}`];
      if (parent && pinFresh(parent, t, idleMs())) inherited = parent;
    }
    const anchor = pin || inherited;

    const configPins = list(cfg.pins?.[model]);
    let rows = chooseOrder(candidates, {
      pins: configPins,
      sessionPin: anchor ? anchor.provider : null,
      chosen: key ? null : chosen.get(model) || null,
      hysteresis: cfg.hysteresis,
      maxCandidates: cfg.maxCandidates,
    });
    if (!rows.length) return null;

    if (anchor?.endpoint && anchor.provider === rows[0].slug && anchor.endpoint !== rows[0].tag) {
      const variant = endpoints.find(
        (endpoint) => isObject(endpoint) && String(endpoint.tag) === anchor.endpoint
      );
      const variantRow =
        variant && ineligibleReason(variant, options) === null
          ? filterRows(rankEndpoints([variant], options), filters)[0]
          : null;
      if (variantRow) {
        rows = [variantRow, ...rows.slice(1)];
      } else {
        log(`pin variant ${sessionID} ${model} ${anchor.endpoint} -> ${rows[0].tag} | variant not eligible`);
      }
    }

    const selected = rows[0];
    const best = candidates[0];
    const order = rows.map(endpointRef);
    // NanoGPT order is soft; only keeps fallback inside the eligible shortlist.
    const next = nano ? { order, only: order } : buildProvider(existing, order);
    Object.assign(next, policy.fill);

    if (key) {
      if (pin && pin.provider === selected.slug) {
        pins[key] = {
          ...pin,
          endpoint: endpointRef(selected),
          lastSeenAt: t,
          score: selected.score,
        };
        persistPins(false);
        if (best.slug !== selected.slug) {
          once(
            `${key}|kept|${best.slug}`,
            `pin kept ${sessionID} ${model} -> ${selected.slug} ${usd(selected.score)} | ` +
              `best ${best.slug} ${usd(best.score)} (cache protected)`
          );
        }
      } else {
        if (pin) {
          const reason = configPins.length ? "config pin" : "pinned provider not eligible";
          log(`pin forced ${sessionID} ${model} ${pin.provider} -> ${selected.slug} | ${reason}`);
        } else {
          const from =
            inherited && inherited.provider === selected.slug ? ` | from ${parentSessionID}` : "";
          log(`pin new ${sessionID} ${model} -> ${selected.slug} ${usd(selected.score)}${from}`);
        }
        pins[key] = {
          provider: selected.slug,
          endpoint: endpointRef(selected),
          createdAt: t,
          lastSeenAt: t,
          score: selected.score,
        };
        persistPins(true);
      }
    } else {
      chosen.set(model, { slug: selected.slug, score: selected.score, at: t });
    }

    const statusKey = sessionID || `${harness}:process`;
    const row = {
      harness,
      model,
      provider: selected.slug,
      providerName: selected.providerName,
      endpoint: endpointRef(selected),
      order,
      best: best.slug,
      pinned: Boolean(key),
      updatedAt: t,
    };
    writeStatus(statusKey, row);

    once(
      `route|${statusKey}|${model}|${selected.slug}`,
      `route ${statusKey} ${model} | ${order.join(" > ")} | ` +
        `replaced ${Array.isArray(existing.order) ? existing.order.join(" > ") : "(none)"} | ` +
        `${selected.slug} ${usd(selected.score)} prompt=${perMillion(selected.prompt)} ` +
        `cache_read=${perMillion(selected.cacheRead)} completion=${perMillion(selected.completion)}`
    );

    return { provider: next, selected, best, order, pinned: Boolean(key) };
  }

  return {
    harness,
    backend,
    get config() {
      return cfg;
    },
    setConfig(next) {
      cfg = next;
    },
    log,
    setup,
    stop,
    route,
    cached,
    ensureModel,
    refresh,
    refreshAll,
    pins: () => pins,
  };
}
