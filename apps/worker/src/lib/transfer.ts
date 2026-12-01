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
 *     data sources all become the new owner's. They leave the old owner's
 *     data rooms (a lock to rooms is the page's and stays) and the gallery
 *     (the new owner switches it back on). The update token is replaced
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
 * Abuse limits: an offer made outside the website (API key, CLI, MCP app)
 * can't be accepted for 24 hours, and the owner is emailed about it, so a
 * leaked key or an agent acting on something it read can't give pages away
 * before the owner can cancel. Each account sends at most 20 offers a day (5
 * on Free or in its first week), and the email names the sender only by
 * their verified address and the pages only by count: it can't carry a
 * stranger's chosen words to an inbox.
 *
 * Imports only source-mask.ts (itself import-free), so tests run the real SQL
 * over node:sqlite.
 */

import { looksSecretPath, maskSecretPath } from "./source-mask.ts";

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
  /** An offer made outside the website can be accepted only after this long. */
  holdMs: 24 * 60 * 60 * 1000,
  /** Offers one account may send a day… */
  perOwnerDay: 20,
  /** …or on Free, or in the account's first week. */
  perOwnerDayLimited: 5,
  newAccountMs: 7 * 24 * 60 * 60 * 1000,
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
  /** Unix ms before which it can't be accepted (0: no hold). */
  acceptAfter: number;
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
  accept_after: number;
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
    acceptAfter: Number(r.accept_after ?? 0),
  };
}

const T_COLUMNS = "id, from_owner, to_email, status, to_user_id, created_at, expires_at, decided_at, accept_after";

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

/** Offers this account made in the last day, whatever became of them. */
export async function offersByOwnerToday(db: D1Database, owner: number, now: number): Promise<number> {
  const r = await db.prepare("SELECT count(*) AS n FROM page_transfers WHERE from_owner = ? AND created_at > ?").bind(owner, now - 86_400_000).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

/** Offers to this address in the last day, from anyone. */
export async function offersToAddress(db: D1Database, email: string, now: number): Promise<number> {
  const r = await db.prepare("SELECT count(*) AS n FROM page_transfers WHERE to_email = ? AND created_at > ?").bind(email, now - 86_400_000).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

export async function createOffer(
  db: D1Database,
  offer: { id: string; fromOwner: number; email: string; codeHash: string; pages: Array<{ id: string; title: string | null; size: number }>; now: number; hold: boolean },
): Promise<TransferRow> {
  const expiresAt = offer.now + TRANSFER_LIMITS.ttlMs;
  const acceptAfter = offer.hold ? offer.now + TRANSFER_LIMITS.holdMs : 0;
  await db.batch([
    db
      .prepare("INSERT INTO page_transfers (id, from_owner, to_email, token_hash, status, created_at, expires_at, accept_after) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)")
      .bind(offer.id, offer.fromOwner, offer.email, offer.codeHash, offer.now, expiresAt, acceptAfter),
    ...offer.pages.map((p) =>
      db.prepare("INSERT INTO page_transfer_items (transfer_id, page_id, title, size) VALUES (?, ?, ?, ?)").bind(offer.id, p.id, p.title, p.size),
    ),
  ]);
  return { id: offer.id, fromOwner: offer.fromOwner, toEmail: offer.email, status: "pending", toUserId: null, createdAt: offer.now, expiresAt, decidedAt: null, acceptAfter };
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
  "page_reading",
  "source_runs",
  "page_data_settings",
  "comment_threads",
  "comment_replies",
] as const;

export const RECONNECT_ERROR = "Reconnect: this page changed owner, and the previous owner's token, sign-in or private address didn't move with it.";

/** A sheet link stands for the whole spreadsheet (anyone with it can open it): it never moves. */
const SHEET_PLACEHOLDER = "https://docs.google.com/spreadsheets/d/•••";

/**
 * Whether an address might carry a key, judged conservatively for a
 * transfer (key patterns miss some, like Azure's ?code=): any query string,
 * any path part that looks like a key (source-mask.ts), or any path part of
 * 16 characters or more that isn't a plain word (letters, with hyphens or a
 * file extension).
 */
export function addressMayHoldKey(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return true;
  }
  if (u.search !== "" || u.username !== "" || u.password !== "") return true;
  if (looksSecretPath(url)) return true;
  return u.pathname.split("/").some((seg) => seg.length >= 16 && !PLAIN_WORD.test(seg));
}

const PLAIN_WORD = /^[A-Za-z]+(?:-[A-Za-z]+)*(?:\.[A-Za-z]{1,8})?$/;

/** An address with its query string and any key-like or long, word-less path part shown as •••. */
export function maskAddress(url: string): string {
  try {
    const u = new URL(url);
    u.search = "";
    u.username = "";
    u.password = "";
    u.pathname = u.pathname.split("/").map((seg) => (seg !== "" && (seg.length >= 16 ? !PLAIN_WORD.test(seg) : false) ? "•••" : seg)).join("/");
    return maskSecretPath(decodeURI(u.toString()));
  } catch {
    return "•••";
  }
}

/**
 * Whether a data source carries something of the old owner's that mustn't
 * reach the new owner: an encrypted secret, their MCP sign-in, an address
 * that may hold a key (addressMayHoldKey), or a Google Sheet link (whoever
 * has it can open the whole spreadsheet).
 */
export function needsReconnect(kind: string, config: Record<string, unknown>, secrets: string | null): boolean {
  if (secrets !== null && secrets !== "") return true;
  if (kind === "google_sheet") return true;
  if (config.connection !== undefined && config.connection !== null && config.connection !== "") return true;
  for (const key of ["url", "server"] as const) {
    if (typeof config[key] === "string" && addressMayHoldKey(config[key] as string)) return true;
  }
  return false;
}

/** The source's settings with nothing of the old owner's left: no sign-in, a masked address. */
export function scrubConfig(kind: string, config: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config };
  delete out.connection;
  for (const key of ["url", "server"] as const) {
    if (typeof out[key] !== "string") continue;
    out[key] = kind === "google_sheet" ? SHEET_PLACEHOLDER : maskAddress(out[key] as string);
  }
  return out;
}

