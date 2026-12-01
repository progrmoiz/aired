import { Hono, type Context } from "hono";
import { parseMetadata } from "@aired/core";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements, teamPlanEnabled } from "../lib/entitlements.ts";
import { lockedGateMaterial } from "../lib/room-lock.ts";
import { loadPage, type LoadedPage } from "../lib/page-write.ts";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { getCookie } from "hono/cookie";
import { verifyPinCookie } from "../lib/pin-hash.ts";
import { accessGate } from "./access.ts";
import { acceptNotice, acceptPage, gateHeaders, newNonce } from "../lib/accept-page.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { underBurstLimit } from "../lib/burst-limit.ts";
import { keyedHash, networkKey } from "../lib/visitor-key.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { viewsUsedUp } from "../lib/view-counts.ts";
import { liveLink } from "../lib/opens-store.ts";
import { isBotAgent } from "../lib/opens.ts";
import {
  ACCEPT_FORM_SECONDS,
  ACCEPT_STATEMENT,
  leadCookieName,
  leadCookieValue,
  newAcceptanceId,
  newLeadId,
  parseAcceptInput,
  parseLeadInput,
  readReceiptLinkToken,
  receiptLinkToken,
  mintAcceptFormToken,
  verifyAcceptFormToken,
  verifyClosingToken,
  versionOf,
  type ClosingTokenCheck,
} from "../lib/closing.ts";
import { CLOSING_WRITE_LIMITS, LEAD_COOKIE_SECONDS, RECEIPT_LINK_SECONDS } from "../lib/closing-limits.ts";
import { acceptedSummary, getAcceptance, insertAcceptance, insertCtaClick, upsertLead, type AcceptanceRow } from "../lib/closing-store.ts";
import { receiptResponse, sendAcceptanceAlert } from "./closing.ts";
import { callerOf, viewerUnlocked } from "./pdf.ts";
import { roomRulesFor, roomVisitFor } from "./rooms.ts";
import { emitAlertEvent } from "../lib/alert-events.ts";

/**
 * Closing tools, the viewer's side (lib/closing.ts has the rules):
 *
 *   POST /c/:id/closing/cta      {token}: a click on the book-a-call button
 *   GET  /p/:id/accept           the accept window (lib/accept-page.ts), on aired's origin
 *   POST /p/:id/accept           {t, name, email, signature, agree: true, drawn?}: its form
 *   GET  /p/:id/receipt?t=…      the receipt PDF, from the link the accept answer gives
 *   POST /p/:id/lead             {name, email}: the lead gate's form; sets lead_<id>
 *
 * The /c/ call comes from the closing bar (lib/closing-panel.ts) in the
 * page's opaque origin: JSON sent as text/plain with the closing token the
 * page was served with, no cookies; it can only count a click. Accepting
 * never happens in the page: the accept window is on aired's own origin and
 * checks the page's PIN, list and lead cookies itself, so the page's own
 * scripts can't see what's typed or press Accept. /p/:id/accept and
 * /p/:id/lead are same-origin JSON posts from those pages: a cross-site form can't send JSON without a
 * preflight, and a request another site sent (Sec-Fetch-Site, Origin) is refused.
 *
 * Every POST is rate limited: COMMENT_BURST per network (shared with
 * comments, its own key prefix), then durable limits in D1.
 *
 * Mounted at the root after the data layer (index.ts), whose /c/*
 * middleware (16 KB bodies, CORS *, no-store) the /c/ calls share.
 */
const closingViewer = new Hono<AppBindings>();
type Ctx = Context<AppBindings>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BODY_MAX = 16 * 1024;

const unavailable = (c: Ctx) => apiError(c, 503, "unavailable", "Couldn't reach storage. Try again.");
const rateLimited = (c: Ctx, message = "Too many requests. Wait a minute and try again.") => {
  c.header("Retry-After", "60");
  return apiError(c, 429, "rate_limited", message);
};

closingViewer.use("/c/:id/closing/*", async (c, next) => {
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
});

