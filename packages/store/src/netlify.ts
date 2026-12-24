import { getStore } from "@netlify/blobs";
import { ConflictError, checkPackName, type Pointer, type Store } from "./index.ts";

/** Compressed answers can carry a weak tag, which conditional writes refuse. */
const strongTag = (etag: string) => etag.replace(/^W\//, "");

/**
 * Keeps everything in Netlify Blobs. The store belongs to the site and outlives
 * its deploys. Netlify signs in by itself inside of functions.
 */
export class NetlifyBlobStore implements Store {
  // Normal reads can be up to 60 seconds old.
  readonly #store: ReturnType<typeof getStore>;

  /** `access` is only needed outside of Netlify. */
  constructor(name = "patchship", access: { siteID?: string; token?: string } = {}) {
    this.#store = getStore({ name, consistency: "strong", ...access });
  }

  async readPointer(): Promise<Pointer | null> {
    const found = await this.#store.getWithMetadata("live.json", { type: "text" });
    return found?.etag ? { text: found.data, tag: strongTag(found.etag) } : null;
  }

  async movePointer(expected: string | null, text: string): Promise<Pointer> {
    const condition = expected === null ? { onlyIfNew: true } : { onlyIfMatch: expected };
    const { modified, etag } = await this.#store.set("live.json", text, condition);
    if (!modified) throw new ConflictError();
    if (!etag) throw new Error("Netlify Blobs did not return a tag.");
    return { text, tag: strongTag(etag) };
  }

  async writePack(name: string, bytes: Uint8Array): Promise<void> {
    await this.#store.set(
      `packs/${checkPackName(name)}`,
      new Blob([bytes as Uint8Array<ArrayBuffer>]),
    );
  }

  async readPack(name: string): Promise<Uint8Array | null> {
    const found = await this.#store.get(`packs/${checkPackName(name)}`, { type: "arrayBuffer" });
    return found && new Uint8Array(found);
  }

  async deletePacks(names: string[]): Promise<void> {
    await Promise.all(names.map((name) => this.#store.delete(`packs/${checkPackName(name)}`)));
  }
}
