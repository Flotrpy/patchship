import { NetlifyBlobStore } from "@patchship/store/netlify";
import { developerMode } from "./developer.ts";
import { API_PREFIX, buildView, servePage } from "./gateway.ts";
import { parseKeys } from "./sign.ts";
import { activeVersion, parseState, previewVersion } from "./state.ts";

interface Context {
  deploy: { id: string };
}

/** Netlify's edge functions run on Deno and offer variables through this. */
declare const Netlify: { env: { get(name: string): string | undefined } };

/** If the store takes longer than this, visitors get the deployment. */
const TIMEOUT_MS = 1_000;

/**
 * Runs before a page is served. Returning nothing means that Netlify answers as
 * usual, so the site keeps working when the store does not.
 */
export async function handlePage(
  request: Request,
  context: Context,
  options: { singlePage: boolean },
): Promise<Response | URL | undefined> {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  const find = async () => {
    const store = new NetlifyBlobStore();
    const pointer = await store.readPointer();
    if (!pointer) return undefined;
    const state = parseState(pointer.text);
    const deployment = context.deploy.id;
    const keys = parseKeys(Netlify.env.get("PATCHSHIP_KEY"));
    const mode = await developerMode(request, keys, Date.now());
    const pick = mode === "preview" ? previewVersion : activeVersion;
    const version = pick(state, deployment);
    if (!version) return undefined;
    const view = await buildView(state, store, deployment, undefined, version);
    const result = servePage(view, request, { deployment, ...options });
    if (!result) return undefined;
    if ("response" in result) return result.response;
    const path = `${API_PREFIX}file/${result.file.hash}/${encodeURI(result.path)}`;
    return new URL(path, request.url);
  };
  const late = new Promise<undefined>((done) => setTimeout(done, TIMEOUT_MS, undefined));
  try {
    return await Promise.race([find(), late]);
  } catch (error) {
    console.error("patchship: showing the last full deploy:", error);
    return undefined;
  }
}
