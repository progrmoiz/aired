import { lockedGateMaterial } from "../lib/room-lock.ts";
import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { parseMetadata, verifyToken } from "@aired/core";
import { apiError } from "../lib/errors.ts";
import { billingEnabled, getEntitlements, planLimitError } from "../lib/entitlements.ts";
import { siteOrigin } from "../lib/origin.ts";
import { pageFor } from "../lib/pages-service.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { underBurstLimit } from "../lib/burst-limit.ts";
import { visitorNetwork } from "../lib/pin-guess.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { teamPlanEnabled } from "../lib/entitlements.ts";
import { isEmail, normalizeEmail } from "../lib/access-list.ts";
import { bearerToken } from "../lib/page-token.ts";
import {
  OPEN_CLOCK_SLACK_MS, OPEN_MIN_MS, OPEN_TOKEN_SECONDS, OPENS_KEEP_DAYS, OPENS_PER_NETWORK_DAY, OPENS_PER_PAGE_DAY, OPENS_PER_RECIPIENT_DAY, RECIPIENT_OPENS_PER_NETWORK_DAY,
} from "../lib/open-limits.ts";
import {
  LINK_TOKEN, buildReport, capBeacon, cleanLinkName, countryOf, deviceOf, isBotAgent, keyedHash, linkUrl, parseOpenBeacon, privacySignal, verifyOpenToken, type LinkInfo,
} from "../lib/opens.ts";
import {
  createLink, fireAlerts, getLink, insertOpen, listAlerts, removeOpen, listLinks, liveLink, openRows, ownerEmail, queueAlert, renameLink, revokeLink, setAlert, startsVisit, updateOpen,
  type AlertSetting,
} from "../lib/opens-store.ts";
import { openBeaconFor } from "../lib/open-beacon.ts";
import { ctaClicks } from "../lib/closing-store.ts";
import { servedIsDeck } from "../lib/slide-beacon.ts";
import { parseReading } from "../lib/reading-map.ts";
import { keepReading, onOpened } from "../lib/alert-hooks.ts";
import { later } from "../lib/alert-events.ts";

/**
 * "See who opened it" (lib/opens.ts says what counts as an open).
 *
 * The page's side, mounted at the root after the data layer:
 *   POST /c/:id/open        the open beacon (lib/open-beacon.ts): text/plain
 *                           JSON with the load's open token. 204 always for a
 *                           well-formed beacon, counted or not.
 *
 * The owner's side, under /api (signed-in owner only: session, API key or
 * MCP OAuth; an update token isn't enough, since this is about other people):
 *   GET    /api/pages/:id/opens              the report
 *   GET    /api/pages/:id/links              recipient links
 *   POST   /api/pages/:id/links {name}       add one (Pro by default)
 *   PATCH  /api/pages/:id/links/:link {name} rename
 *   DELETE /api/pages/:id/links/:link        turn off: stops counting
 *   GET    /api/pages/:id/alerts             alert settings
 *   PUT    /api/pages/:id/alerts             set one {mode, digest?, recipient?}
 *
 * Another owner's page, a deleted one and a missing one are all 404, so
 * nobody learns whether a page has recipients unless it's theirs.
 */

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BODY_MAX = 16 * 1024;

type Ctx = Context<AppBindings>;

// --- The beacon -----------------------------------------------------------------

export const openBeacon = new Hono<AppBindings>();

openBeacon.use("/c/:id/open", async (c, next) => {
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
});

const beaconProblem = (c: Ctx, status: 400 | 403 | 404 | 410 | 413 | 422 | 429 | 503, code: string, error: string) => c.json({ error, code }, status);