async function readBody(c: Ctx, max = BODY_MAX): Promise<Record<string, unknown> | Response> {
  const tooLarge = () => apiError(c, 413, "too_large", "Request body too large.");
  if (Number(c.req.header("Content-Length") ?? "0") > max) return tooLarge();
  const text = await c.req.text();
  if (text.length > max) return tooLarge();
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return apiError(c, 400, "invalid_json", "Send a JSON object.");
}

/**
 * The page's gate as tokens are tied to it, as the viewer builds it: the
 * people list with its workspace guests, the lead gate, and a room lock's
 * rooms (lib/room-lock.ts). Throws on a D1 error.
 */
async function gateOf(c: Ctx, page: LoadedPage): Promise<string> {
  const entries = page.row.access === "people" ? await getAccessEntries(c.env.DB, page.row.id, teamPlanEnabled(c.env)) : [];
  return pageGate(c.env.SESSION_SECRET, page.row.id, await lockedGateMaterial(c.env.DB, page.row.id, gateMaterial(page.row.pin, page.row.access, entries, leadGated(page.row))));
}

type Visit = { id: string; page: LoadedPage; ownerId: number; check: Extract<ClosingTokenCheck, { ok: true }>; body: Record<string, unknown>; network: string };

/**
 * The checks every bar call makes, cheapest first: the per-network guard,
 * the token, then the page: live, in an account, views left, and the same
 * gate as when the token was minted.
 */
async function visit(c: Ctx): Promise<Visit | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (!(await underBurstLimit(c.env.COMMENT_BURST, `closing:${network}`))) return rateLimited(c);
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "This isn't set up on this server.");
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const check = await verifyClosingToken(c.env.SESSION_SECRET, id, body.token, Math.floor(Date.now() / 1000));
  if (!check.ok) {
    return check.reason === "expired"
      ? apiError(c, 403, "expired", "This page has been open a while. Reload it and try again.")
      : apiError(c, 403, "forbidden", "Reload the page and try again.");
  }
  let page: LoadedPage | null;
  try {
    page = await loadPage(c.env, id);
  } catch {
    return unavailable(c);
  }
  if (page === null || page.row.ownerId === null) return apiError(c, 410, "gone", "This page is gone.");
  try {
    if (await viewsUsedUp(c.env.DB, id, page.row.reads, page.kv?.readCount ?? 0)) return apiError(c, 410, "gone", "This page is gone.");
    const gate = await gateOf(c, page);
    if (gate !== check.gate) return apiError(c, 403, "expired", "This page's access changed. Reload it to keep going.");
  } catch {
    return unavailable(c);
  }
  return { id, page, ownerId: page.row.ownerId, check, body, network };
}

closingViewer.post("/c/:id/closing/cta", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  // The owner's own clicks, bots and a page without a CTA count nothing (the link still opened).
  if (v.check.owner || isBotAgent(c.req.header("User-Agent") ?? null) || v.page.row.closing?.cta == null) return c.body(null, 204);
  const now = Date.now();
  try {
    if (!(await takeDurableSlot(c.env.DB, `cta:np:${v.id}:${v.network}`, CLOSING_WRITE_LIMITS.ctaNetworkPage, now))) return c.body(null, 204);
    // A recipient link turned off since the page was served counts as nobody, as for opens.
    let recipient = v.check.recipient;
    if (recipient.startsWith("l:") && !(await liveLink(c.env.DB, v.id, v.ownerId, recipient.slice(2)))) recipient = "";
    await insertCtaClick(c.env.DB, { pageId: v.id, load: v.check.load, ownerId: v.ownerId, recipient, now });
  } catch {
    return unavailable(c);
  }
  return c.body(null, 204);
});

closingViewer.on(["GET", "PUT", "PATCH", "DELETE"], "/c/:id/closing/:op", (c) => apiError(c, 404, "not_found", "Use POST."));

/** A short plain-text answer for someone who clicked a receipt link. */
function refuse(status: 403 | 404 | 410 | 429 | 502 | 503, message: string): Response {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
}

