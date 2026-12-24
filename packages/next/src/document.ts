/** What a push contains, next to the script and the styles. */
export const DOCUMENT = "next.json";

/** Written by the worker, read by the site. Paths are inside the version. */
export interface PatchDocument {
  /** Names the patch inside the page. */
  key: string;
  modules: string[];
  script: string;
  styles: string[];
}
