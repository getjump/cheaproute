/**
 * Syntax-check every shipped JavaScript file and the Hermes plugin (Python
 * 3.11 grammar), and check that its manifest version matches package.json.
 * With --pack, also verify that `npm pack` ships exactly the runtime and
 * documentation, and nothing local.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith(".js") ? [path] : [];
  });
}

const files = [...walk(join(ROOT, "bin")), ...walk(join(ROOT, "src"))];
for (const file of files) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}
console.log(`syntax ok: ${files.length} files`);

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
for (const [name, target] of Object.entries(pkg.exports)) {
  readFileSync(join(ROOT, target));
  if (!name) throw new Error("empty export name");
}
console.log(`exports ok: ${Object.keys(pkg.exports).length} entries`);

const HERMES = join(ROOT, "hermes", "cheaproute");
const python = readdirSync(HERMES)
  .filter((name) => name.endsWith(".py"))
  .map((name) => join(HERMES, name));
const manifest = readFileSync(join(HERMES, "plugin.yaml"), "utf8");
const manifestVersion = manifest.match(/^version:\s*(\S+)\s*$/m)?.[1];
if (manifestVersion !== pkg.version) {
  throw new Error(`hermes/cheaproute/plugin.yaml version ${manifestVersion}, package ${pkg.version}`);
}
const PY_CHECK =
  "import ast, sys\nfor path in sys.argv[1:]:\n" +
  "    ast.parse(open(path, encoding='utf-8').read(), path, feature_version=(3, 11))";
try {
  execFileSync("python3", ["-I", "-c", PY_CHECK, ...python], { stdio: "inherit" });
  console.log(`python ok: ${python.length} files`);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  console.log("python skipped: python3 not found");
}

if (process.argv.includes("--pack")) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const [report] = JSON.parse(
    execFileSync(npm, ["pack", "--dry-run", "--json"], { cwd: ROOT, encoding: "utf8" })
  );
  const packed = report.files.map((entry) => entry.path);
  const forbidden = packed.filter((path) =>
    /^(test|scripts|\.github|\.remember|hermes\/tests)\/|__pycache__|\.pyc$|\.bak\.|\.tmp$|\.log$/.test(path)
  );
  if (forbidden.length) throw new Error(`unexpected files in the package: ${forbidden.join(", ")}`);
  const required = [
    "package.json",
    "README.md",
    "LICENSE",
    "bin/cheaproute.js",
    ...files.map((file) => relative(ROOT, file)),
    ...python.map((file) => relative(ROOT, file)),
    "hermes/cheaproute/plugin.yaml",
  ];
  const missing = required.filter((path) => !packed.includes(path));
  if (missing.length) throw new Error(`missing from the package: ${missing.join(", ")}`);
  console.log(`pack ok: ${packed.length} files, ${report.size} bytes`);
}
