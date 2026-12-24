import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { Plugin } from "vite";

export interface FileInfo {
  hash: string;
  size: number;
}

export interface BaseManifest {
  id: string;
  files: Record<string, FileInfo>;
  /** Names of the public variables this build used. Never their values. */
  env: string[];
}

const FOLDER = "_patchship";

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Lists every file of a finished build with its hash. */
export async function describeBuild(outDir: string, env: string[] = []): Promise<BaseManifest> {
  const entries = await readdir(outDir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry): Promise<[string, FileInfo]> => {
        const path = join(entry.parentPath, entry.name);
        const bytes = await readFile(path);
        const hash = createHash("sha256").update(bytes).digest("hex");
        return [relative(outDir, path).split(sep).join("/"), { hash, size: bytes.length }];
      }),
  );
  const listed = files
    .filter(([path]) => !path.startsWith(`${FOLDER}/`))
    // The Rust core sorts by bytes, which matches this for all normal names.
    .sort(([a], [b]) => byCodeUnit(a, b));
  const id = createHash("sha256");
  for (const [path, file] of listed) id.update(`${path}\0${file.hash}\0${file.size}\n`);
  return { id: id.digest("hex"), files: Object.fromEntries(listed), env: env.toSorted() };
}

const USED_BY_NAME = /import\.meta\.env(?:\.|\?\.)([A-Za-z_$][\w$]*)|%([A-Za-z_][\w]*)%/g;
/** `import.meta.env` passed on as a whole, or read with a computed name. */
const USED_AS_A_WHOLE = /import\.meta\.env(?!\s*(?:\?\.|\.)\s*[A-Za-z_$])/;

/** Vercel adds these to every build, whether the site uses them or not. */
const SYSTEM_PREFIX = /^VITE_VERCEL_/;

/** Collects which public variables the site's own code reads. */
export class EnvUse {
  readonly #names = new Set<string>();
  #whole = false;

  scan(code: string): void {
    for (const match of code.matchAll(USED_BY_NAME)) this.#names.add(match[1] ?? match[2] ?? "");
    this.#whole ||= USED_AS_A_WHOLE.test(code);
  }

  filter(available: string[]): string[] {
    return available.filter(
      (name) => this.#names.has(name) || (this.#whole && !SYSTEM_PREFIX.test(name)),
    );
  }
}

/**
 * Records what each normal deploy contains, so that later saves only have to
 * send the difference.
 */
export default function patchship(): Plugin[] {
  let outDir = "";
  let available: string[] = [];
  let active = false;
  let written = false;
  const use = new EnvUse();
  return [
    {
      name: "patchship:env",
      apply: "build",
      // Before Vite replaces `import.meta.env` with the values.
      enforce: "pre",
      transform(code, id) {
        if (!id.includes("/node_modules/")) use.scan(code);
      },
      transformIndexHtml: { order: "pre", handler: (html) => use.scan(html) },
    },
    {
      name: "patchship",
      apply: "build",
      enforce: "post",
      configResolved(config) {
        outDir = resolve(config.root, config.build.outDir);
        const prefixes = [config.envPrefix ?? "VITE_"].flat();
        available = Object.keys(config.env).filter((name) =>
          prefixes.some((prefix) => name.startsWith(prefix)),
        );
        active = !config.build.ssr && config.build.write !== false && !process.env.PATCHSHIP_WORKER;
      },
      writeBundle() {
        written = true;
      },
      closeBundle: {
        order: "post",
        sequential: true,
        async handler() {
          // This also runs after a failed build. An error from here would hide
          // the real one.
          if (!active || !written) return;
          const manifest = await describeBuild(outDir, use.filter(available));
          await mkdir(join(outDir, FOLDER), { recursive: true });
          await writeFile(join(outDir, FOLDER, "base.json"), JSON.stringify(manifest));
        },
      },
    },
  ];
}
