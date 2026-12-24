// Puts a finished program into its npm package, ready for `npm pack`.
//
//   node scripts/make-npm.mjs <platform>-<arch> <program> <output folder>
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [target, program, out] = process.argv.slice(2);
if (!target || !program || !out) throw new Error("Usage: make-npm.mjs <target> <program> <folder>");
const [os, cpu] = target.split("-");
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const main = JSON.parse(readFileSync(join(repo, "npm/patchship/package.json"), "utf8"));
const name = `@patchship/cli-${target}`;
if (main.optionalDependencies[name] !== main.version) throw new Error(`${name} is not listed.`);

mkdirSync(out, { recursive: true });
copyFileSync(program, join(out, basename(program)));
chmodSync(join(out, basename(program)), 0o755);
const { version, license, homepage, repository } = main;
const description = `${main.description} The program for ${target}.`;
const files = [basename(program)];
const json = {
  name,
  version,
  description,
  license,
  homepage,
  repository,
  os: [os],
  cpu: [cpu],
  files,
};
writeFileSync(join(out, "package.json"), `${JSON.stringify(json, null, 2)}\n`);
console.log(`${name}@${version} in ${out}`);
