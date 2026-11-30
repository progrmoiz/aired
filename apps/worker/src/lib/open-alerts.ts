/**
 * "Email me when it's opened": the cron job that sends queued open alerts
 * (routes/opens.ts queues them when an open sets one off).
 *
 * An alert waits until its visit has been quiet for ALERT_QUIET_MS (or
 * ALERT_MAX_WAIT_MS has passed), so the email can say how long the visit
 * lasted and which slides it saw. Then all of a page's waiting visits go out
 * as one email, to the page owner's own account email and nobody else.
 *
 * Floods are capped three ways, so opening a page over and over can't
 * email-bomb its owner:
 *   - per page: one email per ALERT_PAGE_GAP_SECONDS, or per hour with the
 *     digest on (visits in between wait and go in the next one);
 *   - per account: alertsPerDay emails in 24 hours (lib/open-limits.ts);
 *     past it, visits are dropped (the dashboard still shows them);
 *   - per page, new opens: OPENS_PER_PAGE_DAY a day (routes/opens.ts).
 * "First open" alerts fire once, whatever happens.
 */

import { emailSenderFor, type EmailEnv, type EmailSender } from "./email-sender.ts";
import { getEntitlements, type EntitlementsEnv } from "./entitlements.ts";
import { takeDurableSlot } from "./durable-limit.ts";
import { siteOrigin } from "./origin.ts";
import {
  ALERT_DIGEST_SECONDS, ALERT_DROP_MS, ALERT_ITEMS_MAX, ALERT_MAX_WAIT_MS, ALERT_PAGE_GAP_SECONDS, ALERT_QUIET_MS,
} from "./open-limits.ts";
import { openAlertEmail, parseRecipientKey, visitsOf, type AlertItem } from "./opens.ts";
import { dropQueued, listLinks, openByLoad, ownerEmail, pageDigest, queuedFor, queuedPages, recipientOpensSince } from "./opens-store.ts";

export type OpenAlertsEnv = EmailEnv & EntitlementsEnv & { DB: D1Database };

/** Pages one cron run looks at. */
const PAGES_PER_RUN = 25;

export type OpenAlertsResult = { pages: number; sent: number; dropped: number; waiting: number };

export async function runOpenAlerts(env: OpenAlertsEnv, now = Date.now(), sender: EmailSender | null = emailSenderFor(env)): Promise<OpenAlertsResult> {
  const result: OpenAlertsResult = { pages: 0, sent: 0, dropped: 0, waiting: 0 };
  const pages = await queuedPages(env.DB, now - ALERT_QUIET_MS, PAGES_PER_RUN);
  for (const pageId of pages) {
    result.pages++;
    try {
      await sendForPage(env, pageId, now, sender, result);
    } catch (err) {
      console.error({ event: "open_alert_failed", id: pageId, error: String(err) });
    }
  }
  if (result.pages > 0) console.log({ event: "open_alerts", ...result });
  return result;
}

