# Configuration

One file serves every harness:

```
~/.config/cheaproute/config.json
```

| Variable | Overrides |
|---|---|
| `CHEAPROUTE_CONFIG` | the config file path (also `--config <file>`) |
| `CHEAPROUTE_STATE` | the state directory, default `~/.local/state/cheaproute` |
| `CHEAPROUTE_INSTALL_DIR` | the runtime directory, default `~/.local/share/cheaproute` |
| `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_DATA_HOME` | the default roots above |
| `OPENCODE_CONFIG_DIR` | where the installer looks for `opencode.jsonc` |
| `OMP_HOME` | the omp root, default `~/.omp` |
| `HERMES_HOME` | the Hermes root, default `~/.hermes` |
| `CHEAPROUTE_HERMES_BIN` | the `hermes` command the installer runs |

A missing or malformed file means defaults; routing never fails because of
config. `cheaproute doctor` reports parse errors, unknown keys (usually typos)
and invalid values.

## Layering

```
defaults  <-  top-level keys  <-  "opencode" / "omp" / "hermes" section
```

Every routing key below can appear at the top level or inside a harness
section. A section only overrides the keys it sets. `request` merges per field,
so `"omp": { "request": { "allowFallbacks": false } }` keeps the top-level
quantizations.

Per-model entries apply on top of the harness view:

```
usage    <-  usageByModel[model]      (per weight)
request  <-  requestByModel[model]    (per field; null clears a filter)
```

