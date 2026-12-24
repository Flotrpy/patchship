import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { BlobsServer } from "@netlify/blobs/server";
import { NetlifyBlobStore } from "../src/netlify.ts";
import { storeContract } from "./contract.ts";

// Netlify's own local server, so that this needs no account.
const directory = await mkdtemp(join(tmpdir(), "patchship-netlify-"));
const server = new BlobsServer({ directory, token: "test" });
const { port } = await server.start();
after(async () => {
  await server.stop();
  await rm(directory, { recursive: true, force: true });
});
const edgeURL = `http://localhost:${port}`;
const context = { deployID: "d", siteID: "site", token: "test", edgeURL, uncachedEdgeURL: edgeURL };
process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(context)).toString("base64");

let count = 0;
storeContract(
  "netlify blobs",
  async () => new NetlifyBlobStore(`test-${count++}`),
  "the local server checks and writes in two steps, see live/netlify.ts for the real one",
);
