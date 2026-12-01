/**
 * Closing tools (lib/closing.ts): what each plan gets, in one place. The
 * book-a-call button is on every plan; "Accept" with a typed signature and
 * "ask for name and email before viewing" are Pro. Change them here, not in
 * the routes. No imports, so tests load it directly.
 *
 * A downgraded owner's settings stay saved, but Accept and the lead gate
 * stop showing until the page's owner is on Pro again.
 */

export type ClosingLimits = {
  /** The book-a-call / CTA button. */
  cta: boolean;
  /** "Accept" with a typed signature, and receipts. */
  accept: boolean;
  /** Ask for name and email before viewing. */
  leads: boolean;
  /** Leads one page keeps; the gate still opens the page past it, without saving. */
  leadsPerPage: number;
  /** Acceptance alert emails one account gets in 24 hours. */
  acceptAlertsPerDay: number;
};

export const CLOSING_LIMITS: { free: ClosingLimits; pro: ClosingLimits } = {
  free: { cta: true, accept: false, leads: false, leadsPerPage: 0, acceptAlertsPerDay: 0 },
  pro: { cta: true, accept: true, leads: true, leadsPerPage: 10_000, acceptAlertsPerDay: 100 },
};

/** How long a page load's closing token lasts, in seconds: a day. Reloading gets a new one. */
export const CLOSING_TOKEN_SECONDS = 24 * 60 * 60;
/** How long the lead cookie lets the same browser back in without asking again: 30 days. */
export const LEAD_COOKIE_SECONDS = 30 * 24 * 60 * 60;
/** How long a receipt link given to the person who accepted keeps working: 30 days. */
export const RECEIPT_LINK_SECONDS = 30 * 24 * 60 * 60;

/** Viewer write limits, kept in D1 (lib/durable-limit.ts). */
export const CLOSING_WRITE_LIMITS = {
  /** Acceptances from one network on one page, and from one network anywhere. */
  acceptNetworkPage: { limit: 10, windowSeconds: 3600 },
  acceptNetwork: { limit: 30, windowSeconds: 3600 },
  /** Lead form posts from one network on one page, from one network anywhere, and to one page. */
  leadNetworkPage: { limit: 10, windowSeconds: 3600 },
  leadNetwork: { limit: 60, windowSeconds: 3600 },
  leadPage: { limit: 1000, windowSeconds: 86_400 },
  /** CTA clicks counted from one network on one page in a day (more still open the link). */
  ctaNetworkPage: { limit: 50, windowSeconds: 86_400 },
  /** Receipt downloads that need a new render, per caller per hour (cached ones are free). */
  receiptRenders: { limit: 10, windowSeconds: 3600 },
} as const;
