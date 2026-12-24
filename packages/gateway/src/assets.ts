import type { Store } from "@patchship/store";
import { sha256 } from "./bytes.ts";
import type { FileIndex } from "./gateway.ts";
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
