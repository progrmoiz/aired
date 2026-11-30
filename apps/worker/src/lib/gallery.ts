/**
 * The public gallery (/gallery, /trending) and hearts (migrations/0043_gallery.sql).
 *
 * Opt-in only. A page shows in the gallery, takes hearts and may be indexed
 * by search engines only while all of these hold:
 *   - its owner, signed in, switched "Show in gallery" on (anonymous pages
 *     and update-token holders can't);
 *   - it still belongs to that owner (a transfer or account deletion drops it);
 *   - it has no PIN, no list of people and no view limit, now (adding one
 *     later takes it out at once: every check reads the page row);
 *   - it's live (not deleted or expired);
 *   - no operator, and not REPORTS_TO_HIDE reports, hid it;
 *   - it has waited GALLERY_WAIT_MS since it was switched on, or reached
 *     GALLERY_MIN_VIEWS views, or an operator reviewed it. New pages wait so a
 *     spammer can't publish and be listed in the same minute.
 *
 * Hearts and reports are one per viewer network per page, keyed with an HMAC
 * (lib/visitor-key.ts), so no address is stored and no cookie is needed: the
 * published page runs in an opaque origin where it couldn't keep one anyway.
 *
 * No runtime imports, so tests run the real SQL over node:sqlite.
 */

export const GALLERY_WAIT_MS = 24 * 60 * 60 * 1000;
export const GALLERY_MIN_VIEWS = 25;
export const REPORTS_TO_HIDE = 3;
export const GALLERY_PAGE_SIZE = 48;
/** Trending looks at pages switched on in the last 30 days. */
export const TRENDING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Most candidates trending scores in one go. */
const TRENDING_CANDIDATES = 500;

