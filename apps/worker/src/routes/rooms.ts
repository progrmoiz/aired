import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { pagesOriginConfig } from "../lib/pages-origin.ts";
import { getEntitlements, planLimitError } from "../lib/entitlements.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { underBurstLimit } from "../lib/burst-limit.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { networkKey } from "../lib/visitor-key.ts";
import { visitorNetwork } from "../lib/pin-guess.ts";
import { keyedHash } from "../lib/visitor-key.ts";
import { hashPin, verifyPin } from "../lib/pin-hash.ts";
import { releasePinAttempt, reservePinAttempt } from "../lib/pin-failures.ts";
import { fromEntries, isEmail, normalizeEmail, onList, parseAccess, toEntries } from "../lib/access-list.ts";
import { ACCESS_RATE_LIMITS, CODE_MAX_ATTEMPTS, CODE_TTL_MS } from "../lib/access-limits.ts";
import { cleanCode, codeHash, emailKey, newCode } from "../lib/access-code.ts";
import { durableUsed, putCode, useCode } from "../lib/access-store.ts";
import { accessCodeEmail, emailSenderFor } from "../lib/email-sender.ts";
import { newNonce } from "../lib/access-page.ts";
import { usableSecret } from "../lib/collect-token.ts";
import { isBotAgent } from "../lib/opens.ts";
import { docPages } from "../lib/docs-store.ts";
import { PIN_MAX, PIN_MIN, TTL_MAX, TTL_MIN } from "../lib/page-options.ts";
import {
  ROOM_BEATS_PER_LOAD, ROOM_COOKIE_SECONDS, ROOM_LOADS_PER_DAY, ROOM_LOADS_PER_NETWORK_DAY, ROOM_MAX_ITEM_MS, ROOM_NAME_MAX, ROOM_TOKEN_SECONDS, ROOM_VIEWS_KEEP_DAYS,
} from "../lib/doc-limits.ts";
import {
  ROOM_ID, buildActivity, itemExposed, cleanRoomName, itemUrl, mintBeatToken, mintItemGrant, newRoomId, newRoomLoadId, parseBeatItems, roomCodeSubject, roomEmailCookie,
  roomEmailCookieValue, roomGate, roomPinCookie, roomPinCookieValue, roomUrl, verifyBeatToken, verifyItemGrant, verifyRoomEmailCookie, verifyRoomPinCookie,
  type RoomAccess,
} from "../lib/rooms.ts";
import {
  activityRows, countRooms, createRoom, deleteRoom, getRoom, getRoomPeople, itemOpensThrough, listRooms, loadSeen, lockedOutsideRooms, ownLivePages, ownRoom, recordBeat, roomExpired,
  roomItems, roomRules, roomVisitCounts, setRoomOnly, storedItems, updateRoom, type RoomChange, type RoomRow, type RoomRules,
} from "../lib/rooms-store.ts";
import { gateChanged } from "../lib/room-lock.ts";
import { roomGatePage, roomHeaders, roomMessagePage, roomShellPage, type ShellItem } from "../lib/room-page.ts";

/**
 * Data rooms (lib/rooms.ts says what a room may and may never do).
 *
 * The owner's side, under /api (signed in: session, API key or MCP OAuth):
 *   GET    /api/rooms                       the account's rooms
 *   POST   /api/rooms                       make one {name, access?, pin?, emails?, domains?, allow_download?, ttl?, items?}
 *   GET    /api/rooms/:id                   one room, its items and list
 *   PATCH  /api/rooms/:id                   change it (items: the full ordered list)
 *   DELETE /api/rooms/:id                   delete it (its pages stay)
 *   POST   /api/rooms/:id/items {page_id}   add a page at the end
 *   DELETE /api/rooms/:id/items/:page       take a page out
 *   GET    /api/rooms/:id/activity          who looked at what, and for how long
 *
 * The visitor's side, on the site:
 *   GET  /r/:id          the room (or its gate)
 *   POST /r/:id/pin      {pin}            the PIN cookie
 *   POST /r/:id/send     {email}          a code by email
 *   POST /r/:id/verify   {email, code}    the email cookie
 *   POST /r/:id/beat     text/plain JSON  time on each item, for the owner
 *
 * Another owner's room, a deleted one and a missing one are all 404.
 */

type Ctx = Context<AppBindings>;
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SENT_MESSAGE = "If this email has access, we've sent a code. Check your inbox.";
const BAD_CODE = "That code isn't right or has expired. Check the email, or send a new code.";
const SLOW_DOWN = "Too many tries. Wait a few minutes and try again.";

// --- Input -------------------------------------------------------------------------

type RoomInput = {
  name?: string;
  access?: RoomAccess;
  pin?: string;
  people?: string[];
  allowDownload?: boolean;
  expiry?: { ttl: number } | { permanent: true };
  items?: string[];
  /** Lock the room's pages to rooms (true) or not (false): on create, the pages added; on change, every item. */
  roomOnly?: boolean;
};

const ROOM_FIELDS = ["name", "access", "pin", "emails", "domains", "allow_download", "ttl", "permanent", "items", "room_only"];

