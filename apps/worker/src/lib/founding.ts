/**
 * Founding Pro (pricing study v2, approved 1 Dec 2026): $79 for the first
 * year instead of $108, for the first 50 paying accounts, until 31 Jan 2027.
 * It renews at the normal yearly price. No lifetime deal.
 *
 * It's a Stripe coupon ($29 off, duration "once") applied to the yearly Pro
 * price at checkout. Off unless the STRIPE_FOUNDING_COUPON secret names that
 * coupon; with it unset nothing changes anywhere. The cap and the end date
 * are enforced here, on the server, not by the coupon:
 *
 * - A place is held only when a signed-in person explicitly asks for the
 *   founding price (POST /api/billing/checkout with `founding: true`, which
 *   needs the website session and the CSRF header; never GET /upgrade, which
 *   another site could link to). The hold lasts as long as that Stripe
 *   Checkout can be paid (FOUNDING_HOLD_MS; the session's expires_at matches).
 * - The hold is taken in one statement that counts the places taken, so two
 *   checkouts racing for the 50th place can't both get it. One account can
 *   start at most FOUNDING_MAX_HOLDS founding checkouts, so a handful of
 *   accounts can't keep places held forever by starting checkouts again.
 * - Places are per inbox: keyed by a hash of the account email's key
 *   (lib/email-key.ts), and an account needs an email to get one. Making a
 *   second account with the same inbox (or after deleting the first) doesn't
 *   give a second place.
 * - checkout.session.completed with the founding marker claims the place
 *   (claimed_at). A claim is always recorded, even past the cap: the person
 *   paid the founding price, so they count.
 * - Places taken = claimed rows + holds younger than FOUNDING_HOLD_MS.
 *
 * Imports only lib/email-key.ts, so tests run the real SQL over node:sqlite.
 */
import { emailKey, emailKeyHash } from './email-key.ts';

/** A hold this attempt took, and the hold it replaced (null when there was none), to put back on failure. */
export type FoundingHold = { heldAt: number; previous: number | null };

/** How many founding places there are. */
export const FOUNDING_CAP = 50;
/** The offer runs through 31 Jan 2027 (UTC) and is off from this moment. */
export const FOUNDING_ENDS_AT = Date.parse('2027-02-01T00:00:00Z');
/** First-year price, and what it renews at (USD, yearly). For the page copy. */
export const FOUNDING_PRICE_USD = 79;
export const FOUNDING_RENEWS_USD = 108;
/**
 * How long a started founding checkout holds its place: the Stripe Checkout
 * session is created with expires_at this far ahead, so it can't be paid after
 * the hold lapses. Stripe's minimum is 30 minutes from when it creates the
 * session; one more minute covers the request's own time and clock skew.
 */
export const FOUNDING_HOLD_MS = 31 * 60 * 1000;
/** Founding checkouts one account (inbox) can start before it's refused a hold. */
export const FOUNDING_MAX_HOLDS = 3;
/** Marker set on the founding Checkout session's and subscription's metadata. */
export const FOUNDING_METADATA_KEY = 'founding';

export type FoundingEnv = {
  BILLING_ENABLED?: string;
  STRIPE_FOUNDING_COUPON?: string;
  STRIPE_PRICE_YEARLY?: string;
};

/** What the pricing page and dashboard show. null when the offer is off. */
export type FoundingState = {
  price: number;
  renews: number;
  cap: number;
  left: number;
  /** ISO end of the offer. */
  endsAt: string;
  /** Whether this caller can ask for it: false when signed out, without an email, already claimed or out of tries. */
  eligible: boolean;
};

const COUPON_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** The configured coupon id, or null (unset or not a plausible Stripe id). */
export function foundingCoupon(env: FoundingEnv): string | null {
  const raw = (env.STRIPE_FOUNDING_COUPON ?? '').trim();
  return COUPON_ID.test(raw) ? raw : null;
}

/** Whether the offer can run at all right now: billing on, coupon and yearly price set, before the end date. */
export function foundingOn(env: FoundingEnv, now: number): boolean {
  return env.BILLING_ENABLED === '1' && !!env.STRIPE_PRICE_YEARLY && foundingCoupon(env) !== null && now < FOUNDING_ENDS_AT;
}

