import { refTag } from '../lib/ref-tag.ts';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppBindings } from '../types.js';
import { kvKeys } from '@aired/core';
import { requireWebSession } from '../middleware/auth.js';
import { requireCsrfHeader } from '../middleware/csrf.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { billingEnabled, isEntitled, teamPlanEnabled } from '../lib/entitlements.js';
import { verifyStripeSignature } from '../lib/billing/signature.js';
import {
  isFinalRefusal,
  isPermissionError,
  BillingConfigError,
  HANDLED_EVENTS,
  checkoutConfigProblem,
  eventSubscription,
  isMissingCustomer,
  StripeError,
  stripeKeyProblem,
  subscriptionIdFromEvent,
  uidFromEvent,
  type NormalizedSubscription,
} from '../lib/billing/stripe-shapes.js';
import {
  fetchCharge,
  refundFraudulentCharge,
  cancelSubscription,
  createCheckout,
  createCustomer,
  createPortal,
  chargesForInvoice,
  fetchChargePaymentIntent,
  paidInvoicesOfSubscription,
  fetchSubscription,
  listActiveSubscriptions,
  subscriptionsForPaymentIntent,
} from '../lib/billing/stripe.js';
import {
  RISK_EVENTS,
  alreadyEnded,
  currentPeriodOf,
  fraudWarningChargeId,
  fraudWarningRefundAction,
  planRiskEvent,
  refundEndsPro,
} from '../lib/billing/risk-events.js';
import { userRowExists,
  ensureUser,
  hasEvent,
  recordEvent,
  getSubscription,
  getCustomerId,
  saveCustomerId,
  forgetCustomer,
  findUidByCustomer,
  syncSubscription,
} from '../lib/billing/store.js';
import { logError } from '../lib/log.js';
import {
  FOUNDING_HOLD_MS,
  claimFoundingPlace,
  foundingCheckoutOf,
  foundingCoupon,
  foundingEmailHash,
  foundingOn,
  foundingState,
  holdFoundingPlace,
  releaseFoundingHold,
} from '../lib/founding.ts';
import { joinWaitlist, parseWaitlist } from '../lib/team-waitlist.ts';
import { emailKey } from '../lib/email-key.ts';
import { noteCheckout, notePaid } from '../lib/upgrade-prompts.ts';
import {
  billingStatus,
  checkoutGate,
  customerIdempotencyKey,
  isProPrice,
  parseInterval,
  parseWebhookEvent,
  planWebhookEvent,
  resolveWebhookUid,
  siteOrigin,
  upgradeInterval,
  type Interval,
  type WebhookEvent,
  isTeamPrice,
  teamExtraSeats,
} from '../lib/billing/webhook-plan.js';
import { setWorkspacePlan } from '../lib/workspace-store.ts';

type User = NonNullable<AppBindings['Variables']['user']>;

const BILLING_OFF = 'Billing is not available yet';
const CHECKOUT_FAILED = 'Could not start checkout. Please try again.';
const ALREADY_PRO = 'You already have Pro';
const PROCESSING = 'Your payment is still processing. This can take a few minutes, or longer for bank payments.';
const NO_ACCOUNT = 'No billing account yet';
const PAYMENT_FAILED = 'Your last payment failed. Update your card in Manage billing.';
const MISCONFIGURED = 'Billing is misconfigured';
const FOUNDING_GONE = "The founding price isn't available to this account any more. Pro is $108 a year.";

/** A setup problem that makes every Stripe call pointless (bad key type, conflicting flags), or null. */
function configProblem(env: AppBindings['Bindings']): string | null {
  return stripeKeyProblem(env.STRIPE_SECRET_KEY) ?? checkoutConfigProblem(env);
}

const billing = new Hono<AppBindings>();
const upgrade = new Hono<AppBindings>();

