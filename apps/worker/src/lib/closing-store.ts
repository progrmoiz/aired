/**
 * Closing tools in D1 (migrations/0046_closing_tools.sql): acceptances,
 * leads and CTA clicks. Every list is scoped to the page's current owner,
 * so a page that changed hands shows the new owner nothing of the old
 * one's, and housekeeping (pruneClosing) removes those rows.
 *
 * No runtime imports, so tests run the real SQL over node:sqlite.
 */

export type AcceptanceRow = {
  id: string;
  pageId: string;
  ownerId: number;
  name: string;
  email: string;
  signature: string;
  drawn: string | null;
  version: string;
  ipKey: string;
  statement: string;
  createdAt: number;
};

type AcceptanceDb = {
  id: string;
  page_id: string;
  owner_id: number;
  name: string;
  email: string;
  signature: string;
  drawn: string | null;
  version: string;
  ip_key: string;
  statement: string;
  created_at: number;
};

const ACC_COLUMNS = "id, page_id, owner_id, name, email, signature, drawn, version, ip_key, statement, created_at";

const accFrom = (r: AcceptanceDb): AcceptanceRow => ({
  id: r.id, pageId: r.page_id, ownerId: r.owner_id, name: r.name, email: r.email, signature: r.signature, drawn: r.drawn,
  version: r.version, ipKey: r.ip_key, statement: r.statement, createdAt: r.created_at,
});

/**
 * Record an acceptance, unless the page already has `signers` of them (by
 * this owner) or this email already accepted. One statement, so two at once
 * can't both take the last place. Returns "ok", "full" or "duplicate".
 */
export async function insertAcceptance(db: D1Database, a: AcceptanceRow, signers: number): Promise<"ok" | "full" | "duplicate"> {
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO page_acceptances (${ACC_COLUMNS})
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM page_acceptances WHERE page_id = ? AND owner_id = ?) < ?`,
    )
    .bind(a.id, a.pageId, a.ownerId, a.name, a.email, a.signature, a.drawn, a.version, a.ipKey, a.statement, a.createdAt, a.pageId, a.ownerId, signers)
    .run();
  if (r.meta.changes === 1) return "ok";
  const dup = await db.prepare("SELECT 1 AS x FROM page_acceptances WHERE page_id = ? AND email = ?").bind(a.pageId, a.email).first();
  return dup !== null ? "duplicate" : "full";
}

export async function listAcceptances(db: D1Database, pageId: string, ownerId: number): Promise<AcceptanceRow[]> {
  const r = await db.prepare(`SELECT ${ACC_COLUMNS} FROM page_acceptances WHERE page_id = ? AND owner_id = ? ORDER BY created_at, id`).bind(pageId, ownerId).all<AcceptanceDb>();
  return (r.results ?? []).map(accFrom);
}

export async function getAcceptance(db: D1Database, pageId: string, id: string): Promise<AcceptanceRow | null> {
  const r = await db.prepare(`SELECT ${ACC_COLUMNS} FROM page_acceptances WHERE id = ? AND page_id = ?`).bind(id, pageId).first<AcceptanceDb>();
  return r === null ? null : accFrom(r);
}

/** A page's acceptances, oldest first, for the page itself (lib/closing-panel.ts shortens the names before they leave the server). */
export async function acceptedSummary(db: D1Database, pageId: string, ownerId: number): Promise<Array<{ name: string; at: number }>> {
  const r = await db
    .prepare("SELECT name, created_at FROM page_acceptances WHERE page_id = ? AND owner_id = ? ORDER BY created_at, id LIMIT 50")
    .bind(pageId, ownerId)
    .all<{ name: string; created_at: number }>();
  return (r.results ?? []).map((x) => ({ name: x.name, at: x.created_at }));
}

/** Every acceptance of a page by this owner (the owner's "reset"): the ids removed, for their receipt files. */
export async function deleteAllAcceptances(db: D1Database, pageId: string, ownerId: number): Promise<string[]> {
  const r = await db.prepare("DELETE FROM page_acceptances WHERE page_id = ? AND owner_id = ? RETURNING id").bind(pageId, ownerId).all<{ id: string }>();
  return (r.results ?? []).map((x) => x.id);
}

/** Every receipt an account's pages hold (account deletion), as page and acceptance ids. */
export async function accountAcceptanceIds(db: D1Database, ownerId: number): Promise<Array<{ pageId: string; id: string }>> {
  const r = await db.prepare("SELECT page_id, id FROM page_acceptances WHERE owner_id = ?").bind(ownerId).all<{ page_id: string; id: string }>();
  return (r.results ?? []).map((x) => ({ pageId: x.page_id, id: x.id }));
}

export async function deleteAcceptance(db: D1Database, pageId: string, ownerId: number, id: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM page_acceptances WHERE id = ? AND page_id = ? AND owner_id = ?").bind(id, pageId, ownerId).run();
  return r.meta.changes === 1;
}

// --- Leads -------------------------------------------------------------------------

export type LeadRow = { id: string; pageId: string; ownerId: number; name: string; email: string; createdAt: number; lastAt: number; visits: number };
type LeadDb = { id: string; page_id: string; owner_id: number; name: string; email: string; created_at: number; last_at: number; visits: number };
const leadFrom = (r: LeadDb): LeadRow => ({ id: r.id, pageId: r.page_id, ownerId: r.owner_id, name: r.name, email: r.email, createdAt: r.created_at, lastAt: r.last_at, visits: r.visits });
const LEAD_COLUMNS = "id, page_id, owner_id, name, email, created_at, last_at, visits";

/**
 * Save a lead: a new row while the page holds fewer than `max` (by this
 * owner), or a return visit for an email it has (last_at and visits only:
 * the first name given stays, so a later visitor can't rename someone).
 * Returns whether it was kept.
 */
export async function upsertLead(db: D1Database, l: { id: string; pageId: string; ownerId: number; name: string; email: string; now: number }, max: number): Promise<boolean> {
  const updated = await db
    .prepare("UPDATE page_leads SET last_at = ?, visits = visits + 1 WHERE page_id = ? AND email = ? AND owner_id = ?")
    .bind(l.now, l.pageId, l.email, l.ownerId)
    .run();
  if (updated.meta.changes === 1) return true;
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO page_leads (${LEAD_COLUMNS})
       SELECT ?, ?, ?, ?, ?, ?, ?, 1
       WHERE (SELECT COUNT(*) FROM page_leads WHERE page_id = ? AND owner_id = ?) < ?`,
    )
    .bind(l.id, l.pageId, l.ownerId, l.name, l.email, l.now, l.now, l.pageId, l.ownerId, max)
    .run();
  return r.meta.changes === 1;
}

