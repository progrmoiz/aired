/**
 * "See who opened it": what each plan gets, in one place. These are the
 * switches the owner decides pricing with; change them here, not in the
 * routes. The defaults follow the pricing study (30 Nov 2026, revised 1 Dec):
 * Free gets an email on the first open of a page, its total opens, and one
 * recipient link per page with the name of who opened it (when and how
 * often); Pro gets as many links as it likes, time on page, every-visit and
 * per-person alerts and slide-level detail.
 * No imports, so tests load it directly.
 *
 * Opens are recorded the same way on every plan (lib/open-beacon.ts), so an
 * owner who upgrades sees the detail of opens from before.
 */

export type OpenLimits = {
  /** Recipient links one page can have, turned-off ones included. 0: recipient links need Pro. */
  linksPerPage: number;
  /** Per-recipient numbers: who opened it, when, how often, each visit. False: page totals only. */
  perRecipient: boolean;
  /** Time on page (total and per visit), countries and devices. */
  timeOnPage: boolean;
  /** For decks: which slides each visit saw, and for how long. */
  slides: boolean;
  /** "Every visit" alerts. False: "first open" only. */
  everyVisitAlerts: boolean;
  /** Alerts for one recipient, not just the whole page. */
  recipientAlerts: boolean;
  /**
   * Alert emails about anonymous opens (no recipient link or confirmed email) one account
   * gets in 24 hours, whatever its settings: the email-bomb ceiling for opens anyone can fake.
   */
  alertsPerDay: number;
  /**
   * Alert emails that name a recipient (a link or confirmed email) one account gets in 24
   * hours. A separate allowance, so anonymous traffic can't use it up and silence real alerts.
   */
  namedAlertsPerDay: number;
};

export const OPEN_LIMITS: { free: OpenLimits; pro: OpenLimits } = {
  free: { linksPerPage: 1, perRecipient: true, timeOnPage: false, slides: false, everyVisitAlerts: false, recipientAlerts: false, alertsPerDay: 20, namedAlertsPerDay: 20 },
  pro: { linksPerPage: 200, perRecipient: true, timeOnPage: true, slides: true, everyVisitAlerts: true, recipientAlerts: true, alertsPerDay: 100, namedAlertsPerDay: 200 },
};

/** A page load counts as an open once it has been visible this long in a real browser. */
export const OPEN_MIN_MS = 1500;
/** Opens of one recipient this close together are one visit. */
export const VISIT_GAP_MS = 30 * 60 * 1000;
/** How long opens are kept, and how far back the report reads. */
export const OPENS_KEEP_DAYS = 90;
/**
 * New opens one page records in 24 hours, counted apart for anonymous opens and for opens
 * through a recipient link or confirmed email; past it, opens aren't recorded until the window ends.
 */
export const OPENS_PER_PAGE_DAY = 5000;
/** Anonymous opens of one page one network can record in 24 hours. */
export const OPENS_PER_NETWORK_DAY = 50;
/** Opens one recipient (link or confirmed email) can record in 24 hours. */
export const OPENS_PER_RECIPIENT_DAY = 100;
/** Recipient opens of one page one network can record in 24 hours. */
export const RECIPIENT_OPENS_PER_NETWORK_DAY = 200;
/** How long a page load's open token works: a tab left open a day stops reporting. */
export const OPEN_TOKEN_SECONDS = 24 * 3600;
/** Clock slack between the server and the beacon's own count of visible time. */
export const OPEN_CLOCK_SLACK_MS = 10_000;
/** Beacons after the open that one page load can record (about 4 hours of minute pings). */
export const OPEN_UPDATES_PER_LOAD = 300;
/** Visible time one page load can add up to: a tab left open isn't a day-long read. */
export const OPEN_MAX_MS = 4 * 60 * 60 * 1000;

/** An alert waits until the visit has been quiet this long, so the email can say how long it lasted. */
export const ALERT_QUIET_MS = 3 * 60 * 1000;
/** ...but never longer than this after the open. */
export const ALERT_MAX_WAIT_MS = 30 * 60 * 1000;
/** At most one alert email per page in this window, digest off. */
export const ALERT_PAGE_GAP_SECONDS = 5 * 60;
/** With the digest on: at most one email per page an hour. */
export const ALERT_DIGEST_SECONDS = 60 * 60;
/** Queued alerts older than this are dropped (the page was throttled for hours, or mail is down). */
export const ALERT_DROP_MS = 6 * 60 * 60 * 1000;
/** Pages one owner can have sent in one cron run, so one busy account can't hold up the rest. */
export const ALERT_PAGES_PER_OWNER = 5;
/** How long one cron run spends on alerts before leaving the rest for the next. */
export const ALERT_RUN_BUDGET_MS = 20_000;
/** Visits one email lists; the rest are counted. */
export const ALERT_ITEMS_MAX = 20;
