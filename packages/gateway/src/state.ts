import { GatewayError } from "./errors.ts";
import type { FileInfo, Pack } from "./pack.ts";
import { MAX_CLOCK_SKEW_SECONDS, type Signed } from "./sign.ts";

/** Old files stay available this long, so open tabs keep working. */
export const KEEP_FILES_MS = 7 * 24 * 60 * 60 * 1000;
/** `patchship undo` can always go back at least this many versions. */
const KEEP_VERSIONS = 10;

export interface Version {
  id: string;
  at: number;
  /** The host's id of the full deployment this version sits on top of. */
  deployment: string;
  /** The version that was live before. `null` is the deployment itself. */
  parent: string | null;
  files: Record<string, FileInfo>;
  removed: string[];
  sources: string[];
}

/** Everything about what is live. Stored as one document and replaced as one. */
export interface State {
  protocol: 1;
  /** Counts every change, so no two states are ever the same text. */
  revision: number;
  /** `null` means the plain deployment is live. */
  live: string | null;
  /** What `patchship dev` shows. Only a signed link leads to it. */
  preview?: string | null;
  versions: Version[];
  /** Where each stored file is: pack name, offset and size, by hash. */
  bodies: Record<string, [pack: string, offset: number, size: number]>;
  nonces: [nonce: string, usedAt: number][];
  /** Store writes this month, for the free-plan warning. */
  usage: { month: string; saves: number; writes: number };
}

export const emptyState = (): State => ({
  protocol: 1,
  revision: 0,
  live: null,
  versions: [],
  bodies: {},
  nonces: [],
  usage: { month: "", saves: 0, writes: 0 },
});

export function parseState(text: string): State {
  const state = JSON.parse(text) as State;
  if (state.protocol !== 1) {
    throw new GatewayError(500, "state", "The stored state was written by another version.");
  }
  return state;
}

export const liveVersion = (state: State): Version | undefined =>
  state.versions.find((version) => version.id === state.live);

/** What a visitor with a preview cookie gets: the preview, or else what is live. */
export function previewVersion(state: State, deployment: string): Version | undefined {
  const version = state.versions.find((candidate) => candidate.id === state.preview);
  return version?.deployment === deployment ? version : activeVersion(state, deployment);
}

/** The live version, but only if it belongs to the deployment that is running. */
export function activeVersion(state: State, deployment: string): Version | undefined {
  const version = liveVersion(state);
  return version?.deployment === deployment ? version : undefined;
}

function useNonce(state: State, signed: Signed, now: number): State["nonces"] {
  if (state.nonces.some(([nonce]) => nonce === signed.nonce)) {
    throw new GatewayError(401, "replay", "This request was already used.");
  }
  // Older nonces are refused by their timestamp, so they can be forgotten.
  const window = MAX_CLOCK_SKEW_SECONDS * 2 * 1000;
  const recent = state.nonces.filter(([, at]) => now - at < window);
  return [...recent, [signed.nonce, now]];
}

function countWrites(state: State, now: number, saves: number, writes: number): State["usage"] {
  const month = new Date(now).toISOString().slice(0, 7);
  const old = state.usage.month === month ? state.usage : { saves: 0, writes: 0 };
  return { month, saves: old.saves + saves, writes: old.writes + writes };
}

/**
 * Handlers of the live version, by path. They do not depend on the deployment:
 * hosts cannot compile them, so a normal deploy keeps the ones that are live.
 */
export function liveHandlers(state: State): Record<string, FileInfo> {
  const files = liveVersion(state)?.files ?? {};
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => path.startsWith("_handlers/")),
  );
}

const conflict = () =>
  new GatewayError(
    409,
    "conflict",
    "Another save went live first. Save again to ship on top of it.",
  );

export interface Push {
  pack: Pack;
  packName: string;
  signed: Signed;
  deployment: string;
  now: number;
}

/** The next state after a push. Nothing is stored here. */
export function applyPush(state: State, push: Push): { state: State; version: Version } {
  const { header, offsets } = push.pack;
  const nonces = useNonce(state, push.signed, push.now);
  // After a normal deploy the old live version no longer counts.
  const parent = activeVersion(state, push.deployment)?.id ?? null;
  // A preview changes nothing for visitors, so the newest one simply wins.
  if (!header.preview && header.parent !== parent) throw conflict();

  const bodies = { ...state.bodies };
  for (const [hash, { offset, size }] of offsets) bodies[hash] ??= [push.packName, offset, size];
  for (const [path, file] of Object.entries(header.overlay.files)) {
    if (!bodies[file.hash]) {
      throw new GatewayError(409, "missing-file", `The site does not have ${path} yet.`);
    }
  }

  const revision = state.revision + 1;
  const version: Version = {
    id: `v${revision}`,
    at: push.now,
    deployment: push.deployment,
    parent,
    files: header.overlay.files,
    removed: header.overlay.removed,
    sources: header.sources.slice(0, 20),
  };
  const next: State = {
    ...state,
    revision,
    ...(header.preview ? { preview: version.id } : { live: version.id }),
    versions: [...state.versions, version],
    bodies,
    nonces,
    usage: countWrites(state, push.now, header.preview ? 0 : 1, offsets.size > 0 ? 2 : 1),
  };
  return { state: next, version };
}

/** Goes back to the version that was live before. */
export function applyUndo(
  state: State,
  expected: string,
  signed: Signed,
  deployment: string,
  now: number,
): State {
  const nonces = useNonce(state, signed, now);
  const live = activeVersion(state, deployment);
  if (!live) {
    throw new GatewayError(409, "nothing-to-undo", "The site already shows the last full deploy.");
  }
  if (live.id !== expected) throw conflict();
  const parent = state.versions.find((version) => version.id === live.parent);
  return {
    ...state,
    revision: state.revision + 1,
    live: parent?.id ?? null,
    nonces,
    usage: countWrites(state, now, 0, 1),
  };
}

/** Drops versions that nobody can still be using, and returns unused packs. */
export function prune(state: State, now: number): { state: State; unusedPacks: string[] } {
  const live = liveVersion(state);
  const versions = state.versions.filter((version, index) => {
    // A version stopped being live when the next one arrived.
    const replacedAt = state.versions[index + 1]?.at ?? now;
    return (
      version === live ||
      version.id === state.preview ||
      version.id === live?.parent ||
      index >= state.versions.length - KEEP_VERSIONS ||
      now - replacedAt < KEEP_FILES_MS
    );
  });
  const used = new Set(
    versions.flatMap((version) => Object.values(version.files).map((file) => file.hash)),
  );
  const bodies = Object.fromEntries(
    Object.entries(state.bodies).filter(([hash]) => used.has(hash)),
  );
  const keptPacks = new Set(Object.values(bodies).map(([pack]) => pack));
  const allPacks = new Set(Object.values(state.bodies).map(([pack]) => pack));
  return {
    state: { ...state, versions, bodies },
    unusedPacks: [...allPacks].filter((pack) => !keptPacks.has(pack)),
  };
}
