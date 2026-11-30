/**
 * "See who opened it" in D1 (migrations/0029_recipient_opens.sql): recipient
 * links, opens, alert settings and the alert queue. Every owner read is
 * keyed by page and owner, so a page that changed hands shows its new owner
 * nothing of the old one's recipients (housekeeping deletes those rows).
 * No runtime imports beyond import-free modules, so tests run it against
 * the real migrations on node:sqlite.
 */

import { newLinkToken, parseSlides, type LinkInfo, type OpenRow } from "./opens.ts";
import { OPEN_UPDATES_PER_LOAD, OPENS_KEEP_DAYS, VISIT_GAP_MS } from "./open-limits.ts";

// --- Recipient links -----------------------------------------------------------

type LinkDb = { token: string; name: string; created_at: number; revoked_at: number | null };
const linkOf = (r: LinkDb): LinkInfo => ({ token: r.token, name: r.name, createdAt: r.created_at, revokedAt: r.revoked_at });

/**
 * Add a link, if the page has fewer than `max` (turned-off ones count): one
 * statement checks and inserts, so two at once can't pass the cap. Null when
 * the page is at its cap.
 */
export async function createLink(db: D1Database, pageId: string, ownerId: number, name: string, max: number, now: number): Promise<LinkInfo | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = newLinkToken();
    try {
      const row = await db
        .prepare(
          `INSERT INTO recipient_links (page_id, token, owner_id, name, created_at, revoked_at)
           SELECT ?, ?, ?, ?, ?, NULL WHERE (SELECT COUNT(*) FROM recipient_links WHERE page_id = ? AND owner_id = ?) < ?
           RETURNING token, name, created_at, revoked_at`,
        )
        .bind(pageId, token, ownerId, name, now, pageId, ownerId, max)
        .first<LinkDb>();
      return row === null ? null : linkOf(row);
    } catch (err) {
      // A token already used on this page (1 in 10^21): try another.
      if (!/UNIQUE|PRIMARY KEY|constraint/i.test(String(err))) throw err;
    }
  }
  throw new Error("could not pick a free link token");
}

export async function listLinks(db: D1Database, pageId: string, ownerId: number): Promise<LinkInfo[]> {
  const res = await db
    .prepare("SELECT token, name, created_at, revoked_at FROM recipient_links WHERE page_id = ? AND owner_id = ? ORDER BY created_at, token LIMIT 1000")
    .bind(pageId, ownerId)
    .all<LinkDb>();
  return (res.results ?? []).map(linkOf);
}

export async function getLink(db: D1Database, pageId: string, ownerId: number, token: string): Promise<LinkInfo | null> {
  const row = await db
    .prepare("SELECT token, name, created_at, revoked_at FROM recipient_links WHERE page_id = ? AND owner_id = ? AND token = ?")
    .bind(pageId, ownerId, token)
    .first<LinkDb>();
  return row === null ? null : linkOf(row);
}

export async function renameLink(db: D1Database, pageId: string, ownerId: number, token: string, name: string): Promise<LinkInfo | null> {
  const row = await db
    .prepare("UPDATE recipient_links SET name = ? WHERE page_id = ? AND owner_id = ? AND token = ? RETURNING token, name, created_at, revoked_at")
    .bind(name, pageId, ownerId, token)
    .first<LinkDb>();
  return row === null ? null : linkOf(row);
}

/** Turn a link off: it keeps its history and still opens the page, but stops counting. Idempotent. */
export async function revokeLink(db: D1Database, pageId: string, ownerId: number, token: string, now: number): Promise<LinkInfo | null> {
  const row = await db
    .prepare("UPDATE recipient_links SET revoked_at = COALESCE(revoked_at, ?) WHERE page_id = ? AND owner_id = ? AND token = ? RETURNING token, name, created_at, revoked_at")
    .bind(now, pageId, ownerId, token)
    .first<LinkDb>();
  if (row !== null) {
    // Its own alert goes with it: a turned-off link never emails.
    await db.prepare("DELETE FROM open_alerts WHERE page_id = ? AND owner_id = ? AND scope = ?").bind(pageId, ownerId, `l:${token}`).run();
  }
  return row === null ? null : linkOf(row);
}

