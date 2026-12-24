import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { readSnapshot } from "./snapshot.ts";

type Rewrites = Awaited<ReturnType<NonNullable<NextConfig["rewrites"]>>>;

const BASE = ".patchship/base.json";

/** Prepares a Next.js project so that saved components can go live. */
export function withPatchShip(config: NextConfig = {}): NextConfig {
  const root = process.cwd();
  // The server keeps a list of the sources it was built from. Later saves are
  // compared with it. It is never public, because it holds file names.
  mkdirSync(join(root, ".patchship"), { recursive: true });
  writeFileSync(join(root, BASE), JSON.stringify(readSnapshot(root)));

  const loader = fileURLToPath(new URL("./loader.js", import.meta.url));
  const rule = { loader, options: { root } };
  return {
    ...config,
    turbopack: {
      ...config.turbopack,
      resolveAlias: { ...config.turbopack?.resolveAlias, "@patchship/next/base": `./${BASE}` },
      rules: {
        ...config.turbopack?.rules,
        "*.{ts,tsx,js,jsx}": { condition: { not: "foreign" }, loaders: [rule] },
      },
    },
    webpack(webpackConfig, options) {
      webpackConfig.resolve.alias["@patchship/next/base"] = join(root, BASE);
      webpackConfig.module.rules.push({
        test: /\.[jt]sx?$/,
        exclude: /node_modules/,
        enforce: "pre",
        use: [rule],
      });
      return config.webpack?.(webpackConfig, options) ?? webpackConfig;
    },
    async rewrites(): Promise<Rewrites> {
      const own = { source: "/_patchship/:path*", destination: "/api/patchship/:path*" };
      const others = (await config.rewrites?.()) ?? [];
      if (Array.isArray(others)) return [own, ...others];
      return { ...others, beforeFiles: [own, ...(others.beforeFiles ?? [])] };
    },
  };
}
