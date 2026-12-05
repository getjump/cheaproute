# How it works

## Architecture

```
OpenCode server plugin --+                      +-- snapshot.json (catalog cache)
  (http.request hook)    |                      +-- pins.json / omp-pins.json
                         +--> engine.route() ---+-- status.json --> TUI footer / omp status
omp hook ----------------+   (src/engine.js)    +-- router.log / omp-router.log
  (before_provider_request)       |
                                  +--> router.js (pure scoring, no I/O)
```

- `src/router.js`: pure functions. Eligibility, scoring, ordering, the
  effective request policy. No I/O, fully unit-tested.
- `src/engine.js`: the routing engine both harnesses share. Catalog cache and
  refresh, session pins, status rows, logs. Injected `fetch`, clock and state
  directory make it testable without network or a real home.
- `src/opencode/server.js`, `src/omp/hook.js`: thin adapters. They extract
  `{model, provider, tools, sessionID}` from the harness event, call
  `engine.route()`, and write `provider` back. Nothing else.
- `src/opencode/tui.js`, `src/omp/status.js`: read `status.json` and render
  the label. They never route.

Both harnesses run the same decision code with the same config shape, so the
same config and usage mix produce the same endpoint in OpenCode and omp.

Hermes is Python, so `hermes/cheaproute/` is a port of the router, config,
state and engine modules behind an `llm_request` middleware. A shared golden
fixture (`test/fixtures/parity.json`, recorded from the JavaScript engine)
is replayed by both test suites, so the port cannot drift silently. See
[hermes.md](hermes.md).

## The two decisions

1. **Which endpoint is cheapest for this workload?** A new session ranks every
   eligible endpoint by the projected cost of its token mix.
2. **Should an active session keep its endpoint?** Yes, while the endpoint is
   still eligible and the session is not idle. A cheaper endpoint found by a
   later refresh is used by new sessions only.

The second decision protects the warm prompt cache. Caches are per provider and
keyed by the prompt prefix; switching endpoints re-bills the prefix as uncached
input.

## Scoring

The OpenRouter catalog (`GET /api/v1/models/<model>/endpoints`) reports USD per token:
`pricing.prompt`, `pricing.input_cache_read`, `pricing.completion`.

```
score = usage.uncachedInput * prompt
      + usage.cacheRead     * input_cache_read
      + usage.output        * completion
```

