/**
 * D1 for aired.db (migrations/0024_page_db.sql): a page's rules and
 * counters in `page_db`, its documents in `page_db_rows`.
 *
 * Rules are enforced by the caller (lib/db-rules.ts) before anything here
 * writes: every write takes a `check` that sees the row's author as it is
 * in D1 at that moment. Caps hold under parallel writes the way
 * lib/collect-store.ts does it: one conditional UPDATE on the page's
 * page_db row reserves room (rows, bytes) and bumps its version, and is
 * given back if the row write then loses a race.
 *
 * Under me/ every viewer has their own rows: the stored doc_id is
 * "<author>/<id>" (ids can't hold a /), and the page only ever sees <id>.
 *
 * Every SQL value is bound; field paths in where/orderBy are checked
 * (FIELD) and bound as JSON paths too. No runtime imports beyond the rules.
 */

import { isMine, rulesFromJson, type Rules } from "./db-rules.ts";

export type DbInfo = { ownerId: number; rules: Rules; rows: number; bytes: number; version: number; updatedAt: number };

export type Author = {
  sub: string;
  kind: "anonymous" | "email" | "aired" | "owner";
  name: string | null;
  email: string | null;
  /** The aired account of an aired-kind writer (never sent anywhere), for account deletion. */
  userId?: number | null;
  /** The writer's network, keyed (storedNet), for the per-network row quota (never sent anywhere). */
  net?: string | null;
};

/**
 * page_db_rows.net as stored: "k:" and the keyed network hash
 * (lib/visitor-key.ts networkKey). The prefix tells these apart from the
 * plain SHA-256 values rows had before, which migrations/0033 clears.
 *
 * Deliberate one-time effect: clearing those old values resets the
 * per-network lifetime row quota (limits.perNetwork) once, for rows written
 * before the change. They still count against the per-author quota and the
 * page's row cap, and a new keyed value can't be matched to an old plain one.
 */
export const STORED_NET_PREFIX = "k:";
export const storedNet = (network: string): string => `${STORED_NET_PREFIX}${network}`;

export type Editor = { sub: string; kind: Author["kind"]; name: string | null; email: string | null };

export type DbRow = {
  collection: string;
  id: string;
  author: string;
  authorKind: Author["kind"];
  authorName: string | null;
  authorEmail: string | null;
  /** Whoever wrote it last: the author until someone else changes it. */
  editor: Editor;
  /** Written under a private rule: its contents stay with its author, whatever the rules say now. */
  private: boolean;
  data: unknown;
  size: number;
  createdAt: number;
  updatedAt: number;
};

type Raw = {
  collection: string; doc_id: string; author: string; author_kind: string; author_name: string | null; author_email: string | null;
  editor: string; editor_kind: string; editor_name: string | null; editor_email: string | null; private: number;
  data: string; size: number; created_at: number; updated_at: number;
};

const COLUMNS = "collection, doc_id, author, author_kind, author_name, author_email, editor, editor_kind, editor_name, editor_email, private, data, size, created_at, updated_at";
const KINDS = ["anonymous", "email", "aired", "owner"];
const kindOf = (k: string): Author["kind"] => (KINDS.includes(k) ? k : "anonymous") as Author["kind"];

/** The owner's own writes carry this author. */
export const OWNER_AUTHOR: Author = { sub: "owner", kind: "owner", name: null, email: null };

function parse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** The id as stored: under me/, prefixed with the author. */
export function storedId(collection: string, author: string, id: string): string {
  return isMine(collection) ? `${author}/${id}` : id;
}

function publicId(collection: string, stored: string): string {
  if (!isMine(collection)) return stored;
  const slash = stored.indexOf("/");
  return slash < 0 ? stored : stored.slice(slash + 1);
}

const toRow = (r: Raw): DbRow => ({
  collection: r.collection,
  id: publicId(r.collection, r.doc_id),
  author: r.author,
  authorKind: kindOf(r.author_kind),
  authorName: r.author_name,
  authorEmail: r.author_email,
  editor: { sub: r.editor, kind: kindOf(r.editor_kind), name: r.editor_name, email: r.editor_email },
  private: r.private === 1,
  data: parse(r.data),
  size: r.size,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** A new document id: "d_" and 14 random characters. */
export function newDocId(): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return "d_" + btoa(s).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 14);
}

