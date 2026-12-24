import type { ReactNode } from "react";
import { PatchShipProvider } from "./boundary.tsx";
import { readLive } from "./live.ts";

/** Shared with the browser code in `boundary.tsx`, which runs the script. */
const scope = globalThis as unknown as { __PATCHSHIP__?: { sources?: Record<string, string> } };

/** Goes around everything inside `<body>` in the root layout. */
export async function PatchShip({ children }: { children: ReactNode }) {
  const live = await readLive();
  if (!live) return <PatchShipProvider live={null}>{children}</PatchShipProvider>;
  const { styles, source, ...patch } = live;
  scope.__PATCHSHIP__ ??= {};
  scope.__PATCHSHIP__.sources ??= {};
  scope.__PATCHSHIP__.sources[live.key] = source;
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