function parseRoomInput(body: Record<string, unknown>, creating: boolean): { ok: true; input: RoomInput } | { ok: false; error: string; field: string | null } {
  const fail = (error: string, field: string | null = null) => ({ ok: false as const, error, field });
  const unknown = Object.keys(body).filter((k) => !ROOM_FIELDS.includes(k));
  if (unknown.length > 0) return fail(`Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Rooms take ${ROOM_FIELDS.join(", ")}.`);
  const input: RoomInput = {};
  if (body.name !== undefined || creating) {
    const name = cleanRoomName(body.name, ROOM_NAME_MAX);
    if (name === null) return fail(`Give the room a name, 1 to ${ROOM_NAME_MAX} characters.`, "name");
    input.name = name;
  }
  if (body.access !== undefined) {
    if (body.access !== "public" && body.access !== "pin" && body.access !== "email" && body.access !== "people") return fail('access must be "public", "pin", "email" or "people"', "access");
    input.access = body.access;
  }
  if (body.pin !== undefined) {
    if (typeof body.pin !== "string" || body.pin.length < PIN_MIN || body.pin.length > PIN_MAX) return fail(`pin must be ${PIN_MIN} to ${PIN_MAX} characters`, "pin");
    input.pin = body.pin;
  }
  if (body.emails !== undefined || body.domains !== undefined) {
    const parsed = parseAccess({ mode: "people", emails: body.emails ?? [], domains: body.domains ?? [] });
    if (!parsed.ok) return fail(parsed.error.replace(/access\./g, ""), "emails");
    input.people = toEntries(parsed.access);
  }
  if (body.allow_download !== undefined) {
    if (typeof body.allow_download !== "boolean") return fail("allow_download must be true or false", "allow_download");
    input.allowDownload = body.allow_download;
  }
  if (body.permanent === true) input.expiry = { permanent: true };
  else if (body.permanent !== undefined && body.permanent !== false) return fail("permanent must be true or false", "permanent");
  if (body.ttl !== undefined && body.ttl !== null) {
    if (input.expiry !== undefined) return fail("Send ttl or permanent, not both.", "ttl");
    if (typeof body.ttl !== "number" || !Number.isInteger(body.ttl) || body.ttl < TTL_MIN || body.ttl > TTL_MAX) return fail(`ttl must be whole seconds from ${TTL_MIN} to ${TTL_MAX}`, "ttl");
    input.expiry = { ttl: body.ttl };
  }
  if (body.room_only !== undefined) {
    if (typeof body.room_only !== "boolean") return fail("room_only must be true or false", "room_only");
    input.roomOnly = body.room_only;
  }
  if (body.items !== undefined) {
    if (!Array.isArray(body.items) || body.items.length > 500 || !body.items.every((x) => typeof x === "string" && PAGE_ID.test(x))) return fail("items must be a list of page ids (at most 500)", "items");
    input.items = [...new Set(body.items as string[])];
  }
  return { ok: true, input };
}

async function jsonObject(c: Ctx, max = 64 * 1024): Promise<Record<string, unknown> | Response> {
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return apiError(c, 415, "unsupported_media_type", "Send JSON");
  try {
    const text = await c.req.text();
    if (text.length > max) return apiError(c, 413, "payload_too_large", "Request body too large");
    const body: unknown = JSON.parse(text);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Send a JSON object");
    return body as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_input", "Send a JSON object");
  }
}

// --- Output ------------------------------------------------------------------------

async function roomOut(c: Ctx, room: RoomRow, withPeople: boolean) {
  const now = Date.now();
  const [items, stored, people] = await Promise.all([
    roomItems(c.env.DB, room.id, room.ownerId, now),
    storedItems(c.env.DB, room.id),
    withPeople && room.access === "people" ? getRoomPeople(c.env.DB, room.id) : Promise.resolve([] as string[]),
  ]);
  const docs = await docPages(c.env.DB, items.map((i) => i.id));
  const origin = siteOrigin(c.env);
  return {
    id: room.id,
    name: room.name,
    url: roomUrl(origin, room.id),
    access: room.access,
    has_pin: room.pinHash !== null,
    allow_download: room.allowDownload,
    expires_at: room.expiresAt === null ? null : new Date(room.expiresAt).toISOString(),
    expired: roomExpired(room, now),
    created_at: new Date(room.createdAt).toISOString(),
    updated_at: new Date(room.updatedAt).toISOString(),
    items: items.map((i) => ({
      id: i.id, title: i.title, kind: docs.has(i.id) ? "pdf" : "page", pages: docs.get(i.id)?.pages ?? null, url: `${origin}/p/${i.id}`,
      own_access: i.ownAccess ?? "public", room_only: i.roomOnly === true, exposed: itemExposed(room, i),
    })),
    // Items anyone with their plain link can open without the room's rule: lock them to the room (room_only) or give them their own rule.
    exposed_items: items.filter((i) => itemExposed(room, i)).map((i) => i.id),
    // Pages that left the owner's account or were deleted since: still in the list, not shown to visitors.
    unavailable: stored.filter((id) => !items.some((i) => i.id === id)),
    ...(withPeople ? { people: room.access === "people" ? fromEntries(people) : { emails: [], domains: [] } } : {}),
  };
}

const unavailable = (c: Ctx, event: string, err: unknown) => {
  console.error({ event, error: String(err) });
  return apiError(c, 503, "unavailable", "Could not reach storage. Try again.");
};

/** The signed-in caller, or the 401. */
function caller(c: Ctx): { id: number } | Response {
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "sign_in_required", "Sign in to manage data rooms (aired login, an API key, or the dashboard).");
  return { id: user.id };
}

const roomNotFound = (c: Ctx) => apiError(c, 404, "not_found", "Room not found");

function planRefusal(c: Ctx, limit: "rooms" | "room_items" | "room_people", pro: boolean, message: string, max: number): Response {
  if (pro) return apiError(c, 409, "limit_reached", message, { limit: max });
  const { code, upgrade_url } = planLimitError(limit, siteOrigin(c.env), "rooms");
  return apiError(c, 402, code, message, { limit, upgrade_url });
}

/** Checks an access setup can work: a PIN for "pin", a list for "people", email for codes. Null when fine. */
function accessProblem(c: Ctx, access: RoomAccess, hasPin: boolean, people: number): Response | null {
  if (access === "pin" && !hasPin) return apiError(c, 400, "invalid_input", 'access "pin" needs a pin.', { field: "pin" });
  if (access === "people" && people === 0) return apiError(c, 400, "invalid_input", 'access "people" needs at least one email or domain.', { field: "emails" });
  if ((access === "email" || access === "people") && emailSenderFor(c.env) === null) {
    return apiError(c, 503, "email_unavailable", "Rooms that send codes need email, which isn't set up on this server yet.");
  }
  return null;
}