openBeacon.post("/c/:id/open", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return beaconProblem(c, 404, "not_found", "Page not found");
  if (!usableSecret(c.env.SESSION_SECRET)) return beaconProblem(c, 503, "unavailable", "Open tracking isn't set up on this server.");
  // The visitor's network (IPv6 by /64), keyed with the server secret: it names rate-limit
  // buckets, some stored in D1, and can't be turned back into an address by trying them all.
  const network = await keyedHash(c.env.SESSION_SECRET, "net", visitorNetwork(c.req.header("CF-Connecting-IP") ?? "unknown"));
  // The beacons' per-network flood guard, shared with slide beacons.
  if (c.env.SLIDE_BURST !== undefined && !(await underBurstLimit(c.env.SLIDE_BURST, `open:${network}`))) {
    c.header("Retry-After", "60");
    return beaconProblem(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  }
  if (Number(c.req.header("Content-Length") ?? "0") > BODY_MAX) return beaconProblem(c, 413, "too_large", "Request body too large.");
  let body: Record<string, unknown>;
  try {
    const text = await c.req.text();
    if (text.length > BODY_MAX) return beaconProblem(c, 413, "too_large", "Request body too large.");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return beaconProblem(c, 400, "invalid_input", "Send a JSON object.");
  }
  const now = Date.now();
  const check = await verifyOpenToken(c.env.SESSION_SECRET, id, body.token, Math.floor(now / 1000));
  if (!check.ok) return beaconProblem(c, 403, "invalid_token", "This page's open token isn't valid. Reload the page.");
  const fields = parseOpenBeacon(body);
  if (!fields.ok) return beaconProblem(c, 422, "invalid_input", fields.error);
  // A bot that ran the script anyway: answered like any beacon, never counted.
  const ua = c.req.header("User-Agent") ?? null;
  if (isBotAgent(ua)) return c.body(null, 204);

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const live = raw === null ? null : parseMetadata(raw);
  if (live === null || live.ownerId === null || (live.expiresAt !== null && Date.parse(live.expiresAt) <= now)) return beaconProblem(c, 410, "gone", "This page is gone.");
  const ownerId = live.ownerId;
  try {
    const entries = live.access === "people" ? await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env)) : [];
    const gate = await pageGate(c.env.SESSION_SECRET, id, await lockedGateMaterial(c.env.DB, id, gateMaterial(live.pin, live.access, entries, leadGated(live))));
    // The PIN or list changed since the page was served: this load no longer counts.
    if (gate !== check.gate) return beaconProblem(c, 403, "pin_changed", "This page's access changed. Reload it.");
  } catch {
    return beaconProblem(c, 503, "unavailable", "Couldn't reach storage. Try again.");
  }

  // The token says when the page was served: no beacon can claim more time on screen than
  // has passed since then (plus slack), and an open can't come sooner than the threshold.
  const sinceServed = now - (check.exp - OPEN_TOKEN_SECONDS) * 1000;
  const b = capBeacon(fields.beacon, sinceServed + OPEN_CLOCK_SLACK_MS);
  const limited = b.limited || privacySignal(c.req.raw.headers);
  // The reading map's totals (lib/reading-map.ts): never with Do Not Track / GPC.
  const reading = limited ? null : parseReading(body.read, b.ms);
  try {
    if (b.phase !== "open") {
      const updated = await updateOpen(c.env.DB, id, check.loadId, ownerId, b.ms, b.slides, now);
      if (updated) await keepReading(c.env, { pageId: id, loadId: check.loadId, ownerId, reading, now });
      return c.body(null, 204);
    }
    // The browser said it was visible long enough; a beacon that says less isn't an open.
    if ((b.ms < OPEN_MIN_MS && !b.limited) || sinceServed < OPEN_MIN_MS - 500) {
      return beaconProblem(c, 422, "invalid_input", `An open needs at least ${OPEN_MIN_MS} ms on screen.`);
    }
    // A recipient link turned off (or made by a previous owner) since the page was served counts as nobody.
    let recipient = check.recipient;
    if (recipient.startsWith("l:") && !(await liveLink(c.env.DB, id, ownerId, recipient.slice(2)))) recipient = "";
    // Record first: a replayed open, even many copies at once, writes no row and stops here,
    // so only the one copy that wrote the row takes a slot from any budget.
    const fresh = await insertOpen(c.env.DB, {
      pageId: id, loadId: check.loadId, ownerId, recipient, now, ms: b.ms, slides: b.slides,
      country: countryOf(c.req.raw.headers), device: deviceOf(ua), limited,
    });
    if (!fresh) return c.body(null, 204);
    // Anyone can load a public page and send opens, so anonymous opens have their own daily
    // budget, and one network only a small share of it: a flood of fake opens can't use up
    // the budget of opens through recipient links or confirmed emails (their tokens can't be faked).
    const day = { windowSeconds: 86_400 };
    // Recipient opens have their own budgets too: per recipient (someone holding one link
    // can only crowd out that link), per network, then the page's.
    // An email typed at the lead gate (d:) isn't verified: it shares the anonymous budgets.
    const typed = recipient.startsWith("d:");
    const caps: Array<[string, number]> = recipient === "" || typed
      ? [[`opens:n:${id}:${network}`, OPENS_PER_NETWORK_DAY], [`opens:p:${id}`, OPENS_PER_PAGE_DAY]]
      : [
          [`opens:rn:${id}:${network}`, RECIPIENT_OPENS_PER_NETWORK_DAY],
          [`opens:rr:${id}:${await keyedHash(c.env.SESSION_SECRET, "recipient", recipient)}`, OPENS_PER_RECIPIENT_DAY],
          [`opens:r:${id}`, OPENS_PER_PAGE_DAY],
        ];
    for (const [bucket, limit] of caps) {
      if (!(await takeDurableSlot(c.env.DB, bucket, { limit, ...day }, now))) {
        // Over a budget: this open isn't kept after all.
        await removeOpen(c.env.DB, id, check.loadId);
        return c.body(null, 204);
      }
    }
    const newVisit = await startsVisit(c.env.DB, id, ownerId, recipient, check.loadId, now);
    const ent = await getEntitlements(c.env, ownerId);
    const fire = await fireAlerts(c.env.DB, {
      pageId: id, ownerId, recipient: typed ? "" : recipient, newVisit, everyVisit: ent.opens.everyVisitAlerts, recipientAlerts: ent.opens.recipientAlerts, now,
    });
    if (fire) await queueAlert(c.env.DB, id, check.loadId, ownerId, now);
    await keepReading(c.env, { pageId: id, loadId: check.loadId, ownerId, reading, now, pro: ent.alerts.readingMap });
    // Slack and webhooks (lib/alert-events.ts): one event per new visit.
    if (newVisit) later(c, onOpened(c.env, { pageId: id, ownerId, recipient, country: countryOf(c.req.raw.headers), device: deviceOf(ua), limited }));
  } catch (err) {
    console.error({ event: "open_record_failed", id, error: String(err) });
    return beaconProblem(c, 503, "unavailable", "Couldn't count that right now.");
  }
  return c.body(null, 204);
});