// GET /p/:id/receipt?t=… — the receipt for the person who accepted, from the link they were given.
closingViewer.get("/p/:id/receipt", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return refuse(404, "Receipt not found.");
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (!(await underBurstLimit(c.env.COMMENT_BURST, `closing:${network}`))) return refuse(429, "Too many requests. Wait a minute and try again.");
  if (!usableSecret(c.env.SESSION_SECRET)) return refuse(503, "Receipts aren't set up on this server.");
  const accId = await readReceiptLinkToken(c.env.SESSION_SECRET, id, c.req.query("t"), Math.floor(Date.now() / 1000));
  if (accId === null) return refuse(410, "This receipt link has expired. Ask the page's owner for your receipt.");
  let page: LoadedPage | null;
  let acc: AcceptanceRow | null;
  try {
    page = await loadPage(c.env, id);
    acc = page === null ? null : await getAcceptance(c.env.DB, id, accId);
  } catch {
    return refuse(503, "Couldn't load the receipt. Try again in a minute.");
  }
  if (page === null || acc === null || acc.ownerId !== page.row.ownerId) return refuse(404, "Receipt not found.");
  const made = await receiptResponse(c, page.row, acc, await callerOf(c, "viewer"));
  if (made.ok) return made.response;
  return refuse(made.status === 404 ? 404 : made.status, made.error);
});

/** Same-origin JSON only (see POST /p/:id/lead for why Origin can be "null"). A Response when refused. */
function sameOriginJson(c: Ctx): Response | null {
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return apiError(c, 415, "unsupported_media_type", "Send JSON");
  const fetchSite = c.req.header("Sec-Fetch-Site");
  const origin = c.req.header("Origin");
  if (fetchSite !== undefined && fetchSite !== "same-origin") return apiError(c, 403, "forbidden", "Send this from the page itself.");
  if (origin !== undefined && origin !== "null" && origin !== siteOrigin(c.env) && origin !== new URL(c.req.url).origin) return apiError(c, 403, "forbidden", "Send this from the page itself.");
  return null;
}


/** The page and its Accept settings when accepting is open, else a reason to show. */
async function acceptable(c: Ctx, id: string): Promise<{ page: LoadedPage; ownerId: number; accept: NonNullable<NonNullable<LoadedPage["row"]["closing"]>["accept"]> } | { status: 403 | 404 | 410 | 503; message: string }> {
  let page: LoadedPage | null;
  try {
    page = await loadPage(c.env, id);
  } catch {
    return { status: 503, message: "Couldn't load this page. Try again in a minute." };
  }
  if (page === null || page.row.ownerId === null) return { status: 404, message: "This page is gone." };
  const accept = page.row.closing?.accept ?? null;
  const ent = await getEntitlements(c.env, page.row.ownerId);
  if (accept === null || !ent.closing.accept) return { status: 403, message: "Accepting is turned off for this page." };
  try {
    if (await viewsUsedUp(c.env.DB, id, page.row.reads, page.kv?.readCount ?? 0)) return { status: 410, message: "This page is gone." };
  } catch {
    return { status: 503, message: "Couldn't load this page. Try again in a minute." };
  }
  return { page, ownerId: page.row.ownerId, accept };
}

/**
 * A page locked to data rooms (lib/room-lock.ts) opens only through a live
 * room that holds it, and so do its accept window and lead form: they need
 * the room's item link (?rk=, carried from the page) like the page itself.
 * True when the page isn't locked or the link is good, false when it's
 * refused, null on a D1 error (fail closed).
 */
async function roomOnlyAllows(c: Ctx, id: string, ownerId: number | null): Promise<boolean | null> {
  if (ownerId === null) return true;
  try {
    if (!(await roomRulesFor(c, id)).roomOnly) return true;
    return (await roomVisitFor(c, id, ownerId)) !== null;
  } catch {
    return null;
  }
}

/**
 * Whether this browser may accept: the same PIN, list and lead cookies as
 * the page (routes/pdf.ts viewerUnlocked; Path=/p/<id> covers /p/<id>/accept),
 * and on an "only these people" page the email it confirmed.
 */
