/**
 * The Free-plan rules from the 1 Dec 2026 pricing study (v2, report §5), in
 * one place. They apply to new pages only: nothing published before keeps
 * less than it had (a forever link stays forever, a PIN stays on).
 *
 * - A page published without an account lasts at most 30 days. Signing in
 *   (free) and keeping it in an account clears that expiry (a claim). An
 *   expired one can be brought back with its update token for 30 days
 *   more, and its files are kept that long (lib/expired-sweep.ts).
 * - A page published without an account can't have a PIN: sign in first.
 * - A Free account keeps 25 pages that never expire and 3 with a PIN
 *   (lib/entitlements.ts livePages, protectedPages); past that a page can
 *   still be made with an expiry.
 *
 * No imports, so tests load it directly.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest a page published without an account lasts, and what it gets by default. */
export const ANON_MAX_DAYS = 30;
export const ANON_MAX_TTL_SECONDS = ANON_MAX_DAYS * 24 * 60 * 60;
export const ANON_MAX_MS = ANON_MAX_TTL_SECONDS * 1000;

/** How long after it expires a page without an account can still be restored with its token. */
export const RESTORE_WINDOW_DAYS = 30;
export const RESTORE_WINDOW_MS = RESTORE_WINDOW_DAYS * DAY_MS;

/** How long before expiry the owner is warned (email, the page's badge, the dashboard). */
export const EXPIRY_WARNING_DAYS = 7;
export const EXPIRY_WARNING_MS = EXPIRY_WARNING_DAYS * DAY_MS;

/**
 * Pages without an account made from this moment on (the day before the
 * rules were approved, UTC) follow the 30-day rule on update and set_options too. Older ones
 * keep how they worked: an update gives them a fresh 7 days, as before. A
 * page made between this and the deploy, under the old code, is either
 * permanent (which no rule here touches) or had 7 days, which an update can
 * only extend, up to 30 days from its publish.
 */
export const ANON_RULES_SINCE = Date.parse("2026-11-30T00:00:00Z");

/** What an update gave an expiring page before these rules (DEFAULT_TTL in @aired/core). */
const UPDATE_TTL_MS = 7 * DAY_MS;

/** The error code for anything a page without an account can't have. */
export const SIGN_IN_REQUIRED = "sign_in_required";

export const ANON_PIN_MESSAGE =
  "Pages published without an account can't have a password. Sign in first (free: aired login, or an API key), then publish with a PIN.";

export const ANON_EXPIRY_MESSAGE =
  `Pages published without an account last at most ${ANON_MAX_DAYS} days. Sign in (free) and keep the page in your account to keep it for good.`;

/** The line every anonymous publish answers with, whatever its expiry. */
export function anonKeepNote(capped: boolean): string {
  return capped
    ? `Pages without an account last at most ${ANON_MAX_DAYS} days, so this one expires in ${ANON_MAX_DAYS}. Sign in free to keep it: open claim_url.`
    : `Lasts ${ANON_MAX_DAYS} days at most. Sign in free to keep it: open claim_url.`;
}

/**
 * The expiry of a new page published without an account: what it asked for,
 * at most 30 days, and 30 days when it asked for none or for no expiry.
 * `capped` when it asked for longer than it gets.
 */
export function anonTtl(ask: { ttl?: unknown; permanent?: unknown }): { ttlSeconds: number; capped: boolean } {
  const ttl = typeof ask.ttl === "number" && ask.ttl > 0 ? Math.floor(ask.ttl) : null;
  if (ask.permanent === true) return { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: true };
  if (ttl === null) return { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: false };
  if (ttl > ANON_MAX_TTL_SECONDS) return { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: true };
  return { ttlSeconds: ttl, capped: false };
}

export type AnonRow = { ownerId: number | null; permanent: boolean; createdAt: number; expiresAt: number | null };

/** A page without an account made under these rules. */
export function underAnonRules(row: AnonRow): boolean {
  return row.ownerId === null && !row.permanent && row.createdAt >= ANON_RULES_SINCE;
}

