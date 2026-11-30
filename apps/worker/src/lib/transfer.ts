/**
 * Page ownership transfer (migrations/0036_transfers_thumbnails.sql,
 * routes/transfers.ts): the owner offers pages to an email address; someone
 * signed in to aired with that verified address accepts (or declines) from
 * the link in the email, the dashboard or `aired transfer accept <code>`.
 * Nothing moves until then. Workspaces aren't here yet, so it's account to
 * account.
 *
 * The rules, and why:
 *   - Only the signed-in owner offers (website, CLI, API key or a connected
 *     app as them). An update token can't: it's a bearer secret for editing
 *     one page's content, often kept in an agent's config or a CI job, and
 *     handing the page (its analytics, its recipients' addresses, its data)
 *     to another account is an account-level decision.
 *   - The offer never says whether the address has an account: aired doesn't
 *     look it up when the offer is made, the answer and the email sent are
 *     the same either way, and the plan check waits for the accept (where
 *     only the recipient sees it). A recipient without an account is asked
 *     to sign in with that address; the offer waits for its 7 days.
 *   - The code in the link is 32 random bytes, kept only as its SHA-256,
 *     good for one decision and 7 days. Possession isn't enough to accept:
 *     the accept also needs a session whose account has that address as a
 *     verified sign-in email, and never an API key or a connected app (an
 *     agent can offer as the owner, never accept for anyone). Decline needs
 *     only the code: it just closes the offer.
 *   - On accept, in one D1 batch: the pages, their versions (keyed by page),
 *     analytics, recipient links and opens, comments, responses and live
 *     data, aired.db rows and datasets, "only these people" lists, alerts and
 *     data sources all become the new owner's. The update token is replaced
 *     with one nobody holds, so the old owner's copy (in their CLI or an
 *     agent) stops working; the new owner works through their account.
 *   - Secrets stay with the account that made them. A data source with a
 *     token or an MCP sign-in of the old owner moves without it, paused and
 *     marked to reconnect: the new owner never gets to call someone else's
 *     Airtable or MCP server as them. The old owner's MCP sign-ins
 *     (source_connections) stay theirs. Viewers' own sign-ins on the pages
 *     (per-viewer sources) are dropped and revoked: they agreed to the old
 *     owner's page; they reconnect if they want to.
 *   - Design systems stay with the old owner: a page's look was copied into
 *     its HTML at publish, so it doesn't change; its logo link points at the
 *     old owner's design system until the new owner republishes with theirs.
 *   - The plan: a page bigger than the new owner's plan holds blocks the
 *     accept, with the reason (they can upgrade and accept, or decline).
 *     Pro-only settings move as they are and follow the new owner's plan,
 *     the same rule as a lapsed Pro plan: nothing is deleted, features the
 *     plan lacks stay dormant until it has them.
 *
 * Only type imports, so tests run the real SQL over node:sqlite.
 */

export const TRANSFER_LIMITS = {
  /** Pages in one offer. */
  maxPages: 50,
  /** How long an offer stays open. */
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  /** Pending offers one account may have open at once. */
  pendingPerOwner: 25,
  /** Offers to one address a day, from every account together (no inbox flooding). */
  perAddressDay: 10,
  /** Decided and expired offers are removed this long after. */
  keepMs: 30 * 24 * 60 * 60 * 1000,
};

export type TransferStatus = "pending" | "accepted" | "declined" | "cancelled" | "expired" | "failed";

export type TransferRow = {
  id: string;
  fromOwner: number;
  toEmail: string;
  status: TransferStatus;
  toUserId: number | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
};

export type TransferItem = { pageId: string; title: string | null; size: number; moved: boolean };

type DbTransfer = {
  id: string;
  from_owner: number;
  to_email: string;
  status: string;
  to_user_id: number | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
};

/** A stored offer as callers see it: a pending one past its time is expired. */
function fromDb(r: DbTransfer, now: number): TransferRow {
  const stored = (["pending", "accepted", "declined", "cancelled", "failed"] as const).find((s) => s === r.status) ?? "failed";
  return {
    id: r.id,
    fromOwner: r.from_owner,
    toEmail: r.to_email,
    status: stored === "pending" && r.expires_at <= now ? "expired" : stored,
    toUserId: r.to_user_id,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
  };
}

const T_COLUMNS = "id, from_owner, to_email, status, to_user_id, created_at, expires_at, decided_at";