export type ReconnectSource = { pageId: string; id: string; name: string; kind: string; config: string };

/** The sources that will need reconnecting, read before the accept, with their scrubbed settings: what the answer tells the new owner. */
export async function sourcesToReconnect(db: D1Database, pageIds: string[]): Promise<ReconnectSource[]> {
  if (pageIds.length === 0) return [];
  const { results } = await db
    .prepare(`SELECT page_id, id, name, kind, config, secrets FROM page_sources WHERE page_id IN (${pageIds.map(() => "?").join(", ")})`)
    .bind(...pageIds)
    .all<{ page_id: string; id: string; name: string; kind: string; config: string; secrets: string | null }>();
  const out: ReconnectSource[] = [];
  for (const r of results) {
    let config: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(r.config);
      config = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      config = {};
    }
    if (needsReconnect(r.kind, config, r.secrets)) out.push({ pageId: r.page_id, id: r.id, name: r.name, kind: r.kind, config: JSON.stringify(scrubConfig(r.kind, config)) });
  }
  return out;
}

/**
 * The accept, as one batch: it commits whole or not at all. The first
 * statement takes the offer (only if it's still open) and writes this
 * accept's nonce; the second marks the pages that move, only under that
 * nonce and only those still live and still the old owner's; every other
 * statement moves rows of the marked pages only. So a second accept, a
 * cancel or an expiry in between moves nothing.
 *
 * `pagesStatement` builds pages-store.ts transferPagesStatement (the pages
 * row itself, with RETURNING) from the moved-pages subquery, passed in so
 * this file keeps its imports light; it goes last.
 */
