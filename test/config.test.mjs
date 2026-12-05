import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULTS,
  harnessView,
  loadConfig,
  loadOmpConfig,
  loadOpencodeConfig,
  normalizeConfig,
  requestFor,
  usageFor,
  validateConfig,
} from "../src/config.js";

test("missing config returns documented defaults", () => {
  const config = loadConfig("/definitely/not/here.json");
  assert.equal(config.enabled, true);
  assert.equal(config.refreshMinutes, 30);
  assert.equal(config.pinSessions, true);
  assert.equal(config.pinIdleMinutes, 60);
  assert.equal(config.openrouterFee, 0.055);
  assert.deepEqual(config.byok, []);
  assert.equal(config.request.dataCollection, null);
  assert.deepEqual(config.request.quantizations, []);
  assert.equal(config.request.maxPrice, null);
  assert.equal(config.request.allowFallbacks, null);
  assert.equal(config.opencode.statusBar, true);
  assert.equal(config.omp.status, true);
});

test("broken json fails open to defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "cheaproute-config-"));
  const file = join(dir, "config.json");
  writeFileSync(file, "{ not json");
  try {
    const config = loadConfig(file);
    assert.equal(config.enabled, true);
    assert.equal(config.pinSessions, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("top-level values feed both harnesses", () => {
  const config = normalizeConfig({
    usage: { uncachedInput: 1, cacheRead: 2, output: 3 },
    request: {
      quantizations: ["fp4"],
      maxPrice: { prompt: 1, completion: 2 },
      dataCollection: "allow",
    },
    opencode: { label: "via {provider}" },
  });
  assert.deepEqual(config.usage, {
    uncachedInput: 1,
    cacheRead: 2,
    output: 3,
  });
  assert.deepEqual(config.request.quantizations, ["fp4"]);
  assert.equal(config.request.dataCollection, "allow");
  assert.equal(config.opencode.label, "via {provider}");
  assert.equal(config.omp.label, DEFAULTS.omp.label);
});

test("harness override does not leak into the other harness", () => {
  const dir = mkdtempSync(join(tmpdir(), "cheaproute-config-"));
  const file = join(dir, "config.json");
  writeFileSync(
    file,
    JSON.stringify({
      models: ["shared/model"],
      exclude: ["bad-provider"],
      pins: { "shared/model": ["tenstorrent"] },
      usage: { uncachedInput: 10, cacheRead: 90, output: 1 },
      omp: {
        models: ["omp/model"],
        pinSessions: false,
        usage: { cacheRead: 1000 },
        status: false,
      },
      opencode: { models: null, label: "up {providerName}" },
    })
  );
  try {
    const opencode = loadOpencodeConfig(file);
    const omp = loadOmpConfig(file);
    assert.equal(opencode.models, null);
    assert.equal(opencode.pinSessions, true);
    assert.equal(opencode.label, "up {providerName}");
    assert.equal(omp.models.length, 1);
    assert.equal(omp.models[0], "omp/model");
    assert.equal(omp.pinSessions, false);
    assert.equal(omp.status, false);
    assert.deepEqual(omp.exclude, ["bad-provider"]);
    assert.deepEqual(omp.pins["shared/model"], ["tenstorrent"]);
    assert.equal(omp.usage.cacheRead, 1000);
    assert.equal(omp.usage.uncachedInput, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validation warns about a meaningless mix", () => {
  const warnings = validateConfig({
    usage: { uncachedInput: 0, cacheRead: 0, output: 0 },
  });
  assert.ok(warnings.some((warning) => warning.includes("input weights are zero")));
});

test("both harnesses honor usageByModel and requestByModel", () => {
  const raw = {
    usage: { uncachedInput: 10, cacheRead: 90, output: 1 },
    usageByModel: { "a/model": { uncachedInput: 3 } },
    request: { quantizations: ["fp8"], dataCollection: "deny" },
    requestByModel: { "a/model": { quantizations: null, maxPrice: { prompt: 1 } } },
  };
  for (const harness of ["opencode", "omp"]) {
    const view = harnessView(raw, harness);
    assert.deepEqual(usageFor(view, "a/model"), {
      uncachedInput: 3,
      cacheRead: 90,
      output: 1,
    });
    assert.deepEqual(usageFor(view, "other/model").uncachedInput, 10);
    const request = requestFor(view, "a/model");
    assert.deepEqual(request.quantizations, []);
    assert.deepEqual(request.maxPrice, { prompt: 1 });
    assert.equal(request.dataCollection, "deny");
    assert.deepEqual(requestFor(view, "other/model").quantizations, ["fp8"]);
  }
});

test("a harness section can override request and routing keys", () => {
  const raw = {
    request: { quantizations: ["fp8"], allowFallbacks: true },
    minUptime: 90,
    opencode: { request: { allowFallbacks: false }, minUptime: 0 },
  };
  const opencode = harnessView(raw, "opencode");
  const omp = harnessView(raw, "omp");
  assert.equal(opencode.request.allowFallbacks, false);
  assert.deepEqual(opencode.request.quantizations, ["fp8"]);
  assert.equal(opencode.minUptime, 0);
  assert.equal(omp.request.allowFallbacks, true);
  assert.equal(omp.minUptime, 90);
});

test("null and junk numbers fall back instead of becoming zero", () => {
  const config = normalizeConfig({
    refreshMinutes: null,
    pinIdleMinutes: "",
    maxCandidates: true,
    hysteresis: "0.1",
  });
  assert.equal(config.refreshMinutes, 30);
  assert.equal(config.pinIdleMinutes, 60);
  assert.equal(config.maxCandidates, 8);
  assert.equal(config.hysteresis, 0.1);
});

test("byok and openrouterFee follow the harness override rules", () => {
  const config = normalizeConfig({ byok: ["DeepInfra"], omp: { byok: [], openrouterFee: "0.05" } });
  assert.deepEqual(config.opencode.byok, ["DeepInfra"]);
  assert.equal(config.opencode.openrouterFee, 0.055);
  assert.deepEqual(config.omp.byok, []);
  assert.equal(config.omp.openrouterFee, 0.05);
});

test("validation reports typos, prototype keys and bad policies", () => {
  const warnings = validateConfig({
    refreshMinutse: 5,
    omp: { quantizations: ["fp8"], statsu: true },
    request: { dataCollection: "nope" },
    pinIdleMinutes: 0,
    hermes: { openrouterFee: 5.5 },
  });
  const text = warnings.join("\n");
  assert.match(text, /hermes: openrouterFee must be a fraction/);
  assert.match(text, /unknown key "refreshMinutse"/);
  assert.match(text, /omp.quantizations is a prototype key/);
  assert.match(text, /unknown key "omp.statsu"/);
  assert.match(text, /dataCollection is "nope"/);
  assert.match(text, /pinIdleMinutes must be > 0/);
  assert.deepEqual(validateConfig({}), []);
});
