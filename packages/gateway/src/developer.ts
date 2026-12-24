import { fromHex, toHex, utf8 } from "./bytes.ts";
import type { UploadKey } from "./sign.ts";

/**
 * Caches can be a second or two behind after a save. The developer should see
 * each save at once, so `patchship live` opens a signed link that sets this
 * cookie. It only makes page requests skip the cache. It cannot change the site.
 */
const COOKIE = "patchship-developer";

/** `live` shows each save at once. `preview` shows what `patchship dev` ships. */
export type DeveloperMode = "live" | "preview";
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

/** The part after `?token=` in the links that `live` and `dev` open. */
export const developerLinkToken = (
  key: UploadKey,
  host: string,
  nowMs: number,
  mode: DeveloperMode = "live",
) => createToken(key, `link ${mode}`, host, Math.floor(nowMs / 1000) + LINK_SECONDS);

/** Which kind of fresh link this is, or `null` for an old or wrong one. */
export async function readDeveloperLink(
  request: Request,
  keys: UploadKey[],
  nowMs: number,
): Promise<DeveloperMode | null> {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") ?? "";
  for (const mode of ["live", "preview"] as const) {
    if (await isValid(token, keys, `link ${mode}`, url.host, nowMs)) return mode;
  }
  return null;
}

/** Trades a fresh link for the cookie, then shows the site. */
export async function openDeveloperLink(
  request: Request,
  keys: UploadKey[],
  nowMs: number,
): Promise<Response> {
  const url = new URL(request.url);
  const headers = new Headers({ location: "/", "cache-control": "no-store" });
  const flags = "Path=/; HttpOnly; Secure; SameSite=Lax";
  if (url.searchParams.has("leave")) headers.set("set-cookie", `${COOKIE}=; Max-Age=0; ${flags}`);
  const key = keys[0];
  const mode = request.method === "GET" && key && (await readDeveloperLink(request, keys, nowMs));
  if (mode) {
    const expires = Math.floor(nowMs / 1000) + COOKIE_SECONDS;
    const value = await createToken(key, `cookie ${mode}`, url.host, expires);
    headers.set("set-cookie", `${COOKIE}=${value}; Max-Age=${COOKIE_SECONDS}; ${flags}`);
  }
  // An old or wrong link simply shows the site.
  return new Response(null, { status: 302, headers });
}

/** What the visitor's cookie asks for. `null` for everybody else. */
export async function developerMode(
  request: Request,
  keys: UploadKey[],
  nowMs: number,
): Promise<DeveloperMode | null> {
  const cookies = request.headers.get("cookie") ?? "";
  const value = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(cookies)?.[1];
  if (!value) return null;
  const { host } = new URL(request.url);
  for (const mode of ["live", "preview"] as const) {
    if (await isValid(value, keys, `cookie ${mode}`, host, nowMs)) return mode;
  }
  return null;
}