/** The page's database: rules, counters and version; null if it never had one. */
export async function getDb(db: D1Database, pageId: string): Promise<DbInfo | null> {
  const r = await db
    .prepare("SELECT owner_id, rules, rows, bytes, version, updated_at FROM page_db WHERE page_id = ?")
    .bind(pageId)
    .first<{ owner_id: number; rules: string; rows: number; bytes: number; version: number; updated_at: number }>();
  if (r === null) return null;
  return { ownerId: r.owner_id, rules: rulesFromJson(r.rules), rows: r.rows, bytes: r.bytes, version: r.version, updatedAt: r.updated_at };
}

/**
 * What a polling tab compares to see whether a collection it may read
 * changed: its row count and latest change, only over the rows it may see
 * (`author` for its own). Nothing about collections it can't read.
 */
export async function collectionStamp(db: D1Database, pageId: string, collection: string, author: string | null): Promise<string> {
  const r = author === null
    ? await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS u FROM page_db_rows WHERE page_id = ? AND collection = ?").bind(pageId, collection).first<{ n: number; u: number }>()
    : await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS u FROM page_db_rows WHERE page_id = ? AND collection = ? AND author = ?").bind(pageId, collection, author).first<{ n: number; u: number }>();
  return `${Number(r?.n ?? 0)}.${Number(r?.u ?? 0)}`;
}

/** Just the version, for a polling tab: one small read. */
export async function dbVersion(db: D1Database, pageId: string): Promise<number> {
  const r = await db.prepare("SELECT version FROM page_db WHERE page_id = ?").bind(pageId).first<{ version: number }>();
  return r?.version ?? 0;
}

/**
 * Replace the page's rules. `{}` turns the database off for the page (rows
 * stay until cleared). A page that changed hands starts over: rows written
 * under the old owner go.
 */
export async function setRules(db: D1Database, pageId: string, ownerId: number, rules: Rules, now: number): Promise<DbInfo> {
  const existing = await getDb(db, pageId);
  if (existing !== null && existing.ownerId !== ownerId) await deletePageDb(db, pageId);
  await db
    .prepare(
      `INSERT INTO page_db (page_id, owner_id, rules, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (page_id) DO UPDATE SET rules = excluded.rules, owner_id = excluded.owner_id, version = version + 1, updated_at = excluded.updated_at`,
    )
    .bind(pageId, ownerId, JSON.stringify(rules), now)
    .run();
  const info = await getDb(db, pageId);
  if (info === null) throw new Error("page_db write returned nothing");
  return info;
}

export type RowLimits = {
  rows: number;
  storedBytes: number;
  /** Rows one author, and one network, may have written on the page; absent for the owner. */
  perAuthor?: number;
  perNetwork?: number;
};

export type Prepared = { ok: true; json: string; size: number } | { ok: false; code: string; error: string };

export type WriteResult =
  | { ok: true; row: DbRow; created: boolean; version: number }
  | { ok: false; code: string; error: string };

const LIMIT_HIT: WriteResult = { ok: false, code: "limit", error: "This page's database is full. Its owner can clear rows or upgrade." };

export type WriteInput = {
  pageId: string;
  ownerId: number;
  collection: string;
  /** The id the page names (for me/, without the author). */
  id: string;
  author: Author;
  /**
   * create: a new row only (add). replace: create or replace (set).
   * merge: change an existing row's fields (update).
   */
  mode: "create" | "replace" | "merge";
  /** The new document JSON, given the existing row's data (null for a new row). */
  prepare: (existing: unknown | null) => Prepared;
  /** The rules' say, given the row's author as stored now (null for a new row). */
  check: (existingAuthor: string | null) => { ok: true } | { ok: false; code: string; error: string };
  limits: RowLimits;
  /** The collection's rule says private: the row stays private from then on. */
  private?: boolean;
  now: number;
};

const QUOTA_HIT: WriteResult = { ok: false, code: "limit", error: "You've saved as many rows on this page as one visitor can. Delete some first." };

