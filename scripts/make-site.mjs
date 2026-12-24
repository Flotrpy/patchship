// Makes a standalone copy of an example, with the packages from this repository
// packed inside it. Used for tests on real hosts, where the workspace is missing.
//
//   node scripts/make-site.mjs vite-react ../my-test-site
//   node scripts/make-site.mjs vite-react ../my-test-site --plain
//
// `--plain` takes PatchShip out of the code again, to test `patchship connect`.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [example, target, option] = process.argv.slice(2);
if (!example || !target) throw new Error("Usage: make-site.mjs <example> <new folder>");
const site = resolve(target);
if (existsSync(site)) throw new Error(`${site} already exists.`);

const skipped = new Set([
  "node_modules",
  "dist",
  ".next",
  "out",
  ".vercel",
  ".patchship",
  "target",
]);
cpSync(join(repo, "examples", example), site, {
  recursive: true,
  filter: (path) => !skipped.has(basename(path)),
});

// Handlers use the libraries in `sdk/`, which are not published yet either.
if (existsSync(join(site, "handlers"))) {
  cpSync(join(repo, "sdk"), join(site, "sdk"), {
    recursive: true,
    filter: (path) => !skipped.has(basename(path)),
  });
  for (const name of readdirSync(join(site, "handlers"))) {
    for (const file of ["Cargo.toml", "go.mod"]) {
      const path = join(site, "handlers", name, file);
      if (!existsSync(path)) continue;
      writeFileSync(path, readFileSync(path, "utf8").replace("../../../../sdk", "../../sdk"));
    }
  }
}

// On Windows, pnpm is a script, which only runs through the shell.
const shell = process.platform === "win32";
mkdirSync(join(site, "vendor"));
const packed = {};
for (const name of ["store", "gateway", "vite", "next"]) {
  const folder = join(repo, "packages", name);
  if (!existsSync(join(folder, "package.json"))) continue;
  const output = execFileSync("pnpm", ["pack", "--json"], { cwd: folder, shell, encoding: "utf8" });
  const { filename } = JSON.parse(output.slice(output.indexOf("{")));
  const file = `patchship-${name}.tgz`;
  renameSync(resolve(folder, filename), join(site, "vendor", file));
  packed[`@patchship/${name}`] = `file:./vendor/${file}`;
}

const path = join(site, "package.json");
const json = JSON.parse(readFileSync(path, "utf8"));
const others = Object.entries(json.devDependencies ?? {}).filter(([name]) => !packed[name]);
json.name = basename(site);
json.devDependencies = Object.fromEntries(others);
json.dependencies = { ...json.dependencies, ...packed };
// The packages depend on each other, and those versions are not on npm.
json.overrides = Object.fromEntries(Object.keys(packed).map((name) => [name, `$${name}`]));
writeFileSync(path, `${JSON.stringify(json, null, 2)}\n`);
if (option === "--plain") {
  const edits = {
    "vite.config.ts": [/import patchship.*\n/, ", patchship()"],
    "next.config.ts": [/import \{ withPatchShip.*\n/, "withPatchShip(", /\)(?=;\s*$)/],
    "app/layout.tsx": [/import \{ PatchShip.*\n/, "<PatchShip>", "</PatchShip>"],
  };
  for (const [name, parts] of Object.entries(edits)) {
    const file = join(site, name);
    if (!existsSync(file)) continue;
    writeFileSync(
      file,
      parts.reduce((text, part) => text.replace(part, ""), readFileSync(file, "utf8")),
    );
  }
  rmSync(join(site, "app/api/patchship"), { recursive: true, force: true });
}
console.log(site);
