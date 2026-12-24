/**
 * Runs next to the `patchship` command and compiles on request. It speaks the
 * same protocol as the worker in `@patchship/vite`, with two additions: a
 * request can carry the sources of the live deployment, and an answer can say
 * why a change needs a normal deploy.
 */
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { compilePatch } from "./compile.ts";
import { DOCUMENT, type PatchDocument } from "./document.ts";
import { type Snapshot, SnapshotReader } from "./snapshot.ts";

/** Larger patches do not fit into the cache of Next.js, which allows 2 MB. */
const MAX_SCRIPT_BYTES = 1_500_000;

const root = resolve(process.argv[2] ?? ".");
const outDir = join(root, ".patchship", "out");

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
// The command has ended, for example with Ctrl+C.
process.stdout.on("error", () => process.exit(0));
// Plugins may print. Only answers belong on stdout.
console.log = console.info = console.debug = (...parts) => console.error(...parts);

const short = (content: string) => createHash("sha256").update(content).digest("hex").slice(0, 12);

function readEnv(): Record<string, string> {
  const fromProject = createRequire(join(root, "package.json"));
  const fromNext = createRequire(fromProject.resolve("next/package.json"));
  const { loadEnvConfig } = fromNext("@next/env");
  const { combinedEnv } = loadEnvConfig(root, false, { info() {}, error: console.error });
  const entries = Object.entries(combinedEnv as Record<string, string | undefined>);
  return Object.fromEntries(
    entries.flatMap(([name, value]) =>
      name.startsWith("NEXT_PUBLIC_") && value !== undefined ? [[name, value]] : [],
    ),
  );
}

const reader = new SnapshotReader(root);
let deployed: Snapshot | null = null;
let env: Record<string, string> = {};

async function run(): Promise<object> {
  if (!deployed) return { ok: false, message: "The sources of the live site are not known." };
  const define: Record<string, string> = { "process.env.NODE_ENV": '"production"' };
  for (const [name, value] of Object.entries(env)) {
    define[`process.env.${name}`] = JSON.stringify(value);
  }
  const result = await compilePatch({ root, deployed, now: reader.read(), define, key: short });
  if (result.kind === "deploy") return { ok: true, reasons: result.reasons };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  if (result.kind === "patch") {
    if (Buffer.byteLength(result.script) > MAX_SCRIPT_BYTES) {
      return { ok: true, reasons: ["the changes since the last deploy are larger than 1.5 MB"] };
    }
    const document: PatchDocument = {
      key: /\["([0-9a-f]{12})"\]/.exec(result.script)?.[1] ?? "",
      modules: result.modules,
      script: `patch-${short(result.script)}.js`,
      styles: result.styles.map((css) => `style-${short(css)}.css`),
    };
    writeFileSync(join(outDir, document.script), result.script);
    result.styles.forEach((css, index) => {
      writeFileSync(join(outDir, document.styles[index] ?? ""), css);
    });
    writeFileSync(join(outDir, DOCUMENT), JSON.stringify(document));
  }
  return { ok: true, outDir };
}

try {
  env = readEnv();
  send({ ready: true, env: Object.keys(env).sort() });
} catch (error) {
  send({ ready: false, message: (error as Error).message });
  process.exit(1);
}

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const { id, base } = JSON.parse(line) as { id: number; base?: Snapshot };
  if (base) deployed = base;
  const started = performance.now();
  let answer: object;
  try {
    answer = await run();
  } catch (error) {
    const [message = "", ...frame] = (error as Error).message.trim().split("\n");
    answer = { ok: false, message, frame: frame.join("\n") || undefined };
  }
  send({ id, ...answer, ms: performance.now() - started });
}
