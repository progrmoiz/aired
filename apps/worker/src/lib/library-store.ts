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
 * The name to store for `name`: the spelling of a project this owner already
 * has whatever its case (a project made on purpose, or a live page's), so
 * "client work" from an agent lands in "Client work". Null stays null.
 */
export async function canonicalProject(db: D1Database, ownerId: number | null, name: string | null, now = Date.now()): Promise<string | null> {
  if (name === null || ownerId === null) return name;
  return (await findProject(db, ownerId, name, now)) ?? name;
}

/** The stored spelling of the owner's project called `name` in any case, or null when there's none. */
async function findProject(db: D1Database, ownerId: number, name: string, now: number): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT name FROM projects WHERE owner_id = ? AND name = ?
       UNION ALL
       SELECT project AS name FROM pages WHERE owner_id = ? AND project = ? COLLATE NOCASE AND ${LIVE}
       LIMIT 1`,
    )
    .bind(ownerId, name, ownerId, name, now)
    .first<{ name: string }>();
  return row?.name ?? null;
}

/** Most projects one owner may make on purpose (projects with pages don't count). */
export const PROJECTS_MAX = 500;

/**
 * Make a project, with no pages yet. A name the owner already uses (any
 * case) is that project: answers its stored name and created false.
 * Null when the owner already has PROJECTS_MAX projects made on purpose.
 */
export async function createProject(db: D1Database, ownerId: number, name: string, now: number): Promise<{ name: string; created: boolean } | null> {
  const known = await findProject(db, ownerId, name, now);
  const stored = known ?? name;
  if (known === null) {
    const row = await db.prepare("SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?").bind(ownerId).first<{ n: number }>();
    if (Number(row?.n ?? 0) >= PROJECTS_MAX) return null;
  }
  // Kept even when it has pages, so it stays after they move out.
  await db.prepare("INSERT OR IGNORE INTO projects (owner_id, name, created_at) VALUES (?, ?, ?)").bind(ownerId, stored, now).run();
  return { name: stored, created: known === null };
}

/** The owner's projects made on purpose (some may have pages too). */
export async function madeProjects(db: D1Database, ownerId: number): Promise<string[]> {
  const { results } = await db.prepare("SELECT name FROM projects WHERE owner_id = ? ORDER BY name").bind(ownerId).all<{ name: string }>();
  return (results ?? []).map((r) => r.name);
}

/**
 * Projects with page counts, plus the ones made on purpose that have no
 * live pages yet (count 0, after the rest). Names differing only in case are
 * one project.
 */
export function withMadeProjects(counted: Array<{ name: string; count: number }>, made: string[]): Array<{ name: string; count: number }> {
  const seen = new Set(counted.map((p) => asciiLower(p.name)));
  const empty = made.filter((n) => !seen.has(asciiLower(n))).sort((a, b) => a.localeCompare(b)).map((name) => ({ name, count: 0 }));
  return [...counted, ...empty];
}

/**
 * Rename a project, or delete it (`to` null). `from` matches whatever its
 * case, and so do pages: every live page of this owner in the project
 * (old labels differing only by case included) moves to `to` (null: no
 * project), and a project made on purpose follows. Renaming onto a project
 * that exists merges the two; changing only the case keeps one project with
 * the new spelling. Answers the ids of pages that moved, and whether there
 * was a project at all (an empty one made on purpose counts). Only the
 * owner's own pages: the owner_id is in the WHERE.
 */
export async function moveProject(db: D1Database, ownerId: number, from: string, to: string | null, now: number): Promise<{ moved: string[]; found: boolean }> {
  const stored = await findProject(db, ownerId, from, now);
  if (stored === null) return { moved: [], found: false };
  const sameName = to !== null && asciiLower(to) === asciiLower(stored);
  const target = to === null || sameName ? to : await canonicalProject(db, ownerId, to, now);
  const made =
    target === null
      ? [db.prepare("DELETE FROM projects WHERE owner_id = ? AND name = ?").bind(ownerId, stored)]
      : sameName
        ? [db.prepare("UPDATE projects SET name = ? WHERE owner_id = ? AND name = ?").bind(target, ownerId, stored)]
        : [
            // Copy first, in the same batch, so a made project is never lost on the way.
            db.prepare("INSERT OR IGNORE INTO projects (owner_id, name, created_at) SELECT owner_id, ?, created_at FROM projects WHERE owner_id = ? AND name = ?").bind(target, ownerId, stored),
            db.prepare("DELETE FROM projects WHERE owner_id = ? AND name = ?").bind(ownerId, stored),
          ];
  const [pages] = await db.batch([
    db.prepare(`UPDATE pages SET project = ?, updated_at = ? WHERE owner_id = ? AND project = ? COLLATE NOCASE AND ${LIVE} RETURNING id`).bind(target, now, ownerId, stored, now),
    ...made,
  ]);
  return { moved: ((pages?.results ?? []) as Array<{ id: string }>).map((r) => r.id), found: true };
}

/** Lower case for A–Z only: the same folding SQLite's NOCASE does, so JS and SQL agree on what's one name. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Most pages one bulk move takes. */
export const MOVE_MAX = 200;

/**
 * Move these pages to project `to` (null: no project), when they're live and
 * belong to `ownerId` (and, when `createdBy` is set, were published by that
 * person: a team Member moves only their own pages). Answers each moved
 * page's id with the project it had, for an undo; ids it skipped don't show.
 */
export async function movePages(
  db: D1Database,
  ownerId: number,
  ids: string[],
  to: string | null,
  now: number,
  createdBy: number | null = null,
): Promise<Array<{ id: string; from: string | null }>> {
  if (ids.length === 0) return [];
  // One JSON parameter through json_each: D1 allows 100 bound parameters a query.
  const byPerson = createdBy !== null ? " AND created_by = ?" : "";
  const { results: before } = await db
    .prepare(`SELECT id, project FROM pages WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?)) AND ${LIVE}${byPerson}`)
    .bind(ownerId, JSON.stringify(ids), now, ...(createdBy !== null ? [createdBy] : []))
    .all<{ id: string; project: string | null }>();
  const moving = (before ?? []).filter((r) => r.project !== to);
  if (moving.length === 0) return [];
  await db
    .prepare("UPDATE pages SET project = ?, updated_at = ? WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?))")
    .bind(to, now, ownerId, JSON.stringify(moving.map((r) => r.id)))
    .run();
  return moving.map((r) => ({ id: r.id, from: r.project }));
}

// --- Shared with you --------------------------------------------------------------

export type SharedRow = { pageId: string; ownerId: number; title: string | null; sharedAt: number; openedAt: number; updatedAt: number };

/**
 * "Shared with you": the live "only these people" pages this person has
 * opened through the emailed code (access_log has a row for one of
 * `emails`), and whose list still names that same address or its domain.
 * A verified sign-in email alone isn't enough, because the page itself asks
 * for a fresh code each time: someone who left a company and can't get a
 * code at the old address any more sees nothing new, and a page drops off
 * as soon as they're taken off its list. New shares show up after the first
 * visit. A list or log row only counts while the page still has that owner
 * and is still "only these people". The caller's own pages are left out.
 * Only page facts come back, never anyone's list. Most recently opened first.
 */
export async function sharedWith(db: D1Database, emails: readonly string[], userId: number, now: number, limit = 200): Promise<SharedRow[]> {
  if (emails.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT p.id AS page_id, p.owner_id, p.title, p.updated_at, MIN(a.created_at) AS shared_at, MAX(l.last_at) AS opened_at
       FROM access_log l
       JOIN pages p ON p.id = l.page_id
       JOIN page_access a ON a.page_id = p.id AND a.owner_id = p.owner_id
         AND (a.entry = l.email OR a.entry = '@' || substr(l.email, instr(l.email, '@') + 1))
       WHERE l.email IN (SELECT value FROM json_each(?))
         AND l.owner_id = p.owner_id
         AND p.access = 'people' AND p.owner_id <> ?
         AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)
       GROUP BY p.id ORDER BY opened_at DESC, p.id DESC LIMIT ?`,
    )
    .bind(JSON.stringify(emails), userId, now, limit)
    .all<{ page_id: string; owner_id: number; title: string | null; updated_at: number; shared_at: number; opened_at: number }>();
  return (results ?? []).map((r) => ({
    pageId: r.page_id,
    ownerId: r.owner_id,
    title: r.title,
    sharedAt: Number(r.shared_at),
    openedAt: Number(r.opened_at),
    updatedAt: Number(r.updated_at),
  }));
}

/**
 * A signed-in person's verified sign-in emails, lowercased. Unverified ones
 * don't count: nobody gets to see a private page's title by adding someone
 * else's address to their account.
 */
export async function verifiedEmails(db: D1Database, userId: number): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT lower(email) AS email FROM identities WHERE user_id = ? AND email_verified = 1 AND email IS NOT NULL")
    .bind(userId)
    .all<{ email: string }>();
  return [...new Set((results ?? []).map((r) => r.email.trim()).filter((e) => e.lastIndexOf("@") > 0 && !e.endsWith("@")))];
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
