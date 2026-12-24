// The Node.js half of `bench/index.mjs`: the same work, written to be fast.
// It uses the same parser (Oxc, compiled Rust, through its npm package), many
// files at once, and a cache by size and time, like the Rust version.
//
//   node bench/node-index.mjs <folder> <file to edit>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";

const require = createRequire(new URL("../packages/next/package.json", import.meta.url));
const { parseSync } = require("oxc-parser");
const [root, edited] = process.argv.slice(2);
const cachePath = join(root, ".patchship", "node-cache.json");
const SKIPPED = new Set([".git", "node_modules", ".patchship", "dist"]);
const ENDINGS = ["", ".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts"];

async function list(folder = "") {
  const entries = await readdir(join(root, folder), { withFileTypes: true });
  const found = await Promise.all(
    entries.map((entry) => {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : list(path);
      return [path];
    }),
  );
  return found.flat();
}

function readImports(path, text) {
  if (!/\.[jt]sx?$/.test(path)) return [];
  const { module } = parseSync(path, text);
  const quoted = (span) => text.slice(span.start + 1, span.end - 1);
  return [
    ...module.staticImports.map((item) => item.moduleRequest.value),
    ...module.staticExports.flatMap((item) =>
      item.entries.map((entry) => entry.moduleRequest?.value),
    ),
    ...module.dynamicImports.map((item) => quoted(item.moduleRequest)),
  ].filter(Boolean);
}

function describe(path, bytes, { size, mtimeMs }) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  return { hash, size, mtimeMs, imports: readImports(path, bytes.toString("utf8")) };
}

/** Runs many jobs at once, but not so many that files run out. */
async function each(items, job, width = 64) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) await job(items[next++]);
  };
  await Promise.all(Array.from({ length: width }, lane));
}

const index = new Map();
const nodes = new Map();
const users = new Map();
function link(path) {
  const targets = [];
  for (const specifier of index.get(path).imports) {
    if (!specifier.startsWith(".")) continue;
    const base = posix.join(posix.dirname(path), specifier);
    const target = ENDINGS.map((ending) => base + ending).find((candidate) => index.has(candidate));
    if (!target) continue;
    targets.push(target);
    if (!users.has(target)) users.set(target, new Set());
    users.get(target).add(path);
  }
  nodes.set(path, targets);
}

let started = performance.now();
let cache = {};
try {
  cache = JSON.parse(readFileSync(cachePath, "utf8"));
} catch {}
await each(await list(), async (path) => {
  const abs = join(root, path);
  const info = await stat(abs);
  const known = cache[path];
  const same = known?.size === info.size && known.mtimeMs === info.mtimeMs;
  index.set(path, same ? known : describe(path, await readFile(abs), info));
});
for (const path of index.keys()) link(path);
const open = performance.now() - started;
mkdirSync(dirname(cachePath), { recursive: true });
writeFileSync(cachePath, JSON.stringify(Object.fromEntries(index)));

const abs = join(root, edited);
const original = readFileSync(abs, "utf8");
writeFileSync(abs, `${original}// edited\n`);
started = performance.now();
index.set(edited, describe(edited, await readFile(abs), await stat(abs)));
for (const target of nodes.get(edited)) users.get(target)?.delete(edited);
link(edited);
const affected = new Set();
const queue = [edited];
while (queue.length > 0) {
  const path = queue.pop();
  if (affected.has(path)) continue;
  affected.add(path);
  queue.push(...(users.get(path) ?? []));
}
const save = performance.now() - started;
writeFileSync(abs, original);
console.log(JSON.stringify({ files: index.size, open, save, affected: affected.size }));
