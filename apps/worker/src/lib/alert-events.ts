/**
 * Alerts beyond email: putting events on the queue and delivering them.
 *
 * emitAlertEvent is the one hook other features call (opens, comments,
 * responses, and acceptances from the closing tools):
 *
 *   later(c, emitAlertEvent(c.env, { type: "page.accepted", pageId, ownerId, data }))
 *
 * It does nothing unless the owner's plan has channels (Pro) and one of
 * their active channels listens to the event. Then it takes one slot of the
 * account's daily event budget, writes one outbox row per channel, and makes
 * the first attempt right away. The 5-minute cron (runAlertDeliveries)
 * retries what failed, with backoff (lib/alert-limits.ts), and pauses a
 * channel after PAUSE_AFTER_FAILURES failures in a row, or at once when the
 * endpoint says it's gone; the owner gets one email when that happens.
 */

import type { Context } from "hono";
import { getEntitlements, type EntitlementsEnv } from "./entitlements.ts";
import { takeDurableSlot } from "./durable-limit.ts";
import { siteOrigin, PRODUCTION_ORIGIN } from "./origin.ts";
import { emailSenderFor, type EmailEnv } from "./email-sender.ts";
import { dohResolver } from "./source-net.ts";
import { encryptSecrets, openSecrets, type SecretsEnv } from "./source-secrets.ts";
import { deliver, newEventId, payloadJson, type AlertPayload, type DeliveryNet, type DeliveryResult } from "./alert-channels.ts";
import {
  DELIVERIES_PER_OWNER_RUN, DELIVERIES_PER_RUN, DELIVERY_ATTEMPTS, DELIVERY_BACKOFF_MS, DELIVERY_CONCURRENCY, DELIVERY_OWNER_CONCURRENCY, DELIVERY_OWNER_RUN_MS,
  DELIVERY_RUN_BUDGET_MS, PAUSE_AFTER_FAILURES, type AlertEvent,
} from "./alert-limits.ts";
import {
  channelById, channelsFor, claim, dueRows, enqueue, finish, logDelivery, markFailure, markSuccess, retryAt, type Channel, type OutboxRow,
} from "./alert-store.ts";
import { ownerEmail } from "./opens-store.ts";

export type AlertsEnv = EntitlementsEnv & EmailEnv & SecretsEnv & { DB: D1Database; SITE_ORIGIN?: string };

/** The network a delivery uses. Tests swap these for fakes. */
export const alertNet: { fetcher: typeof fetch; resolve: DeliveryNet["resolve"] | null } = {
  fetcher: (input, init) => fetch(input, init),
  resolve: null,
};

function netFor(env: { SITE_ORIGIN?: string }): DeliveryNet {
  const hosts = new Set<string>();
  for (const o of [siteOrigin(env), PRODUCTION_ORIGIN]) {
    try {
      hosts.add(new URL(o).hostname);
    } catch {
      // not a URL
    }
  }
  return { fetcher: alertNet.fetcher, resolve: alertNet.resolve ?? dohResolver(alertNet.fetcher), ownHosts: [...hosts] };
}

/** Run work after the response when the runtime allows it; otherwise let it run on its own. */
export function later(c: Context, work: Promise<unknown>): void {
  const quiet = work.catch((err) => console.error({ event: "alert_emit_failed", error: String(err) }));
  try {
    c.executionCtx.waitUntil(quiet);
  } catch {
    // No execution context (tests): the promise still runs.
  }
}

// --- Sealing a channel's URL and secret ------------------------------------------------

export async function sealChannel(env: SecretsEnv, id: string, url: string, secret: string | null): Promise<string> {
  const secrets: Record<string, string> = { url };
  if (secret !== null) secrets.secret = secret;
  return encryptSecrets(env, id, secrets, new URL(url).origin);
}

export async function openChannel(env: SecretsEnv, ch: Channel): Promise<{ url: string; secret: string | null } | null> {
  try {
    const o = await openSecrets(env, ch.id, ch.sealed);
    const url = o.secrets.url;
    if (typeof url !== "string" || o.bound !== new URL(url).origin) return null;
    return { url, secret: o.secrets.secret ?? null };
  } catch {
    return null;
  }
}

// --- Emitting ----------------------------------------------------------------------------------

/**
 * `named`: the event is about someone the owner sent the page to (a recipient
 * link, a confirmed email) or an acceptance, and comes out of its own daily
 * budget. Defaults to true for page.accepted, false for everything else.
 */
