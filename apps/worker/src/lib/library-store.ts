/**
 * D1 for the dashboard's library features (migrations/0023_dashboard_basics.sql):
 * pins, project rename and delete, the "Has form" marker, each page's kind
 * for the Type filter, and "Shared with you". No imports, so tests run the
 * real SQL over node:sqlite.
 */

const LIVE = "deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

// --- Pins ---------------------------------------------------------------------

/** Pin a live page this owner holds. False when they don't hold it (or it's gone). */
export async function pinPage(db: D1Database, ownerId: number, pageId: string, now: number): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO page_pins (owner_id, page_id, pinned_at)
       SELECT owner_id, id, ? FROM pages WHERE id = ? AND owner_id = ? AND ${LIVE}
       ON CONFLICT (owner_id, page_id) DO NOTHING`,
    )
    .bind(now, pageId, ownerId, now)
    .run();
  if (r.meta.changes === 1) return true;
  // Already pinned counts as done, as long as the page is still theirs.
  const held = await db.prepare(`SELECT 1 AS x FROM pages WHERE id = ? AND owner_id = ? AND ${LIVE}`).bind(pageId, ownerId, now).first<{ x: number }>();
  return held !== null;
}

/** Unpin. Unpinning a page that isn't pinned is fine. */
export async function unpinPage(db: D1Database, ownerId: number, pageId: string): Promise<void> {
  await db.prepare("DELETE FROM page_pins WHERE owner_id = ? AND page_id = ?").bind(ownerId, pageId).run();
}

/** When this owner pinned each of these pages (only the pinned ones). */
export async function pinsFor(db: D1Database, ownerId: number, ids: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const { results } = await db
    .prepare("SELECT page_id, pinned_at FROM page_pins WHERE owner_id = ? AND page_id IN (SELECT value FROM json_each(?))")
    .bind(ownerId, JSON.stringify(ids))
    .all<{ page_id: string; pinned_at: number }>();
  for (const r of results ?? []) out.set(r.page_id, Number(r.pinned_at));
  return out;
}

// --- Kind and forms -------------------------------------------------------------

/** Each page's kind (page, doc or deck) from its live version row. Pages from before history have none. */
export async function kindsFor(db: D1Database, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const { results } = await db
    .prepare("SELECT page_id, kind FROM page_versions WHERE page_id IN (SELECT value FROM json_each(?)) AND current = 1 AND removed_at IS NULL")
    .bind(JSON.stringify(ids))
    .all<{ page_id: string; kind: string }>();
  for (const r of results ?? []) out.set(r.page_id, r.kind);
  return out;
}

/** Whether a page's HTML uses the data layer, written on every publish and update. */
export async function setPageForm(db: D1Database, pageId: string, hasForm: boolean, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO page_forms (page_id, has_form, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (page_id) DO UPDATE SET has_form = excluded.has_form, updated_at = excluded.updated_at`,
    )
    .bind(pageId, hasForm ? 1 : 0, now)
    .run();
}