/**
 * The live link a viewer arrived with, for the page's current owner, or
 * null: unknown, turned off, or made by someone who no longer owns the page.
 * All three look the same to the viewer (the page opens, uncounted).
 */
export async function liveLink(db: D1Database, pageId: string, ownerId: number, token: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM recipient_links WHERE page_id = ? AND token = ? AND owner_id = ? AND revoked_at IS NULL")
    .bind(pageId, token, ownerId)
    .first<{ ok: number }>();
  return row !== null;
}

// --- Opens -------------------------------------------------------------------------

/**
 * Record an open. True when this load is new (and so may start a visit and
 * fire an alert); false when it was already recorded. `capped` is checked
 * by the caller first (OPENS_PER_PAGE_DAY).
 */
export async function insertOpen(
  db: D1Database,
  o: { pageId: string; loadId: string; ownerId: number; recipient: string; now: number; ms: number; slides: Record<string, number> | null; country: string; device: string; limited: boolean },
): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at, ms, slides, country, device, limited)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (page_id, load_id) DO NOTHING RETURNING load_id`,
    )
    .bind(o.pageId, o.loadId, o.ownerId, o.recipient, o.now, o.now, o.limited ? 0 : o.ms, o.limited || o.slides === null ? null : JSON.stringify(o.slides), o.limited ? "" : o.country, o.limited ? "" : o.device, o.limited ? 1 : 0)
    .first<{ load_id: string }>();
  return row !== null;
}

/** Take back an open whose budget turned out to be used up (routes/opens.ts records first, then counts). */
export async function removeOpen(db: D1Database, pageId: string, loadId: string): Promise<void> {
  await db.prepare("DELETE FROM page_opens WHERE page_id = ? AND load_id = ?").bind(pageId, loadId).run();
}

/**
 * Later beacons from the same load: its visible time and slide times so far.
 * Time never goes down, and can't run ahead of the clock since the open
 * (plus the threshold that came before it). A load that was never counted,
 * that sent Do Not Track / GPC, or that has sent OPEN_UPDATES_PER_LOAD
 * already (a forged client looping) keeps nothing new and writes nothing.
 */
export async function updateOpen(db: D1Database, pageId: string, loadId: string, ownerId: number, ms: number, slides: Record<string, number> | null, now: number): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE page_opens SET
         last_at = MAX(last_at, ?),
         ms = MAX(ms, MIN(?, ? - opened_at + 10000)),
         slides = COALESCE(?, slides),
         updates = updates + 1
       WHERE page_id = ? AND load_id = ? AND owner_id = ? AND limited = 0 AND updates < ?`,
    )
    .bind(now, ms, now, slides === null ? null : JSON.stringify(slides), pageId, loadId, ownerId, OPEN_UPDATES_PER_LOAD)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Whether this open starts a new visit, for "every visit" alerts: no other
 * open of the same recipient was active in the VISIT_GAP_MS before it.
 * Anonymous opens go together the same way (any anonymous open of the page
 * in the gap), so strangers opening a page over and over set off one
 * whole-page alert per quiet spell, not one each. (The report still counts
 * each anonymous open as its own visit: nothing tells two people apart.)
 */
export async function startsVisit(db: D1Database, pageId: string, ownerId: number, recipient: string, loadId: string, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM page_opens WHERE page_id = ? AND owner_id = ? AND recipient = ? AND load_id <> ? AND last_at >= ? LIMIT 1")
    .bind(pageId, ownerId, recipient, loadId, now - VISIT_GAP_MS)
    .first<{ ok: number }>();
  return row === null;
}

