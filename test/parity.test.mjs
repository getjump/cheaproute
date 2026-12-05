import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { cases } from "./parity-cases.mjs";
import { runCase } from "./parity-runner.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/parity.json", import.meta.url), "utf8"));

test("the parity fixture matches the case definitions", () => {
  const inputs = fixture.cases.map(({ expect, ...entry }) => entry);
  assert.deepEqual(inputs, JSON.parse(JSON.stringify(cases)));
});

for (const entry of fixture.cases) {
  test(`parity: ${entry.name}`, async () => {
    assert.deepEqual(await runCase(entry), entry.expect);
  });
}
