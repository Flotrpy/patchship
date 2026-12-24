import { ConflictError, type Pointer, type Store } from "@patchship/store";
import { toHex } from "./bytes.ts";
import { GatewayError } from "./errors.ts";
import { decodePack, type FileInfo, unzip } from "./pack.ts";
import { contentType, findAsset, matchPage, pageReferences } from "./serve.ts";
import { type UploadKey, verifyRequest } from "./sign.ts";
import {
  activeVersion,
  applyPush,
  applyUndo,
  emptyState,
  liveHandlers,
  parseState,
  prune,
  type State,
  type Version,
} from "./state.ts";

export const API_PREFIX = "/_patchship/";
export const VERSION_HEADER = "x-patchship-version";

/**
 * Small pages travel inside the live view, which saves a request. The view is
 * read on every visit and hosts count reads in blocks of 8 KB, so it should
 * stay below that.
 */
const INLINE_TOTAL_BYTES = 6 * 1024;
const MAX_BODY_BYTES = 4_400_000;
const MAX_UNPACKED_BYTES = 40 * 1024 * 1024;

/** What a normal deploy contains. Written by the build plugin. */
export interface BaseManifest {
  id: string;
  files: Record<string, FileInfo>;
  /** Names of the public variables the build used. */
  env?: string[];
  /** For Next.js: the sources of this deployment. */
  next?: unknown;
}

/** The small public document that page requests are answered from. */
export interface LiveView {
  /** Grows with every change, so an older view can be recognized. */
  revision: number;
  deployment: string;
  version: string | null;
  files: Record<string, FileInfo & { text?: string }>;
  removed: string[];
}

/** Where every kept file is stored, for requests that miss the cache. */
export type FileIndex = Record<string, [hash: string, pack: string, offset: number, size: number]>;

export interface GatewayOptions {
  store: Store;
  keys: UploadKey[];
  /** The host's id of the running deployment. */
  deployment: string;
  baseManifest(): Promise<BaseManifest | null>;
  /** Makes the host show the new version. Must not return before it does. */
  onLive(view: LiveView, files: FileIndex): Promise<void>;
  /** Called with a view that was just read from the store. */
  onRead?(view: LiveView, files: FileIndex): void;
  /** Adds the headers that make a host cache a response until `onLive`. */
  cacheUntilLive(headers: Headers): void;
  /** Lets work finish after the response was sent. */
  background(work: Promise<unknown>): void;
  now?(): number;
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

const notFound = () => new GatewayError(404, "not-found", "Not found.");

export class Gateway {
  readonly #options: GatewayOptions;

  constructor(options: GatewayOptions) {
    this.#options = options;
  }

  /** Answers everything below `/_patchship/`. */
  async handleApi(request: Request): Promise<Response> {
    try {
      const { pathname, search } = new URL(request.url);
      const route = `${request.method} ${pathname.slice(API_PREFIX.length)}`;
      switch (route) {
        case "GET live":
        case "GET files":
          // Only these exact requests can be answered from the host's cache.
          // Anything else would let strangers use up the store's free reads.
          if (search !== "" || request.headers.has("authorization")) throw notFound();
          return await this.#cached(route === "GET live");
        case "POST push":
          return await this.#push(request);
        case "POST undo":
          return await this.#undo(request);
        case "GET status":
          return await this.#status(request);
        default:
          throw notFound();
      }
    } catch (error) {
      if (error instanceof GatewayError) return error.toResponse();
      if (error instanceof ConflictError) {
        return new GatewayError(409, "conflict", `${error.message} Save again.`).toResponse();
      }
      console.error("patchship:", error);
      return new GatewayError(
        503,
        "store",
        "The site could not reach its storage. Visitors still see the last full deploy.",
      ).toResponse();
    }
  }

  get #now() {
    return (this.#options.now ?? Date.now)();
  }

  async #load(): Promise<{ pointer: Pointer | null; state: State }> {
    const pointer = await this.#options.store.readPointer();
    return { pointer, state: pointer ? parseState(pointer.text) : emptyState() };
  }

