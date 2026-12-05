# Hermes

cheaproute ships a Python plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent).
It makes the same decisions as the OpenCode and omp integrations and shares
their config, catalog cache and status file.

## Install

```sh
cheaproute install --hermes   # or plain `install` when ~/.hermes exists
cheaproute doctor
```

The installer copies the plugin files to `$HERMES_HOME/plugins/cheaproute`
(default `~/.hermes/plugins/cheaproute`) and runs
`hermes plugins enable cheaproute`. The plugin declares no capabilities, so
there is no consent prompt. Hermes asks a running gateway to load the plugin
right away; restart open `hermes` chat sessions to pick it up there.

If `hermes` is not on `PATH`, set `CHEAPROUTE_HERMES_BIN`. When the enable
command fails, the files stay in place and the installer prints the command to
run yourself. `cheaproute uninstall --hermes` runs `hermes plugins disable
cheaproute` and removes the plugin files by name.

Requirements: Python 3.11+ (Hermes' own interpreter), standard library only.

## What it does

The plugin registers an `llm_request` middleware. For every main-loop request
to OpenRouter (or to [NanoGPT after opting in](../README.md#nanogpt)) it:

1. reads `model`, `tools` and `extra_body.provider` from the request Hermes
   built;
2. ranks the endpoints for the model with the effective usage mix and policy;
3. writes `extra_body.provider` back with the new `order` and the policy fields
   the request did not set.

Requests to other providers are returned untouched. Any exception is logged as
`hook-error` in `hermes-router.log`, and Hermes sends the request unchanged.

**Pin key.** Hermes puts a sticky key for OpenRouter in `extra_body.session_id`.
It survives context compression and session rotation, so it is the pin key;
the middleware's own `session_id` is the fallback. A conversation therefore
keeps its endpoint across compression, which is when the prompt cache matters
most.

NanoGPT uses the Hermes session ID. Its middleware manages Chat Completions
only. Keep `hermes.nanoGPT` off if you rely on routing headers injected by the
SDK (such as `model.default_headers` or a custom provider's `extra_headers`):
the Hermes request hook cannot see those defaults. Routing overrides visible
in the request itself are left untouched.

## OpenRouter `provider_routing` and cheaproute

Hermes' `provider_routing` (including `provider_routing.models.<model>`) builds
`extra_body.provider` before the middleware runs. The usual request-wins rule
applies:

| Hermes key | With cheaproute |
|---|---|
| `order` | replaced by the ranking |
| `sort` | removed (it conflicts with `order`) |
| `only`, `ignore` | honored: excluded endpoints are not ranked |
| `data_collection`, `require_parameters` | kept as Hermes set them |
| `quantizations`, `max_price`, `allow_fallbacks` | Hermes cannot set these; cheaproute adds them from `request` |

A static `provider_routing.models.<model>` block is a reasonable fallback for
when the plugin is not loaded. Keep in mind that its `only` list also caps what
the plugin may choose; regenerate it from
`cheaproute rank <model> --harness hermes`, or drop `only` and let the plugin
choose from every eligible endpoint.

## Configuration

The `hermes` section works like `opencode` and `omp`:

```json
{
  "hermes": {
    "enabled": true,
    "usage": { "uncachedInput": 3000000, "cacheRead": 97000000, "output": 1000000 }
  }
}
```

`enabled` and every routing key are supported. There is no label: Hermes has
no status hook for it, and `cheaproute status` shows Hermes sessions instead.
A changed config file is picked up on the next request, without a restart.

State: `hermes-pins.json` and `hermes-router.log` in the state directory;
`snapshot.json` and `status.json` are shared with the other harnesses.

## How parity is kept

The Python package is a port of `src/router.js`, `src/config.js`,
`src/state.js` and `src/engine.js`. `test/parity-cases.mjs` defines routing
scenarios (pins, expiry, forced switches, variants, tools, child sessions,
request-wins, eligibility edges, fetch backoff, hard-stale catalogs).
`node scripts/parity.mjs --write` records the JavaScript engine's decisions in
`test/fixtures/parity.json`; the JavaScript and Python suites both replay that
file, and CI fails when either disagrees or the fixture is stale.

## Limitations

- **Auxiliary calls are not routed.** Titles, compression summaries, approval
  checks and similar side calls go through Hermes' auxiliary client, which does
  not run `llm_request` middleware and does not apply `provider_routing`
  either. OpenRouter's default routing serves them.
- **The catalog refreshes lazily**, on a request for that model, not on a
  timer. A stale catalog is used while it refreshes in the background; the
  first request for a model with no cached catalog waits up to
  `firstRequestTimeoutMs`.
- **The plugin runs inside Hermes.** A Hermes update that changes the
  middleware contract may disable routing; failures are logged and requests
  still go out unchanged.
