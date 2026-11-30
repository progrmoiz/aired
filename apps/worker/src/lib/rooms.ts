/**
 * Data rooms: the rules, with no storage. A room is a named, ordered set of
 * one owner's pages behind one link (/r/<id>) and one access rule: public,
 * a PIN, any email confirmed by a code, or only the people on its list
 * (confirmed by a code). Storage is lib/rooms-store.ts, the pages
 * lib/room-page.ts, the routes routes/rooms.ts.
 *
 * What a room can never do:
 *   - open a page that isn't in it: every item link is signed for one room
 *     and one page, and the viewer checks the page is still in that room,
 *     still the room owner's and still live (routes/viewer.ts, roomVisitFor);
 *   - open a page more easily than the page itself allows: the page's own
 *     PIN, list, view limit and expiry still apply inside the room. The room
 *     only adds who the visitor is (their confirmed email, for the owner's
 *     opens) and can turn downloads off, never on.
 *
 * Tokens and cookies are HMAC-SHA256 over SESSION_SECRET with their own
 * purpose strings, and carry the room's gate: 11 characters that change
 * whenever its mode, PIN or list changes (rooms.gate_v), so a change locks
 * out every cookie and token from before.
 *
 * Web Crypto and import-free modules only, so tests load it directly.
 */

export type RoomAccess = "public" | "pin" | "email" | "people";
export const ROOM_ACCESS: readonly RoomAccess[] = ["public", "pin", "email", "people"];

export const ROOM_ID = /^[A-Za-z0-9]{12}$/;
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LOAD_ID = /^[A-Za-z0-9_-]{22}$/;
const GATE = /^[A-Za-z0-9_-]{11}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A new room id: 12 random letters and digits (about 71 bits). */
export function newRoomId(): string {
  let out = "";
  while (out.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(24))) {
      if (b >= 248) continue;
      out += ALPHABET[b % 62];
      if (out.length === 12) break;
    }
  }
  return out;
}

/** A random room-load id, 22 characters. */
export function newRoomLoadId(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** The subject room codes are stored under in access_codes: '~' is never in a page id, so it can't collide with one. */
export const roomCodeSubject = (roomId: string): string => `room~${roomId}`;

export const roomUrl = (origin: string, id: string): string => `${origin}/r/${id}`;

/**
 * A room's name: one line, no control or direction characters, spaces
 * collapsed, 1 to `max` characters. Null when nothing is left.
 */
export function cleanRoomName(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s === "") return null;
  return [...s].slice(0, max).join("").trim();
}

// --- Crypto helpers -------------------------------------------------------------

const enc = new TextEncoder();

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

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** HMAC keys, imported once per secret and purpose (a room page signs a link per item). */
const KEYS = new Map<string, Promise<CryptoKey>>();

