# Changelog

## Unreleased

- Opt-in NanoGPT provider ranking and session pins in OpenCode, omp and Hermes.
  Preview pay-as-you-go provider rates with `rank --backend nanogpt` before
  enabling `"nanoGPT": true`. OpenRouter remains the default.

## 0.3.0

### Added

- Hermes Agent plugin (`hermes/cheaproute`): an `llm_request` middleware that
  ranks and pins OpenRouter endpoints like the OpenCode and omp integrations.
  Pins key on Hermes' OpenRouter sticky key, so a conversation keeps its
  endpoint across context compression.
- `install --hermes` / `uninstall --hermes`: copies the plugin to
  `$HERMES_HOME/plugins/cheaproute` and runs `hermes plugins enable` /
  `disable`. Selected by default when `$HERMES_HOME` or `~/.hermes` exists.
- `hermes` config section, `rank --harness hermes`, Hermes checks and pin
  counts in `doctor`.
- `byok` and `openrouterFee` (default `0.055`): endpoints of providers you
  added your own key for in OpenRouter are ranked without the credit purchase
  fee. Before, cheaproute's `order` could route around those keys, because an
  explicit `order` outranks OpenRouter's BYOK priority.
- `rank` shows whether each endpoint is paid by key or credits, the direct
  price of each provider and of the model's author from models.dev, and what a
  key would save on the cheapest endpoint.
- Parity fixture shared by the JavaScript and Python engines
  (`scripts/parity.mjs`, `test/fixtures/parity.json`), checked in CI together
  with the Python tests on 3.11 and 3.14.

### Changed

- Projected costs in `rank`, logs and the stored pin scores include the credit
  fee. Without `byok` the order is the same as before.
- Installable from npm: `npm install -g cheaproute`, then `cheaproute
  install`. The runtime is copied out of the package as before.
- `doctor` skips OpenCode and omp checks when neither the harness directory nor
  the runtime exists, instead of failing them.
- `install` no longer writes `config.json`: defaults apply until you run
  `cheaproute config init`, so later default changes reach installs that never
  customized anything.
- `rank` rejects ids that are not `vendor/model`.

### Fixed

- A price exactly at `max_price` was filtered out by float rounding.
- Endpoints that do not disclose a quantization never matched `"unknown"` in
  `quantizations`, although the docs recommend listing it.
- Negative catalog prices (`"-1"`, OpenRouter's "variable") ranked cheapest;
  such endpoints are now ineligible.
- Malformed model ids went into the catalog URL and log lines; they are now
  left untouched.
- `refreshMinutes: 0` made the catalog stale after one minute, so requests
  refetched it and blocked for up to the first-request timeout.
- OpenCode logged the start of a request body that was not JSON (the parse
  error quoted it).

### Removed

- The 0.1 upgrade path (removal of `.ts` runtime files, warnings about the
  pre-0.1 plugin names).

## 0.2.0

Routing is now one shared engine; OpenCode and omp make the same decision for
the same config.

### Changed

- **Request preferences win.** Fields already set in the request
  (`quantizations`, `max_price`, `data_collection`, `allow_fallbacks`) are no
  longer overwritten; the config only fills missing ones, and the ranking uses
  the effective values. `allow_fallbacks` is no longer forced to `true`.
- **Generic defaults.** `request` defaults to no filters (was fp8, a price cap
  and `data_collection: deny`). Configs that set `request` behave as before.
- **`pinIdleMinutes` defaults to 60** (was 1440), in line with provider cache
  lifetimes and OpenRouter's own sticky-routing window.
- `provider.order` lists exact endpoint tags (`tenstorrent/fp8`) instead of
  provider slugs.
- OpenCode honors `usageByModel`, `requestByModel` and its own `request`
  section, like omp.
- The omp runtime is plain JavaScript (`hook.js`, `status.js`); the generated
  `.ts` wrappers import it.

### Added

- `cheaproute rank <model>`: the ranking a new session would get, with the
  reason every other endpoint was filtered out. `--harness`, `--cached`,
  `--json`.
- `requestByModel` and `exclude`/`pins`/`only`/`ignore` matching by endpoint
  tag as well as slug.
- `doctor` reports config parse errors, unknown keys, prototype keys, a stale
  runtime or wrapper, and pins and cached models for both harnesses.
- The status label uses the catalog's provider name; `{endpoint}` placeholder.
- Catalog failures back off for 2 minutes instead of delaying every request;
  a catalog older than two refresh periods is refreshed before a new session
  is pinned.
- A pin keeps its exact endpoint variant; tool-less requests of a session no
  longer pin an endpoint without tool support.
- omp side requests (`<session>:side:...`) start on their parent session's
  endpoint, where the shared prompt prefix is already cached.
- `SECURITY.md`, issue and PR templates, `npm run pack:check` in CI.

### Fixed

- Installing into an `opencode.jsonc` without a `plugins` list produced
  invalid JSON; one-line files were silently not updated. The editor is now
  token-based and verifies its result, and an unsafe edit prints manual
  instructions instead of writing.
- "Already installed" was detected by any mention of `cheaproute`, including
  comments.
- `uninstall` and `--purge` deleted whole directories, which could remove
  unrelated files when `CHEAPROUTE_*` pointed at a shared directory. They now
  remove only known files and empty directories.
- Backups of `opencode.jsonc` accumulated; only the last 3 are kept.
- `uninstall` removed the runtime even when it could not remove the entry
  from `opencode.jsonc`; it now keeps the runtime and exits with 1.
- A config switched to `enabled: false` did not reach a hook registered by an
  earlier plugin setup.
- The omp status could show another session's endpoint.
- Each process overwrote the catalog snapshot with its own models; it is now
  merged per model and read by a new process before it fetches.
- Numeric config values given as `null` or booleans were read as numbers.

## 0.1.0

- Initial release: OpenCode server and TUI plugins, omp hook and status
  extension, cache-aware ranking, session pins, native installer.
