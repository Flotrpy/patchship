import assert from "node:assert/strict";
import { test } from "node:test";
import { developerLinkToken, developerMode, openDeveloperLink, parseKeys } from "../src/index.ts";
import { KEY, SITE } from "./helpers.ts";

const keys = parseKeys(KEY);
const [key] = keys;
assert.ok(key);
const now = Date.UTC(2026, 11, 24);
const host = new URL(SITE).host;

const open = (token: string, at = now, site = SITE) =>
  openDeveloperLink(new Request(`${site}/_patchship/developer?token=${token}`), keys, at);
const visit = (cookie: string, at = now, site = SITE) =>
  developerMode(new Request(site, { headers: { cookie } }), keys, at);

test("a fresh link gives the developer a cookie that skips the cache", async () => {
  const response = await open(await developerLinkToken(key, host, now));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/");
  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Lax/);
  const cookie = setCookie.split(";")[0] ?? "";
  assert.equal(await visit(cookie), "live");
  assert.equal(await visit(`theme=dark; ${cookie}; other=1`), "live");
  assert.equal(await visit(cookie, now + 13 * 3600 * 1000), null, "it expires");
  assert.equal(await visit(cookie, now, "https://other.example"), null, "it is for one site");
});

test("old, foreign and made-up links or cookies do nothing", async () => {
  const token = await developerLinkToken(key, host, now);
  const other = parseKeys(`psk1_00c0ffee_${"cd".repeat(32)}`)[0];
  assert.ok(other);
  for (const response of [
    await open(token, now + 301_000),
    await open(token, now, "https://other.example"),
    await open(await developerLinkToken(other, host, now)),
    await open(""),
    await open(`9999999999.${"0".repeat(64)}`),
  ]) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  assert.equal(await visit(""), null);
  // A preview link gives a preview cookie, and leaving removes it.
  const preview = await open(await developerLinkToken(key, host, now, "preview"));
  assert.equal(await visit(preview.headers.get("set-cookie")?.split(";")[0] ?? ""), "preview");
  const left = await openDeveloperLink(
    new Request(`${SITE}/_patchship/developer?leave`),
    keys,
    now,
  );
  assert.match(left.headers.get("set-cookie") ?? "", /=; Max-Age=0/);
  // The token from the link must not work as the cookie.
  assert.equal(await visit(`patchship-developer=${token}`), null);
  assert.equal(await visit(`patchship-developer=9999999999.${"0".repeat(64)}`), null);
});
