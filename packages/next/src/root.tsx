import type { ReactNode } from "react";
import { type LivePatch, PatchShipProvider } from "./boundary.tsx";

interface LiveDocument extends LivePatch {
  styles: string[];
}

/** The tag that a push uses to renew every page that shows a live version. */
export const LIVE_TAG = "patchship-live";

/** The server and the browser both read this, see `boundary.tsx`. */
const scope = globalThis as unknown as {
  __PATCHSHIP__?: { sources?: Record<string, string>; patches?: Record<string, unknown> };
};

async function readLive(): Promise<LiveDocument | null> {
  const address = process.env.PATCHSHIP_LIVE_URL;
  if (!address) return null;
  try {
    // The page stays static. A push renews it through the tag.
    const next = { tags: [LIVE_TAG] };
    const response = await fetch(address, { next } as RequestInit);
    if (!response.ok) return null;
    const live = (await response.json()) as LiveDocument | null;
    if (!live) return null;
    scope.__PATCHSHIP__ ??= {};
    scope.__PATCHSHIP__.sources ??= {};
    if (!scope.__PATCHSHIP__.sources[live.version]) {
      const script = await fetch(live.script, { cache: "force-cache" });
      if (!script.ok) return null;
      scope.__PATCHSHIP__.sources[live.version] = await script.text();
    }
    return live;
  } catch (error) {
    console.error("patchship: showing the last full deploy:", error);
    return null;
  }
}

/** Goes around everything inside `<body>` in the root layout. */
export async function PatchShip({ children }: { children: ReactNode }) {
  const live = await readLive();
  if (!live) return <PatchShipProvider live={null}>{children}</PatchShipProvider>;
  const { styles, ...patch } = live;
  return (
    <>
      {styles.map((href) => (
        <link key={href} rel="stylesheet" href={href} precedence="patchship" />
      ))}
      <link rel="preload" as="script" href={patch.script} />
      <PatchShipProvider live={patch}>{children}</PatchShipProvider>
    </>
  );
}