An endpoint without `input_cache_read` is scored with `prompt` for cache reads.
Endpoints paid from OpenRouter credits are multiplied by `1 + openrouterFee`;
providers listed in `byok` are not (see [BYOK](#byok)).
For NanoGPT the model-specific `/api/models/<encoded-model>/providers`
catalog reports USD **per thousand** tokens. cheaproute converts eligible
provider rates to per-token prices before scoring. The selection markup is
already included, so no OpenRouter credit fee is applied.

Ignored on purpose:

- `discount`: an advertised discount, not the billed base rate.
- `pricing.overrides`: time-window and context-tier variants. They make the
  ranking unstable and rarely change the top choice for a cache-heavy mix.

A provider can expose several endpoints (`deepinfra/fp8` and
`deepinfra/fp8/flex`). Only one per provider is ranked: the default tier is
preferred over a `service_tier` variant such as flex, then the cheapest. So
`order` never lists the same provider twice.

## Eligibility

An endpoint is ranked only when all of these hold. `cheaproute rank` shows the
first failing reason for every filtered endpoint.

| Check | Source |
|---|---|
| `status >= 0` | catalog |
| has prompt and completion prices | catalog |
| `supports_implicit_caching` is not `false` | `requireImplicitCaching` |
| quantization in the effective `quantizations` | request, then config |
| prompt/completion price within the effective `max_price` | request, then config |
| uptime at least `minUptime` (when reported) | config |
| supports tools, when the request has tools or belongs to a pinned session | request |
| not in `exclude` (slug or tag) | config |
| allowed by `only` / not in `ignore` (slug or tag) | request |

## Writing the request

```
provider.order = top maxCandidates endpoint tags, pinned endpoint first
provider.sort  = removed (conflicts with order)
other fields   = kept from the request; config fills only missing ones
```

On OpenRouter, endpoint tags (`tenstorrent/fp8`) are exact. A bare slug (`tenstorrent`) would
also match the provider's other variants.

If nothing is eligible, the request is left unchanged and `no-eligible` is
logged once per model.

Filters such as `exclude`, `minUptime` and the tool and caching checks decide
what goes into `order`; they are not sent upstream. With fallbacks on
(OpenRouter's default), OpenRouter can still fall back to an endpoint outside
`order`. To forbid a provider upstream, put it in `ignore` in the harness's
own provider options, or set `request.allowFallbacks` to `false`.

omp and Hermes hand the hook a parsed body. OpenCode hands it a `Request`, so
the adapter re-serializes the JSON body with the new `provider` field and
drops `content-length`, `content-encoding` and `transfer-encoding`, which no
longer match; other headers, the URL and the abort signal are kept. A body
that is not JSON is passed through untouched.

## BYOK

OpenRouter passes endpoint prices through without markup and charges a fee
when you buy credits: 5.5% by card, 5% by crypto. A provider key added in
OpenRouter (BYOK) is billed by the provider itself; OpenRouter takes no fee up
to $25,000 a month of list-price usage and 5% above that. A BYOK endpoint up to
about 5% pricier in the catalog therefore costs less, and `byok` lets the
ranking see that.

This matters because of how OpenRouter combines keys with `order`: the order
decides which provider is tried first, and within each named provider your key
is tried before OpenRouter's shared capacity. An explicit `order` outranks the
priority your keys get without one. Without `byok`, cheaproute can rank a
shared endpoint above the provider you hold a key for and so route around it.

Caveats:

- The score uses OpenRouter's catalog price. Your key is billed at the
  provider's own price; `cheaproute rank` shows it in the `direct` column when
  models.dev lists that provider and model.
- When your key is rate limited or fails, OpenRouter falls back to the same
  provider's shared capacity (the default key setting), billed in credits.
  That is a different account at the provider, so the prompt cache most likely
  starts cold (OpenRouter does not document it).
- A key set to "Never use any other provider or key for this key's models"
  overrides `order` and `only`; cheaproute's choice is then ignored for those
  models.
- Keys are configured per provider. `byok` matches a provider slug or a full
  endpoint tag.

## Pin lifecycle

A pin is keyed by `session id + model` and stores the provider slug, the exact
endpoint tag, `createdAt` and `lastSeenAt`.

| Situation | Result | Log |
|---|---|---|
| first request of a session | pin the current best | `pin new` |
| pinned endpoint still eligible | keep it first | `pin kept ... (cache protected)` once, when a cheaper one appears |
| pinned endpoint no longer eligible | re-pin to the current best | `pin forced ... pinned provider not eligible` |
| a static `pins` entry wins | re-pin to it | `pin forced ... config pin` |
| idle longer than `pinIdleMinutes` | drop, then pin the current best | `pin expired` |
| pinned variant gone, same provider | move to its current best variant | `pin variant` |
| omp side request (`<session>:side:...`), first request | start on the parent session's endpoint while the parent pin is live and eligible | `pin new ... from <session>` |

A pin stores the exact endpoint tag and keeps it even when another variant of
the same provider (another quantization or tier) becomes cheaper. A session's
requests without tools (titles, summaries) are ranked like its tool requests,
so they never pin an endpoint the session's tool calls cannot use.

`pinIdleMinutes` defaults to 60. Provider prompt caches expire within minutes
to an hour, and OpenRouter's own sticky routing uses a similar idle window;
setting `provider.order` turns that native stickiness off for the request, so
cheaproute's pin takes its place.

Requests without a session id are not pinned. They use a process-level choice
with `hysteresis`: switch only when the best endpoint is at least 5% cheaper.

## Catalog cache

- Fetched on the first request for a model, then every `refreshMinutes` in the
  background. Concurrent first requests share one fetch.
- A cold first request waits at most `firstRequestTimeoutMs` (`0`: until the
  fetch ends, at most 10 seconds); after that it is sent unchanged and the
  next request uses the result. A catalog older than two refresh periods (for
  example a snapshot from last week) is awaited the same way, so a new session
  is pinned on current prices when they can be fetched. If the fetch fails or
  times out, the old catalog is used rather than none.
- After a failed fetch, requests for that model neither wait nor refetch for
  2 minutes; a stale catalog keeps being used meanwhile.
- `refreshMinutes: 0` turns off the background timer only: a catalog is
  still refetched on demand once it is 30 minutes old.
- Stored trimmed (only the fields scoring reads) in `snapshot.json`. A new
  process reads it instead of refetching, so restarting OpenCode or starting
  omp next to it does not hit the API again.

## Cross-process state

Several OpenCode processes, omp and Hermes can run at once. Every state write re-reads
the file, merges by timestamp (`lastSeenAt` for pins, `updatedAt` for status,
`fetchedAt` for the catalog), and replaces it atomically through a unique temp
file. A torn file reads as empty instead of crashing. The merge is not
locked: two processes writing at the same moment can drop each other's newest
pins. A lost pin only costs a re-rank, and with it possibly one cold cache, for
that session.

Pin `lastSeenAt` updates are written at most once a minute per process; new,
forced and expired pins are written immediately.

## Status label

After a routed request the engine writes the session's row:

```json
{
  "sessions": {
    "ses_...": {
      "harness": "opencode",
      "model": "deepseek/deepseek-v4.1-flash-1017",
      "provider": "tenstorrent",
      "providerName": "Tenstorrent",
      "endpoint": "tenstorrent/fp8",
      "order": ["tenstorrent/fp8", "pareto-inference/fp8"],
      "best": "tenstorrent",
      "pinned": true,
      "updatedAt": 1796151313418
    }
  }
}
```

The OpenCode TUI plugin renders it after the `prompt.footer.status` slot. The
omp extension calls `ctx.ui.setStatus("cheaproute", ...)` on session and agent
events and once a second. A session only ever shows its own row.

## Failure model

Every layer fails open:

| Failure | Effect |
|---|---|
| config missing or invalid | defaults; `doctor` reports it |
| catalog fetch fails or times out | request unchanged; `refresh-failed` logged |
| request body is not JSON | request unchanged |
| nothing eligible | request unchanged; `no-eligible` logged |
| state or status write fails | routing continues; the error is logged |
| plugin throws | request unchanged; `hook-error` logged |

The static provider preferences in `opencode.jsonc` or omp `models.yml` remain
the fallback in every case.
