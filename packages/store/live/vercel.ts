// Runs the shared store tests against a real Vercel Blob store. Needs a login,
// so it is run by hand and never in CI:
//
//   node --conditions=patchship-source --env-file=<pulled env file> --test packages/store/live/vercel.ts
import { randomUUID } from "node:crypto";
import { VercelBlobStore } from "../src/vercel.ts";
import { storeContract } from "../test/contract.ts";

storeContract("vercel blob", async () => new VercelBlobStore(`patchship-test-${randomUUID()}`));
