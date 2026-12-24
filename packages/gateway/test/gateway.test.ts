import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { MemoryStore } from "@patchship/store";
import {
  decodePack,
  parseKeys,
  parseState,
  previewVersion,
  serveAsset,
  servePage,
  verifyRequest,
} from "../src/index.ts";
import { type Files, KEY, manifest, pack, SITE, signed, TestSite } from "./helpers.ts";

const page = (script: string, text = "") =>
  `<!doctype html><script type="module" src="/assets/${script}"></script>${text}`;

const BASE: Files = {
  "index.html": page("index-1.js"),
  "assets/index-1.js": "button left",
  "assets/vendor-1.js": "react",
};
/** The site after its button moved for the nth time. */
const moved = (n: number): Files => ({
  "index.html": page(`index-m${n}.js`),
  [`assets/index-m${n}.js`]: `button moved ${n}`,
  "assets/vendor-1.js": "react",
});

const visit = async (site: TestSite, path = "/", singlePage = true, init: RequestInit = {}) =>
  servePage(await site.view(), new Request(SITE + path, init), {
    deployment: site.deployment,
    singlePage,
  });

async function visitText(site: TestSite, path = "/", singlePage = true): Promise<string | null> {
  const result = await visit(site, path, singlePage);
  return result && "response" in result ? result.response.text() : null;
}

test("accepts a request that the Rust core packed and signed", async () => {
  const folder = new URL("../../../fixtures/protocol/", import.meta.url);
  const fixture = JSON.parse(await readFile(new URL("push.json", folder), "utf8"));
  const body = await readFile(new URL("push.pack", folder));
  const request = new Request(fixture.url, {
    method: fixture.method,
    headers: {
      "x-patchship-key": fixture.testKey.split("_")[1],
      "x-patchship-timestamp": String(fixture.timestamp),
      "x-patchship-nonce": fixture.nonce,
      "x-patchship-signature": fixture.signature,
    },
  });
  await verifyRequest(request, body, parseKeys(fixture.testKey), fixture.timestamp * 1000);
  const { header, offsets } = await decodePack(body);
  assert.equal(header.base, fixture.base.id);
  assert.deepEqual(header.overlay.removed, ["assets/old-1.js"]);
  assert.equal(offsets.size, 2);
  const texts = { "index.html": "old", "assets/old-1.js": "old button" };
  assert.deepEqual(manifest(texts), fixture.base);
});

test("a save goes live without a deploy", async () => {
  const site = new TestSite(BASE);
  assert.equal(await visitText(site), null, "the deployment answers before the first save");
  const { status, body } = await site.push(moved(1));
  assert.equal(status, 200);
  assert.deepEqual(
    [body.live, body.fresh, body.usage.saves, body.usage.writes],
    ["v1", true, 1, 2],
  );
  assert.equal(await visitText(site), moved(1)["index.html"]);
  assert.deepEqual(site.shown, await site.view(), "the pushed copy equals a fresh read");
});

test("every address of a single-page app shows the same version", async () => {
  const site = new TestSite(BASE);
  await site.push(moved(1));
  assert.equal(await visitText(site, "/settings/profile"), moved(1)["index.html"]);
  assert.equal(await visitText(site, "/settings", false), null);
  assert.equal(await visitText(site, "/robots.txt"), null);
});

test("undo goes back one version at a time, down to the deployment", async () => {
  const site = new TestSite(BASE);
  await site.push(moved(1));
  await site.push(moved(2), { parent: "v1" });
  assert.equal((await site.undo("v2")).body.live, "v1");
  assert.equal(await visitText(site), moved(1)["index.html"]);
  assert.deepEqual(site.shown, await site.view());
  assert.equal((await site.undo("v1")).body.live, null);
  assert.equal(await visitText(site), null);
  const empty = await site.undo("v1");
  assert.deepEqual([empty.status, empty.body.error], [409, "nothing-to-undo"]);
});

