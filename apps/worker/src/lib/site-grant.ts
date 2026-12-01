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
 * The grant is an HMAC over the page id, its expiry and the gate as it was:
 * the PIN hash, whether it's "only these people" and the list itself, and
 * the view limit. A new PIN, a change to the list or the limit ends every
 * grant at once.
 *
 * The address-bar URL is a bearer link: anyone it's copied to can use it
 * until it expires. An hour for PIN and people-only sites, like the PDF
 * links a PIN page hands out. A view limit is protected by two things: its
 * grant lasts only VIEW_LIMIT_GRANT_SECONDS, and it's bound to the
 * visitor's network (a keyed hash of the IP, never the IP), so a copied
 * link doesn't hand out uncounted views on another network. Within those
 * ten minutes on the same network, a copied link works. Pages of a people-only site still check the
 * visitor's own cookie on every page (top-level navigations carry it).
 *
 * A site locked to data rooms (lib/room-lock.ts) always needs a grant, and
 * its grant also says how the visitor came in: through one room
 * (`r<room><d|v><room gate>`, minted from a valid ?rk= item link) or as
 * the page's owner (`o<user id>`). That goes in the segment,
 * `<exp>.<via>.<sig>`, and the signature also covers the page's room lock
 * material (rooms-store.ts roomLockMaterial): a room's PIN, list or expiry
 * changing, the room going, or the page leaving it ends every grant minted
 * through any of its rooms. A room grant is tied to the visitor's network,
 * like a view limit's, so a forwarded link stops off that network; in-room
 * navigation stays on it. An owner grant opens files only and lasts
 * VIEW_LIMIT_GRANT_SECONDS; the owner's pages still check the session (as
 * people-only pages check their cookie), so a copied owner link shows no
 * page to anyone else.
 *
 * A site in a room but not locked to it gets a room grant too when it's
 * opened through the room, so its pages keep the room's frame and download
 * rule past the first page. Its signature covers the room's gate carried in
 * the via, and its pages check the room still holds the page with that gate.
 *
 * A grant minted on a custom domain (routes/custom-host.ts) is bound to
 * that host, and one minted on aired's own hosts works only there.
 *
 * No imports, so tests load it directly.
 */

export const GRANT_SECONDS = 3600;
/** A view-limited site's grant: long enough to look around, short enough not to be a second link. */
export const VIEW_LIMIT_GRANT_SECONDS = 600;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type GrantGate = { pin: string | null; access?: "people" | null | undefined; reads: number | null; closing?: { lead: unknown } | null };

/** The page asks for name and email first (lib/access-list.ts leadGated, inlined: no imports here). */
const leadOn = (gate: GrantGate): boolean => gate.access !== "people" && gate.closing != null && gate.closing.lead != null;

/**
 * What else a grant is tied to: the people list as it is now, the visitor's
 * network key (view-limited sites and room grants: grantNeedsNetwork), and
 * the custom domain it was minted on (null on aired's own hosts).
 */
export type GrantBinding = { entries: readonly string[]; net: string | null; host?: string | null };

/** How a visitor came into a room site: through one room (downloads on or off, its gate then), or as its owner. */
export type GrantVia = { kind: "room"; roomId: string; download: boolean; gate: string } | { kind: "owner"; ownerId: number };

/**
 * A room grant's context: how the visitor came in, and for a site locked to
 * rooms its room lock material now (null for a site that isn't locked,
 * whose grant stands on the room gate in the via).
 */
export type GrantRoom = { lock: string | null; via: GrantVia };

const ROOM_ID = /^[A-Za-z0-9]{12}$/;
const ROOM_GATE = /^[A-Za-z0-9_-]{11}$/;

function viaText(via: GrantVia): string {
  return via.kind === "room" ? `r${via.roomId}${via.download ? "d" : "v"}${via.gate}` : `o${via.ownerId}`;
}

/** The via part of a segment, or null when it isn't one. Fixed shapes, no backtracking. */
function parseVia(s: string): GrantVia | null {
  if (s.length === 25 && s[0] === "r") {
    const roomId = s.slice(1, 13);
    const mode = s[13];
    const gate = s.slice(14);
    if (!ROOM_ID.test(roomId) || (mode !== "d" && mode !== "v") || !ROOM_GATE.test(gate)) return null;
    return { kind: "room", roomId, download: mode === "d", gate };
  }
  if (s.length >= 2 && s.length <= 16 && s[0] === "o" && /^[1-9]\d{0,14}$/.test(s.slice(1))) return { kind: "owner", ownerId: Number(s.slice(1)) };
  return null;
}