/** Whether the writer still has room under the per-author and per-network quotas. */
async function underQuota(db: D1Database, pageId: string, author: Author, limits: RowLimits): Promise<boolean> {
  if (limits.perAuthor !== undefined) {
    const r = await db.prepare("SELECT COUNT(*) AS n FROM page_db_rows WHERE page_id = ? AND author = ?").bind(pageId, author.sub).first<{ n: number }>();
    if (Number(r?.n ?? 0) >= limits.perAuthor) return false;
  }
  if (limits.perNetwork !== undefined && author.net) {
    const r = await db.prepare("SELECT COUNT(*) AS n FROM page_db_rows WHERE page_id = ? AND net = ?").bind(pageId, author.net).first<{ n: number }>();
    if (Number(r?.n ?? 0) >= limits.perNetwork) return false;
  }
  return true;
}

export async function writeRow(db: D1Database, input: WriteInput): Promise<WriteResult> {
  const { pageId, ownerId, collection, id, author, mode, limits, now } = input;
  const key = storedId(collection, author.sub, id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await db
      .prepare(`SELECT ${COLUMNS} FROM page_db_rows WHERE page_id = ? AND collection = ? AND doc_id = ?`)
      .bind(pageId, collection, key)
      .first<Raw>();
    if (existing === null) {
      if (mode === "merge") return { ok: false, code: "not_found", error: "There's no row with that id to update." };
      const allowed = input.check(null);
      if (!allowed.ok) return allowed;
      const doc = input.prepare(null);
      if (!doc.ok) return doc;
      if (!(await underQuota(db, pageId, author, limits))) return QUOTA_HIT;
      const reserved = await db
        .prepare(
          `UPDATE page_db SET rows = rows + 1, bytes = bytes + ?, version = version + 1, updated_at = ?
           WHERE page_id = ? AND owner_id = ? AND rows < ? AND bytes + ? <= ? RETURNING version`,
        )
        .bind(doc.size, now, pageId, ownerId, limits.rows, doc.size, limits.storedBytes)
        .first<{ version: number }>();
      if (reserved === null) return LIMIT_HIT;
      let inserted: Raw | null = null;
      try {
        inserted = await db
          .prepare(
            `INSERT INTO page_db_rows (page_id, collection, doc_id, owner_id, author, author_kind, author_name, author_email, author_user_id,
               editor, editor_kind, editor_name, editor_email, editor_user_id, net, private, data, size, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (page_id, collection, doc_id) DO NOTHING RETURNING ${COLUMNS}`,
          )
          .bind(
            pageId, collection, key, ownerId, author.sub, author.kind, author.name, author.email, author.userId ?? null,
            author.sub, author.kind, author.name, author.email, author.userId ?? null, author.net ?? null, input.private ? 1 : 0, doc.json, doc.size, now, now,
          )
          .first<Raw>();
      } catch (err) {
        await release(db, pageId, 1, doc.size);
        throw err;
      }
      if (inserted !== null) return { ok: true, row: toRow(inserted), created: true, version: reserved.version };
      // Someone wrote the same id in between: give the room back and look again.
      await release(db, pageId, 1, doc.size);
      if (mode === "create") return { ok: false, code: "exists", error: "A row with that id already exists." };
      continue;
    }
    if (mode === "create") return { ok: false, code: "exists", error: "A row with that id already exists." };
    const allowed = input.check(existing.author);
    if (!allowed.ok) return allowed;
    const doc = input.prepare(parse(existing.data));
    if (!doc.ok) return doc;
    const delta = doc.size - existing.size;
    const reserved = await db
      .prepare("UPDATE page_db SET bytes = MAX(bytes + ?, 0), version = version + 1, updated_at = ? WHERE page_id = ? AND owner_id = ? AND bytes + ? <= ? RETURNING version")
      .bind(delta, now, pageId, ownerId, delta, limits.storedBytes)
      .first<{ version: number }>();
    if (reserved === null) return LIMIT_HIT;
    const updated = await db
      .prepare(
        `UPDATE page_db_rows SET data = ?, size = ?, updated_at = ?,
           editor = ?, editor_kind = ?, editor_name = ?, editor_email = ?, editor_user_id = ?, private = MAX(private, ?)
         WHERE page_id = ? AND collection = ? AND doc_id = ? AND updated_at = ? AND size = ? AND author = ? RETURNING ${COLUMNS}`,
      )
      .bind(
        doc.json, doc.size, Math.max(now, existing.updated_at + 1),
        author.sub, author.kind, author.name, author.email, author.userId ?? null, input.private ? 1 : 0,
        pageId, collection, key, existing.updated_at, existing.size, existing.author,
      )
      .first<Raw>();
    if (updated !== null) return { ok: true, row: toRow(updated), created: false, version: reserved.version };
    await db.prepare("UPDATE page_db SET bytes = MAX(bytes - ?, 0) WHERE page_id = ?").bind(delta, pageId).run();
  }
  return { ok: false, code: "busy", error: "That row kept changing. Try again." };
}

