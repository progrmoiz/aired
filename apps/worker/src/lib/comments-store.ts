/**
 * D1 for page comments (migrations/0022_page_comments.sql): threads, their
 * replies, counts, resolving, and cleanup when a page or account goes. The
 * rules (who may write, limits, what each side sees) are in lib/comments.ts.
 *
 * Only type imports, so tests run the real SQL over node:sqlite.
 */

import type { Anchor, Author, ReplyRow, StatusFilter, ThreadRow } from "./comments.ts";

type DbThread = {
  id: string;
  page_id: string;
  owner_id: number;
  anchor_slide: number | null;
  anchor_quote: string | null;
  author_user_id: number | null;
  author_name: string | null;
  author_email: string | null;
  body: string;
  created_at: number;
  resolved_at: number | null;
  resolved_by: number | null;
  reply_count: number;
  last_activity_at: number;
};

type DbReply = {
  id: string;
  thread_id: string;
  page_id: string;
  owner_id: number;
  author_user_id: number | null;
  author_name: string | null;
  author_email: string | null;
  body: string;
  created_at: number;
};

const THREAD_COLUMNS =
  "id, page_id, owner_id, anchor_slide, anchor_quote, author_user_id, author_name, author_email, body, created_at, resolved_at, resolved_by, reply_count, last_activity_at";
const REPLY_COLUMNS = "id, thread_id, page_id, owner_id, author_user_id, author_name, author_email, body, created_at";

function threadFrom(r: DbThread): ThreadRow {
  return {
    id: r.id,
    pageId: r.page_id,
    ownerId: r.owner_id,
    anchorSlide: r.anchor_slide,
    anchorQuote: r.anchor_quote,
    authorUserId: r.author_user_id,
    authorName: r.author_name,
    authorEmail: r.author_email,
    body: r.body,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    replyCount: r.reply_count,
    lastActivityAt: r.last_activity_at,
  };
}

function replyFrom(r: DbReply): ReplyRow {
  return {
    id: r.id,
    threadId: r.thread_id,
    pageId: r.page_id,
    ownerId: r.owner_id,
    authorUserId: r.author_user_id,
    authorName: r.author_name,
    authorEmail: r.author_email,
    body: r.body,
    createdAt: r.created_at,
  };
}

const authorEmail = (a: Author): string | null => (a.userId === null ? a.email : null);

/**
 * A new thread, unless the page already holds `maxThreads`: the count and
 * the insert are one statement, so two at once can't both take the last
 * place. Null when it's full.
 */
export async function insertThread(
  db: D1Database,
  t: { id: string; pageId: string; ownerId: number; anchor: Anchor; author: Author; body: string; now: number },
  maxThreads: number,
): Promise<ThreadRow | null> {
  const row = await db
    .prepare(
      `INSERT INTO comment_threads (${THREAD_COLUMNS})
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?
       WHERE (SELECT COUNT(*) FROM comment_threads WHERE page_id = ?) < ?
       RETURNING ${THREAD_COLUMNS}`,
    )
    .bind(
      t.id, t.pageId, t.ownerId, t.anchor.slide, t.anchor.quote, t.author.userId, t.author.name, authorEmail(t.author), t.body, t.now, t.now,
      t.pageId, maxThreads,
    )
    .first<DbThread>();
  return row === null ? null : threadFrom(row);
}

/**
 * A reply, unless the thread already has `maxReplies`. Bumps the thread's
 * count and activity in the same batch. Null when the thread is full or
 * gone (or belongs to another page).
 */
