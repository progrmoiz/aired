/**
 * Who is viewing a page, for aired.viewer and aired.db's rules. Three kinds:
 *
 *   anonymous  a browser: the per-page viewer key collect uses
 *              (lib/collect-token.ts viewerKey), the same id as before.
 *   email      an "only these people" page: the email the viewer confirmed
 *              with a code at the gate. The id comes from the email, so the
 *              same person is the same viewer in every browser.
 *   aired      a viewer signed in to aired who chose "save as you" on this
 *              page (GET/POST /p/:id/as-me). Never without that choice: on a
 *              public page a signed-in viewer is anonymous until they agree.
 *
 * Ids are per page (an HMAC of page id and person), so a page owner can't
 * match viewers across pages. The page gets { id, kind, email?, name? }:
 * email only for the email kind and for an aired viewer who agreed, name
 * only for an aired viewer who agreed. Other viewers never see them
 * (routes/page-db.ts sends rows with the author's id, kind and, for aired
 * viewers, name).
 *
 * The db token carries all of it, signed: d1.<page>.<kind>.<sub>.<exp>.<gate>.<ident>.<sig>
 * kind a|e|u, ident "-" or base64url JSON { e, n }. Bound to the page and
 * its gate (PIN or people-list fingerprint, lib/access-list.ts
 * gateMaterial), so a PIN or list change ends it. Signed for its own
 * purpose: collect's v1 tokens and watch tokens can't stand in for it.
 *
 * No runtime imports, so tests load it directly.
 */

export type ViewerKind = "anonymous" | "email" | "aired";
export type Viewer = {
  id: string;
  kind: ViewerKind;
  email: string | null;
  name: string | null;
  /**
   * The aired account behind an aired-kind viewer, so rows they write can
   * be blanked when that account is deleted. Never given to the page: the
   * token carries it encrypted (sealUserId), so page code can't read it or
   * match the viewer across pages.
   */
  userId?: number | null;
};

const enc = new TextEncoder();
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SUB = /^[A-Za-z0-9_-]{22}$/;
const GATE = /^[A-Za-z0-9_-]{11}$/;
const KIND_CODE: Record<ViewerKind, string> = { anonymous: "a", email: "e", aired: "u" };
const CODE_KIND: Record<string, ViewerKind> = { a: "anonymous", e: "email", u: "aired" };

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

