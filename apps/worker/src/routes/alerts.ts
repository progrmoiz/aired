import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { getEntitlements, planLimitError } from "../lib/entitlements.ts";
import { siteOrigin, PRODUCTION_ORIGIN } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { pageFor } from "../lib/pages-service.ts";
import { sourcesKeySet } from "../lib/source-secrets.ts";
import { assertPublicHost, dohResolver, SourceFetchError } from "../lib/source-net.ts";
import { ALERT_EVENTS, AWAITING_CONFIRMATION, CHANNEL_ADDS_PER_HOUR, canConfirmChannel } from "../lib/alert-limits.ts";
import {
  CHANNEL_ID, checkSlackUrl, checkWebhookUrl, cleanChannelName, newChannelId, newSigningSecret, parseEvents, type ChannelKind,
} from "../lib/alert-channels.ts";
import { alertNet, later, openChannel, sealChannel, sendTest, tellOwnerAdded } from "../lib/alert-events.ts";
import {
  deleteChannel, getChannel, getDigest, insertChannel, listChannels, listDeliveries, setDigest, turnOffDigest, updateChannel, type Channel, type Delivery, type DigestSetting,
} from "../lib/alert-store.ts";
import { checkDigestOff, nextDigestAt, validTimezone } from "../lib/digest.ts";
import { ownerEmail, listLinks } from "../lib/opens-store.ts";
import { buildReadingReport, outlineKey, parseOutline, readingRows } from "../lib/reading-map.ts";

/**
 * Alerts beyond email (lib/alert-channels.ts, lib/alert-events.ts), the digest
 * (lib/digest.ts) and the reading map (lib/reading-map.ts).
 *
 * Under /api, signed-in account only (session, API key or MCP OAuth):
 *   GET    /api/me/alerts                              channels, digest, plan
 *   POST   /api/me/alerts/channels {kind, url, name?, events?}   Pro; the webhook secret is in this answer only
 *   PATCH  /api/me/alerts/channels/:channel {name?, events?, status?}
 *   DELETE /api/me/alerts/channels/:channel
 *   POST   /api/me/alerts/channels/:channel/test       send a test event now
 *   POST   /api/me/alerts/channels/:channel/secret     a new signing secret (webhooks), shown once
 *   GET    /api/me/alerts/channels/:channel/deliveries recent attempts
 *   GET    /api/me/digest  /  PUT /api/me/digest {frequency, hour?, weekday?, timezone?}
 *   GET    /api/pages/:id/reading?days=7|30|90         the reading map, Pro
 *
 * At the root: GET/POST /digest/off?u=&s= — the digest email's turn-off link
 * (GET asks, POST turns it off), signed per account.
 */

type Ctx = Context<AppBindings>;
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const alertsApi = new Hono<AppBindings>();
alertsApi.use("/me/alerts", rateLimit(TIERS.opens));
alertsApi.use("/me/alerts/*", rateLimit(TIERS.opens));
alertsApi.use("/me/digest", rateLimit(TIERS.opens));
alertsApi.use("/pages/:id/reading", rateLimit(TIERS.opens));

function signedIn(c: Ctx): number | Response {
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "sign_in_required", "Sign in to manage alerts.");
  return user.id;
}

async function jsonObject(c: Ctx): Promise<Record<string, unknown> | Response> {
  try {
    const body: unknown = await c.req.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Send a JSON object");
    return body as Record<string, unknown>;
  } catch {
    return apiError(c, 400, "invalid_input", "Send a JSON object");
  }
}

