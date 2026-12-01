import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requireCsrfHeader } from "../middleware/csrf.ts";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements, planLimitError } from "../lib/entitlements.ts";
import { pageFor, readJson } from "../lib/pages-service.ts";
import { refreshCache, type LoadedPage } from "../lib/page-write.ts";
import { setPageClosing, type PageRow } from "../lib/pages-store.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { csvCell } from "../lib/collect-csv.ts";
import { renderPdf } from "../lib/og-render.js";
import { BrowserUnavailable } from "../lib/browser-budget.ts";
import { looksLikePdf, contentDisposition, paperFor } from "../lib/pdf-export.ts";
import { ownerEmail } from "../lib/opens-store.ts";
import { emailSenderFor } from "../lib/email-sender.ts";
import { ACCEPTANCE_ID, LEAD_ID, closingOut, parseClosingChange, receiptFingerprint, storedDrawn } from "../lib/closing.ts";
import { CLOSING_WRITE_LIMITS } from "../lib/closing-limits.ts";
import { closingCounts, deleteAcceptance, deleteAllAcceptances, deleteLead, getAcceptance, listAcceptances, listLeads, type AcceptanceRow } from "../lib/closing-store.ts";
import { receiptFilename, receiptHtml, receiptKey, utcWords } from "../lib/closing-receipt.ts";
import { acceptanceAlertEmail } from "../lib/closing-email.ts";
import { detectSpam } from "../lib/spam.ts";
import { callerOf } from "./pdf.ts";

/**
 * Closing tools, the owner's side (lib/closing.ts has the rules), mounted
 * at /api (routes/api-table.ts):
 *
 *   GET    /api/pages/:id/closing                          settings, plan and counts
 *   PUT    /api/pages/:id/closing                          {accept?, cta?, lead?}: each given replaces that tool, null turns it off
 *   GET    /api/pages/:id/acceptances                      who accepted, with receipt links
 *   GET    /api/pages/:id/acceptances/:acc/receipt         the receipt PDF
 *   DELETE /api/pages/:id/acceptances/:acc                 remove one (and its receipt)
 *   DELETE /api/pages/:id/acceptances                      remove all (reset the signer places)
 *   GET    /api/pages/:id/leads                            who gave name and email, with their opens
 *   GET    /api/pages/:id/leads.csv                        the same as CSV (formula-guarded)
 *   DELETE /api/pages/:id/leads/:lead                      remove one
 *
 * Signed-in owner only (session, CLI sign-in, API key or OAuth): these hold
 * other people's names and emails, so an update token isn't enough.
 * Someone else's page answers 404, like a missing one. Writes from the
 * website's session need the CSRF header (middleware/csrf.ts).
 *
 * Only .ts imports beyond the PDF browser, so tests run it with app.request().
 */
const closing = new Hono<AppBindings>();
type Ctx = Context<AppBindings>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const unavailable = (c: Ctx, event: string, id: string, err: unknown) => {
  console.error({ event, id, error: String(err) });
  return apiError(c, 503, "unavailable", "Could not reach storage. Try again.");
};

/** The signed-in owner's live page, or the response to send. */
async function ownPage(c: Ctx): Promise<{ page: LoadedPage; ownerId: number } | Response> {
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to use closing tools.");
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const page = await pageFor(c, id, "closing");
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id) return apiError(c, 404, "not_found", "Page not found");
  return { page, ownerId: user.id };
}

function settingsOut(c: Ctx, row: PageRow, ent: Awaited<ReturnType<typeof getEntitlements>>, counts: { acceptances: number; leads: number; ctaClicks: number }) {
  const origin = siteOrigin(c.env);
  return {
    id: row.id,
    url: `${origin}/p/${row.id}`,
    closing: closingOut(row.closing),
    plan: { cta: ent.closing.cta, accept: ent.closing.accept, leads: ent.closing.leads },
    counts: { acceptances: counts.acceptances, leads: counts.leads, cta_clicks: counts.ctaClicks },
    // A people-only page already knows who opens it: the lead gate stays off there.
    lead_active: row.closing?.lead != null && row.access !== "people" && ent.closing.leads,
    upgrade_url: ent.plan === "pro" ? null : planLimitError("accept", origin, "closing").upgrade_url,
  };
}