/** A page's leads with their opens (by their email), newest first. */
export async function listLeads(db: D1Database, pageId: string, ownerId: number, max = 10_000): Promise<Array<LeadRow & { opens: number; lastOpenedAt: number | null; seconds: number; ctaClicks: number }>> {
  const r = await db
    .prepare(
      `SELECT l.id, l.page_id, l.owner_id, l.name, l.email, l.created_at, l.last_at, l.visits,
         (SELECT COUNT(*) FROM page_opens o WHERE o.page_id = l.page_id AND o.owner_id = l.owner_id AND o.recipient = 'd:' || l.email) AS opens,
         (SELECT MAX(o.last_at) FROM page_opens o WHERE o.page_id = l.page_id AND o.owner_id = l.owner_id AND o.recipient = 'd:' || l.email) AS last_opened_at,
         (SELECT COALESCE(SUM(o.ms), 0) FROM page_opens o WHERE o.page_id = l.page_id AND o.owner_id = l.owner_id AND o.recipient = 'd:' || l.email) AS ms,
         (SELECT COUNT(*) FROM page_cta_clicks k WHERE k.page_id = l.page_id AND k.owner_id = l.owner_id AND k.recipient = 'd:' || l.email) AS cta
       FROM page_leads l WHERE l.page_id = ? AND l.owner_id = ? ORDER BY l.created_at DESC, l.id LIMIT ?`,
    )
    .bind(pageId, ownerId, max)
    .all<LeadDb & { opens: number; last_opened_at: number | null; ms: number; cta: number }>();
  return (r.results ?? []).map((x) => ({ ...leadFrom(x), opens: x.opens, lastOpenedAt: x.last_opened_at, seconds: Math.round(x.ms / 1000), ctaClicks: x.cta }));
}

export async function countLeads(db: D1Database, pageId: string, ownerId: number): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM page_leads WHERE page_id = ? AND owner_id = ?").bind(pageId, ownerId).first<{ n: number }>();
  return r?.n ?? 0;
}

export async function deleteLead(db: D1Database, pageId: string, ownerId: number, id: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM page_leads WHERE id = ? AND page_id = ? AND owner_id = ?").bind(id, pageId, ownerId).run();
  return r.meta.changes === 1;
}

// --- CTA clicks -------------------------------------------------------------------------

/** One click per page load. True when this load's click is new. */
export async function insertCtaClick(db: D1Database, c: { pageId: string; load: string; ownerId: number; recipient: string; now: number }): Promise<boolean> {
  const r = await db
    .prepare("INSERT OR IGNORE INTO page_cta_clicks (page_id, load_id, owner_id, recipient, at) VALUES (?, ?, ?, ?, ?)")
    .bind(c.pageId, c.load, c.ownerId, c.recipient, c.now)
    .run();
  return r.meta.changes === 1;
}

/** CTA clicks since `since`: the total and per recipient key ('' for anonymous). */
export async function ctaClicks(db: D1Database, pageId: string, ownerId: number, since: number): Promise<{ total: number; byRecipient: Record<string, number> }> {
  const r = await db
    .prepare("SELECT recipient, COUNT(*) AS n FROM page_cta_clicks WHERE page_id = ? AND owner_id = ? AND at >= ? GROUP BY recipient")
    .bind(pageId, ownerId, since)
    .all<{ recipient: string; n: number }>();
  const byRecipient: Record<string, number> = Object.create(null);
  let total = 0;
  for (const x of r.results ?? []) {
    byRecipient[x.recipient] = x.n;
    total += x.n;
  }
  return { total, byRecipient };
}

