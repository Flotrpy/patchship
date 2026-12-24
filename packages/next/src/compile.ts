import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transform as transformCss } from "lightningcss";
import postcss, { type AcceptedPlugin } from "postcss";
import { type Unwrapped, unwrapExports } from "./exports.ts";
import { SERVER_FILE, stripTypes } from "./loader.ts";
import { resolveLocal } from "./resolve.ts";

const SCRIPT = /\.[cm]?[jt]sx?$/;
const SKIPPED = new Set(["node_modules", "dist", "out", "public"]);

interface Module {
  /** Local files by the name they are imported with. */
  files: Map<string, string>;
  /** Names used from each package. */
  packages: Map<string, Set<string>>;
  useClient: boolean;
  useServer: boolean;
  /** Only exports components, so a newer version can take its place. */
  isBoundary: boolean;
  createsContext: boolean;
}

/** The project's scripts and what they import. */
export type Snapshot = Map<string, Module>;

export type Compiled =
  | { kind: "patch"; script: string; styles: string[]; modules: string[] }
  | { kind: "deploy"; reasons: string[] };

function readModule(root: string, id: string): Module {
  const source = readFileSync(join(root, id), "utf8");
  const parsed = unwrapExports(id, stripTypes(id, source, "preserve"));
  const module: Module = {
    files: new Map(),
    packages: new Map(),
    useClient: parsed.useClient,
    useServer: parsed.useServer,
    isBoundary:
      parsed.useClient &&
      parsed.stars.length === 0 &&
      parsed.exports.every(([name]) => /^(?:[A-Z]|default$)/.test(name)),
    createsContext: /\bcreateContext\b/.test(source),
  };
  const add = (from: string, names: string[]) => {
    const file = resolveLocal(root, id, from);
    if (file) {
      module.files.set(from, file);
      return;
    }
    const known = module.packages.get(from) ?? new Set();
    for (const name of names) known.add(name);
    module.packages.set(from, known);
  };
  for (const { source: from, names } of parsed.imports)
    add(
      from,
      names.map(([name]) => name),
    );
  for (const from of parsed.stars) add(from, ["*"]);
  return module;
}

function listScripts(root: string, folder = ""): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) return [];
    if (entry.isDirectory()) return listScripts(root, path);
    return SCRIPT.test(path) && !path.endsWith(".d.ts") && !/\.config\.\w+$/.test(path)
      ? [path]
      : [];
  });
}

export const readSnapshot = (root: string): Snapshot =>
  new Map(listScripts(root).map((id) => [id, readModule(root, id)]));

/** Everything a module uses in the deployed site, directly or not. */
function reachable(snapshot: Snapshot, start: string) {
  const files = new Set<string>();
  const packages = new Map<string, Set<string>>();
  const queue = [start];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (files.has(id)) continue;
    files.add(id);
    const module = snapshot.get(id);
    if (!module) continue;
    queue.push(...module.files.values());
    for (const [name, used] of module.packages) {
      packages.set(name, new Set([...(packages.get(name) ?? []), ...used]));
    }
  }
  return { files, packages };
}

/** Always shared by the boundary itself, see `boundary.tsx`. */
const ALWAYS_SHARED = new Set(["react", "react/jsx-runtime"]);

/** Turns one module into a function that gets its imports passed in. */
function toFunction(root: string, id: string): string {
  const source = readFileSync(join(root, id), "utf8");
  const module: Unwrapped = unwrapExports(id, stripTypes(id, source, "automatic"));
  const text = JSON.stringify;
  const target = (from: string) => text(resolveLocal(root, id, from) ?? from);
  const head: string[] = [];
  for (const { source: from, names, start, end } of module.imports) {
    module.code.remove(start, end);
    for (const [name, local] of names.filter(([name]) => name === "*")) {
      if (name === "*") head.push(`const ${local} = require(${target(from)});`);
    }
    const named = names.filter(([name]) => name !== "*");
    if (named.length > 0) {
      const list = named.map(([name, local]) => `${text(name)}: ${local}`).join(", ");
      head.push(`const { ${list} } = require(${target(from)});`);
    } else if (names.length === 0) {
      head.push(`require(${target(from)});`);
    }
  }
  const getters = module.exports
    .map(([name, value]) => `${text(name)}: { enumerable: true, get: () => ${value} }`)
    .join(", ");
  const stars = module.stars.map((from) => `Object.assign(exports, require(${target(from)}));`);
  return [
    "(exports, require) => {",
    '"use strict";',
    `Object.defineProperties(exports, { ${getters} });`,
    ...stars,
    ...head,
    module.code.toString(),
    "}",
  ].join("\n");
}