closing.use("/pages/:id/closing", rateLimit(TIERS.closing));
closing.use("/pages/:id/acceptances", rateLimit(TIERS.closing));
closing.use("/pages/:id/acceptances/*", rateLimit(TIERS.closing));
closing.use("/pages/:id/leads", rateLimit(TIERS.closing));
closing.use("/pages/:id/leads.csv", rateLimit(TIERS.closing));
closing.use("/pages/:id/leads/*", rateLimit(TIERS.closing));

closing.get("/pages/:id/closing", async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  try {
    const [ent, counts] = await Promise.all([getEntitlements(c.env, own.ownerId), closingCounts(c.env.DB, own.page.row.id, own.ownerId)]);
    c.header("Cache-Control", "private, no-store");
    return c.json(settingsOut(c, own.page.row, ent, counts));
  } catch (err) {
    return unavailable(c, "closing_read_failed", own.page.row.id, err);
  }
});

closing.put("/pages/:id/closing", requireCsrfHeader, async (c) => {
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const b = json.body;
  if (typeof b !== "object" || b === null || Array.isArray(b)) return apiError(c, 400, "invalid_input", "Send a JSON object with accept, cta or lead");
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  const parsed = parseClosingChange(b as Record<string, unknown>, own.page.row.closing);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: parsed.field });
  const ent = await getEntitlements(c.env, own.ownerId);
  const origin = siteOrigin(c.env);
  const body = b as Record<string, unknown>;
  const turnsOn = (k: "accept" | "lead") => parsed.changed.includes(k) && parsed.next !== null && parsed.next[k] !== null && body[k] !== null && body[k] !== false;
  if (turnsOn("accept") && !ent.closing.accept) {
    const { code, limit, upgrade_url } = planLimitError("accept", origin, "accept");
    return apiError(c, 402, code, "\"Accept\" with a typed signature is part of Pro: viewers accept the page, you get an alert and both sides get a receipt.", { limit, upgrade_url });
  }
  // The book-a-call link goes through the same link screen as anonymous publishes (lib/spam.ts).
  const cta = parsed.next?.cta ?? null;
  if (parsed.changed.includes("cta") && cta !== null && detectSpam(`<a href="${cta.url.replace(/"/g, "%22")}">${cta.label.replace(/</g, "&lt;")}</a>`, null).spam) {
    return apiError(c, 400, "content_rejected", "That link looks like gambling promotion, which aired.sh doesn't host.", { field: "cta.url" });
  }
  if (turnsOn("lead") && !ent.closing.leads) {
    const { code, limit, upgrade_url } = planLimitError("lead_capture", origin, "lead-capture");
    return apiError(c, 402, code, "Asking for name and email before viewing is part of Pro.", { limit, upgrade_url });
  }
  let row: PageRow | null;
  try {
    row = await setPageClosing(c.env.DB, own.page.row.id, parsed.next, Date.now());
  } catch (err) {
    return unavailable(c, "closing_write_failed", own.page.row.id, err);
  }
  if (row === null) return apiError(c, 404, "not_found", "Page not found");
  await refreshCache(c.env.PAGES_KV, row);
  console.log({ event: "closing_set", id: row.id, changed: parsed.changed, accept: row.closing?.accept != null, cta: row.closing?.cta != null, lead: row.closing?.lead != null });
  const counts = await closingCounts(c.env.DB, row.id, own.ownerId).catch(() => ({ acceptances: 0, leads: 0, ctaClicks: 0 }));
  return c.json({ ...settingsOut(c, row, ent, counts), changed: parsed.changed });
});

// --- Acceptances ---------------------------------------------------------------------

