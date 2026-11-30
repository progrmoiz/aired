/**
 * Durable rate limits in D1 `rate_limits` (migrations/0013_rate_limits.sql),
 * for the limits that are a plan promise: publishes (20 an hour per IP
 * anonymous, 30 an hour signed in, 500 a day on Pro). Every isolate counts
 * against the same row, unlike the in-memory limiter.
 *
 * The same rule the in-memory limiter always had: a bucket's window starts
 * at its first request and lasts `windowSeconds`; up to `limit` requests
 * fit in it; the next request after it ends starts a new window. So a
 * caller can use the whole quota at once and gets all of it back one window
 * later. One statement checks and counts: it adds one only while the count
 * is under the limit (or the window has ended), and returns no row
 * otherwise. So a refused request writes nothing, and two requests at once
 * can't both take the last slot.
 *
 * No runtime imports, so tests load it directly.
 */

export type DurableLimit = { limit: number; windowSeconds: number };

// In SET, every column refers to the row as it was, so all three CASEs see
// the old expires_at.
const CHECK_AND_COUNT = `
INSERT INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, 1, ?)
ON CONFLICT (bucket) DO UPDATE SET
  window_start = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.window_start ELSE rate_limits.window_start END,
  count = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN 1 ELSE rate_limits.count + 1 END,
  expires_at = CASE WHEN rate_limits.expires_at <= excluded.window_start THEN excluded.expires_at ELSE rate_limits.expires_at END
WHERE rate_limits.expires_at <= excluded.window_start OR rate_limits.count < ?
RETURNING count`;

/**
 * Count one request against `bucket`. True if it's within the limit (and
 * was counted), false if it's over (and wasn't). Throws on a D1 error, so the
 * caller decides what to do then.
 */
export async function takeDurableSlot(
  db: D1Database,
  bucket: string,
  { limit, windowSeconds }: DurableLimit,
  nowMs: number,
): Promise<boolean> {
  const now = Math.floor(nowMs);
  const row = await db
    .prepare(CHECK_AND_COUNT)
    .bind(bucket, now, now + windowSeconds * 1000, limit)
    .first<{ count: number }>();
  return row !== null;
}

// The same check and count, for the second slot on in a batch: it only
// proposes a row while the statement before it changed one (took its
// slot), so a refused slot stops every slot after it, as taking them one
// at a time does. INSERT ... SELECT needs its WHERE before ON CONFLICT.
const CHECK_AND_COUNT_AFTER = CHECK_AND_COUNT.replace("VALUES (?, ?, 1, ?)", "SELECT ?, ?, 1, ? WHERE changes() = 1");

export type DurableSlot = readonly [bucket: string, rule: DurableLimit];

/**
 * Slots as statements for one D1 batch (one round trip), each counted only
 * if every slot before it was: the batch takes exactly what calling
 * takeDurableSlot on each in turn, stopping at the first refusal, takes.
 * A statement that took its slot returns a row. Put nothing between them;
 * a statement after them can go on `changes() = 1` to run only when all
 * were taken.
 */
export function durableSlotStatements(db: D1Database, slots: readonly DurableSlot[], nowMs: number): D1PreparedStatement[] {
  const now = Math.floor(nowMs);
  return slots.map(([bucket, { limit, windowSeconds }], i) =>
    db.prepare(i === 0 ? CHECK_AND_COUNT : CHECK_AND_COUNT_AFTER).bind(bucket, now, now + windowSeconds * 1000, limit));
}

/** Take slots in one round trip; the index of the first refused, or null when all were taken. Throws on a D1 error. */
export async function takeDurableSlots(db: D1Database, slots: readonly DurableSlot[], nowMs: number): Promise<number | null> {
  if (slots.length === 0) return null;
  const results = await db.batch(durableSlotStatements(db, slots, nowMs));
  for (let i = 0; i < slots.length; i++) if ((results[i]?.results?.length ?? 0) === 0) return i;
  return null;
}

/** Delete rows whose window has ended: the next request starts afresh either way. Returns how many went. */
export async function pruneRateLimits(db: D1Database, nowMs: number): Promise<number> {
  const res = await db
    .prepare("DELETE FROM rate_limits WHERE expires_at <= ?")
    .bind(Math.floor(nowMs))
    .run();
  return res.meta.changes ?? 0;
}

/** Stripe stops retrying a webhook after 3 days; 30 days of event ids is plenty for dedupe. */
export const BILLING_EVENTS_KEEP_DAYS = 30;

/** Delete webhook dedupe rows older than BILLING_EVENTS_KEEP_DAYS. Returns how many went. */
export async function pruneBillingEvents(db: D1Database, nowMs: number): Promise<number> {
  const cutoff = new Date(nowMs - BILLING_EVENTS_KEEP_DAYS * 86_400_000).toISOString();
  const res = await db.prepare("DELETE FROM billing_events WHERE received_at < ?").bind(cutoff).run();
  return res.meta.changes ?? 0;
}
