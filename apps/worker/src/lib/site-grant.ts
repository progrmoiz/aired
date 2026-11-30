/**
 * The signed folder a gated site is served from: /p/<id>/~<grant>/<path>.
 *
 * A site whose page has a PIN, a list of people or a view limit can't rely
 * on cookies for its CSS, scripts and images. The page runs sandboxed in an
 * opaque origin (middleware/security.ts), so requests it makes, and links
 * clicked in it, are cross-site to the browser and don't carry the PIN
 * cookie (SameSite=Strict). So once the gate lets a visitor in and the view
 * is counted, the viewer sends them to the site under a grant: a path
 * segment that says "someone passed this page's gate, as it was, until
 * <exp>". Relative links inside the site keep it, so every file loads, and
 * pages of the site opened from it don't count another view.
 *
 * The grant is an HMAC over the page id, its expiry and the gate material
 * (the PIN hash and whether it's "only these people"), so a new PIN or a
 * change of who may open it ends every grant at once. Anyone the full link
 * is copied to can use it until it expires (an hour), like the PDF links a
 * PIN page hands out. Pages of a people-only site still check the visitor's
 * own cookie on every page (top-level navigations carry it); the grant only
 * stands in for it on files.
 *
 * No imports, so tests load it directly.
 */

export const GRANT_SECONDS = 3600;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type GrantGate = { pin: string | null; access?: "people" | null | undefined; reads: number | null };

async function mac(secret: string, id: string, exp: number, gate: GrantGate): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msg = `aired-site-grant\n${id}\n${exp}\n${gate.pin ?? ""}\n${gate.access === "people" ? "people" : ""}\n${gate.reads ?? ""}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return b64url(sig.subarray(0, 18));
}

/** Whether a site page needs a grant for its files: a PIN, "only these people" or a view limit. */
export function siteNeedsGrant(meta: GrantGate): boolean {
  return meta.pin !== null || meta.access === "people" || meta.reads !== null;
}

/** A grant segment (without the ~) good until nowSec + GRANT_SECONDS. */
export async function makeGrant(secret: string, id: string, gate: GrantGate, nowSec: number): Promise<string> {
  const exp = nowSec + GRANT_SECONDS;
  return `${exp}.${await mac(secret, id, exp, gate)}`;
}

/** Whether a grant segment (without the ~) is valid for this page and gate now. Constant-time compare. */
export async function checkGrant(secret: string, id: string, gate: GrantGate, grant: string, nowSec: number): Promise<boolean> {
  if (!secret || grant.length > 64) return false;
  const dot = grant.indexOf(".");
  if (dot <= 0) return false;
  const expPart = grant.slice(0, dot);
  if (!/^\d{1,12}$/.test(expPart)) return false;
  const exp = Number(expPart);
  if (exp <= nowSec || exp > nowSec + GRANT_SECONDS + 60) return false;
  const want = await mac(secret, id, exp, gate);
  const got = grant.slice(dot + 1);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

/**
 * A public site's "this view is counted" mark: /p/<id> counts the view and
 * sends the visitor to /p/<id>/ (where relative links work) with this in a
 * short cookie, so the folder doesn't count it again. Good for 30 seconds.
 */
export const COUNTED_SECONDS = 30;

async function countedMac(secret: string, id: string, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`aired-site-counted\n${id}\n${exp}`)));
  return b64url(sig.subarray(0, 18));
}

export async function countedMark(secret: string, id: string, nowSec: number): Promise<string> {
  const exp = nowSec + COUNTED_SECONDS;
  return `${exp}.${await countedMac(secret, id, exp)}`;
}

export async function checkCountedMark(secret: string, id: string, mark: string | undefined, nowSec: number): Promise<boolean> {
  if (!secret || mark === undefined || mark.length > 64) return false;
  const dot = mark.indexOf(".");
  if (dot <= 0 || !/^\d{1,12}$/.test(mark.slice(0, dot))) return false;
  const exp = Number(mark.slice(0, dot));
  if (exp <= nowSec || exp > nowSec + COUNTED_SECONDS + 5) return false;
  const want = await countedMac(secret, id, exp);
  const got = mark.slice(dot + 1);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}
