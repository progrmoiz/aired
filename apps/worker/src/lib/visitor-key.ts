/**
 * Keys made from a visitor's address, for rate limits and anything else that
 * has to tell one network from another. Always an HMAC keyed by the server's
 * SESSION_SECRET, never a plain hash: there are only 2^32 IPv4 addresses, so a
 * plain SHA-256 of one can be turned back into the address by trying them all.
 * The address itself is never stored.
 *
 * No imports beyond import-free modules, so tests load it directly.
 */

import { visitorNetwork } from "./pin-guess.ts";
import { log } from "./log.ts";

const enc = new TextEncoder();

/**
 * A short keyed hash for bucket names: a visitor's network or a recipient, HMAC'd
 * with the server secret, so a stored bucket name can't be turned back into an
 * address or an email by trying every value. 16 hex characters.
 */
export async function keyedHash(secret: string, purpose: string, value: string): Promise<string> {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  const key = await crypto.subtle.importKey("raw", enc.encode(`aired-opens:${purpose}:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
  return [...bytes.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Without a usable SESSION_SECRET (local dev, some tests, or a broken
// deploy): one fixed key, the same in every isolate, so limits stay global
// and never fail open. It isn't secret, so keys made with it are no better
// than a plain hash: that's logged as an error (once per isolate) so a
// deploy missing the secret is noticed. Production always sets it.
export const FALLBACK_KEY = "aired-visitor-key-fallback:no-session-secret";
let warned = false;
function secretOr(secret: string | undefined): string {
  if (typeof secret === "string" && secret.length >= 16) return secret;
  if (!warned) {
    warned = true;
    log("error", "visitor_key_fallback", { reason: "SESSION_SECRET is missing or shorter than 16 characters; visitor keys use a fixed, non-secret key" });
  }
  return FALLBACK_KEY;
}

/** A visitor's network (the IPv4 address, or the IPv6 /64), keyed. */
export function networkKey(secret: string | undefined, ip: string): Promise<string> {
  return keyedHash(secretOr(secret), "net", visitorNetwork(ip));
}

/** A visitor's exact address (no /64 grouping), keyed. For the limits that were per address before. */
export function addressKey(secret: string | undefined, ip: string): Promise<string> {
  return keyedHash(secretOr(secret), "ip", ip);
}
