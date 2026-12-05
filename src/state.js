/**
 * State files shared by every OpenCode process and every omp process.
 *
 * Writers merge by timestamp before replacing a file, and every replace is an
 * atomic rename. Two OpenCode sessions run in separate processes; without the
 * merge, the second process's full-file write would erase the first session's
 * pin and force it onto another endpoint, burning the warm prompt cache.
 */

import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "./paths.js";

export const STATUS_TTL_MS = 24 * 60 * 60_000;
export const STATUS_LIMIT = 100;
export const PIN_LIMIT = 500;
export const SNAPSHOT_LIMIT = 12;
const LOG_LIMIT_BYTES = 1_048_576;

const PIN_FILES = { opencode: "pins.json", omp: "omp-pins.json", hermes: "hermes-pins.json" };
const LOG_FILES = {
  opencode: "router.log",
  omp: "omp-router.log",
  hermes: "hermes-router.log",
};

/** Every file cheaproute may create in the state directory. */
export const STATE_FILES = Object.freeze([
  "status.json",
  "snapshot.json",
  "pins.json",
  "omp-pins.json",
  "router.log",
  "router.log.1",
  "omp-router.log",
  "omp-router.log.1",
  "hermes-pins.json",
  "hermes-router.log",
  "hermes-router.log.1",
  // written by 0.1.x
  "omp-snapshot.json",
]);

export function pinsFile(harness = "opencode") {
  return PIN_FILES[harness] || PIN_FILES.opencode;
}

export function logFile(harness = "opencode") {
  return LOG_FILES[harness] || LOG_FILES.opencode;
}

export function statusPath(dir = stateDir()) {
  return join(dir, "status.json");
}

export function pinsPath(dir = stateDir(), harness = "opencode") {
  return join(dir, pinsFile(harness));
}

export function snapshotPath(dir = stateDir()) {
  return join(dir, "snapshot.json");
}

export function logPath(name, dir = stateDir()) {
  return join(dir, name);
}

export function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/** Atomic replace: write a unique temp file next to the target, then rename. */
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const unique = `${process.pid}.${Date.now().toString(36)}.${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const tmp = `${file}.${unique}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw error;
  }
}

/** Newest timestamp wins; equal timestamps keep the in-memory row. */
export function mergeNewer(disk, memory, field) {
  const merged = { ...disk };
  for (const [key, value] of Object.entries(memory || {})) {
    const current = merged[key];
    if (!current || (value?.[field] || 0) >= (current?.[field] || 0)) {
      merged[key] = value;
    }
  }
  return merged;
}

function newest(entries, field, limit) {
  return Object.fromEntries(
    entries
      .sort((a, b) => (b[1]?.[field] || 0) - (a[1]?.[field] || 0))
      .slice(0, limit)
  );
}

export function pruneStatus(sessions, now = Date.now()) {
  const fresh = Object.entries(sessions || {}).filter(
    ([, entry]) => entry && now - (entry.updatedAt || 0) <= STATUS_TTL_MS
  );
  return newest(fresh, "updatedAt", STATUS_LIMIT);
}

export function readStatus(dir = stateDir()) {
  const parsed = readJson(statusPath(dir), {});
  const sessions =
    parsed.sessions && typeof parsed.sessions === "object"
      ? parsed.sessions
      : {};
  return { version: 1, sessions };
}

export function saveStatus(dir = stateDir(), sessions = {}, now = Date.now()) {
  const disk = readStatus(dir).sessions;
  const merged = pruneStatus(mergeNewer(disk, sessions, "updatedAt"), now);
  writeJson(statusPath(dir), { version: 1, sessions: merged });
  return merged;
}

export function readPins(dir = stateDir(), harness = "opencode") {
  const parsed = readJson(pinsPath(dir, harness), {});
  const pins = parsed.pins && typeof parsed.pins === "object" ? parsed.pins : {};
  return { version: 1, pins };
}

/** Merge with the file, drop pins idle longer than `idleMs`, keep the newest. */
export function savePins(
  dir = stateDir(),
  pins = {},
  now = Date.now(),
  idleMs = 0,
  harness = "opencode"
) {
  const disk = readPins(dir, harness).pins;
  const merged = mergeNewer(disk, pins, "lastSeenAt");
  const fresh = Object.entries(merged).filter(
    ([, pin]) =>
      pin &&
      Number.isFinite(pin.lastSeenAt) &&
      idleMs > 0 &&
      now - pin.lastSeenAt <= idleMs
  );
  const recent = newest(fresh, "lastSeenAt", PIN_LIMIT);
  writeJson(pinsPath(dir, harness), { version: 1, pins: recent });
  return recent;
}

export function readSnapshot(dir = stateDir()) {
  const parsed = readJson(snapshotPath(dir), {});
  const models =
    parsed.models && typeof parsed.models === "object" ? parsed.models : {};
  return { version: 1, models };
}

/** Store one model's catalog, keeping other processes' newer entries. */
export function saveSnapshotModel(
  dir = stateDir(),
  model,
  entry,
  limit = SNAPSHOT_LIMIT
) {
  const models = { ...readSnapshot(dir).models };
  const current = models[model];
  if (!current || (current.fetchedAt || 0) <= (entry?.fetchedAt || 0)) {
    models[model] = entry;
  }
  const kept = newest(Object.entries(models), "fetchedAt", Math.max(1, limit));
  writeJson(snapshotPath(dir), { version: 1, models: kept });
  return kept;
}

/** The newest status row for a harness, used when a session id is unavailable. */
export function latestStatus(sessions, harness, now = Date.now()) {
  let best = null;
  for (const entry of Object.values(sessions || {})) {
    if (!entry || !entry.provider) continue;
    if (harness && entry.harness && entry.harness !== harness) continue;
    if (!best || (entry.updatedAt || 0) > (best.updatedAt || 0)) best = entry;
  }
  if (!best || now - (best.updatedAt || 0) > STATUS_TTL_MS) return null;
  return best;
}

export function logLine(name, line, dir = stateDir()) {
  try {
    mkdirSync(dir, { recursive: true });
    const file = logPath(name, dir);
    try {
      if (statSync(file).size > LOG_LIMIT_BYTES) {
        renameSync(file, `${file}.1`);
      }
    } catch {
      /* first write */
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never break a request */
  }
}
