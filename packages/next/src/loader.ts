import { relative, sep } from "node:path";
import { transformSync } from "oxc-transform";
import { unwrapExports } from "./exports.ts";
import { resolveLocal } from "./resolve.ts";

interface LoaderContext {
  resourcePath: string;
  getOptions(): { root: string };
}

/** Files that Next.js runs on the server and that never reach the browser. */
export const SERVER_FILE =
  /(?:^|\/)(?:page|layout|template|default|route|loading|not-found|proxy|middleware|instrumentation|sitemap|robots|manifest|opengraph-image|twitter-image|icon|apple-icon)\.[cm]?[jt]sx?$/;

const RUNTIME = "@patchship/next/boundary";

/** Removes the types, which also drops imports that are only used as types. */
export function stripTypes(filename: string, source: string, jsx: "preserve" | "automatic") {
  const result = transformSync(filename, source, {
    lang: /\.[cm]?ts$/.test(filename) ? "ts" : "tsx",
    jsx: jsx === "preserve" ? "preserve" : { runtime: "automatic", development: false },
    target: "es2022",
  });
  const [error] = result.errors;
  if (error) throw new Error(error.codeframe ?? error.message);
  return result.code;
}

/**
 * Prepares one module so that it can be replaced later:
 *
 * - it announces what it exports and imports, so that a newer version of
 *   another module can use the very same React, contexts and styles
 * - in a `"use client"` module, each exported component goes through a boundary
 *   that shows the newer version when there is one
 */
export default function loader(this: LoaderContext, source: string): string {
  const { root } = this.getOptions();
  const id = relative(root, this.resourcePath).split(sep).join("/");
  if (id.startsWith("..") || id.includes("node_modules/")) return source;

  const module = unwrapExports(id, stripTypes(this.resourcePath, source, "preserve"));
  if (module.useServer || (SERVER_FILE.test(id) && !module.useClient)) return source;
  if (module.imports.some(({ source }) => source === "server-only")) return source;

  const { code, exports, imports, stars, useClient } = module;
  const text = JSON.stringify;
  const footer: string[] = [];
  stars.forEach((source, index) => {
    footer.push(
      `import * as __ps_star${index} from ${text(source)};`,
      `export * from ${text(source)};`,
    );
  });
  const own = exports.map(([name, value]) => `get ${text(name)}() { return ${value}; }`);
  const starred = stars.map((_, index) => `...__ps_star${index}`);
  footer.push(
    `import { provide as __ps_provide, swappable as __ps_swappable } from ${text(RUNTIME)};`,
    `__ps_provide(${text(id)}, { ${[...starred, ...own].join(", ")} });`,
  );
  for (const { source, names } of imports) {
    // Other modules of the project announce themselves.
    const local = resolveLocal(root, id, source);
    if (names.length === 0 || (local && /\.[cm]?[jt]sx?$/.test(local))) continue;
    const values = names.map(([imported, name]) =>
      imported === "*" ? `...${name}` : `${text(imported)}: ${name}`,
    );
    footer.push(`__ps_provide(${text(local ?? source)}, { ${values.join(", ")} });`);
  }
  exports.forEach(([name, value], index) => {
    const exported = name === "default" ? "default" : name;
    if (useClient) {
      const local = `__ps_out${index}`;
      footer.push(`const ${local} = __ps_swappable(${text(id)}, ${text(name)}, ${value});`);
      footer.push(`export { ${local} as ${exported} };`);
    } else {
      footer.push(`export { ${value} as ${exported} };`);
    }
  });
  return `${code.toString()}\n${footer.join("\n")}\n`;
}
