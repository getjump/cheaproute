/**
 * Minimal JSONC tooling for the installer.
 *
 * `lex` skips whitespace and comments and returns structural tokens with
 * their source offsets. `parseJsonc` accepts comments and trailing commas.
 * `addArrayEntry` / `removeArrayEntry` edit one top-level string array and
 * keep every other byte of the file, then re-parse the result and refuse to
 * return text that does not parse or does not contain the intended change.
 */

const PUNCTUATION = "{}[]:,";

export function lex(text) {
  const tokens = [];
  const length = text.length;
  let index = 0;
  while (index < length) {
    const char = text[index];
    if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\uFEFF") {
      index += 1;
      continue;
    }
    if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? length : end;
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) throw new SyntaxError(`unterminated comment at ${index}`);
      index = end + 2;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      while (end < length && text[end] !== '"') {
        if (text[end] === "\\") end += 1;
        end += 1;
      }
      if (end >= length) throw new SyntaxError(`unterminated string at ${index}`);
      const raw = text.slice(index, end + 1);
      tokens.push({ type: "string", start: index, end: end + 1, value: JSON.parse(raw) });
      index = end + 1;
      continue;
    }
    if (PUNCTUATION.includes(char)) {
      tokens.push({ type: char, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    let end = index;
    while (end < length && !/[\s{}[\]:,"/]/.test(text[end])) end += 1;
    if (end === index) throw new SyntaxError(`unexpected "${char}" at ${index}`);
    tokens.push({ type: "literal", start: index, end });
    index = end;
  }
  return tokens;
}

/** Parse JSONC (comments, trailing commas). Throws SyntaxError. */
export function parseJsonc(text) {
  const tokens = lex(text);
  const parts = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token.type === "," && next && (next.type === "}" || next.type === "]")) continue;
    parts.push(text.slice(token.start, token.end));
  }
  return JSON.parse(parts.join(" "));
}

function matching(tokens, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    const type = tokens[index].type;
    if (type === "{" || type === "[") depth += 1;
    if (type === "}" || type === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new SyntaxError("unbalanced brackets");
}

function rootObject(tokens) {
  if (!tokens.length || tokens[0].type !== "{") {
    throw new SyntaxError("the top level is not an object");
  }
  return matching(tokens, 0);
}

/**
 * Locate a top-level `"key": [ ... ]` and its direct string items. A matching
 * key whose value is not an array is returned with `open: null`.
 */
function findArray(tokens, keys) {
  const close = rootObject(tokens);
  let depth = 0;
  for (let index = 0; index < close; index += 1) {
    const token = tokens[index];
    if (token.type === "{" || token.type === "[") depth += 1;
    if (token.type === "}" || token.type === "]") depth -= 1;
    if (
      depth === 1 &&
      token.type === "string" &&
      keys.includes(token.value) &&
      tokens[index + 1]?.type === ":"
    ) {
      if (tokens[index + 2]?.type !== "[") return { key: token.value, open: null, items: [] };
      const open = index + 2;
      const end = matching(tokens, open);
      const items = [];
      let level = 0;
      for (let inner = open + 1; inner < end; inner += 1) {
        const item = tokens[inner];
        if (item.type === "{" || item.type === "[") level += 1;
        if (item.type === "}" || item.type === "]") level -= 1;
        if (level === 0 && item.type === "string") items.push({ index: inner, value: item.value });
      }
      return { key: token.value, open, close: end, items };
    }
  }
  return null;
}

/** String items of every matching top-level array, in key order. */
export function arrayItems(text, keys) {
  const tokens = lex(text);
  return keys.flatMap((key) => {
    const found = findArray(tokens, [key]);
    return found?.open ? found.items.map((item) => item.value) : [];
  });
}

function indentOf(text) {
  return /\n([ \t]+)"/.exec(text)?.[1] || "  ";
}

/**
 * Add `entry` to the first of `keys` present at the top level, or create
 * `keys[0]`. Returns `{ text, changed }`. Throws when the file cannot be
 * parsed or the edit cannot be verified.
 */
export function addArrayEntry(text, entry, keys) {
  const source = text.trim() === "" ? "{\n}\n" : text;
  const tokens = lex(source);
  const close = rootObject(tokens);
  const found = findArray(tokens, keys);
  const quoted = JSON.stringify(entry);
  let output;
  let key;

  if (found && !found.open) {
    throw new Error(`"${found.key}" is not a list`);
  }
  if (arrayItems(source, keys).includes(entry)) {
    return { text, changed: false, key: found?.key || keys[0] };
  }
  if (found) {
    key = found.key;
    const open = tokens[found.open];
    if (found.close === found.open + 1) {
      output = source.slice(0, open.end) + quoted + source.slice(open.end);
    } else {
      const first = tokens[found.open + 1];
      const gap = source.slice(open.end, first.start);
      if (gap.includes("\n")) {
        const lineIndent = /\n([ \t]*)[^\n]*$/.exec(gap)?.[1] ?? "";
        output = `${source.slice(0, open.end)}\n${lineIndent}${quoted},${source.slice(open.end)}`;
      } else {
        output = `${source.slice(0, first.start)}${quoted}, ${source.slice(first.start)}`;
      }
    }
  } else {
    key = keys[0];
    const property = `${JSON.stringify(key)}: [${quoted}]`;
    const indent = indentOf(source);
    const last = tokens[close - 1];
    if (last.type === "{") {
      const end = tokens[close].start;
      const before = source.slice(0, end).replace(/[ \t]*$/, "");
      const newline = before.endsWith("\n") ? "" : "\n";
      output = `${before}${newline}${indent}${property}\n${source.slice(end)}`;
    } else if (last.type === ",") {
      output = `${source.slice(0, last.end)}\n${indent}${property}${source.slice(last.end)}`;
    } else {
      output = `${source.slice(0, last.end)},\n${indent}${property}${source.slice(last.end)}`;
    }
  }

  const parsed = parseJsonc(output);
  if (!Array.isArray(parsed[key]) || !parsed[key].includes(entry)) {
    throw new Error(`could not verify the edit of "${key}"`);
  }
  return { text: output, changed: true, key };
}

/**
 * The span to delete for a token: the token plus trailing blanks, widened to
 * the whole line when nothing else is on it. Comments are never included.
 */
function lineSpan(text, start, end, eatLeading) {
  let from = start;
  let to = end;
  while (to < text.length && (text[to] === " " || text[to] === "\t")) to += 1;
  let lineStart = from;
  while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) {
    lineStart -= 1;
  }
  const aloneBefore = lineStart === 0 || text[lineStart - 1] === "\n";
  const aloneAfter = to >= text.length || text[to] === "\n" || text[to] === "\r";
  if (aloneBefore && aloneAfter) {
    from = lineStart;
    if (text[to] === "\r") to += 1;
    if (text[to] === "\n") to += 1;
  } else if (eatLeading) {
    from = lineStart;
  }
  return [from, to];
}

/** Remove every occurrence of `entry` from every matching top-level array. */
export function removeArrayEntry(text, entry, keys) {
  let output = text;
  let changed = false;
  for (;;) {
    const tokens = lex(output);
    const found = keys
      .map((key) => findArray(tokens, [key]))
      .find((candidate) => candidate?.open && candidate.items.some((item) => item.value === entry));
    const item = found?.open ? found.items.find((candidate) => candidate.value === entry) : null;
    if (!item) break;
    const token = tokens[item.index];
    const next = tokens[item.index + 1];
    const previous = tokens[item.index - 1];
    const spans = [];
    if (next.type === ",") {
      spans.push(lineSpan(output, token.start, next.end, false));
    } else if (previous.type === ",") {
      spans.push(lineSpan(output, token.start, token.end, true));
      spans.push([previous.start, previous.end]);
    } else {
      spans.push(lineSpan(output, token.start, token.end, false));
    }
    spans.sort((a, b) => b[0] - a[0]);
    for (const [from, to] of spans) output = output.slice(0, from) + output.slice(to);
    changed = true;
  }
  if (changed) {
    const parsed = parseJsonc(output);
    const values = keys.flatMap((key) => (Array.isArray(parsed[key]) ? parsed[key] : []));
    if (values.includes(entry)) throw new Error("could not verify the removal");
  }
  return { text: output, changed };
}