/**
 * An address as offers keep it: trimmed, lower-cased, one plain address with
 * no display name, comments, line breaks or list separators (so it can't
 * carry another header or a second recipient), or null.
 */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const e = raw.trim().toLowerCase();
  if (e.length < 3 || e.length > 254) return null;
  // Printable ASCII only, and none of the characters that separate or quote addresses.
  if (!/^[\x21-\x7e]+$/.test(e) || /[<>()[\]\\,;:"'`]/.test(e)) return null;
  const at = e.lastIndexOf("@");
  if (at < 1 || at !== e.indexOf("@")) return null;
  const local = e.slice(0, at);
  const domain = e.slice(at + 1);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  if (!/^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  return e;
}

/** An address shown to someone who isn't signed in as it: the first letter and the domain. */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at < 1) return "•••";
  return `${email[0]}•••${email.slice(at)}`;
}

const B64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The one-use code in the email link: "tr_" and 32 random bytes, base64url. */
export function newOfferCode(): string {
  return `tr_${B64(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** Whether a string could be an offer code at all (checked before hashing or a lookup). */
export function isOfferCode(code: unknown): code is string {
  return typeof code === "string" && /^tr_[A-Za-z0-9_-]{43}$/.test(code);
}

export function newTransferId(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  return "tf_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => abc[x % abc.length]).join("");
}

/** SHA-256 hex, as the code is stored. */
export async function hashCode(code: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A token hash nobody holds the token for: the pages' new update token hash after a transfer. */
export function unusableTokenHash(): string {
  return `transferred-${Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// --- Offers ------------------------------------------------------------------------

/** Of these pages, the ones already in an open offer. */
export async function pagesOnOffer(db: D1Database, ids: string[], now: number): Promise<string[]> {
  if (ids.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT DISTINCT i.page_id AS id FROM page_transfer_items i JOIN page_transfers t ON t.id = i.transfer_id
       WHERE t.status = 'pending' AND t.expires_at > ? AND i.page_id IN (${ids.map(() => "?").join(", ")})`,
    )
    .bind(now, ...ids)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** Open offers this account has now. */
export async function openOffers(db: D1Database, owner: number, now: number): Promise<number> {
  const r = await db.prepare("SELECT count(*) AS n FROM page_transfers WHERE from_owner = ? AND status = 'pending' AND expires_at > ?").bind(owner, now).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

/** Offers to this address in the last day, from anyone. */
export async function offersToAddress(db: D1Database, email: string, now: number): Promise<number> {
  const r = await db.prepare("SELECT count(*) AS n FROM page_transfers WHERE to_email = ? AND created_at > ?").bind(email, now - 86_400_000).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

export async function createOffer(
  db: D1Database,
  offer: { id: string; fromOwner: number; email: string; codeHash: string; pages: Array<{ id: string; title: string | null; size: number }>; now: number },
): Promise<TransferRow> {
  const expiresAt = offer.now + TRANSFER_LIMITS.ttlMs;
  await db.batch([
    db
      .prepare("INSERT INTO page_transfers (id, from_owner, to_email, token_hash, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
      .bind(offer.id, offer.fromOwner, offer.email, offer.codeHash, offer.now, expiresAt),
    ...offer.pages.map((p) =>
      db.prepare("INSERT INTO page_transfer_items (transfer_id, page_id, title, size) VALUES (?, ?, ?, ?)").bind(offer.id, p.id, p.title, p.size),
    ),
  ]);
  return { id: offer.id, fromOwner: offer.fromOwner, toEmail: offer.email, status: "pending", toUserId: null, createdAt: offer.now, expiresAt, decidedAt: null };
}

/** Undo an offer whose email couldn't be sent. */
export async function removeOffer(db: D1Database, id: string): Promise<void> {
  await db.batch([db.prepare("DELETE FROM page_transfer_items WHERE transfer_id = ?").bind(id), db.prepare("DELETE FROM page_transfers WHERE id = ?").bind(id)]);
}

export async function offerByCode(db: D1Database, code: string, now: number): Promise<TransferRow | null> {
  if (!isOfferCode(code)) return null;
  const r = await db.prepare(`SELECT ${T_COLUMNS} FROM page_transfers WHERE token_hash = ?`).bind(await hashCode(code)).first<DbTransfer>();
  return r === null ? null : fromDb(r, now);
}

export async function offerById(db: D1Database, id: string, now: number): Promise<TransferRow | null> {
  const r = await db.prepare(`SELECT ${T_COLUMNS} FROM page_transfers WHERE id = ?`).bind(id).first<DbTransfer>();
  return r === null ? null : fromDb(r, now);
}

export async function offerItems(db: D1Database, id: string): Promise<TransferItem[]> {
  const { results } = await db
    .prepare("SELECT page_id, title, size, moved FROM page_transfer_items WHERE transfer_id = ? ORDER BY page_id")
    .bind(id)
    .all<{ page_id: string; title: string | null; size: number; moved: number }>();
  return results.map((r) => ({ pageId: r.page_id, title: r.title, size: Number(r.size), moved: r.moved === 1 }));
}

/** This account's offers, newest first, with their pages. */
export async function listOffers(db: D1Database, owner: number, now: number, limit = 50): Promise<Array<TransferRow & { items: TransferItem[] }>> {
  const { results } = await db
    .prepare(`SELECT ${T_COLUMNS} FROM page_transfers WHERE from_owner = ? ORDER BY created_at DESC LIMIT ?`)
    .bind(owner, limit)
    .all<DbTransfer>();
  const out: Array<TransferRow & { items: TransferItem[] }> = [];
  for (const r of results) out.push({ ...fromDb(r, now), items: await offerItems(db, r.id) });
  return out;
}

/** Close an open offer: the owner cancels, or the recipient declines. False when it wasn't open. */
export async function closeOffer(db: D1Database, id: string, status: "cancelled" | "declined", now: number, owner?: number): Promise<boolean> {
  const r = await db
    .prepare(`UPDATE page_transfers SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?${owner !== undefined ? " AND from_owner = ?" : ""}`)
    .bind(status, now, id, now, ...(owner !== undefined ? [owner] : []))
    .run();
  return r.meta.changes === 1;
}

/** Whether this account signs in with this address, verified by the provider. */
export async function hasVerifiedEmail(db: D1Database, userId: number, email: string): Promise<boolean> {
  const r = await db
    .prepare("SELECT 1 AS x FROM identities WHERE user_id = ? AND lower(email) = ? AND email_verified = 1 LIMIT 1")
    .bind(userId, email.toLowerCase())
    .first<{ x: number }>();
  return r !== null;
}

/** The addresses this account signs in with (any provider), lower-cased: an owner can't offer to themself. */
export async function ownEmails(db: D1Database, userId: number): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT DISTINCT lower(email) AS email FROM identities WHERE user_id = ? AND email IS NOT NULL UNION SELECT lower(email) FROM users WHERE id = ? AND email IS NOT NULL")
    .bind(userId, userId)
    .all<{ email: string }>();
  return results.map((r) => r.email);
}

// --- Accept --------------------------------------------------------------------------

/** Every table keyed by page and owner whose rows move with the page, as they are. */
export const OWNED_TABLES = [
  "responses",
  "page_data",
  "page_db",
  "page_db_rows",
  "page_datasets",
  "page_access",
  "access_log",
  "recipient_links",
  "page_opens",
  "open_alerts",
  "open_alert_queue",
  "source_runs",
  "page_data_settings",
  "comment_threads",
  "comment_replies",
] as const;

/** The data sources that hold the old owner's secrets: their own token, or an MCP sign-in of theirs. */
const HOLDS_SECRETS = "(secrets IS NOT NULL OR (json_valid(config) AND json_extract(config, '$.connection') IS NOT NULL))";

export const RECONNECT_ERROR = "Reconnect: this page changed owner, and the previous owner's token or sign-in didn't move with it.";

/** The sources that will need reconnecting, read before the accept: what the answer tells the new owner. */
export async function sourcesToReconnect(db: D1Database, pageIds: string[]): Promise<Array<{ pageId: string; id: string; name: string; kind: string }>> {
  if (pageIds.length === 0) return [];
  const { results } = await db
    .prepare(`SELECT page_id, id, name, kind FROM page_sources WHERE ${HOLDS_SECRETS} AND page_id IN (${pageIds.map(() => "?").join(", ")})`)
    .bind(...pageIds)
    .all<{ page_id: string; id: string; name: string; kind: string }>();
  return results.map((r) => ({ pageId: r.page_id, id: r.id, name: r.name, kind: r.kind }));
}

/**
 * The accept, as one batch: it commits whole or not at all. The first
 * statement takes the offer (only if it's still open) and writes this
 * accept's nonce; the second marks the pages that move, only under that
 * nonce and only those still live and still the old owner's; every other
 * statement moves rows of the marked pages only. So a second accept, a
 * cancel or an expiry in between moves nothing.
 *
 * `pagesStatement` is pages-store.ts transferPagesStatement (the pages row
 * itself, with RETURNING), passed in so this file keeps no runtime imports;
 * it goes last.
 */
export function acceptStatements(
  db: D1Database,
  a: { transfer: TransferRow; toUser: number; nonce: string; pageIds: string[]; tokenHash: string; now: number },
  pagesStatement: D1PreparedStatement,
): D1PreparedStatement[] {
  const { transfer: t, toUser, nonce, pageIds, tokenHash, now } = a;
  const moved = "SELECT page_id FROM page_transfer_items WHERE transfer_id = ? AND moved = 1";
  const list = pageIds.map(() => "?").join(", ");
  return [
    db
      .prepare("UPDATE page_transfers SET status = 'accepted', to_user_id = ?, nonce = ?, decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?")
      .bind(toUser, nonce, now, t.id, now),
    db
      .prepare(
        `UPDATE page_transfer_items SET moved = 1 WHERE transfer_id = ?
           AND EXISTS (SELECT 1 FROM page_transfers WHERE id = ? AND nonce = ?)
           AND page_id IN (SELECT id FROM pages WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?))
           AND page_id IN (${list})`,
      )
      .bind(t.id, t.id, nonce, t.fromOwner, now, ...pageIds),
    // Viewers' own sign-ins and rows on these pages (per-viewer sources): dropped.
    db
      .prepare(`DELETE FROM source_connections WHERE principal_kind = 'viewer' AND instr(principal_id, '/') > 1 AND substr(principal_id, 1, instr(principal_id, '/') - 1) IN (${moved})`)
      .bind(t.id),
    db.prepare(`DELETE FROM viewer_sources WHERE page_id IN (${moved})`).bind(t.id),
    // Sources holding the old owner's secrets move without them, paused, to reconnect.
    db
      .prepare(
        `UPDATE page_sources SET owner_id = ?, secrets = NULL,
           config = CASE WHEN json_valid(config) THEN json_remove(config, '$.connection') ELSE config END,
           paused = 1, next_run_at = NULL, lease_until = NULL, last_status = 'error', last_error = ?, updated_at = ?
         WHERE page_id IN (${moved}) AND ${HOLDS_SECRETS}`,
      )
      .bind(toUser, RECONNECT_ERROR, now, t.id),
    db.prepare(`UPDATE page_sources SET owner_id = ? WHERE page_id IN (${moved})`).bind(toUser, t.id),
    ...OWNED_TABLES.map((table) => db.prepare(`UPDATE ${table} SET owner_id = ? WHERE page_id IN (${moved})`).bind(toUser, t.id)),
    // The old owner's dashboard pins of these pages.
    db.prepare(`DELETE FROM page_pins WHERE page_id IN (${moved})`).bind(t.id),
    // Pages from before D1 pages still have a claims row: it follows.
    db.prepare(`UPDATE page_claims SET owner_id = ?, token_hash = ?, claimed_at = ? WHERE page_id IN (${moved})`).bind(toUser, tokenHash, now, t.id),
    pagesStatement,
  ];
}

/** Whether this accept's batch won: the offer carries its nonce. */
export async function acceptWon(db: D1Database, id: string, nonce: string): Promise<boolean> {
  const r = await db.prepare("SELECT 1 AS x FROM page_transfers WHERE id = ? AND nonce = ? AND status = 'accepted'").bind(id, nonce).first<{ x: number }>();
  return r !== null;
}

/** An accept that found nothing left to move: the offer is closed as failed. */
export async function failOffer(db: D1Database, id: string, now: number): Promise<void> {
  await db.prepare("UPDATE page_transfers SET status = 'failed', decided_at = ? WHERE id = ? AND status = 'pending'").bind(now, id).run();
}

/** Housekeeping: decided and expired offers older than keepMs go, with their items. */
export async function pruneTransfers(db: D1Database, now: number): Promise<number> {
  const before = now - TRANSFER_LIMITS.keepMs;
  const { results } = await db
    .prepare("SELECT id FROM page_transfers WHERE (status <> 'pending' AND coalesce(decided_at, created_at) < ?) OR (status = 'pending' AND expires_at < ?) LIMIT 200")
    .bind(before, before)
    .all<{ id: string }>();
  if (results.length === 0) return 0;
  const ids = results.map((r) => r.id);
  const marks = ids.map(() => "?").join(", ");
  await db.batch([
    db.prepare(`DELETE FROM page_transfer_items WHERE transfer_id IN (${marks})`).bind(...ids),
    db.prepare(`DELETE FROM page_transfers WHERE id IN (${marks})`).bind(...ids),
  ]);
  return ids.length;
}

/** The pages an offer can't move to this plan: bigger than it holds. */
export function tooBig(items: ReadonlyArray<{ pageId: string; title: string | null; size: number }>, maxBytes: number): Array<{ pageId: string; title: string | null; size: number }> {
  return items.filter((i) => i.size > maxBytes);
}

/** An offer as its sender sees it. */
export function offerOut(t: TransferRow, items: TransferItem[]): Record<string, unknown> {
  return {
    id: t.id,
    email: t.toEmail,
    status: t.status,
    pages: items.map((i) => ({ id: i.pageId, title: i.title, ...(t.status === "accepted" ? { moved: i.moved } : {}) })),
    created_at: new Date(t.createdAt).toISOString(),
    expires_at: new Date(t.expiresAt).toISOString(),
    decided_at: t.decidedAt === null ? null : new Date(t.decidedAt).toISOString(),
  };
}

/** One line of text with no line breaks or control characters, at most `max` long: names and titles in emails. */
export function oneLine(s: string | null | undefined, max: number): string {
  // eslint-disable-next-line no-control-regex
  const clean = (s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + "…" : clean;
}
