#!/usr/bin/env node

/**
 * cheaproute CLI: install, verify, inspect.
 *
 * No dependencies. The installers only touch native harness locations:
 * OpenCode's `opencode.jsonc` plugin list and omp's `hooks/pre` + `extensions`.
 */

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  VERSION,
  doctor,
  initConfig,
  install,
  printStatus,
  uninstall,
} from "../src/installer.js";
import { configPath, hermesHome } from "../src/paths.js";
import { loadConfig } from "../src/config.js";
import { formatRanking, rankModel } from "../src/rank.js";

const HELP = `cheaproute ${VERSION}

Route OpenRouter or opt-in NanoGPT requests to the cheapest endpoint for a
cache-heavy token mix and pin each session to it in OpenCode, omp and Hermes.

USAGE
  cheaproute install [--opencode] [--omp] [--hermes] [--no-status] [--dry-run]
  cheaproute uninstall [--opencode] [--omp] [--hermes] [--purge] [--dry-run]
  cheaproute doctor
  cheaproute status [--json]
  cheaproute rank <model> [--backend openrouter|nanogpt] [--harness opencode|omp|hermes] [--no-tools] [--cached] [--json]
  cheaproute config <path|show|init> [--force]
  cheaproute version

INSTALL
  --opencode       only the OpenCode server + TUI plugin
  --omp            only the omp routing hook and status extension
  --hermes         only the Hermes plugin (needs the hermes command)
  --all            every harness (the default; Hermes only when
                   $HERMES_HOME or ~/.hermes exists)
  --no-opencode    skip OpenCode
  --no-omp         skip omp
  --no-hermes      skip Hermes
  --no-status      skip the omp status extension
  --dry-run        print every change without writing

UNINSTALL
  --purge          also remove config.json and the state files

RANK
  Shows the ranking a new session would get for <model>, using the
  configuration of --harness (default: opencode). The default backend is
  OpenRouter; --backend nanogpt previews NanoGPT pay-as-you-go rates without
  sending an inference request. --cached reads only that backend's snapshot.
  --no-tools ranks for a request without tools.

GLOBAL
  --config <file>  use this config file (same as CHEAPROUTE_CONFIG)

PATHS
  config: ~/.config/cheaproute/config.json (override: CHEAPROUTE_CONFIG)
  state:  ~/.local/state/cheaproute (override: CHEAPROUTE_STATE)

SEE ALSO
  https://github.com/getjump/cheaproute    docs and issues
  https://bench.getjump.me                 which model to route, per agent role
`;

const TARGETS = ["opencode", "omp", "hermes"];

/** Named targets narrow the run; with none named every harness is selected. */
function selection(values) {
  const named = TARGETS.filter((name) => values[name]);
  const picked = Object.fromEntries(
    TARGETS.map((name) => [
      name,
      !values[`no-${name}`] && (values.all || !named.length || values[name]),
    ])
  );
  picked.hermes = picked.hermes && (values.hermes || existsSync(hermesHome()));
  return picked;
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      opencode: { type: "boolean", default: false },
      omp: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "no-opencode": { type: "boolean", default: false },
      "no-omp": { type: "boolean", default: false },
      hermes: { type: "boolean", default: false },
      "no-hermes": { type: "boolean", default: false },
      "no-status": { type: "boolean", default: false },
      "no-tools": { type: "boolean", default: false },
      cached: { type: "boolean", default: false },
      purge: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
      config: { type: "string" },
      harness: { type: "string", default: "opencode" },
      backend: { type: "string", default: "openrouter" },
    },
  });

  if (values.config) process.env.CHEAPROUTE_CONFIG = values.config;
  const command = positionals[0] || "help";

  if (values.version || command === "version") {
    console.log(VERSION);
    return 0;
  }
  if (values.help || command === "help") {
    console.log(HELP);
    return 0;
  }

  const selected = selection(values);

  switch (command) {
    case "install":
      return install({
        opencode: selected.opencode,
        omp: selected.omp,
        hermes: selected.hermes,
        status: !values["no-status"],
        dryRun: values["dry-run"],
      });
    case "uninstall":
      return uninstall({
        opencode: selected.opencode,
        omp: selected.omp,
        hermes: selected.hermes,
        purge: values.purge,
        dryRun: values["dry-run"],
      });
    case "doctor":
      return doctor();
    case "status":
      return printStatus({ json: values.json });
    case "rank": {
      const model = positionals[1];
      if (!model) {
        console.error("usage: cheaproute rank <model> [--backend openrouter|nanogpt] [--harness opencode|omp|hermes]");
        return 1;
      }
      if (!TARGETS.includes(values.harness)) {
        console.error(`unknown harness: ${values.harness}`);
        return 1;
      }
      const result = await rankModel({
        model,
        harness: values.harness,
        backend: values.backend,
        tools: !values["no-tools"],
        cached: values.cached,
      });
      console.log(values.json ? JSON.stringify(result, null, 2) : formatRanking(result));
      return result.error ? 1 : 0;
    }
    case "config": {
      const sub = positionals[1] || "show";
      if (sub === "path") {
        console.log(configPath());
        return 0;
      }
      if (sub === "init") {
        return initConfig({ force: values.force, dryRun: values["dry-run"] });
      }
      if (sub === "show") {
        console.log(JSON.stringify(loadConfig(), null, 2));
        return 0;
      }
      console.error(`unknown config subcommand: ${sub}`);
      return 1;
    }
    default:
      console.error(`unknown command: ${command}\n`);
      console.error(HELP);
      return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[cheaproute] ${error?.message || error}`);
    process.exitCode = 1;
  });
