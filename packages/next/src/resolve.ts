import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";

const ENDINGS = ["", ".tsx", ".ts", ".jsx", ".js", ".mjs", "/index.tsx", "/index.ts", "/index.js"];

const aliases = new Map<string, [prefix: string, target: string][]>();

/** Reads `paths` such as `"@/*": ["./src/*"]` from the project's tsconfig. */
function readAliases(root: string): [string, string][] {
  const known = aliases.get(root);
  if (known) return known;
  let found: [string, string][] = [];
  try {
    const text = readFileSync(join(root, "tsconfig.json"), "utf8");
    const { compilerOptions = {} } = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
    const base = compilerOptions.baseUrl ?? ".";
    found = Object.entries<string[]>(compilerOptions.paths ?? {}).map(([from, [to = ""]]) => [
      from.replace(/\*$/, ""),
      posix.normalize(posix.join(base, to.replace(/\*$/, ""))),
    ]);
  } catch {
    // Without a readable tsconfig there are no aliases.
  }
  aliases.set(root, found);
  return found;
}

/** Turns an import inside the project into its path, or `null` for a package. */
export function resolveLocal(root: string, from: string, source: string): string | null {
  const candidates: string[] = [];
  if (source.startsWith("."))
    candidates.push(posix.join(dirname(from).replaceAll("\\", "/"), source));
  for (const [prefix, target] of readAliases(root)) {
    if (source.startsWith(prefix)) candidates.push(posix.join(target, source.slice(prefix.length)));
  }
  for (const candidate of candidates) {
    if (candidate.startsWith("..")) continue;
    for (const ending of ENDINGS) {
      const path = join(root, candidate + ending);
      if (existsSync(path) && statSync(path).isFile()) return posix.normalize(candidate + ending);
    }
  }
  return null;
}
