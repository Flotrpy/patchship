import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

/** Prepares a Next.js project so that saved components can go live. */
export function withPatchShip(config: NextConfig = {}): NextConfig {
  const root = process.cwd();
  const loader = fileURLToPath(new URL("./loader.js", import.meta.url));
  const rule = { loader, options: { root } };
  return {
    ...config,
    turbopack: {
      ...config.turbopack,
      rules: {
        ...config.turbopack?.rules,
        "*.{ts,tsx,js,jsx}": { condition: { not: "foreign" }, loaders: [rule] },
      },
    },
    webpack(webpackConfig, options) {
      webpackConfig.module.rules.push({
        test: /\.[jt]sx?$/,
        exclude: /node_modules/,
        enforce: "pre",
        use: [rule],
      });
      return config.webpack?.(webpackConfig, options) ?? webpackConfig;
    },
  };
}