type CheckoutResult =
  | { kind: 'pro' }
  | { kind: 'payment_failed' }
  | { kind: 'processing' }
  | { kind: 'founding_unavailable' }
  | { kind: 'url'; url: string };

/**
 * Start a Stripe Checkout for this user, unless a live subscription already
 * exists. Every checkout runs on the user's one Stripe customer, and Stripe is
 * asked for that customer's live subscriptions first, so a second checkout
 * before the first webhook lands can't open a second subscription.
 * If Stripe no longer has the saved customer (deleted, or saved against another
 * Stripe account), the stale rows are dropped and it retries once on a new one.
 */
async function startCheckout(c: Context<AppBindings>, user: User, interval: Interval, founding = false): Promise<CheckoutResult> {
  const db = c.env.DB;
  const existing = await getSubscription(db, user.id);
  if (isEntitled(existing, new Date())) return { kind: 'pro' };

  // The users row first: billing_customers and subscriptions both reference it.
  await ensureUser(db, user);
  const customerId =
    existing?.customerId ?? (await getCustomerId(db, user.id)) ?? (await newCustomer(c, user, null));

  try {
    return await checkoutOn(c, user, interval, customerId, founding);
  } catch (err) {
    if (!isMissingCustomer(err)) throw err;
    console.warn({ event: 'billing_customer_missing', uid: user.id, customerId });
    await forgetCustomer(db, user.id, customerId);
    const fresh = await newCustomer(c, user, customerId);
    return await checkoutOn(c, user, interval, fresh, founding);
  }
}

/** The live-subscription check and the Checkout session, on one customer. */
async function checkoutOn(
  c: Context<AppBindings>,
  user: User,
  interval: Interval,
  customerId: string,
  founding: boolean,
): Promise<CheckoutResult> {
  const now = new Date();
  // Any live subscription on the user's own customer blocks a new one, whatever its price.
  const gate = checkoutGate(await listActiveSubscriptions(c.env, customerId), (s) => isEntitled(s, now));
  if (gate?.kind === 'pro' || gate?.kind === 'payment_failed') {
    // The webhook hasn't landed yet (or was lost): store what Stripe says now,
    // so status and the portal see it. Only a Pro price is stored.
    await storeIfProPrice(c, user.id, gate.sub);
    return { kind: gate.kind };
  }
  if (gate?.kind === 'processing') return { kind: 'processing' };

  const url = await createCheckoutMaybeFounding(c, user, interval, customerId, founding, Date.now());
  if (url === null) return { kind: 'founding_unavailable' };
  // The upgrade funnel: a checkout started, credited to the last prompt clicked.
  await noteCheckout(c.env.DB, user.id, Date.now());
  return { kind: 'url', url };
}

/** The account's email: the session's, else the D1 users row's. */
async function accountEmail(c: Context<AppBindings>, user: { id: number; email: string | null }): Promise<string | null> {
  if (user.email) return user.email;
  const row = await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(user.id).first<{ email: string | null }>();
  return row?.email ?? null;
}

/**
 * Create the Checkout session. Founding Pro only when the person asked for it
 * (`founding`, from POST /api/billing/checkout; never GET /upgrade), on the
 * yearly price, with the offer on and a place held (lib/founding.ts); the
 * session then expires when the hold does. Returns null when founding was
 * asked for and can't be had, so the person sees why instead of a full-price
 * checkout. If Stripe refuses the coupon (wrong id, deleted or expired in
 * Stripe), this attempt's hold is given back and the checkout goes ahead at
 * the normal price rather than failing.
 */