async function release(db: D1Database, pageId: string, rows: number, bytes: number): Promise<void> {
  await db.prepare("UPDATE page_db SET rows = MAX(rows - ?, 0), bytes = MAX(bytes - ?, 0) WHERE page_id = ?").bind(rows, bytes, pageId).run();
}

export type DeleteResult = { ok: true; deleted: boolean; version: number | null } | { ok: false; code: string; error: string };

/** Delete one row, if the rules (check) allow it for the row's author. */
export async function deleteRow(
  db: D1Database,
  input: { pageId: string; collection: string; id: string; author: string; check: (existingAuthor: string) => { ok: true } | { ok: false; code: string; error: string }; now: number },
): Promise<DeleteResult> {
  const key = storedId(input.collection, input.author, input.id);
  const existing = await db
    .prepare("SELECT author FROM page_db_rows WHERE page_id = ? AND collection = ? AND doc_id = ?")
    .bind(input.pageId, input.collection, key)
    .first<{ author: string }>();
  if (existing === null) return { ok: true, deleted: false, version: null };
  const allowed = input.check(existing.author);
  if (!allowed.ok) return allowed;
  const gone = await db
    .prepare("DELETE FROM page_db_rows WHERE page_id = ? AND collection = ? AND doc_id = ? AND author = ? RETURNING size")
    .bind(input.pageId, input.collection, key, existing.author)
    .first<{ size: number }>();
  if (gone === null) return { ok: true, deleted: false, version: null };
  const v = await db
    .prepare("UPDATE page_db SET rows = MAX(rows - 1, 0), bytes = MAX(bytes - ?, 0), version = version + 1, updated_at = ? WHERE page_id = ? RETURNING version")
    .bind(gone.size, input.now, input.pageId)
    .first<{ version: number }>();
  return { ok: true, deleted: true, version: v?.version ?? null };
}

// --- One round trip for a viewer's write ---------------------------------
//
// writeRow and deleteRow above take a D1 round trip per step (read the row,
// count the quotas, reserve room, write). Far from the primary each one is
// ~200 ms, so a published page's write reads the row alongside the page
// (storedRow), decides in JS what writeRow would (decideWrite), and sends
// the rest as one batch: `gates` first (the rate-limit slots, from
// lib/durable-limit.ts), then the write. A batch is one transaction, and
// each statement in it runs only while the one before it changed a row
// (`changes() = 1`), so a refused slot writes nothing, and the counters
// move only with the row. The batched write holds only if the row is still
// as storedRow read it; when it isn't (a race), or a cap or quota stops it,
// nothing but the slots was written, and writeRow or deleteRow runs from
// the start to give the exact answer, as it would have after the slots.

/** A row as a write sees it before deciding: who wrote it, what it holds, and the fields that say it hasn't changed since. */
export type StoredRow = { author: string; data: string; size: number; updatedAt: number };

/** The row a write would touch, read alongside the page. */
export async function storedRow(db: D1Database, pageId: string, collection: string, id: string, author: string): Promise<StoredRow | null> {
  const r = await db
    .prepare("SELECT author, data, size, updated_at FROM page_db_rows WHERE page_id = ? AND collection = ? AND doc_id = ?")
    .bind(pageId, collection, storedId(collection, author, id))
    .first<{ author: string; data: string; size: number; updated_at: number }>();
  return r === null ? null : { author: r.author, data: r.data, size: r.size, updatedAt: r.updated_at };
}

export type Refusal = { ok: false; code: string; error: string };