function acceptanceOut(c: Ctx, a: AcceptanceRow) {
  const origin = siteOrigin(c.env);
  return {
    id: a.id,
    name: a.name,
    email: a.email,
    signature: a.signature,
    drawn: a.drawn !== null,
    version: a.version,
    ip_key: a.ipKey,
    accepted_at: new Date(a.createdAt).toISOString(),
    receipt_url: `${origin}/api/pages/${encodeURIComponent(a.pageId)}/acceptances/${a.id}/receipt`,
  };
}

closing.get("/pages/:id/acceptances", async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  try {
    const list = await listAcceptances(c.env.DB, own.page.row.id, own.ownerId);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      id: own.page.row.id,
      accept: own.page.row.closing?.accept ?? null,
      acceptances: list.map((a) => acceptanceOut(c, a)),
      note: "Acceptance records, not legal e-signatures: aired didn't check who these people are.",
    });
  } catch (err) {
    return unavailable(c, "acceptances_read_failed", own.page.row.id, err);
  }
});

closing.get("/pages/:id/acceptances/:acc/receipt", async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  const accId = c.req.param("acc") ?? "";
  if (!ACCEPTANCE_ID.test(accId)) return apiError(c, 404, "not_found", "Acceptance not found");
  let acc: AcceptanceRow | null;
  try {
    acc = await getAcceptance(c.env.DB, own.page.row.id, accId);
  } catch (err) {
    return unavailable(c, "acceptance_read_failed", own.page.row.id, err);
  }
  if (acc === null || acc.ownerId !== own.ownerId) return apiError(c, 404, "not_found", "Acceptance not found");
  const made = await receiptResponse(c, own.page.row, acc, await callerOf(c, "free"));
  if (made.ok) return made.response;
  return apiError(c, made.status, made.code, made.error);
});

closing.delete("/pages/:id/acceptances/:acc", requireCsrfHeader, async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  const accId = c.req.param("acc") ?? "";
  if (!ACCEPTANCE_ID.test(accId)) return apiError(c, 404, "not_found", "Acceptance not found");
  try {
    const gone = await deleteAcceptance(c.env.DB, own.page.row.id, own.ownerId, accId);
    if (!gone) return apiError(c, 404, "not_found", "Acceptance not found");
    await c.env.PAGES_BUCKET.delete(receiptKey(own.page.row.id, accId)).catch(() => {});
    return c.json({ id: accId, page_id: own.page.row.id, deleted: true });
  } catch (err) {
    return unavailable(c, "acceptance_delete_failed", own.page.row.id, err);
  }
});

closing.delete("/pages/:id/acceptances", requireCsrfHeader, async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  try {
    const ids = await deleteAllAcceptances(c.env.DB, own.page.row.id, own.ownerId);
    if (ids.length > 0) await c.env.PAGES_BUCKET.delete(ids.map((id) => receiptKey(own.page.row.id, id))).catch(() => {});
    return c.json({ id: own.page.row.id, deleted: ids.length });
  } catch (err) {
    return unavailable(c, "acceptances_reset_failed", own.page.row.id, err);
  }
});

// --- Leads ---------------------------------------------------------------------------

type LeadOut = Awaited<ReturnType<typeof listLeads>>[number];

function leadOut(l: LeadOut) {
  return {
    id: l.id,
    name: l.name,
    email: l.email,
    first_seen_at: new Date(l.createdAt).toISOString(),
    last_seen_at: new Date(l.lastAt).toISOString(),
    visits: l.visits,
    opens: l.opens,
    last_opened_at: l.lastOpenedAt === null ? null : new Date(l.lastOpenedAt).toISOString(),
    total_seconds: l.seconds,
    cta_clicks: l.ctaClicks,
  };
}

