import { BlobError, BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import { ConflictError, checkPackName, type Pointer, type Store } from "./index.ts";

/**
 * Blob marks the tag of a compressed answer as weak (`W/"..."`), but a
 * conditional write only accepts the strong form of the same tag.
 */
const strongTag = (etag: string) => etag.replace(/^W\//, "");

/**
 * Keeps everything in a private Vercel Blob store. On Vercel, the SDK signs in
 * by itself with the project's short-lived token.
 */
export class VercelBlobStore implements Store {
  readonly #folder: string;

  constructor(folder = "patchship") {
    this.#folder = folder;
  }

  get #pointerPath() {
    return `${this.#folder}/live.json`;
  }

  #packPath(name: string) {
    return `${this.#folder}/packs/${checkPackName(name)}.pack`;
  }

  async readPointer(): Promise<Pointer | null> {
    // A cached read can be up to 60 seconds old.
    const found = await get(this.#pointerPath, { access: "private", useCache: false });
    if (found?.statusCode !== 200) return null;
    return { text: await new Response(found.stream).text(), tag: strongTag(found.blob.etag) };
  }

  async movePointer(expected: string | null, text: string): Promise<Pointer> {
    try {
      const { etag } = await put(this.#pointerPath, text, {
        access: "private",
        contentType: "application/json",
        cacheControlMaxAge: 60,
        ...(expected === null ? {} : { allowOverwrite: true, ifMatch: expected }),
      });
      return { text, tag: strongTag(etag) };
    } catch (error) {
      const lost =
        error instanceof BlobPreconditionFailedError ||
        // Without `allowOverwrite`, a first write fails when a pointer exists.
        (error instanceof BlobError && /already exists/i.test(error.message));
      throw lost ? new ConflictError() : error;
    }
  }

  async writePack(name: string, bytes: Uint8Array): Promise<void> {
    await put(this.#packPath(name), Buffer.from(bytes), {
      access: "private",
      contentType: "application/octet-stream",
      allowOverwrite: true,
    });
  }

  async readPack(name: string): Promise<Uint8Array | null> {
    const found = await get(this.#packPath(name), { access: "private" });
    if (found?.statusCode !== 200) return null;
    return new Uint8Array(await new Response(found.stream).arrayBuffer());
  }

  async deletePacks(names: string[]): Promise<void> {
    if (names.length > 0) await del(names.map((name) => this.#packPath(name)));
  }
}