async function createCheckoutMaybeFounding(
  c: Context<AppBindings>,
  user: User,
  interval: Interval,
  customerId: string,
  wantFounding: boolean,
  nowMs: number,
): Promise<string | null> {
  const base = { uid: user.id, interval, customerId, email: user.email, origin: siteOrigin(c.env) };
  if (!wantFounding) return (await createCheckout(c.env, base)).url;
  const coupon = foundingCoupon(c.env);
  if (interval !== 'year' || coupon === null || !foundingOn(c.env, nowMs)) return null;
  const hash = await foundingEmailHash(await accountEmail(c, user), c.env.SESSION_SECRET);
  const hold = await holdFoundingPlace(c.env.DB, user.id, hash, nowMs);
  if (hold === null) return null;
  try {
    const expiresAt = Math.floor((nowMs + FOUNDING_HOLD_MS) / 1000);
    const { url } = await createCheckout(c.env, { ...base, founding: { coupon, expiresAt } });
    console.log({ event: 'billing_founding_checkout', uid: user.id });
    return url;
  } catch (err) {
    await releaseFoundingHold(c.env.DB, user.id, hold);
    const couponRefused = err instanceof StripeError && err.status === 400 && (err.param ?? '').startsWith('discounts');
    if (!couponRefused) throw err;
    console.error({ event: 'billing_founding_coupon_refused', uid: user.id, code: err.code, fix: 'check STRIPE_FOUNDING_COUPON names a live coupon' });
    return (await createCheckout(c.env, base)).url;
  }
}

/**
 * A completed founding checkout claims its place. The account is the one our
 * customer row maps to, else the session's client_reference_id. Recorded even
 * past the cap or the end date: they paid the founding price, so they count.
 */
async function claimFoundingIfAny(c: Context<AppBindings>, evt: WebhookEvent): Promise<void> {
  const found = foundingCheckoutOf(evt.raw, foundingCoupon(c.env));
  if (!found) return;
  const byCustomer = found.customerId ? await findUidByCustomer(c.env.DB, found.customerId) : null;
  const ref = found.clientReferenceId !== null && /^[1-9][0-9]{0,15}$/.test(found.clientReferenceId) ? Number(found.clientReferenceId) : null;
  const uid = byCustomer ?? ref;
  if (uid === null) {
    console.warn({ event: 'billing_founding_no_uid', eventId: evt.id });
    return;
  }
  const email = (await c.env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(uid).first<{ email: string | null }>())?.email ?? null;
  await claimFoundingPlace(c.env.DB, uid, await foundingEmailHash(email, c.env.SESSION_SECRET), found.checkoutId, Date.now());
  console.log({ event: 'billing_founding_claimed', uid, eventId: evt.id });
}

async function storeIfProPrice(c: Context<AppBindings>, uid: number, sub: NormalizedSubscription): Promise<void> {
  if (!isProPrice(sub.priceId, c.env)) {
    console.warn({ event: 'billing_live_sub_not_pro_price', uid, subscriptionId: sub.id, priceId: sub.priceId });
    return;
  }
  await syncAndNotePaid(c, uid, sub);
}

/**
 * Store the subscription, and when it turns Pro on for an account that
 * didn't have it (a new or restarted subscription, not a renewal), count a
 * payment in the upgrade funnel (lib/upgrade-prompts.ts).
 */
async function syncAndNotePaid(c: Context<AppBindings>, uid: number, sub: NormalizedSubscription): Promise<void> {
  const now = new Date();
  const before = isEntitled(await getSubscription(c.env.DB, uid), now);
  await syncSubscription(c.env, uid, sub);
  if (!before && isEntitled(await getSubscription(c.env.DB, uid), now)) await notePaid(c.env.DB, uid, now.getTime());
}

/**
 * Create and save the user's Stripe customer; if another request saved one
 * first, use that. `replacing` is the id of a customer Stripe no longer has.
 */
async function newCustomer(c: Context<AppBindings>, user: User, replacing: string | null): Promise<string> {
  const { id } = await createCustomer(c.env, {
    uid: user.id,
    email: user.email,
    idempotencyKey: customerIdempotencyKey(siteOrigin(c.env), user.id, replacing),
  });
  await saveCustomerId(c.env.DB, user.id, id);
  return (await getCustomerId(c.env.DB, user.id)) ?? id;
}

