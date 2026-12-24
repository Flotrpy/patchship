import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const ask = (program, ...args) => {
  try {
    return execFileSync(program, args, { cwd: repo, encoding: "utf8" }).trim().split("\n")[0];
  } catch {
    return "unknown";
  }
};

export function machine() {
  return {
    date: new Date().toISOString(),
    commit: ask("git", "rev-parse", "HEAD"),
    processor: cpus()[0]?.model.trim(),
    threads: cpus().length,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    system: `${platform()} ${release()}`,
    node: process.version,
    rust: ask("rustc", "--version"),
    go: ask("go", "version"),
  };
}

const sorted = (list) => [...list].sort((a, b) => a - b);
export function summary(list) {
  const values = sorted(list);
  const at = (q) => values[Math.min(values.length - 1, Math.ceil(values.length * q) - 1)];
  const round = (value) => Math.round(value * 10) / 10;
  return {
    runs: values.length,
    median: round(at(0.5)),
    p95: round(at(0.95)),
    min: round(values[0]),
    max: round(values.at(-1)),
  };
}

/** Every run is kept, also slow ones. */
export function save(name, result) {
  const file = join(repo, "bench/results", `${name}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...machine(), ...result }, null, 2)}\n`);
  console.log(`saved bench/results/${name}.json`);
}
