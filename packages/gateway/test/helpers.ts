import { createHash, createHmac, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { MemoryStore, type Store } from "@patchship/store";
import {
  type BaseManifest,
  type FileInfo,
  Gateway,
  type LiveView,
  parseKeys,
} from "../src/index.ts";

export const KEY = `psk1_00c0ffee_${"ab".repeat(32)}`;
export const SITE = "https://site.example";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export type Files = Record<string, string>;

export function manifest(files: Files): BaseManifest {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1));
  const infos = entries.map(([path, text]): [string, FileInfo] => [
    path,
    { hash: sha256(text), size: Buffer.byteLength(text) },
  ]);
  const id = sha256(infos.map(([path, file]) => `${path}\0${file.hash}\0${file.size}\n`).join(""));
  return { id, files: Object.fromEntries(infos) };
}

export interface PackOptions {
  parent?: string | null;
  known?: Set<string>;
  preview?: boolean;
  edit?: (header: Record<string, unknown>) => void;
}

/** Builds the same bytes as `encode_pack` in the Rust core. */
export function pack(base: Files, files: Files, options: PackOptions = {}): Uint8Array {
  const [from, to] = [manifest(base), manifest(files)];
  const changed = Object.entries(to.files).filter(
    ([path, file]) => from.files[path]?.hash !== file.hash,
  );
  const bodies = new Map<string, string>();
  for (const [path, file] of changed) {
    if (!options.known?.has(file.hash)) bodies.set(file.hash, files[path] ?? "");
  }
  const header: Record<string, unknown> = {
    protocol: 1,
    base: from.id,
    parent: options.parent ?? null,
    ...(options.preview ? { preview: true } : {}),
    overlay: {
      files: Object.fromEntries(changed),
      removed: Object.keys(base).filter((path) => !(path in files)),
    },
    sources: ["src/Button.tsx"],
    bodies: [...bodies].map(([hash, text]) => ({ hash, size: Buffer.byteLength(text) })),
  };
  options.edit?.(header);
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([
    Buffer.from("PSPACK1\n"),
    length,
    json,
    ...[...bodies.values()].map((text) => Buffer.from(text)),
  ]);
}

export interface SignOptions {
  key?: string;
  nonce?: string;
  atMs?: number;
}

export function signed(
  method: string,
  path: string,
  body: Uint8Array | string,
  { key = KEY, nonce = randomBytes(16).toString("hex"), atMs = Date.now() }: SignOptions = {},
): Request {
  const [, id = "", secret = ""] = key.split("_");
  const timestamp = Math.floor(atMs / 1000);
  const url = new URL(path, SITE);
  const text = ["patchship-v1", method, url.host, path, timestamp, nonce, sha256(body)].join("\n");
  const signature = createHmac("sha256", Buffer.from(secret, "hex")).update(text).digest("hex");
  return new Request(url, {
    method,
    headers: {
      "x-patchship-key": id,
      "x-patchship-timestamp": String(timestamp),
      "x-patchship-nonce": nonce,
      "x-patchship-signature": signature,
    },
    ...(method === "GET" ? {} : { body: Buffer.from(body) }),
  });
}

/** A site with a gateway in front of it, without any network. */
export class TestSite {
  store: Store;
  base: Files;
  deployment = "dpl_1";
  now: number | undefined;
  /** What the host's own cache would hold. */
  shown: LiveView | null = null;
  showFails = false;

  constructor(base: Files, store: Store = new MemoryStore()) {
    this.base = base;
    this.store = store;
  }

  get gateway(): Gateway {
    return new Gateway({
      store: this.store,
      keys: parseKeys(KEY),
      deployment: this.deployment,
      baseManifest: async () => manifest(this.base),
      onLive: async (view) => {
        if (this.showFails) throw new Error("cache failed");
        this.shown = view;
      },
      cacheUntilLive: (headers) => headers.set("x-test-cached", "yes"),
      background: () => {},
      now: () => this.now ?? Date.now(),
    });
  }

  send(request: Request): Promise<Response> {
    return this.gateway.handleApi(request);
  }

  async push(files: Files, options: PackOptions = {}) {
    const response = await this.send(
      signed("POST", "/_patchship/push", gzipSync(pack(this.base, files, options)), {
        atMs: this.now ?? Date.now(),
      }),
    );
    return { status: response.status, body: await response.json() };
  }

  async undo(live: string) {
    const response = await this.send(
      signed("POST", "/_patchship/undo", JSON.stringify({ live }), {
        atMs: this.now ?? Date.now(),
      }),
    );
    return { status: response.status, body: await response.json() };
  }

  async view(): Promise<LiveView> {
    return (await this.send(new Request(`${SITE}/_patchship/live`))).json();
  }
}
