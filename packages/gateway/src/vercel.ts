import { VercelBlobStore } from "@patchship/store/vercel";
import { dangerouslyDeleteByTag, next, rewrite, waitUntil } from "@vercel/functions";
import { serveAsset } from "./assets.ts";
import { API_PREFIX, type BaseManifest, type FileIndex, Gateway, type LiveView, servePage } from "./gateway.ts";
import { parseKeys } from "./sign.ts";

const TAG = "patchship-live";
/** If the live view takes longer than this, visitors get the deployment. */
const LIVE_TIMEOUT_MS = 1_000;
/** The tag purge keeps the view fresh. This only limits a purge that failed. */
const VIEW_SECONDS = 3600;

const deployment = () => process.env.VERCEL_DEPLOYMENT_ID ?? "local";

async function getJson<T>(url: URL, timeoutMs: number): Promise<T | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return response.ok ? ((await response.json()) as T) : null;
}

let base: BaseManifest | null = null;

/** The function behind `/_patchship/*` and behind files the deployment lacks. */
export async function handleApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const store = new VercelBlobStore();

  const asset = assetPath(url.pathname);
  if (asset) {
    const index = await getJson<FileIndex>(new URL(`${API_PREFIX}files`, url), 5_000);
    return serveAsset(asset.path, index ?? {}, store, asset.hash);
  }

  const gateway = new Gateway({
    store,
    keys: parseKeys(process.env.PATCHSHIP_KEY),
    deployment: deployment(),
    baseManifest: async () => {
      base ??= await getJson<BaseManifest>(new URL(`${API_PREFIX}base.json`, url), 5_000);
      return base;
    },
    onLive: async () => {
      await dangerouslyDeleteByTag(TAG);
      // A visitor who asked just before the change can put the old view back
      // into the cache, so it is cleared once more a little later.
      const again = async () => {
        await new Promise((done) => setTimeout(done, 1_500));
        await dangerouslyDeleteByTag(TAG);
      };
      waitUntil(again().catch(() => {}));
    },
    cacheUntilLive: (headers) => {
      headers.set("cache-control", "public, max-age=0, must-revalidate");
      headers.set("vercel-cdn-cache-control", `public, max-age=${VIEW_SECONDS}`);
      headers.set("vercel-cache-tag", TAG);
    },
    background: waitUntil,
  });
  return gateway.handleApi(request);
}

function assetPath(pathname: string): { path: string; hash?: string } | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const byHash = /^\/_patchship\/file\/([0-9a-f]{64})\/(.+)$/.exec(path);
  if (byHash?.[1] && byHash[2]) return { hash: byHash[1], path: byHash[2] };
  return path.startsWith(API_PREFIX) || path.startsWith("/api/") ? null : { path: path.slice(1) };
}

export interface PageOptions {
  /** Every address is answered by `index.html`, as in most Vite apps. */
  singlePage: boolean;
}

/** Runs before the cache and answers page requests with the live version. */
export async function handlePage(request: Request, options: PageOptions): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return next();
  try {
    const url = new URL(request.url);
    const view = await getJson<LiveView>(new URL(`${API_PREFIX}live`, url), LIVE_TIMEOUT_MS);
    if (!view) return next();
    const result = servePage(view, request, { deployment: deployment(), ...options });
    if (!result) return next();
    if ("response" in result) return result.response;
    return rewrite(new URL(`${API_PREFIX}file/${result.file.hash}/${encodeURI(result.path)}`, url));
  } catch (error) {
    // The site must keep working when PatchShip does not.
    console.error("patchship: showing the last full deploy:", error);
    return next();
  }
}
