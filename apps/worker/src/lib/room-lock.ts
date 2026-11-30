import { roomLockMaterial } from "./rooms-store.ts";
import { deletePage, loadPage, type PageEnv } from "./page-write.ts";
import { pushToRoom, type RoomEnv } from "./room-push.ts";

/**
 * Pages locked to data rooms (rooms-store.ts page_room_only), seen from the
 * rest of aired.
 *
 * The gate: every token a page hands out (the data layer's viewer token, the
 * live channel, comments, the data panel, the open beacon, a document's file
 * link) is tied to the page's gate, recomputed from its PIN and list on every
 * call. For a locked page the gate also folds in its rooms (roomLockMaterial),
 * so a room's PIN, list or expiry changing, the room going, or the page leaving
 * it ends every token minted through it. Pages that aren't locked keep the
 * gate they always had.
 */
export async function lockedGateMaterial(db: D1Database, pageId: string, base: string | null, now = Date.now()): Promise<string | null> {
  return withRoomLock(base, await roomLockMaterial(db, pageId, now));
}

/** A page's gate material with its room lock (rooms-store.ts roomLockMaterial) folded in; unchanged when it isn't locked. */
export function withRoomLock(base: string | null, lock: string | null): string | null {
  return lock === null ? base : `${base ?? ""}\nrooms\n${lock}`;
}

/** Whether a page is locked to rooms (any D1 error counts as locked: callers fail closed). */
export async function isRoomLocked(db: D1Database, pageId: string, now = Date.now()): Promise<boolean> {
  try {
    return (await roomLockMaterial(db, pageId, now)) !== null;
  } catch {
    return true;
  }
}

/**
 * Account deletion: the account's pages locked to rooms are deleted, not made
 * anonymous like its other pages. Their rooms go with the account, and an
 * anonymous page has no rooms to be locked to: released, it would open for
 * anyone holding its link. Runs before the account rows go; throws on a D1
 * error so the deletion can stop and be retried.
 */
export async function deleteRoomLockedPages(env: PageEnv, uid: number, later: (work: Promise<unknown>) => void): Promise<string[]> {
  const res = await env.DB
    .prepare("SELECT o.page_id AS id FROM page_room_only o JOIN pages p ON p.id = o.page_id WHERE p.owner_id = ? AND p.deleted_at IS NULL LIMIT 5000")
    .bind(uid)
    .all<{ id: string }>();
  const gone: string[] = [];
  for (const { id } of res.results ?? []) {
    const page = await loadPage(env, id);
    if (page === null || page.row.ownerId !== uid) continue;
    await deletePage(env, page, later);
    gone.push(id);
  }
  return gone;
}

/**
 * After a room change that can end access (its rule, expiry, items, a lock,
 * deletion): open tabs of these pages are told to check their gate again, so
 * their live channel and data calls stop at once rather than on their next call.
 */
export function gateChanged(env: RoomEnv, pageIds: readonly string[], later: (work: Promise<unknown>) => void): void {
  for (const id of [...new Set(pageIds)].slice(0, 500)) later(pushToRoom(env, id, { t: "gate" }).catch(() => {}));
}
