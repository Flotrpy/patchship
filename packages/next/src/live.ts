import {
  activeVersion,
  type FileIndex,
  fileIndex,
  parseState,
  previewVersion,
} from "@patchship/gateway";
import base from "@patchship/next/base";
import type { Store } from "@patchship/store";
import { LocalStore } from "@patchship/store/local";
import { VercelBlobStore } from "@patchship/store/vercel";
import { unstable_cache } from "next/cache";
import { draftMode } from "next/headers";
import { DOCUMENT, type PatchDocument } from "./document.ts";

/** Every page that can show a live version carries this tag. A push renews it. */
export const LIVE_TAG = "patchship-live";
export interface LiveDocument {
  key: string;
  modules: string[];
  /** Addresses for the browser. */
  script: string;
  styles: string[];
  /** The script itself, which the server runs too. */
  source: string;
}

export function openStore(): Store {
  const folder = process.env.PATCHSHIP_LOCAL_STORE;
  return folder ? new LocalStore(folder) : new VercelBlobStore();
}

export const deployment = (): string =>
  process.env.VERCEL_DEPLOYMENT_ID ?? base?.build ?? "unknown";

async function load(find: typeof activeVersion): Promise<LiveDocument | null> {
  const store = openStore();
  const pointer = await store.readPointer();
  if (!pointer) return null;
  const state = parseState(pointer.text);
  const version = find(state, deployment());
  if (!version) return null;
  const packs = new Map<string, Promise<Uint8Array | null>>();
  const read = async (path: string): Promise<string> => {
    const place = state.bodies[version.files[path]?.hash ?? ""];
    if (!place) throw new Error(`The live version has no ${path}.`);
    const [name, offset, size] = place;
    const reading = packs.get(name) ?? store.readPack(name);
    packs.set(name, reading);
    const pack = await reading;
    if (!pack) throw new Error(`Pack ${name} is missing.`);
    return new TextDecoder().decode(pack.subarray(offset, offset + size));
  };
  // A version without files is the deployment itself, after changes were taken back.
  if (!version.files[DOCUMENT]) return null;
  const document = JSON.parse(await read(DOCUMENT)) as PatchDocument;
  const address = (path: string) => `/_patchship/file/${version.files[path]?.hash}/${path}`;
  return {
    key: document.key,
    modules: document.modules,
    script: address(document.script),
    styles: document.styles.map(address),
    source: await read(document.script),
  };
}

/** Costs one store read per push and page, not per visit. */
export async function readLive(): Promise<LiveDocument | null> {
  try {
    // Only a signed link turns draft mode on. Pages stay static without it.
    if ((await draftMode()).isEnabled) return await load(previewVersion);
    const loadLive = () => load(activeVersion);
    return await unstable_cache(loadLive, ["patchship-live", deployment()], { tags: [LIVE_TAG] })();
  } catch (error) {
    // The site must keep working when the store does not.
    console.error("patchship: showing the last full deploy:", error);
    return null;
  }
}

export const readFileIndex = unstable_cache(
  async (): Promise<FileIndex> => {
    const pointer = await openStore().readPointer();
    return pointer ? fileIndex(parseState(pointer.text)) : {};
  },
  ["patchship-files"],
  { tags: [LIVE_TAG] },
);
