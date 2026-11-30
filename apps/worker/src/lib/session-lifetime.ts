/**
 * How long a website sign-in lasts. No imports, so tests load it directly.
 *
 * "Keep me signed in" (the default): a 90-day session that renews itself
 * once a day while it's used (middleware/auth.ts), so someone who opens
 * aired now and then never sees the sign-in page again. Renewal keeps the
 * original sign-in time, so SESSION_VALID_SINCE, "sign out everywhere" and
 * account deletion still end it, and it stops renewing a year after the
 * actual sign-in.
 *
 * Unticked (a shared computer): a browser-session cookie with a 12-hour
 * token that never renews.
 */

export const WEB_SESSION_SECONDS = 90 * 24 * 60 * 60;
export const SHORT_WEB_SESSION_SECONDS = 12 * 60 * 60;
/** A remembered session is renewed on the first request after it's a day old. */
export const REISSUE_AFTER_SECONDS = 24 * 60 * 60;
/** Renewal stops this long after the person actually signed in. */
export const MAX_RENEW_AGE_SECONDS = 365 * 24 * 60 * 60;
