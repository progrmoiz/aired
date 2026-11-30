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
 * - Starting a founding checkout holds a place (founding_pro.held_at) for as
 *   long as that Stripe Checkout can be paid (FOUNDING_HOLD_MS; the session's
 *   expires_at matches). The hold is taken in one statement that counts the
 *   places taken, so two checkouts racing for the 50th place can't both get it.
 * - checkout.session.completed with the founding marker claims the place
 *   (claimed_at). A claim is always recorded, even past the cap: the person
 *   paid the founding price, so they count.
 * - Places taken = claimed rows + holds younger than FOUNDING_HOLD_MS.
 *
 * No runtime imports, so tests run the real SQL over node:sqlite.
 */

/** How many founding places there are. */
export const FOUNDING_CAP = 50;
/** The offer runs through 31 Jan 2027 (UTC) and is off from this moment. */
export const FOUNDING_ENDS_AT = Date.parse('2027-02-01T00:00:00Z');
/** First-year price, and what it renews at (USD, yearly). For the page copy. */
export const FOUNDING_PRICE_USD = 79;
export const FOUNDING_RENEWS_USD = 108;
/**
 * How long a started founding checkout holds its place: the Stripe Checkout
 * session is created with expires_at this far ahead (Stripe's minimum is 30
 * minutes), so it can't be paid after the hold lapses.
 */
export const FOUNDING_HOLD_MS = 60 * 60 * 1000;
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
  /** Whether this caller would get it at checkout: false when signed out or already claimed. */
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

/** Places taken: claimed, plus holds still inside their checkout's lifetime. */
export async function foundingTaken(db: D1Database, now: number): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM founding_pro WHERE claimed_at IS NOT NULL OR held_at > ?')
    .bind(now - FOUNDING_HOLD_MS)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Whether this account has already claimed a founding place. */
export async function hasClaimedFounding(db: D1Database, uid: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS x FROM founding_pro WHERE user_id = ? AND claimed_at IS NOT NULL')
    .bind(uid)
    .first();
  return row !== null;
}

/** The public offer state, or null when it's off or every place is gone. */
export async function foundingState(
  db: D1Database,
  env: FoundingEnv,
  now: number,
  uid: number | null,
): Promise<FoundingState | null> {
  if (!foundingOn(env, now)) return null;
  const left = Math.max(0, FOUNDING_CAP - (await foundingTaken(db, now)));
  if (left === 0) return null;
  const eligible = uid !== null && !(await hasClaimedFounding(db, uid));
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
 * granted when the places taken by everyone else are under the cap and this
 * account hasn't claimed one already. Holding again (a second checkout)
 * refreshes the hold. Returns whether the place is held.
 */
export async function holdFoundingPlace(db: D1Database, uid: number, now: number): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO founding_pro (user_id, held_at)
       SELECT ?, ?
       WHERE (SELECT COUNT(*) FROM founding_pro
              WHERE user_id != ? AND (claimed_at IS NOT NULL OR held_at > ?)) < ?
       ON CONFLICT (user_id) DO UPDATE SET held_at = excluded.held_at
       WHERE founding_pro.claimed_at IS NULL`,
    )
    .bind(uid, now, uid, now - FOUNDING_HOLD_MS, FOUNDING_CAP)
    .run();
  return Number(res.meta?.changes ?? 0) > 0;
}

/** Give back an unclaimed hold (the checkout couldn't be created). */
export async function releaseFoundingHold(db: D1Database, uid: number): Promise<void> {
  await db.prepare('DELETE FROM founding_pro WHERE user_id = ? AND claimed_at IS NULL').bind(uid).run();
}

/** Record a completed founding checkout. Idempotent: a retried webhook keeps the first claim. */
export async function claimFoundingPlace(db: D1Database, uid: number, checkoutId: string, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO founding_pro (user_id, held_at, claimed_at, checkout_id) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET claimed_at = excluded.claimed_at, checkout_id = excluded.checkout_id
       WHERE founding_pro.claimed_at IS NULL`,
    )
    .bind(uid, now, now, checkoutId)
    .run();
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