type OpenDb = { load_id: string; recipient: string; opened_at: number; last_at: number; ms: number; slides: string | null; country: string; device: string; limited: number };
const openOf = (r: OpenDb): OpenRow => ({
  loadId: r.load_id, recipient: r.recipient, openedAt: r.opened_at, lastAt: r.last_at, ms: r.ms, slides: parseSlides(r.slides), country: r.country, device: r.device, limited: r.limited === 1,
});

/** The page's opens since `since`, newest first, at most `max`, for its owner only. */
export async function openRows(db: D1Database, pageId: string, ownerId: number, since: number, max = 5000): Promise<OpenRow[]> {
  const res = await db
    .prepare(
      "SELECT load_id, recipient, opened_at, last_at, ms, slides, country, device, limited FROM page_opens WHERE page_id = ? AND owner_id = ? AND opened_at >= ? ORDER BY opened_at DESC LIMIT ?",
    )
    .bind(pageId, ownerId, since, max)
    .all<OpenDb>();
  return (res.results ?? []).map(openOf);
}

/** One recipient's opens from `since` on (the visit an alert is about). */
export async function recipientOpensSince(db: D1Database, pageId: string, ownerId: number, recipient: string, since: number): Promise<OpenRow[]> {
  const res = await db
    .prepare(
      "SELECT load_id, recipient, opened_at, last_at, ms, slides, country, device, limited FROM page_opens WHERE page_id = ? AND owner_id = ? AND recipient = ? AND opened_at >= ? ORDER BY opened_at LIMIT 200",
    )
    .bind(pageId, ownerId, recipient, since)
    .all<OpenDb>();
  return (res.results ?? []).map(openOf);
}

export async function openByLoad(db: D1Database, pageId: string, loadId: string): Promise<(OpenRow & { ownerId: number }) | null> {
  const r = await db
    .prepare("SELECT load_id, recipient, opened_at, last_at, ms, slides, country, device, limited, owner_id FROM page_opens WHERE page_id = ? AND load_id = ?")
    .bind(pageId, loadId)
    .first<OpenDb & { owner_id: number }>();
  return r === null ? null : { ...openOf(r), ownerId: r.owner_id };
}

// --- Alerts --------------------------------------------------------------------------

export type AlertMode = "first" | "every";
export type AlertSetting = { scope: string; mode: AlertMode; digest: boolean; firedAt: number | null };

export async function listAlerts(db: D1Database, pageId: string, ownerId: number): Promise<AlertSetting[]> {
  const res = await db
    .prepare("SELECT scope, mode, digest, fired_at FROM open_alerts WHERE page_id = ? AND owner_id = ? ORDER BY scope")
    .bind(pageId, ownerId)
    .all<{ scope: string; mode: string; digest: number; fired_at: number | null }>();
  return (res.results ?? []).map((r) => ({ scope: r.scope, mode: r.mode === "every" ? "every" : "first", digest: r.digest === 1, firedAt: r.fired_at }));
}

/**
 * Set or clear one alert. Setting "first" again arms it again. `digest`
 * is for the whole page: every alert row of the page takes it.
 */
export async function setAlert(db: D1Database, pageId: string, ownerId: number, scope: string, mode: AlertMode | "off", digest: boolean | null, now: number): Promise<void> {
  const stmts: D1PreparedStatement[] = [];
  if (mode === "off") {
    stmts.push(db.prepare("DELETE FROM open_alerts WHERE page_id = ? AND owner_id = ? AND scope = ?").bind(pageId, ownerId, scope));
  } else {
    stmts.push(
      db
        .prepare(
          `INSERT INTO open_alerts (page_id, scope, owner_id, mode, digest, fired_at, created_at)
           VALUES (?, ?, ?, ?, COALESCE((SELECT MAX(digest) FROM open_alerts WHERE page_id = ? AND owner_id = ?), 0), NULL, ?)
           ON CONFLICT (page_id, scope) DO UPDATE SET owner_id = excluded.owner_id, mode = excluded.mode, fired_at = NULL`,
        )
        .bind(pageId, scope, ownerId, mode, pageId, ownerId, now),
    );
  }
  if (digest !== null) stmts.push(db.prepare("UPDATE open_alerts SET digest = ? WHERE page_id = ? AND owner_id = ?").bind(digest ? 1 : 0, pageId, ownerId));
  await db.batch(stmts);
}