async function acceptAccess(c: Ctx, page: LoadedPage): Promise<{ ok: true; email: string | null } | { ok: false; status: 403 | 503 }> {
  const unlocked = await viewerUnlocked(c, page, { downloads: false });
  if (unlocked instanceof Response) return { ok: false, status: 503 };
  if (!unlocked) return { ok: false, status: 403 };
  const inRoom = await roomOnlyAllows(c, page.row.id, page.row.ownerId);
  if (inRoom !== true) return { ok: false, status: inRoom === null ? 503 : 403 };
  if (page.row.access !== "people") return { ok: true, email: null };
  const gate = await accessGate(c, page.row.id, page.row.ownerId);
  if (gate instanceof Response) return { ok: false, status: gate.status === 503 ? 503 : 403 };
  return { ok: true, email: gate.email };
}

// GET /p/:id/accept — the accept window (lib/accept-page.ts), on aired's own origin.
closingViewer.get("/p/:id/accept", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return c.notFound();
  const nonce = newNonce();
  const notice = (status: 200 | 400 | 403 | 404 | 409 | 410 | 503, title: string, message: string) =>
    new Response(acceptNotice({ id, title, message, nonce }), { status, headers: gateHeaders(nonce) });
  if (!usableSecret(c.env.SESSION_SECRET)) return notice(503, "aired", "Accepting isn't set up on this server.");
  // The version the viewer read: the page's Accept link carries it (lib/closing-panel.ts).
  const shown = c.req.query("v") ?? "";
  if (!/^[A-Za-z0-9]{1,64}$/.test(shown)) return notice(400, "aired", "Open the page and press Accept on it.");
  const open = await acceptable(c, id);
  if (!("page" in open)) return notice(open.status, "aired", open.message);
  const { page, accept } = open;
  const title = page.row.title ?? "Shared page";
  const user = c.get("user");
  const owner = user !== null && user !== undefined && user.id === open.ownerId;
  let lockedEmail: string | null = null;
  if (!owner) {
    const access = await acceptAccess(c, page);
    if (!access.ok) return access.status === 503 ? notice(503, title, "Couldn't check your access. Try again in a minute.") : notice(403, title, "Open the page first (with its PIN, code or details, if it asks), then press Accept on it.");
    lockedEmail = access.email;
  }
  let version: string;
  let gate: string;
  let count: number;
  try {
    const head = await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`);
    if (head === null) return notice(410, title, "This page is gone.");
    version = versionOf(head.etag);
    // Accept what was read, or nothing: a page republished since it was opened needs a reload first.
    if (version !== shown) return notice(409, title, "This page changed since you opened it. Reload it to read the latest version, then press Accept again.");
    gate = await gateOf(c, page);
    count = (await acceptedSummary(c.env.DB, id, open.ownerId)).length;
  } catch {
    return notice(503, title, "Couldn't load this page. Try again in a minute.");
  }
  if (count >= accept.signers) return notice(200, title, accept.signers === 1 ? "This page has already been accepted." : `All ${accept.signers} people this page asks for have accepted it.`);
  const token = owner ? null : await mintAcceptFormToken(c.env.SESSION_SECRET, { pageId: id, version, expSec: Math.floor(Date.now() / 1000) + ACCEPT_FORM_SECONDS, gate });
  return new Response(acceptPage({ id, title, label: accept.label, version, token, lockedEmail, show: accept.show, nonce }), { status: 200, headers: gateHeaders(nonce) });
});

// POST /p/:id/accept — the accept window's form: {t, name, email, signature, agree: true, drawn?}.
closingViewer.post("/p/:id/accept", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const refused = sameOriginJson(c);
  if (refused !== null) return refused;
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (!(await underBurstLimit(c.env.COMMENT_BURST, `closing:${network}`))) return rateLimited(c);
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "This isn't set up on this server.");
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const check = await verifyAcceptFormToken(c.env.SESSION_SECRET, id, body.t, Math.floor(Date.now() / 1000));
  if (!check.ok) return check.reason === "expired" ? apiError(c, 403, "expired", "This window has been open a while. Reload it and try again.") : apiError(c, 403, "forbidden", "Reload this window and try again.");
  const open = await acceptable(c, id);
  if (!("page" in open)) return apiError(c, open.status, open.status === 403 ? "accept_off" : open.status === 503 ? "unavailable" : "gone", open.message);
  const { page, ownerId, accept } = open;
  const user = c.get("user");
  if (user !== null && user !== undefined && user.id === ownerId) return apiError(c, 403, "owner_preview", "This is your page: viewers accept here. Nothing you do is recorded.");
  const access = await acceptAccess(c, page);
  if (!access.ok) return access.status === 503 ? unavailable(c) : apiError(c, 403, "forbidden", "Open the page first, then accept.");
  const input = parseAcceptInput(access.email !== null ? { ...body, email: access.email } : body);
  if (!input.ok) return apiError(c, 400, "invalid_input", input.error, { field: input.field });
  // The record says which version was accepted: the one the window described, still live.
  try {
    if ((await gateOf(c, page)) !== check.gate) return apiError(c, 403, "expired", "This page's access changed. Reload it to keep going.");
    const head = await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`);
    if (head === null) return apiError(c, 410, "gone", "This page is gone.");
    if (versionOf(head.etag) !== check.version) return apiError(c, 409, "page_changed", "This page was updated since you opened it. Reload the page to see the latest version, then accept.");
  } catch {
    return unavailable(c);
  }
  const now = Date.now();
  try {
    for (const [bucket, rule] of [
      [`accept:np:${id}:${network}`, CLOSING_WRITE_LIMITS.acceptNetworkPage],
      [`accept:n:${network}`, CLOSING_WRITE_LIMITS.acceptNetwork],
    ] as const) {
      if (!(await takeDurableSlot(c.env.DB, bucket, rule, now))) return rateLimited(c, "Too many tries. Wait a while and try again.");
    }
  } catch {
    return unavailable(c);
  }
  const acc: AcceptanceRow = {
    id: newAcceptanceId(),
    pageId: id,
    ownerId,
    name: input.value.name,
    email: input.value.email,
    signature: input.value.signature,
    drawn: input.value.drawn === null ? null : JSON.stringify(input.value.drawn),
    version: check.version,
    // Keyed per page: the same visitor's key differs from page to page, so owners can't match people across pages.
    ipKey: await keyedHash(c.env.SESSION_SECRET, `accept-ip:${id}`, c.req.header("CF-Connecting-IP") ?? "unknown"),
    statement: ACCEPT_STATEMENT,
    createdAt: now,
  };
  let result: "ok" | "full" | "duplicate";
  try {
    result = await insertAcceptance(c.env.DB, acc, accept.signers);
  } catch {
    return unavailable(c);
  }
  if (result === "duplicate") return apiError(c, 409, "already_accepted", "This email has already accepted this page.");
  if (result === "full") return apiError(c, 409, "accept_full", accept.signers === 1 ? "This page has already been accepted." : `All ${accept.signers} people this page asks for have accepted it.`);
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM page_acceptances WHERE page_id = ? AND owner_id = ?").bind(id, ownerId).first<{ n: number }>().then((r) => r?.n ?? 1).catch(() => 1);
  c.executionCtx.waitUntil(sendAcceptanceAlert(c, page.row, acc, count).catch((err) => console.error({ event: "acceptance_alert_failed", id, error: String(err) })));
  // The owner's Slack and webhook channels (lib/alert-events.ts): page.accepted, from its own budget.
  c.executionCtx.waitUntil(emitAlertEvent(c.env, { type: "page.accepted", pageId: id, ownerId, data: { name: acc.name, email: acc.email, version: acc.version, accepted: count, signers: accept.signers } }).catch((err) => console.error({ event: "acceptance_event_failed", id, error: String(err) })));
  const t = await receiptLinkToken(c.env.SESSION_SECRET, id, acc.id, Math.floor(now / 1000) + RECEIPT_LINK_SECONDS);
  console.log({ event: "acceptance", id, count, signers: accept.signers, drawn: acc.drawn !== null });
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      acceptance: { id: acc.id, name: acc.name, accepted_at: new Date(now).toISOString(), version: acc.version },
      accepted: count,
      signers: accept.signers,
      receipt_url: `${siteOrigin(c.env)}/p/${encodeURIComponent(id)}/receipt?t=${encodeURIComponent(t)}`,
    },
    201,
  );
});