openBeacon.on(["GET", "PUT", "PATCH", "DELETE"], "/c/:id/open", (c) => beaconProblem(c, 404, "not_found", "Use POST."));

/**
 * For the viewer (routes/viewer.ts): the open beacon this request gets, or "".
 * Works out who the visitor is to the owner: the confirmed email of an "only
 * these people" visitor, else a live recipient link from ?r=, else nobody.
 * An unknown or turned-off link is served the same as no link.
 */
export async function openBeaconForRequest(
  c: Ctx,
  o: { id: string; ownerId: number | null; tokenHash: string; visitorEmail: string | null; typedEmail?: string | null; html: string; embed: boolean; gate: string | null; nowMs: number },
): Promise<{ script: string; recipient: boolean; recipientKey: string }> {
  if (o.ownerId === null || o.embed) return { script: "", recipient: false, recipientKey: "" };
  const user = c.get("user");
  let isOwner = user !== null && user !== undefined && user.id === o.ownerId;
  // The owner's own tools: a request carrying the page's update token.
  const bearer = bearerToken(c.req.header("Authorization"));
  if (!isOwner && bearer !== null && o.tokenHash) isOwner = await verifyToken(bearer, o.tokenHash).catch(() => false);
  if (isOwner) return { script: "", recipient: false, recipientKey: "" };
  let recipient = "";
  if (o.visitorEmail !== null) recipient = `e:${o.visitorEmail}`;
  // The lead gate's email, as typed: its own namespace (lib/opens.ts RecipientKey).
  else if (o.typedEmail != null) recipient = `d:${o.typedEmail}`;
  else {
    const r = new URL(c.req.url).searchParams.get("r");
    if (r !== null && LINK_TOKEN.test(r)) {
      const ok = await liveLink(c.env.DB, o.id, o.ownerId, r).catch((err) => {
        console.error({ event: "recipient_link_lookup_failed", id: o.id, error: String(err) });
        return false;
      });
      if (ok) recipient = `l:${r}`;
    }
  }
  const script = await openBeaconFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id: o.id, ownerId: o.ownerId, isOwner: false, embed: o.embed,
    headers: c.req.raw.headers, recipient, deck: servedIsDeck(o.html), gate: o.gate, nowMs: o.nowMs,
    // The reading map's section watcher only goes to Pro owners' pages.
    reading: (await getEntitlements(c.env, o.ownerId)).alerts.readingMap,
  });
  // The key goes to the closing bar too (lib/closing-panel.ts), so a CTA click counts under the same person.
  return { script, recipient: recipient !== "", recipientKey: recipient };
}

// --- The owner's API ----------------------------------------------------------------

export const opensApi = new Hono<AppBindings>();

opensApi.use("/pages/:id/opens", rateLimit(TIERS.opens));
opensApi.use("/pages/:id/links", rateLimit(TIERS.opens));
opensApi.use("/pages/:id/links/*", rateLimit(TIERS.opens));
opensApi.use("/pages/:id/alerts", rateLimit(TIERS.opens));

