import type { Store } from "@patchship/store";
import { VercelBlobStore } from "@patchship/store/vercel";
import {
  dangerouslyDeleteByTag,
  getCache,
  next,
  type RuntimeCache,
  rewrite,
  waitUntil,
} from "@vercel/functions";
import { handlerName, serveAsset, serveHandler } from "./assets.ts";
import { type DeveloperMode, developerMode, openDeveloperLink } from "./developer.ts";
import {
  API_PREFIX,
  type BaseManifest,
  buildView,
  type FileIndex,
  fileIndex,
  Gateway,
  type LiveView,
  servePage,
} from "./gateway.ts";
import { parseKeys } from "./sign.ts";
import { activeVersion, parseState, previewVersion, type State } from "./state.ts";

const TAG = "patchship-live";
/** If the live view takes longer than this, visitors get the deployment. */
const LIVE_TIMEOUT_MS = 1_000;
/** How long the copies may live. Each save replaces them long before that. */
const COPY_SECONDS = 24 * 3600;
/** Waits between looks for a file that is missing, about two seconds in total. */
const INDEX_RETRY_MS = [0, 150, 350, 600, 900];

const deployment = () => process.env.VERCEL_DEPLOYMENT_ID ?? "local";

async function getJson<T>(url: URL, timeoutMs: number): Promise<T | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return response.ok ? ((await response.json()) as T) : null;
}

/**
 * The live view is read from three places, fastest first:
 *
 * 1. Runtime Cache, which each save overwrites.
 * 2. The CDN's copy of `/_patchship/live`, used when 1 is empty.
 * 3. The Blob store, which the function behind 2 reads.
 *
 * Measured on 23 Dec 2026, 1 and 2 can both return the old view for up to
 * about two seconds after a save. Only 3 is always up to date, but Vercel Hobby
 * includes just 10,000 of these reads a month. So the developer's own browser,
 * which carries a signed cookie, reads 3, and visitors read 1.
 */
interface Copy {
  view: LiveView;
}
interface IndexCopy {
  revision: number;
  files: FileIndex;
}

// On Hobby, all projects of an account share one Runtime Cache. By default,
// keys are shortened to a 32-bit hash, which could mix up two projects.
const openCache = () => getCache({ keyHashFunction: (key) => key });
const copyKey = (what: "live" | "files") =>
  `patchship-${process.env.VERCEL_PROJECT_ID ?? "local"}-${what}`;

const readCopy = async <T>(cache: RuntimeCache, what: "live" | "files") =>
  (await cache.get(copyKey(what))) as T | null | undefined;

async function writeCopies(view: LiveView, files: FileIndex): Promise<void> {
  const cache = openCache();
  const options = { ttl: COPY_SECONDS };
  // The index goes first. A page must never name a script the index lacks.
  await cache.set(
    copyKey("files"),
    { revision: view.revision, files } satisfies IndexCopy,
    options,
  );
  await cache.set(copyKey("live"), { view } satisfies Copy, options);
}

let base: BaseManifest | null = null;

/**
 * Finds the index that lists `path`. A visitor who just got a new page may ask
 * a cache that is still a moment behind, so the caches are asked again before
 * giving up. Reading the store instead would let strangers use up its free
 * reads with made-up addresses.
 */
async function findIndex(path: string, url: URL): Promise<FileIndex> {
  for (const wait of INDEX_RETRY_MS) {
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    const copy = await readCopy<IndexCopy>(openCache(), "files").catch(() => null);
    if (copy?.files[path]) return copy.files;
    const cached = await getJson<FileIndex>(new URL(`${API_PREFIX}files`, url), 5_000).catch(
      () => null,
    );
    if (cached?.[path]) return cached;
  }
  return {};
}

async function newestState(store: Store): Promise<State | null> {
  const pointer = await store.readPointer();
  return pointer && parseState(pointer.text);
}

/** The function behind `/_patchship/*` and behind files the deployment lacks. */
export async function handleApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const store = new VercelBlobStore();

  const keys = parseKeys(process.env.PATCHSHIP_KEY);
  if (url.pathname === `${API_PREFIX}developer`) {
    return openDeveloperLink(request, keys, Date.now());
  }
  const handler = handlerName(url.pathname);
  if (handler && handler !== "patchship") {
    const developer = await developerMode(request, keys, Date.now());
    const state = developer ? await newestState(store) : null;
    const path = `_handlers/${handler}.wasm`;
    const index = state ? fileIndex(state) : await findIndex(path, url);
    return serveHandler(handler, index, store, request, process.env);
  }
  const asset = assetPath(url.pathname);
  if (asset) {
    const developer = await developerMode(request, keys, Date.now());
    const state = developer ? await newestState(store) : null;
    const index = state ? fileIndex(state) : await findIndex(asset.path, url);
    return serveAsset(asset.path, index, store, asset.hash);
  }

  const gateway = new Gateway({
    store,
    keys,
    deployment: deployment(),
    baseManifest: async () => {
      base ??= await getJson<BaseManifest>(new URL(`${API_PREFIX}base.json`, url), 5_000);
      return base;
    },
    onLive: async (view, files) => {
      await Promise.all([writeCopies(view, files), dangerouslyDeleteByTag(TAG)]);
      // Someone who read the store just before the change can still write the
      // old view back, so the copies are settled once more a little later.
      const again = async () => {
        await new Promise((done) => setTimeout(done, 1_500));
        const now = await readCopy<Copy>(openCache(), "live");
        if (!now || now.view.revision < view.revision) await writeCopies(view, files);
        await dangerouslyDeleteByTag(TAG);
      };
      waitUntil(again().catch(() => {}));
    },
    onRead: (view, files) => {
      const fill = async () => {
        const now = await readCopy<Copy>(openCache(), "live");
        if (!now || now.view.revision < view.revision) await writeCopies(view, files);
      };
      waitUntil(fill().catch(() => {}));
    },
    cacheUntilLive: (headers) => {
      headers.set("cache-control", "public, max-age=0, must-revalidate");
      headers.set("vercel-cdn-cache-control", `public, max-age=${COPY_SECONDS}`);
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

/** Always up to date, at the cost of one store read. */
async function newestView(mode: DeveloperMode): Promise<LiveView | null> {
  const store = new VercelBlobStore();
  const state = await newestState(store);
  if (!state) return null;
  const id = deployment();
  const version = mode === "preview" ? previewVersion(state, id) : activeVersion(state, id);
  return buildView(state, store, id, undefined, version);
}

async function liveView(url: URL): Promise<LiveView | null> {
  const timeout = new Promise<null>((done) => setTimeout(done, LIVE_TIMEOUT_MS / 2, null));
  const copy = readCopy<Copy>(openCache(), "live").catch(() => null);
  const found = await Promise.race([copy, timeout]);
  return found?.view ?? getJson<LiveView>(new URL(`${API_PREFIX}live`, url), LIVE_TIMEOUT_MS);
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
    const keys = parseKeys(process.env.PATCHSHIP_KEY);
    const developer = await developerMode(request, keys, Date.now());
    const view = await (developer ? newestView(developer) : liveView(url));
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