/** What writeRow decides before it touches anything, given the row as `stored`: a refusal, or the document to write. */
export function decideWrite(input: WriteInput, stored: StoredRow | null): { ok: true; doc: { json: string; size: number } } | Refusal {
  if (stored === null) {
    if (input.mode === "merge") return { ok: false, code: "not_found", error: "There's no row with that id to update." };
    const allowed = input.check(null);
    if (!allowed.ok) return allowed;
    const doc = input.prepare(null);
    return doc.ok ? { ok: true, doc } : doc;
  }
  if (input.mode === "create") return { ok: false, code: "exists", error: "A row with that id already exists." };
  const allowed = input.check(stored.author);
  if (!allowed.ok) return allowed;
  const doc = input.prepare(parse(stored.data));
  return doc.ok ? { ok: true, doc } : doc;
}

/**
 * The batch itself failed: D1 rolled all of it back, the gates (slots)
 * included. Thrown only for that, never for an error after a batch that
 * went through, so a caller can take the slots again on their own.
 */
export class BatchFailed extends Error {}

async function sendBatch(db: D1Database, statements: D1PreparedStatement[]): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (err) {
    throw new BatchFailed(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

/** A gate (a rate-limit slot) refused: nothing was written. `held` is its index. */
export type Held = { held: number };

const heldAt = (results: readonly D1Result[], gates: number): Held | null => {
  for (let i = 0; i < gates; i++) if ((results[i]?.results?.length ?? 0) === 0) return { held: i };
  return null;
};
const firstOf = <T>(r: D1Result | undefined): T | undefined => (r?.results as T[] | undefined)?.[0];

/**
 * The write decideWrite allowed, after `gates`, in one batch. Falls back
 * to writeRow (more round trips, the same answer) when the row changed
 * since `stored` was read, or a cap or quota is in the way.
 */
export async function writeRowBatched(
  db: D1Database, input: WriteInput, stored: StoredRow | null, doc: { json: string; size: number }, gates: readonly D1PreparedStatement[],
): Promise<WriteResult | Held> {
  const { pageId, ownerId, collection, id, author, limits, now } = input;
  const key = storedId(collection, author.sub, id);
  const after = gates.length > 0 ? " AND changes() = 1" : "";
  if (stored === null) {
    // writeRow's quotas, cap and insert as one statement, and the counters only if it went in.
    const quota: string[] = [];
    const quotaArgs: unknown[] = [];
    if (limits.perAuthor !== undefined) {
      quota.push(" AND (SELECT COUNT(*) FROM page_db_rows WHERE page_id = ? AND author = ?) < ?");
      quotaArgs.push(pageId, author.sub, limits.perAuthor);
    }
    if (limits.perNetwork !== undefined && author.net) {
      quota.push(" AND (SELECT COUNT(*) FROM page_db_rows WHERE page_id = ? AND net = ?) < ?");
      quotaArgs.push(pageId, author.net, limits.perNetwork);
    }
    const insert = db
      .prepare(
        `INSERT INTO page_db_rows (page_id, collection, doc_id, owner_id, author, author_kind, author_name, author_email, author_user_id,
           editor, editor_kind, editor_name, editor_email, editor_user_id, net, private, data, size, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM page_db WHERE page_id = ? AND owner_id = ? AND rows < ? AND bytes + ? <= ?)${quota.join("")}${after}
         ON CONFLICT (page_id, collection, doc_id) DO NOTHING RETURNING ${COLUMNS}`,
      )
      .bind(
        pageId, collection, key, ownerId, author.sub, author.kind, author.name, author.email, author.userId ?? null,
        author.sub, author.kind, author.name, author.email, author.userId ?? null, author.net ?? null, input.private ? 1 : 0, doc.json, doc.size, now, now,
        pageId, ownerId, limits.rows, doc.size, limits.storedBytes, ...quotaArgs,
      );
    const count = db
      .prepare("UPDATE page_db SET rows = rows + 1, bytes = bytes + ?, version = version + 1, updated_at = ? WHERE page_id = ? AND changes() = 1 RETURNING version")
      .bind(doc.size, now, pageId);
    const results = await sendBatch(db, [...gates, insert, count]);
    const held = heldAt(results, gates.length);
    if (held !== null) return held;
    const inserted = firstOf<Raw>(results[gates.length]);
    const counted = firstOf<{ version: number }>(results[gates.length + 1]);
    if (inserted !== undefined && counted !== undefined) return { ok: true, row: toRow(inserted), created: true, version: counted.version };
    // The insert and the count ran in one transaction: one without the other can't happen.
    if (inserted !== undefined) throw new Error("page_db count missing after an insert");
    return writeRow(db, input);
  }
  // writeRow's reserve and update, both only while the row is as `stored` read it.
  const delta = doc.size - stored.size;
  const unchanged = "page_id = ? AND collection = ? AND doc_id = ? AND updated_at = ? AND size = ? AND author = ?";
  const unchangedArgs = [pageId, collection, key, stored.updatedAt, stored.size, stored.author];
  const reserve = db
    .prepare(
      `UPDATE page_db SET bytes = MAX(bytes + ?, 0), version = version + 1, updated_at = ?
       WHERE page_id = ? AND owner_id = ? AND bytes + ? <= ?${after} AND EXISTS (SELECT 1 FROM page_db_rows WHERE ${unchanged}) RETURNING version`,
    )
    .bind(delta, now, pageId, ownerId, delta, limits.storedBytes, ...unchangedArgs);
  const update = db
    .prepare(
      `UPDATE page_db_rows SET data = ?, size = ?, updated_at = ?,
         editor = ?, editor_kind = ?, editor_name = ?, editor_email = ?, editor_user_id = ?, private = MAX(private, ?)
       WHERE ${unchanged} AND changes() = 1 RETURNING ${COLUMNS}`,
    )
    .bind(
      doc.json, doc.size, Math.max(now, stored.updatedAt + 1),
      author.sub, author.kind, author.name, author.email, author.userId ?? null, input.private ? 1 : 0,
      ...unchangedArgs,
    );
  const results = await sendBatch(db, [...gates, reserve, update]);
  const held = heldAt(results, gates.length);
  if (held !== null) return held;
  const reserved = firstOf<{ version: number }>(results[gates.length]);
  const updated = firstOf<Raw>(results[gates.length + 1]);
  if (reserved !== undefined && updated !== undefined) return { ok: true, row: toRow(updated), created: false, version: reserved.version };
  // Same transaction, same condition: a reserve without its update can't happen; give it back if it ever does.
  if (reserved !== undefined) await db.prepare("UPDATE page_db SET bytes = MAX(bytes - ?, 0) WHERE page_id = ?").bind(delta, pageId).run();
  return writeRow(db, input);
}

type DeleteInput = Parameters<typeof deleteRow>[1];

/**
 * A delete the rules allow (the caller checked `storedAuthor`), after
 * `gates`, in one batch: the counters come down by the row's own size,
 * then the row goes. Falls back to deleteRow when the row went or changed
 * hands in between.
 */
export async function deleteRowBatched(db: D1Database, input: DeleteInput, storedAuthor: string, gates: readonly D1PreparedStatement[]): Promise<DeleteResult | Held> {
  const key = storedId(input.collection, input.author, input.id);
  const after = gates.length > 0 ? " AND changes() = 1" : "";
  const row = "page_id = ? AND collection = ? AND doc_id = ? AND author = ?";
  const rowArgs = [input.pageId, input.collection, key, storedAuthor];
  const uncount = db
    .prepare(
      `UPDATE page_db SET rows = MAX(rows - 1, 0), bytes = MAX(bytes - (SELECT size FROM page_db_rows WHERE ${row}), 0), version = version + 1, updated_at = ?
       WHERE page_id = ?${after} AND EXISTS (SELECT 1 FROM page_db_rows WHERE ${row}) RETURNING version`,
    )
    .bind(...rowArgs, input.now, input.pageId, ...rowArgs);
  const remove = db.prepare(`DELETE FROM page_db_rows WHERE ${row} AND changes() = 1 RETURNING size`).bind(...rowArgs);
  const results = await sendBatch(db, [...gates, uncount, remove]);
  const held = heldAt(results, gates.length);
  if (held !== null) return held;
  const counted = firstOf<{ version: number }>(results[gates.length]);
  if (counted !== undefined && firstOf(results[gates.length + 1]) !== undefined) return { ok: true, deleted: true, version: counted.version };
  if (counted !== undefined) throw new Error("page_db row missing after its count came down");
  return deleteRow(db, input);
}

/** One row by the id the page names; `author` picks the viewer's own under me/. */
export async function getRow(db: D1Database, pageId: string, collection: string, id: string, author: string): Promise<DbRow | null> {
  const r = await db
    .prepare(`SELECT ${COLUMNS} FROM page_db_rows WHERE page_id = ? AND collection = ? AND doc_id = ?`)
    .bind(pageId, collection, storedId(collection, author, id))
    .first<Raw>();
  return r === null ? null : toRow(r);
}

/** A field a query names: a top-level field or a dotted path, up to 4 deep. */
export const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,63}(?:\.[A-Za-z_][A-Za-z0-9_]{0,63}){0,3}$/;
const META_FIELDS = new Set(["created_at", "updated_at"]);
const OPS = new Set(["==", "!=", "<", "<=", ">", ">="]);

export type Where = { field: string; op: string; value: unknown };
export type Query = {
  /** Only this author's rows (self rules, me/); null for everyone's. */
  author: string | null;
  where: Where[];
  orderBy: { field: string; dir: "asc" | "desc" } | null;
  limit: number;
  /** Owner pagination, newest first: rows created before this. */
  before?: { createdAt: number; storedId: string } | null;
};

export type QueryCheck = { ok: true } | { ok: false; error: string };

/** Whether a query's fields, operators and values are ones we take. */
export function checkQuery(q: Pick<Query, "where" | "orderBy">): QueryCheck {
  for (const w of q.where) {
    if (typeof w.field !== "string" || !(FIELD.test(w.field) || META_FIELDS.has(w.field))) return { ok: false, error: "where() takes a field name like \"done\" or \"owner.name\"." };
    if (!OPS.has(w.op)) return { ok: false, error: 'where() takes one of == != < <= > >=.' };
    const t = typeof w.value;
    if (!(w.value === null || t === "string" || t === "number" || t === "boolean")) return { ok: false, error: "where() compares with a string, number, true, false or null." };
    if (t === "number" && !Number.isFinite(w.value as number)) return { ok: false, error: "where() numbers must be finite." };
    if (t === "string" && (w.value as string).length > 1000) return { ok: false, error: "where() strings are at most 1000 characters." };
    if (w.value === null && w.op !== "==" && w.op !== "!=") return { ok: false, error: "Compare null only with == or !=." };
  }
  if (q.orderBy !== null) {
    if (!(FIELD.test(q.orderBy.field) || META_FIELDS.has(q.orderBy.field))) return { ok: false, error: "orderBy() takes a field name." };
    if (q.orderBy.dir !== "asc" && q.orderBy.dir !== "desc") return { ok: false, error: 'orderBy() direction is "asc" or "desc".' };
  }
  return { ok: true };
}

function fieldExpr(field: string, args: unknown[]): string {
  if (META_FIELDS.has(field)) return field;
  args.push(`$.${field}`);
  return "json_extract(data, ?)";
}

/** Rows of one collection. The caller has checked the query (checkQuery) and the read rule. */
export async function listRows(db: D1Database, pageId: string, collection: string, q: Query): Promise<DbRow[]> {
  const where = ["page_id = ?", "collection = ?"];
  const args: unknown[] = [pageId, collection];
  if (q.author !== null) {
    where.push("author = ?");
    args.push(q.author);
  }
  for (const w of q.where) {
    const expr = fieldExpr(w.field, args);
    if (w.value === null) {
      where.push(`${expr} ${w.op === "==" ? "IS NULL" : "IS NOT NULL"}`);
      continue;
    }
    const op = w.op === "==" ? "=" : w.op;
    where.push(`${expr} ${op} ?`);
    args.push(typeof w.value === "boolean" ? (w.value ? 1 : 0) : w.value);
  }
  if (q.before) {
    where.push("(created_at < ? OR (created_at = ? AND doc_id < ?))");
    args.push(q.before.createdAt, q.before.createdAt, q.before.storedId);
  }
  let order = "created_at ASC, doc_id ASC";
  if (q.before !== undefined) order = "created_at DESC, doc_id DESC";
  if (q.orderBy !== null) {
    const dir = q.orderBy.dir === "desc" ? "DESC" : "ASC";
    order = `${fieldExpr(q.orderBy.field, args)} ${dir}, doc_id ${dir}`;
  }
  const rows = await db
    .prepare(`SELECT ${COLUMNS} FROM page_db_rows WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`)
    .bind(...args, q.limit)
    .all<Raw>();
  return (rows.results ?? []).map(toRow);
}

/** How many rows of a collection a query would see (owner counts on private rules). */
export async function countRows(db: D1Database, pageId: string, collection: string): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM page_db_rows WHERE page_id = ? AND collection = ?").bind(pageId, collection).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

export type CollectionSummary = { collection: string; rows: number; bytes: number; updatedAt: number };

/** Every collection that holds rows, with counts. */
export async function collectionSummaries(db: D1Database, pageId: string): Promise<CollectionSummary[]> {
  const { results } = await db
    .prepare("SELECT collection, COUNT(*) AS n, COALESCE(SUM(size), 0) AS b, MAX(updated_at) AS u FROM page_db_rows WHERE page_id = ? GROUP BY collection ORDER BY collection")
    .bind(pageId)
    .all<{ collection: string; n: number; b: number; u: number }>();
  return (results ?? []).map((r) => ({ collection: r.collection, rows: Number(r.n), bytes: Number(r.b), updatedAt: Number(r.u) }));
}

/** The cursor of the owner's list: the last row's created_at and stored id. */
export function encodeRowCursor(r: DbRow): string {
  return btoa(JSON.stringify([r.createdAt, storedId(r.collection, r.author, r.id)])).replace(/=+$/, "");
}

export function decodeRowCursor(s: string | null | undefined): { createdAt: number; storedId: string } | null {
  if (!s || s.length > 300) return null;
  try {
    const v = JSON.parse(atob(s)) as unknown;
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "number" || typeof v[1] !== "string" || v[1].length > 140) return null;
    return { createdAt: v[0], storedId: v[1] };
  } catch {
    return null;
  }
}