// --- The owner's API -----------------------------------------------------------------

export const roomsApi = new Hono<AppBindings>();
roomsApi.use("/rooms", rateLimit(TIERS.rooms));
roomsApi.use("/rooms/*", rateLimit(TIERS.rooms));
roomsApi.use("/pages/:id/room-only", rateLimit(TIERS.rooms));

roomsApi.get("/rooms", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  try {
    const now = Date.now();
    const [rooms, ent, visits] = await Promise.all([listRooms(c.env.DB, me.id), getEntitlements(c.env, me.id), roomVisitCounts(c.env.DB, me.id, now - 30 * 86_400_000)]);
    const origin = siteOrigin(c.env);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      rooms: rooms.map((r) => ({
        id: r.id, name: r.name, url: roomUrl(origin, r.id), access: r.access, allow_download: r.allowDownload, items: r.items,
        expires_at: r.expiresAt === null ? null : new Date(r.expiresAt).toISOString(), expired: roomExpired(r, now),
        created_at: new Date(r.createdAt).toISOString(), visits_30d: visits.get(r.id) ?? 0,
      })),
      limits: { rooms: ent.rooms.rooms, items: ent.rooms.items, people: ent.rooms.people },
      plan: ent.plan,
      upgrade_url: ent.plan === "pro" ? null : planLimitError("rooms", origin, "rooms").upgrade_url,
    });
  } catch (err) {
    return unavailable(c, "rooms_list_failed", err);
  }
});

roomsApi.post("/rooms", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const parsed = parseRoomInput(body, true);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, parsed.field !== null ? { field: parsed.field } : {});
  const input = parsed.input;
  const access: RoomAccess = input.access ?? (input.pin !== undefined ? "pin" : input.people !== undefined ? "people" : "public");
  if (input.pin !== undefined && access !== "pin") return apiError(c, 400, "invalid_input", 'A pin only goes with access "pin".', { field: "pin" });
  if (input.people !== undefined && access !== "people") return apiError(c, 400, "invalid_input", 'emails and domains only go with access "people".', { field: "emails" });
  const people = input.people ?? [];
  const problem = accessProblem(c, access, input.pin !== undefined, people.length);
  if (problem !== null) return problem;
  const ent = await getEntitlements(c.env, me.id);
  const pro = ent.plan === "pro";
  const items = input.items ?? [];
  if (items.length > ent.rooms.items) return planRefusal(c, "room_items", pro, `A room can hold ${ent.rooms.items} items on your plan.${pro ? "" : " Pro rooms hold up to 200."}`, ent.rooms.items);
  if (people.length > ent.rooms.people) return planRefusal(c, "room_people", pro, `A room's list can have ${ent.rooms.people} people and domains on your plan.`, ent.rooms.people);
  const now = Date.now();
  try {
    if ((await countRooms(c.env.DB, me.id)) >= ent.rooms.rooms) {
      return planRefusal(c, "rooms", pro, pro ? `You have ${ent.rooms.rooms} rooms, the most an account can keep. Delete one first.` : "Free accounts keep 1 data room. Pro keeps up to 100, with 200 items each.", ent.rooms.rooms);
    }
    const mine = await ownLivePages(c.env.DB, me.id, items, now);
    const missing = items.filter((id) => !mine.has(id));
    if (missing.length > 0) return apiError(c, 404, "page_not_found", `Not a live page in your account: ${missing.slice(0, 5).join(", ")}`, { field: "items" });
    const room: RoomRow = {
      id: newRoomId(), ownerId: me.id, name: input.name!, access, pinHash: input.pin !== undefined ? await hashPin(input.pin) : null,
      allowDownload: input.allowDownload === true, expiresAt: input.expiry !== undefined && "ttl" in input.expiry ? now + input.expiry.ttl * 1000 : null,
      gateV: 1, createdAt: now, updatedAt: now,
    };
    if (!(await createRoom(c.env.DB, room, items, people, ent.rooms.rooms))) {
      return planRefusal(c, "rooms", pro, "You've reached the most rooms your plan keeps.", ent.rooms.rooms);
    }
    // Pages put in a room that isn't public open only through it, unless the owner says otherwise.
    if (input.roomOnly ?? access !== "public") await setRoomOnly(c.env.DB, me.id, items, true, now);
    return c.json(await roomOut(c, room, true), 201);
  } catch (err) {
    return unavailable(c, "room_create_failed", err);
  }
});

roomsApi.get("/rooms/:id", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return roomNotFound(c);
  try {
    const room = await ownRoom(c.env.DB, id, me.id);
    if (room === null) return roomNotFound(c);
    c.header("Cache-Control", "private, no-store");
    return c.json(await roomOut(c, room, true));
  } catch (err) {
    return unavailable(c, "room_read_failed", err);
  }
});