/** How long a grant for this gate (and via) lasts: minutes for a view limit or an owner's grant, else an hour. */
export function grantSeconds(gate: GrantGate, via: GrantVia | null = null): number {
  return gate.reads !== null || via?.kind === "owner" ? VIEW_LIMIT_GRANT_SECONDS : GRANT_SECONDS;
}

/** Whether a grant is tied to the visitor's network: a view limit's, and a room's. */
export function grantNeedsNetwork(gate: GrantGate, via: GrantVia | null): boolean {
  return gate.reads !== null || via?.kind === "room";
}

async function mac(secret: string, id: string, exp: number, gate: GrantGate, bind: GrantBinding, room: GrantRoom | null): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const people = gate.access === "people" ? `people:${bind.entries.join(",")}` : "";
  const net = grantNeedsNetwork(gate, room?.via ?? null) ? (bind.net ?? "") : "";
  // A room grant: a different message, so a plain grant never passes for one, nor a locked site's for an unlocked one's.
  const rooms = room === null ? "" : room.lock === null ? `\nroom-visit\n${viaText(room.via)}` : `\nrooms\n${viaText(room.via)}\n${room.lock}`;
  const host = bind.host ? `\nhost\n${bind.host}` : "";
  // A lead gate (lib/lead-gate.ts) too: grants minted before it was turned on or off end with it.
  const lead = leadOn(gate) ? "\nlead" : "";
  const msg = `aired-site-grant\n${id}\n${exp}\n${gate.pin ?? ""}\n${people}\n${gate.reads ?? ""}\n${net}${rooms}${host}${lead}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return b64url(sig.subarray(0, 18));
}

/**
 * Whether a site page needs a grant for its files: a PIN, "only these
 * people", a view limit, a lock to data rooms (`roomLocked`, from D1), or
 * the lead gate (name and email first), so no file loads before the form.
 */
export function siteNeedsGrant(meta: GrantGate, roomLocked = false): boolean {
  return meta.pin !== null || meta.access === "people" || meta.reads !== null || roomLocked || leadOn(meta);
}

/** A grant segment (without the ~), good for grantSeconds(gate). `room` for a site locked to rooms. */
export async function makeGrant(secret: string, id: string, gate: GrantGate, bind: GrantBinding, nowSec: number, room: GrantRoom | null = null): Promise<string> {
  const exp = nowSec + grantSeconds(gate, room?.via ?? null);
  const sig = await mac(secret, id, exp, gate, bind, room);
  return room === null ? `${exp}.${sig}` : `${exp}.${viaText(room.via)}.${sig}`;
}

/** A grant segment's parts, before its signature is checked: its expiry, how the visitor came in (null for a plain grant), and the signature. */
export type GrantParts = { exp: number; via: GrantVia | null; sig: string };

/** Split a grant segment (without the ~). Null when it can't be one. Linear: one split, fixed shapes. */
export function parseGrant(grant: string): GrantParts | null {
  if (grant.length > 64) return null;
  const parts = grant.split(".");
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!/^\d{1,12}$/.test(parts[0]!)) return null;
  let via: GrantVia | null = null;
  if (parts.length === 3) {
    via = parseVia(parts[1]!);
    if (via === null) return null;
  }
  return { exp: Number(parts[0]), via, sig: parts[parts.length - 1]! };
}

/** Whether a parsed grant's expiry is in its window now: the first check, before anything is read for it. */
export function grantInWindow(g: GrantParts, gate: GrantGate, nowSec: number): boolean {
  return g.exp > nowSec && g.exp <= nowSec + grantSeconds(gate, g.via) + 60;
}

/**
 * Whether a parsed grant is valid for this page, gate and binding now.
 * `room` is what a grant that names a via must have been signed over: the
 * page's room lock material now, and that via (lib/site-grant.ts header).
 * A plain grant is checked with room null, and a grant with a via never
 * passes without one. Constant-time compare.
 */
export async function verifyGrant(secret: string, id: string, gate: GrantGate, bind: GrantBinding, g: GrantParts, nowSec: number, room: GrantRoom | null): Promise<boolean> {
  if (!secret) return false;
  if ((g.via === null) !== (room === null)) return false;
  if (!grantInWindow(g, gate, nowSec)) return false;
  const want = await mac(secret, id, g.exp, gate, bind, room);
  if (g.sig.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ g.sig.charCodeAt(i);
  return diff === 0;
}

/** Whether a grant segment (without the ~) is valid for this page, gate and binding now; `room` as in verifyGrant. */
export async function checkGrant(secret: string, id: string, gate: GrantGate, bind: GrantBinding, grant: string, nowSec: number, room: GrantRoom | null = null): Promise<boolean> {
  const g = parseGrant(grant);
  return g !== null && (room === null || (g.via !== null && viaText(g.via) === viaText(room.via))) && (await verifyGrant(secret, id, gate, bind, g, nowSec, room));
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