async function sendForPage(env: OpenAlertsEnv, pageId: string, now: number, sender: EmailSender | null, result: OpenAlertsResult): Promise<void> {
  const queued = await queuedFor(env.DB, pageId);
  if (queued.length === 0) return;
  const page = await env.DB.prepare("SELECT title, owner_id, deleted_at FROM pages WHERE id = ?").bind(pageId).first<{ title: string | null; owner_id: number | null; deleted_at: number | null }>();
  // Gone, or someone else's now: the old owner's alerts never go to anyone.
  const stale = queued.filter((q) => page === null || page.deleted_at !== null || page.owner_id !== q.ownerId || now - q.queuedAt > ALERT_DROP_MS);
  if (stale.length > 0) {
    await dropQueued(env.DB, pageId, stale.map((q) => q.loadId));
    result.dropped += stale.length;
  }
  const live = queued.filter((q) => !stale.includes(q));
  if (live.length === 0 || page === null || page.owner_id === null) return;
  // The page's owner now, from its row: never a queued entry's, which may be a previous owner's.
  const ownerId = page.owner_id;

  // Which visits are over (or have waited long enough).
  type Ready = { loadId: string; item: AlertItem; key: string };
  const ready: Ready[] = [];
  const missing: string[] = [];
  const ent = await getEntitlements(env, ownerId);
  const lim = ent.opens;
  const links = new Map((await listLinks(env.DB, pageId, ownerId)).map((l) => [l.token, l.name]));
  for (const q of live) {
    const open = await openByLoad(env.DB, pageId, q.loadId);
    if (open === null) {
      missing.push(q.loadId);
      continue;
    }
    const rows = open.recipient === "" ? [open] : await recipientOpensSince(env.DB, pageId, ownerId, open.recipient, open.openedAt);
    // The visit this open started: the oldest one from it on.
    const visits = visitsOf(rows.length > 0 ? rows : [open], open.recipient === "");
    const visit = visits[visits.length - 1]!;
    const quiet = now - visit.endedAt >= ALERT_QUIET_MS;
    if (!quiet && now - q.queuedAt < ALERT_MAX_WAIT_MS) {
      result.waiting++;
      continue;
    }
    const parsed = parseRecipientKey(open.recipient);
    const name = parsed === null ? null : parsed.kind === "email" ? parsed.email : (links.get(parsed.token) ?? null);
    ready.push({
      loadId: q.loadId,
      key: `${open.recipient}|${visit.startedAt}`,
      item: {
        // Free alerts say that it was opened, not who opened it (lib/open-limits.ts perRecipient).
        who: lim.perRecipient ? name : null,
        startedAt: visit.startedAt,
        opens: visit.opens,
        seconds: lim.timeOnPage && !visit.limited ? Math.round(visit.ms / 1000) : null,
        slides: lim.slides && visit.slides !== null ? Object.keys(visit.slides).map(Number) : null,
        country: lim.timeOnPage ? (visit.countries[0] ?? null) : null,
        device: lim.timeOnPage ? (visit.devices[0] ?? null) : null,
      },
    });
  }
  if (missing.length > 0) {
    await dropQueued(env.DB, pageId, missing);
    result.dropped += missing.length;
  }
  if (ready.length === 0) return;
  if (sender === null) {
    // Mail isn't set up: they wait (and are dropped after ALERT_DROP_MS).
    console.error({ event: "open_alert_email_not_configured", id: pageId });
    return;
  }
  const to = await ownerEmail(env.DB, ownerId);
  if (to === null) {
    await dropQueued(env.DB, pageId, ready.map((r) => r.loadId));
    result.dropped += ready.length;
    return;
  }
  // One email per page per window: the rest wait for the next.
  const digest = await pageDigest(env.DB, pageId, ownerId);
  if (!(await takeDurableSlot(env.DB, `alert:p:${pageId}`, { limit: 1, windowSeconds: digest ? ALERT_DIGEST_SECONDS : ALERT_PAGE_GAP_SECONDS }, now))) {
    result.waiting += ready.length;
    return;
  }
  // The account's ceiling: past it, these visits are dropped, not sent later.
  if (!(await takeDurableSlot(env.DB, `alert:o:${ownerId}`, { limit: lim.alertsPerDay, windowSeconds: 86_400 }, now))) {
    console.warn({ event: "open_alert_owner_cap", id: pageId, owner: ownerId });
    await dropQueued(env.DB, pageId, ready.map((r) => r.loadId));
    result.dropped += ready.length;
    return;
  }
  // Two alerts about the same visit are one line.
  const seen = new Set<string>();
  const items = ready.filter((r) => (seen.has(r.key) ? false : (seen.add(r.key), true))).map((r) => r.item).sort((a, b) => a.startedAt - b.startedAt);
  const origin = siteOrigin(env);
  const message = openAlertEmail({
    to,
    pageTitle: page.title ?? "",
    pageUrl: `${origin}/p/${pageId}`,
    dashboardUrl: `${origin}/dashboard#page/${pageId}/opens`,
    items: items.slice(0, ALERT_ITEMS_MAX),
    more: Math.max(0, items.length - ALERT_ITEMS_MAX),
  });
  await sender.send(message);
  await dropQueued(env.DB, pageId, ready.map((r) => r.loadId));
  result.sent++;
  console.log({ event: "open_alert_sent", id: pageId, visits: items.length, via: sender.kind });
}