/** Runs a stylesheet through the project's own PostCSS setup. */
async function buildStylesheet(root: string, id: string): Promise<string> {
  const require = createRequire(join(root, "package.json"));
  const plugins: AcceptedPlugin[] = [];
  for (const name of ["postcss.config.mjs", "postcss.config.js", "postcss.config.cjs"]) {
    let config: { plugins?: Record<string, object> | string[] };
    try {
      config = (await import(pathToFileURL(join(root, name)).href)).default;
    } catch {
      continue;
    }
    const listed = Array.isArray(config.plugins)
      ? config.plugins.map((plugin): [string, object] => [plugin, {}])
      : Object.entries(config.plugins ?? {});
    for (const [plugin, options] of listed) {
      const loaded = await import(pathToFileURL(require.resolve(plugin)).href);
      plugins.push((loaded.default ?? loaded)(options));
    }
    break;
  }
  const from = join(root, id);
  const result = await postcss(plugins).process(readFileSync(from, "utf8"), { from });
  return transformCss({
    filename: id,
    code: Buffer.from(result.css),
    minify: true,
  }).code.toString();
}

/** Compiles only what a change reaches, or says why it needs a normal deploy. */
export async function compilePatch(options: {
  root: string;
  changed: string[];
  /** The project as it was when it was deployed. */
  deployed: Snapshot;
  version: string;
}): Promise<Compiled> {
  const { root, deployed, version } = options;
  const now = readSnapshot(root);
  const users = new Map<string, string[]>();
  for (const [id, module] of now) {
    for (const file of module.files.values()) users.set(file, [...(users.get(file) ?? []), id]);
  }

  const reasons = new Set<string>();
  const included = new Set<string>();
  const boundaries = new Set<string>();
  const queue = options.changed.filter((id) => SCRIPT.test(id) || id.endsWith(".module.css"));
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (included.has(id)) continue;
    const module = now.get(id);
    if (module?.useServer) {
      reasons.add(`${id} is a server action`);
      continue;
    }
    if (module && !module.useClient && SERVER_FILE.test(id)) {
      reasons.add(`${id} runs on the server`);
      continue;
    }
    included.add(id);
    if (module?.isBoundary) {
      if (deployed.has(id)) boundaries.add(id);
      // A new component goes live through the components that use it.
      else queue.push(...(users.get(id) ?? []));
      continue;
    }
    queue.push(...(users.get(id) ?? []));
  }

  // Whatever the new code imports must already be on the page, or come along.
  for (const boundary of boundaries) {
    const had = reachable(deployed, boundary);
    const pending = [boundary];
    const seen = new Set<string>();
    for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const module = now.get(id);
      if (!module) continue;
      if (!included.has(id) && had.files.has(id)) continue;
      if (!included.has(id)) {
        if (deployed.has(id) && module.createsContext) {
          reasons.add(`${id} holds a context that ${boundary} did not use before`);
        }
        included.add(id);
      }
      for (const [name, used] of module.packages) {
        if (ALWAYS_SHARED.has(name)) continue;
        const known = had.packages.get(name);
        const missing = [...used].filter((item) => !known?.has(item) && !known?.has("*"));
        if (!known || missing.length > 0) {
          reasons.add(`${id} uses ${missing.join(", ") || name} from ${name}, which is new here`);
        }
      }
      pending.push(...module.files.values());
      for (const file of module.files.values()) {
        const isAsset = !SCRIPT.test(file) && !file.endsWith(".css");
        if (isAsset && !had.files.has(file)) reasons.add(`${file} is a new file for ${boundary}`);
        if (file.endsWith(".module.css") && !had.files.has(file)) included.add(file);
      }
    }
  }
  if (reasons.size > 0) return { kind: "deploy", reasons: [...reasons].sort() };

  const styles: string[] = [];
  const functions: string[] = [];
  for (const id of [...included].sort()) {
    if (id.endsWith(".module.css")) {
      const { code, exports = {} } = transformCss({
        filename: id,
        code: readFileSync(join(root, id)),
        cssModules: { pattern: "[name]_[local]_[hash]" },
        minify: true,
      });
      styles.push(code.toString());
      const names = Object.entries(exports).map(([name, value]) => [
        name,
        [value.name, ...value.composes.map((other) => other.name)].join(" "),
      ]);
      const json = JSON.stringify(Object.fromEntries(names));
      functions.push(`${JSON.stringify(id)}: (exports) => { exports.default = ${json}; }`);
    } else {
      functions.push(`${JSON.stringify(id)}: ${toFunction(root, id)}`);
    }
  }
  const sheets = new Set([...now.values()].flatMap((module) => [...module.files.values()]));
  for (const id of [...sheets].filter((file) => /(?<!\.module)\.css$/.test(file)).sort()) {
    const isTailwind = /@import\s+["']tailwindcss|@tailwind\s/.test(
      readFileSync(join(root, id), "utf8"),
    );
    if (isTailwind || options.changed.includes(id)) styles.push(await buildStylesheet(root, id));
  }
  const script = [
    "((globalThis.__PATCHSHIP__ ??= {}).patches ??= {})",
    `[${JSON.stringify(version)}] = {\n${functions.join(",\n")}\n};\n`,
  ].join("");
  return { kind: "patch", script, styles, modules: [...boundaries].sort() };
}