export function acceptStatements(
  db: D1Database,
  a: { transfer: TransferRow; toUser: number; nonce: string; pageIds: string[]; reconnect: ReconnectSource[]; tokenHash: string; now: number },
  pagesStatement: (won: string, wonArgs: unknown[]) => D1PreparedStatement,
  /**
   * A condition the offer is taken under (the recipient's Free plan caps,
   * lib/pages-store.ts transferCapsSql). It sits in the first statement, so
   * when it fails the offer stays pending and nothing else in the batch moves.
   */
  guard: { sql: string; args: unknown[] } = { sql: "", args: [] },
): D1PreparedStatement[] {
  const { transfer: t, toUser, nonce, pageIds, reconnect, tokenHash, now } = a;
  // Every statement moves only the pages this accept marked, and only if this accept took the offer:
  // a racing accept that lost (even another account with the same address) moves nothing.
  const won = "EXISTS (SELECT 1 FROM page_transfers WHERE id = ? AND nonce = ? AND status = 'accepted')";
  const moved = `SELECT page_id FROM page_transfer_items WHERE transfer_id = ? AND moved = 1 AND ${won}`;
  const movedArgs = [t.id, t.id, nonce];
  const list = pageIds.map(() => "?").join(", ");
  return [
    db
      .prepare(`UPDATE page_transfers SET status = 'accepted', to_user_id = ?, nonce = ?, decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ? AND accept_after <= ?${guard.sql !== "" ? ` AND ${guard.sql}` : ""}`)
      .bind(toUser, nonce, now, t.id, now, now, ...guard.args),
    db
      .prepare(
        `UPDATE page_transfer_items SET moved = 1 WHERE transfer_id = ? AND ${won}
           AND page_id IN (SELECT id FROM pages WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?))
           AND page_id IN (${list})`,
      )
      .bind(t.id, t.id, nonce, t.fromOwner, now, ...pageIds),
    // Viewers' own sign-ins and rows on these pages (per-viewer sources): dropped.
    db
      .prepare(`DELETE FROM source_connections WHERE principal_kind = 'viewer' AND instr(principal_id, '/') > 1 AND substr(principal_id, 1, instr(principal_id, '/') - 1) IN (${moved})`)
      .bind(...movedArgs),
    db.prepare(`DELETE FROM viewer_sources WHERE page_id IN (${moved})`).bind(...movedArgs),
    // Sources holding something of the old owner's move without it, paused, to reconnect.
    ...reconnect.map((r) =>
      db
        .prepare(
          `UPDATE page_sources SET owner_id = ?, secrets = NULL, config = ?, paused = 1, next_run_at = NULL, lease_until = NULL, last_status = 'error', last_error = ?, updated_at = ?
           WHERE id = ? AND page_id IN (${moved})`,
        )
        .bind(toUser, r.config, RECONNECT_ERROR, now, r.id, ...movedArgs),
    ),
    // Their run history's error messages can repeat the address, key and all.
    ...reconnect.map((r) => db.prepare(`UPDATE source_runs SET error = NULL WHERE source_id = ? AND page_id IN (${moved})`).bind(r.id, ...movedArgs)),
    db.prepare(`UPDATE page_sources SET owner_id = ? WHERE page_id IN (${moved})`).bind(toUser, ...movedArgs),
    ...OWNED_TABLES.map((table) => db.prepare(`UPDATE ${table} SET owner_id = ? WHERE page_id IN (${moved})`).bind(toUser, ...movedArgs)),
    // The old owner's dashboard pins of these pages.
    db.prepare(`DELETE FROM page_pins WHERE page_id IN (${moved})`).bind(...movedArgs),
    // Slack and webhook events about these pages still waiting for the old owner's channels (lib/alert-events.ts).
    db.prepare(`DELETE FROM alert_outbox WHERE owner_id = ? AND json_extract(payload, '$.page.id') IN (${moved})`).bind(t.fromOwner, ...movedArgs),
    // And their places on the old owner's custom domains (lib/custom-domains.ts).
    db.prepare(`DELETE FROM custom_domain_paths WHERE page_id IN (${moved})`).bind(...movedArgs),
    db.prepare(`UPDATE custom_domains SET default_page_id = NULL WHERE default_page_id IN (${moved})`).bind(...movedArgs),
    // Their places in the old owner's data rooms: a room holds only its owner's pages. A lock to
    // rooms is the page's (page_room_only), so it stays: the page opens for nobody but its new
    // owner until they unlock it or put it in a room of theirs (lib/room-lock.ts).
    db.prepare(`DELETE FROM room_items WHERE page_id IN (${moved})`).bind(...movedArgs),
    db.prepare(`UPDATE page_room_only SET owner_id = ? WHERE page_id IN (${moved})`).bind(toUser, ...movedArgs),
    // Its gallery listing is switched off: it's listed again only if the new owner turns it on, which
    // starts a new run (lib/gallery.ts setGallery). An operator's hide stays.
    db.prepare(`UPDATE gallery_pages SET off_at = COALESCE(off_at, ?), listed_at = NULL, reviewed_at = NULL WHERE page_id IN (${moved})`).bind(now, ...movedArgs),
    // Who the old owner shared them with (page_shares): the new owner starts from their own choices.
    db.prepare(`DELETE FROM page_shares WHERE page_id IN (${moved})`).bind(...movedArgs),
    // Pages from before D1 pages still have a claims row: it follows.
    db.prepare(`UPDATE page_claims SET owner_id = ?, token_hash = ?, claimed_at = ? WHERE page_id IN (${moved})`).bind(toUser, tokenHash, now, ...movedArgs),
    pagesStatement(moved, movedArgs),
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
    ...(t.acceptAfter > t.createdAt ? { available_at: new Date(t.acceptAfter).toISOString() } : {}),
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
