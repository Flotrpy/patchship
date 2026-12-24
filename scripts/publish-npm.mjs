// Publishes the finished packages to npm, in the order that they need each other.
// Versions that are already there are skipped, so it can be run again.
//
//   node scripts/publish-npm.mjs            shows what would happen
//   node scripts/publish-npm.mjs --publish  does it, npm asks for your second factor
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const folder = join(repo, "target/npm-release");
const main = JSON.parse(readFileSync(join(repo, "npm/patchship/package.json"), "utf8"));
const { version } = main;
// `patchship` comes last. Nobody can install it before everything else is there.
const names = [
  "@patchship/store",
  "@patchship/gateway",
  "@patchship/vite",
  "@patchship/next",
  ...Object.keys(main.optionalDependencies),
  "patchship",
];
const fileOf = (name) => join(folder, `${name.replace("@", "").replace("/", "-")}-${version}.tgz`);
const missing = names.map(fileOf).filter((file) => !existsSync(file));
if (missing.length > 0) throw new Error(`Build these first:\n${missing.join("\n")}`);

const npm = (...args) => spawnSync("npm", args, { shell: true, stdio: "inherit" }).status === 0;
if (process.argv.includes("--publish") && !npm("whoami")) {
  console.error("Run `npm login` first.");
  process.exit(1);
}
for (const name of names) {
  const address = `https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`;
  if ((await fetch(address)).ok) {
    console.log(`there already   ${name}@${version}`);
  } else if (!process.argv.includes("--publish")) {
    console.log(`would publish   ${name}@${version}`);
  } else if (!npm("publish", `"${fileOf(name)}"`, "--access", "public")) {
    console.error(`${name} was not published. Fix the reason above and run this again.`);
    process.exit(1);
  }
}