/** Which of these pages use the data layer (pages never marked are left out). */
export async function formsFor(db: D1Database, ids: readonly string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (ids.length === 0) return out;
  const { results } = await db
    .prepare("SELECT page_id, has_form FROM page_forms WHERE page_id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .all<{ page_id: string; has_form: number }>();
  for (const r of results ?? []) out.set(r.page_id, r.has_form === 1);
  return out;
}

// --- Projects -------------------------------------------------------------------

/**
 * Every live page of this owner in project `from` moves to `to` (null: no
 * project). Renaming onto a project that exists merges the two. Answers the
 * ids that moved, so their cached records can follow. Only the owner's own
 * pages: the owner_id is in the WHERE.
 */
export async function moveProject(db: D1Database, ownerId: number, from: string, to: string | null, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(`UPDATE pages SET project = ?, updated_at = ? WHERE owner_id = ? AND project = ? AND ${LIVE} RETURNING id`)
    .bind(to, now, ownerId, from, now)
    .all<{ id: string }>();
  return (results ?? []).map((r) => r.id);
}

// --- Shared with you --------------------------------------------------------------

export type SharedRow = { pageId: string; ownerId: number; title: string | null; sharedAt: number; updatedAt: number };

/**
 * The live "only these people" pages whose list names one of `entries`
 * (the caller's verified emails and `@domain`s, as stored: lowercased), most
 * recently shared first. A list row only counts while its page still has
 * that owner and is still "only these people", so a list left behind by a
 * mode change or a new owner shows nothing. The caller's own pages are left
 * out. Only page facts come back, never anyone's list.
 */
export async function sharedWith(db: D1Database, entries: readonly string[], userId: number, now: number, limit = 200): Promise<SharedRow[]> {
  if (entries.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT p.id AS page_id, p.owner_id, p.title, p.updated_at, MIN(a.created_at) AS shared_at
       FROM page_access a JOIN pages p ON p.id = a.page_id
       WHERE a.entry IN (SELECT value FROM json_each(?))
         AND p.access = 'people' AND p.owner_id = a.owner_id AND p.owner_id <> ?
         AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)
       GROUP BY p.id ORDER BY shared_at DESC, p.id DESC LIMIT ?`,
    )
    .bind(JSON.stringify(entries), userId, now, limit)
    .all<{ page_id: string; owner_id: number; title: string | null; updated_at: number; shared_at: number }>();
  return (results ?? []).map((r) => ({ pageId: r.page_id, ownerId: r.owner_id, title: r.title, sharedAt: Number(r.shared_at), updatedAt: Number(r.updated_at) }));
}

/** Whether this one page is shared with one of `entries` (sharedWith's rules). */
export async function isSharedWith(db: D1Database, pageId: string, entries: readonly string[], userId: number, now: number): Promise<boolean> {
  if (entries.length === 0) return false;
  const row = await db
    .prepare(
      `SELECT 1 AS x FROM page_access a JOIN pages p ON p.id = a.page_id
       WHERE a.page_id = ? AND a.entry IN (SELECT value FROM json_each(?))
         AND p.access = 'people' AND p.owner_id = a.owner_id AND p.owner_id <> ?
         AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)
       LIMIT 1`,
    )
    .bind(pageId, JSON.stringify(entries), userId, now)
    .first<{ x: number }>();
  return row !== null;
}

/**
 * The list entries a signed-in person matches: each verified email of
 * theirs, and its `@domain`. Unverified emails don't count: nobody gets to
 * see a private page's title by adding someone else's address to their
 * account.
 */
export async function verifiedEntries(db: D1Database, userId: number): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT lower(email) AS email FROM identities WHERE user_id = ? AND email_verified = 1 AND email IS NOT NULL")
    .bind(userId)
    .all<{ email: string }>();
  const out = new Set<string>();
  for (const { email } of results ?? []) {
    const e = email.trim();
    const at = e.lastIndexOf("@");
    if (at <= 0 || at === e.length - 1) continue;
    out.add(e);
    out.add(e.slice(at));
  }
  return [...out];
}

// --- Cleanup ----------------------------------------------------------------------

/** A page is deleted: its pins and form marker go. */
export async function deletePageLibraryData(db: D1Database, pageId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM page_pins WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM page_forms WHERE page_id = ?").bind(pageId),
  ]);
}

/** Housekeeping: pins and form markers of pages that are gone, and pins of pages that changed owner. */
export async function pruneLibraryData(db: D1Database, nowMs: number): Promise<number> {
  const gone = `SELECT id FROM pages WHERE deleted_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?)`;
  const results = await db.batch([
    db.prepare(`DELETE FROM page_pins WHERE page_id IN (${gone})`).bind(nowMs),
    db.prepare(`DELETE FROM page_forms WHERE page_id IN (${gone})`).bind(nowMs),
    db.prepare("DELETE FROM page_pins WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = page_pins.page_id AND p.owner_id = page_pins.owner_id)"),
  ]);
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}
