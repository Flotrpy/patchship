import { LIVE_TAG } from "@patchship/next/root";
import { revalidateTag } from "next/cache";

/** Test helper: what a push does on a real host. */
export function POST() {
  revalidateTag(LIVE_TAG, { expire: 0 });
  return Response.json({ renewed: true });
}