async function mac(secret: string, purpose: string, message: string): Promise<Uint8Array> {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  const key = await crypto.subtle.importKey("raw", enc.encode(`aired-db:${purpose}:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** An email viewer's id on this page: "e_" and 20 characters from HMAC(page, email). */
export async function emailViewerId(secret: string, pageId: string, email: string): Promise<string> {
  return "e_" + b64url((await mac(secret, "email", `${pageId}\n${email.trim().toLowerCase()}`)).subarray(0, 15)).slice(0, 20);
}

/** An aired viewer's id on this page: "u_" and 20 characters from HMAC(page, user id). */
export async function airedViewerId(secret: string, pageId: string, userId: number): Promise<string> {
  return "u_" + b64url((await mac(secret, "user", `${pageId}\n${userId}`)).subarray(0, 15)).slice(0, 20);
}

/** Display names stay short and on one line. */
export function cleanName(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return s === "" ? null : s;
}

async function sealKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`aired-db:seal:${secret}`));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** An account id, encrypted with a fresh IV: unreadable, and different in every token. */
export async function sealUserId(secret: string, userId: number): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealKey(secret), enc.encode(String(userId))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}

/** The account id sealUserId sealed, or null if it isn't one. */
export async function openUserId(secret: string, sealed: string): Promise<number | null> {
  const bytes = fromB64url(sealed);
  if (bytes === null || bytes.length < 13) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, await sealKey(secret), bytes.subarray(12));
    const n = Number(new TextDecoder().decode(pt));
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** A token for this viewer on this page and gate, good until expSec. */
export async function mintDbToken(secret: string, pageId: string, viewer: Viewer, expSec: number, gate: string): Promise<string> {
  const sealed = viewer.kind === "aired" && typeof viewer.userId === "number" ? await sealUserId(secret, viewer.userId) : null;
  const ident = viewer.email !== null || viewer.name !== null || sealed !== null
    ? b64url(enc.encode(JSON.stringify({ ...(viewer.email !== null ? { e: viewer.email } : {}), ...(viewer.name !== null ? { n: viewer.name } : {}), ...(sealed !== null ? { x: sealed } : {}) })))
    : "-";
  const body = `d1.${pageId}.${KIND_CODE[viewer.kind]}.${viewer.id}.${expSec}.${gate}.${ident}`;
  return `${body}.${b64url(await mac(secret, "token", body))}`;
}

export type DbTokenCheck =
  | { ok: true; viewer: Viewer; gate: string; exp: number }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_page" };

/** Check a db token sent to /c/:pageId/db/* or the socket: signed, for this page, not expired. */
export async function verifyDbToken(secret: string, pageId: string, token: unknown, nowSec: number): Promise<DbTokenCheck> {
  if (typeof token !== "string" || token.length > 1200) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 8 || parts[0] !== "d1") return { ok: false, reason: "malformed" };
  const [, tokenPage, kindCode, sub, exp, gate, ident, sig] = parts as [string, string, string, string, string, string, string, string];
  const kind = CODE_KIND[kindCode];
  if (!PAGE_ID.test(tokenPage) || kind === undefined || !SUB.test(sub) || !/^\d{1,12}$/.test(exp) || !GATE.test(gate)) return { ok: false, reason: "malformed" };
  if (ident !== "-" && !/^[A-Za-z0-9_-]{1,900}$/.test(ident)) return { ok: false, reason: "malformed" };
  const given = fromB64url(sig);
  if (given === null) return { ok: false, reason: "malformed" };
  const want = await mac(secret, "token", parts.slice(0, 7).join("."));
  if (!sameBytes(given, want)) return { ok: false, reason: "bad_signature" };
  if (tokenPage !== pageId) return { ok: false, reason: "wrong_page" };
  if (Number(exp) <= nowSec) return { ok: false, reason: "expired" };
  let email: string | null = null;
  let name: string | null = null;
  let userId: number | null = null;
  if (ident !== "-") {
    try {
      const j = JSON.parse(new TextDecoder().decode(fromB64url(ident) ?? new Uint8Array())) as { e?: unknown; n?: unknown; x?: unknown };
      email = typeof j.e === "string" ? j.e : null;
      name = typeof j.n === "string" ? j.n : null;
      if (kind === "aired" && typeof j.x === "string") userId = await openUserId(secret, j.x);
    } catch {
      return { ok: false, reason: "malformed" };
    }
  }
  return { ok: true, viewer: { id: sub, kind, email, name, userId }, gate, exp: Number(exp) };
}

/**
 * "Save as you" on one page: the cookie `aired_me_<page>` holds
 * <user>.<exp>.<sig>, an HMAC of page, user and expiry. HttpOnly, Path
 * /p/<page>, so only the top-level page load sends it, and only for the
 * account that agreed (another account signed in on the same browser
 * doesn't match).
 */
export const consentCookieName = (pageId: string): string => `aired_me_${pageId}`;

export async function consentCookieValue(secret: string, pageId: string, userId: number, expSec: number): Promise<string> {
  return `${userId}.${expSec}.${b64url((await mac(secret, "consent", `${pageId}\n${userId}\n${expSec}`)).subarray(0, 18))}`;
}

/** Whether the cookie says this user agreed to be shown on this page, and hasn't expired. */
export async function verifyConsentCookie(secret: string, pageId: string, userId: number, value: string | undefined | null, nowSec: number): Promise<boolean> {
  if (typeof value !== "string" || value.length > 120) return false;
  const m = /^(\d{1,15})\.(\d{1,12})\.([A-Za-z0-9_-]{24})$/.exec(value);
  if (m === null || Number(m[1]) !== userId || Number(m[2]) <= nowSec) return false;
  const want = b64url((await mac(secret, "consent", `${pageId}\n${userId}\n${m[2]}`)).subarray(0, 18));
  return sameBytes(enc.encode(m[3]!), enc.encode(want));
}

/** A one-use-ish form nonce for the consent page: HMAC of page, user and a 10-minute window. */
export async function consentNonce(secret: string, pageId: string, userId: number, nowSec: number): Promise<string> {
  const win = Math.floor(nowSec / 600);
  return `${win}.${b64url((await mac(secret, "consent-form", `${pageId}\n${userId}\n${win}`)).subarray(0, 18))}`;
}

export async function verifyConsentNonce(secret: string, pageId: string, userId: number, nonce: unknown, nowSec: number): Promise<boolean> {
  if (typeof nonce !== "string") return false;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{24})$/.exec(nonce);
  if (m === null) return false;
  const win = Number(m[1]);
  const now = Math.floor(nowSec / 600);
  if (win !== now && win !== now - 1) return false;
  const want = b64url((await mac(secret, "consent-form", `${pageId}\n${userId}\n${win}`)).subarray(0, 18));
  return sameBytes(enc.encode(m[2]!), enc.encode(want));
}

/** The account a "save as you" cookie names, if it's valid for this page and unexpired; else null. */
export async function consentCookieUser(secret: string, pageId: string, value: string | undefined | null, nowSec: number): Promise<number | null> {
  if (typeof value !== "string") return null;
  const m = /^(\d{1,15})\./.exec(value);
  if (m === null) return null;
  const userId = Number(m[1]);
  return (await verifyConsentCookie(secret, pageId, userId, value, nowSec)) ? userId : null;
}

/**
 * The "save as you" hand-over to the pages origin (lib/pages-origin.ts):
 * aired.sh, where the person is signed in, signs <user>.<action>.<exp>.<nonce>
 * for this page, and the pages origin sets (or clears) the cookie there.
 * Two minutes, and one use (the nonce, routes/page-db.ts).
 */
export async function consentGrant(secret: string, pageId: string, userId: number, action: "allow" | "stop", expSec: number, nonce: string): Promise<string> {
  const body = `${userId}.${action}.${expSec}.${nonce}`;
  return `${body}.${b64url((await mac(secret, "consent-grant", `${pageId}\n${body}`)).subarray(0, 24))}`;
}

export async function verifyConsentGrant(secret: string, pageId: string, grant: unknown, nowSec: number): Promise<{ userId: number; action: "allow" | "stop"; nonce: string } | null> {
  if (typeof grant !== "string" || grant.length > 200) return null;
  const m = /^((\d{1,15})\.(allow|stop)\.(\d{1,12})\.([A-Za-z0-9_-]{16,64}))\.([A-Za-z0-9_-]{32})$/.exec(grant);
  if (m === null || Number(m[4]) <= nowSec) return null;
  const want = b64url((await mac(secret, "consent-grant", `${pageId}\n${m[1]}`)).subarray(0, 24));
  if (!sameBytes(enc.encode(m[6]!), enc.encode(want))) return null;
  return { userId: Number(m[2]), action: m[3] as "allow" | "stop", nonce: m[5]! };
}