async function mac(secret: string, purpose: string, message: string): Promise<Uint8Array> {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  const id = `${purpose}:${secret}`;
  let key = KEYS.get(id);
  if (key === undefined) {
    if (KEYS.size > 32) KEYS.clear();
    key = crypto.subtle.importKey("raw", enc.encode(`aired-rooms:${id}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    KEYS.set(id, key);
  }
  return new Uint8Array(await crypto.subtle.sign("HMAC", await key, enc.encode(message)));
}

const sig = async (secret: string, purpose: string, body: string) => b64url((await mac(secret, purpose, body)).subarray(0, 18));

function decodeWho(who: string): string | null | false {
  if (who === "-") return null;
  const bytes = fromB64url(who);
  if (bytes === null) return false;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return false;
  }
}
const encodeWho = (email: string | null) => (email === null ? "-" : b64url(enc.encode(email)));
const WHO = /^(?:-|[A-Za-z0-9_-]{4,450})$/;

// --- The room's gate ---------------------------------------------------------------

/** 11 characters that change whenever the room's mode, PIN or list changes (gate_v). */
export async function roomGate(secret: string, room: { id: string; gateV: number; access: RoomAccess; pinHash: string | null }): Promise<string> {
  return b64url((await mac(secret, "gate", `${room.id}\n${room.gateV}\n${room.access}\n${room.pinHash ?? ""}`)).subarray(0, 8));
}

// --- Cookies -----------------------------------------------------------------------

/** The PIN cookie (`rp_<room>`) and the email cookie (`re_<room>`), both Path=/r/<room>. */
export const roomPinCookie = (id: string) => `rp_${id}`;
export const roomEmailCookie = (id: string) => `re_${id}`;

/** `<exp>.<sig>` over the room, its gate and the expiry. */
export async function roomPinCookieValue(secret: string, roomId: string, gate: string, expSec: number): Promise<string> {
  return `${expSec}.${await sig(secret, "pin-cookie", `${roomId}\n${gate}\n${expSec}`)}`;
}

export async function verifyRoomPinCookie(secret: string, roomId: string, gate: string, cookie: string | undefined | null, nowSec: number): Promise<boolean> {
  if (!cookie || cookie.length > 200) return false;
  const parts = cookie.split(".");
  if (parts.length !== 2 || !/^\d{1,12}$/.test(parts[0]!)) return false;
  const exp = Number(parts[0]);
  if (exp <= nowSec) return false;
  const given = fromB64url(parts[1]!);
  if (given === null) return false;
  const want = fromB64url(await sig(secret, "pin-cookie", `${roomId}\n${gate}\n${exp}`))!;
  return sameBytes(given, want);
}

/** `<exp>.<email b64url>.<sig>` over the room, its gate, the email and the expiry. */
export async function roomEmailCookieValue(secret: string, roomId: string, gate: string, email: string, expSec: number): Promise<string> {
  const who = encodeWho(email);
  return `${expSec}.${who}.${await sig(secret, "email-cookie", `${roomId}\n${gate}\n${expSec}\n${who}`)}`;
}

/** The confirmed email an `re_<room>` cookie holds, if it's valid for this room and gate; else null. */
export async function verifyRoomEmailCookie(secret: string, roomId: string, gate: string, cookie: string | undefined | null, nowSec: number): Promise<string | null> {
  if (!cookie || cookie.length > 1024) return null;
  const parts = cookie.split(".");
  if (parts.length !== 3 || !/^\d{1,12}$/.test(parts[0]!) || !WHO.test(parts[1]!) || parts[1] === "-") return null;
  const exp = Number(parts[0]);
  if (exp <= nowSec) return null;
  const given = fromB64url(parts[2]!);
  if (given === null) return null;
  const want = fromB64url(await sig(secret, "email-cookie", `${roomId}\n${gate}\n${exp}\n${parts[1]}`))!;
  if (!sameBytes(given, want)) return null;
  const email = decodeWho(parts[1]!);
  return typeof email === "string" ? email : null;
}

// --- Item links --------------------------------------------------------------------

/**
 * The link one room load uses for one item: room, page, expiry, the room's
 * gate, the visitor's confirmed email ("-" for none) and whether downloads
 * are allowed ("d") or off ("v"), signed.
 * Format: k1.<room>.<page>.<exp>.<gate>.<who>.<d|v>.<sig>.
 */
export async function mintItemGrant(secret: string, g: { roomId: string; pageId: string; expSec: number; gate: string; email: string | null; download: boolean }): Promise<string> {
  const body = `k1.${g.roomId}.${g.pageId}.${g.expSec}.${g.gate}.${encodeWho(g.email)}.${g.download ? "d" : "v"}`;
  return `${body}.${await sig(secret, "item", body)}`;
}

export type ItemGrant = { roomId: string; pageId: string; exp: number; gate: string; email: string | null; download: boolean };

export async function verifyItemGrant(secret: string, pageId: string, token: unknown, nowSec: number): Promise<ItemGrant | null> {
  if (typeof token !== "string" || token.length > 900) return null;
  const parts = token.split(".");
  if (parts.length !== 8 || parts[0] !== "k1") return null;
  const [, room, page, exp, gate, who, mode, s] = parts as [string, string, string, string, string, string, string, string];
  if (!ROOM_ID.test(room) || !PAGE_ID.test(page) || !/^\d{1,12}$/.test(exp) || !GATE.test(gate) || !WHO.test(who) || (mode !== "d" && mode !== "v")) return null;
  const given = fromB64url(s);
  if (given === null) return null;
  const want = fromB64url(await sig(secret, "item", `k1.${room}.${page}.${exp}.${gate}.${who}.${mode}`))!;
  if (!sameBytes(given, want)) return null;
  // Signature first, so a forged token learns nothing from the other checks.
  if (page !== pageId || Number(exp) <= nowSec) return null;
  const email = decodeWho(who);
  if (email === false) return null;
  return { roomId: room, pageId: page, exp: Number(exp), gate, email, download: mode === "d" };
}

export const itemUrl = (origin: string, pageId: string, grant: string): string => `${origin}/p/${encodeURIComponent(pageId)}?rk=${encodeURIComponent(grant)}`;

// --- The activity beacon -------------------------------------------------------------

/** One room load's beacon token: room, load, who, expiry, gate. Format: rv1.<room>.<load>.<who>.<exp>.<gate>.<sig>. */
export async function mintBeatToken(secret: string, g: { roomId: string; loadId: string; email: string | null; expSec: number; gate: string }): Promise<string> {
  const body = `rv1.${g.roomId}.${g.loadId}.${encodeWho(g.email)}.${g.expSec}.${g.gate}`;
  return `${body}.${await sig(secret, "beat", body)}`;
}

export type BeatToken = { roomId: string; loadId: string; email: string | null; exp: number; gate: string };

export async function verifyBeatToken(secret: string, roomId: string, token: unknown, nowSec: number): Promise<BeatToken | null> {
  if (typeof token !== "string" || token.length > 900) return null;
  const parts = token.split(".");
  if (parts.length !== 7 || parts[0] !== "rv1") return null;
  const [, room, load, who, exp, gate, s] = parts as [string, string, string, string, string, string, string];
  if (!ROOM_ID.test(room) || !LOAD_ID.test(load) || !WHO.test(who) || !/^\d{1,12}$/.test(exp) || !GATE.test(gate)) return null;
  const given = fromB64url(s);
  if (given === null) return null;
  const want = fromB64url(await sig(secret, "beat", `rv1.${room}.${load}.${who}.${exp}.${gate}`))!;
  if (!sameBytes(given, want)) return null;
  if (room !== roomId || Number(exp) <= nowSec) return null;
  const email = decodeWho(who);
  if (email === false) return null;
  return { roomId: room, loadId: load, email, exp: Number(exp), gate };
}

/**
 * A beacon's items: page id → cumulative ms on screen this load. Only ids
 * in `allowed` (the room's items), whole ms, each capped at `cap`. Null when
 * the shape is wrong.
 */
export function parseBeatItems(raw: unknown, allowed: ReadonlySet<string>, cap: number): Map<string, number> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 200) return null;
  const out = new Map<string, number>();
  for (const [k, v] of entries) {
    if (!PAGE_ID.test(k) || typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
    if (!allowed.has(k)) continue;
    const ms = Math.min(Math.round(v), Math.max(0, Math.floor(cap)));
    if (ms > 0) out.set(k, ms);
  }
  return out;
}

// --- The owner's report ----------------------------------------------------------------

export type RoomViewRow = { loadId: string; pageId: string; visitor: string; ms: number; firstAt: number; lastAt: number };
export type RoomItemInfo = {
  id: string;
  title: string | null;
  position: number;
  /** The page's own rule. */
  ownAccess?: "public" | "pin" | "people";
  /** The page opens only through a room. */
  roomOnly?: boolean;
};

const RULE_RANK: Record<RoomAccess | "public" | "pin" | "people", number> = { public: 0, pin: 1, email: 2, people: 3 };

/**
 * An item whose own link is easier to open than the room: not locked to
 * rooms, and its own rule (public, PIN, list) is looser than the room's.
 * Anyone given its plain link gets in without the room's rule.
 */
export function itemExposed(room: { access: RoomAccess }, item: RoomItemInfo): boolean {
  if (item.roomOnly === true) return false;
  return RULE_RANK[item.ownAccess ?? "public"] < RULE_RANK[room.access];
}

export type ActivityPerson = {
  key: string;
  /** The confirmed email, or null for an anonymous visit. */
  email: string | null;
  visits: number;
  first_at: string;
  last_at: string;
  total_seconds: number;
  items: Array<{ id: string; title: string | null; seconds: number; visits: number }>;
};

export type RoomActivity = {
  days: number;
  totals: { visits: number; people: number; total_seconds: number };
  items: Array<{ id: string; title: string | null; visits: number; seconds: number }>;
  people: ActivityPerson[];
};

const secs = (ms: number) => Math.round(ms / 1000);
const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Per person across the whole room: each confirmed email is one person (all
 * their loads together); each anonymous load is its own visit. Items in the
 * room's order; items no longer in the room are left out of the per-item
 * lines but still count in time totals. Linear in the rows.
 */
export function buildActivity(days: number, rows: ReadonlyArray<RoomViewRow>, items: ReadonlyArray<RoomItemInfo>): RoomActivity {
  const order = new Map(items.map((i) => [i.id, i]));
  type Acc = { email: string | null; loads: Set<string>; first: number; last: number; ms: number; per: Map<string, { ms: number; loads: Set<string> }> };
  const people = new Map<string, Acc>();
  const perItem = new Map<string, { ms: number; loads: Set<string> }>();
  const allLoads = new Set<string>();
  let totalMs = 0;
  for (const r of rows) {
    const email = r.visitor.startsWith("e:") ? r.visitor.slice(2) : null;
    const key = email !== null ? `e:${email}` : `a:${r.loadId}`;
    let p = people.get(key);
    if (p === undefined) {
      p = { email, loads: new Set(), first: r.firstAt, last: r.lastAt, ms: 0, per: new Map() };
      people.set(key, p);
    }
    p.loads.add(r.loadId);
    p.first = Math.min(p.first, r.firstAt);
    p.last = Math.max(p.last, r.lastAt);
    p.ms += r.ms;
    totalMs += r.ms;
    allLoads.add(r.loadId);
    if (!order.has(r.pageId)) continue;
    const pi = p.per.get(r.pageId) ?? { ms: 0, loads: new Set<string>() };
    pi.ms += r.ms;
    pi.loads.add(r.loadId);
    p.per.set(r.pageId, pi);
    const ti = perItem.get(r.pageId) ?? { ms: 0, loads: new Set<string>() };
    ti.ms += r.ms;
    ti.loads.add(r.loadId);
    perItem.set(r.pageId, ti);
  }
  const sortedItems = [...items].sort((a, b) => a.position - b.position);
  const out: ActivityPerson[] = [...people].map(([key, p]) => ({
    key,
    email: p.email,
    visits: p.loads.size,
    first_at: iso(p.first),
    last_at: iso(p.last),
    total_seconds: secs(p.ms),
    items: sortedItems.filter((i) => p.per.has(i.id)).map((i) => ({ id: i.id, title: i.title, seconds: secs(p.per.get(i.id)!.ms), visits: p.per.get(i.id)!.loads.size })),
  }));
  out.sort((a, b) => b.last_at.localeCompare(a.last_at));
  return {
    days,
    totals: { visits: allLoads.size, people: out.filter((p) => p.email !== null).length, total_seconds: secs(totalMs) },
    items: sortedItems.map((i) => ({ id: i.id, title: i.title, visits: perItem.get(i.id)?.loads.size ?? 0, seconds: secs(perItem.get(i.id)?.ms ?? 0) })),
    people: out,
  };
}
