import {
  API_PREFIX,
  Gateway,
  parseKeys,
  readDeveloperLink,
  serveAsset,
  serveHandler,
} from "@patchship/gateway";
import base from "@patchship/next/base";
import { revalidateTag } from "next/cache";
import { draftMode } from "next/headers";
import { after } from "next/server";
import { deployment, LIVE_TAG, openStore, readFileIndex } from "./live.ts";

const renew = () => revalidateTag(LIVE_TAG, { expire: 0 });

const notFound = () =>
  Response.json({ error: "not-found" }, { status: 404, headers: { "cache-control": "no-store" } });

/** The route behind `/_patchship/*`. Export it as `GET` and `POST`. */
async function handle(
  request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path = [] } = await params;
  const [first = "", hash = "", ...rest] = path;
  if (request.method === "GET" && first === "file") {
    return serveAsset(rest.join("/"), await readFileIndex(), openStore(), hash);
  }
  if (request.method === "GET" && first === "developer") {
    const draft = await draftMode();
    const signedFor = new URL(request.url);
    signedFor.host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? "";
    const keys = parseKeys(process.env.PATCHSHIP_KEY);
    const mode = await readDeveloperLink(new Request(signedFor), keys, Date.now());
    if (mode === "preview") draft.enable();
    if (signedFor.searchParams.has("leave")) draft.disable();
    return new Response(null, {
      status: 302,
      headers: { location: "/", "cache-control": "no-store" },
    });
  }
  if (first === "handler" && hash !== "") {
    const url = new URL(`/api/${hash}${new URL(request.url).search}`, request.url);
    const { method, headers } = request;
    const body = method === "GET" || method === "HEAD" ? null : await request.arrayBuffer();
    const original = new Request(url, { method, headers, body });
    return serveHandler(hash, await readFileIndex(), openStore(), original, process.env);
  }
  // The other public addresses of the gateway are only for sites with middleware.
  if (!["push", "undo", "status"].includes(first)) return notFound();

  // Next.js reports its own idea of the address. The signature is for the
  // address that the command really used.
  const original = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const url = new URL(`${API_PREFIX}${path.join("/")}${original.search}`, original);
  if (host) url.host = host;
  const body = request.method === "POST" ? await request.arrayBuffer() : null;
  const signed = new Request(url, { method: request.method, headers: request.headers, body });

  const gateway = new Gateway({
    store: openStore(),
    keys: parseKeys(process.env.PATCHSHIP_KEY),
    deployment: deployment(),
    baseManifest: async () => base && { id: base.id, files: {}, env: base.env, next: base },
    onLive: async () => {
      renew();
      // A page that was being rendered during the push can still be stored with
      // the old version, so everything is renewed once more a little later.
      after(async () => {
        await new Promise((done) => setTimeout(done, 1_500));
        renew();
      });
    },
    cacheUntilLive: () => {},
    background: (work) => after(() => work),
  });
  return gateway.handleApi(signed);
}

export { handle as DELETE, handle as GET, handle as PATCH, handle as POST, handle as PUT };