export async function insertReply(
  db: D1Database,
  r: { id: string; threadId: string; pageId: string; ownerId: number; author: Author; body: string; now: number },
  maxReplies: number,
): Promise<ReplyRow | null> {
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO comment_replies (${REPLY_COLUMNS})
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM comment_threads WHERE id = ? AND page_id = ? AND reply_count < ?)
         RETURNING ${REPLY_COLUMNS}`,
      )
      .bind(r.id, r.threadId, r.pageId, r.ownerId, r.author.userId, r.author.name, authorEmail(r.author), r.body, r.now, r.threadId, r.pageId, maxReplies),
    db
      .prepare(
        "UPDATE comment_threads SET reply_count = reply_count + 1, last_activity_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM comment_replies WHERE id = ?)",
      )
      .bind(r.now, r.threadId, r.id),
  ]);
  const rows = ((inserted as { results?: DbReply[] } | undefined)?.results ?? []) as DbReply[];
  return rows.length === 0 ? null : replyFrom(rows[0]!);
}

export async function getThread(db: D1Database, id: string): Promise<ThreadRow | null> {
  const r = await db.prepare(`SELECT ${THREAD_COLUMNS} FROM comment_threads WHERE id = ?`).bind(id).first<DbThread>();
  return r === null ? null : threadFrom(r);
}

/** A thread's replies, oldest first. */
export async function repliesOf(db: D1Database, threadId: string): Promise<ReplyRow[]> {
  const { results } = await db.prepare(`SELECT ${REPLY_COLUMNS} FROM comment_replies WHERE thread_id = ? ORDER BY created_at, id`).bind(threadId).all<DbReply>();
  return results.map(replyFrom);
}

/**
 * A page's threads, newest first, each with its replies (oldest first).
 * Every thread a page can hold fits (THREADS_PER_PAGE), so there are no pages.
 */
export async function listThreads(
  db: D1Database,
  pageId: string,
  status: StatusFilter,
  /** The page's owner now: comments written under an earlier owner (before housekeeping clears them) stay hidden. */
  ownerId: number,
): Promise<Array<{ thread: ThreadRow; replies: ReplyRow[] }>> {
  const where = status === "open" ? " AND resolved_at IS NULL" : status === "resolved" ? " AND resolved_at IS NOT NULL" : "";
  const [threads, replies] = await Promise.all([
    db.prepare(`SELECT ${THREAD_COLUMNS} FROM comment_threads WHERE page_id = ? AND owner_id = ?${where} ORDER BY created_at DESC, id DESC`).bind(pageId, ownerId).all<DbThread>(),
    db.prepare(`SELECT ${REPLY_COLUMNS} FROM comment_replies WHERE page_id = ? AND owner_id = ? ORDER BY created_at, id`).bind(pageId, ownerId).all<DbReply>(),
  ]);
  const byThread = new Map<string, ReplyRow[]>();
  for (const r of replies.results) {
    const list = byThread.get(r.thread_id) ?? [];
    list.push(replyFrom(r));
    byThread.set(r.thread_id, list);
  }
  return threads.results.map((t) => ({ thread: threadFrom(t), replies: byThread.get(t.id) ?? [] }));
}

export type CommentCounts = { open: number; resolved: number };

/** How many threads a page has under its current owner, open and resolved. */
export async function commentCounts(db: D1Database, pageId: string, ownerId: number): Promise<CommentCounts> {
  const r = await db
    .prepare("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN resolved_at IS NULL THEN 1 ELSE 0 END), 0) AS open FROM comment_threads WHERE page_id = ? AND owner_id = ?")
    .bind(pageId, ownerId)
    .first<{ total: number; open: number }>();
  const total = Number(r?.total ?? 0);
  const open = Number(r?.open ?? 0);
  return { open, resolved: total - open };
}

/** Open threads for each of these pages (pages with none are left out). */
export async function openCounts(db: D1Database, pageIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < pageIds.length; i += 90) {
    const chunk = pageIds.slice(i, i + 90);
    if (chunk.length === 0) continue;
    const { results } = await db
      .prepare(`SELECT page_id, COUNT(*) AS n FROM comment_threads WHERE resolved_at IS NULL AND page_id IN (${chunk.map(() => "?").join(", ")}) GROUP BY page_id`)
      .bind(...chunk)
      .all<{ page_id: string; n: number }>();
    for (const r of results) out.set(r.page_id, Number(r.n));
  }
  return out;
}

/**
 * Resolve (by `userId`) or reopen a thread. Resolving one that's already
 * resolved keeps who and when; reopening one that's open does nothing.
 * Returns the thread as it is now, or null if it's gone.
 */
export async function setResolved(db: D1Database, threadId: string, resolved: { userId: number; now: number } | null): Promise<ThreadRow | null> {
  const row =
    resolved === null
      ? await db
          .prepare(`UPDATE comment_threads SET resolved_at = NULL, resolved_by = NULL WHERE id = ? RETURNING ${THREAD_COLUMNS}`)
          .bind(threadId)
          .first<DbThread>()
      : await db
          .prepare(
            `UPDATE comment_threads SET resolved_at = COALESCE(resolved_at, ?), resolved_by = COALESCE(resolved_by, ?), last_activity_at = CASE WHEN resolved_at IS NULL THEN ? ELSE last_activity_at END
             WHERE id = ? RETURNING ${THREAD_COLUMNS}`,
          )
          .bind(resolved.now, resolved.userId, resolved.now, threadId)
          .first<DbThread>();
  return row === null ? null : threadFrom(row);
}

/**
 * Delete one thread and its replies (the owner's moderation). The page's
 * thread count drops with it, so a deleted thread frees its place under
 * THREADS_PER_PAGE. True when there was a thread to delete.
 */
export async function deleteThread(db: D1Database, threadId: string): Promise<boolean> {
  const [, gone] = await db.batch([
    db.prepare("DELETE FROM comment_replies WHERE thread_id = ?").bind(threadId),
    db.prepare("DELETE FROM comment_threads WHERE id = ? RETURNING id").bind(threadId),
  ]);
  return (((gone as { results?: unknown[] } | undefined)?.results ?? []) as unknown[]).length > 0;
}

/** Every comment on a page: when it's deleted. */
export async function deletePageComments(db: D1Database, pageId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM comment_replies WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM comment_threads WHERE page_id = ?").bind(pageId),
  ]);
}

/**
 * Housekeeping: comments on pages that are deleted, expired or have a
 * different owner (or none) now. Returns how many rows went.
 */
export async function pruneComments(db: D1Database, nowMs: number): Promise<number> {
  const gone = `SELECT t.page_id FROM comment_threads t LEFT JOIN pages p ON p.id = t.page_id
    WHERE p.id IS NULL OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at <= ?) OR p.owner_id IS NULL OR p.owner_id <> t.owner_id`;
  const results = await db.batch([
    db.prepare(`DELETE FROM comment_replies WHERE page_id IN (${gone})`).bind(nowMs),
    db.prepare(`DELETE FROM comment_threads WHERE page_id IN (${gone})`).bind(nowMs),
  ]);
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}