export const REPORT_REASONS = ["spam", "scam", "adult", "hate", "copyright", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** Why a page can't be in the gallery, in the order they're shown. */
export type GalleryRefusal = "sign_in_required" | "anonymous" | "not_owner" | "pin" | "people" | "view_limit" | "hidden";

export const REFUSAL_TEXT: Record<GalleryRefusal, string> = {
  sign_in_required: "Sign in as the page's owner to show it in the gallery.",
  anonymous: "Only pages in an aired account can be in the gallery. Claim it first.",
  not_owner: "Only the page's owner can show it in the gallery.",
  pin: "Pages with a PIN never show in the gallery. Remove the PIN first.",
  people: "Pages shared with a list of people never show in the gallery.",
  view_limit: "Pages with a view limit never show in the gallery.",
  hidden: "This page was taken out of the gallery after a review or reports. Email hello@aired.sh if you think that's wrong.",
};

export type GalleryPage = { ownerId: number | null; pin: string | null; access: string | null; reads: number | null };

export type GalleryEntry = {
  pageId: string;
  ownerId: number;
  /** Unix ms it was last switched on, or null while off. */
  onAt: number | null;
  hiddenAt: number | null;
  hiddenBy: "admin" | "reports" | null;
  reviewedAt: number | null;
  hearts: number;
  createdAt: number;
};

/**
 * Everything that stops this caller showing this page in the gallery; empty
 * when it may. `userId` is the signed-in account (null for an update token
 * or nobody).
 */
export function galleryRefusals(page: GalleryPage, userId: number | null, entry: Pick<GalleryEntry, "hiddenAt"> | null): GalleryRefusal[] {
  const out: GalleryRefusal[] = [];
  if (page.ownerId === null) out.push("anonymous");
  else if (userId === null) out.push("sign_in_required");
  else if (userId !== page.ownerId) out.push("not_owner");
  if (page.pin !== null) out.push("pin");
  if (page.access !== null) out.push("people");
  if (page.reads !== null) out.push("view_limit");
  if (entry !== null && entry.hiddenAt !== null) out.push("hidden");
  return out;
}

/**
 * Whether a switched-on entry has waited long enough to show: GALLERY_WAIT_MS
 * since it was switched on, GALLERY_MIN_VIEWS views, or a review.
 */
export function pastWait(entry: Pick<GalleryEntry, "onAt" | "reviewedAt">, views: number, now: number): boolean {
  if (entry.onAt === null) return false;
  return entry.reviewedAt !== null || now - entry.onAt >= GALLERY_WAIT_MS || views >= GALLERY_MIN_VIEWS;
}

/** When a waiting entry will show (by time; views may bring it sooner), or null once it shows or while off. */
export function showsAt(entry: Pick<GalleryEntry, "onAt" | "reviewedAt">, views: number, now: number): number | null {
  if (entry.onAt === null || pastWait(entry, views, now)) return null;
  return entry.onAt + GALLERY_WAIT_MS;
}

/**
 * Trending: views and hearts (a heart counts as 10 views), worn down by age
 * since it was switched on, like Hacker News: (points + 1) / (hours + 2)^1.5.
 */
export function trendingScore(views: number, hearts: number, ageMs: number): number {
  const hours = Math.max(0, ageMs) / 3_600_000;
  return (Math.max(0, views) + 10 * Math.max(0, hearts) + 1) / Math.pow(hours + 2, 1.5);
}

type EntryRow = {
  page_id: string;
  owner_id: number;
  on_at: number | null;
  hidden_at: number | null;
  hidden_by: string | null;
  reviewed_at: number | null;
  hearts: number;
  created_at: number;
};

const ENTRY_COLUMNS = "page_id, owner_id, on_at, hidden_at, hidden_by, reviewed_at, hearts, created_at";

function fromRow(r: EntryRow): GalleryEntry {
  return {
    pageId: r.page_id,
    ownerId: r.owner_id,
    onAt: r.on_at,
    hiddenAt: r.hidden_at,
    hiddenBy: r.hidden_by === "admin" || r.hidden_by === "reports" ? r.hidden_by : null,
    reviewedAt: r.reviewed_at,
    hearts: r.hearts,
    createdAt: r.created_at,
  };
}

export async function getEntry(db: D1Database, pageId: string): Promise<GalleryEntry | null> {
  const r = await db.prepare(`SELECT ${ENTRY_COLUMNS} FROM gallery_pages WHERE page_id = ?`).bind(pageId).first<EntryRow>();
  return r === null ? null : fromRow(r);
}

/**
 * Switch a page on or off for its owner. Switching on keeps the time it was
 * first switched on while it stays on, so switching on twice doesn't restart
 * the wait; switching off and on again does. A hidden entry stays hidden.
 * Callers check galleryRefusals first.
 */
export async function setGallery(db: D1Database, pageId: string, ownerId: number, on: boolean, now: number): Promise<GalleryEntry> {
  const r = await db
    .prepare(
      `INSERT INTO gallery_pages (page_id, owner_id, on_at, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (page_id) DO UPDATE SET
         on_at = CASE WHEN excluded.on_at IS NULL THEN NULL WHEN gallery_pages.on_at IS NOT NULL AND gallery_pages.owner_id = excluded.owner_id THEN gallery_pages.on_at ELSE excluded.on_at END,
         owner_id = excluded.owner_id
       RETURNING ${ENTRY_COLUMNS}`,
    )
    .bind(pageId, ownerId, on ? now : null, now)
    .first<EntryRow>();
  return fromRow(r!);
}

/**
 * The SQL that decides "listed", over gallery_pages g, pages p and
 * page_views v. Binds: ?now (twice) and ?minViews, in that order, through
 * listedBinds. Mirrors galleryRefusals + pastWait, so it's tested against them.
 */
const LISTED = `g.on_at IS NOT NULL AND g.hidden_at IS NULL
  AND p.owner_id = g.owner_id AND p.deleted_at IS NULL
  AND p.pin IS NULL AND p.access IS NULL AND p.reads IS NULL
  AND (p.expires_at IS NULL OR p.expires_at > ?)
  AND (g.reviewed_at IS NOT NULL OR g.on_at <= ? OR COALESCE(v.count, 0) >= ?)`;
const listedBinds = (now: number) => [now, now - GALLERY_WAIT_MS, GALLERY_MIN_VIEWS];

const FROM = `FROM gallery_pages g JOIN pages p ON p.id = g.page_id LEFT JOIN page_views v ON v.page_id = g.page_id`;

export type GalleryItem = { id: string; title: string | null; views: number; hearts: number; onAt: number; createdAt: number };

type ItemRow = { id: string; title: string | null; views: number; hearts: number; on_at: number; created_at: number };
const ITEM_COLUMNS = "g.page_id AS id, p.title AS title, COALESCE(v.count, 0) AS views, g.hearts AS hearts, g.on_at AS on_at, p.created_at AS created_at";
const toItem = (r: ItemRow): GalleryItem => ({ id: r.id, title: r.title, views: r.views, hearts: r.hearts, onAt: r.on_at, createdAt: r.created_at });

/** Whether a page is listed now, and its hearts. */
export async function listedState(db: D1Database, pageId: string, now: number): Promise<{ listed: boolean; hearts: number }> {
  const r = await db
    .prepare(`SELECT g.hearts AS hearts ${FROM} WHERE g.page_id = ? AND ${LISTED}`)
    .bind(pageId, ...listedBinds(now))
    .first<{ hearts: number }>();
  return r === null ? { listed: false, hearts: 0 } : { listed: true, hearts: r.hearts };
}

export type Cursor = { onAt: number; id: string };

export function encodeGalleryCursor(c: Cursor): string {
  return `${c.onAt.toString(36)}.${c.id}`;
}

export function decodeGalleryCursor(s: string | undefined): Cursor | null {
  if (s === undefined) return null;
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{1,64})$/.exec(s);
  if (m === null) return null;
  const onAt = parseInt(m[1]!, 36);
  return Number.isFinite(onAt) ? { onAt, id: m[2]! } : null;
}

