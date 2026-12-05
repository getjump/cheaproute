# cheaproute

[![test](https://github.com/getjump/cheaproute/actions/workflows/test.yml/badge.svg)](https://github.com/getjump/cheaproute/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/cheaproute)](https://www.npmjs.com/package/cheaproute)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Route OpenRouter or opt-in [NanoGPT](#nanogpt) requests to the cheapest
upstream endpoint for **your** token mix, and keep each session on that
endpoint so its prompt cache stays warm.

`cheaproute` is a native plugin for [OpenCode](https://opencode.ai), a native
hook + extension for [omp](https://github.com/can1357/oh-my-pi), and a Python
plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent). It is
not a proxy, it never sees your API key, and it only edits the `provider` block
of the request body.

It picks the endpoint for a model you already chose. To choose the model, see
[Choosing the model](#choosing-the-model).

```
new session      ->  rank endpoints by projected cost of your usage mix
                 ->  provider.order = [cheapest, next, ...]  and pin the session
active session   ->  same endpoint first, even if another became cheaper
idle > 60 min    ->  pin expires (the cache is cold anyway), re-rank
```

## Why

On OpenRouter the same model is usually served by many endpoints with very
different prices for uncached input, cache reads and output. Which one is
cheapest depends on your traffic, not on the list price:

| endpoint | prompt $/M | cache read $/M | 15% uncached | 3% uncached |
|---|---|---|---|---|
| A | 0.054 | 0.0024 | **cheapest** | 2nd |
| B | 0.075 | 0.0015 | 2nd | **cheapest** |

(Real catalog numbers for one model; output price is equal.)

OpenRouter's default load balancing is weighted toward low list prices and
does not weigh cache-read prices against your mix. Prompt caches are per
provider, so a mid-session switch re-bills the whole prefix as uncached input,
which usually costs more than the price difference that caused the switch.
`cheaproute` makes both decisions explicitly:

- a **new** session picks the cheapest eligible endpoint for your mix;
- an **active** session keeps its endpoint until it stops being eligible or
  goes idle for `pinIdleMinutes`.

## Quick start

Requirements: Node.js 22+, and OpenCode 2.4+, omp 19.4+ and/or Hermes Agent
(Python 3.11+).

```sh
npm install -g cheaproute
cheaproute install        # every harness found; --opencode, --omp or --hermes for one
cheaproute doctor         # verify the installation
```

`install` copies the runtime out of the installed package, so
`npx cheaproute install` works too. From a checkout, run
`node bin/cheaproute.js` instead of `cheaproute`.

Restart OpenCode, omp and open Hermes chats once. Then see what a new session
would get:

```sh
cheaproute rank deepseek/deepseek-v4.1-flash-1017
```

```
deepseek/deepseek-v4.1-flash-1017 (opencode): 5 eligible of 55 endpoints, live catalog from ...
usage weights: uncached=15000000 cache_read=85000000 output=1000000
filters: quantizations=["fp8"] max_price={"prompt":0.15,"completion":0.5}
credit fee: 5.5% on endpoints without a BYOK key; byok=[]

#  endpoint              projected  key      direct  prompt/M  cache/M  output/M
1  tenstorrent/fp8       $1.38      credits  -       0.0540    0.0024   0.3000
2  pareto-inference/fp8  $1.61      credits  -       0.0750    0.0015   0.3000
...
direct from the author: $1.53 at deepseek (deepseek-v4.1-flash, models.dev)
byok: a tenstorrent key in OpenRouter would bill $1.31 instead of $1.38 (-5.2%)

filtered out:
  quantization fp4 (7): ...
  prompt price above max_price (9): ...
```

The installer writes only to native plugin locations:

| Harness | Location | Written |
|---|---|---|
| OpenCode | `~/.config/opencode/opencode.jsonc`, `plugins` list | one `file://` entry for the runtime |
| omp | `~/.omp/agent/hooks/pre/cheaproute.ts` | 2-line generated wrapper |
| omp | `~/.omp/agent/extensions/cheaproute.ts` | 2-line generated wrapper (status) |
| Hermes | `~/.hermes/plugins/cheaproute/` | the Python plugin, enabled with `hermes plugins enable` |

The runtime is copied to `~/.local/share/cheaproute/runtime`; re-running
`install` updates it in place. The `opencode.jsonc` edit keeps comments and
formatting, is verified by re-parsing, and a backup is kept (last 3). If the
file cannot be edited safely, the installer prints the line to add and changes
nothing. `--dry-run` prints every change without writing. Hermes is
installed only when `$HERMES_HOME` or `~/.hermes` exists, or with `--hermes`;
see [docs/hermes.md](docs/hermes.md).

## Configure

Everything works with no config: every OpenRouter model is routed with a
generic cache-heavy mix and no extra filters. Tune it in
`~/.config/cheaproute/config.json` (`cheaproute config init` writes the
defaults):

```json
{
  "usage": { "uncachedInput": 4000000, "cacheRead": 96000000, "output": 1000000 },
  "request": {
    "quantizations": ["fp8"],
    "maxPrice": { "prompt": 0.15, "completion": 0.5 },
    "dataCollection": "deny"
  },
  "omp": { "models": ["deepseek/deepseek-v4.1-flash-1017"] }
}
```

- **`usage`** is the token mix to optimize: your uncached input, cache reads
  and output over a representative period. Only the ratio matters.
  `usageByModel` overrides it per model.
- **`request`** is the provider policy. It filters the ranking and is added to
  the request, but only for fields the request does not already set:
  preferences written in `opencode.jsonc`, omp `models.yml` or Hermes
  `provider_routing` always win. `requestByModel` overrides it per model.
- **`byok`** lists providers you added your own key for in OpenRouter. They
  are scored without OpenRouter's credit fee (`openrouterFee`, 5.5%), so the
  order does not route around your keys. See
  [BYOK](docs/how-it-works.md#byok).
- **`opencode`**, **`omp`** and **`hermes`** sections override any key for one
  harness.

See [docs/configuration.md](docs/configuration.md) for every key, and
[examples/](examples/) for complete files.

## NanoGPT

Preview provider prices without an API key or a generation charge:

```sh
cheaproute rank moonshotai/kimi-k2.6 --backend nanogpt
```

To route live requests, set `"nanoGPT": true` in `config.json` (or in just
one harness section). **Explicit provider selection is pay-as-you-go, even
on a subscription.** Leave this off to keep NanoGPT's normal billing and
routing. The projected cost uses NanoGPT's published provider rates, which
already include its selection markup; OpenRouter's credit fee and BYOK
settings do not apply. This is a comparison between selectable providers,
not a promise to beat NanoGPT's automatic route.

Existing explicit provider choices are left alone. For supported models, the
first provider in the managed order is the intended route, not proof of a cache
hit. See [NanoGPT provider selection](https://docs.nano-gpt.com/api-reference/miscellaneous/provider-selection).

## Status bar

OpenCode shows the pinned endpoint in the prompt footer, omp in its status
area:

```
DeepSeek V4.1 Flash 1017 OpenRouter   via Tenstorrent
```

The label is the endpoint cheaproute put first for this session. It is hidden
for other providers. `cheaproute status` prints the same rows in a shell, and
is the only view for Hermes, which has no status hook.

## CLI

```
cheaproute install [--opencode] [--omp] [--hermes] [--no-status] [--dry-run]
cheaproute uninstall [--opencode] [--omp] [--hermes] [--purge] [--dry-run]
cheaproute doctor                      config, runtime version, entry points, state
cheaproute status [--json]             last routed endpoint per session
cheaproute rank <model> [--backend openrouter|nanogpt] [--harness opencode|omp|hermes] [--no-tools] [--cached] [--json]
cheaproute config <path|show|init>
```

`--config <file>` (or `CHEAPROUTE_CONFIG`) selects another config file.
Exit codes: `0` ok, `1` something needs attention.

## Uninstall

```sh
cheaproute uninstall           # entry points + runtime
cheaproute uninstall --purge   # also config.json and state files
```

Uninstall removes only files cheaproute created, by name. It never deletes a
directory recursively, so a misdirected `CHEAPROUTE_*` variable cannot take
other files with it. Hand-edited wrappers are left in place with a warning.

## Privacy and safety

- The routing hooks make one kind of network call: a public, unauthenticated
  GET of `openrouter.ai/api/v1/models/<model>/endpoints` or, for NanoGPT,
  `api.nano-gpt.com/api/models/<encoded-model>/providers`. OpenRouter ranks
  also download the public `models.dev/api.json` for direct prices. No
  prompt, key or session data is sent anywhere by cheaproute.
- Nothing from your prompts is stored. State files contain session ids, model
  ids, endpoint names and timestamps.
- Every hook fails open: a catalog, parse, config or state error leaves the
  request exactly as the harness built it.

## Limitations

- **The label is the intended endpoint, not proof of the served one.**
  OpenRouter's chat response does not say which endpoint served it. With
  `allowFallbacks` on (OpenRouter's default), a failing endpoint falls back to
  the next in `order`.
- **Setting `provider.order` turns off OpenRouter's own sticky routing** for
  that request. cheaproute's pin replaces it; `pinIdleMinutes` (default 60)
  mirrors OpenRouter's idle window.
- **`dataCollection` is enforced by OpenRouter, not locally.** The catalog does
  not expose data policies, so `rank` cannot show which endpoints a `deny`
  would remove.
- Prices refresh every `refreshMinutes` (30). A new price affects new sessions
  only; pinned sessions keep their endpoint by design.
- `pricing.discount` and time- or context-tiered `pricing.overrides` are
  ignored; the base rates are what most requests are billed at.
- **BYOK endpoints are scored at OpenRouter's catalog price**, not at the
  provider's own price, and a key that fails falls back to OpenRouter's shared
  capacity for that provider, likely with a cold cache.
- **Hermes auxiliary calls are not routed** (titles, compression summaries,
  approvals): they bypass Hermes' request middleware. See
  [docs/hermes.md](docs/hermes.md#limitations).

## Choosing the model

cheaproute answers "which endpoint", not "which model". For the model,
[bench.getjump.me](https://bench.getjump.me) (same author) publishes benchmark
scores with 95% intervals, OpenRouter prices, and model picks per agent role
(`default`, `smol`, `plan`, ...) in a quality and a value profile. Its
zero-dependency client writes the picks into omp or OpenCode configs:

```sh
curl -fsSLO https://bench.getjump.me/cli/llm-benches.mjs
node llm-benches.mjs diff --agent opencode --profile value   # dry run
```

cheaproute then routes whichever OpenRouter model each role ends up with.

## How it works

[docs/how-it-works.md](docs/how-it-works.md) covers the scoring formula, the
pin lifecycle, cross-process state and the failure model;
[docs/hermes.md](docs/hermes.md) covers the Hermes plugin.

## Contributing

Bug reports with `cheaproute doctor` output are the most useful. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