/**
 * The founding id of an account email: the keyed hash of its key (HMAC with
 * the server secret), or null when there's no usable email or secret.
 */
export async function foundingEmailHash(email: string | null | undefined, secret: string | undefined): Promise<string | null> {
  const key = emailKey(email);
  if (key === null || typeof secret !== 'string') return null;
  try {
    return await emailKeyHash(secret, key);
  } catch {
    return null;
  }
}

/** Places taken: claimed, plus holds still inside their checkout's lifetime. */
export async function foundingTaken(db: D1Database, now: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM founding_pro WHERE claimed_at IS NOT NULL OR held_at > ?')
    .bind(now - FOUNDING_HOLD_MS)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Whether this account could still hold a place: it has an email and no claim, and has tries left. */
async function canHold(db: D1Database, uid: number, emailHash: string | null): Promise<boolean> {
  if (emailHash === null) return false;
  const row = await db
    .prepare('SELECT claimed_at, holds, user_id FROM founding_pro WHERE email_hash = ? OR user_id = ?')
    .bind(emailHash, uid)
    .all<{ claimed_at: number | null; holds: number; user_id: number | null }>();
  return (row.results ?? []).every((r) => r.claimed_at === null && r.holds < FOUNDING_MAX_HOLDS && (r.user_id === null || r.user_id === uid));
}

/** The public offer state, or null when it's off or every place is gone. */
export async function foundingState(
  db: D1Database,
  env: FoundingEnv,
  now: number,
  caller: { id: number; email: string | null } | null,
  secret?: string,
): Promise<FoundingState | null> {
  if (!foundingOn(env, now)) return null;
  const left = Math.max(0, FOUNDING_CAP - (await foundingTaken(db, now)));
  if (left === 0) return null;
  const eligible = caller !== null && (await canHold(db, caller.id, await foundingEmailHash(caller.email, secret)));
  return {
    price: FOUNDING_PRICE_USD,
    renews: FOUNDING_RENEWS_USD,
    cap: FOUNDING_CAP,
    left,
    endsAt: new Date(FOUNDING_ENDS_AT).toISOString(),
    eligible,
  };
}

/**
 * Hold a founding place for this account's checkout, in one statement:
 * granted when the places taken by everyone else are under the cap, this
 * inbox hasn't claimed one, belongs to no other account, and hasn't used up
 * FOUNDING_MAX_HOLDS. Holding again refreshes the hold and counts a try.
 * Returns the hold (with the one it replaced) to release it with, or null.
 */
export async function holdFoundingPlace(db: D1Database, uid: number, emailHash: string | null, now: number): Promise<FoundingHold | null> {
  if (emailHash === null) return null;
  // The hold this one would replace, to put back if this attempt fails. A
  // parallel attempt by the same account can slip in between; then release
  // finds a different held_at and leaves that one alone.
  const before = await db
    .prepare('SELECT held_at FROM founding_pro WHERE email_hash = ? AND user_id = ? AND claimed_at IS NULL')
    .bind(emailHash, uid)
    .first<{ held_at: number }>();
  const res = await db
    .prepare(
      `INSERT INTO founding_pro (email_hash, user_id, held_at, holds)
       SELECT ?, ?, ?, 1
       WHERE (SELECT COUNT(*) FROM founding_pro
              WHERE email_hash != ? AND (claimed_at IS NOT NULL OR held_at > ?)) < ?
         AND NOT EXISTS (SELECT 1 FROM founding_pro WHERE user_id = ? AND email_hash != ?)
       ON CONFLICT (email_hash) DO UPDATE SET held_at = excluded.held_at, holds = founding_pro.holds + 1, user_id = excluded.user_id
       WHERE founding_pro.claimed_at IS NULL AND founding_pro.holds < ?
         AND (founding_pro.user_id IS NULL OR founding_pro.user_id = excluded.user_id)`,
    )
    .bind(emailHash, uid, now, emailHash, now - FOUNDING_HOLD_MS, FOUNDING_CAP, uid, emailHash, FOUNDING_MAX_HOLDS)
    .run();
  return Number(res.meta?.changes ?? 0) > 0 ? { heldAt: now, previous: before ? Number(before.held_at) : null } : null;
}

/**
 * Give back the hold one checkout attempt took (its Stripe session couldn't
 * be created): put back the hold it replaced, so an earlier session that can
 * still be paid keeps its place (or none, when there was none). Only that
 * attempt's hold: a newer one from another request is left alone, and the
 * try still counts toward FOUNDING_MAX_HOLDS.
 */
export async function releaseFoundingHold(db: D1Database, uid: number, hold: FoundingHold): Promise<void> {
  await db
    .prepare('UPDATE founding_pro SET held_at = ? WHERE user_id = ? AND held_at = ? AND claimed_at IS NULL')
    .bind(hold.previous ?? 0, uid, hold.heldAt)
    .run();
}

/**
 * Record a completed founding checkout. Idempotent: a retried webhook keeps
 * the first claim. Finds the account's hold; without one (it was released, or
 * the marker came without a hold), writes a claimed row under the account
 * email's hash, or under the account id when it has no email.
 */
export async function claimFoundingPlace(
  db: D1Database,
  uid: number,
  emailHash: string | null,
  checkoutId: string,
  now: number,
): Promise<void> {
  const updated = await db
    .prepare('UPDATE founding_pro SET claimed_at = ?, checkout_id = ? WHERE user_id = ? AND claimed_at IS NULL')
    .bind(now, checkoutId, uid)
    .run();
  if (Number(updated.meta?.changes ?? 0) > 0) return;
  const hash = emailHash ?? `uid:${uid}`;
  await db
    .prepare(
      `INSERT INTO founding_pro (email_hash, user_id, held_at, holds, claimed_at, checkout_id)
       SELECT ?, ?, ?, 1, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM founding_pro WHERE user_id = ?)
       ON CONFLICT (email_hash) DO UPDATE SET claimed_at = excluded.claimed_at, checkout_id = excluded.checkout_id
       WHERE founding_pro.claimed_at IS NULL`,
    )
    .bind(hash, uid, now, now, checkoutId, uid)
    .run();
}

/**
 * Housekeeping: once the offer has ended, unpaid holds are no use; 12 months
 * after it ended, the email hashes of deleted accounts' claimed places go too
 * (privacy policy). Live accounts' claimed rows stay with their billing records.
 */
export async function pruneFounding(db: D1Database, now: number): Promise<number> {
  if (now < FOUNDING_ENDS_AT) return 0;
  const holds = await db.prepare('DELETE FROM founding_pro WHERE claimed_at IS NULL').run();
  const orphans = now >= FOUNDING_ENDS_AT + 365 * 86_400_000
    ? await db.prepare('DELETE FROM founding_pro WHERE user_id IS NULL').run()
    : { meta: { changes: 0 } };
  return Number(holds.meta?.changes ?? 0) + Number(orphans.meta?.changes ?? 0);
}

const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/**
 * The founding checkout a checkout.session.completed event reports, or null.
 * Founding when the session carries our metadata marker, or when one of its
 * discounts is the founding coupon (in case the marker was lost). Returns the
 * session id and customer; the caller maps the customer to an account.
 */
export function foundingCheckoutOf(
  raw: unknown,
  coupon: string | null,
): { checkoutId: string; customerId: string | null; clientReferenceId: string | null } | null {
  const evt = rec(raw);
  if (evt?.type !== 'checkout.session.completed') return null;
  const session = rec(rec(evt.data)?.object);
  if (!session || typeof session.id !== 'string') return null;
  if (session.mode !== undefined && session.mode !== 'subscription') return null;
  const marked = rec(session.metadata)?.[FOUNDING_METADATA_KEY] === '1';
  const discounts = Array.isArray(session.discounts) ? session.discounts : [];
  const usedCoupon =
    coupon !== null &&
    discounts.some((d) => {
      const c = rec(d)?.coupon;
      return c === coupon || rec(c)?.id === coupon;
    });
  if (!marked && !usedCoupon) return null;
  const customer = session.customer;
  const customerId = typeof customer === 'string' ? customer : typeof rec(customer)?.id === 'string' ? (rec(customer)!.id as string) : null;
  const ref = session.client_reference_id;
  return { checkoutId: session.id, customerId, clientReferenceId: typeof ref === 'string' ? ref : null };
}
