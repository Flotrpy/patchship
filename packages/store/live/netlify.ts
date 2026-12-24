// Runs the shared store tests against real Netlify Blobs. Needs a login, so it is
// run by hand and never in CI:
//
//   SITE_ID=... NETLIFY_TOKEN=... node --conditions=patchship-source --test packages/store/live/netlify.ts
import { randomUUID } from "node:crypto";
import { NetlifyBlobStore } from "../src/netlify.ts";
import { storeContract } from "../test/contract.ts";

const { SITE_ID: siteID, NETLIFY_TOKEN: token } = process.env;
if (!siteID || !token) throw new Error("Set SITE_ID and NETLIFY_TOKEN.");
const access = { siteID, token };
storeContract("real netlify blobs", async () => new NetlifyBlobStore(`t-${randomUUID()}`, access));
