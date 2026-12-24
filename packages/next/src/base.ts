import type { Snapshot } from "./snapshot.ts";

/** The sources of one build, and an id that no other build has. */
export interface Base extends Snapshot {
  build: string;
}

/** Replaced at build time by the sources of this deployment, see `index.ts`. */
const base: Base | null = null;

export default base as Base | null;