roomsApi.patch("/rooms/:id", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return roomNotFound(c);
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const parsed = parseRoomInput(body, false);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, parsed.field !== null ? { field: parsed.field } : {});
  const input = parsed.input;
  if (Object.keys(input).length === 0) return apiError(c, 400, "invalid_input", `Nothing to change: send at least one of ${ROOM_FIELDS.join(", ")}.`);
  const now = Date.now();
  try {
    const room = await ownRoom(c.env.DB, id, me.id);
    if (room === null) return roomNotFound(c);
    const ent = await getEntitlements(c.env, me.id);
    const pro = ent.plan === "pro";
    const access = input.access ?? (input.pin !== undefined && room.access !== "pin" ? "pin" : input.people !== undefined && room.access !== "people" ? "people" : room.access);
    if (input.pin !== undefined && access !== "pin") return apiError(c, 400, "invalid_input", 'A pin only goes with access "pin".', { field: "pin" });
    if (input.people !== undefined && access !== "people") return apiError(c, 400, "invalid_input", 'emails and domains only go with access "people".', { field: "emails" });
    const people = input.people ?? (access === "people" ? await getRoomPeople(c.env.DB, id) : []);
    const hasPin = input.pin !== undefined || (access === "pin" && room.pinHash !== null);
    if (input.access !== undefined || input.pin !== undefined || input.people !== undefined) {
      const problem = accessProblem(c, access, hasPin, people.length);
      if (problem !== null) return problem;
    }
    if (input.people !== undefined && people.length > ent.rooms.people) return planRefusal(c, "room_people", pro, `A room's list can have ${ent.rooms.people} people and domains on your plan.`, ent.rooms.people);
    if (input.items !== undefined) {
      if (input.items.length > ent.rooms.items) return planRefusal(c, "room_items", pro, `A room can hold ${ent.rooms.items} items on your plan.${pro ? "" : " Pro rooms hold up to 200."}`, ent.rooms.items);
      const mine = await ownLivePages(c.env.DB, me.id, input.items, now);
      const missing = input.items.filter((p) => !mine.has(p));
      if (missing.length > 0) return apiError(c, 404, "page_not_found", `Not a live page in your account: ${missing.slice(0, 5).join(", ")}`, { field: "items" });
    }
    const change: RoomChange = {};
    if (input.name !== undefined) change.name = input.name;
    if (input.allowDownload !== undefined) change.allowDownload = input.allowDownload;
    if (input.expiry !== undefined) change.expiresAt = "ttl" in input.expiry ? now + input.expiry.ttl * 1000 : null;
    if (input.items !== undefined) change.items = input.items;
    if (access !== room.access) change.access = access;
    if (input.pin !== undefined) change.pinHash = await hashPin(input.pin);
    else if (access !== "pin" && room.pinHash !== null) change.pinHash = null;
    if (access === "people" && input.people !== undefined) change.people = input.people;
    else if (access !== "people" && room.access === "people") change.people = [];
    // Who may come in changed: every cookie and token from before stops working.
    change.bumpGate = change.access !== undefined || change.pinHash !== undefined || change.people !== undefined;
    const before = await storedItems(c.env.DB, id);
    if (!(await updateRoom(c.env.DB, id, me.id, change, now))) return roomNotFound(c);
    const after = input.items ?? before;
    if (input.roomOnly !== undefined) await setRoomOnly(c.env.DB, me.id, after, input.roomOnly, now);
    // A public room made private locks every item, as making it private would; otherwise only the new ones.
    else if (access !== "public") await setRoomOnly(c.env.DB, me.id, room.access === "public" ? after : after.filter((p) => !before.includes(p)), true, now);
    const fresh = await ownRoom(c.env.DB, id, me.id);
    if (fresh === null) return roomNotFound(c);
    const removed = before.filter((p) => !after.includes(p));
    if (change.bumpGate || change.expiresAt !== undefined || input.items !== undefined || input.roomOnly !== undefined) gateChanged(c.env, [...before, ...after], (w) => c.executionCtx.waitUntil(w));
    return c.json({ ...(await roomOut(c, fresh, true)), locked_outside_rooms: await lockedOutsideRooms(c.env.DB, me.id, removed, now) });
  } catch (err) {
    return unavailable(c, "room_update_failed", err);
  }
});

roomsApi.delete("/rooms/:id", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return roomNotFound(c);
  try {
    const now = Date.now();
    const items = await storedItems(c.env.DB, id);
    if (!(await deleteRoom(c.env.DB, id, me.id, now, roomCodeSubject(id)))) return roomNotFound(c);
    gateChanged(c.env, items, (w) => c.executionCtx.waitUntil(w));
    // Pages locked to rooms stay locked: deleting a room never opens its pages up.
    return c.json({ ok: true, id, locked_outside_rooms: await lockedOutsideRooms(c.env.DB, me.id, items, now) });
  } catch (err) {
    return unavailable(c, "room_delete_failed", err);
  }
});

roomsApi.post("/rooms/:id/items", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return roomNotFound(c);
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const pageId = body.page_id;
  if (typeof pageId !== "string" || !PAGE_ID.test(pageId)) return apiError(c, 400, "invalid_input", "page_id is a page id", { field: "page_id" });
  const now = Date.now();
  try {
    const room = await ownRoom(c.env.DB, id, me.id);
    if (room === null) return roomNotFound(c);
    if (!(await ownLivePages(c.env.DB, me.id, [pageId], now)).has(pageId)) return apiError(c, 404, "page_not_found", "Not a live page in your account.", { field: "page_id" });
    if (body.room_only !== undefined && typeof body.room_only !== "boolean") return apiError(c, 400, "invalid_input", "room_only must be true or false", { field: "room_only" });
    const items = await storedItems(c.env.DB, id);
    if (!items.includes(pageId)) {
      const ent = await getEntitlements(c.env, me.id);
      if (items.length >= ent.rooms.items) return planRefusal(c, "room_items", ent.plan === "pro", `A room can hold ${ent.rooms.items} items on your plan.${ent.plan === "pro" ? "" : " Pro rooms hold up to 200."}`, ent.rooms.items);
      if (!(await updateRoom(c.env.DB, id, me.id, { items: [...items, pageId] }, now))) return roomNotFound(c);
      if (typeof body.room_only === "boolean" ? body.room_only : room.access !== "public") await setRoomOnly(c.env.DB, me.id, [pageId], true, now);
    } else if (typeof body.room_only === "boolean") {
      await setRoomOnly(c.env.DB, me.id, [pageId], body.room_only, now);
    }
    return c.json(await roomOut(c, room, true));
  } catch (err) {
    return unavailable(c, "room_item_add_failed", err);
  }
});