/** Clear one collection, or every collection when null. Returns how many rows went. */
export async function clearRows(db: D1Database, pageId: string, collection: string | null, now: number): Promise<number> {
  const res = collection === null
    ? await db.prepare("DELETE FROM page_db_rows WHERE page_id = ? RETURNING size").bind(pageId).all<{ size: number }>()
    : await db.prepare("DELETE FROM page_db_rows WHERE page_id = ? AND collection = ? RETURNING size").bind(pageId, collection).all<{ size: number }>();
  const rows = res.results ?? [];
  const bytes = rows.reduce((n, r) => n + r.size, 0);
  await db
    .prepare("UPDATE page_db SET rows = MAX(rows - ?, 0), bytes = MAX(bytes - ?, 0), version = version + 1, updated_at = ? WHERE page_id = ?")
    .bind(rows.length, bytes, now, pageId)
    .run();
  return rows.length;
}

/** A page is deleted: its database goes with it. */
export async function deletePageDb(db: D1Database, pageId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM page_db_rows WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM page_db WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM page_datasets WHERE page_id = ?").bind(pageId),
  ]);
}

/**
 * Housekeeping: rows, rules and datasets of pages that are deleted,
 * expired, no longer owned or owned by someone else now. Up to `max` rows
 * a run. Returns how many rows went.
 */
export async function prunePageDb(db: D1Database, nowMs: number, max = 2_000): Promise<number> {
  const gone = `(p.deleted_at IS NOT NULL OR p.owner_id IS NULL OR p.owner_id <> x.owner_id OR (p.expires_at IS NOT NULL AND p.expires_at <= ?))`;
  const rows = await db
    .prepare(
      `DELETE FROM page_db_rows WHERE rowid IN (
         SELECT x.rowid FROM page_db_rows x JOIN pages p ON p.id = x.page_id WHERE ${gone} LIMIT ?
       ) RETURNING page_id`,
    )
    .bind(nowMs, max)
    .all<{ page_id: string }>();
  await db.prepare(`DELETE FROM page_db WHERE page_id IN (SELECT x.page_id FROM page_db x JOIN pages p ON p.id = x.page_id WHERE ${gone} LIMIT 500)`).bind(nowMs).run();
  await db
    .prepare(`DELETE FROM page_datasets WHERE rowid IN (SELECT x.rowid FROM page_datasets x JOIN pages p ON p.id = x.page_id WHERE ${gone} LIMIT 500)`)
    .bind(nowMs)
    .run();
  return (rows.results ?? []).length;
}