// POST /p/:id/lead — the lead gate's form (lib/closing-gate.ts).
closingViewer.post("/p/:id/lead", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const refused = sameOriginJson(c);
  if (refused !== null) return refused;
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (!(await underBurstLimit(c.env.COMMENT_BURST, `lead:${network}`))) return rateLimited(c);
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "This isn't set up on this server.");
  const body = await readBody(c, 2048);
  if (body instanceof Response) return body;

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const meta = raw === null ? null : parseMetadata(raw);
  if (meta === null || meta.ownerId === null || (meta.expiresAt !== null && Date.parse(meta.expiresAt) <= Date.now())) return apiError(c, 404, "not_found", "Page not found");
  const lead = meta.closing?.lead ?? null;
  const ent = await getEntitlements(c.env, meta.ownerId);
  if (lead === null || !ent.closing.leads || meta.access === "people") return apiError(c, 409, "lead_off", "This page doesn't ask for your details any more. Reload it.");
  // A page locked to rooms: only through a room, like the page (the form posts the room link it was opened with).
  const user = c.get("user");
  if (user === null || user === undefined || user.id !== meta.ownerId) {
    const inRoom = await roomOnlyAllows(c, id, meta.ownerId);
    if (inRoom === null) return unavailable(c);
    if (!inRoom) return apiError(c, 403, "room_only", "This page opens only through its data room.");
  }
  // The form comes after the PIN (the page asks for the PIN first), and not once the page's views are used up.
  if (meta.pin !== null && !(await verifyPinCookie(c.env.SESSION_SECRET, id, getCookie(c, `pin_${id}`), Math.floor(Date.now() / 1000)))) {
    return apiError(c, 403, "pin_required", "Enter the page's PIN first. Reload the page.");
  }
  try {
    if (await viewsUsedUp(c.env.DB, id, meta.reads, meta.readCount)) return apiError(c, 410, "gone", "This page is gone.");
  } catch {
    return unavailable(c);
  }
  const input = parseLeadInput(body, lead.company);
  if (!input.ok) return apiError(c, 400, "invalid_input", input.error, { field: input.field });

  const now = Date.now();
  try {
    for (const [bucket, rule] of [
      [`lead:np:${id}:${network}`, CLOSING_WRITE_LIMITS.leadNetworkPage],
      [`lead:n:${network}`, CLOSING_WRITE_LIMITS.leadNetwork],
      [`lead:p:${id}`, CLOSING_WRITE_LIMITS.leadPage],
    ] as const) {
      if (!(await takeDurableSlot(c.env.DB, bucket, rule, now))) return rateLimited(c, "Too many tries. Wait a while and try again.");
    }
    // Over the page's cap the page still opens; the lead just isn't kept.
    const kept = await upsertLead(c.env.DB, { id: newLeadId(), pageId: id, ownerId: meta.ownerId, name: input.name, email: input.email, now }, ent.closing.leadsPerPage);
    console.log({ event: "lead", id, kept });
  } catch {
    return unavailable(c);
  }
  const value = await leadCookieValue(c.env.SESSION_SECRET, id, input.email, Math.floor(now / 1000) + LEAD_COOKIE_SECONDS);
  c.header("Set-Cookie", `${leadCookieName(id)}=${value}; Path=/p/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=${LEAD_COOKIE_SECONDS}`);
  c.header("Cache-Control", "no-store");
  return c.json({ ok: true });
});

export { closingViewer };