roomsApi.delete("/rooms/:id/items/:page", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  const pageId = c.req.param("page");
  if (!ROOM_ID.test(id) || !PAGE_ID.test(pageId)) return roomNotFound(c);
  try {
    const room = await ownRoom(c.env.DB, id, me.id);
    if (room === null) return roomNotFound(c);
    const items = await storedItems(c.env.DB, id);
    if (!items.includes(pageId)) return apiError(c, 404, "not_found", "That page isn't in this room.");
    const now = Date.now();
    if (!(await updateRoom(c.env.DB, id, me.id, { items: items.filter((p) => p !== pageId) }, now))) return roomNotFound(c);
    gateChanged(c.env, [pageId], (w) => c.executionCtx.waitUntil(w));
    return c.json({ ...(await roomOut(c, room, true)), locked_outside_rooms: await lockedOutsideRooms(c.env.DB, me.id, [pageId], now) });
  } catch (err) {
    return unavailable(c, "room_item_remove_failed", err);
  }
});

// PATCH /api/rooms/:id/items/:page {room_only} — lock one item to rooms, or let it open by its own rule.
roomsApi.patch("/rooms/:id/items/:page", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  const pageId = c.req.param("page");
  if (!ROOM_ID.test(id) || !PAGE_ID.test(pageId)) return roomNotFound(c);
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  if (typeof body.room_only !== "boolean") return apiError(c, 400, "invalid_input", "room_only must be true or false", { field: "room_only" });
  try {
    const room = await ownRoom(c.env.DB, id, me.id);
    if (room === null) return roomNotFound(c);
    if (!(await storedItems(c.env.DB, id)).includes(pageId)) return apiError(c, 404, "not_found", "That page isn't in this room.");
    await setRoomOnly(c.env.DB, me.id, [pageId], body.room_only, Date.now());
    gateChanged(c.env, [pageId], (w) => c.executionCtx.waitUntil(w));
    return c.json(await roomOut(c, room, true));
  } catch (err) {
    return unavailable(c, "room_item_lock_failed", err);
  }
});

// PUT /api/pages/:id/room-only {on} — any of your pages: open only through your rooms, or by its own rule again
// (the way back for a page that left every room still locked).
roomsApi.put("/pages/:id/room-only", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const pageId = c.req.param("id");
  if (!PAGE_ID.test(pageId)) return apiError(c, 404, "not_found", "Page not found");
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  if (typeof body.on !== "boolean") return apiError(c, 400, "invalid_input", "on must be true or false", { field: "on" });
  try {
    const now = Date.now();
    if (!(await ownLivePages(c.env.DB, me.id, [pageId], now)).has(pageId)) return apiError(c, 404, "not_found", "Page not found");
    await setRoomOnly(c.env.DB, me.id, [pageId], body.on, now);
    gateChanged(c.env, [pageId], (w) => c.executionCtx.waitUntil(w));
    return c.json({ id: pageId, room_only: body.on });
  } catch (err) {
    return unavailable(c, "room_only_set_failed", err);
  }
});

roomsApi.get("/rooms/:id/activity", async (c) => {
  const me = caller(c);
  if (me instanceof Response) return me;
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return roomNotFound(c);
  const d = c.req.query("days");
  const days = d === undefined ? 30 : Number(d);
  if (![7, 30, 90].includes(days)) return apiError(c, 400, "invalid_input", "days must be 7, 30 or 90", { field: "days" });
  try {
    const room = await ownRoom(c.env.DB, id, me.id);
    if (room === null) return roomNotFound(c);
    const now = Date.now();
    const [rows, items] = await Promise.all([activityRows(c.env.DB, id, me.id, now - Math.min(days, ROOM_VIEWS_KEEP_DAYS) * 86_400_000), roomItems(c.env.DB, id, me.id, now)]);
    c.header("Cache-Control", "private, no-store");
    return c.json({ id, name: room.name, ...buildActivity(days, rows, items) });
  } catch (err) {
    return unavailable(c, "room_activity_failed", err);
  }
});

// --- The visitor's side ------------------------------------------------------------------

export const roomsSite = new Hono<AppBindings>();

const page = (status: number, html: string, nonce = newNonce(), pagesOrigin: string | null = null) => new Response(html, { status, headers: roomHeaders(nonce, pagesOrigin) });

/** Who the visitor is to this room, or the gate to show. The owner is always let in, and named as the owner. */
async function roomVisitor(c: Ctx, room: RoomRow, gate: string, nowSec: number): Promise<{ owner: boolean; email: string | null } | "gate" | Response> {
  const user = c.get("user");
  if (user !== null && user !== undefined && user.id === room.ownerId) return { owner: true, email: null };
  if (room.access === "public") return { owner: false, email: null };
  if (room.access === "pin") {
    return (await verifyRoomPinCookie(c.env.SESSION_SECRET, room.id, gate, getCookie(c, roomPinCookie(room.id)), nowSec)) ? { owner: false, email: null } : "gate";
  }
  const email = await verifyRoomEmailCookie(c.env.SESSION_SECRET, room.id, gate, getCookie(c, roomEmailCookie(room.id)), nowSec);
  if (email === null) return "gate";
  if (room.access === "people") {
    let entries: string[];
    try {
      entries = await getRoomPeople(c.env.DB, room.id);
    } catch {
      return page(503, roomMessagePage("Try again in a minute", "This room can't be opened right now."));
    }
    // The list as it is now: someone taken off it is out, cookie or not.
    if (!onList(email, entries)) return "gate";
  }
  return { owner: false, email };
}