/**
 * The latest a page without an account may run to without being restored:
 * 30 days after it was made, or its expiry now when that's later, which only
 * a restore can make it (updates and set_options stay at or under this).
 */
export function anonCeiling(row: AnonRow): number {
  return Math.max(row.expiresAt ?? 0, row.createdAt + ANON_MAX_MS);
}

/**
 * The expiry an update gives a page. Permanent stays permanent. An expiring
 * page gets 7 days from now, as it always has, except that a page without
 * an account made under these rules never moves past its ceiling, and an
 * update never shortens it.
 */
export function expiryAfterUpdate(row: AnonRow, now: number): number | null {
  if (row.permanent) return null;
  const fresh = now + UPDATE_TTL_MS;
  if (!underAnonRules(row)) return fresh;
  return Math.max(row.expiresAt ?? 0, Math.min(fresh, anonCeiling(row)));
}

/**
 * Whether set_options may give this page this expiry. A page without an
 * account can't be made permanent (unless it already is, from before) and,
 * made under these rules, can't be moved past its ceiling.
 */
export function anonExpiryAllowed(row: AnonRow, change: { permanent: true } | { ttlSeconds: number }, now: number): boolean {
  if (row.ownerId !== null) return true;
  if ("permanent" in change) return row.permanent;
  if (row.createdAt < ANON_RULES_SINCE) return change.ttlSeconds <= ANON_MAX_TTL_SECONDS;
  // No slack: the ceiling is 30 days from publish, or the expiry a restore
  // set, and a set_options can never move it, so repeating one can't creep
  // the page forward. (ttl is whole seconds, so a client asking for what's
  // left lands on or under it.)
  return now + change.ttlSeconds * 1000 <= anonCeiling(row);
}

/**
 * Whether a claim (keeping a page without an account in one) clears its
 * expiry: when it has the 30-day expiry this rule gave it, not one its
 * publisher chose shorter (an hour, a week), which a sign-in must not turn
 * into forever. A restore's fresh 30 days count as the rule's. Pages from
 * before these rules keep the expiry they had, as a claim always did.
 */
export function claimClearsExpiry(row: AnonRow): boolean {
  if (row.ownerId !== null || row.permanent || row.expiresAt === null) return false;
  if (row.createdAt < ANON_RULES_SINCE) return false;
  return row.expiresAt - row.createdAt >= ANON_MAX_MS - 60_000;
}

/** Whether an expired page without an account can still be restored with its token. */
export function restorable(row: AnonRow & { deletedAt: number | null }, now: number): boolean {
  return row.ownerId === null && row.deletedAt === null && !row.permanent && row.expiresAt !== null && row.expiresAt <= now && now < row.expiresAt + RESTORE_WINDOW_MS;
}

/** When a page's files may go: after its expiry, plus the restore window for a page without an account. */
export function filesKeptUntil(row: { ownerId: number | null; expiresAt: number | null }): number | null {
  if (row.expiresAt === null) return null;
  return row.ownerId === null ? row.expiresAt + RESTORE_WINDOW_MS : row.expiresAt;
}

/** Days left until an expiry, rounded up (1 on the last day). */
export function daysLeft(expiresAt: number, now: number): number {
  return Math.max(1, Math.ceil((expiresAt - now) / DAY_MS));
}


/** The 402 message when a Free account already has its pages that never expire. */
export function livePagesMessage(limit: number): string {
  return `Your Free plan keeps ${limit} pages that never expire, and you have ${limit}. Publish this one with an expiry instead (ttl, up to a year), make room by deleting or setting an expiry on an older page, or get Pro for unlimited pages.`;
}

/** The 402 message when a Free account already has its password pages. */
export function protectedPagesMessage(limit: number): string {
  return `Your Free plan keeps ${limit} password-protected pages, and you have ${limit}. Remove a PIN from another page, or get Pro for unlimited password pages.`;
}

