import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  latestStatus,
  mergeNewer,
  pruneStatus,
  readJson,
  readPins,
  readSnapshot,
  readStatus,
  savePins,
  saveSnapshotModel,
  saveStatus,
  writeJson,
} from "../src/state.js";

function sandbox() {
  return mkdtempSync(join(tmpdir(), "cheaproute-state-"));
}

test("mergeNewer keeps the newest timestamp", () => {
  const disk = {
    a: { provider: "old", lastSeenAt: 10 },
    b: { provider: "disk", lastSeenAt: 20 },
  };
  const memory = {
    a: { provider: "new", lastSeenAt: 30 },
    b: { provider: "memory", lastSeenAt: 5 },
    c: { provider: "only-memory", lastSeenAt: 1 },
  };
  const merged = mergeNewer(disk, memory, "lastSeenAt");
  assert.equal(merged.a.provider, "new");
  assert.equal(merged.b.provider, "disk");
  assert.equal(merged.c.provider, "only-memory");
});

test("concurrent pin writers do not erase each other", () => {
  const dir = sandbox();
  try {
    const first = savePins(
      dir,
      { "ses-a|model": { provider: "tenstorrent", lastSeenAt: 1000 } },
      2000,
      60_000
    );
    assert.equal(first["ses-a|model"].provider, "tenstorrent");

    const second = savePins(
      dir,
      {
        "ses-b|model": { provider: "pareto-inference", lastSeenAt: 2000 },
      },
      3000,
      60_000
    );
    assert.equal(second["ses-a|model"].provider, "tenstorrent");
    assert.equal(second["ses-b|model"].provider, "pareto-inference");

    const disk = readPins(dir);
    assert.equal(Object.keys(disk.pins).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale pins are dropped on write", () => {
  const dir = sandbox();
  try {
    savePins(
      dir,
      {
        stale: { provider: "tenstorrent", lastSeenAt: 1000 },
        fresh: { provider: "pareto-inference", lastSeenAt: 90_000 },
      },
      100_000,
      60_000
    );
    const disk = readPins(dir);
    assert.equal(disk.pins.stale, undefined);
    assert.equal(disk.pins.fresh.provider, "pareto-inference");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status rows merge by updatedAt and prune", () => {
  const dir = sandbox();
  try {
    saveStatus(
      dir,
      {
        "ses-a": { provider: "tenstorrent", updatedAt: 90_000_000 },
        stale: { provider: "old", updatedAt: 1 },
      },
      100_000_000
    );
    const merged = saveStatus(
      dir,
      {
        "ses-a": { provider: "pareto-inference", updatedAt: 90_000_000 },
        "ses-b": { provider: "streamlake", updatedAt: 99_000_000 },
      },
      100_000_000
    );
    assert.equal(merged["ses-a"].provider, "pareto-inference");
    assert.equal(merged["ses-b"].provider, "streamlake");
    assert.equal(merged.stale, undefined);
    assert.equal(Object.keys(readStatus(dir).sessions).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status is capped and stale rows are dropped", () => {
  const rows = {};
  for (let index = 0; index < 120; index += 1) {
    rows[`ses-${index}`] = { provider: "x", updatedAt: index };
  }
  rows.ancient = { provider: "x", updatedAt: 0 };
  const pruned = pruneStatus(rows, 120);
  assert.equal(Object.keys(pruned).length, 100);
  assert.equal(pruned.ancient, undefined);
  assert.equal(pruned["ses-119"].provider, "x");
});

test("latestStatus prefers the newest row for a harness", () => {
  const sessions = {
    a: { provider: "tenstorrent", harness: "opencode", updatedAt: 1000 },
    b: { provider: "pareto-inference", harness: "omp", updatedAt: 2000 },
    c: { provider: "streamlake", harness: "omp", updatedAt: 1500 },
  };
  assert.equal(latestStatus(sessions, "omp", 3000).provider, "pareto-inference");
  assert.equal(latestStatus(sessions, "opencode", 3000).provider, "tenstorrent");
});

test("each harness keeps its own pin file", () => {
  const dir = sandbox();
  try {
    savePins(dir, { a: { provider: "x", lastSeenAt: 1000 } }, 2000, 60_000, "opencode");
    savePins(dir, { b: { provider: "y", lastSeenAt: 1000 } }, 2000, 60_000, "omp");
    assert.deepEqual(Object.keys(readPins(dir, "opencode").pins), ["a"]);
    assert.deepEqual(Object.keys(readPins(dir, "omp").pins), ["b"]);
    assert.ok(existsSync(join(dir, "pins.json")));
    assert.ok(existsSync(join(dir, "omp-pins.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pinning disabled (idle 0) clears the file", () => {
  const dir = sandbox();
  try {
    savePins(dir, { a: { provider: "x", lastSeenAt: 1000 } }, 2000, 60_000);
    assert.deepEqual(savePins(dir, {}, 2000, 0), {});
    assert.deepEqual(readPins(dir).pins, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot entries merge per model and an older fetch never wins", () => {
  const dir = sandbox();
  try {
    saveSnapshotModel(dir, "a/m", { fetchedAt: 100, endpoints: [1] });
    saveSnapshotModel(dir, "b/m", { fetchedAt: 200, endpoints: [2] });
    saveSnapshotModel(dir, "a/m", { fetchedAt: 50, endpoints: ["stale"] });
    const models = readSnapshot(dir).models;
    assert.deepEqual(models["a/m"].endpoints, [1]);
    assert.deepEqual(models["b/m"].endpoints, [2]);

    saveSnapshotModel(dir, "c/m", { fetchedAt: 300, endpoints: [] }, 2);
    assert.deepEqual(Object.keys(readSnapshot(dir).models).sort(), ["b/m", "c/m"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeJson leaves no temp files and creates the directory", () => {
  const dir = sandbox();
  try {
    const file = join(dir, "nested", "x.json");
    writeJson(file, { ok: true });
    writeJson(file, { ok: 2 });
    assert.deepEqual(readJson(file, null), { ok: 2 });
    assert.deepEqual(readdirSync(join(dir, "nested")), ["x.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a torn file reads as the fallback", () => {
  const dir = sandbox();
  try {
    writeFileSync(join(dir, "status.json"), '{"sessions": {"a":');
    assert.deepEqual(readStatus(dir).sessions, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
