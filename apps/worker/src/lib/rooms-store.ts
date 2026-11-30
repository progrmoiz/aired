/**
 * D1 for data rooms (migrations/0039_docs_rooms.sql): rooms, their items and
 * lists, and what each visit looked at. No imports beyond types, so tests run
 * the real SQL over node:sqlite.
 *
 * Every read that can open something checks it as it is now: a room that is
 * deleted or past its expiry is no room, and an item is only an item while
 * its page is live and belongs to the room's owner.
 */

import type { RoomAccess, RoomViewRow, RoomItemInfo } from "./rooms.ts";

export type RoomRow = {
  id: string;
  ownerId: number;
  name: string;
  access: RoomAccess;
  pinHash: string | null;
  allowDownload: boolean;
  expiresAt: number | null;
  gateV: number;
  createdAt: number;
  updatedAt: number;
};

type Raw = { id: string; owner_id: number; name: string; access: string; pin_hash: string | null; allow_download: number; expires_at: number | null; gate_v: number; created_at: number; updated_at: number; deleted_at: number | null };

function fromRaw(r: Raw): RoomRow {
  const access = r.access === "pin" || r.access === "email" || r.access === "people" ? r.access : "public";
  return { id: r.id, ownerId: r.owner_id, name: r.name, access, pinHash: r.pin_hash, allowDownload: r.allow_download === 1, expiresAt: r.expires_at, gateV: r.gate_v, createdAt: r.created_at, updatedAt: r.updated_at };
}

/** A room that isn't deleted (expired ones included: the caller says "expired"). */
export async function getRoom(db: D1Database, id: string): Promise<RoomRow | null> {
  const r = await db.prepare("SELECT * FROM rooms WHERE id = ? AND deleted_at IS NULL").bind(id).first<Raw>();
  return r === null ? null : fromRaw(r);
}

export const roomExpired = (room: RoomRow, now: number): boolean => room.expiresAt !== null && room.expiresAt <= now;

/** The owner's room, or null (another owner's, deleted or missing all look the same). */
export async function ownRoom(db: D1Database, id: string, ownerId: number): Promise<RoomRow | null> {
  const r = await getRoom(db, id);
  return r !== null && r.ownerId === ownerId ? r : null;
}

export type RoomListItem = RoomRow & { items: number };

export async function listRooms(db: D1Database, ownerId: number): Promise<RoomListItem[]> {
  const res = await db
    .prepare(
      `SELECT r.*, (SELECT COUNT(*) FROM room_items i WHERE i.room_id = r.id) AS items
       FROM rooms r WHERE r.owner_id = ? AND r.deleted_at IS NULL ORDER BY r.created_at DESC LIMIT 500`,
    )
    .bind(ownerId)
    .all<Raw & { items: number }>();
  return (res.results ?? []).map((r) => ({ ...fromRaw(r), items: r.items }));
}

export async function countRooms(db: D1Database, ownerId: number): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM rooms WHERE owner_id = ? AND deleted_at IS NULL").bind(ownerId).first<{ n: number }>();
  return r?.n ?? 0;
}

function itemInserts(db: D1Database, roomId: string, pageIds: readonly string[], now: number): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < pageIds.length; i += 20) {
    const chunk = pageIds.slice(i, i + 20);
    out.push(
      db
        .prepare(`INSERT OR IGNORE INTO room_items (room_id, page_id, position, added_at) VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")}`)
        .bind(...chunk.flatMap((p, j) => [roomId, p, i + j, now])),
    );
  }
  return out;
}

function peopleInserts(db: D1Database, roomId: string, entries: readonly string[], now: number): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  for (let i = 0; i < entries.length; i += 30) {
    const chunk = entries.slice(i, i + 30);
    out.push(db.prepare(`INSERT OR IGNORE INTO room_people (room_id, entry, created_at) VALUES ${chunk.map(() => "(?, ?, ?)").join(", ")}`).bind(...chunk.flatMap((e) => [roomId, e, now])));
  }
  return out;
}

/**
 * A new room, only while the owner has fewer than `maxRooms` (counted in the
 * same statement, so two creates at once can't both pass the limit), then
 * its items and list. False when the limit was reached. If the items can't
 * be written the room goes again and the error is thrown.
 */
