#!/usr/bin/env node
// Starts the program for this computer. npm installs only the package that fits.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const name = `@patchship/cli-${process.platform}-${process.arch}`;
const file = process.platform === "win32" ? "patchship.exe" : "patchship";
let program;
try {
  program = createRequire(import.meta.url).resolve(`${name}/${file}`);
} catch {
  console.error(
    `PatchShip has no program for ${process.platform} ${process.arch}, or your package manager skipped ` +
      `the optional package ${name}.\nInstall it with: npm install ${name}\n` +
      "Or build it yourself: https://github.com/Flotrpy/patchship/blob/main/CONTRIBUTING.md",
  );
  process.exit(1);
}
const child = spawn(program, process.argv.slice(2), { stdio: "inherit" });
// Ctrl+C reaches the program directly. This only waits for it to finish.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
child.on("error", (error) => {
  console.error(`PatchShip could not be started: ${error.message}`);
  process.exit(1);
});
