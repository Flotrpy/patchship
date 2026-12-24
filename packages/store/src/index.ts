/**
 * Where packs and the live pointer are kept. Every host has its own adapter,
 * and all of them must pass the same tests.
 */
export interface Store {
  /** Reads the newest pointer. This must never return an older, cached one. */
  readPointer(): Promise<Pointer | null>;
  /**
   * Replaces the pointer only if it still has the expected tag. Use `null` when
   * there must be no pointer yet. Throws `ConflictError` otherwise.
   */
  movePointer(expected: string | null, text: string): Promise<Pointer>;
  /** Packs never change once written, so they may be cached. */
  writePack(name: string, bytes: Uint8Array): Promise<void>;
  readPack(name: string): Promise<Uint8Array | null>;
  deletePacks(names: string[]): Promise<void>;
}

export interface Pointer {
  text: string;
  /** Changes whenever the text changes. Only compare it, never parse it. */
  tag: string;
}

export class ConflictError extends Error {
  override name = "ConflictError";
  constructor() {
    super("Another save went live first.");
  }
}

const PACK_NAME = /^[a-z0-9][a-z0-9-]{0,99}$/;

/** Pack names become file names and URLs, so only simple names are allowed. */
export function checkPackName(name: string): string {
  if (!PACK_NAME.test(name)) throw new Error(`"${name}" is not a valid pack name.`);
  return name;
}

/** Keeps everything in memory. For tests. */
export class MemoryStore implements Store {
  #pointer: Pointer | null = null;
  #packs = new Map<string, Uint8Array>();
  #moves = 0;

  async readPointer(): Promise<Pointer | null> {
    return this.#pointer;
  }

  async movePointer(expected: string | null, text: string): Promise<Pointer> {
    if ((this.#pointer?.tag ?? null) !== expected) throw new ConflictError();
    this.#moves += 1;
    this.#pointer = { text, tag: String(this.#moves) };
    return this.#pointer;
  }

  async writePack(name: string, bytes: Uint8Array): Promise<void> {
    this.#packs.set(checkPackName(name), bytes.slice());
  }

  async readPack(name: string): Promise<Uint8Array | null> {
    return this.#packs.get(checkPackName(name)) ?? null;
  }

  async deletePacks(names: string[]): Promise<void> {
    for (const name of names) this.#packs.delete(checkPackName(name));
  }

  get packNames(): string[] {
    return [...this.#packs.keys()];
  }
}