export async function createRoom(db: D1Database, room: RoomRow, pageIds: readonly string[], people: readonly string[], maxRooms: number): Promise<boolean> {
  const inserted = await db
    .prepare(
      `INSERT INTO rooms (id, owner_id, name, access, pin_hash, allow_download, expires_at, gate_v, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ? WHERE (SELECT COUNT(*) FROM rooms WHERE owner_id = ? AND deleted_at IS NULL) < ?`,
    )
    .bind(room.id, room.ownerId, room.name, room.access, room.pinHash, room.allowDownload ? 1 : 0, room.expiresAt, room.createdAt, room.updatedAt, room.ownerId, maxRooms)
    .run();
  if ((inserted.meta?.changes ?? 0) !== 1) return false;
  const rest = [...itemInserts(db, room.id, pageIds, room.createdAt), ...peopleInserts(db, room.id, people, room.createdAt)];
  if (rest.length === 0) return true;
  try {
    await db.batch(rest);
  } catch (err) {
    await db.batch([db.prepare("DELETE FROM room_items WHERE room_id = ?").bind(room.id), db.prepare("DELETE FROM room_people WHERE room_id = ?").bind(room.id), db.prepare("DELETE FROM rooms WHERE id = ?").bind(room.id)]).catch(() => {});
    throw err;
  }
  return true;
}

export type RoomChange = {
  name?: string;
  access?: RoomAccess;
  pinHash?: string | null;
  allowDownload?: boolean;
  expiresAt?: number | null;
  /** The full ordered list of items, replacing the old one. */
  items?: readonly string[];
  /** The full list for 'people', replacing the old one. */
  people?: readonly string[];
  /** Bump gate_v: the mode, PIN or list changed, so every cookie and token from before stops working. */
  bumpGate?: boolean;
};

/**
 * Apply a change to the owner's room. The item and people lists go first
 * (one batch each way, so a visitor never sees half of an old list), then
 * the room row with its new gate: a list that shrank is checked on every
 * visit anyway, so nobody taken off gets in between the two. The caller has
 * checked the room is the owner's. False when the room is gone.
 */
export async function updateRoom(db: D1Database, id: string, ownerId: number, change: RoomChange, now: number): Promise<boolean> {
  const lists: D1PreparedStatement[] = [];
  const mine = "EXISTS (SELECT 1 FROM rooms WHERE id = ? AND owner_id = ? AND deleted_at IS NULL)";
  if (change.items !== undefined) {
    lists.push(db.prepare(`DELETE FROM room_items WHERE room_id = ? AND ${mine}`).bind(id, id, ownerId));
    lists.push(...itemInserts(db, id, change.items, now));
  }
  if (change.people !== undefined) {
    lists.push(db.prepare(`DELETE FROM room_people WHERE room_id = ? AND ${mine}`).bind(id, id, ownerId));
    lists.push(...peopleInserts(db, id, change.people, now));
  }
  if (lists.length > 0) await db.batch(lists);
  const sets: string[] = ["updated_at = ?"];
  const args: unknown[] = [now];
  if (change.name !== undefined) { sets.push("name = ?"); args.push(change.name); }
  if (change.access !== undefined) { sets.push("access = ?"); args.push(change.access); }
  if (change.pinHash !== undefined) { sets.push("pin_hash = ?"); args.push(change.pinHash); }
  if (change.allowDownload !== undefined) { sets.push("allow_download = ?"); args.push(change.allowDownload ? 1 : 0); }
  if (change.expiresAt !== undefined) { sets.push("expires_at = ?"); args.push(change.expiresAt); }
  if (change.bumpGate === true) sets.push("gate_v = gate_v + 1");
  const r = await db.prepare(`UPDATE rooms SET ${sets.join(", ")} WHERE id = ? AND owner_id = ? AND deleted_at IS NULL`).bind(...args, id, ownerId).run();
  return (r.meta?.changes ?? 0) === 1;
}

/** The room's item ids in order, as stored (whatever state their pages are in). */
export async function storedItems(db: D1Database, roomId: string): Promise<string[]> {
  const res = await db.prepare("SELECT page_id FROM room_items WHERE room_id = ? ORDER BY position, added_at").bind(roomId).all<{ page_id: string }>();
  return (res.results ?? []).map((r) => r.page_id);
}

