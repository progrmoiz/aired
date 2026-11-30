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

// Without a usable SESSION_SECRET (local dev, some tests), a random key that
// lives as long as this isolate: still not reversible, and never stored
// anywhere a later isolate could need to match it. Production always sets
// SESSION_SECRET, which keeps keys stable across isolates.
let isolateSecret: string | null = null;
function secretOr(secret: string | undefined): string {
  if (typeof secret === "string" && secret.length >= 16) return secret;
  if (isolateSecret === null) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    isolateSecret = `isolate:${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return isolateSecret;
}

/** A visitor's network (the IPv4 address, or the IPv6 /64), keyed. */
export function networkKey(secret: string | undefined, ip: string): Promise<string> {
  return keyedHash(secretOr(secret), "net", visitorNetwork(ip));
}

/** A visitor's exact address (no /64 grouping), keyed. For the limits that were per address before. */
export function addressKey(secret: string | undefined, ip: string): Promise<string> {
  return keyedHash(secretOr(secret), "ip", ip);
}
