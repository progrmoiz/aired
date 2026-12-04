/**
 * Comments on a design system's brand book: the rules and the D1 store
 * (design_system_comments, migration 0053). Threads point at a part of the
 * book: a section (colors, typography, components …) and, optionally, one
 * named thing in it (a colour token, a type style, a component, a logo).
 *
 * Who may write (routes/design-systems.ts decides, from lib/design-people.ts):
 *   - the owner, the team's members (Viewers included) and invited people,
 *     each as their aired account;
 *   - anyone with the share link, only when the owner turned on "Anyone
 *     with the link can comment" (brand_kits.link_comments), with a name
 *     and an email; otherwise link visitors read but can't post.
 * Resolving needs edit (the owner, a team's Members and Admins, invited
 * editors); deleting a thread needs admin.
 *
 * The body, name and email rules, the spam filter and the ids are page
 * comments' own (lib/comments.ts), so both kinds of comment are checked the
 * same way. Emails are shown only to people who can edit the system.
 *
 * Only import-free imports, so tests run the real SQL over node:sqlite.
 */

import { newReplyId, newThreadId, REPLY_ID, THREAD_ID } from "./comments.ts";

export { newReplyId, newThreadId, REPLY_ID, THREAD_ID };

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Threads one system can hold, and replies one thread can hold. */
export const DS_THREADS_PER_SYSTEM = 500;
export const DS_REPLIES_PER_THREAD = 100;
/** Longest anchor name (a token, style or component name). */
export const DS_ANCHOR_NAME_MAX = 80;

export type DsAnchor = { section: string; name: string | null };
export type DsAuthor = { userId: number; name: string | null } | { userId: null; name: string; email: string };

/** A book section id: the fixed ones, tokens-<family> (case kept, as Claude names families) and doc-<section>. */
const SECTION = /^[a-z][A-Za-z0-9_.-]{0,63}$/;

type Fail = { ok: false; error: string; field: string };

/** Where a comment points: `{ section, name? }`. Sections are the book's own ids (colors, components …). */
export function parseDsAnchor(v: unknown): { ok: true; anchor: DsAnchor } | Fail {
  if (v === undefined || v === null) return { ok: true, anchor: { section: "overview", name: null } };
  if (typeof v !== "object" || Array.isArray(v)) return { ok: false, field: "anchor", error: 'anchor must be an object: {"section": "colors", "name": "primary"}' };
  const a = v as Record<string, unknown>;
  const unknown = Object.keys(a).filter((k) => k !== "section" && k !== "name");
  if (unknown.length > 0) return { ok: false, field: "anchor", error: `anchor takes section and name, not ${unknown.join(", ")}` };
  if (typeof a.section !== "string" || !SECTION.test(a.section)) return { ok: false, field: "anchor", error: "anchor.section is a part of the book, like colors, typography, components or assets" };
  let name: string | null = null;
  if (a.name !== undefined && a.name !== null) {
    if (typeof a.name !== "string") return { ok: false, field: "anchor", error: "anchor.name must be text" };
    const n = a.name.replace(/[\t\n\r\f\v ]+/g, " ").trim();
    if (CONTROL_CHARS_RE.test(n)) return { ok: false, field: "anchor", error: "anchor.name can't contain control characters" };
    if (n.length > DS_ANCHOR_NAME_MAX) return { ok: false, field: "anchor", error: `anchor.name can be at most ${DS_ANCHOR_NAME_MAX} characters` };
    name = n === "" ? null : n;
  }
  return { ok: true, anchor: { section: a.section, name } };
}

/** `?status=`: open (the default), resolved or all. */
export type DsStatus = "open" | "resolved" | "all";
export function parseDsStatus(v: string | undefined | null): DsStatus | null {
  if (v === undefined || v === null || v === "") return "open";
  return v === "open" || v === "resolved" || v === "all" ? v : null;
}

// --- Rows --------------------------------------------------------------------

export type DsCommentRow = {
  id: string;
  systemId: string;
  parentId: string | null;
  section: string;
  name: string | null;
  authorUserId: number | null;
  authorName: string | null;
  authorEmail: string | null;
  body: string;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: number | null;
  replyCount: number;
  lastActivityAt: number;
};

