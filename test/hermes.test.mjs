import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { doctor, hermesEnabled, install, uninstall } from "../src/installer.js";

const SOURCE = new URL("../hermes/cheaproute/", import.meta.url);
const FILES = ["__init__.py", "config.py", "engine.py", "nanogpt.py", "router.py", "state.py", "plugin.yaml"];

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "cheaproute-hermes-"));
  const hermesHome = join(home, ".hermes");
  mkdirSync(hermesHome, { recursive: true });
  const log = join(home, "hermes-calls.log");
  const bin = join(home, "fake-hermes");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$@" >> "${log}"`,
      'if [ -n "$FAKE_HERMES_FAIL" ]; then echo "boom" >&2; exit 3; fi',
      'echo "Plugin $3 $2d."',
      "",
    ].join("\n")
  );
  chmodSync(bin, 0o755);
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    OPENCODE_CONFIG_DIR: join(home, ".config", "opencode"),
    OMP_HOME: join(home, ".omp"),
    HERMES_HOME: hermesHome,
    CHEAPROUTE_HERMES_BIN: bin,
  });
  for (const key of ["CHEAPROUTE_CONFIG", "CHEAPROUTE_STATE", "CHEAPROUTE_INSTALL_DIR", "FAKE_HERMES_FAIL"]) {
    delete process.env[key];
  }
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { home, hermesHome, plugin: join(hermesHome, "plugins", "cheaproute"), calls };
}

function quietly(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(" "));
  try {
    return { result: fn(), lines };
  } finally {
    console.log = original;
  }
}