/**
 * Which alerts a new open sets off: the page's own and its recipient's.
 * "first" fires once (fired_at is claimed in the same statement, so two
 * opens at once can't both fire it); "every" fires on a new visit. What the
 * owner's plan no longer includes doesn't fire: "every" acts as "first",
 * and recipient alerts are quiet.
 */
export async function fireAlerts(
  db: D1Database,
  o: { pageId: string; ownerId: number; recipient: string; newVisit: boolean; everyVisit: boolean; recipientAlerts: boolean; now: number },
): Promise<boolean> {
  const scopes = o.recipient !== "" && o.recipientAlerts ? ["", o.recipient] : [""];
  const res = await db
    .prepare(`SELECT scope, mode, fired_at FROM open_alerts WHERE page_id = ? AND owner_id = ? AND scope IN (${scopes.map(() => "?").join(", ")})`)
    .bind(o.pageId, o.ownerId, ...scopes)
    .all<{ scope: string; mode: string; fired_at: number | null }>();
  let fire = false;
  for (const a of res.results ?? []) {
    const every = a.mode === "every" && o.everyVisit;
    if (every) {
      if (o.newVisit) fire = true;
      continue;
    }
    if (a.fired_at !== null) continue;
    const claimed = await db
      .prepare("UPDATE open_alerts SET fired_at = ? WHERE page_id = ? AND scope = ? AND owner_id = ? AND fired_at IS NULL RETURNING scope")
      .bind(o.now, o.pageId, a.scope, o.ownerId)
      .first<{ scope: string }>();
    if (claimed !== null) fire = true;
  }
  return fire;
}

export async function queueAlert(db: D1Database, pageId: string, loadId: string, ownerId: number, now: number): Promise<void> {
  await db
    .prepare("INSERT INTO open_alert_queue (page_id, load_id, owner_id, queued_at) VALUES (?, ?, ?, ?) ON CONFLICT (page_id, load_id) DO NOTHING")
    .bind(pageId, loadId, ownerId, now)
    .run();
}

export type QueuedAlert = { pageId: string; loadId: string; ownerId: number; queuedAt: number };

/**
 * Pages that are due: an alert queued before `before`, and not put off past
 * `now` (not_before). Oldest first, at most `perOwner` per owner, ranked in
 * SQL before the limit, so one account with many due pages can't fill the
 * whole list. The owner is the one their oldest entry names (only for sharing
 * a run out fairly; the sender reads the real owner from the page).
 */
export async function queuedPages(db: D1Database, before: number, now: number, max: number, perOwner = Number.MAX_SAFE_INTEGER): Promise<Array<{ pageId: string; ownerId: number }>> {
  const res = await db
    .prepare(
      `SELECT page_id, owner_id FROM (
         SELECT page_id, owner_id, first, ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY first, page_id) AS turn FROM (
           SELECT page_id, MIN(owner_id) AS owner_id, MIN(queued_at) AS first FROM open_alert_queue
           WHERE queued_at <= ? AND not_before <= ? GROUP BY page_id
         )
       ) WHERE turn <= ? ORDER BY first, page_id LIMIT ?`,
    )
    .bind(before, now, Math.min(perOwner, 1_000_000), max)
    .all<{ page_id: string; owner_id: number }>();
  return (res.results ?? []).map((r) => ({ pageId: r.page_id, ownerId: r.owner_id }));
}

/** Put a page's waiting alerts off until `until`. */
export async function deferPage(db: D1Database, pageId: string, until: number): Promise<void> {
  await db.prepare("UPDATE open_alert_queue SET not_before = ? WHERE page_id = ?").bind(Math.ceil(until), pageId).run();
}