roomsSite.get("/r/:id", async (c) => {
  const id = c.req.param("id");
  if (!ROOM_ID.test(id) || !usableSecret(c.env.SESSION_SECRET)) return page(404, roomMessagePage("Room not found", "This link doesn't open anything. Check it with the person who sent it."));
  // A light per-network flood guard: each room page signs a link per item.
  if (c.env.SLIDE_BURST !== undefined && !(await underBurstLimit(c.env.SLIDE_BURST, `roomview:${await netOf(c)}`))) {
    return page(429, roomMessagePage("Slow down", "Too many requests. Wait a minute and try again."));
  }
  const now = Date.now();
  let room: RoomRow | null;
  try {
    room = await getRoom(c.env.DB, id);
  } catch (err) {
    console.error({ event: "room_open_failed", id, error: String(err) });
    return page(503, roomMessagePage("Try again in a minute", "This room can't be opened right now."));
  }
  if (room === null) return page(404, roomMessagePage("Room not found", "This link doesn't open anything. Check it with the person who sent it."));
  if (roomExpired(room, now)) return page(410, roomMessagePage("This room has expired", "Ask the person who shared it for a new link."));
  const gate = await roomGate(c.env.SESSION_SECRET, room);
  const nowSec = Math.floor(now / 1000);
  const who = await roomVisitor(c, room, gate, nowSec);
  if (who instanceof Response) return who;
  if (who === "gate") {
    const nonce = newNonce();
    return page(200, roomGatePage({ id: room.id, mode: room.access === "pin" ? "pin" : room.access === "people" ? "people" : "email", nonce }), nonce);
  }
  let items;
  let docs;
  try {
    items = await roomItems(c.env.DB, room.id, room.ownerId, now);
    docs = await docPages(c.env.DB, items.map((i) => i.id));
  } catch (err) {
    console.error({ event: "room_items_failed", id, error: String(err) });
    return page(503, roomMessagePage("Try again in a minute", "This room can't be opened right now."));
  }
  const origin = siteOrigin(c.env);
  // Items are framed from where pages are served: the pages origin when it's on (lib/pages-origin.ts).
  const pages = pagesOriginConfig(c.env)?.origin ?? null;
  const expSec = nowSec + ROOM_TOKEN_SECONDS;
  const shell: ShellItem[] = await Promise.all(
    items.map(async (i) => ({
      id: i.id,
      title: i.title ?? "Untitled",
      kind: docs.has(i.id) ? ("pdf" as const) : ("page" as const),
      url: itemUrl(pages ?? origin, i.id, await mintItemGrant(c.env.SESSION_SECRET, { roomId: room.id, pageId: i.id, expSec, gate, email: who.email, download: room.allowDownload })),
    })),
  );
  // Activity is recorded for real visitors: not the owner, not a bot or link preview.
  const beat = who.owner || isBotAgent(c.req.header("User-Agent"))
    ? null
    : { url: `${origin}/r/${room.id}/beat`, token: await mintBeatToken(c.env.SESSION_SECRET, { roomId: room.id, loadId: newRoomLoadId(), email: who.email, expSec, gate }) };
  const nonce = newNonce();
  return page(200, roomShellPage({ name: room.name, items: shell, nonce, beat, ownerView: who.owner }), nonce, pages);
});

async function liveRoomFor(c: Ctx, id: string): Promise<RoomRow | null> {
  if (!ROOM_ID.test(id)) return null;
  const room = await getRoom(c.env.DB, id);
  return room === null || roomExpired(room, Date.now()) ? null : room;
}

const netOf = (c: Ctx) => networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");

roomsSite.post("/r/:id/pin", async (c) => {
  const id = c.req.param("id");
  const body = await jsonObject(c, 2048);
  if (body instanceof Response) return body;
  if (typeof body.pin !== "string" || body.pin.length === 0 || body.pin.length > 200) return apiError(c, 400, "invalid_input", "Enter the PIN.");
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "Try again later.");
  const net = await netOf(c);
  if (!(await underBurstLimit(c.env.PIN_GUESS, `room:${id}:${net}`)) || !(await underBurstLimit(c.env.PIN_GUESS_PAGE, `room:${id}`))) {
    return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute and try again.");
  }
  let room: RoomRow | null;
  try {
    room = await liveRoomFor(c, id);
  } catch {
    return apiError(c, 503, "unavailable", "Try again in a minute.");
  }
  // A room without a PIN answers like a wrong PIN: nothing here says what kind of room an id is.
  if (room === null || room.access !== "pin" || room.pinHash === null) return apiError(c, 403, "wrong_pin", "That PIN isn't right.");
  let reserved = false;
  try {
    if (!(await reservePinAttempt(c.env.DB, roomCodeSubject(id), Date.now()))) return apiError(c, 429, "rate_limited", "Too many wrong PINs for this room. Try again in 15 minutes.");
    reserved = true;
  } catch (err) {
    console.error({ event: "room_pin_reserve_failed", id, error: String(err) });
  }
  const check = await verifyPin(body.pin, room.pinHash);
  if (!check.ok) return apiError(c, 403, "wrong_pin", "That PIN isn't right.");
  if (reserved) c.executionCtx.waitUntil(releasePinAttempt(c.env.DB, roomCodeSubject(id)).catch(() => {}));
  const gate = await roomGate(c.env.SESSION_SECRET, room);
  const exp = Math.floor(Date.now() / 1000) + ROOM_COOKIE_SECONDS;
  c.header("Set-Cookie", `${roomPinCookie(id)}=${await roomPinCookieValue(c.env.SESSION_SECRET, id, gate, exp)}; Path=/r/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=${ROOM_COOKIE_SECONDS}`);
  c.header("Cache-Control", "no-store");
  return c.json({ ok: true });
});