type Db = {
  id: string;
  system_id: string;
  parent_id: string | null;
  anchor_section: string;
  anchor_name: string | null;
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

const COLS =
  "id, system_id, parent_id, anchor_section, anchor_name, author_user_id, author_name, author_email, body, created_at, resolved_at, resolved_by, reply_count, last_activity_at";

const fromDb = (r: Db): DsCommentRow => ({
  id: r.id,
  systemId: r.system_id,
  parentId: r.parent_id,
  section: r.anchor_section,
  name: r.anchor_name,
  authorUserId: r.author_user_id,
  authorName: r.author_name,
  authorEmail: r.author_email,
  body: r.body,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
  resolvedBy: r.resolved_by,
  replyCount: r.reply_count,
  lastActivityAt: r.last_activity_at,
});

const emailOf = (a: DsAuthor): string | null => (a.userId === null ? a.email : null);

/** A new thread, unless the system already holds `max` threads (the count is in the insert). Null when full. */
export async function insertDsThread(
  db: D1Database,
  t: { id: string; systemId: string; anchor: DsAnchor; author: DsAuthor; body: string; now: number },
  max = DS_THREADS_PER_SYSTEM,
): Promise<DsCommentRow | null> {
  const r = await db
    .prepare(
      `INSERT INTO design_system_comments (${COLS})
       SELECT ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?
       WHERE (SELECT count(*) FROM design_system_comments WHERE system_id = ? AND parent_id IS NULL) < ?
       RETURNING ${COLS}`,
    )
    .bind(t.id, t.systemId, t.anchor.section, t.anchor.name, t.author.userId, t.author.name, emailOf(t.author), t.body, t.now, t.now, t.systemId, max)
    .first<Db>();
  return r === null ? null : fromDb(r);
}

/** A reply on a thread of this system, unless it has `max` replies. Bumps the thread's count. Null when full or gone. */
export async function insertDsReply(
  db: D1Database,
  r: { id: string; threadId: string; systemId: string; author: DsAuthor; body: string; now: number },
  max = DS_REPLIES_PER_THREAD,
): Promise<DsCommentRow | null> {
  const [ins] = await db.batch([
    db
      .prepare(
        `INSERT INTO design_system_comments (${COLS})
         SELECT ?, ?, t.id, t.anchor_section, t.anchor_name, ?, ?, ?, ?, ?, NULL, NULL, 0, ?
         FROM design_system_comments t WHERE t.id = ? AND t.system_id = ? AND t.parent_id IS NULL AND t.reply_count < ?
         RETURNING ${COLS}`,
      )
      .bind(r.id, r.systemId, r.author.userId, r.author.name, emailOf(r.author), r.body, r.now, r.now, r.threadId, r.systemId, max),
    db
      .prepare(
        "UPDATE design_system_comments SET reply_count = reply_count + 1, last_activity_at = ? WHERE id = ? AND system_id = ? AND EXISTS (SELECT 1 FROM design_system_comments WHERE id = ?)",
      )
      .bind(r.now, r.threadId, r.systemId, r.id),
  ]);
  const rows = ((ins as { results?: Db[] } | undefined)?.results ?? []) as Db[];
  return rows.length === 0 ? null : fromDb(rows[0]!);
}

/** One thread of this system (not a reply), or null. */
export async function getDsThread(db: D1Database, systemId: string, id: string): Promise<DsCommentRow | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM design_system_comments WHERE id = ? AND system_id = ? AND parent_id IS NULL`).bind(id, systemId).first<Db>();
  return r === null ? null : fromDb(r);
}

/** A system's threads, newest first, each with its replies (oldest first). */
export async function listDsThreads(db: D1Database, systemId: string, status: DsStatus): Promise<Array<{ thread: DsCommentRow; replies: DsCommentRow[] }>> {
  const where = status === "open" ? " AND resolved_at IS NULL" : status === "resolved" ? " AND resolved_at IS NOT NULL" : "";
  const [threads, replies] = await Promise.all([
    db.prepare(`SELECT ${COLS} FROM design_system_comments WHERE system_id = ? AND parent_id IS NULL${where} ORDER BY created_at DESC, id DESC`).bind(systemId).all<Db>(),
    db.prepare(`SELECT ${COLS} FROM design_system_comments WHERE system_id = ? AND parent_id IS NOT NULL ORDER BY created_at, id`).bind(systemId).all<Db>(),
  ]);
  const by = new Map<string, DsCommentRow[]>();
  for (const r of replies.results) {
    const list = by.get(r.parent_id!) ?? [];
    list.push(fromDb(r));
    by.set(r.parent_id!, list);
  }
  return threads.results.map((t) => ({ thread: fromDb(t), replies: by.get(t.id) ?? [] }));
}

/** Open and resolved threads on a system. */
export async function dsCommentCounts(db: D1Database, systemId: string): Promise<{ open: number; resolved: number }> {
  const r = await db
    .prepare("SELECT count(*) AS total, coalesce(sum(CASE WHEN resolved_at IS NULL THEN 1 ELSE 0 END), 0) AS open FROM design_system_comments WHERE system_id = ? AND parent_id IS NULL")
    .bind(systemId)
    .first<{ total: number; open: number }>();
  const total = Number(r?.total ?? 0);
  const open = Number(r?.open ?? 0);
  return { open, resolved: total - open };
}

/** Open threads per system, for a list (systems with none are left out). */
export async function dsOpenCounts(db: D1Database, systemIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < systemIds.length; i += 90) {
    const chunk = systemIds.slice(i, i + 90);
    if (chunk.length === 0) continue;
    const { results } = await db
      .prepare(`SELECT system_id, count(*) AS n FROM design_system_comments WHERE parent_id IS NULL AND resolved_at IS NULL AND system_id IN (${chunk.map(() => "?").join(", ")}) GROUP BY system_id`)
      .bind(...chunk)
      .all<{ system_id: string; n: number }>();
    for (const r of results) out.set(r.system_id, Number(r.n));
  }
  return out;
}

/** Resolve (by `userId`) or reopen a thread of this system. The thread as it is now, or null if it's gone. */
export async function setDsResolved(db: D1Database, systemId: string, threadId: string, resolved: { userId: number; now: number } | null): Promise<DsCommentRow | null> {
  const r =
    resolved === null
      ? await db.prepare(`UPDATE design_system_comments SET resolved_at = NULL, resolved_by = NULL WHERE id = ? AND system_id = ? AND parent_id IS NULL RETURNING ${COLS}`).bind(threadId, systemId).first<Db>()
      : await db
          .prepare(
            `UPDATE design_system_comments SET resolved_at = coalesce(resolved_at, ?), resolved_by = coalesce(resolved_by, ?), last_activity_at = CASE WHEN resolved_at IS NULL THEN ? ELSE last_activity_at END
             WHERE id = ? AND system_id = ? AND parent_id IS NULL RETURNING ${COLS}`,
          )
          .bind(resolved.now, resolved.userId, resolved.now, threadId, systemId)
          .first<Db>();
  return r === null ? null : fromDb(r);
}

/** Delete a thread of this system and its replies. True when there was one. */
export async function deleteDsThread(db: D1Database, systemId: string, threadId: string): Promise<boolean> {
  const [, gone] = await db.batch([
    db.prepare("DELETE FROM design_system_comments WHERE parent_id = ? AND system_id = ?").bind(threadId, systemId),
    db.prepare("DELETE FROM design_system_comments WHERE id = ? AND system_id = ? AND parent_id IS NULL RETURNING id").bind(threadId, systemId),
  ]);
  return (((gone as { results?: unknown[] } | undefined)?.results ?? []) as unknown[]).length > 0;
}

// --- What each side sees ----------------------------------------------------------

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const shownName = (r: DsCommentRow): string => r.authorName ?? (r.authorUserId !== null ? "aired user" : "Someone");

/**
 * A thread for someone who can edit the system (the API, MCP, CLI, and the
 * book for editors): with visitors' emails. `full` false: for viewers and
 * link visitors, with names only.
 */
export function dsThreadOut(t: DsCommentRow, replies: DsCommentRow[], full: boolean) {
  const author = (r: DsCommentRow) =>
    full ? { name: shownName(r), email: r.authorEmail, user_id: r.authorUserId, visitor: r.authorUserId === null } : { name: shownName(r), visitor: r.authorUserId === null };
  return {
    id: t.id,
    status: t.resolvedAt === null ? ("open" as const) : ("resolved" as const),
    anchor: { section: t.section, name: t.name },
    author: author(t),
    body: t.body,
    created_at: iso(t.createdAt)!,
    resolved_at: iso(t.resolvedAt),
    reply_count: t.replyCount,
    last_activity_at: iso(t.lastActivityAt)!,
    replies: replies.map((r) => ({ id: r.id, author: author(r), body: r.body, created_at: iso(r.createdAt)! })),
  };
}

export type DsThreadOut = ReturnType<typeof dsThreadOut>;