## Routing keys

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` leaves every request untouched |
| `nanoGPT` | `false` | opt in to explicit NanoGPT provider selection (pay-as-you-go, not subscription usage) |
| `models` | `null` | model allowlist; `null` allows any routable model on enabled backends |
| `usage` | 15M / 85M / 1M | token weights for the cost score, see below |
| `usageByModel` | `{}` | per-model weights, e.g. `{ "vendor/model": { "uncachedInput": 4000000 } }` |
| `request` | no filters | provider policy, see below |
| `requestByModel` | `{}` | per-model policy |
| `exclude` | `[]` | provider slugs or endpoint tags never ranked or put in `order` (`"cohere"`, `"deepinfra/fp8/flex"`); see [fallbacks](how-it-works.md#writing-the-request) |
| `pins` | `{}` | static preference per model: `{ "vendor/model": ["tenstorrent"] }` |
| `byok` | `[]` | providers you added your own key for in OpenRouter (`["deepinfra"]`); scored without the credit fee, see [BYOK](how-it-works.md#byok) |
| `openrouterFee` | `0.055` | OpenRouter's fee on credit purchases (5.5% by card, 5% by crypto), added to the score of every endpoint outside `byok`; `0` ranks by catalog price alone |
| `pinSessions` | `true` | keep each session on its first endpoint |
| `pinIdleMinutes` | `60` | drop a session pin after this many idle minutes |
| `hysteresis` | `0.05` | for requests without a session id: switch only if 5% cheaper |
| `maxCandidates` | `8` | endpoints written to `provider.order` |
| `requireImplicitCaching` | `true` | skip endpoints that report no implicit prompt caching |
| `minUptime` | `0` | skip endpoints whose reported uptime (%) is lower |
| `refreshMinutes` | `30` | catalog refresh period; `0` disables the background timer (on-demand refresh after 30 minutes stays) |
| `firstRequestTimeoutMs` | `8000` | how long a request waits for a cold catalog before it is sent unchanged; `0` waits for the fetch (at most 10 s) |
| `maxSnapshotModels` | `12` | catalog entries kept in `snapshot.json` |
| `providerNames` | `{}` | label display names, e.g. `{ "tenstorrent": "TT" }` |
| `log` | `true` | write `router.log` / `omp-router.log` |
| `debug` | `false` | log every route, not only the first per session and endpoint |

## `usage`

Token counts, not dollars:

```json
{ "uncachedInput": 15000000, "cacheRead": 85000000, "output": 1000000 }
```

The score of an endpoint is

```
uncachedInput * prompt + cacheRead * input_cache_read + output * completion
```

with catalog prices in USD per token, so with real 30-day totals the score is
the projected 30-day cost. Only the ratio between the weights changes the
ranking. The uncached share is the key number: for one real model the top two
endpoints swap at about 4% uncached input.

## `request`

```json
{
  "quantizations": ["fp8"],
  "maxPrice": { "prompt": 0.15, "completion": 0.5 },
  "dataCollection": "deny",
  "allowFallbacks": true
}
```

| Key | Request field | Default | Meaning |
|---|---|---|---|
| `quantizations` | `quantizations` | `[]` | accepted quantizations; `[]` means any |
| `maxPrice` | `max_price` | `null` | USD per million tokens; a higher endpoint is skipped |
| `dataCollection` | `data_collection` | `null` | `"deny"` or `"allow"`; enforced by OpenRouter |
| `allowFallbacks` | `allow_fallbacks` | `null` | `false` makes `order` a hard list |

`null` means cheaproute does not set the field and OpenRouter's default
applies. snake_case names are accepted too.

**Dropping reduced precision.** `quantizations` is an allowlist; OpenRouter
has no exclude list for quantizations. `["fp8"]` alone drops every endpoint
that does not disclose its quantization, often including the model author's
own endpoint. To drop only 4- and 6-bit endpoints (`fp4`, `mxfp4`, `nvfp4`,
`int4`, `fp6`), list the rest and keep `unknown`:

```json
"quantizations": ["fp8", "mxfp8", "int8", "fp16", "bf16", "fp32", "unknown"]
```

`cheaproute rank <model>` lists what each choice filters out.

**Precedence.** The request built by the harness wins. If `opencode.jsonc` or
omp `models.yml` already sets `quantizations`, cheaproute ranks with that value
and does not overwrite it; the config only fills fields the request leaves
empty. The ranking always uses the effective values, so `cheaproute rank` and
the actual request agree.

On OpenRouter, cheaproute replaces `order` and removes `sort` (they conflict). It also
honors `only` and `ignore` already present in the request: endpoints they
exclude are not ranked.

NanoGPT does not replace an explicit provider choice. It does not interpret
OpenRouter's `dataCollection` policy or its short-window `minUptime` filter:
if either is configured (`dataCollection` not `null`, `minUptime` > 0),
the request is left as built. A managed order uses public NanoGPT provider
IDs, not OpenRouter endpoint tags.

## Harness sections

`opencode`:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | load the OpenCode server plugin |
| `statusBar` | `true` | show the label in the prompt footer |
| `label` | `"via {providerName}"` | label template |
| any routing key | top-level | OpenCode-only override |

`omp`:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | load the omp routing hook |
| `status` | `true` | show the label in omp's status area (`install --no-status` skips the extension) |
| `label` | `"via {providerName}"` | label template |
| any routing key | top-level | omp-only override |

`hermes`:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | route in the Hermes plugin |
| any routing key | top-level | Hermes-only override |

## Label templates

Placeholders: `{providerName}`, `{provider}` (slug), `{endpoint}` (tag),
`{model}`, `{harness}`, `{pinned}`.

```json
"label": "{providerName} {pinned}"
```

The display name comes from `providerNames`, then the catalog's
`provider_name`, then the slug.

## State files

All in `CHEAPROUTE_STATE`. Every write is a temp file plus rename, merged with
the file's current content by timestamp, so concurrent processes do not erase
each other's entries.
NanoGPT uses the same filenames under `CHEAPROUTE_STATE/nanogpt/`; a model or
session with the same ID on OpenRouter cannot reuse its snapshot or pin.

| File | Contents |
|---|---|
| `snapshot.json` | trimmed endpoint catalog per model, shared by all processes |
| `pins.json`, `omp-pins.json`, `hermes-pins.json` | session pins per harness |
| `status.json` | last decision per session, read by both status bars |
| `router.log`, `omp-router.log`, `hermes-router.log` | refreshes, new pins, forced re-pins (rotated at 1 MB) |