roomsSite.post("/r/:id/send", async (c) => {
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return apiError(c, 404, "not_found", "Room not found");
  const body = await jsonObject(c, 2048);
  if (body instanceof Response) return body;
  const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
  if (!isEmail(email)) return apiError(c, 400, "invalid_input", "Enter a valid email address.", { field: "email" });
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "Codes can't be sent right now. Try again later.");
  const now = Date.now();
  const key = await emailKey(c.env.SESSION_SECRET, email);
  const net = await netOf(c);
  const L = ACCESS_RATE_LIMITS;
  try {
    for (const [bucket, limit] of [[`racc:pe:${id}:${key}`, L.pageEmail], [`acc:ip:${net}`, L.ip], [`racc:p:${id}`, L.page]] as const) {
      if (!(await takeDurableSlot(c.env.DB, bucket, limit, now))) return apiError(c, 429, "rate_limited", SLOW_DOWN);
    }
  } catch (err) {
    console.error({ event: "room_send_limit_failed", id, error: String(err) });
    return apiError(c, 503, "unavailable", "Codes can't be sent right now. Try again in a minute.");
  }
  // Whether this address may come in is decided after the answer, so the answer and its timing say nothing.
  c.executionCtx.waitUntil(sendRoomCode(c, id, email, key, now).catch((err) => console.error({ event: "room_code_send_failed", id, error: String(err) })));
  return c.json({ ok: true, message: SENT_MESSAGE });
});

async function sendRoomCode(c: Ctx, id: string, email: string, key: string, now: number): Promise<void> {
  const room = await liveRoomFor(c, id);
  if (room === null || (room.access !== "email" && room.access !== "people")) return;
  if (room.access === "people" && !onList(email, await getRoomPeople(c.env.DB, id))) return;
  const sender = emailSenderFor(c.env);
  if (sender === null) return;
  if (!(await takeDurableSlot(c.env.DB, `acc:e:${key}`, ACCESS_RATE_LIMITS.email, now))) return;
  // The owner's daily budget of codes, shared with their pages' codes.
  const ent = await getEntitlements(c.env, room.ownerId);
  if (!(await takeDurableSlot(c.env.DB, `acc:o:${room.ownerId}`, { limit: ent.access.sendsPerDay, windowSeconds: 86_400 }, now))) return;
  const code = newCode();
  const subject = roomCodeSubject(id);
  await putCode(c.env.DB, subject, key, await codeHash(c.env.SESSION_SECRET, subject, key, code), now + CODE_TTL_MS, now);
  await sender.send(accessCodeEmail({ to: email, code, pageUrl: roomUrl(siteOrigin(c.env), id), minutes: Math.round(CODE_TTL_MS / 60_000) }));
}

roomsSite.post("/r/:id/verify", async (c) => {
  const id = c.req.param("id");
  if (!ROOM_ID.test(id)) return apiError(c, 404, "not_found", "Room not found");
  const body = await jsonObject(c, 2048);
  if (body instanceof Response) return body;
  const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
  const code = cleanCode(body.code);
  if (!isEmail(email) || code === null) return apiError(c, 400, "invalid_code", BAD_CODE);
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "Codes can't be checked right now. Try again later.");
  const now = Date.now();
  const net = await netOf(c);
  if (!(await underBurstLimit(c.env.PIN_GUESS, `racc:${id}:${net}`))) return apiError(c, 429, "rate_limited", SLOW_DOWN);
  const failures = `racc:vf:${id}`;
  const subject = roomCodeSubject(id);
  let room: RoomRow | null = null;
  let allowed = false;
  try {
    if (!(await takeDurableSlot(c.env.DB, `racc:vi:${id}:${net}`, ACCESS_RATE_LIMITS.verifyIp, now))) return apiError(c, 429, "rate_limited", SLOW_DOWN);
    if ((await durableUsed(c.env.DB, failures, now)) >= ACCESS_RATE_LIMITS.verifyFailures.limit) return apiError(c, 429, "rate_limited", "Too many wrong codes have been tried on this room today. Try again tomorrow.");
    room = await liveRoomFor(c, id);
    const key = await emailKey(c.env.SESSION_SECRET, email);
    const result = room === null || (room.access !== "email" && room.access !== "people") ? "none" : await useCode(c.env.DB, subject, key, await codeHash(c.env.SESSION_SECRET, subject, key, code), now, CODE_MAX_ATTEMPTS);
    if (result === "ok") allowed = room!.access === "email" || onList(email, await getRoomPeople(c.env.DB, id));
    else if (result === "wrong") c.executionCtx.waitUntil(takeDurableSlot(c.env.DB, failures, ACCESS_RATE_LIMITS.verifyFailures, now).catch(() => {}));
  } catch (err) {
    console.error({ event: "room_verify_failed", id, error: String(err) });
    return apiError(c, 503, "unavailable", "Codes can't be checked right now. Try again in a minute.");
  }
  if (!allowed || room === null) return apiError(c, 400, "invalid_code", BAD_CODE);
  const gate = await roomGate(c.env.SESSION_SECRET, room);
  const exp = Math.floor(now / 1000) + ROOM_COOKIE_SECONDS;
  c.header("Set-Cookie", `${roomEmailCookie(id)}=${await roomEmailCookieValue(c.env.SESSION_SECRET, id, gate, email, exp)}; Path=/r/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=${ROOM_COOKIE_SECONDS}`);
  c.header("Cache-Control", "no-store");
  return c.json({ ok: true });
});

const BEAT_MAX = 16 * 1024;
const CLOCK_SLACK_MS = 10_000;