/** When a durable limit's current window ends, or null when it has none open. */
export async function windowEndsAt(db: D1Database, bucket: string, now: number): Promise<number | null> {
  const row = await db.prepare("SELECT expires_at FROM rate_limits WHERE bucket = ? AND expires_at > ?").bind(bucket, now).first<{ expires_at: number }>();
  return row?.expires_at ?? null;
}

export async function queuedFor(db: D1Database, pageId: string): Promise<QueuedAlert[]> {
  const res = await db
    .prepare("SELECT page_id, load_id, owner_id, queued_at FROM open_alert_queue WHERE page_id = ? ORDER BY queued_at LIMIT 500")
    .bind(pageId)
    .all<{ page_id: string; load_id: string; owner_id: number; queued_at: number }>();
  return (res.results ?? []).map((r) => ({ pageId: r.page_id, loadId: r.load_id, ownerId: r.owner_id, queuedAt: r.queued_at }));
}

export async function dropQueued(db: D1Database, pageId: string, loadIds: string[]): Promise<void> {
  for (let i = 0; i < loadIds.length; i += 90) {
    const part = loadIds.slice(i, i + 90);
    await db.prepare(`DELETE FROM open_alert_queue WHERE page_id = ? AND load_id IN (${part.map(() => "?").join(", ")})`).bind(pageId, ...part).run();
  }
}

/** Whether the page's alerts send hourly digests. */
export async function pageDigest(db: D1Database, pageId: string, ownerId: number): Promise<boolean> {
  const row = await db.prepare("SELECT MAX(digest) AS d FROM open_alerts WHERE page_id = ? AND owner_id = ?").bind(pageId, ownerId).first<{ d: number | null }>();
  return row?.d === 1;
}

// --- Cleanup ----------------------------------------------------------------------------

const TABLES = ["recipient_links", "page_opens", "open_alerts", "open_alert_queue"] as const;

/** A page is deleted: its links, opens, alerts and queued alerts go with it. */
export async function deletePageOpens(db: D1Database, pageId: string): Promise<void> {
  await db.batch(TABLES.map((t) => db.prepare(`DELETE FROM ${t} WHERE page_id = ?`).bind(pageId)));
}

/**
 * Housekeeping: opens past OPENS_KEEP_DAYS, and everything of pages that are
 * deleted or now belong to someone else (or no one). Returns rows removed.
 */
export async function pruneOpens(db: D1Database, nowMs: number): Promise<number> {
  const cutoff = nowMs - OPENS_KEEP_DAYS * 86_400_000;
  const stmts: D1PreparedStatement[] = [db.prepare("DELETE FROM page_opens WHERE opened_at < ?").bind(cutoff)];
  for (const t of TABLES) {
    stmts.push(db.prepare(`DELETE FROM ${t} WHERE page_id IN (SELECT id FROM pages WHERE deleted_at IS NOT NULL)`));
    // Only the rows of a previous owner (or of a page with none now): the new owner's own rows stay.
    stmts.push(db.prepare(`DELETE FROM ${t} WHERE EXISTS (SELECT 1 FROM pages p WHERE p.id = ${t}.page_id AND (p.owner_id IS NULL OR p.owner_id <> ${t}.owner_id))`));
  }
  const results = await db.batch(stmts);
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

/** The account's email for alerts, or null when it has none. */
export async function ownerEmail(db: D1Database, ownerId: number): Promise<string | null> {
  const row = await db.prepare("SELECT email FROM users WHERE id = ?").bind(ownerId).first<{ email: string | null }>();
  const email = row?.email?.trim() ?? "";
  // One address, nothing that could add a header or another recipient.
  return /^[^\s@<>,;:"()\\\[\]]+@[^\s@<>,;:"()\\\[\]]+\.[^\s@<>,;:"()\\\[\]]+$/.test(email) && email.length <= 254 ? email : null;
}