export type AlertEventInput = { type: Exclude<AlertEvent, "ping">; pageId: string; ownerId: number; data: Record<string, unknown>; named?: boolean };

/** The page part of a payload, from the page's row; null when the page is gone or isn't this owner's. */
async function pageInfo(env: AlertsEnv, pageId: string, ownerId: number): Promise<AlertPayload["page"]> {
  const row = await env.DB.prepare("SELECT title, owner_id, deleted_at FROM pages WHERE id = ?").bind(pageId).first<{ title: string | null; owner_id: number | null; deleted_at: number | null }>();
  if (row === null || row.deleted_at !== null || row.owner_id !== ownerId) return null;
  const origin = siteOrigin(env);
  return { id: pageId, title: (row.title ?? "").slice(0, 200), url: `${origin}/p/${encodeURIComponent(pageId)}`, dashboard_url: `${origin}/dashboard#page/${encodeURIComponent(pageId)}/opens` };
}

/**
 * Queue an event for the owner's channels and try each once right away.
 * Returns how many channels it was queued for. Never throws for a missing
 * plan or channel; storage errors propagate to `later`, which logs them.
 */
export async function emitAlertEvent(env: AlertsEnv, ev: AlertEventInput, opts: { now?: number; deliverNow?: boolean } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const ent = await getEntitlements(env, ev.ownerId);
  if (ent.alerts.channels <= 0) return 0;
  const channels = await channelsFor(env.DB, ev.ownerId, ev.type);
  if (channels.length === 0) return 0;
  const page = await pageInfo(env, ev.pageId, ev.ownerId);
  if (page === null) return 0;
  const named = ev.named ?? ev.type === "page.accepted";
  const [bucket, limit] = named ? [`alertev:on:${ev.ownerId}`, ent.alerts.namedEventsPerDay] : [`alertev:o:${ev.ownerId}`, ent.alerts.eventsPerDay];
  if (!(await takeDurableSlot(env.DB, bucket, { limit, windowSeconds: 86_400 }, now))) {
    console.warn({ event: "alert_events_cap", owner: ev.ownerId, named });
    return 0;
  }
  const payload: AlertPayload = { id: newEventId(), type: ev.type, created_at: new Date(now).toISOString(), page, data: ev.data };
  const json = payloadJson(payload);
  const queued: OutboxRow[] = [];
  for (const ch of channels) {
    const ok = await enqueue(env.DB, { id: payload.id, channelId: ch.id, ownerId: ev.ownerId, event: ev.type, payload: json, now });
    if (ok) queued.push({ id: payload.id, channelId: ch.id, ownerId: ev.ownerId, event: ev.type, payload: json, attempts: 0, nextAt: now, createdAt: now });
    else console.warn({ event: "alert_outbox_full", channel: ch.id });
  }
  if (opts.deliverNow !== false) await deliverRows(env, queued, now);
  return queued.length;
}

// --- Delivering -----------------------------------------------------------------------------------