/** Leads as CSV: every cell through csvCell, so a name like =HYPERLINK(...) stays text. */
export function leadsCsv(leads: ReturnType<typeof leadOut>[]): string {
  const header = ["name", "email", "first_seen_at", "last_seen_at", "visits", "opens", "last_opened_at", "total_seconds", "cta_clicks"];
  const lines = [header.join(",")];
  for (const l of leads) {
    lines.push([csvCell(l.name), csvCell(l.email), l.first_seen_at, l.last_seen_at, String(l.visits), String(l.opens), l.last_opened_at ?? "", String(l.total_seconds), String(l.cta_clicks)].join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

closing.get("/pages/:id/leads", async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  try {
    const list = await listLeads(c.env.DB, own.page.row.id, own.ownerId);
    c.header("Cache-Control", "private, no-store");
    return c.json({
      id: own.page.row.id,
      lead: own.page.row.closing?.lead ?? null,
      leads: list.map(leadOut),
      csv_url: `${siteOrigin(c.env)}/api/pages/${encodeURIComponent(own.page.row.id)}/leads.csv`,
      note: "Names and emails are what people typed; nothing was verified.",
    });
  } catch (err) {
    return unavailable(c, "leads_read_failed", own.page.row.id, err);
  }
});

closing.get("/pages/:id/leads.csv", async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  try {
    const list = await listLeads(c.env.DB, own.page.row.id, own.ownerId);
    return new Response(leadsCsv(list.map(leadOut)), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": contentDisposition(`leads-${own.page.row.id}.csv`),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    return unavailable(c, "leads_read_failed", own.page.row.id, err);
  }
});

closing.delete("/pages/:id/leads/:lead", requireCsrfHeader, async (c) => {
  const own = await ownPage(c);
  if (own instanceof Response) return own;
  const leadId = c.req.param("lead") ?? "";
  if (!LEAD_ID.test(leadId)) return apiError(c, 404, "not_found", "Lead not found");
  try {
    const gone = await deleteLead(c.env.DB, own.page.row.id, own.ownerId, leadId);
    if (!gone) return apiError(c, 404, "not_found", "Lead not found");
    return c.json({ id: leadId, page_id: own.page.row.id, deleted: true });
  } catch (err) {
    return unavailable(c, "lead_delete_failed", own.page.row.id, err);
  }
});

// --- Receipts and alerts (shared with routes/closing-viewer.ts) ----------------------------

type Unavailable = { status: 429 | 503; code: string; error: string };
const RECEIPT_UNAVAILABLE: Record<BrowserUnavailable["reason"], Unavailable> = {
  budget: { status: 429, code: "pdf_budget", error: "Receipts use the PDF browser, which has used today's time. Try again after 00:00 UTC." },
  busy: { status: 503, code: "pdf_busy", error: "The PDF browser is busy. Try again in a minute." },
  storage: { status: 503, code: "pdf_unavailable", error: "Couldn't make the receipt right now. Try again shortly." },
  no_browser: { status: 503, code: "pdf_unavailable", error: "Receipts aren't available on this server." },
};

/**
 * The receipt PDF for one acceptance: from R2 when it was made before, else
 * printed (within the PDF budget, and RECEIPT renders per caller an hour)
 * and kept. The answer is a download, or what went wrong.
 */
export async function receiptResponse(
  c: Ctx,
  row: PageRow,
  acc: AcceptanceRow,
  caller: { key: string; tier: "viewer" | "free" | "pro" },
): Promise<{ ok: true; response: Response } | { ok: false; status: 404 | 429 | 502 | 503; code: string; error: string }> {
  const filename = receiptFilename(row.title, acc.name);
  const download = (bytes: Uint8Array) =>
    new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": contentDisposition(filename),
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  const key = receiptKey(row.id, acc.id);
  try {
    const hit = await c.env.PAGES_BUCKET.get(key);
    if (hit !== null) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      if (looksLikePdf(bytes)) return { ok: true, response: download(bytes) };
    }
  } catch (err) {
    console.error("receipt cache read failed", { id: row.id, err: String(err) });
  }
  try {
    if (!(await takeDurableSlot(c.env.DB, `receipt:${caller.key}`, CLOSING_WRITE_LIMITS.receiptRenders, Date.now()))) {
      return { ok: false, status: 429, code: "rate_limited", error: "Too many new receipts this hour. Try again later." };
    }
  } catch {
    return { ok: false, status: 503, code: "unavailable", error: "Couldn't make the receipt right now. Try again shortly." };
  }
  const position = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM page_acceptances WHERE page_id = ? AND owner_id = ? AND (created_at < ? OR (created_at = ? AND id <= ?))")
    .bind(row.id, acc.ownerId, acc.createdAt, acc.createdAt, acc.id)
    .first<{ n: number }>()
    .then((r) => r?.n ?? 1)
    .catch(() => 1);
  const html = receiptHtml({
    acceptanceId: acc.id,
    pageTitle: row.title ?? row.id,
    pageUrl: `${siteOrigin(c.env)}/p/${row.id}`,
    name: acc.name,
    email: acc.email,
    signature: acc.signature,
    drawn: storedDrawn(acc.drawn),
    version: acc.version,
    acceptedAt: acc.createdAt,
    ipKey: acc.ipKey,
    statement: acc.statement,
    fingerprint: await receiptFingerprint(c.env.SESSION_SECRET, acc),
    position,
    signers: Math.max(row.closing?.accept?.signers ?? 1, position),
  });
  let bytes: Uint8Array;
  try {
    bytes = await renderPdf(c.env, row.id, html, { kind: "doc", paper: paperFor(c.req.header("CF-IPCountry")), notes: false, footer: false }, caller);
  } catch (err) {
    if (err instanceof BrowserUnavailable) {
      if (err.waitSeconds !== null) c.header("Retry-After", String(err.waitSeconds));
      const u = RECEIPT_UNAVAILABLE[err.reason];
      return { ok: false, status: u.status, code: u.code, error: u.error };
    }
    console.error("receipt render failed", { id: row.id, err: String(err) });
    return { ok: false, status: 502, code: "pdf_failed", error: "The receipt didn't finish. Try again." };
  }
  if (!looksLikePdf(bytes)) return { ok: false, status: 502, code: "pdf_failed", error: "The receipt didn't finish. Try again." };
  await c.env.PAGES_BUCKET.put(key, bytes, { httpMetadata: { contentType: "application/pdf" } }).catch((err: unknown) => console.error("receipt cache write failed", { id: row.id, err: String(err) }));
  console.log({ event: "receipt", id: row.id, acceptance: acc.id, bytes: bytes.byteLength });
  return { ok: true, response: download(bytes) };
}

/**
 * Email the owner that someone accepted, at most acceptAlertsPerDay a day
 * per account. Quietly does nothing without an email channel or address.
 */
export async function sendAcceptanceAlert(c: Ctx, row: PageRow, acc: AcceptanceRow, count: number): Promise<void> {
  const sender = emailSenderFor(c.env);
  if (sender === null) return;
  const ent = await getEntitlements(c.env, acc.ownerId);
  if (ent.closing.acceptAlertsPerDay <= 0) return;
  if (!(await takeDurableSlot(c.env.DB, `accept-alerts:${acc.ownerId}`, { limit: ent.closing.acceptAlertsPerDay, windowSeconds: 86_400 }, Date.now()))) return;
  const to = await ownerEmail(c.env.DB, acc.ownerId);
  if (to === null) return;
  const origin = siteOrigin(c.env);
  await sender.send(
    acceptanceAlertEmail({
      to,
      pageTitle: row.title ?? row.id,
      pageUrl: `${origin}/p/${row.id}`,
      dashboardUrl: `${origin}/dashboard#page/${row.id}/closing`,
      name: acc.name,
      email: acc.email,
      acceptedAt: utcWords(acc.createdAt),
      count,
      signers: row.closing?.accept?.signers ?? 1,
    }),
  );
  console.log({ event: "acceptance_alert", id: row.id, via: sender.kind });
}

export { closing };
