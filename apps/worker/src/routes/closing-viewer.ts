import { Hono, type Context } from "hono";
import { parseMetadata } from "@aired/core";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements } from "../lib/entitlements.ts";
import { loadPage, type LoadedPage } from "../lib/page-write.ts";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { underBurstLimit } from "../lib/burst-limit.ts";
import { addressKey, networkKey } from "../lib/visitor-key.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { viewsUsedUp } from "../lib/view-counts.ts";
import { liveLink } from "../lib/opens-store.ts";
import { isBotAgent } from "../lib/opens.ts";
import {
  ACCEPT_STATEMENT,
  leadCookieName,
  leadCookieValue,
  newAcceptanceId,
  newLeadId,
  parseAcceptInput,
  parseLeadInput,
  readReceiptLinkToken,
  receiptLinkToken,
  verifyClosingToken,
  versionOf,
  type ClosingTokenCheck,
} from "../lib/closing.ts";
import { CLOSING_WRITE_LIMITS, LEAD_COOKIE_SECONDS, RECEIPT_LINK_SECONDS } from "../lib/closing-limits.ts";
import { getAcceptance, insertAcceptance, insertCtaClick, upsertLead, type AcceptanceRow } from "../lib/closing-store.ts";
import { receiptResponse, sendAcceptanceAlert } from "./closing.ts";
import { callerOf } from "./pdf.ts";

/**
 * Closing tools, the viewer's side (lib/closing.ts has the rules):
 *
 *   POST /c/:id/closing/accept   {token, name, email, signature, agree: true, drawn?}
 *   POST /c/:id/closing/cta      {token}: a click on the book-a-call button
 *   GET  /p/:id/receipt?t=…      the receipt PDF, from the link the accept answer gives
 *   POST /p/:id/lead             {name, email}: the lead gate's form; sets lead_<id>
 *
 * The /c/ calls come from the closing bar (lib/closing-panel.ts) in the
 * page's opaque origin: JSON sent as text/plain with the closing token the
 * page was served with, no cookies. The token is what makes them safe from
 * other sites (it's only in the served page). /p/:id/lead is a same-origin
 * JSON post from the gate page: a cross-site form can't send JSON without a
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
    const entries = page.row.access === "people" ? await getAccessEntries(c.env.DB, id) : [];
    const gate = await pageGate(c.env.SESSION_SECRET, id, gateMaterial(page.row.pin, page.row.access, entries));
    if (gate !== check.gate) return apiError(c, 403, "expired", "This page's access changed. Reload it to keep going.");
  } catch {
    return unavailable(c);
  }
  return { id, page, ownerId: page.row.ownerId, check, body, network };
}

closingViewer.post("/c/:id/closing/accept", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  if (v.check.owner) return apiError(c, 403, "owner_preview", "This is your page: viewers accept here. Nothing you do is recorded.");
  const accept = v.page.row.closing?.accept ?? null;
  const ent = await getEntitlements(c.env, v.ownerId);
  if (accept === null || !ent.closing.accept) return apiError(c, 403, "accept_off", "Accepting is turned off for this page.");
  const input = parseAcceptInput(v.body);
  if (!input.ok) return apiError(c, 400, "invalid_input", input.error, { field: input.field });
  // The record says which version was accepted: it has to be the one on screen.
  try {
    const head = await c.env.PAGES_BUCKET.head(`pages/${v.id}/index.html`);
    if (head === null) return apiError(c, 410, "gone", "This page is gone.");
    if (versionOf(head.etag) !== v.check.version) return apiError(c, 409, "page_changed", "This page was updated since you opened it. Reload it to see the latest version, then accept.");
  } catch {
    return unavailable(c);
  }
  const now = Date.now();
  try {
    for (const [bucket, rule] of [
      [`accept:np:${v.id}:${v.network}`, CLOSING_WRITE_LIMITS.acceptNetworkPage],
      [`accept:n:${v.network}`, CLOSING_WRITE_LIMITS.acceptNetwork],
    ] as const) {
      if (!(await takeDurableSlot(c.env.DB, bucket, rule, now))) return rateLimited(c, "Too many tries. Wait a while and try again.");
    }
  } catch {
    return unavailable(c);
  }
  const acc: AcceptanceRow = {
    id: newAcceptanceId(),
    pageId: v.id,
    ownerId: v.ownerId,
    name: input.value.name,
    email: input.value.email,
    signature: input.value.signature,
    drawn: input.value.drawn === null ? null : JSON.stringify(input.value.drawn),
    version: v.check.version,
    ipKey: await addressKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown"),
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
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM page_acceptances WHERE page_id = ? AND owner_id = ?").bind(v.id, v.ownerId).first<{ n: number }>().then((r) => r?.n ?? 1).catch(() => 1);
  c.executionCtx.waitUntil(sendAcceptanceAlert(c, v.page.row, acc, count).catch((err) => console.error({ event: "acceptance_alert_failed", id: v.id, error: String(err) })));
  const t = await receiptLinkToken(c.env.SESSION_SECRET, v.id, acc.id, Math.floor(now / 1000) + RECEIPT_LINK_SECONDS);
  console.log({ event: "acceptance", id: v.id, count, signers: accept.signers, drawn: acc.drawn !== null });
  return c.json(
    {
      acceptance: { id: acc.id, name: acc.name, accepted_at: new Date(now).toISOString(), version: acc.version },
      accepted: count,
      signers: accept.signers,
      receipt_url: `${siteOrigin(c.env)}/p/${encodeURIComponent(v.id)}/receipt?t=${encodeURIComponent(t)}`,
    },
    201,
  );
});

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

// POST /p/:id/lead — the lead gate's form (lib/closing-gate.ts).
closingViewer.post("/p/:id/lead", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return apiError(c, 415, "unsupported_media_type", "Send JSON");
  // Same-origin only. The gate page's no-referrer policy makes browsers send
  // "Origin: null" on its own POST, so Sec-Fetch-Site decides when present,
  // and only a real other origin is refused. A cross-site page can't send
  // JSON here without a preflight this route never answers.
  const fetchSite = c.req.header("Sec-Fetch-Site");
  const origin = c.req.header("Origin");
  if (fetchSite !== undefined && fetchSite !== "same-origin") return apiError(c, 403, "forbidden", "Send this from the page itself.");
  if (origin !== undefined && origin !== "null" && origin !== siteOrigin(c.env) && origin !== new URL(c.req.url).origin) return apiError(c, 403, "forbidden", "Send this from the page itself.");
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
