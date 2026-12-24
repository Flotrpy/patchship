import { DurableObject } from "cloudflare:workers";
import type { DurableObjectNamespace, Fetcher } from "@cloudflare/workers-types";
import { ConflictError, checkPackName, type Pointer, type Store } from "@patchship/store";
import { sha256 } from "./bytes.ts";
import { developerMode, openDeveloperLink } from "./developer.ts";
import {
  API_PREFIX,
  type BaseManifest,
  buildView,
  fileIndex,
  Gateway,
  servePage,
} from "./gateway.ts";
import { contentType } from "./serve.ts";
import { parseKeys } from "./sign.ts";
import { activeVersion, parseState, previewVersion } from "./state.ts";

export interface Env {
  ASSETS: Fetcher;
  PATCHSHIP_STORE: DurableObjectNamespace;
  PATCHSHIP_VERSION: { id: string };
  PATCHSHIP_KEY?: string;
}

/** One row can hold 2 MB, so larger packs are cut into parts. */
const PART_BYTES = 1_000_000;

/**
 * Holds the pointer and the packs of one site. A Durable Object runs in one
 * place and handles one change at a time, so every read is up to date.
 */
export class PatchShipStore extends DurableObject {
  constructor(state: DurableObjectState, env: unknown) {
    super(state, env as never);
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS pointer (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, tag TEXT NOT NULL);
       CREATE TABLE IF NOT EXISTS packs (name TEXT, part INTEGER, bytes BLOB NOT NULL, PRIMARY KEY (name, part));`,
    );
  }

  read(): Pointer | null {
    const [row] = this.ctx.storage.sql.exec("SELECT text, tag FROM pointer").toArray();
    return row ? { text: String(row.text), tag: String(row.tag) } : null;
  }

  /** Returns `null` when the pointer is not where the caller thinks it is. */
  move(expected: string | null, text: string, tag: string): Pointer | null {
    if ((this.read()?.tag ?? null) !== expected) return null;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO pointer VALUES (1, ?, ?)", text, tag);
    return { text, tag };
  }

  write(name: string, bytes: ArrayBuffer): void {
    this.ctx.storage.transactionSync(() => {
      this.delete([name]);
      for (let part = 0; part * PART_BYTES < Math.max(bytes.byteLength, 1); part++) {
        const slice = bytes.slice(part * PART_BYTES, (part + 1) * PART_BYTES);
        this.ctx.storage.sql.exec("INSERT INTO packs VALUES (?, ?, ?)", name, part, slice);
      }
    });
  }

  load(name: string): ArrayBuffer | null {
    const query = "SELECT bytes FROM packs WHERE name = ? ORDER BY part";
    const parts = this.ctx.storage.sql.exec(query, name).toArray();
    if (parts.length === 0) return null;
    const arrays = parts.map((row) => new Uint8Array(row.bytes as ArrayBuffer));
    const all = new Uint8Array(arrays.reduce((sum, array) => sum + array.length, 0));
    let at = 0;
    for (const array of arrays) {
      all.set(array, at);
      at += array.length;
    }
    return all.buffer;
  }

  delete(names: string[]): void {
    for (const name of names) this.ctx.storage.sql.exec("DELETE FROM packs WHERE name = ?", name);
  }
}

type Stub = {
  read(): Promise<Pointer | null>;
  move(expected: string | null, text: string, tag: string): Promise<Pointer | null>;
  write(name: string, bytes: ArrayBuffer): Promise<void>;
  load(name: string): Promise<ArrayBuffer | null>;
  delete(names: string[]): Promise<void>;
};

/** The usual store interface on top of the Durable Object. */
export class CloudflareStore implements Store {
  readonly #stub: Stub;

  constructor(namespace: DurableObjectNamespace, name = "site") {
    this.#stub = namespace.get(namespace.idFromName(name)) as unknown as Stub;
  }

  readPointer(): Promise<Pointer | null> {
    return this.#stub.read();
  }

  async movePointer(expected: string | null, text: string): Promise<Pointer> {
    const moved = await this.#stub.move(expected, text, crypto.randomUUID());
    if (!moved) throw new ConflictError();
    return moved;
  }

  async writePack(name: string, bytes: Uint8Array): Promise<void> {
    await this.#stub.write(checkPackName(name), bytes.slice().buffer);
  }

  async readPack(name: string): Promise<Uint8Array | null> {
    const found = await this.#stub.load(checkPackName(name));
    return found && new Uint8Array(found);
  }

  async deletePacks(names: string[]): Promise<void> {
    await this.#stub.delete(names.map(checkPackName));
  }
}

const TIMEOUT_MS = 1_000;

export interface PageOptions {
  singlePage: boolean;
}

/** The Worker in front of the site's files. */
export function createWorker(options: PageOptions) {
  return {
    async fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const store = new CloudflareStore(env.PATCHSHIP_STORE);
      const deployment = env.PATCHSHIP_VERSION.id;
      const keys = parseKeys(env.PATCHSHIP_KEY);
      const files = (path?: string) =>
        env.ASSETS.fetch(
          path ? (new URL(path, url).href as never) : (request as never),
        ) as unknown as Promise<Response>;

      const byHash = /^\/_patchship\/file\/([0-9a-f]{64})\/(.+)$/.exec(url.pathname);
      if (url.pathname.startsWith(API_PREFIX) && !byHash) {
        if (url.pathname === `${API_PREFIX}developer`) {
          return openDeveloperLink(request, keys, Date.now());
        }
        if (url.pathname === `${API_PREFIX}base.json`) return files();
        const gateway = new Gateway({
          store,
          keys,
          deployment,
          baseManifest: async () => {
            const response = await files(`${API_PREFIX}base.json`);
            const isJson = response.headers.get("content-type")?.includes("json");
            return response.ok && isJson ? ((await response.json()) as BaseManifest) : null;
          },
          // Pages read the store on each visit, so there is no copy to renew.
          onLive: async () => {},
          cacheUntilLive: (headers) => headers.set("cache-control", "no-store"),
          background: (work) => context.waitUntil(work),
        });
        return gateway.handleApi(request);
      }

      const isPage = !byHash && !/\.(?!html$)[a-z0-9]+$/i.test(url.pathname);
      try {
        const work = isPage ? page() : asset();
        const late = new Promise<null>((done) => setTimeout(done, TIMEOUT_MS, null));
        const found = await Promise.race([work, late]);
        if (found) return found;
      } catch (error) {
        // The site must keep working when PatchShip does not.
        console.error("patchship: showing the last full deploy:", error);
      }
      const deployed = await files();
      // Cloudflare can do this by itself, but then it also answers a request for
      // a new script with the page, and never asks this Worker.
      const useIndex = options.singlePage && isPage && deployed.status === 404;
      return useIndex ? files("/") : deployed;

      async function page(): Promise<Response | null> {
        const pointer = await store.readPointer();
        if (!pointer) return null;
        const state = parseState(pointer.text);
        const mode = await developerMode(request, keys, Date.now());
        const version = (mode === "preview" ? previewVersion : activeVersion)(state, deployment);
        if (!version) return null;
        const view = await buildView(state, store, deployment, undefined, version);
        const result = servePage(view, request, { deployment, ...options });
        if (!result) return null;
        if ("response" in result) return result.response;
        return send(result.path, fileIndex(state), result.file.hash);
      }

      async function asset(): Promise<Response | null> {
        const pointer = await store.readPointer();
        const index = pointer ? fileIndex(parseState(pointer.text)) : {};
        const path = decodeURIComponent(byHash?.[2] ?? url.pathname.slice(1));
        const found = await send(path, index, byHash?.[1]);
        return found;
      }

      async function send(path: string, index: ReturnType<typeof fileIndex>, wanted?: string) {
        const place = index[path];
        if (!place || path.startsWith("_handlers/")) return null;
        const [hash, name, offset, size] = place;
        if (wanted !== undefined && wanted !== hash) return null;
        const body = (await store.readPack(name))?.slice(offset, offset + size);
        if (!body || (await sha256(body)) !== hash) return null;
        const forever = "public, max-age=31536000, immutable";
        const fresh = "public, max-age=0, must-revalidate";
        return new Response(body as Uint8Array<ArrayBuffer>, {
          headers: {
            "content-type": contentType(path),
            "cache-control": path.endsWith(".html") ? fresh : forever,
            "x-content-type-options": "nosniff",
          },
        });
      }
    },
  };
}
