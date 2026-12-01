/**
 * Alerts beyond email (Slack, webhooks, the digest) and the reading map:
 * what each plan gets, and the knobs. No imports, so tests load it directly.
 */

export type AlertLimits = {
  /** Slack + webhook channels an account can have. 0: Pro only. */
  channels: number;
  /**
   * Events anyone could set off (anonymous opens, comments, form responses) one account can
   * send to its channels in 24 hours. Each event counts once, whatever the number of channels.
   */
  eventsPerDay: number;
  /**
   * Events that name someone the owner sent the page to (opens through a recipient link or a
   * confirmed email, acceptances), counted apart: a flood of the first can't silence these.
   */
  namedEventsPerDay: number;
  /** The daily or weekly digest email. */
  digest: boolean;
  /** The digest names who opened what (otherwise: counts per page). */
  digestNames: boolean;
  /** The reading map: sections reached and time on each, per viewer. */
  readingMap: boolean;
};

export const ALERT_LIMITS: { free: AlertLimits; pro: AlertLimits } = {
  free: { channels: 0, eventsPerDay: 0, namedEventsPerDay: 0, digest: true, digestNames: false, readingMap: false },
  pro: { channels: 10, eventsPerDay: 1500, namedEventsPerDay: 1000, digest: true, digestNames: true, readingMap: true },
};

/**
 * A channel added outside the website (an API key, the CLI or a connected
 * app such as an MCP client) starts paused with this reason, and only a
 * signed-in website session can turn it on: a leaked key or a misled agent
 * can't quietly open a lasting route for viewers' data.
 */
export const AWAITING_CONFIRMATION = "Waiting for you to confirm it on the aired website.";

/**
 * Whether this caller may turn on a channel: only the website's own session
 * (auth middleware sets via "cookie" only for a web token in the cookie; a CLI
 * token sent as the cookie stays "cli", an API key "key", MCP "oauth").
 */
export function canConfirmChannel(via: string | null | undefined): boolean {
  return via === "cookie";
}

/** Channels one account can add in an hour (each sends the owner an email). */
export const CHANNEL_ADDS_PER_HOUR = 20;

/** Events a channel can choose. "ping" is the test event, always sent. */
export const ALERT_EVENTS = ["page.opened", "comment.created", "response.created", "page.accepted"] as const;
export type AlertEvent = (typeof ALERT_EVENTS)[number] | "ping";

/** One delivery attempt's deadline. */
export const DELIVERY_TIMEOUT_MS = 5000;
/** Bytes of an endpoint's answer read (and thrown away) at most. */
export const DELIVERY_READ_BYTES = 4096;
/** Wait before attempt 2, 3, … (attempt 1 is right away): 1 min, 5 min, 30 min, 2 h, 6 h. */
export const DELIVERY_BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
/** Attempts per event, the first included. */
export const DELIVERY_ATTEMPTS = DELIVERY_BACKOFF_MS.length + 1;
/** An attempt's lease: a second run won't pick the row up while one is sending it. */
export const DELIVERY_LEASE_MS = 60_000;
/** Failed attempts in a row that pause a channel. */
export const PAUSE_AFTER_FAILURES = 15;
/** Events waiting for one channel at most; past it new ones are dropped. */
export const OUTBOX_PER_CHANNEL = 500;
/** Delivery attempts kept per channel for the dashboard. */
export const DELIVERIES_KEPT = 50;
/** One cron run: rows looked at, per owner, at once, and its time budget. */
export const DELIVERIES_PER_RUN = 60;
export const DELIVERIES_PER_OWNER_RUN = 15;
export const DELIVERY_CONCURRENCY = 6;
export const DELIVERY_RUN_BUDGET_MS = 20_000;
/**
 * One account's share of a run: the time its attempts may take, and how many
 * run at once. Slow or failing endpoints of one account can't hold the run up
 * for everyone else; what's left waits for the next run.
 */
export const DELIVERY_OWNER_RUN_MS = 6000;
export const DELIVERY_OWNER_CONCURRENCY = 2;

/** Digests one cron run sends at most, and its time budget. */
export const DIGESTS_PER_RUN = 50;
export const DIGEST_RUN_BUDGET_MS = 15_000;
/** Pages and people listed in one digest. */
export const DIGEST_PAGES_MAX = 25;
export const DIGEST_PEOPLE_MAX = 8;

/** Reading map: sections per page at most (headings or <section>s), bands at most, title length. */
export const READING_SECTIONS_MAX = 40;
export const READING_BANDS_MAX = 20;
export const READING_TITLE_MAX = 80;
