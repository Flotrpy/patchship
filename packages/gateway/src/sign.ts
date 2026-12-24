import { fromHex, sha256, utf8 } from "./bytes.ts";
import { GatewayError } from "./errors.ts";

/** How far the two clocks may differ before a request is refused. */
export const MAX_CLOCK_SKEW_SECONDS = 300;

const KEY = /^psk1_([0-9a-f]{8})_([0-9a-f]{64})$/;

export interface UploadKey {
  id: string;
  secret: Uint8Array<ArrayBuffer>;
}

/**
 * Reads one or more keys separated by commas. Two keys are used while a key is
 * being replaced, so there is no moment when uploads fail.
 */
export function parseKeys(text: string | undefined): UploadKey[] {
  return (text ?? "").split(",").flatMap((part) => {
    const match = KEY.exec(part.trim());
    return match?.[1] && match[2] ? [{ id: match[1], secret: fromHex(match[2]) }] : [];
  });
}

export interface Signed {
  body: Uint8Array;
  nonce: string;
  timestamp: number;
}

/**
 * Checks the signature, the clock and the body hash. The nonce still has to be
 * compared with the ones already used, which are kept in the live state.
 */
export async function verifyRequest(
  request: Request,
  body: Uint8Array,
  keys: UploadKey[],
  nowMs: number,
): Promise<Signed> {
  const header = (name: string) => request.headers.get(`x-patchship-${name}`) ?? "";
  const timestamp = Number(header("timestamp"));
  const nonce = header("nonce");
  const signature = header("signature");
  const key = keys.find((candidate) => candidate.id === header("key"));

  // One message for every bad key or signature, so nothing can be probed.
  const refused = new GatewayError(401, "bad-signature", "The upload key was not accepted.");
  if (!key || !/^[0-9a-f]{64}$/.test(signature) || !/^[0-9a-f]{32}$/.test(nonce)) throw refused;

  const url = new URL(request.url);
  const text = [
    "patchship-v1",
    request.method,
    url.host,
    url.pathname + url.search,
    timestamp,
    nonce,
    await sha256(body),
  ].join("\n");
  const hmac = { name: "HMAC", hash: "SHA-256" };
  const secret = await crypto.subtle.importKey("raw", key.secret, hmac, false, ["verify"]);
  // `verify` compares in constant time.
  if (!(await crypto.subtle.verify(hmac, secret, fromHex(signature), utf8(text)))) throw refused;

  if (!(Math.abs(nowMs / 1000 - timestamp) <= MAX_CLOCK_SKEW_SECONDS)) {
    throw new GatewayError(
      401,
      "clock",
      "The request is too old or your computer's clock is wrong. Check the clock and try again.",
    );
  }
  return { body, nonce, timestamp };
}
