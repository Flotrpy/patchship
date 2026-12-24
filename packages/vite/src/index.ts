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

/**
 * Records what each normal deploy contains, so that later saves only have to
 * send the difference.
 */
export default function patchship(): Plugin {
  let outDir = "";
  let env: string[] = [];
  let active = false;
  return {
    name: "patchship",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      const prefixes = [config.envPrefix ?? "VITE_"].flat();
      env = Object.keys(config.env).filter((name) => prefixes.some((p) => name.startsWith(p)));
      active = !config.build.ssr && config.build.write !== false && !process.env.PATCHSHIP_WORKER;
    },
    closeBundle: {
      order: "post",
      sequential: true,
      async handler() {
        if (!active) return;
        const manifest = await describeBuild(outDir, env);
        await mkdir(join(outDir, FOLDER), { recursive: true });
        await writeFile(join(outDir, FOLDER, "base.json"), JSON.stringify(manifest));
      },
    },
  };
}