test("a save after an undo builds on the restored version", async () => {
  const site = new TestSite(BASE);
  await site.push(moved(1));
  await site.push(moved(2), { parent: "v1" });
  await site.undo("v2");
  assert.equal((await site.push(moved(3), { parent: "v1" })).status, 200);
  const { body } = await site.undo("v4");
  assert.equal(body.live, "v1");
});

test("of two saves at once, one goes live and the other is told", async () => {
  const site = new TestSite(BASE);
  const results = await Promise.all([site.push(moved(1)), site.push(moved(2))]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(results.find((result) => result.status === 409)?.body.error, "conflict");
});

test("problem 3: files of older versions stay available for open tabs", async () => {
  const site = new TestSite(BASE);
  for (const n of [1, 2, 3]) {
    await site.push(moved(n), { parent: n === 1 ? null : `v${n - 1}` });
  }
  const index = await (await site.send(new Request(`${SITE}/_patchship/files`))).json();
  for (const n of [1, 2, 3]) {
    const [, packName, offset, size] = index[`assets/index-m${n}.js`];
    const stored = await site.store.readPack(packName);
    const text = Buffer.from(stored?.subarray(offset, offset + size) ?? []).toString();
    assert.equal(text, `button moved ${n}`);
  }
});

test("old versions and their packs are removed after seven days, never the live one", async () => {
  const store = new MemoryStore();
  const site = new TestSite(BASE, store);
  const day = 24 * 60 * 60 * 1000;
  const start = Date.UTC(2026, 11, 1);
  for (let n = 1; n <= 15; n++) {
    site.now = start + n * 1000;
    await site.push(moved(n), { parent: n === 1 ? null : `v${n - 1}` });
  }
  assert.equal(store.packNames.length, 15);
  site.now = start + 6 * day;
  await site.push(moved(16), { parent: "v15" });
  assert.equal(store.packNames.length, 16, "nothing is old enough yet");
  site.now = start + 8 * day;
  assert.equal((await site.push(moved(17), { parent: "v16" })).status, 200);
  const kept = JSON.parse((await store.readPointer())?.text ?? "").versions;
  assert.equal(kept.length, 10);
  assert.equal(store.packNames.length, 10);
  assert.equal(await visitText(site), moved(17)["index.html"]);
});

test("a normal deploy replaces the live version", async () => {
  const site = new TestSite(BASE);
  await site.push(moved(1));
  site.deployment = "dpl_2";
  assert.equal(await visitText(site), null);
  assert.equal((await site.push(moved(2))).status, 200);
  assert.equal(await visitText(site), moved(2)["index.html"]);
});

test("a build made for another deployment is refused", async () => {
  const site = new TestSite(BASE);
  const old = gzipSync(pack({ "index.html": "older" }, moved(1)));
  const response = await site.send(signed("POST", "/_patchship/push", old));
  assert.equal((await response.json()).error, "base-changed");
});

test("the health check keeps a page with a missing script off the site", async () => {
  const site = new TestSite(BASE);
  const { status, body } = await site.push({ ...BASE, "index.html": page("gone.js") });
  assert.deepEqual([status, body.error], [422, "health"]);
  assert.match(body.message, /index\.html needs assets\/gone\.js/);
  assert.equal((await site.push({ ...BASE, "index.html": " " })).body.error, "health");
  assert.equal(await visitText(site), null);
  assert.equal(await site.store.readPointer(), null);
});

test("wrong keys, old requests and replays are refused", async () => {
  const site = new TestSite(BASE);
  const body = gzipSync(pack(BASE, moved(1)));
  const send = async (options: Parameters<typeof signed>[3]) =>
    (await site.send(signed("POST", "/_patchship/push", body, options))).json();

  assert.equal((await send({ key: `psk1_00c0ffee_${"cd".repeat(32)}` })).error, "bad-signature");
  assert.equal((await send({ key: `psk1_deadbeef_${"ab".repeat(32)}` })).error, "bad-signature");
  assert.equal((await send({ atMs: Date.now() - 301_000 })).error, "clock");
  assert.equal((await send({ atMs: Date.now() + 302_000 })).error, "clock");
  assert.equal(await site.store.readPointer(), null, "refused requests never change anything");

  const nonce = "0f".repeat(16);
  assert.equal((await send({ nonce })).live, "v1");
  await site.undo("v1");
  // The parent matches again after the undo, so only the nonce stops this one.
  assert.equal((await send({ nonce })).error, "replay");
});

test("a signature is only good for the exact body and address", async () => {
  const site = new TestSite(BASE);
  const good = signed("POST", "/_patchship/push", pack(BASE, moved(1)));
  const otherBody = new Request(good.url, {
    method: "POST",
    headers: good.headers,
    body: Buffer.from(pack(BASE, moved(2))),
  });
  assert.equal((await (await site.send(otherBody)).json()).error, "bad-signature");
  const otherRoute = new Request(`${SITE}/_patchship/undo`, good);
  assert.equal((await (await site.send(otherRoute)).json()).error, "bad-signature");
});

test("both keys work while a key is being replaced", () => {
  const keys = parseKeys(`${KEY}, psk1_deadbeef_${"cd".repeat(32)},broken`);
  assert.deepEqual(
    keys.map((key) => key.id),
    ["00c0ffee", "deadbeef"],
  );
  assert.deepEqual(parseKeys(undefined), []);
});

test("unsafe paths, sizes and versions in an upload are refused", async () => {
  const site = new TestSite(BASE);
  const file = { hash: "a".repeat(64), size: 1 };
  const cases: [string, (header: Record<string, unknown>) => void][] = [
    ["damaged", (header) => (header.overlay = { files: { "../x": file }, removed: [] })],
    ["damaged", (header) => (header.overlay = { files: {}, removed: ["C:/x"] })],
    [
      "damaged",
      (header) => (header.overlay = { files: { a: { ...file, size: 5e6 } }, removed: [] }),
    ],
    ["damaged", (header) => (header.sources = ["/etc/passwd"])],
    ["damaged", (header) => (header.bodies = [{ ...file, size: -1 }])],
    ["protocol", (header) => (header.protocol = 2)],
    ["missing-file", (header) => (header.overlay = { files: { "a.js": file }, removed: [] })],
  ];
  for (const [error, edit] of cases) {
    const result = await site.push(moved(1), { edit });
    assert.equal(result.body.error, error, edit.toString());
  }
  assert.equal(await site.store.readPointer(), null);
});

test("an upload that was cut off anywhere is refused", async () => {
  const body = pack(BASE, moved(1));
  for (let end = 0; end < body.length; end++) {
    await assert.rejects(decodePack(body.subarray(0, end)), /damaged/, `cut at ${end}`);
  }
});

test("strangers cannot make the gateway read the store without the cache", async () => {
  const store = new MemoryStore();
  let reads = 0;
  const readPointer = store.readPointer.bind(store);
  store.readPointer = () => {
    reads += 1;
    return readPointer();
  };
  const site = new TestSite(BASE, store);
  const authorized = { headers: { authorization: "x" } };
  for (const request of [
    new Request(`${SITE}/_patchship/live?x=1`),
    new Request(`${SITE}/_patchship/files?x=1`),
    new Request(`${SITE}/_patchship/live`, authorized),
    new Request(`${SITE}/_patchship/status`),
    new Request(`${SITE}/_patchship/push`, { method: "POST", body: "x" }),
    new Request(`${SITE}/_patchship/undo`, { method: "POST", body: "{}" }),
    new Request(`${SITE}/_patchship/other`),
  ]) {
    const response = await site.send(request);
    assert.ok([401, 404].includes(response.status), request.url);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(reads, 0);
  const response = await site.send(new Request(`${SITE}/_patchship/live`));
  assert.equal(response.headers.get("x-test-cached"), "yes");
});

test("a store that is offline gives a clear error and is never cached", async () => {
  const store = new MemoryStore();
  store.readPointer = () => Promise.reject(new Error("offline"));
  const site = new TestSite(BASE, store);
  const response = await site.send(new Request(`${SITE}/_patchship/live`));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("if storing the files fails, the live version does not move", async () => {
  const store = new MemoryStore();
  store.writePack = () => Promise.reject(new Error("network lost"));
  const site = new TestSite(BASE, store);
  assert.equal((await site.push(moved(1))).status, 503);
  assert.equal(await store.readPointer(), null);
});

test("a failed cache update is reported, not hidden", async () => {
  const site = new TestSite(BASE);
  site.showFails = true;
  const { status, body } = await site.push(moved(1));
  assert.deepEqual([status, body.live, body.fresh], [200, "v1", false]);
});

test("pages answer conditional and HEAD requests, and leave others alone", async () => {
  const site = new TestSite(BASE);
  await site.push(moved(1));
  const first = await visit(site);
  assert.ok(first && "response" in first);
  assert.equal(first.response.headers.get("x-patchship-version"), "v1");
  assert.match(first.response.headers.get("cache-control") ?? "", /must-revalidate/);
  const etag = first.response.headers.get("etag") ?? "";
  const again = await visit(site, "/", true, { headers: { "if-none-match": etag } });
  assert.ok(again && "response" in again && again.response.status === 304);
  const head = await visit(site, "/", true, { method: "HEAD" });
  assert.ok(head && "response" in head && (await head.response.text()) === "");
  assert.equal(await visit(site, "/", true, { method: "POST" }), null);
});

test("a page that was removed is gone, and clean addresses find their file", async () => {
  const base = { ...BASE, "about.html": "about", "blog/index.html": "blog" };
  const site = new TestSite(base);
  await site.push({ ...BASE, "blog/index.html": "new blog" });
  const about = await visit(site, "/about", false);
  assert.ok(about && "response" in about && about.response.status === 404);
  assert.equal(await visitText(site, "/blog/", false), "new blog");
  assert.equal(await visitText(site, "/blog", false), "new blog");
});

test("the live view stays small, so large pages are passed on by file", async () => {
  const site = new TestSite(BASE);
  await site.push({ ...BASE, "index.html": page("index-1.js", "x".repeat(7_000)) });
  assert.ok(JSON.stringify(await site.view()).length < 1_000);
  const result = await visit(site);
  assert.ok(result && "file" in result);
  assert.equal(result.path, "index.html");
});

test("a preview never changes what visitors get", async () => {
  const site = new TestSite(BASE);
  await site.push(moved(1));
  const preview = await site.push(moved(2), { preview: true, parent: "anything" });
  assert.equal(preview.status, 200);
  assert.equal(await visitText(site), moved(1)["index.html"]);
  const state = parseState((await site.store.readPointer())?.text ?? "");
  assert.equal(
    previewVersion(state, site.deployment)?.files["index.html"]?.hash,
    manifest(moved(2)).files["index.html"]?.hash,
  );
  assert.equal(previewVersion({ ...state, preview: null }, site.deployment)?.id, "v1");
  // Shipping it for real sends no file twice.
  const known = new Set(Object.keys(state.bodies));
  const live = await site.push(moved(2), { parent: "v1", known });
  assert.deepEqual([live.status, live.body.live], [200, "v3"]);
  assert.equal(await visitText(site), moved(2)["index.html"]);
});

test("handlers keep answering after a normal deploy, and are never sent out", async () => {
  const site = new TestSite(BASE);
  await site.push({ ...moved(1), "_handlers/hello.wasm": "code" });
  site.deployment = "dpl_2";
  const index = await (await site.send(new Request(`${SITE}/_patchship/files`))).json();
  assert.ok(index["_handlers/hello.wasm"]);
  const direct = await serveAsset("_handlers/hello.wasm", index, site.store);
  assert.equal(direct.status, 404);
});
