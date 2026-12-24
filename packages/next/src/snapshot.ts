import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripTypes, unwrapExports } from "./exports.ts";
import { resolveLocal } from "./resolve.ts";

export const SCRIPT = /\.[cm]?[jt]sx?$/;
const SKIPPED = new Set(["node_modules", "dist", "out", "public", "test", "tests", "e2e"]);

/** Plain data, because it travels from the live site to the computer. */
export interface Module {
  hash: string;
  /** Local files by the name they are imported with. */
  files: Record<string, string>;
  /** Names used from each package. */
  packages: Record<string, string[]>;
  useClient?: true;
  useServer?: true;
  /** Only exports components, so a newer version can take its place. */
  isBoundary?: true;
  createsContext?: true;
}

/** The project's sources at one moment. */
export interface Snapshot {
  id: string;
  modules: Record<string, Module>;
  /** Styles and images that modules import, by path, with their hash. */
  assets: Record<string, string>;
  /** Names of the `NEXT_PUBLIC_` variables that modules read. */
  env: string[];
}

/** Git may change line endings between computers, which is not a change. */
export function hashSource(bytes: Buffer, path: string): string {
  const isText = SCRIPT.test(path) || /\.(?:css|json|svg|md)$/.test(path);
  const data = isText ? bytes.toString("utf8").replaceAll("\r\n", "\n") : bytes;
  return createHash("sha256").update(data).digest("hex");
}

function parseModule(root: string, id: string, bytes: Buffer): Module {
  const source = bytes.toString("utf8");
  const parsed = unwrapExports(id, stripTypes(id, source, "preserve"));
  const module: Module = { hash: hashSource(bytes, id), files: {}, packages: {} };
  if (parsed.useClient) module.useClient = true;
  if (parsed.useServer) module.useServer = true;
  if (/\bcreateContext\b/.test(source)) module.createsContext = true;
  const onlyComponents =
    parsed.stars.length === 0 && parsed.exports.every(([name]) => /^(?:[A-Z]|default$)/.test(name));
  if (parsed.useClient && onlyComponents) module.isBoundary = true;

  const imports = [
    ...parsed.imports.map(({ source: from, names }) => ({ from, names: names.map(([n]) => n) })),
    ...parsed.stars.map((from) => ({ from, names: ["*"] })),
  ];
  for (const { from, names } of imports) {
    const file = resolveLocal(root, id, from);
    if (file) module.files[from] = file;
    else module.packages[from] = [...new Set([...(module.packages[from] ?? []), ...names])].sort();
  }
  return module;
}

function listScripts(root: string, folder = ""): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) return [];
    if (entry.isDirectory()) return listScripts(root, path);
    const isSource = SCRIPT.test(path) && !/\.d\.[cm]?ts$|\.config\.\w+$/.test(path);
    return isSource ? [path] : [];
  });
}

/** Reads a project again and again, and only parses what changed. */
export class SnapshotReader {
  readonly #root: string;
  readonly #known = new Map<string, { stamp: string; module: Module; env: string[] }>();

  constructor(root: string) {
    this.#root = root;
  }

  read(): Snapshot {
    const modules: Snapshot["modules"] = {};
    const env = new Set<string>();
    const assets: Snapshot["assets"] = {};
    for (const id of listScripts(this.#root).sort()) {
      const path = join(this.#root, id);
      const { mtimeMs, size } = statSync(path);
      const stamp = `${mtimeMs} ${size}`;
      let known = this.#known.get(id);
      if (known?.stamp !== stamp) {
        const bytes = readFileSync(path);
        const names = bytes.toString("utf8").matchAll(/process\.env\.(NEXT_PUBLIC_\w+)/g);
        const used = [...names].map((match) => match[1] ?? "");
        known = { stamp, module: parseModule(this.#root, id, bytes), env: used };
        this.#known.set(id, known);
      }
      // A file that appeared or went away can change what an import means.
      const missing = Object.values(known.module.files).some(
        (file) => !existsSync(join(this.#root, file)),
      );
      if (missing) known.module = parseModule(this.#root, id, readFileSync(path));
      modules[id] = known.module;
      for (const name of known.env) env.add(name);
      for (const file of Object.values(known.module.files)) {
        if (!SCRIPT.test(file)) {
          assets[file] ??= hashSource(readFileSync(join(this.#root, file)), file);
        }
      }
    }
    const content = { modules, assets, env: [...env].sort() };
    const id = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    return { id, ...content };
  }
}

export const readSnapshot = (root: string): Snapshot => new SnapshotReader(root).read();

/** Every script and asset that differs between two moments. */
export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const hashes = (snapshot: Snapshot) =>
    new Map([
      ...Object.entries(snapshot.modules).map(([id, module]): [string, string] => [
        id,
        module.hash,
      ]),
      ...Object.entries(snapshot.assets),
    ]);
  const [old, now] = [hashes(before), hashes(after)];
  return [...new Set([...old.keys(), ...now.keys()])]
    .filter((id) => old.get(id) !== now.get(id))
    .sort();
}