/** The signed-in owner's page, or the response to send: 401, 404 (not theirs, deleted, missing) or 503. */
async function ownPage(c: Ctx): Promise<{ id: string; ownerId: number } | Response> {
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "sign_in_required", "Sign in to see who opened your pages.");
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const page = await pageFor(c, id, "opens");
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id || page.row.deletedAt !== null) return apiError(c, 404, "not_found", "Page not found");
  return { id, ownerId: user.id };
}

function linkOut(c: Ctx, id: string, l: LinkInfo) {
  return { id: l.token, name: l.name, url: linkUrl(siteOrigin(c.env), id, l.token), created_at: new Date(l.createdAt).toISOString(), revoked_at: l.revokedAt === null ? null : new Date(l.revokedAt).toISOString() };
}

function alertOut(a: AlertSetting) {
  return { recipient: a.scope === "" ? null : a.scope, mode: a.mode, digest: a.digest, fired_at: a.firedAt === null ? null : new Date(a.firedAt).toISOString() };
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

const unavailable = (c: Ctx, event: string, id: string, err: unknown) => {
  console.error({ event, id, error: String(err) });
  return apiError(c, 503, "unavailable", "Could not load this right now. Try again.");
};

opensApi.get("/pages/:id/opens", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  const d = c.req.query("days");
  const days = d === undefined ? OPENS_KEEP_DAYS : Number(d);
  if (![7, 30, 90].includes(days)) return apiError(c, 400, "invalid_input", "days must be 7, 30 or 90", { field: "days" });
  try {
    const now = Date.now();
    const [rows, links, alerts, ent, email, cta] = await Promise.all([
      openRows(c.env.DB, page.id, page.ownerId, now - days * 86_400_000),
      listLinks(c.env.DB, page.id, page.ownerId),
      listAlerts(c.env.DB, page.id, page.ownerId),
      getEntitlements(c.env, page.ownerId),
      ownerEmail(c.env.DB, page.ownerId),
      ctaClicks(c.env.DB, page.id, page.ownerId, now - days * 86_400_000),
    ]);
    const report = buildReport({ id: page.id, origin: siteOrigin(c.env), days, rows, links, limits: ent.opens });
    // Book-a-call clicks (routes/closing-viewer.ts), per recipient where the plan shows recipients.
    const withCta = { ...report, recipients: report.recipients === null ? null : report.recipients.map((r) => ({ ...r, cta_clicks: cta.byRecipient[r.key] ?? 0 })) };
    c.header("Cache-Control", "private, no-store");
    return c.json({ ...withCta, cta_clicks: { total: cta.total, others: cta.byRecipient[""] ?? 0 }, alerts: alerts.map(alertOut), alert_email: email, upgrade_url: ent.paid ? null : planLimitError("open_details", siteOrigin(c.env), "opens").upgrade_url });
  } catch (err) {
    return unavailable(c, "opens_report_failed", page.id, err);
  }
});

opensApi.get("/pages/:id/links", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  try {
    const [links, ent] = await Promise.all([listLinks(c.env.DB, page.id, page.ownerId), getEntitlements(c.env, page.ownerId)]);
    return c.json({ id: page.id, links: links.map((l) => linkOut(c, page.id, l)), limit: ent.opens.linksPerPage });
  } catch (err) {
    return unavailable(c, "links_read_failed", page.id, err);
  }
});

opensApi.post("/pages/:id/links", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const name = cleanLinkName(body.name);
  if (name === null) return apiError(c, 400, "invalid_input", "Give the link a name, like “Acme – Sarah”.", { field: "name" });
  const ent = await getEntitlements(c.env, page.ownerId);
  if (ent.opens.linksPerPage <= 0) {
    const { code, limit, upgrade_url } = planLimitError("recipient_links", siteOrigin(c.env), "recipient-links");
    return apiError(c, 402, code, "Recipient links are part of Pro: send each person their own link and see who opened it, when and for how long.", { limit, upgrade_url });
  }
  try {
    const link = await createLink(c.env.DB, page.id, page.ownerId, name, ent.opens.linksPerPage, Date.now());
    if (link === null) {
      // Free's one link per page: more is Pro, so the refusal is the upgrade prompt.
      if (ent.plan === "free" && billingEnabled(c.env)) {
        const { code, limit, upgrade_url } = planLimitError("recipient_links", siteOrigin(c.env), "recipient-links");
        return apiError(c, 402, code, `Free includes ${ent.opens.linksPerPage} recipient link per page. Pro gives each person their own link, with time on page, slides and an email on every visit.`, { limit, upgrade_url, max: ent.opens.linksPerPage });
      }
      return apiError(c, 409, "limit_reached", `This page has ${ent.opens.linksPerPage} recipient links, the most it can have.`, { limit: ent.opens.linksPerPage });
    }
    return c.json(linkOut(c, page.id, link), 201);
  } catch (err) {
    return unavailable(c, "link_create_failed", page.id, err);
  }
});