test("install --hermes copies the plugin and enables it", () => {
  const box = sandbox();
  try {
    const { result, lines } = quietly(() => install({ opencode: false, omp: false, hermes: true }));
    assert.equal(result, 0);
    for (const name of FILES) {
      assert.deepEqual(readFileSync(join(box.plugin, name)), readFileSync(new URL(name, SOURCE)));
    }
    assert.deepEqual(box.calls(), ["plugins enable cheaproute"]);
    assert.ok(lines.some((line) => line.includes("hermes: Plugin cheaproute enabled.")));
    assert.ok(lines.at(-1).includes("restart open Hermes chats"));
    assert.equal(existsSync(join(box.home, ".local", "share", "cheaproute", "runtime")), false);

    const again = quietly(() => install({ opencode: false, omp: false, hermes: true }));
    assert.equal(again.result, 0);
    assert.ok(again.lines.some((line) => line.includes("already current")));
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("a failed enable keeps the files and prints the manual step", () => {
  const box = sandbox();
  try {
    process.env.FAKE_HERMES_FAIL = "1";
    const { result, lines } = quietly(() => install({ opencode: false, omp: false, hermes: true }));
    assert.equal(result, 1);
    assert.ok(existsSync(join(box.plugin, "engine.py")));
    assert.ok(lines.some((line) => line.includes("enable it yourself: hermes plugins enable cheaproute")));
    process.env.CHEAPROUTE_HERMES_BIN = join(box.home, "missing-hermes");
    assert.equal(quietly(() => install({ opencode: false, omp: false, hermes: true })).result, 1);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("a foreign plugin directory is left alone", () => {
  const box = sandbox();
  try {
    mkdirSync(box.plugin, { recursive: true });
    writeFileSync(join(box.plugin, "plugin.yaml"), "name: someone-else\n");
    assert.equal(quietly(() => install({ opencode: false, omp: false, hermes: true })).result, 1);
    assert.equal(existsSync(join(box.plugin, "engine.py")), false);
    assert.equal(quietly(() => uninstall({ opencode: false, omp: false, hermes: true })).result, 1);
    assert.equal(readFileSync(join(box.plugin, "plugin.yaml"), "utf8"), "name: someone-else\n");
    assert.deepEqual(box.calls(), []);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("doctor checks the Hermes plugin files and the enabled list", () => {
  const box = sandbox();
  try {
    let run = quietly(() => doctor());
    assert.ok(run.lines.some((line) => line.startsWith("FAIL Hermes plugin:") && line.includes("missing")));

    quietly(() => install({ opencode: false, omp: false, hermes: true }));
    writeFileSync(join(box.hermesHome, "config.yaml"), "plugins:\n  enabled:\n    - cheaproute\n");
    run = quietly(() => doctor());
    assert.ok(run.lines.includes(`ok   Hermes plugin: ${box.plugin}`));
    assert.ok(run.lines.includes("ok   Hermes enabled: plugins.enabled lists cheaproute"));
    assert.ok(run.lines.some((line) => /^ok {3}OpenCode: .* not found; skipped$/.test(line)));
    assert.ok(run.lines.some((line) => /^ok {3}omp: .* not found; skipped$/.test(line)));
    assert.equal(run.result, 0);

    writeFileSync(join(box.plugin, "router.py"), "stale\n");
    writeFileSync(join(box.hermesHome, "config.yaml"), "plugins:\n  enabled: []\n");
    run = quietly(() => doctor());
    assert.ok(run.lines.some((line) => line.startsWith("FAIL Hermes plugin: router.py stale")));
    assert.ok(run.lines.includes("FAIL Hermes enabled: run: hermes plugins enable cheaproute"));
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("uninstall --hermes disables the plugin and removes only its files", () => {
  const box = sandbox();
  try {
    quietly(() => install({ opencode: false, omp: false, hermes: true }));
    const cache = join(box.plugin, "__pycache__");
    mkdirSync(cache);
    writeFileSync(join(cache, "engine.cpython-314.pyc"), "");
    writeFileSync(join(cache, "other.cpython-314.pyc"), "");
    writeFileSync(join(box.plugin, "notes.txt"), "mine");

    assert.equal(quietly(() => uninstall({ opencode: false, omp: false, hermes: true })).result, 0);
    assert.deepEqual(box.calls(), ["plugins enable cheaproute", "plugins disable cheaproute"]);
    for (const name of FILES) assert.equal(existsSync(join(box.plugin, name)), false);
    assert.equal(existsSync(join(cache, "engine.cpython-314.pyc")), false);
    assert.ok(existsSync(join(cache, "other.cpython-314.pyc")));
    assert.ok(existsSync(join(box.plugin, "notes.txt")));

    rmSync(join(box.plugin, "notes.txt"));
    assert.equal(quietly(() => install({ opencode: false, omp: false, hermes: true })).result, 0);
    process.env.FAKE_HERMES_FAIL = "1";
    assert.equal(quietly(() => uninstall({ opencode: false, omp: false, hermes: true })).result, 1);
    assert.deepEqual(box.calls().slice(-2), ["plugins enable cheaproute", "plugins disable cheaproute"]);
    assert.deepEqual(readdirSync(box.plugin), ["__pycache__"]);
    rmSync(cache, { recursive: true });
    delete process.env.FAKE_HERMES_FAIL;
    quietly(() => install({ opencode: false, omp: false, hermes: true }));
    assert.equal(quietly(() => uninstall({ opencode: false, omp: false, hermes: true })).result, 0);
    assert.equal(existsSync(box.plugin), false);
  } finally {
    rmSync(box.home, { recursive: true, force: true });
  }
});

test("hermesEnabled reads the block and inline forms Hermes writes", () => {
  const ruamel = [
    "plugins:",
    "  clone_timeout_seconds: 300",
    "",
    "# =====",
    "# Model Configuration",
    "# =====",
    "  enabled:",
    "    - agent-importers",
    "    - cheaproute  # routing",
    "  disabled: []",
    "model:",
    "  enabled: true",
  ].join("\n");
  assert.equal(hermesEnabled(ruamel), true);
  assert.equal(hermesEnabled(ruamel.replace("    - cheaproute  # routing\n", "")), false);
  assert.equal(hermesEnabled("plugins:\n  enabled: [a, 'cheaproute']\n"), true);
  assert.equal(hermesEnabled("plugins:\n  enabled: [a]\n  disabled:\n    - cheaproute\n"), false);
  assert.equal(hermesEnabled("plugins:\n  enabled:\n  - a\n  disabled:\n  - cheaproute\n"), false);
  assert.equal(hermesEnabled("plugins:\n  enabled:\n  - cheaproute\n"), true);
  assert.equal(hermesEnabled("tools:\n  enabled:\n    - cheaproute\n"), false);
  assert.equal(hermesEnabled(undefined), null);
});
