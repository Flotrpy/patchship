import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transform as transformCss } from "lightningcss";
import postcss, { type AcceptedPlugin } from "postcss";
import { stripTypes, type Unwrapped, unwrapExports } from "./exports.ts";
import { SERVER_FILE } from "./loader.ts";
import { resolveLocal } from "./resolve.ts";
import { changedFiles, SCRIPT, type Snapshot } from "./snapshot.ts";

export type Compiled =
  | { kind: "patch"; script: string; styles: string[]; modules: string[] }
  /** The sources are the same as in the deployed site. */
  | { kind: "same" }
  | { kind: "deploy"; reasons: string[] };

/** Everything a module uses in the deployed site, directly or not. */
function reachable(snapshot: Snapshot, start: string) {
  const files = new Set<string>();
  const packages = new Map<string, Set<string>>();
  const queue = [start];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (files.has(id)) continue;
    files.add(id);
    const module = snapshot.modules[id];
    if (!module) continue;
    queue.push(...Object.values(module.files));
    for (const [name, used] of Object.entries(module.packages)) {
      packages.set(name, new Set([...(packages.get(name) ?? []), ...used]));
    }
  }
  return { files, packages };
}

/** Always shared by the boundary itself, see `boundary.tsx`. */
const ALWAYS_SHARED = new Set(["react", "react/jsx-runtime"]);

/** Turns one module into a function that gets its imports passed in. */
function toFunction(root: string, id: string, define: Record<string, string>): string {
  const source = readFileSync(join(root, id), "utf8");
  const module: Unwrapped = unwrapExports(id, stripTypes(id, source, "automatic", define));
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

const pluginsByRoot = new Map<string, Promise<AcceptedPlugin[]>>();

/** The project's own PostCSS setup. Loaded once, because Tailwind is large. */
async function loadPlugins(root: string): Promise<AcceptedPlugin[]> {
  const require = createRequire(join(root, "package.json"));
  for (const name of ["postcss.config.mjs", "postcss.config.js", "postcss.config.cjs"]) {
    if (!existsSync(join(root, name))) continue;
    const { default: config } = await import(pathToFileURL(join(root, name)).href);
    const listed: [string, object][] = Array.isArray(config.plugins)
      ? config.plugins.map((plugin: string) => [plugin, {}])
      : Object.entries(config.plugins ?? {});
    return Promise.all(
      listed.map(async ([plugin, options]) => {
        const loaded = await import(pathToFileURL(require.resolve(plugin)).href);
        return (loaded.default ?? loaded)(options);
      }),
    );
  }
  return [];
}

async function buildStylesheet(root: string, id: string): Promise<string> {
  let plugins = pluginsByRoot.get(root);
  if (!plugins) {
    plugins = loadPlugins(root);
    pluginsByRoot.set(root, plugins);
  }
  const from = join(root, id);
  const { css } = await postcss(await plugins).process(readFileSync(from, "utf8"), { from });
  return transformCss({ filename: id, code: Buffer.from(css), minify: true }).code.toString();
}

/** Compiles only what a change reaches, or says why it needs a normal deploy. */
export async function compilePatch(options: {
  root: string;
  /** The project as it was when it was deployed. */
  deployed: Snapshot;
  now: Snapshot;
  /** Values that Next.js writes into the code, such as public variables. */
  define: Record<string, string>;
  /** Names the patch inside the page. The same for the same content. */
  key: (content: string) => string;
}): Promise<Compiled> {
  const { root, deployed, now, define } = options;
  const changed = changedFiles(deployed, now);
  if (changed.length === 0) return { kind: "same" };
  const users = new Map<string, string[]>();
  for (const [id, module] of Object.entries(now.modules)) {
    for (const file of Object.values(module.files)) {
      users.set(file, [...(users.get(file) ?? []), id]);
    }
  }

  const reasons = new Set<string>();
  const included = new Set<string>();
  const boundaries = new Set<string>();
  const queue: string[] = [];
  for (const id of changed) {
    const before = deployed.modules[id];
    if (before && !now.modules[id]) {
      // Whatever used a removed client file has changed as well.
      if (!before.useClient && SERVER_FILE.test(id)) reasons.add(`${id} was removed`);
    } else if (SCRIPT.test(id) || id.endsWith(".module.css")) {
      queue.push(id);
    } else if (!id.endsWith(".css")) {
      reasons.add(`${id} is part of the deployed files`);
    }
  }
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (included.has(id)) continue;
    const module = now.modules[id];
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
      if (deployed.modules[id]) boundaries.add(id);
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
      const module = now.modules[id];
      if (!module) continue;
      if (!included.has(id) && had.files.has(id)) continue;
      if (!included.has(id)) {
        if (deployed.modules[id] && module.createsContext) {
          reasons.add(`${id} holds a context that ${boundary} did not use before`);
        }
        included.add(id);
      }
      for (const [name, used] of Object.entries(module.packages)) {
        if (ALWAYS_SHARED.has(name)) continue;
        const known = had.packages.get(name);
        const missing = used.filter((item) => !known?.has(item) && !known?.has("*"));
        if (!known || missing.length > 0) {
          reasons.add(`${id} uses ${missing.join(", ") || name} from ${name}, which is new here`);
        }
      }
      const files = Object.values(module.files);
      pending.push(...files);
      for (const file of files) {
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
      functions.push(`${JSON.stringify(id)}: ${toFunction(root, id, define)}`);
    }
  }
  const sheets = new Set(Object.keys(now.assets));
  for (const id of [...sheets].filter((file) => /(?<!\.module)\.css$/.test(file)).sort()) {
    const isTailwind = /@import\s+["']tailwindcss|@tailwind\s/.test(
      readFileSync(join(root, id), "utf8"),
    );
    if (isTailwind || changed.includes(id)) styles.push(await buildStylesheet(root, id));
  }
  const body = `{\n${functions.join(",\n")}\n}`;
  const patches = "((globalThis.__PATCHSHIP__ ??= {}).patches ??= {})";
  const script = `${patches}[${JSON.stringify(options.key(body))}] = ${body};\n`;
  return { kind: "patch", script, styles, modules: [...boundaries].sort() };
}