opensApi.patch("/pages/:id/links/:link", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  const token = c.req.param("link");
  if (!LINK_TOKEN.test(token)) return apiError(c, 404, "not_found", "Recipient link not found");
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const name = cleanLinkName(body.name);
  if (name === null) return apiError(c, 400, "invalid_input", "Give the link a name.", { field: "name" });
  try {
    const link = await renameLink(c.env.DB, page.id, page.ownerId, token, name);
    if (link === null) return apiError(c, 404, "not_found", "Recipient link not found");
    return c.json(linkOut(c, page.id, link));
  } catch (err) {
    return unavailable(c, "link_rename_failed", page.id, err);
  }
});

opensApi.delete("/pages/:id/links/:link", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  const token = c.req.param("link");
  if (!LINK_TOKEN.test(token)) return apiError(c, 404, "not_found", "Recipient link not found");
  try {
    const link = await revokeLink(c.env.DB, page.id, page.ownerId, token, Date.now());
    if (link === null) return apiError(c, 404, "not_found", "Recipient link not found");
    return c.json(linkOut(c, page.id, link));
  } catch (err) {
    return unavailable(c, "link_revoke_failed", page.id, err);
  }
});

opensApi.get("/pages/:id/alerts", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  try {
    const [alerts, email] = await Promise.all([listAlerts(c.env.DB, page.id, page.ownerId), ownerEmail(c.env.DB, page.ownerId)]);
    return c.json({ id: page.id, alerts: alerts.map(alertOut), alert_email: email });
  } catch (err) {
    return unavailable(c, "alerts_read_failed", page.id, err);
  }
});

opensApi.put("/pages/:id/alerts", async (c) => {
  const page = await ownPage(c);
  if (page instanceof Response) return page;
  const body = await jsonObject(c);
  if (body instanceof Response) return body;
  const mode = body.mode;
  if (mode !== "off" && mode !== "first" && mode !== "every") return apiError(c, 400, "invalid_input", "mode must be off, first or every", { field: "mode" });
  if (body.digest !== undefined && typeof body.digest !== "boolean") return apiError(c, 400, "invalid_input", "digest must be true or false", { field: "digest" });
  const digest = typeof body.digest === "boolean" ? body.digest : null;
  const ent = await getEntitlements(c.env, page.ownerId);
  const locked = (message: string) => {
    const { code, limit, upgrade_url } = planLimitError("open_alerts", siteOrigin(c.env), "open-alerts");
    return apiError(c, 402, code, message, { limit, upgrade_url });
  };
  // Who the alert is for: the whole page, one recipient link, or one confirmed email.
  let scope = "";
  const r = body.recipient;
  if (r !== undefined && r !== null && r !== "") {
    if (typeof r !== "string") return apiError(c, 400, "invalid_input", "recipient is a recipient link id or an email address", { field: "recipient" });
    if (mode !== "off" && !ent.opens.recipientAlerts) return locked("Alerts for one recipient are part of Pro. Free alerts cover the whole page.");
    if (LINK_TOKEN.test(r)) {
      const link = await getLink(c.env.DB, page.id, page.ownerId, r).catch(() => null);
      if (link === null) return apiError(c, 404, "not_found", "Recipient link not found", { field: "recipient" });
      if (link.revokedAt !== null && mode !== "off") return apiError(c, 409, "link_revoked", "That recipient link is turned off, so it doesn't count opens any more.");
      scope = `l:${r}`;
    } else {
      const email = normalizeEmail(r);
      if (!isEmail(email)) return apiError(c, 400, "invalid_input", "recipient is a recipient link id or an email address", { field: "recipient" });
      scope = `e:${email}`;
    }
  }
  if (mode === "every" && !ent.opens.everyVisitAlerts) return locked("Alerts on every visit are part of Pro. Free accounts get an email on the first open.");
  try {
    const email = await ownerEmail(c.env.DB, page.ownerId);
    if (mode !== "off" && email === null) return apiError(c, 422, "no_email", "Your account has no email address to send alerts to. Sign in with an email account first.");
    await setAlert(c.env.DB, page.id, page.ownerId, scope, mode, digest, Date.now());
    const alerts = await listAlerts(c.env.DB, page.id, page.ownerId);
    return c.json({ id: page.id, alerts: alerts.map(alertOut), alert_email: email });
  } catch (err) {
    return unavailable(c, "alerts_write_failed", page.id, err);
  }
});