function logBillingError(event: string, uid: number | null, err: unknown): void {
  // Messages from lib/billing never carry keys; never log bodies or emails.
  console.error({ event, uid, error: err instanceof Error ? err.message : String(err) });
}

// GET /api/billing/status — public; plan is null when signed out. `founding`
// is the Founding Pro offer (lib/founding.ts), null unless it's on with places left.
billing.get('/status', async (c) => {
  const enabled = billingEnabled(c.env);
  const user = c.get('user');
  const row = enabled && user ? await getSubscription(c.env.DB, user.id) : null;
  const entitled = isEntitled(row, new Date());
  let founding = null;
  try {
    const caller = user && !entitled ? { id: user.id, email: await accountEmail(c, user) } : null;
    founding = await foundingState(c.env.DB, c.env, Date.now(), caller, c.env.SESSION_SECRET);
  } catch (err) {
    logBillingError('billing_founding_state_failed', user?.id ?? null, err);
  }
  return c.json({ ...billingStatus({ enabled, signedIn: user !== null, row, entitled }), founding });
});

// POST /api/billing/team-waitlist — {email?, editors?} → {joined: true}.
// Team isn't built yet; this collects who wants it (lib/team-waitlist.ts).
// Works signed out. Signed in, the email defaults to the account's, and the
// entry is deleted with the account. Same answer whether or not the email
// was already on the list, including when today's caps are full; only the
// owner of an address (signed in with it) can change its entry.
billing.post('/team-waitlist', rateLimit(TIERS.waitlist), async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const user = c.get('user');
  const parsed = parseWaitlist(body, user ? await accountEmail(c, user) : null);
  if (parsed.ok === 'trap') return c.json({ joined: true });
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  try {
    const caller = user ? { id: user.id, emailKey: emailKey(await accountEmail(c, user)) } : null;
    const result = await joinWaitlist(c.env.DB, parsed.input, caller, Date.now());
    if (result === 'full') return c.json({ error: "The waitlist isn't taking more today. Try again tomorrow." }, 503);
    console.log({ event: 'team_waitlist_joined', signedIn: user !== null });
    return c.json({ joined: true });
  } catch (err) {
    logBillingError('team_waitlist_failed', user?.id ?? null, err);
    return c.json({ error: 'Could not join the waitlist. Please try again.' }, 503);
  }
});