async function tellOwnerPaused(env: AlertsEnv, ch: Channel, reason: string): Promise<void> {
  const sender = emailSenderFor(env);
  const to = await ownerEmail(env.DB, ch.ownerId);
  if (sender === null || to === null) return;
  const origin = siteOrigin(env);
  const name = ch.name.replace(/[\r\n]+/g, " ").slice(0, 60);
  const what = ch.kind === "slack" ? "Slack channel" : "webhook";
  const text = [
    `Your ${what} “${name}” (${ch.urlHint}) is paused: ${reason}`,
    ``,
    `aired stopped sending to it so nothing piles up. Fix the endpoint, then resume it in Settings: ${origin}/dashboard#settings/alerts`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;padding:24px">
<p>Your ${what} “${esc(name)}” (${esc(ch.urlHint)}) is paused: ${esc(reason)}</p>
<p>aired stopped sending to it so nothing piles up. Fix the endpoint, then <a href="${esc(origin)}/dashboard#settings/alerts">resume it in Settings</a>.</p></body></html>`;
  await sender.send({ to, subject: `Your ${what} on aired is paused`, text, html }).catch((err) => console.error({ event: "alert_pause_email_failed", error: String(err) }));
}

/** Where a channel was added from, in the owner's words. */
export function viaWords(via: string | null | undefined): string {
  if (via === "cookie") return "the aired website";
  if (via === "oauth") return "a connected app (an AI assistant or MCP client)";
  if (via === "key") return "an API key";
  return "the aired CLI";
}

/**
 * Tell the owner a channel was added, every time, from wherever: it's a
 * lasting route for viewers' opens, comments and responses, so they should
 * know. One added outside the website also says it waits for them to confirm.
 */
export async function tellOwnerAdded(env: AlertsEnv, ch: Channel, via: string | null | undefined): Promise<void> {
  const sender = emailSenderFor(env);
  const to = await ownerEmail(env.DB, ch.ownerId);
  if (sender === null || to === null) return;
  const origin = siteOrigin(env);
  const what = ch.kind === "slack" ? "Slack channel" : "webhook";
  const name = channelNameForEmail(ch.name);
  const waits = ch.status === "paused";
  const settings = `${origin}/dashboard#settings/alerts`;
  // Our words only, plus the channel's name with anything that looks like an address taken out:
  // the email never reads as a request to visit or confirm something elsewhere.
  const intro = `Someone using ${viaWords(via)} added a ${what}${name ? ` called “${name}”` : ""} to your aired account. It would send events from your pages (${ch.events.join(", ")}) to ${ch.urlHint}.`;
  const status = waits
    ? "It is paused. Nothing is sent unless you turn it on yourself in your aired dashboard, under Settings, Alerts."
    : "It is on. You can pause or delete it in your aired dashboard, under Settings, Alerts.";
  const notYou = "If you didn't add it, delete it there and replace your API keys.";
  const text = [intro, "", status, settings, "", notYou, "", "aired · aired.sh"].join("\n");
  const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b;padding:24px">
<p>${esc(intro)}</p>
<p>${esc(status)} <a href="${esc(settings)}">Open Settings</a></p>
<p>${esc(notYou)}</p></body></html>`;
  await sender
    .send({ to, subject: waits ? `A ${what} was added to your aired account (paused)` : `A ${what} was added to your aired account`, text, html })
    .catch((err) => console.error({ event: "alert_added_email_failed", error: String(err) }));
}

/**
 * A channel's name for an email: one line, and without any word that looks
 * like an address (has a dot, colon, slash or @), so a name can't put a link
 * or a domain in an email from aired. Empty when nothing is left.
 */
export function channelNameForEmail(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .split(/\s+/)
    .filter((w) => w !== "" && !/[.:/@\\]/.test(w))
    .join(" ")
    .slice(0, 60);
}

/** Whether the page is live in D1 and still this owner's. */
async function stillOwns(db: D1Database, pageId: string, ownerId: number): Promise<boolean> {
  const row = await db.prepare("SELECT owner_id, deleted_at FROM pages WHERE id = ?").bind(pageId).first<{ owner_id: number | null; deleted_at: number | null }>();
  return row !== null && row.deleted_at === null && row.owner_id === ownerId;
}

/** One attempt at one queued row: claim it, send, record, then finish, retry later or pause. */
async function attempt(env: AlertsEnv, row: OutboxRow, now: number, net: DeliveryNet): Promise<DeliveryResult | null> {
  const mine = await claim(env.DB, row, now);
  if (mine === null) return null;
  const ch = await channelById(env.DB, mine.channelId);
  // Gone, paused, someone else's, or the owner is no longer on a plan with channels: dropped, not failed.
  if (ch === null || ch.status !== "active" || ch.ownerId !== mine.ownerId || (await getEntitlements(env, ch.ownerId)).alerts.channels <= 0) {
    await finish(env.DB, mine.channelId, mine.id);
    return null;
  }
  const target = await openChannel(env, ch);
  let payload: AlertPayload;
  try {
    payload = JSON.parse(mine.payload) as AlertPayload;
  } catch {
    await finish(env.DB, mine.channelId, mine.id);
    return null;
  }
  // The page changed owner (lib/transfer.ts) or was deleted since the event was queued:
  // nothing about it goes to the previous owner's channels any more.
  if (payload.page !== null && payload.page !== undefined && !(await stillOwns(env.DB, payload.page.id, mine.ownerId))) {
    await finish(env.DB, mine.channelId, mine.id);
    return null;
  }
  const result: DeliveryResult = target === null
    ? { ok: false, status: 0, error: "Couldn't read this channel's saved URL. Delete it and add it again.", ms: 0, permanent: true }
    : await deliver({ kind: ch.kind, ...target }, payload, net, Date.now());
  const at = Date.now();
  await logDelivery(env.DB, { channelId: ch.id, ownerId: ch.ownerId, eventId: mine.id, event: mine.event, attempt: mine.attempts, ok: result.ok, status: result.status, error: result.error, ms: result.ms, at });
  if (result.ok) {
    await finish(env.DB, mine.channelId, mine.id);
    await markSuccess(env.DB, ch.id, at);
    return result;
  }
  const reason = result.permanent ? (result.error ?? "The endpoint refused it.") : `${PAUSE_AFTER_FAILURES} deliveries in a row failed (last: ${result.error ?? "no answer"}).`;
  const paused = await markFailure(env.DB, ch.id, at, PAUSE_AFTER_FAILURES, result.permanent, reason);
  if (paused) {
    console.warn({ event: "alert_channel_paused", channel: ch.id, owner: ch.ownerId });
    await tellOwnerPaused(env, ch, reason);
    return result;
  }
  if (mine.attempts >= DELIVERY_ATTEMPTS) await finish(env.DB, mine.channelId, mine.id);
  else await retryAt(env.DB, mine.channelId, mine.id, Math.max(now, at) + DELIVERY_BACKOFF_MS[mine.attempts - 1]!);
  return result;
}

async function deliverRows(env: AlertsEnv, rows: OutboxRow[], now: number, budgetEnd = Infinity): Promise<{ sent: number; failed: number }> {
  const net = netFor(env);
  const out = { sent: 0, failed: 0 };
  const queue = [...rows];
  // Each account's time and attempts at once in this run: one account's slow endpoints
  // can't take every worker or the whole budget. Rows left over wait for the next run.
  const spent = new Map<number, number>();
  const busy = new Map<number, number>();
  const pick = (): OutboxRow | null => {
    const i = queue.findIndex((r) => (spent.get(r.ownerId) ?? 0) < DELIVERY_OWNER_RUN_MS && (busy.get(r.ownerId) ?? 0) < DELIVERY_OWNER_CONCURRENCY);
    return i < 0 ? null : queue.splice(i, 1)[0]!;
  };
  const worker = async () => {
    while (Date.now() < budgetEnd) {
      const row = pick();
      if (row === null) return;
      busy.set(row.ownerId, (busy.get(row.ownerId) ?? 0) + 1);
      const started = Date.now();
      try {
        const r = await attempt(env, row, now, net);
        if (r !== null) r.ok ? out.sent++ : out.failed++;
      } catch (err) {
        console.error({ event: "alert_delivery_failed", channel: row.channelId, error: String(err) });
      } finally {
        busy.set(row.ownerId, (busy.get(row.ownerId) ?? 1) - 1);
        spent.set(row.ownerId, (spent.get(row.ownerId) ?? 0) + (Date.now() - started));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DELIVERY_CONCURRENCY, rows.length) }, worker));
  return out;
}

/** The cron job: deliver what's due, a batch per run, fairly between accounts, within a time budget. */
export async function runAlertDeliveries(env: AlertsEnv, now = Date.now(), budgetMs = DELIVERY_RUN_BUDGET_MS): Promise<{ due: number; sent: number; failed: number }> {
  const rows = await dueRows(env.DB, now, DELIVERIES_PER_RUN, DELIVERIES_PER_OWNER_RUN);
  if (rows.length === 0) return { due: 0, sent: 0, failed: 0 };
  const r = await deliverRows(env, rows, now, Date.now() + budgetMs);
  console.log({ event: "alert_deliveries", due: rows.length, ...r });
  return { due: rows.length, ...r };
}

/** The test button: a "ping" event sent once, now, logged but never counted toward pausing. */
export async function sendTest(env: AlertsEnv, ch: Channel, now = Date.now()): Promise<DeliveryResult> {
  const target = await openChannel(env, ch);
  const payload: AlertPayload = { id: newEventId(), type: "ping", created_at: new Date(now).toISOString(), page: null, data: { message: "Test event from aired." } };
  const result: DeliveryResult = target === null
    ? { ok: false, status: 0, error: "Couldn't read this channel's saved URL. Delete it and add it again.", ms: 0, permanent: true }
    : await deliver({ kind: ch.kind, ...target }, payload, netFor(env), now);
  await logDelivery(env.DB, { channelId: ch.id, ownerId: ch.ownerId, eventId: payload.id, event: "ping", attempt: 1, ok: result.ok, status: result.status, error: result.error, ms: result.ms, at: Date.now() });
  if (result.ok) await markSuccess(env.DB, ch.id, Date.now());
  return result;
}
