import { sha256 } from "./bytes.ts";
import { GatewayError } from "./errors.ts";

export const PROTOCOL = 1;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Handlers stay on the server, so they may be larger. */
export const MAX_HANDLER_BYTES = 16 * 1024 * 1024;

const MAGIC = "PSPACK1\n";

export interface FileInfo {
  hash: string;
  size: number;
}

export interface Overlay {
  files: Record<string, FileInfo>;
  removed: string[];
}

export interface PushHeader {
  protocol: number;
  base: string;
  parent: string | null;
  /** Shown only to the developer, see `patchship dev`. */
  preview?: boolean;
  overlay: Overlay;
  sources: string[];
  bodies: FileInfo[];
}

export interface Pack {
  header: PushHeader;
  /** Where each new file starts inside the pack, by hash. */
  offsets: Map<string, { offset: number; size: number }>;
}

const damaged = (what: string) =>
  new GatewayError(400, "damaged", `The upload is damaged: ${what}. Save again to retry.`);

/** The same rule as `RelPath` in the Rust core. */
export function isSafePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 1024 &&
    !/[\\\0:]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isFileInfo(value: unknown): value is FileInfo {
  return (
    isObject(value) &&
    typeof value.hash === "string" &&
    /^[0-9a-f]{64}$/.test(value.hash) &&
    Number.isSafeInteger(value.size) &&
    (value.size as number) >= 0 &&
    (value.size as number) <= MAX_HANDLER_BYTES
  );
}

function checkHeader(value: unknown): PushHeader {
  if (!isObject(value)) throw damaged("the header is not an object");
  if (value.protocol !== PROTOCOL) {
    throw new GatewayError(
      400,
      "protocol",
      "The patchship command and the site use different versions. Update both, then deploy once.",
    );
  }
  const { base, parent, preview, overlay, sources, bodies } = value;
  const good =
    typeof base === "string" &&
    (parent === null || typeof parent === "string") &&
    (preview === undefined || typeof preview === "boolean") &&
    isObject(overlay) &&
    isObject(overlay.files) &&
    Object.keys(overlay.files).every(isSafePath) &&
    Object.entries(overlay.files).every(
      ([path, file]) =>
        isFileInfo(file) && (path.startsWith("_handlers/") || file.size <= MAX_FILE_BYTES),
    ) &&
    Array.isArray(overlay.removed) &&
    overlay.removed.every(isSafePath) &&
    Array.isArray(sources) &&
    sources.every(isSafePath) &&
    Array.isArray(bodies) &&
    bodies.every(isFileInfo);
  if (!good) throw damaged("the header has unexpected values");
  return value as unknown as PushHeader;
}

/** Reads a pack and checks every file against its hash. */
export async function decodePack(pack: Uint8Array): Promise<Pack> {
  const start = MAGIC.length + 4;
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  if (pack.length < start || new TextDecoder().decode(pack.subarray(0, MAGIC.length)) !== MAGIC) {
    throw damaged("it is not a PatchShip pack");
  }
  const bodiesAt = start + view.getUint32(MAGIC.length, true);
  if (bodiesAt > pack.length) throw damaged("the header is cut off");

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(pack.subarray(start, bodiesAt)));
  } catch {
    throw damaged("the header is not valid JSON");
  }
  const header = checkHeader(json);

  const offsets: Pack["offsets"] = new Map();
  let offset = bodiesAt;
  for (const { hash, size } of header.bodies) {
    const body = pack.subarray(offset, offset + size);
    if (body.length !== size) throw damaged("a file is cut off");
    if ((await sha256(body)) !== hash) throw damaged("a file does not match its hash");
    offsets.set(hash, { offset, size });
    offset += size;
  }
  if (offset !== pack.length) throw damaged("there is unexpected data at the end");
  return { header, offsets };
}

/** Uploads are compressed. The size is limited while unpacking, not after. */
export async function unzip(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of stream) {
      size += part.length;
      if (size > maxBytes) break;
      parts.push(part);
    }
  } catch {
    throw damaged("it could not be unpacked");
  }
  if (size > maxBytes) {
    throw new GatewayError(413, "too-large", "The change is too large. Use a normal deploy.");
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}