/** The newest listed pages, by when they were switched on, GALLERY_PAGE_SIZE at a time. */
export async function listNewest(db: D1Database, now: number, cursor: Cursor | null, limit = GALLERY_PAGE_SIZE): Promise<{ items: GalleryItem[]; next: Cursor | null }> {
  const after = cursor === null ? "" : " AND (g.on_at < ? OR (g.on_at = ? AND g.page_id < ?))";
  const { results } = await db
    .prepare(`SELECT ${ITEM_COLUMNS} ${FROM} WHERE ${LISTED}${after} ORDER BY g.on_at DESC, g.page_id DESC LIMIT ?`)
    .bind(...listedBinds(now), ...(cursor === null ? [] : [cursor.onAt, cursor.onAt, cursor.id]), limit + 1)
    .all<ItemRow>();
  const items = results.slice(0, limit).map(toItem);
  const last = items[items.length - 1];
  return { items, next: results.length > limit && last !== undefined ? { onAt: last.onAt, id: last.id } : null };
}

/** The most-loved listed pages of the last TRENDING_WINDOW_MS, best first (trendingScore). */
export async function listTrending(db: D1Database, now: number, limit = GALLERY_PAGE_SIZE): Promise<GalleryItem[]> {
  const { results } = await db
    .prepare(`SELECT ${ITEM_COLUMNS} ${FROM} WHERE ${LISTED} AND g.on_at >= ? ORDER BY g.on_at DESC LIMIT ?`)
    .bind(...listedBinds(now), now - TRENDING_WINDOW_MS, TRENDING_CANDIDATES)
    .all<ItemRow>();
  return results
    .map(toItem)
    .map((it) => ({ it, score: trendingScore(it.views, it.hearts, now - it.onAt) }))
    .sort((a, b) => b.score - a.score || b.it.onAt - a.it.onAt)
    .slice(0, limit)
    .map((x) => x.it);
}

/** A page's hearts and whether this viewer (`who`) gave one. */
export async function heartState(db: D1Database, pageId: string, who: string): Promise<{ hearts: number; mine: boolean }> {
  const r = await db
    .prepare(`SELECT g.hearts AS hearts, EXISTS (SELECT 1 FROM page_reactions r WHERE r.page_id = g.page_id AND r.who = ?) AS mine FROM gallery_pages g WHERE g.page_id = ?`)
    .bind(who, pageId)
    .first<{ hearts: number; mine: number }>();
  return r === null ? { hearts: 0, mine: false } : { hearts: r.hearts, mine: r.mine === 1 };
}

/**
 * Give (on) or take back (off) this viewer's heart. Idempotent: a second
 * heart from the same network changes nothing. The count is recounted from
 * the rows in the same batch, so it can't drift. Callers check listedState.
 */
