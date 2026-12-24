import type { Store } from "@patchship/store";
import { sha256 } from "./bytes.ts";
import type { FileIndex } from "./gateway.ts";
import { compileHandler, HANDLER_FOLDER, readLimits, runHandler } from "./handler.ts";
import { contentType } from "./serve.ts";

/** One year. Hashed files never change under the same name. */
const FOREVER = "public, max-age=31536000, immutable";

/** Answers a request for a file that is not part of the deployment. */
export async function serveAsset(
  path: string,
  index: FileIndex,
  store: Store,
  wantedHash?: string,
): Promise<Response> {
  const missing = () =>
    new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const place = index[path];
  // Handlers are code for the server. Their files are never sent out.
  if (path.startsWith("_handlers/")) return missing();
  if (!place || (wantedHash !== undefined && place[0] !== wantedHash)) return missing();
  const [hash, packName, offset, size] = place;
  const pack = await store.readPack(packName);
  if (!pack) return missing();
  const body = pack.slice(offset, offset + size);
  if ((await sha256(body)) !== hash) {
    console.error(`patchship: ${path} does not match its hash and was not served.`);
    return new Response("Damaged file", { status: 500, headers: { "cache-control": "no-store" } });
  }
  const isPage = path.endsWith(".html");
  return new Response(body, {
    headers: {
      "content-type": contentType(path),
      "x-content-type-options": "nosniff",
      // Browsers must ask again for a page, but the host's cache keeps it
      // because its address contains the hash.
      "cache-control": isPage ? "public, max-age=0, must-revalidate" : FOREVER,
      "cdn-cache-control": FOREVER,
    },
  });
}

/** Answers `/api/<name>` with a handler of the live version, if there is one. */
export async function serveHandler(
  name: string,
  index: FileIndex,
  store: Store,
  request: Request,
  variables: Record<string, string | undefined>,
): Promise<Response> {
  const read = async (path: string): Promise<Uint8Array | null> => {
    const place = index[path];
    if (!place) return null;
    const [hash, packName, offset, size] = place;
    const body = (await store.readPack(packName))?.slice(offset, offset + size);
    if (!body || (await sha256(body)) !== hash) throw new Error(`${path} is missing or damaged.`);
    return body;
  };
  const path = `${HANDLER_FOLDER}${name}.wasm`;
  const place = index[path];
  if (!place) return Response.json({ error: "not-found" }, { status: 404 });
  const settings = await read(`${HANDLER_FOLDER}${name}.json`);
  const limits = readLimits(settings && new TextDecoder().decode(settings));
  const module = await compileHandler(place[0], limits, async () => {
    const wasm = await read(path);
    if (!wasm) throw new Error(`${path} is missing.`);
    return wasm;
  });
  return runHandler(name, module, limits, request, variables);
}

/** `/api/hello` gives `hello`. */
export const handlerName = (pathname: string): string | null =>
  /^\/api\/([a-z0-9][a-z0-9-]*)$/.exec(pathname)?.[1] ?? null;
