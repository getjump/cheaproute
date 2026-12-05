import assert from "node:assert/strict";
import test from "node:test";

import { formatLabel, providerName } from "../src/label.js";

test("known providers get a display name", () => {
  assert.equal(
    formatLabel("via {providerName}", { provider: "pareto-inference" }),
    "via Pareto"
  );
  assert.equal(
    formatLabel("via {providerName}", { provider: "tenstorrent" }),
    "via Tenstorrent"
  );
});

test("unknown providers stay visible as a slug", () => {
  assert.equal(
    formatLabel("via {providerName}", { provider: "brand-new-endpoint" }),
    "via brand-new-endpoint"
  );
  assert.equal(providerName("brand-new-endpoint"), "brand-new-endpoint");
});

test("templates can use provider, model, harness and pinned", () => {
  const row = {
    provider: "streamlake",
    model: "deepseek/deepseek-v4.1-flash-1017",
    harness: "omp",
    pinned: true,
  };
  assert.equal(
    formatLabel("{providerName} ({provider}) {model} {harness} {pinned}", row),
    "StreamLake (streamlake) deepseek/deepseek-v4.1-flash-1017 omp pinned"
  );
});

test("configuration can rename a provider", () => {
  assert.equal(
    formatLabel("via {providerName}", { provider: "tenstorrent" }, {
      providerNames: { tenstorrent: "TT" },
    }),
    "via TT"
  );
});

test("empty rows render nothing", () => {
  assert.equal(formatLabel("via {providerName}", null), "");
  assert.equal(formatLabel("via {providerName}", {}), "");
});