export async function setHeart(db: D1Database, pageId: string, who: string, on: boolean, now: number): Promise<{ hearts: number; mine: boolean }> {
  const change = on
    ? db.prepare("INSERT INTO page_reactions (page_id, who, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").bind(pageId, who, now)
    : db.prepare("DELETE FROM page_reactions WHERE page_id = ? AND who = ?").bind(pageId, who);
  await db.batch([
    change,
    db.prepare("UPDATE gallery_pages SET hearts = (SELECT COUNT(*) FROM page_reactions r WHERE r.page_id = gallery_pages.page_id) WHERE page_id = ?").bind(pageId),
  ]);
  return heartState(db, pageId, who);
}

/**
 * One report from this network (a second one is ignored). REPORTS_TO_HIDE
 * reports since the last review hide the page until an operator looks.
 * Returns whether this report hid it.
 */
export async function reportPage(db: D1Database, pageId: string, who: string, reason: ReportReason, now: number): Promise<{ counted: boolean; hidden: boolean }> {
  const inserted = await db
    .prepare("INSERT INTO gallery_reports (page_id, who, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(pageId, who, reason, now)
    .run();
  const counted = (inserted.meta?.changes ?? 0) > 0;
  const hid = await db
    .prepare(
      `UPDATE gallery_pages SET hidden_at = ?, hidden_by = 'reports'
       WHERE page_id = ? AND hidden_at IS NULL
         AND (SELECT COUNT(*) FROM gallery_reports r WHERE r.page_id = gallery_pages.page_id AND r.created_at > COALESCE(gallery_pages.reviewed_at, 0)) >= ?`,
    )
    .bind(now, pageId, REPORTS_TO_HIDE)
    .run();
  return { counted, hidden: (hid.meta?.changes ?? 0) > 0 };
}

/**
 * An operator's decision (routes/admin.ts): hide it, or keep it listed. Keeping
 * it marks it reviewed (it skips the wait, and older reports stop counting).
 * Null when the page was never switched on.
 */
export async function reviewEntry(db: D1Database, pageId: string, hide: boolean, now: number): Promise<GalleryEntry | null> {
  const r = await db
    .prepare(
      hide
        ? `UPDATE gallery_pages SET hidden_at = ?, hidden_by = 'admin' WHERE page_id = ? RETURNING ${ENTRY_COLUMNS}`
        : `UPDATE gallery_pages SET hidden_at = NULL, hidden_by = NULL, reviewed_at = ? WHERE page_id = ? RETURNING ${ENTRY_COLUMNS}`,
    )
    .bind(now, pageId)
    .first<EntryRow>();
  return r === null ? null : fromRow(r);
}

export type ReviewItem = GalleryEntry & { title: string | null; reports: number; reasons: string[] };

/** For operators: hidden entries, or entries with reports since their last review, newest report first. */
export async function reviewQueue(db: D1Database, which: "reported" | "hidden", limit = 100): Promise<ReviewItem[]> {
  const where =
    which === "hidden"
      ? "g.hidden_at IS NOT NULL"
      : "EXISTS (SELECT 1 FROM gallery_reports r WHERE r.page_id = g.page_id AND r.created_at > COALESCE(g.reviewed_at, 0))";
  const { results } = await db
    .prepare(
      `SELECT ${ENTRY_COLUMNS.split(", ").map((c) => `g.${c}`).join(", ")}, p.title AS title,
         (SELECT COUNT(*) FROM gallery_reports r WHERE r.page_id = g.page_id AND r.created_at > COALESCE(g.reviewed_at, 0)) AS reports,
         (SELECT GROUP_CONCAT(DISTINCT r.reason) FROM gallery_reports r WHERE r.page_id = g.page_id AND r.created_at > COALESCE(g.reviewed_at, 0)) AS reasons,
         (SELECT MAX(r.created_at) FROM gallery_reports r WHERE r.page_id = g.page_id) AS last_report
       FROM gallery_pages g LEFT JOIN pages p ON p.id = g.page_id
       WHERE ${where} ORDER BY COALESCE(last_report, g.hidden_at, 0) DESC LIMIT ?`,
    )
    .bind(limit)
    .all<EntryRow & { title: string | null; reports: number; reasons: string | null }>();
  return results.map((r) => ({ ...fromRow(r), title: r.title, reports: r.reports, reasons: r.reasons === null ? [] : r.reasons.split(",") }));
}
