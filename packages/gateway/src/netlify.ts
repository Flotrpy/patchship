import { NetlifyBlobStore } from "@patchship/store/netlify";
import { handlerName, serveAsset, serveHandler } from "./assets.ts";
import { openDeveloperLink } from "./developer.ts";
import { API_PREFIX, type BaseManifest, fileIndex, Gateway } from "./gateway.ts";
import { parseKeys } from "./sign.ts";
import { parseState } from "./state.ts";

/** The parts of Netlify's function context that are used here. */
interface Context {
  deploy: { id: string };
  waitUntil(work: Promise<unknown>): void;
}

let base: BaseManifest | null = null;

/** The function behind `/_patchship/*`, new files and handlers. */
export async function handleApi(request: Request, context: Context): Promise<Response> {
  const url = new URL(request.url);
  const store = new NetlifyBlobStore();
  const keys = parseKeys(process.env.PATCHSHIP_KEY);
  if (url.pathname === `${API_PREFIX}developer`) {
    return openDeveloperLink(request, keys, Date.now());
  }
  const isOwn = url.pathname.startsWith(API_PREFIX);
  const page = /^\/_patchship\/file\/([0-9a-f]{64})\/(.+)$/.exec(url.pathname);
  if (!isOwn || page) {
    // Reads are always up to date here, so no cache has to be asked first.
    const pointer = await store.readPointer();
    const index = pointer ? fileIndex(parseState(pointer.text)) : {};
    const handler = handlerName(url.pathname);
    if (handler) return serveHandler(handler, index, store, request, process.env);
    const path = decodeURIComponent(page?.[2] ?? url.pathname.slice(1));
    return serveAsset(path, index, store, page?.[1]);
  }

  const gateway = new Gateway({
    store,
    keys,
    deployment: context.deploy.id,
    baseManifest: async () => {
      if (!base) {
        const response = await fetch(new URL(`${API_PREFIX}base.json`, url));
        base = response.ok ? ((await response.json()) as BaseManifest) : null;
      }
      return base;
    },
    // Pages read the store on each visit, so there is no copy to renew.
    onLive: async () => {},
    cacheUntilLive: (headers) => headers.set("cache-control", "no-store"),
    background: (work) => context.waitUntil(work),
  });
  return gateway.handleApi(request);
}