const unavailable = (c: Ctx, event: string, err: unknown) => {
  console.error({ event, error: String(err) });
  return apiError(c, 503, "unavailable", "Could not do that right now. Try again.");
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function channelOut(ch: Channel) {
  return {
    id: ch.id, kind: ch.kind, name: ch.name, url_hint: ch.urlHint, events: ch.events, status: ch.status, paused_reason: ch.pausedReason,
    failures: ch.failures, signed: ch.kind === "webhook", awaiting_confirmation: ch.status === "paused" && ch.pausedReason === AWAITING_CONFIRMATION, created_at: iso(ch.createdAt), last_success_at: iso(ch.lastSuccessAt), last_failure_at: iso(ch.lastFailureAt),
  };
}

function deliveryOut(d: Delivery) {
  return { event_id: d.eventId, event: d.event, attempt: d.attempt, ok: d.ok, status: d.status, error: d.error, ms: d.ms, at: iso(d.at) };
}

function digestOut(d: DigestSetting, email: string | null) {
  return { frequency: d.frequency, hour: d.hour, weekday: d.weekday, timezone: d.timezone, next_at: iso(d.nextAt), last_sent_at: iso(d.lastSentAt), email };
}

function ownHosts(c: Ctx): string[] {
  return [...new Set([siteOrigin(c.env), PRODUCTION_ORIGIN].map((o) => { try { return new URL(o).hostname; } catch { return ""; } }).filter(Boolean))];
}

const locked = (c: Ctx, limit: "alert_channels" | "reading_map", ref: string, message: string) => {
  const { code, upgrade_url } = planLimitError(limit, siteOrigin(c.env), ref);
  return apiError(c, 402, code, message, { limit, upgrade_url });
};

// --- Overview ----------------------------------------------------------------------------

alertsApi.get("/me/alerts", async (c) => {
  const uid = signedIn(c);
  if (uid instanceof Response) return uid;
  try {
    const [channels, digest, ent, email] = await Promise.all([listChannels(c.env.DB, uid), getDigest(c.env.DB, uid), getEntitlements(c.env, uid), ownerEmail(c.env.DB, uid)]);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      channels: channels.map(channelOut),
      digest: digestOut(digest, email),
      events: [...ALERT_EVENTS],
      plan: { channels: ent.alerts.channels, digest: ent.alerts.digest, digest_names: ent.alerts.digestNames, reading_map: ent.alerts.readingMap },
      upgrade_url: ent.alerts.channels > 0 ? null : planLimitError("alert_channels", siteOrigin(c.env), "alerts").upgrade_url,
    });
  } catch (err) {
    return unavailable(c, "alerts_read_failed", err);
  }
});

// --- Channels ---------------------------------------------------------------------------