roomsSite.post("/r/:id/beat", async (c) => {
  const id = c.req.param("id");
  if (!ROOM_ID.test(id) || !usableSecret(c.env.SESSION_SECRET)) return c.json({ error: "Room not found", code: "not_found" }, 404);
  const network = await keyedHash(c.env.SESSION_SECRET, "net", visitorNetwork(c.req.header("CF-Connecting-IP") ?? "unknown"));
  if (c.env.SLIDE_BURST !== undefined && !(await underBurstLimit(c.env.SLIDE_BURST, `room:${network}`))) return c.json({ error: "Too many requests", code: "rate_limited" }, 429);
  if (Number(c.req.header("Content-Length") ?? "0") > BEAT_MAX) return c.json({ error: "Too large", code: "too_large" }, 413);
  let body: Record<string, unknown>;
  try {
    const text = await c.req.text();
    if (text.length > BEAT_MAX) return c.json({ error: "Too large", code: "too_large" }, 413);
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: "Send a JSON object.", code: "invalid_input" }, 400);
  }
  const now = Date.now();
  const token = await verifyBeatToken(c.env.SESSION_SECRET, id, body.token, Math.floor(now / 1000));
  if (token === null) return c.json({ error: "This room's token isn't valid. Reload it.", code: "invalid_token" }, 403);
  if (isBotAgent(c.req.header("User-Agent"))) return c.body(null, 204);
  try {
    const room = await liveRoomFor(c, id);
    if (room === null) return c.json({ error: "This room is gone.", code: "gone" }, 410);
    if ((await roomGate(c.env.SESSION_SECRET, room)) !== token.gate) return c.json({ error: "This room's access changed. Reload it.", code: "gate_changed" }, 403);
    const items = await roomItems(c.env.DB, id, room.ownerId, now);
    // No item can claim more time than has passed since the room was served (plus a little slack).
    const sinceServed = now - (token.exp - ROOM_TOKEN_SECONDS) * 1000;
    const parsed = parseBeatItems(body.items, new Set(items.map((i) => i.id)), Math.min(ROOM_MAX_ITEM_MS, sinceServed + CLOCK_SLACK_MS));
    if (parsed === null) return c.json({ error: "items must map page ids to milliseconds.", code: "invalid_input" }, 422);
    if (parsed.size === 0) return c.body(null, 204);
    // At most ROOM_BEATS_PER_LOAD beacons per room load, counted here (the page's own cap is only a courtesy).
    if (!(await takeDurableSlot(c.env.DB, `room:b:${id}:${token.loadId}`, { limit: ROOM_BEATS_PER_LOAD, windowSeconds: ROOM_TOKEN_SECONDS }, now))) return c.body(null, 204);
    if (!(await loadSeen(c.env.DB, id, token.loadId))) {
      // A new visit takes from the room's daily budgets: one network can't fill a room's report.
      const day = { windowSeconds: 86_400 };
      if (!(await takeDurableSlot(c.env.DB, `room:n:${id}:${network}`, { limit: ROOM_LOADS_PER_NETWORK_DAY, ...day }, now))) return c.body(null, 204);
      if (!(await takeDurableSlot(c.env.DB, `room:p:${id}`, { limit: ROOM_LOADS_PER_DAY, ...day }, now))) return c.body(null, 204);
    }
    await recordBeat(c.env.DB, { roomId: id, loadId: token.loadId, ownerId: room.ownerId, visitor: token.email === null ? "" : `e:${token.email}`, items: parsed }, now);
  } catch (err) {
    console.error({ event: "room_beat_failed", id, error: String(err) });
    return c.json({ error: "Couldn't count that right now.", code: "unavailable" }, 503);
  }
  return c.body(null, 204);
});

// --- For the viewer ------------------------------------------------------------------------

export type RoomVisit = { roomId: string; gate: string; email: string | null; download: boolean };

/**
 * For routes/viewer.ts: a page opened through a room (?rk=). The link must
 * be signed for this page, the page still in that room, the room live and
 * its gate unchanged, and the page the room owner's. Null otherwise, and the
 * page is then served exactly as without a room: a room link never opens
 * more than the page's own link does. Called after the page's own PIN and
 * list checks.
 */
export async function roomVisitFor(c: Ctx, pageId: string, pageOwnerId: number | null): Promise<RoomVisit | null> {
  const rk = new URL(c.req.url).searchParams.get("rk");
  if (rk === null || pageOwnerId === null || !usableSecret(c.env.SESSION_SECRET)) return null;
  const now = Date.now();
  const grant = await verifyItemGrant(c.env.SESSION_SECRET, pageId, rk, Math.floor(now / 1000));
  if (grant === null) return null;
  const room = await itemOpensThrough(c.env.DB, grant.roomId, pageId, now);
  if (room === null || room.ownerId !== pageOwnerId) return null;
  if ((await roomGate(c.env.SESSION_SECRET, room)) !== grant.gate) return null;
  return { roomId: room.id, gate: grant.gate, email: grant.email, download: grant.download && room.allowDownload };
}

/**
 * For routes/site-serve.ts: a room-locked site's page opened under a grant
 * minted through this room (lib/site-grant.ts), the site's relative links
 * having dropped the ?rk= link. The same checks as roomVisitFor bar the
 * link itself, which the grant stood for: the room is live and still holds
 * the page, and the page is the room owner's. The grant names nobody, so the
 * visit has no email.
 */
export async function roomVisitThrough(c: Ctx, roomId: string, pageId: string, pageOwnerId: number | null, download: boolean): Promise<RoomVisit | null> {
  if (pageOwnerId === null || !usableSecret(c.env.SESSION_SECRET)) return null;
  const room = await itemOpensThrough(c.env.DB, roomId, pageId, Date.now());
  if (room === null || room.ownerId !== pageOwnerId) return null;
  return { roomId: room.id, gate: await roomGate(c.env.SESSION_SECRET, room), email: null, download: download && room.allowDownload };
}

/** For the viewer and the download routes: what rooms ask of this page (lib/rooms-store.ts roomRules). */
export async function roomRulesFor(c: Ctx, pageId: string): Promise<RoomRules> {
  return roomRules(c.env.DB, pageId, Date.now());
}

/**
 * For the document file route: whether a room named in a file link still holds
 * the page, live, with the same gate, and (for a download) still allows downloads.
 */
export async function roomStillOpens(c: Ctx, roomId: string, pageId: string, gate: string, download = false): Promise<boolean> {
  const room = await itemOpensThrough(c.env.DB, roomId, pageId, Date.now());
  if (room === null || (download && !room.allowDownload)) return false;
  return (await roomGate(c.env.SESSION_SECRET, room)) === gate;
}
