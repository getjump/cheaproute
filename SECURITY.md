# Security policy

## Scope

cheaproute runs inside OpenCode, omp and Hermes Agent with the user's
permissions. Relevant
issues include:

- anything that could leak prompts, API keys or request headers;
- a request modification beyond the `provider` block;
- installer or uninstaller behavior that writes or deletes files outside the
  documented locations;
- state-file handling that a local attacker could abuse (symlinks, path
  injection through model ids or session ids).

Pricing mistakes, an unexpected endpoint choice and catalog parsing bugs are
normal bugs; please use the issue tracker for those.

## What cheaproute touches

| Access | Where |
|---|---|
| network | public, unauthenticated model catalogs on `openrouter.ai` and (when selected) `api.nano-gpt.com`; `rank` on OpenRouter also fetches `https://models.dev/api.json` (never the routing hooks) |
| request | `provider` field of OpenRouter and opt-in NanoGPT generation requests (OpenCode: the JSON body is re-serialized and stale length/encoding headers dropped, see `docs/how-it-works.md`) |
| writes | `~/.local/state/cheaproute`, `~/.local/share/cheaproute/runtime`, `~/.config/cheaproute/config.json`, one entry in `opencode.jsonc` or `opencode.json` (plus its last 3 `.bak.cheaproute-*` backups), two wrappers in `~/.omp/agent`, the plugin files in `$HERMES_HOME/plugins/cheaproute` |
| runs | `hermes plugins enable` / `disable cheaproute`, on `install` / `uninstall --hermes` only |

It never reads the API key, the `Authorization` header or message content.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability
reporting ("Report a vulnerability" in the Security tab of the repository).
Include the version, the harness and version, and steps to reproduce.

You can expect an acknowledgement within a week. Fixes are released as a patch
version and noted in the changelog once users can upgrade.