alertsApi.post("/me/alerts/channels", async (c) => {
  const uid = signedIn(c);
  if (uid instanceof Response) return uid;
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const kind = body.kind;
  if (kind !== "slack" && kind !== "webhook") return apiError(c, 400, "invalid_input", "kind must be slack or webhook", { field: "kind" });
  const ent = await getEntitlements(c.env, uid);
  if (ent.alerts.channels <= 0) return locked(c, "alert_channels", "alerts", "Slack and webhook alerts are part of Pro. The digest email is free: turn it on in Settings.");
  const check = kind === "slack" ? checkSlackUrl(body.url) : checkWebhookUrl(body.url, ownHosts(c));
  if (!check.ok) return apiError(c, 400, "invalid_input", check.error, { field: "url" });
  const events = parseEvents(body.events);
  if (!events.ok) return apiError(c, 400, "invalid_input", events.error, { field: "events" });
  const name = cleanChannelName(body.name, kind === "slack" ? "Slack" : new URL(check.url).hostname);
  if (name === null) return apiError(c, 400, "invalid_input", "name is 1 to 60 characters", { field: "name" });
  if (!sourcesKeySet(c.env)) return apiError(c, 503, "unavailable", "Alerts can't be saved on this server yet (SOURCES_KEY isn't set).");
  // The name must resolve to public addresses now; every delivery checks again.
  try {
    if (!/^\[|^\d+\.\d+\.\d+\.\d+$/.test(new URL(check.url).hostname)) await assertPublicHost(new URL(check.url).hostname, alertNet.resolve ?? dohResolver(alertNet.fetcher));
  } catch (err) {
    if (err instanceof SourceFetchError && err.code === "blocked_url") return apiError(c, 400, "invalid_input", "That host points at a private address, so it can't be used for a webhook.", { field: "url" });
    return apiError(c, 400, "invalid_input", "That host doesn't resolve. Check the URL.", { field: "url" });
  }
  // Each add emails the owner: an add/delete loop can't flood their inbox.
  if (!(await takeDurableSlot(c.env.DB, `alertadd:o:${uid}`, { limit: CHANNEL_ADDS_PER_HOUR, windowSeconds: 3600 }, Date.now()))) {
    c.header("Retry-After", "900");
    return apiError(c, 429, "rate_limited", `That's ${CHANNEL_ADDS_PER_HOUR} channels added in an hour. Try again later.`);
  }
  const id = newChannelId();
  const secret = kind === "webhook" ? newSigningSecret() : null;
  try {
    const sealed = await sealChannel(c.env, id, check.url, secret);
    const now = Date.now();
    // Outside the website (API key, CLI, a connected app) it starts paused until the owner confirms it there.
    const web = canConfirmChannel(c.get("via"));
    const ok = await insertChannel(c.env.DB, { id, ownerId: uid, kind: kind as ChannelKind, name, sealed, urlHint: check.hint, events: events.events, now, pausedReason: web ? null : AWAITING_CONFIRMATION }, ent.alerts.channels);
    if (!ok) return apiError(c, 409, "limit_reached", `You have ${ent.alerts.channels} alert channels, the most an account can have.`, { limit: ent.alerts.channels });
    const ch = (await getChannel(c.env.DB, uid, id))!;
    // The owner hears about every new channel, wherever it was added from.
    later(c, tellOwnerAdded(c.env, ch, c.get("via")));
    return c.json({ ...channelOut(ch), ...(secret !== null ? { secret } : {}) }, 201);
  } catch (err) {
    return unavailable(c, "alert_channel_create_failed", err);
  }
});

async function ownChannel(c: Ctx): Promise<{ uid: number; ch: Channel } | Response> {
  const uid = signedIn(c);
  if (uid instanceof Response) return uid;
  const id = c.req.param("channel") ?? "";
  if (!CHANNEL_ID.test(id)) return apiError(c, 404, "not_found", "Alert channel not found");
  const ch = await getChannel(c.env.DB, uid, id).catch(() => null);
  if (ch === null) return apiError(c, 404, "not_found", "Alert channel not found");
  return { uid, ch };
}

alertsApi.patch("/me/alerts/channels/:channel", async (c) => {
  const own = await ownChannel(c);
  if (own instanceof Response) return own;
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const change: { name?: string; events?: string[]; status?: "active" | "paused" } = {};
  if (body.name !== undefined) {
    const name = cleanChannelName(body.name, own.ch.name);
    if (name === null) return apiError(c, 400, "invalid_input", "name is 1 to 60 characters", { field: "name" });
    change.name = name;
  }
  if (body.events !== undefined) {
    const events = parseEvents(body.events);
    if (!events.ok) return apiError(c, 400, "invalid_input", events.error, { field: "events" });
    change.events = events.events;
  }
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "paused") return apiError(c, 400, "invalid_input", "status must be active or paused", { field: "status" });
    const awaiting = own.ch.status === "paused" && own.ch.pausedReason === AWAITING_CONFIRMATION;
    if (awaiting && body.status === "active" && !canConfirmChannel(c.get("via"))) {
      return apiError(c, 403, "confirm_on_website", "Confirm this channel on the aired website (Settings, Alerts). It was added outside the website, so only a signed-in browser can turn it on.");
    }
    if (body.status === "active" && (await getEntitlements(c.env, own.uid)).alerts.channels <= 0) {
      return locked(c, "alert_channels", "alerts", "Slack and webhook alerts are part of Pro.");
    }
    // Pausing one that waits for confirmation keeps it waiting (its reason isn't replaced).
    if (!(awaiting && body.status === "paused")) change.status = body.status;
  }
  try {
    const ch = await updateChannel(c.env.DB, own.uid, own.ch.id, change, Date.now());
    if (ch === null) return apiError(c, 404, "not_found", "Alert channel not found");
    return c.json(channelOut(ch));
  } catch (err) {
    return unavailable(c, "alert_channel_update_failed", err);
  }
});

alertsApi.delete("/me/alerts/channels/:channel", async (c) => {
  const own = await ownChannel(c);
  if (own instanceof Response) return own;
  try {
    await deleteChannel(c.env.DB, own.uid, own.ch.id);
    return c.json({ id: own.ch.id, deleted: true });
  } catch (err) {
    return unavailable(c, "alert_channel_delete_failed", err);
  }
});

