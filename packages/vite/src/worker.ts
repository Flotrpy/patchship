/**
 * Runs next to the `patchship` command and builds on request, so that starting
 * Node.js and Vite is paid for once and not on every save.
 *
 * It reads one JSON object per line from stdin and answers with one per line on
 * stdout:
 *
 *   -> {"id":1}
 *   <- {"id":1,"ok":true,"outDir":"...","publicDir":"...","ms":120}
 *   <- {"id":2,"ok":false,"message":"...","file":"src/App.tsx","line":3,"column":7}
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { build, resolveConfig, version } from "vite";

const root = resolve(process.argv[2] ?? ".");
const outDir = join(root, ".patchship", "out");

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
// The command has ended, for example with Ctrl+C.
process.stdout.on("error", () => process.exit(0));
// Plugins may print. Only answers belong on stdout.
console.log = console.info = console.debug = (...parts) => console.error(...parts);

/** Tells our own plugin that this is not a normal deploy. */
process.env.PATCHSHIP_WORKER = "1";

const inline = {
  root,
  mode: "production",
  logLevel: "silent",
  build: {
    outDir,
    emptyOutDir: true,
    // Public files are read from their folder, so nothing is copied on a save.
    copyPublicDir: false,
    reportCompressedSize: false,
  },
} as const;

interface BuildError {
  message?: string;
  id?: string;
  loc?: { file?: string; line?: number; column?: number };
  frame?: string;
  errors?: BuildError[];
}

function describe(error: BuildError) {
  const first = error.errors?.[0] ?? error;
  const file = first.loc?.file ?? first.id ?? error.id;
  const local = file && isAbsolute(file) ? relative(root, file).split(sep).join("/") : file;
  return {
    message: (first.message ?? String(error)).split("\n")[0],
    file: local,
    line: first.loc?.line,
    column: first.loc?.column,
    frame: first.frame,
  };
}

async function run(): Promise<object> {
  const started = performance.now();
  try {
    await build(inline);
    const config = await settings;
    return {
      ok: true,
      outDir,
      publicDir: config.publicDir || null,
      ms: performance.now() - started,
    };
  } catch (error) {
    return { ok: false, ...describe(error as BuildError), ms: performance.now() - started };
  }
}

const settings = resolveConfig(inline, "build", "production", "production");
const lines = createInterface({ input: process.stdin });

try {
  const config = await settings;
  const prefixes = [config.envPrefix ?? "VITE_"].flat();
  const env = Object.keys(config.env).filter((name) => prefixes.some((p) => name.startsWith(p)));
  send({ ready: true, vite: version, env: env.toSorted(), base: config.base });
} catch (error) {
  send({ ready: false, ...describe(error as BuildError) });
  process.exit(1);
}

// One build at a time, in the order they were asked for.
for await (const line of lines) {
  if (line.trim() === "") continue;
  const { id } = JSON.parse(line) as { id: number };
  send({ id, ...(await run()) });
}
