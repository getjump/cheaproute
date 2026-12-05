import assert from "node:assert/strict";
import test from "node:test";

import {
  addArrayEntry,
  arrayItems,
  parseJsonc,
  removeArrayEntry,
} from "../src/jsonc.js";

const KEYS = ["plugins", "plugin"];
const ENTRY = "file:///runtime/opencode";

test("parseJsonc accepts comments, trailing commas and a BOM", () => {
  const text = `\uFEFF{
  // line comment with "quotes" and cheaproute
  "a": [1, 2,], /* block */
  "url": "http://x//y", "s": "a /* not a comment */ b",
}`;
  assert.deepEqual(parseJsonc(text), {
    a: [1, 2],
    url: "http://x//y",
    s: "a /* not a comment */ b",
  });
});

test("a key without an array gets a correctly separated property", () => {
  const text = `{
  "$schema": "https://opencode.ai/config.json",
  "model": "openrouter/x"
}
`;
  const { text: out, key } = addArrayEntry(text, ENTRY, KEYS);
  assert.equal(key, "plugins");
  assert.deepEqual(parseJsonc(out).plugins, [ENTRY]);
  assert.equal(parseJsonc(out).model, "openrouter/x");
  assert.match(out, /\n  "plugins": \[/);
});

test("one-line, empty and trailing-comma objects are handled", () => {
  for (const text of ['{"model":"x"}', "{}", "", '{\n  "model": "x",\n}\n']) {
    const out = addArrayEntry(text, ENTRY, KEYS).text;
    assert.deepEqual(parseJsonc(out).plugins, [ENTRY], text);
  }
});

test("an existing legacy plugin key is kept and extended", () => {
  const text = `{
  "plugin": [
    "first"
  ]
}`;
  const { text: out, key } = addArrayEntry(text, ENTRY, KEYS);
  assert.equal(key, "plugin");
  assert.deepEqual(parseJsonc(out).plugin, [ENTRY, "first"]);
  assert.match(out, /\n    "file:\/\/\/runtime\/opencode",\n    "first"/);
});

test("a mention in a comment or a nested key does not count as installed", () => {
  const text = `{
  // cheaproute is great
  "agent": { "plugins": ["${ENTRY}"] },
  "plugins": []
}`;
  assert.deepEqual(arrayItems(text, KEYS), []);
  const { text: out, changed } = addArrayEntry(text, ENTRY, KEYS);
  assert.equal(changed, true);
  assert.deepEqual(parseJsonc(out).plugins, [ENTRY]);
  assert.deepEqual(parseJsonc(out).agent.plugins, [ENTRY]);
});

test("adding twice is a no-op", () => {
  const once = addArrayEntry("{}", ENTRY, KEYS).text;
  const twice = addArrayEntry(once, ENTRY, KEYS);
  assert.equal(twice.changed, false);
  assert.equal(twice.text, once);
});

test("broken files are refused instead of rewritten", () => {
  assert.throws(() => addArrayEntry('{"a": "unterminated', ENTRY, KEYS));
  assert.throws(() => addArrayEntry("[1, 2]", ENTRY, KEYS));
  assert.throws(() => addArrayEntry('{"a": 1 /* open', ENTRY, KEYS));
});

test("removal handles first, middle, last and only items", () => {
  const cases = [
    [`{"plugins": ["${ENTRY}", "b"]}`, ["b"]],
    [`{"plugins": ["a", "${ENTRY}", "b"]}`, ["a", "b"]],
    [`{"plugins": ["a", "${ENTRY}"]}`, ["a"]],
    [`{"plugins": ["${ENTRY}"]}`, []],
    [`{"plugins": [\n    "${ENTRY}",\n  ],\n}`, []],
    [`{"plugins": ["a", "${ENTRY}", "${ENTRY}"]}`, ["a"]],
  ];
  for (const [text, expected] of cases) {
    const { text: out, changed } = removeArrayEntry(text, ENTRY, KEYS);
    assert.equal(changed, true, text);
    assert.deepEqual(parseJsonc(out).plugins, expected, text);
  }
  assert.equal(removeArrayEntry('{"plugins": ["a"]}', ENTRY, KEYS).changed, false);
});

test("add then remove round-trips a commented file", () => {
  const text = `{
  // keep me
  "plugins": ["a"], // trailing note
  "theme": "x",
}
`;
  const added = addArrayEntry(text, ENTRY, KEYS).text;
  const removed = removeArrayEntry(added, ENTRY, KEYS).text;
  assert.deepEqual(parseJsonc(removed), parseJsonc(text));
  assert.match(removed, /keep me/);
  assert.match(removed, /trailing note/);
});

test("comments inside and around the list survive add and remove", () => {
  const cases = [
    '{\n  "plugins": [ /* keep me */ ]\n}\n',
    "{ // cfg\n}\n",
    '{\n  "plugins": [\n    // my plugins\n    "a"\n  ]\n}\n',
    '{\n  "plugins": ["a", // note about a\n  ]\n}\n',
  ];
  for (const text of cases) {
    const added = addArrayEntry(text, ENTRY, KEYS).text;
    for (const comment of text.match(/\/\/[^\n]*|\/\*.*?\*\//g)) {
      assert.ok(added.includes(comment), `${comment} lost on add: ${added}`);
    }
    const removed = removeArrayEntry(added, ENTRY, KEYS).text;
    for (const comment of text.match(/\/\/[^\n]*|\/\*.*?\*\//g)) {
      assert.ok(removed.includes(comment), `${comment} lost on remove: ${removed}`);
    }
    assert.deepEqual(parseJsonc(removed).plugins || [], parseJsonc(text).plugins || []);
  }
  const multiline = '{\n  "plugins": [\n    // my plugins\n    "a"\n  ]\n}\n';
  const roundTrip = removeArrayEntry(addArrayEntry(multiline, ENTRY, KEYS).text, ENTRY, KEYS).text;
  assert.equal(roundTrip, multiline);
});

test("removing the last item keeps the previous item's comment", () => {
  const text = `{"plugins": ["a", // note about a\n  "${ENTRY}"]}`;
  const out = removeArrayEntry(text, ENTRY, KEYS).text;
  assert.match(out, /note about a/);
  assert.deepEqual(parseJsonc(out).plugins, ["a"]);
});

test("a plugins key that is not a list is refused", () => {
  assert.throws(() => addArrayEntry('{"plugins": null}', ENTRY, KEYS), /not a list/);
  assert.deepEqual(arrayItems('{"plugins": "x"}', KEYS), []);
});

test("both plugin and plugins keys are searched", () => {
  const text = `{"plugin": ["a"], "plugins": ["${ENTRY}"]}`;
  assert.deepEqual(arrayItems(text, KEYS), [ENTRY, "a"]);
  assert.equal(addArrayEntry(text, ENTRY, KEYS).changed, false);
  const out = removeArrayEntry(text, ENTRY, KEYS);
  assert.equal(out.changed, true);
  assert.deepEqual(parseJsonc(out.text), { plugin: ["a"], plugins: [] });
});