/** Counts for the owner's summary. */
export async function closingCounts(db: D1Database, pageId: string, ownerId: number): Promise<{ acceptances: number; leads: number; ctaClicks: number }> {
  const r = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM page_acceptances WHERE page_id = ? AND owner_id = ?) AS a,
              (SELECT COUNT(*) FROM page_leads WHERE page_id = ? AND owner_id = ?) AS l,
              (SELECT COUNT(*) FROM page_cta_clicks WHERE page_id = ? AND owner_id = ?) AS c`,
    )
    .bind(pageId, ownerId, pageId, ownerId, pageId, ownerId)
    .first<{ a: number; l: number; c: number }>();
  return { acceptances: r?.a ?? 0, leads: r?.l ?? 0, ctaClicks: r?.c ?? 0 };
}

// --- Cleanup -----------------------------------------------------------------------------

/** Everything for one page (page deletion). */
export function deletePageClosingStatements(db: D1Database, pageId: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM page_acceptances WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM page_leads WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM page_cta_clicks WHERE page_id = ?").bind(pageId),
  ];
}

export async function deletePageClosing(db: D1Database, pageId: string): Promise<void> {
  await db.batch(deletePageClosingStatements(db, pageId));
}

/**
 * Account deletion (lib/billing/forget.ts): everything on the account's
 * pages, and leads this person left on other owners' pages under any of
 * their emails (their CTA clicks there stay counted, without the address).
 * Acceptances they gave on other owners' pages stay: they are that owner's
 * record of an agreement (the privacy policy says so).
 */
export function deleteAccountClosingStatements(db: D1Database, ownerId: number): D1PreparedStatement[] {
  const theirEmails = `SELECT lower(email) FROM identities WHERE user_id = ? AND email IS NOT NULL
                       UNION SELECT lower(email) FROM users WHERE id = ? AND email IS NOT NULL`;
  return [
    db.prepare("DELETE FROM page_acceptances WHERE owner_id = ?").bind(ownerId),
    db.prepare("DELETE FROM page_leads WHERE owner_id = ?").bind(ownerId),
    db.prepare("DELETE FROM page_cta_clicks WHERE owner_id = ?").bind(ownerId),
    db.prepare(`DELETE FROM page_leads WHERE email IN (${theirEmails})`).bind(ownerId, ownerId),
    db.prepare(`UPDATE page_cta_clicks SET recipient = '' WHERE (recipient LIKE 'e:%' OR recipient LIKE 'd:%') AND substr(recipient, 3) IN (${theirEmails})`).bind(ownerId, ownerId),
  ];
}

/** CTA clicks are kept as long as opens (90 days). */
export const CTA_CLICKS_KEEP_DAYS = 90;

/**
 * Hourly housekeeping: rows of pages that are gone (deleted, expired, or
 * missing) or have a different owner now, and CTA clicks past 90 days.
 * Acceptances of a live page stay as long as the page and its owner do.
 * The receipt files of the acceptances it removes are deleted first, by
 * `forgetFiles`, and only then their rows: a failure leaves the rows to
 * try again next hour, never a file without its row (a receipt can always
 * be printed again from its row).
 */
export async function pruneClosing(db: D1Database, nowMs: number, forgetFiles: (acceptances: Array<{ pageId: string; id: string }>) => Promise<void>): Promise<number> {
  const staleWhere = (t: string, cols: string) =>
    `SELECT ${cols} FROM ${t} x LEFT JOIN pages p ON p.id = x.page_id
     WHERE p.id IS NULL OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at <= ?) OR p.owner_id IS NULL OR p.owner_id <> x.owner_id
     LIMIT 500`;
  const stale = await db.prepare(staleWhere("page_acceptances", "x.page_id, x.id")).bind(nowMs).all<{ page_id: string; id: string }>();
  const acceptances = (stale.results ?? []).map((x) => ({ pageId: x.page_id, id: x.id }));
  let removed = 0;
  if (acceptances.length > 0) {
    await forgetFiles(acceptances);
    const r = await db.prepare(`DELETE FROM page_acceptances WHERE id IN (${acceptances.map(() => "?").join(", ")})`).bind(...acceptances.map((a) => a.id)).run();
    removed += r.meta.changes ?? 0;
  }
  const results = await db.batch([
    db.prepare(`DELETE FROM page_leads WHERE rowid IN (${staleWhere("page_leads", "x.rowid")})`).bind(nowMs),
    db.prepare(`DELETE FROM page_cta_clicks WHERE rowid IN (${staleWhere("page_cta_clicks", "x.rowid")})`).bind(nowMs),
    db.prepare("DELETE FROM page_cta_clicks WHERE at < ?").bind(nowMs - CTA_CLICKS_KEEP_DAYS * 86_400_000),
  ]);
  return removed + results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}
