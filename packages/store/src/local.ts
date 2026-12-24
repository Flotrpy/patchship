import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConflictError, checkPackName, type Pointer, type Store } from "./index.ts";

/** A lock older than this was left behind by a process that stopped. */
const STALE_LOCK_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

const hasCode = (error: unknown, ...codes: string[]) =>
  error instanceof Error && "code" in error && codes.includes(String(error.code));

async function readIfFound(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** Writes to a temporary file and renames it, so readers never see half a file. */
async function writeWhole(path: string, data: string | Uint8Array): Promise<void> {
  const partial = `${path}.${randomUUID()}.tmp`;
  await writeFile(partial, data);
  for (let tries = 0; ; tries++) {
    try {
      return await rename(partial, path);
    } catch (error) {
      // Windows refuses to replace a file while someone is reading it.
      if (!hasCode(error, "EPERM", "EACCES", "EBUSY") || tries === 20) {
        await rm(partial, { force: true });
        throw error;
      }
      await sleep(5);
    }
  }
}

/** Keeps everything in a folder. For tests and offline work. */
export class LocalStore implements Store {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  get #pointerPath() {
    return join(this.#root, "live.json");
  }

  #packPath(name: string) {
    return join(this.#root, "packs", `${checkPackName(name)}.pack`);
  }

  async readPointer(): Promise<Pointer | null> {
    const bytes = await readIfFound(this.#pointerPath);
    if (!bytes) return null;
    return { text: bytes.toString("utf8"), tag: createHash("sha256").update(bytes).digest("hex") };
  }

  async movePointer(expected: string | null, text: string): Promise<Pointer> {
    const unlock = await this.#lock();
    try {
      if (((await this.readPointer())?.tag ?? null) !== expected) throw new ConflictError();
      await writeWhole(this.#pointerPath, text);
      return { text, tag: createHash("sha256").update(text).digest("hex") };
    } finally {
      await unlock();
    }
  }

  async writePack(name: string, bytes: Uint8Array): Promise<void> {
    const path = this.#packPath(name);
    await mkdir(join(this.#root, "packs"), { recursive: true });
    await writeWhole(path, bytes);
  }

  readPack(name: string): Promise<Uint8Array | null> {
    return readIfFound(this.#packPath(name));
  }

  async deletePacks(names: string[]): Promise<void> {
    await Promise.all(names.map((name) => rm(this.#packPath(name), { force: true })));
  }

  async #lock(): Promise<() => Promise<void>> {
    await mkdir(this.#root, { recursive: true });
    const path = join(this.#root, "live.lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await (await open(path, "wx")).close();
        return () => rm(path, { force: true });
      } catch (error) {
        if (!hasCode(error, "EEXIST", "EPERM", "EACCES")) throw error;
      }
      const age = Date.now() - ((await stat(path).catch(() => null))?.mtimeMs ?? Date.now());
      if (age > STALE_LOCK_MS) await rm(path, { force: true });
      if (Date.now() > deadline) throw new Error(`Could not lock ${this.#root}.`);
      await sleep(3);
    }
  }
}