/** The items a visitor can see: pages still live and still the room owner's, in order, with each page's own rule. */
export async function roomItems(db: D1Database, roomId: string, ownerId: number, now: number): Promise<RoomItemInfo[]> {
  const res = await db
    .prepare(
      `SELECT i.page_id AS id, p.title AS title, i.position AS position, p.pin AS pin, p.access AS access,
              (SELECT 1 FROM page_room_only o WHERE o.page_id = p.id) AS room_only
       FROM room_items i JOIN pages p ON p.id = i.page_id
       WHERE i.room_id = ? AND p.owner_id = ? AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)
       ORDER BY i.position, i.added_at LIMIT 500`,
    )
    .bind(roomId, ownerId, now)
    .all<{ id: string; title: string | null; position: number; pin: string | null; access: string | null; room_only: number | null }>();
  return (res.results ?? []).map((r) => ({
    id: r.id, title: r.title, position: r.position,
    ownAccess: r.access === "people" ? ("people" as const) : r.pin !== null ? ("pin" as const) : ("public" as const),
    roomOnly: r.room_only === 1,
  }));
}

/** Lock pages to their rooms (on) or let them open by their own rule again (off). Only the owner's own pages. */
export async function setRoomOnly(db: D1Database, ownerId: number, pageIds: readonly string[], on: boolean, now: number): Promise<void> {
  if (pageIds.length === 0) return;
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < pageIds.length; i += 30) {
    const chunk = pageIds.slice(i, i + 30);
    const marks = chunk.map(() => "?").join(", ");
    stmts.push(
      on
        ? db.prepare(`INSERT INTO page_room_only (page_id, owner_id, created_at) SELECT id, owner_id, ? FROM pages WHERE owner_id = ? AND id IN (${marks}) ON CONFLICT (page_id) DO UPDATE SET owner_id = excluded.owner_id`).bind(now, ownerId, ...chunk)
        : db.prepare(`DELETE FROM page_room_only WHERE page_id IN (SELECT id FROM pages WHERE owner_id = ? AND id IN (${marks}))`).bind(ownerId, ...chunk),
    );
  }
  await db.batch(stmts);
}

/** Which of the owner's pages are locked to rooms but in none of their live rooms (taking a page out never opens it). */
export async function lockedOutsideRooms(db: D1Database, ownerId: number, pageIds: readonly string[], now: number): Promise<string[]> {
  if (pageIds.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < pageIds.length; i += 80) {
    const chunk = pageIds.slice(i, i + 80);
    const res = await db
      .prepare(
        `SELECT o.page_id AS id FROM page_room_only o JOIN pages p ON p.id = o.page_id WHERE p.owner_id = ? AND o.page_id IN (${chunk.map(() => "?").join(", ")})
         AND NOT EXISTS (SELECT 1 FROM room_items i JOIN rooms r ON r.id = i.room_id WHERE i.page_id = o.page_id AND r.owner_id = p.owner_id AND r.deleted_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > ?))`,
      )
      .bind(ownerId, ...chunk, now)
      .all<{ id: string }>();
    for (const r of res.results ?? []) out.push(r.id);
  }
  return out;
}

/**
 * For a page locked to rooms: a string that changes whenever any live room
 * holding it changes who may come in (gate_v, mode, PIN), expires, is deleted
 * or lets the page go. Folded into the page's gate (lib/room-lock.ts), so
 * every token minted for the page (data layer, live channel, comments, data
 * panel, opens, file links) ends with it. Null for a page that isn't locked.
 */
export async function roomLockMaterial(db: D1Database, pageId: string, now: number): Promise<string | null> {
  const res = await db
    .prepare(
      `SELECT r.id AS id, r.gate_v AS v, r.access AS access, COALESCE(r.pin_hash, '') AS pin
       FROM page_room_only o JOIN pages p ON p.id = o.page_id
       LEFT JOIN room_items i ON i.page_id = o.page_id
       LEFT JOIN rooms r ON r.id = i.room_id AND r.owner_id = p.owner_id AND r.deleted_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > ?)
       WHERE o.page_id = ? LIMIT 500`,
    )
    .bind(now, pageId)
    .all<{ id: string | null; v: number | null; access: string | null; pin: string | null }>();
  const rows = res.results ?? [];
  if (rows.length === 0) return null;
  return rows
    .filter((r) => r.id !== null)
    .map((r) => `${r.id}:${r.v}:${r.access}:${r.pin}`)
    .sort()
    .join(",");
}

export type RoomRules = {
  /** The page opens only through one of its owner's rooms. */
  roomOnly: boolean;
  /** The page is in a live room of its owner with downloads off: no downloads when it's opened directly. */
  noDownload: boolean;
};

