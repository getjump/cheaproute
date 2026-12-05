import { rmSync } from "node:fs";

import { harnessView } from "../src/config.js";
import { createEngine } from "../src/engine.js";
import { clock, fakeFetch, tempDir } from "./helpers.mjs";

const MINUTE = 60_000;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function summarize(decision) {
  if (!decision) return null;
  return {
    provider: decision.provider,
    order: decision.order,
    selected: decision.selected.tag,
    best: decision.best.slug,
    pinned: decision.pinned,
  };
}

/** Replay one parity case on the JavaScript engine; one entry per route step. */
export async function runCase(entry) {
  const dir = tempDir("cheaproute-parity-");
  const time = clock();
  const fetch = fakeFetch(entry.catalog, entry.backend);
  const engine = createEngine({
    harness: entry.harness,
    backend: entry.backend,
    config: { ...harnessView(entry.config, entry.harness), log: false },
    dir,
    fetch: fetch.fetch,
    now: time.now,
  });
  const results = [];
  try {
    for (const step of entry.steps) {
      if (step.catalog) fetch.state.endpoints = step.catalog;
      if (typeof step.fail === "boolean") fetch.state.fail = step.fail;
      if (step.advanceMinutes) time.advance(step.advanceMinutes * MINUTE);
      if (step.refresh) await engine.refresh(entry.steps.find((s) => s.route)?.route.model);
      if (step.route) {
        const decision = await engine.route(step.route);
        await tick();
        results.push({ result: summarize(decision), fetchCalls: fetch.state.calls });
      }
    }
  } finally {
    engine.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}
