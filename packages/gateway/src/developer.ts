import { fromHex, toHex, utf8 } from "./bytes.ts";
import type { UploadKey } from "./sign.ts";

/**
 * Caches can be a second or two behind after a save. The developer should see
 * each save at once, so `patchship live` opens a signed link that sets this
 * cookie. It only makes page requests skip the cache. It cannot change the site.
 */
const COOKIE = "patchship-developer";
const LINK_SECONDS = 300;
const COOKIE_SECONDS = 12 * 3600;

const HMAC = { name: "HMAC", hash: "SHA-256" };
const TOKEN = /^(\d{10})\.([0-9a-f]{64})$/;

const message = (purpose: string, host: string, expires: number) =>
  utf8(["patchship-developer-v1", purpose, host, expires].join("\n"));

async function createToken(key: UploadKey, purpose: string, host: string, expires: number) {
  const secret = await crypto.subtle.importKey("raw", key.secret, HMAC, false, ["sign"]);
  const signature = await crypto.subtle.sign(HMAC, secret, message(purpose, host, expires));
  return `${expires}.${toHex(signature)}`;
}

async function isValid(
  token: string,
  keys: UploadKey[],
  purpose: string,
  host: string,
  nowMs: number,
): Promise<boolean> {
  const match = TOKEN.exec(token);
  const expires = Number(match?.[1]);
  if (!match?.[2] || expires * 1000 < nowMs) return false;
  for (const key of keys) {
    const secret = await crypto.subtle.importKey("raw", key.secret, HMAC, false, ["verify"]);
    const data = message(purpose, host, expires);
    if (await crypto.subtle.verify(HMAC, secret, fromHex(match[2]), data)) return true;
  }
  return false;
}

/** The part after `?token=` in the link that `patchship live` opens. */
export const developerLinkToken = (key: UploadKey, host: string, nowMs: number) =>
  createToken(key, "link", host, Math.floor(nowMs / 1000) + LINK_SECONDS);

/** Trades a fresh link for the cookie, then shows the site. */
export async function openDeveloperLink(
  request: Request,
  keys: UploadKey[],
  nowMs: number,
): Promise<Response> {
  const url = new URL(request.url);
  const key = keys[0];
  const token = url.searchParams.get("token") ?? "";
  const headers = new Headers({ location: "/", "cache-control": "no-store" });
  if (request.method === "GET" && key && (await isValid(token, keys, "link", url.host, nowMs))) {
    const expires = Math.floor(nowMs / 1000) + COOKIE_SECONDS;
    const value = await createToken(key, "cookie", url.host, expires);
    const flags = `Path=/; Max-Age=${COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
    headers.set("set-cookie", `${COOKIE}=${value}; ${flags}`);
  }
  // An old or wrong link simply shows the site.
  return new Response(null, { status: 302, headers });
}

export async function isDeveloper(
  request: Request,
  keys: UploadKey[],
  nowMs: number,
): Promise<boolean> {
  const cookies = request.headers.get("cookie") ?? "";
  const value = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(cookies)?.[1];
  if (!value) return false;
  return isValid(value, keys, "cookie", new URL(request.url).host, nowMs);
}