/** What rooms ask of a page wherever it's opened. One query. */
export async function roomRules(db: D1Database, pageId: string, now: number): Promise<RoomRules> {
  const r = await db
    .prepare(
      `SELECT
         (SELECT 1 FROM page_room_only o JOIN pages p ON p.id = o.page_id WHERE o.page_id = ? AND p.deleted_at IS NULL) AS room_only,
         (SELECT 1 FROM room_items i JOIN rooms r ON r.id = i.room_id JOIN pages p ON p.id = i.page_id
          WHERE i.page_id = ? AND r.owner_id = p.owner_id AND r.deleted_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > ?) AND r.allow_download = 0 LIMIT 1) AS no_download`,
    )
    .bind(pageId, pageId, now)
    .first<{ room_only: number | null; no_download: number | null }>();
  return { roomOnly: r?.room_only === 1, noDownload: r?.no_download === 1 };
}

/**
 * Whether this page may be opened through this room right now: the room is
 * live (not deleted, not expired), the page is one of its items, and the page
 * is live and the room owner's. One query.
 */
export async function itemOpensThrough(db: D1Database, roomId: string, pageId: string, now: number): Promise<RoomRow | null> {
  const r = await db
    .prepare(
      `SELECT r.* FROM rooms r JOIN room_items i ON i.room_id = r.id JOIN pages p ON p.id = i.page_id
       WHERE r.id = ? AND i.page_id = ? AND r.deleted_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > ?)
         AND p.owner_id = r.owner_id AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)`,
    )
    .bind(roomId, pageId, now, now)
    .first<Raw>();
  return r === null ? null : fromRaw(r);
}

/** Which of these ids are the owner's live pages. */
export async function ownLivePages(db: D1Database, ownerId: number, ids: readonly string[], now: number): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    if (chunk.length === 0) continue;
    const res = await db
      .prepare(`SELECT id FROM pages WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND id IN (${chunk.map(() => "?").join(", ")})`)
      .bind(ownerId, now, ...chunk)
      .all<{ id: string }>();
    for (const r of res.results ?? []) out.add(r.id);
  }
  return out;
}

export async function getRoomPeople(db: D1Database, roomId: string): Promise<string[]> {
  const res = await db.prepare("SELECT entry FROM room_people WHERE room_id = ? ORDER BY entry LIMIT 1000").bind(roomId).all<{ entry: string }>();
  return (res.results ?? []).map((r) => r.entry);
}

/** Delete the owner's room: marked first (so nothing opens through it), then its items, list, visits and codes. */
export async function deleteRoom(db: D1Database, id: string, ownerId: number, now: number, codeSubject: string): Promise<boolean> {
  const r = await db.prepare("UPDATE rooms SET deleted_at = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL").bind(now, now, id, ownerId).run();
  if ((r.meta?.changes ?? 0) !== 1) return false;
  await db.batch([
    db.prepare("DELETE FROM room_items WHERE room_id = ?").bind(id),
    db.prepare("DELETE FROM room_people WHERE room_id = ?").bind(id),
    db.prepare("DELETE FROM room_views WHERE room_id = ? AND owner_id = ?").bind(id, ownerId),
    db.prepare("DELETE FROM access_codes WHERE page_id = ?").bind(codeSubject),
  ]);
  return true;
}

/** Whether this room load has written anything yet (its first beacon takes from the daily budgets). */
export async function loadSeen(db: D1Database, roomId: string, loadId: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 AS x FROM room_views WHERE room_id = ? AND load_id = ? LIMIT 1").bind(roomId, loadId).first<{ x: number }>()) !== null;
}

/**
 * One beacon: each item's cumulative time this load. A replayed or late
 * beacon never lowers a time (max), and never claims more than the beacon
 * said, which the route capped at the time since the room was served.
 */