alertsApi.post("/me/alerts/channels/:channel/test", async (c) => {
  const own = await ownChannel(c);
  if (own instanceof Response) return own;
  if ((await getEntitlements(c.env, own.uid)).alerts.channels <= 0) return locked(c, "alert_channels", "alerts", "Slack and webhook alerts are part of Pro.");
  // Each test reaches out to the endpoint now: a small allowance, so it can't be a request cannon.
  if (!(await takeDurableSlot(c.env.DB, `alerttest:o:${own.uid}`, { limit: 30, windowSeconds: 3600 }, Date.now()))) {
    c.header("Retry-After", "600");
    return apiError(c, 429, "rate_limited", "That's a lot of tests. Try again in a few minutes.");
  }
  try {
    const r = await sendTest(c.env, own.ch);
    return c.json({ id: own.ch.id, ok: r.ok, status: r.status, error: r.error, ms: r.ms });
  } catch (err) {
    return unavailable(c, "alert_test_failed", err);
  }
});

alertsApi.post("/me/alerts/channels/:channel/secret", async (c) => {
  const own = await ownChannel(c);
  if (own instanceof Response) return own;
  if (own.ch.kind !== "webhook") return apiError(c, 400, "invalid_input", "Only webhooks are signed; Slack has no secret to rotate.");
  try {
    const target = await openChannel(c.env, own.ch);
    if (target === null) return apiError(c, 409, "unreadable", "Couldn't read this webhook's saved URL. Delete it and add it again.");
    const secret = newSigningSecret();
    const sealed = await sealChannel(c.env, own.ch.id, target.url, secret);
    const ch = await updateChannel(c.env.DB, own.uid, own.ch.id, { sealed }, Date.now());
    if (ch === null) return apiError(c, 404, "not_found", "Alert channel not found");
    return c.json({ ...channelOut(ch), secret });
  } catch (err) {
    return unavailable(c, "alert_secret_failed", err);
  }
});

alertsApi.get("/me/alerts/channels/:channel/deliveries", async (c) => {
  const own = await ownChannel(c);
  if (own instanceof Response) return own;
  try {
    const list = await listDeliveries(c.env.DB, own.uid, own.ch.id);
    c.header("Cache-Control", "private, no-store");
    return c.json({ id: own.ch.id, deliveries: list.map(deliveryOut) });
  } catch (err) {
    return unavailable(c, "alert_deliveries_failed", err);
  }
});

// --- The digest ------------------------------------------------------------------------------

alertsApi.get("/me/digest", async (c) => {
  const uid = signedIn(c);
  if (uid instanceof Response) return uid;
  try {
    const [d, email] = await Promise.all([getDigest(c.env.DB, uid), ownerEmail(c.env.DB, uid)]);
    return c.json(digestOut(d, email));
  } catch (err) {
    return unavailable(c, "digest_read_failed", err);
  }
});

alertsApi.put("/me/digest", async (c) => {
  const uid = signedIn(c);
  if (uid instanceof Response) return uid;
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const f = body.frequency;
  if (f !== "off" && f !== "daily" && f !== "weekly") return apiError(c, 400, "invalid_input", "frequency must be off, daily or weekly", { field: "frequency" });
  try {
    const cur = await getDigest(c.env.DB, uid);
    const hour = body.hour === undefined ? cur.hour : body.hour;
    if (typeof hour !== "number" || !Number.isInteger(hour) || hour < 0 || hour > 23) return apiError(c, 400, "invalid_input", "hour is 0 to 23", { field: "hour" });
    const weekday = body.weekday === undefined ? cur.weekday : body.weekday;
    if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) return apiError(c, 400, "invalid_input", "weekday is 0 (Sunday) to 6", { field: "weekday" });
    const timezone = body.timezone === undefined ? cur.timezone : body.timezone;
    if (!validTimezone(timezone)) return apiError(c, 400, "invalid_input", "timezone is an IANA name like Europe/London", { field: "timezone" });
    const email = await ownerEmail(c.env.DB, uid);
    if (f !== "off" && email === null) return apiError(c, 422, "no_email", "Your account has no email address to send the digest to. Sign in with an email account first.");
    const now = Date.now();
    const nextAt = f === "off" ? null : nextDigestAt(now, f, hour, weekday, timezone);
    await setDigest(c.env.DB, uid, { frequency: f, hour, weekday, timezone, nextAt }, now);
    return c.json(digestOut(await getDigest(c.env.DB, uid), email));
  } catch (err) {
    return unavailable(c, "digest_write_failed", err);
  }
});

