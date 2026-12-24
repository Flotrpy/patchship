// B. Does Rust make the watch, hash and graph step faster?
//
//   cargo build --release -p patchship-core --example index_bench
//   node bench/index.mjs
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repo, save, summary } from "./lib.mjs";

const RUNS = 7;
const rust = join(
  repo,
  "target/release/examples",
  process.platform === "win32" ? "index_bench.exe" : "index_bench",
);

/** A made-up React project: components that use earlier components. */
function project(count) {
  const root = mkdtempSync(join(tmpdir(), "patchship-bench-"));
  const place = (n) => `src/part${Math.floor(n / 50)}/Component${n}.tsx`;
  for (let n = 0; n < count; n++) {
    const uses = [n - 1, n - 7, Math.floor(n / 2)].filter(
      (other, i, all) => other >= 0 && other !== n && all.indexOf(other) === i,
    );
    const text = [
      'import { useState } from "react";',
      ...uses.map(
        (other) =>
          `import { Component${other} } from "../part${Math.floor(other / 50)}/Component${other}";`,
      ),
      `export function Component${n}({ title }: { title: string }) {`,
      "  const [open, setOpen] = useState(false);",
      `  return (<section className="p-${n % 12}"><h2 onClick={() => setOpen(!open)}>{title} ${n}</h2>`,
      ...uses.map((other) => `    {open && <Component${other} title="from ${n}" />}`),
      ...Array.from(
        { length: 20 },
        (_, i) => `    <p>Line ${i} of component ${n} with some ordinary text.</p>`,
      ),
      "  </section>);",
      "}",
      "",
    ].join("\n");
    const file = join(root, place(n));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  }
  return { root, edited: place(Math.floor(count / 2)) };
}

const results = {};
for (const count of [100, 1_000, 10_000]) {
  const { root, edited } = project(count);
  const sides = {
    rust: () => execFileSync(rust, [root, edited], { encoding: "utf8" }),
    node: () =>
      execFileSync(process.execPath, [join(repo, "bench/node-index.mjs"), root, edited], {
        encoding: "utf8",
      }),
  };
  const raw = { rust: { cold: [], warm: [], save: [] }, node: { cold: [], warm: [], save: [] } };
  const affected = {};
  for (let run = 0; run < RUNS; run++) {
    // Turns alternate, so that neither side gets the quieter moments.
    for (const side of run % 2 ? ["node", "rust"] : ["rust", "node"]) {
      rmSync(join(root, ".patchship"), { recursive: true, force: true });
      const cold = JSON.parse(sides[side]());
      const warm = JSON.parse(sides[side]());
      raw[side].cold.push(cold.open);
      raw[side].warm.push(warm.open);
      raw[side].save.push(warm.save);
      affected[side] = warm.affected;
    }
  }
  if (affected.rust !== affected.node)
    throw new Error(`Different answers: ${JSON.stringify(affected)}`);
  results[count] = Object.fromEntries(
    Object.entries(raw).map(([side, parts]) => [
      side,
      Object.fromEntries(
        Object.entries(parts).map(([part, list]) => [part, { ...summary(list), raw: list }]),
      ),
    ]),
  );
  for (const part of ["cold", "warm", "save"]) {
    console.log(
      `${count} files, ${part}: Rust ${results[count].rust[part].median} ms, Node.js ${results[count].node[part].median} ms`,
    );
  }
  rmSync(root, { recursive: true, force: true });
}
save("index", {
  what: "Time inside the process, in ms. cold: no cache. warm: with a cache. save: one edited file. File system caches of the system are warm in all runs.",
  results,
});