export async function recordBeat(db: D1Database, b: { roomId: string; loadId: string; ownerId: number; visitor: string; items: Map<string, number> }, now: number): Promise<void> {
  if (b.items.size === 0) return;
  const stmts: D1PreparedStatement[] = [];
  for (const [pageId, ms] of b.items) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO room_views (room_id, load_id, page_id, visitor, owner_id, ms, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (room_id, load_id, page_id) DO UPDATE SET ms = max(room_views.ms, excluded.ms), last_at = excluded.last_at`,
        )
        .bind(b.roomId, b.loadId, pageId, b.visitor, b.ownerId, ms, now, now),
    );
  }
  await db.batch(stmts);
}

export async function activityRows(db: D1Database, roomId: string, ownerId: number, since: number): Promise<RoomViewRow[]> {
  const res = await db
    .prepare("SELECT load_id, page_id, visitor, ms, first_at, last_at FROM room_views WHERE room_id = ? AND owner_id = ? AND last_at >= ? ORDER BY last_at DESC LIMIT 20000")
    .bind(roomId, ownerId, since)
    .all<{ load_id: string; page_id: string; visitor: string; ms: number; first_at: number; last_at: number }>();
  return (res.results ?? []).map((r) => ({ loadId: r.load_id, pageId: r.page_id, visitor: r.visitor, ms: r.ms, firstAt: r.first_at, lastAt: r.last_at }));
}

/** Visits in the last `since` window for each of the owner's rooms (one query, for the list). */
export async function roomVisitCounts(db: D1Database, ownerId: number, since: number): Promise<Map<string, number>> {
  const res = await db
    .prepare("SELECT room_id, COUNT(DISTINCT load_id) AS n FROM room_views WHERE owner_id = ? AND last_at >= ? GROUP BY room_id")
    .bind(ownerId, since)
    .all<{ room_id: string; n: number }>();
  return new Map((res.results ?? []).map((r) => [r.room_id, r.n]));
}

/**
 * Housekeeping: visits past `keepMs`, everything of deleted rooms, and
 * items whose page is gone or now belongs to someone else.
 */
export async function pruneRooms(db: D1Database, now: number, keepMs: number): Promise<number> {
  const results = await db.batch([
    db.prepare("DELETE FROM room_views WHERE last_at < ?").bind(now - keepMs),
    db.prepare("DELETE FROM room_views WHERE room_id IN (SELECT id FROM rooms WHERE deleted_at IS NOT NULL)"),
    db.prepare("DELETE FROM room_items WHERE room_id IN (SELECT id FROM rooms WHERE deleted_at IS NOT NULL)"),
    db.prepare("DELETE FROM room_people WHERE room_id IN (SELECT id FROM rooms WHERE deleted_at IS NOT NULL)"),
    db.prepare(
      "DELETE FROM room_items WHERE (room_id, page_id) IN (SELECT i.room_id, i.page_id FROM room_items i JOIN rooms r ON r.id = i.room_id LEFT JOIN pages p ON p.id = i.page_id WHERE p.id IS NULL OR p.deleted_at IS NOT NULL OR p.owner_id IS NULL OR p.owner_id <> r.owner_id)",
    ),
    // The lock is the page's: it stays through an ownership transfer, and goes only with the page.
    db.prepare("DELETE FROM page_room_only WHERE page_id IN (SELECT o.page_id FROM page_room_only o LEFT JOIN pages p ON p.id = o.page_id WHERE p.id IS NULL OR p.deleted_at IS NOT NULL)"),
    // Deleted a month ago: the row itself goes.
    db.prepare("DELETE FROM rooms WHERE deleted_at IS NOT NULL AND deleted_at < ?").bind(now - 30 * 86_400_000),
  ]);
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

/** Account deletion: statements for its batch (lib/billing/forget.ts). */
export function accountRoomDeletes(db: D1Database, uid: number): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM access_codes WHERE page_id IN (SELECT 'room~' || id FROM rooms WHERE owner_id = ?)").bind(uid),
    db.prepare("DELETE FROM room_views WHERE owner_id = ?").bind(uid),
    db.prepare("DELETE FROM room_people WHERE room_id IN (SELECT id FROM rooms WHERE owner_id = ?)").bind(uid),
    db.prepare("DELETE FROM room_items WHERE room_id IN (SELECT id FROM rooms WHERE owner_id = ?)").bind(uid),
    db.prepare("DELETE FROM rooms WHERE owner_id = ?").bind(uid),
    // No page_room_only rows here: a lock belongs to its page, not to whoever set it, so a
    // locked page that moved to another account stays locked. The account's own locked
    // pages were deleted before this batch (lib/room-lock.ts); housekeeping clears their rows.
  ];
}

/**
 * Rooms that expired in (since, now]: their items' open tabs are told to
 * re-check their gate (a locked page's gate changes when a room holding it
 * expires), so live sockets close when the room does, not on their next call.
 * The page ids, at most `max`.
 */
export async function itemsOfRoomsExpiredBetween(db: D1Database, since: number, now: number, max = 2000): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT DISTINCT i.page_id AS id FROM rooms r JOIN room_items i ON i.room_id = r.id
       WHERE r.deleted_at IS NULL AND r.expires_at IS NOT NULL AND r.expires_at > ? AND r.expires_at <= ? LIMIT ?`,
    )
    .bind(since, now, max)
    .all<{ id: string }>();
  return (res.results ?? []).map((r) => r.id);
}