// POST /api/billing/checkout — {interval, founding?} → {url} of a Stripe Checkout
// session. `founding: true` asks for Founding Pro (yearly only): 409
// founding_unavailable when it can't be had.
billing.post('/checkout', requireWebSession, requireCsrfHeader, rateLimit(TIERS.billing), async (c) => {
  if (!billingEnabled(c.env)) return c.json({ error: BILLING_OFF }, 503);
  const user = c.get('user')!;
  const problem = configProblem(c.env);
  if (problem) {
    console.error({ event: 'billing_misconfigured', error: problem });
    return c.json({ error: MISCONFIGURED }, 503);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const interval = fields ? parseInterval(fields['interval']) : null;
  if (interval === null) {
    return c.json({ error: "interval must be 'month' or 'year'" }, 400);
  }
  const founding = fields?.['founding'] === true;

  try {
    const result = await startCheckout(c, user, interval, founding);
    if (result.kind === 'pro') return c.json({ error: ALREADY_PRO, code: 'already_pro' }, 409);
    if (result.kind === 'founding_unavailable') return c.json({ error: FOUNDING_GONE, code: 'founding_unavailable' }, 409);
    if (result.kind === 'payment_failed') {
      return c.json({ error: PAYMENT_FAILED, code: 'payment_failed' }, 409);
    }
    if (result.kind === 'processing') return c.json({ error: PROCESSING, code: 'processing' }, 409);
    return c.json({ url: result.url });
  } catch (err) {
    logBillingError('billing_checkout_failed', user.id, err);
    if (err instanceof BillingConfigError) return c.json({ error: MISCONFIGURED }, 503);
    return c.json({ error: CHECKOUT_FAILED }, 502);
  }
});

// POST /api/billing/portal — {url} of a Stripe billing portal session
billing.post('/portal', requireWebSession, requireCsrfHeader, rateLimit(TIERS.billing), async (c) => {
  if (!billingEnabled(c.env)) return c.json({ error: BILLING_OFF }, 503);
  const user = c.get('user')!;

  let customerId: string | null = null;
  try {
    customerId =
      (await getSubscription(c.env.DB, user.id))?.customerId ?? (await getCustomerId(c.env.DB, user.id));
    if (!customerId) return c.json({ error: NO_ACCOUNT }, 404);
    const { url } = await createPortal(c.env, customerId, `${siteOrigin(c.env)}/dashboard`);
    return c.json({ url });
  } catch (err) {
    if (customerId && isMissingCustomer(err)) {
      // Stripe no longer has this customer: drop the stale rows; nothing to manage.
      console.warn({ event: 'billing_customer_missing', uid: user.id, customerId });
      try {
        await forgetCustomer(c.env.DB, user.id, customerId);
        return c.json({ error: NO_ACCOUNT }, 404);
      } catch (forgetErr) {
        err = forgetErr;
      }
    }
    logBillingError('billing_portal_failed', user.id, err);
    if (err instanceof BillingConfigError) return c.json({ error: MISCONFIGURED }, 503);
    return c.json({ error: 'Could not open billing. Please try again.' }, 502);
  }
});

// POST /api/billing/webhook — Stripe events. No cookie, so no CSRF header.
// Handled synchronously so the status code tells Stripe whether to retry.
billing.post('/webhook', async (c) => {
  // Raw body first: the signature covers these exact bytes.
  const body = await c.req.text();
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return c.json({ error: BILLING_OFF }, 503);

  const signed = await verifyStripeSignature(
    body,
    c.req.header('Stripe-Signature'),
    secret,
    Math.floor(Date.now() / 1000),
  );
  if (!signed) return c.json({ error: 'Invalid signature' }, 400);

  const evt = parseWebhookEvent(body);
  if (!evt) return c.json({ error: 'Invalid event' }, 400);

  if (await hasEvent(c.env.DB, evt.id)) {
    return c.json({ received: true, duplicate: true });
  }

  // Recorded only after handling succeeds, so a failure leaves nothing behind
  // and Stripe's retry is processed in full.
  try {
    await handleEvent(c, evt);
    await recordEvent(c.env.DB, evt.id, evt.type);
    return c.json({ received: true });
  } catch (err) {
    logError('billing_webhook_failed', err, { eventId: evt.id, type: evt.type }, c.get('requestId'));
    return c.json({ error: 'Webhook processing failed' }, 500);
  }
});

/** Re-fetch the subscription an event points at and store it. Returns quietly for events to ignore. */
async function handleEvent(c: Context<AppBindings>, evt: WebhookEvent): Promise<void> {
  if (RISK_EVENTS.includes(evt.type)) return handleRiskEvent(c, evt);
  if (evt.type === 'checkout.session.completed') await claimFoundingIfAny(c, evt);

  const plan = planWebhookEvent(evt, HANDLED_EVENTS, subscriptionIdFromEvent);
  if (plan === 'ignore') return;

  let sub = await fetchSubscription(c.env, plan.subscriptionId);
  if (!sub && evt.type === 'customer.subscription.deleted') {
    // Gone from Stripe (e.g. a Managed Payments data deletion): the event's own
    // object is the last state we'll ever see, so store that.
    sub = eventSubscription(evt.raw);
    if (sub) console.warn({ event: 'billing_webhook_sub_gone_using_event', eventId: evt.id, subscriptionId: sub.id });
  }
  if (!sub) return;
  await storeSubscription(c, evt, sub);
}

/** Store a subscription for its user. Returns the uid, or null when it was skipped (not Pro, no user). */
async function storeSubscription(
  c: Context<AppBindings>,
  evt: WebhookEvent,
  sub: NormalizedSubscription,
): Promise<number | null> {
  // A Team subscription (lib/workspace-store.ts): it sets its workspace's plan
  // and seats, and nothing about the person's own plan. Only with Team on and
  // its prices configured; Stripe signed the event, so its metadata is ours.
  if (teamPlanEnabled(c.env) && isTeamPrice(sub.priceId, c.env)) {
    if (sub.workspaceId === undefined) {
      console.warn({ event: 'billing_webhook_team_no_workspace', eventId: evt.id, subscriptionId: sub.id });
      return null;
    }
    // The payer must be the workspace's primary owner (its billing contact):
    // someone else's subscription can't turn a workspace on, or off.
    const payer = await webhookUid(c, evt, sub);
    const ws = await c.env.DB.prepare('SELECT primary_owner_id FROM workspaces WHERE id = ? AND deleted_at IS NULL').bind(sub.workspaceId).first<{ primary_owner_id: number }>();
    if (ws === null || payer === null || payer !== ws.primary_owner_id) {
      console.warn({ event: 'billing_webhook_team_payer_mismatch', eventId: evt.id, workspaceId: sub.workspaceId, subscriptionId: sub.id });
      return null;
    }
    const paid = isEntitled({ status: sub.status, currentPeriodEnd: sub.currentPeriodEnd }, new Date());
    const ok = await setWorkspacePlan(c.env.DB, sub.workspaceId, { plan: paid ? 'team' : 'lapsed', interval: sub.interval, extraSeats: teamExtraSeats(sub.moreItems, c.env) }, `stripe:${evt.id}`, Date.now(), { id: sub.id, paid });
    // Not applied: another subscription owns the workspace (a late event from an old one).
    if (!ok) console.warn({ event: 'billing_webhook_team_not_applied', eventId: evt.id, workspaceId: sub.workspaceId, subscriptionId: sub.id });
    return null;
  }
  // Only our Pro prices grant Pro; other products on the Stripe account don't.
  if (!isProPrice(sub.priceId, c.env)) {
    console.warn({ event: 'billing_webhook_not_pro_price', eventId: evt.id, subscriptionId: sub.id, priceId: sub.priceId });
    return null;
  }

  const uid = await webhookUid(c, evt, sub);
  if (uid === null) {
    console.warn({ event: 'billing_webhook_no_uid', eventId: evt.id, type: evt.type });
    return null;
  }

  // INSERT OR IGNORE: leaves a real users row alone; adds a stub only when none exists.
  await ensureUser(c.env.DB, { id: uid, login: `user-${uid}`, email: null, name: null });
  await syncAndNotePaid(c, uid, sub);
  return uid;
}

/** Our customer → user mapping first; metadata only for a customer we've never stored. */
async function webhookUid(c: Context<AppBindings>, evt: WebhookEvent, sub: NormalizedSubscription): Promise<number | null> {
  const dbUid = await findUidByCustomer(c.env.DB, sub.customerId);
  const metadataUid = sub.uid ?? uidFromEvent(evt.raw);
  // The account must still exist (its KV user record or its D1 users row;
  // account deletion removes both), or an event arriving during or after
  // account deletion would re-create the billing rows it removed.
  const candidate = dbUid ?? metadataUid;
  const userExists =
    candidate === null ||
    (await c.env.PAGES_KV.get(kvKeys.user(candidate))) !== null ||
    (await userRowExists(c.env.DB, candidate));
  const { uid, conflict, deletedUser } = resolveWebhookUid(dbUid, metadataUid, userExists);
  if (deletedUser) {
    console.log({ event: 'billing_webhook_deleted_account', eventId: evt.id, customerId: sub.customerId, metadataUid });
  }
  if (conflict) {
    console.warn({
      event: 'billing_webhook_uid_mismatch',
      eventId: evt.id,
      customerId: sub.customerId,
      dbUid,
      metadataUid,
    });
  }
  return uid;
}

/**
 * Risk events. A dispute or an early fraud warning ends Pro; a full refund
 * ends it when it refunds the current period's payment (refundEndsPro). Ending
 * Pro cancels the subscription now and stores the result, which removes
 * `ent:<uid>`. An early fraud warning also refunds the charge in full.
 */
async function handleRiskEvent(c: Context<AppBindings>, evt: WebhookEvent): Promise<void> {
  const paidPro = await endProForRiskEvent(c, evt);
  // After Pro has ended, so a refund failure can never keep Pro on. Only a
  // charge that paid for Pro is refunded; anything else on the account is
  // left to the owner.
  if (evt.type === 'radar.early_fraud_warning.created') {
    if (paidPro) await refundFlaggedCharge(c, evt);
    else console.log({ event: 'billing_efw_refund_skipped', eventId: evt.id, why: 'not_a_pro_charge' });
  }
}

/**
 * An early fraud warning: refund the charge in full (owner's decision,
 * 2026-11-25), unless it's already refunded or disputed. The refund then
 * sends charge.refunded, which finds the subscription already canceled and
 * stops there. Logs one line. A key without "Refunds: write" is logged and
 * answered 200: Pro has already ended, and retrying wouldn't help.
 */
async function refundFlaggedCharge(c: Context<AppBindings>, evt: WebhookEvent): Promise<void> {
  const chargeId = fraudWarningChargeId(evt);
  if (!chargeId) {
    console.warn({ event: 'billing_efw_refund_skipped', eventId: evt.id, why: 'no_charge' });
    return;
  }
  const charge = await fetchCharge(c.env, chargeId);
  if (charge === null) {
    console.warn({ event: 'billing_efw_refund_skipped', eventId: evt.id, chargeId, why: 'charge_missing' });
    return;
  }
  const action = fraudWarningRefundAction(charge);
  if (action !== 'refund') {
    console.log({ event: 'billing_efw_refund_skipped', eventId: evt.id, chargeId, why: action });
    return;
  }
  try {
    const refundId = await refundFraudulentCharge(c.env, chargeId);
    console.log({ event: 'billing_efw_refunded', eventId: evt.id, chargeId, refundId });
  } catch (err) {
    if (isPermissionError(err)) {
      console.error({ event: 'billing_efw_refund_not_permitted', eventId: evt.id, chargeId, fix: 'add Refunds: write to the restricted key, then refund this charge by hand' });
      return;
    }
    // Stripe refused for good (for example a charge too old to refund):
    // retrying can't help and Pro has already ended. Network errors, 5xx,
    // 409 and 429 still throw so Stripe retries.
    if (isFinalRefusal(err)) {
      console.error({ event: 'billing_efw_refund_refused', eventId: evt.id, chargeId, code: (err as { code?: unknown }).code ?? null });
      return;
    }
    throw err;
  }
}

/** Ends Pro for a risk event. Returns whether the charge paid for a Pro subscription. */
async function endProForRiskEvent(c: Context<AppBindings>, evt: WebhookEvent): Promise<boolean> {
  const plan = planRiskEvent(evt);
  if (plan.action === 'ignore') return false;
  if (plan.action === 'log_partial_refund') {
    console.log({ event: 'billing_partial_refund', eventId: evt.id, chargeId: plan.chargeId });
    return false;
  }
  const notSubscription = (why: string): false => {
    console.log({ event: 'billing_risk_not_subscription', reason: plan.reason, eventId: evt.id, why });
    return false;
  };
  if (plan.action === 'no_payment_intent') return notSubscription('no_payment_intent');

  const paymentIntentId =
    plan.action === 'resolve_payment_intent'
      ? plan.paymentIntentId
      : await fetchChargePaymentIntent(c.env, plan.chargeId);
  if (!paymentIntentId) return notSubscription('no_payment_intent');

  const paidBy = await subscriptionsForPaymentIntent(c.env, paymentIntentId);
  if (paidBy.size === 0) return notSubscription('no_invoice_payment');

  let paidPro = false;
  for (const [subscriptionId, refundedInvoiceIds] of paidBy) {
    const before = await fetchSubscription(c.env, subscriptionId);
    if (!before) {
      notSubscription('subscription_gone');
      continue;
    }
    if (!isProPrice(before.priceId, c.env)) {
      console.warn({ event: 'billing_risk_not_pro_price', eventId: evt.id, subscriptionId, priceId: before.priceId });
      continue;
    }
    paidPro = true;
    // A refund ends Pro only when it refunds the payment for the current
    // period and nothing else pays for it (risk-events.ts refundEndsPro).
    // Disputes and fraud warnings always end it.
    if (plan.reason === 'refund' && !alreadyEnded(before.status)) {
      const decision = await refundEndsPro(
        { refundedInvoiceIds, current: currentPeriodOf(before) },
        {
          paidInvoices: () => paidInvoicesOfSubscription(c.env, subscriptionId),
          chargesForInvoice: (invoiceId) => chargesForInvoice(c.env, invoiceId),
        },
      );
      if (!decision.ends) {
        console.log({ event: 'billing_refund_kept_pro', eventId: evt.id, subscriptionId, why: decision.why, keptBy: decision.keptBy });
        continue;
      }
    }
    const result = alreadyEnded(before.status)
      ? 'already_ended'
      : await cancelSubscription(c.env, subscriptionId, `aired: ${plan.reason}`);
    const after = (await fetchSubscription(c.env, subscriptionId)) ?? {
      ...before,
      status: 'canceled',
      cancelAtPeriodEnd: false,
    };
    const uid = await storeSubscription(c, evt, after);
    console.log({ event: 'billing_pro_revoked', reason: plan.reason, eventId: evt.id, uid, subscriptionId, result });
  }
  return paidPro;
}

// GET /upgrade?interval=year|month — sign in if needed, then go to Stripe Checkout.
upgrade.get('/upgrade', rateLimit(TIERS.billing), async (c) => {
  const ref = refTag(c.req.query('ref'));
  if (!billingEnabled(c.env)) return c.redirect(ref !== null ? `/pricing?ref=${ref}` : '/pricing', 302);
  const interval = upgradeInterval(c.req.query('interval'));

  const user = c.get('user');
  if (!user) {
    const back = `/upgrade?interval=${interval}`;
    return c.redirect(`/auth/login?return=${encodeURIComponent(back)}${ref !== null ? `&ref=${ref}` : ''}`, 302);
  }
  // Billing is for a person on the website: not a CLI token, an API key or a connected app.
  if (c.get('via') !== 'cookie') {
    return c.json({ error: 'Sign in on the aired website to buy Pro.' }, 403);
  }

  const problem = configProblem(c.env);
  if (problem) {
    console.error({ event: 'billing_misconfigured', error: problem });
    return c.redirect('/pricing?checkout=error', 302);
  }

  try {
    const result = await startCheckout(c, user, interval);
    if (result.kind === 'pro') return c.redirect('/dashboard', 302);
    if (result.kind === 'payment_failed') return c.redirect('/dashboard?billing=payment_failed', 302);
    if (result.kind === 'processing') return c.redirect('/pricing?checkout=processing', 302);
    if (result.kind === 'founding_unavailable') return c.redirect('/pricing', 302); // not asked for here; for the type
    return c.redirect(result.url, 303);
  } catch (err) {
    logBillingError('billing_upgrade_failed', user.id, err);
    return c.redirect('/pricing?checkout=error', 302);
  }
});

export { billing, upgrade };