// --- The reading map ----------------------------------------------------------------------------

alertsApi.get("/pages/:id/reading", async (c) => {
  const uid = signedIn(c);
  if (uid instanceof Response) return uid;
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const d = c.req.query("days");
  const days = d === undefined ? 30 : Number(d);
  if (![7, 30, 90].includes(days)) return apiError(c, 400, "invalid_input", "days must be 7, 30 or 90", { field: "days" });
  const page = await pageFor(c, id, "reading");
  if (page instanceof Response) return page;
  if (page.row.ownerId !== uid || page.row.deletedAt !== null) return apiError(c, 404, "not_found", "Page not found");
  const ent = await getEntitlements(c.env, uid);
  if (!ent.alerts.readingMap) return locked(c, "reading_map", "reading-map", "The reading map is part of Pro: see which sections each person reached and how long they spent on each.");
  try {
    const [rows, links, stored] = await Promise.all([
      readingRows(c.env.DB, id, uid, Date.now() - days * 86_400_000),
      listLinks(c.env.DB, id, uid),
      // The owner's own HTML: the titles to trust when visits saw the same outline.
      c.env.PAGES_BUCKET.get(`pages/${id}/index.html`).then((o) => (o === null ? null : o.text())).catch(() => null),
    ]);
    const parsed = stored === null ? null : parseOutline(stored);
    const page = parsed === null ? null : { ...parsed, key: await outlineKey(parsed.kind, parsed.titles) };
    c.header("Cache-Control", "private, no-store");
    return c.json(buildReadingReport({ id, days, rows, links, page }));
  } catch (err) {
    return unavailable(c, "reading_report_failed", err);
  }
});

// --- The digest's turn-off link ---------------------------------------------------------------------

export const digestOff = new Hono<AppBindings>();

const offPage = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · aired</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f6f6f7;color:#18181b;margin:0;padding:48px 16px}main{max-width:440px;margin:0 auto;background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px}button{background:#18181b;color:#fff;border:0;border-radius:8px;padding:9px 14px;font-size:14px;cursor:pointer}a{color:#18181b}</style></head><body><main>${body}</main></body></html>`;

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

digestOff.get("/digest/off", async (c) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  const uid = await checkDigestOff(c.env.SESSION_SECRET, c.req.query("u"), c.req.query("s"));
  if (uid === null) return c.html(offPage("Link not valid", `<p>This link isn't valid. Turn the digest off in <a href="/dashboard#settings/alerts">Settings</a>.</p>`), 404);
  const action = `/digest/off?u=${encodeURIComponent(c.req.query("u")!)}&s=${encodeURIComponent(c.req.query("s")!)}`;
  return c.html(offPage("Turn off the digest", `<p style="margin-top:0">Stop the aired digest email?</p><form method="post" action="${esc(action)}"><button type="submit">Turn it off</button></form><p style="font-size:13px;color:#71717a">You can turn it back on in <a href="/dashboard#settings/alerts">Settings</a>.</p>`));
});

digestOff.post("/digest/off", async (c) => {
  c.header("Cache-Control", "no-store");
  const uid = await checkDigestOff(c.env.SESSION_SECRET, c.req.query("u"), c.req.query("s"));
  if (uid === null) return c.html(offPage("Link not valid", `<p>This link isn't valid. Turn the digest off in <a href="/dashboard#settings/alerts">Settings</a>.</p>`), 404);
  try {
    await turnOffDigest(c.env.DB, uid, Date.now());
  } catch (err) {
    console.error({ event: "digest_off_failed", error: String(err) });
    return c.html(offPage("Try again", "<p>Couldn't do that right now. Try again in a minute.</p>"), 503);
  }
  return c.html(offPage("Digest off", `<p style="margin:0">The digest is off. Turn it back on any time in <a href="/dashboard#settings/alerts">Settings</a>.</p>`));
});