  async #cached(isView: boolean): Promise<Response> {
    const { state } = await this.#load();
    const [view, files] = [await this.#view(state), fileIndex(state)];
    this.#options.onRead?.(view, files);
    const body = isView ? view : files;
    const response = Response.json(body, { headers: { "cache-control": "no-cache" } });
    response.headers.delete("cache-control");
    this.#options.cacheUntilLive(response.headers);
    return response;
  }

  #view(state: State, uploaded?: [name: string, pack: Uint8Array]): Promise<LiveView> {
    return buildView(state, this.#options.store, this.#options.deployment, uploaded);
  }

  async #signed(request: Request) {
    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge();
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.length > MAX_BODY_BYTES) throw tooLarge();
    return verifyRequest(request, body, this.#options.keys, this.#now);
  }

  async #push(request: Request): Promise<Response> {
    const { store, deployment } = this.#options;
    const signed = await this.#signed(request);
    const body = await unzip(signed.body, MAX_UNPACKED_BYTES);
    const pack = await decodePack(body);
    const [base, { pointer, state }] = await Promise.all([
      this.#options.baseManifest(),
      this.#load(),
    ]);
    if (!base) {
      throw new GatewayError(
        409,
        "no-base",
        "This deployment was built without the PatchShip plugin. Deploy once, then save again.",
      );
    }
    if (base.id !== pack.header.base) {
      throw new GatewayError(
        409,
        "base-changed",
        "A new full deploy went live. Restart patchship to continue from it.",
      );
    }

    const packName = `p-${state.revision + 1}-${toHex(crypto.getRandomValues(new Uint8Array(6)))}`;
    const pushed = applyPush(state, { pack, packName, signed, deployment, now: this.#now });
    checkVersion(pushed.version, base, pushed.state, packName, body);

    // The files are stored before the pointer moves. If anything stops in
    // between, visitors keep the version they had.
    if (pack.offsets.size > 0) await store.writePack(packName, body);
    const { state: next, unusedPacks } = prune(pushed.state, this.#now);
    await store.movePointer(pointer?.tag ?? null, JSON.stringify(next));
    if (unusedPacks.length > 0) {
      this.#options.background(store.deletePacks(unusedPacks).catch(() => {}));
    }
    if (pack.header.preview) {
      return json({ live: pushed.version.id, fresh: true, usage: next.usage });
    }
    return this.#changed(next, [packName, body]);
  }

  async #undo(request: Request): Promise<Response> {
    const signed = await this.#signed(request);
    const { live } = JSON.parse(new TextDecoder().decode(signed.body)) as { live?: unknown };
    const { pointer, state } = await this.#load();
    const next = applyUndo(state, String(live), signed, this.#options.deployment, this.#now);
    await this.#options.store.movePointer(pointer?.tag ?? null, JSON.stringify(next));
    return this.#changed(next);
  }

  async #changed(state: State, uploaded?: [string, Uint8Array]): Promise<Response> {
    let fresh = true;
    try {
      await this.#options.onLive(await this.#view(state, uploaded), fileIndex(state));
    } catch (error) {
      // The version is stored, but some visitors may see the old one for a
      // while. The CLI must say so instead of reporting success.
      console.error("patchship: could not show the new version yet:", error);
      fresh = false;
    }
    const live = activeVersion(state, this.#options.deployment)?.id ?? null;
    return json({ live, fresh, usage: state.usage });
  }

  async #status(request: Request): Promise<Response> {
    await this.#signed(request);
    const [{ state }, base] = await Promise.all([this.#load(), this.#options.baseManifest()]);
    const { deployment } = this.#options;
    return json({
      live: activeVersion(state, deployment)?.id ?? null,
      deployment,
      base,
      usage: state.usage,
      // What visitors should be getting, for `patchship status --check`.
      expected: Object.fromEntries(
        Object.entries(activeVersion(state, deployment)?.files ?? {})
          .filter(([path]) => !path.startsWith("_handlers/"))
          .map(([path, file]) => [path, file.hash]),
      ),
      stored: Object.keys(state.bodies),
      versions: state.versions.map(({ files, removed, ...version }) => ({
        ...version,
        changed: Object.keys(files).length + removed.length,
      })),
    });
  }
}

const tooLarge = () =>
  new GatewayError(413, "too-large", "The change is larger than 4 MB. Use a normal deploy.");

/** `uploaded` is a pack that is still in memory and does not have to be read. */
export async function buildView(
  state: State,
  store: Store,
  deployment: string,
  uploaded?: [name: string, pack: Uint8Array],
  version = activeVersion(state, deployment),
): Promise<LiveView> {
  const { revision } = state;
  if (!version) return { revision, deployment, version: null, files: {}, removed: [] };
  const view: LiveView = {
    revision,
    deployment,
    version: version.id,
    files: { ...version.files },
    removed: version.removed,
  };
  let left = INLINE_TOTAL_BYTES;
  const packs = new Map<string, Promise<Uint8Array | null>>();
  if (uploaded) packs.set(uploaded[0], Promise.resolve(uploaded[1]));
  for (const [path, file] of Object.entries(version.files)) {
    const place = state.bodies[file.hash];
    if (!path.endsWith(".html") || file.size > left || !place) continue;
    const [name, offset, size] = place;
    if (!packs.has(name)) packs.set(name, store.readPack(name));
    const pack = await packs.get(name);
    if (!pack) throw new Error(`Pack ${name} is missing.`);
    const text = new TextDecoder().decode(pack.subarray(offset, offset + size));
    view.files[path] = { ...file, text };
    left -= file.size;
  }
  return view;
}

/** Lists every kept file, newest version first, and only the live handlers. */
export function fileIndex(state: State): FileIndex {
  const index: FileIndex = {};
  for (const [path, file] of Object.entries(liveHandlers(state))) {
    const place = state.bodies[file.hash];
    if (place) index[path] = [file.hash, ...place];
  }
  for (const version of state.versions) {
    for (const path of Object.keys(version.files)) {
      if (path.startsWith("_handlers/")) continue;
      const file = findAsset(state, path);
      const place = file && state.bodies[file.hash];
      if (file && place) index[path] = [file.hash, ...place];
    }
  }
  return index;
}

/**
 * Loads the new version before anyone else can see it. Every script, style and
 * image that a changed page needs must be there.
 */
function checkVersion(
  version: Version,
  base: BaseManifest,
  state: State,
  packName: string,
  pack: Uint8Array,
): void {
  const removed = new Set(version.removed);
  for (const [path, file] of Object.entries(version.files)) {
    if (!path.endsWith(".html")) continue;
    const place = state.bodies[file.hash];
    // Pages from an earlier pack are not in this upload.
    if (place?.[0] !== packName) continue;
    const html = new TextDecoder().decode(pack.subarray(place[1], place[1] + place[2]));
    if (html.trim() === "") {
      throw new GatewayError(422, "health", `${path} is empty. The live site was not changed.`);
    }
    for (const reference of pageReferences(html, `/${path}`)) {
      const exists = version.files[reference] || (base.files[reference] && !removed.has(reference));
      if (!exists) {
        throw new GatewayError(
          422,
          "health",
          `${path} needs ${reference}, which is not in the build. The live site was not changed.`,
        );
      }
    }
  }
}

/** Answers a page request from the live view. `null` means "use the deployment". */
export function servePage(
  view: LiveView,
  request: Request,
  options: { deployment: string; singlePage: boolean },
): { response: Response } | { file: FileInfo; path: string } | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!view.version || view.deployment !== options.deployment) return null;
  const version = { files: view.files, removed: view.removed } as Version;
  const match = matchPage(version, new URL(request.url).pathname, options.singlePage);
  if (match.kind === "deployment") return null;
  const headers = new Headers({
    "cache-control": "public, max-age=0, must-revalidate",
    [VERSION_HEADER]: view.version,
  });
  if (match.kind === "removed")
    return { response: new Response("Not found", { status: 404, headers }) };

  const etag = `"${match.file.hash.slice(0, 32)}"`;
  headers.set("etag", etag);
  if (request.headers.get("if-none-match")?.includes(etag)) {
    return { response: new Response(null, { status: 304, headers }) };
  }
  const { text } = view.files[match.path] ?? {};
  if (text === undefined) return { file: match.file, path: match.path };
  headers.set("content-type", contentType(match.path));
  return { response: new Response(request.method === "HEAD" ? null : text, { headers }) };
}
