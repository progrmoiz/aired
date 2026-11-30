/**
 * D1 for PDF documents (migrations/0039_docs_rooms.sql page_files): which
 * pages are documents, their file's size, page estimate and name. No
 * imports, so tests run the real SQL over node:sqlite.
 */

export type DocFile = { pageId: string; ownerId: number; kind: "pdf"; bytes: number; pages: number | null; name: string; createdAt: number; updatedAt: number };

type Row = { page_id: string; owner_id: number; kind: string; bytes: number; pages: number | null; name: string; created_at: number; updated_at: number };

const fromRow = (r: Row): DocFile => ({ pageId: r.page_id, ownerId: r.owner_id, kind: "pdf", bytes: r.bytes, pages: r.pages, name: r.name, createdAt: r.created_at, updatedAt: r.updated_at });

/**
 * The document behind a page, only while the page is live. A page that
 * changes hands (an ownership transfer) stays a document: the file is the
 * page's, not the account's.
 */
export async function getDocFile(db: D1Database, pageId: string, now = Date.now()): Promise<DocFile | null> {
  const r = await db
    .prepare(
      `SELECT f.* FROM page_files f JOIN pages p ON p.id = f.page_id
       WHERE f.page_id = ? AND p.deleted_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > ?)`,
    )
    .bind(pageId, now)
    .first<Row>();
  return r === null ? null : fromRow(r);
}

/** Record (or replace) a page's file. */
export async function putDocFile(db: D1Database, f: { pageId: string; ownerId: number; bytes: number; pages: number | null; name: string }, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO page_files (page_id, owner_id, kind, bytes, pages, name, created_at, updated_at) VALUES (?, ?, 'pdf', ?, ?, ?, ?, ?)
       ON CONFLICT (page_id) DO UPDATE SET owner_id = excluded.owner_id, bytes = excluded.bytes, pages = excluded.pages, name = excluded.name, updated_at = excluded.updated_at`,
    )
    .bind(f.pageId, f.ownerId, f.bytes, f.pages, f.name, now, now)
    .run();
}

export async function deleteDocFile(db: D1Database, pageId: string): Promise<void> {
  await db.prepare("DELETE FROM page_files WHERE page_id = ?").bind(pageId).run();
}

/** Which of these pages are documents (for room indexes and listings). */
export async function docPages(db: D1Database, ids: readonly string[]): Promise<Map<string, { pages: number | null; bytes: number }>> {
  const out = new Map<string, { pages: number | null; bytes: number }>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    if (chunk.length === 0) continue;
    const res = await db
      .prepare(`SELECT page_id, pages, bytes FROM page_files WHERE page_id IN (${chunk.map(() => "?").join(", ")})`)
      .bind(...chunk)
      .all<{ page_id: string; pages: number | null; bytes: number }>();
    for (const r of res.results ?? []) out.set(r.page_id, { pages: r.pages, bytes: r.bytes });
  }
  return out;
}

/** Housekeeping: rows of pages that are gone or expired. The R2 files go with the page's own cleanup and the expired sweep. */
export async function pruneDocFiles(db: D1Database, now = Date.now()): Promise<number> {
  const r = await db
    .prepare("DELETE FROM page_files WHERE page_id IN (SELECT f.page_id FROM page_files f LEFT JOIN pages p ON p.id = f.page_id WHERE p.id IS NULL OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at <= ?))")
    .bind(now)
    .run();
  return r.meta?.changes ?? 0;
}
