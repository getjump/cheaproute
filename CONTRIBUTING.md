# Contributing

Thanks for helping. Bug reports, harness compatibility fixes and catalog edge
cases are the most valuable contributions.

## Reporting a bug

Open an issue with the bug template and include:

- `cheaproute version` and `cheaproute doctor` output;
- the OpenCode, omp or Hermes Agent version;
- the relevant lines of `~/.local/state/cheaproute/router.log`,
  `omp-router.log` or `hermes-router.log` (they contain session ids and model
  names, no prompts);
- `cheaproute rank <model> --json` if the ranking looks wrong.

## Development

No dependencies, no build step. Node.js 22+; Python 3.11+ for the Hermes
plugin.

```sh
npm run check        # syntax check of every shipped file, exports, versions
npm test             # JavaScript suites
npm run test:py      # Hermes plugin suites
npm run parity       # JavaScript and Python engines against the shared fixture
npm run pack:check   # what `npm pack` would ship
```

Tests never touch the real home directory: the engine takes an injected
`fetch`, clock and state directory, and the installer suites point `HOME`,
`XDG_*`, `OPENCODE_CONFIG_DIR` and `OMP_HOME` at a temporary directory.

To try a change in a real harness, run `node bin/cheaproute.js install` from
the checkout (it copies the runtime), restart the harness, and watch
`router.log`.

## Layout

| Path | Role |
|---|---|
| `src/router.js` | pure scoring, eligibility, ordering, request policy |
| `src/engine.js` | shared routing engine: catalog, pins, status, logs |
| `src/config.js` | config layering and validation |
| `src/state.js` | atomic, merge-on-write state files |
| `src/opencode/server.js` | OpenCode adapter (`http.request` hook) |
| `src/opencode/tui.js` | OpenCode footer label |
| `src/omp/hook.js` | omp adapter (`before_provider_request`) |
| `src/omp/status.js` | omp status label |
| `src/installer.js`, `src/jsonc.js` | install, uninstall, doctor; JSONC editing |
| `src/rank.js`, `bin/cheaproute.js` | CLI |
| `hermes/cheaproute/` | Hermes plugin: Python port of router, config, state and engine |
| `test/fixtures/parity.json` | golden decisions both engines must reproduce |

Routing behavior belongs in `router.js` (pure) or `engine.js` (stateful).
Adapters only translate harness events and must stay thin; a feature that
changes routing in one harness but not the others is a bug. A routing change
lands in both engines (`src/` and `hermes/cheaproute/`) with a parity case.

## Design rules

- No proxy, no gateway, no API key access. The only network call is the
  public endpoint catalog.
- Every hook fails open. A routing error must leave the request exactly as
  the harness built it.
- Preferences in the request win over cheaproute's config.
- State writes merge with the file by timestamp and replace it atomically.
- The status label is the intended endpoint; never present it as the served
  one.
- Uninstall removes only files cheaproute created, by exact name.
- Use the harness's native plugin mechanism, never a patched binary.

## Pull requests

- One topic per PR, with a test for any routing, state or installer change.
- `npm run check`, `npm test`, `npm run test:py` and `npm run parity` pass.
- User-visible changes get a line in `CHANGELOG.md` under "Unreleased".
- Keep the zero-dependency runtime: harnesses load it directly.
