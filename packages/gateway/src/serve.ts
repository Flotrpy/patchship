import type { FileInfo } from "./pack.ts";
import type { State, Version } from "./state.ts";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
};

export function contentType(path: string): string {
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return TYPES[extension] ?? "application/octet-stream";
}

/** The file paths a page address can mean, best match first. */
export function pageCandidates(pathname: string): string[] | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  path = path.replace(/^\/+|\/+$/g, "");
  if (path === "") return ["index.html"];
  return [path, `${path}.html`, `${path}/index.html`];
}

export type PageMatch =
  | { kind: "file"; path: string; file: FileInfo }
  | { kind: "removed" }
  /** The deployment has the right answer. */
  | { kind: "deployment" };

/** Decides which file answers a page request in one version. */
export function matchPage(version: Version, pathname: string, singlePage: boolean): PageMatch {
  const candidates = pageCandidates(pathname);
  if (!candidates) return { kind: "deployment" };
  for (const path of candidates) {
    const file = version.files[path];
    if (file) return { kind: "file", path, file };
  }
  if (candidates.some((path) => path.endsWith(".html") && version.removed.includes(path))) {
    return { kind: "removed" };
  }
  // In a single-page app, `/settings` is answered by `index.html`. Without
  // this, `/` would show the new version and `/settings` the old one.
  const looksLikeFile = /\.[a-z0-9]+$/i.test(pathname);
  const index = version.files["index.html"];
  if (singlePage && index && !looksLikeFile) {
    return { kind: "file", path: "index.html", file: index };
  }
  return { kind: "deployment" };
}

/** Finds an asset in any kept version, newest first, so open tabs still work. */
export function findAsset(state: State, path: string): FileInfo | undefined {
  for (let i = state.versions.length - 1; i >= 0; i--) {
    const file = state.versions[i]?.files[path];
    if (file) return file;
  }
  return undefined;
}

/** Local scripts, styles and images that a page needs to work. */
export function pageReferences(html: string, pagePath: string): string[] {
  const page = new URL(pagePath, "http://site.invalid/");
  const found = new Set<string>();
  const visible = html.replace(/<!--[\s\S]*?-->/g, "");
  const tags = /<(?:script|link|img|source)\b[^>]*?\s(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  for (const match of visible.matchAll(tags)) {
    const isLink = /^<link/i.test(match[0]);
    if (isLink && !/rel\s*=\s*["']?(?:stylesheet|modulepreload|preload|icon)/i.test(match[0])) {
      continue;
    }
    const target = match[1] ?? match[2] ?? "";
    if (target === "" || /^(?:data|blob):/i.test(target)) continue;
    let url: URL;
    try {
      url = new URL(target.replaceAll("&amp;", "&"), page);
    } catch {
      continue;
    }
    if (url.origin !== page.origin) continue;
    try {
      found.add(decodeURIComponent(url.pathname).slice(1));
    } catch {
      found.add(url.pathname.slice(1));
    }
  }
  return [...found];
}
