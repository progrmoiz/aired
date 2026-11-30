import { Hono } from "hono";
import { parseMetadata } from "@aired/core";
import type { AppBindings } from "../types.js";
import { BACKFILL_MAX_LIMIT, backfillBatch } from "../lib/pages-backfill.ts";
import { log } from "../lib/log.js";
import { FEEDBACK_KINDS, listFeedback } from "../lib/feedback.ts";
import { analyticsConfig, runQuery } from "../lib/analytics.ts";
import { siteEventQuery } from "../lib/site-event.ts";
import { publishSourceQuery } from "../lib/publish-source.ts";
import { deletePage, loadPage, pageLeftovers, removeLeftovers } from "../lib/page-write.ts";
import { getPageRow, markPageDeleted } from "../lib/pages-store.ts";
import { loadFunnel, parseFunnelDays } from "../lib/upgrade-prompts.ts";
import { countWaitlist } from "../lib/team-waitlist.ts";
import { FOUNDING_CAP, foundingCoupon, foundingOn, foundingTaken } from "../lib/founding.ts";
import { reviewEntry, reviewQueue } from "../lib/gallery.ts";
import { holderOf, normalizeHostname, removeDomain, suspendDomain } from "../lib/custom-domains.ts";
import { saasConfig } from "../lib/cf-saas.ts";
import { setWorkspacePlan } from "../lib/workspace-store.ts";

/**
 * Operator-only endpoints. Off unless the ADMIN_TOKEN secret is set
 * (`wrangler secret put ADMIN_TOKEN`), and every request must carry it in
 * X-Admin-Token. Anything else gets the same 404 as an unknown path. Delete
 * the secret when the job is done.
 */
const admin = new Hono<AppBindings>();

async function sameSecret(given: string, secret: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(secret)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

admin.use("*", async (c, next): Promise<Response | void> => {
  const secret = c.env.ADMIN_TOKEN;
  const given = c.req.header("X-Admin-Token");
  if (!secret || secret.length < 32 || given === undefined || !(await sameSecret(given, secret))) {
    return c.json({ error: "Not found" }, 404);
  }
  await next();
});

// POST /api/admin/pages-backfill — one batch of the KV → D1 pages backfill
// (lib/pages-backfill.ts). Body: { cursor?, limit?, apply? }. A dry run
// unless apply is true. Driven by scripts/pages-backfill.ts.
admin.post("/pages-backfill", async (c) => {
  let body: { cursor?: unknown; limit?: unknown; apply?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    // empty body: first batch, default size, dry run
  }
  const cursor = typeof body.cursor === "string" && body.cursor.length > 0 ? body.cursor : null;
  const limit = typeof body.limit === "number" && body.limit > 0 ? Math.min(body.limit, BACKFILL_MAX_LIMIT) : 200;
  const dryRun = body.apply !== true;
  const report = await backfillBatch(
    {
      db: c.env.DB,
      kvList: async (from, n) => {
        const res = await c.env.PAGES_KV.list({ prefix: "page:", limit: n, ...(from ? { cursor: from } : {}) });
        return { keys: res.keys.map((k) => k.name), cursor: res.list_complete ? null : res.cursor };
      },
      kvGetMany: (keys) => c.env.PAGES_KV.get(keys),
      parse: parseMetadata,
    },
    { cursor, limit, dryRun, now: Date.now() },
  );
  log("info", "pages_backfill_batch", { dryRun, ...report.counts, done: report.cursor === null }, c.get("requestId"));
  return c.json(report);
});

// GET /api/admin/feedback — agent feedback, newest first (lib/feedback.ts).
// ?limit= (default 50, at most 200), ?before=<created_at ms> for the next
// page, ?kind=bug|friction|idea. scripts/feedback.mjs reads the same table
// without the token, through wrangler.
admin.get("/feedback", async (c) => {
  const rawLimit = Number(c.req.query("limit") ?? 50);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
  const before = Number(c.req.query("before"));
  const kind = c.req.query("kind");
  if (kind !== undefined && !(FEEDBACK_KINDS as readonly string[]).includes(kind)) return c.json({ error: "Unknown kind" }, 400);
  const rows = await listFeedback(c.env.DB, {
    limit,
    ...(Number.isFinite(before) && before > 0 ? { before } : {}),
    ...(kind !== undefined ? { kind } : {}),
  });
  return c.json({
    feedback: rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() })),
    next_before: rows.length === limit ? rows[rows.length - 1]!.created_at : null,
  });
});

// GET /api/admin/site-events — agent menu clicks per page and item
// (lib/site-event.ts) over ?days= (1 to 90, default 30).
admin.get("/site-events", async (c) => {
  const raw = Number(c.req.query("days") ?? 30);
  const days = Number.isInteger(raw) && raw >= 1 && raw <= 90 ? raw : 30;
  const config = analyticsConfig(c.env);
  if (config === null) return c.json({ error: "Analytics isn't set up: CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN" }, 503);
  const rows = await runQuery((url, init) => fetch(url, init), config, siteEventQuery(days));
  return c.json({ days, clicks: rows.map((r) => ({ page: String(r.page ?? ""), item: String(r.item ?? ""), clicks: Number(r.clicks ?? 0) })) });
});

// GET /api/admin/publish-sources — publishes and updates per day, source,
// OS family, kind and signed in (lib/publish-source.ts) over ?days= (1 to
// 90, default 14).
admin.get("/publish-sources", async (c) => {
  const raw = Number(c.req.query("days") ?? 14);
  const days = Number.isInteger(raw) && raw >= 1 && raw <= 90 ? raw : 14;
  const config = analyticsConfig(c.env);
  if (config === null) return c.json({ error: "Analytics isn't set up: CF_ACCOUNT_ID and CF_ANALYTICS_TOKEN" }, 503);
  const rows = await runQuery((url, init) => fetch(url, init), config, publishSourceQuery(days));
  return c.json({
    days,
    rows: rows.map((r) => ({
      day: String(r.day ?? ""),
      source: String(r.source ?? ""),
      os: String(r.os ?? ""),
      kind: String(r.kind ?? ""),
      signed_in: r.signed_in === "yes",
      publishes: Number(r.publishes ?? 0),
    })),
  });
});

// POST /api/admin/workspaces/:id/plan {plan: "team"|"business"|"pending"|"lapsed", extra_seats?, addons?: ["sso","scim"]}
// — the operator turns a waitlist pilot's Team plan on or off by hand until
// Team checkout exists. Members can't reach this (ADMIN_TOKEN only).
admin.post("/workspaces/:id/plan", async (c) => {
  const id = Number(c.req.param("id"));
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const plan = body.plan;
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: "No such workspace" }, 404);
  if (plan !== "team" && plan !== "business" && plan !== "pending" && plan !== "lapsed") return c.json({ error: 'plan must be "team", "business", "pending" or "lapsed"' }, 400);
  const seats = body.extra_seats;
  if (seats !== undefined && (typeof seats !== "number" || !Number.isInteger(seats) || seats < 0 || seats > 1000)) return c.json({ error: "extra_seats must be 0 to 1000" }, 400);
  const addons = body.addons;
  if (addons !== undefined && (!Array.isArray(addons) || !addons.every((a) => a === "sso" || a === "scim"))) return c.json({ error: 'addons must be a list of "sso" and "scim"' }, 400);
  const ok = await setWorkspacePlan(c.env.DB, id, { plan, ...(seats !== undefined ? { extraSeats: seats } : {}), ...(addons !== undefined ? { addons: addons as Array<"sso" | "scim"> } : {}) }, "admin", Date.now());
  if (!ok) return c.json({ error: "No such workspace" }, 404);
  log("info", "admin_workspace_plan", { workspaceId: id, plan });
  return c.json({ ok: true, plan });
});

// POST /api/admin/pages/:id/takedown — remove a page the operator holds no
// token for (a leftover test page, abuse). Body: { reason } (1 to 500
// characters, said in the log). Deletes it the way its owner's delete does
// (lib/page-write.ts deletePage: the row marked deleted, then its HTML,
// cache record, screenshots and exports, versions, data, comments and the
// rest), clears its abuse reports, logs admin_page_takedown and keeps a
// record under takedown:<id> for a year.
// 200 when it's all gone. 202 with content_removed: false when the row is
// deleted but the HTML or KV record (which the viewer serves from) couldn't
// be removed yet: call again. A page that isn't live but still has those
// (that case, or an expired page the sweep hasn't reached) has them removed.
// 404 when there's nothing left at all.
const TAKEDOWN_RECORD_SECONDS = 365 * 24 * 60 * 60;

type TakedownRecord = {
  id: string;
  reason: string;
  at: string;
  ownerId: number | null;
  title: string | null;
  contentRemoved: boolean;
  leftovers: boolean;
  retries: Array<{ at: string; reason: string; contentRemoved: boolean }>;
};

/** A stored takedown:<id> record, or null when there's none or it isn't one. */
function parseTakedownRecord(raw: string | null): TakedownRecord | null {
  if (raw === null) return null;
  try {
    const r = JSON.parse(raw) as Partial<TakedownRecord>;
    if (typeof r !== "object" || r === null || typeof r.reason !== "string" || typeof r.at !== "string") return null;
    return {
      id: String(r.id ?? ""),
      reason: r.reason,
      at: r.at,
      ownerId: typeof r.ownerId === "number" ? r.ownerId : null,
      title: typeof r.title === "string" ? r.title : null,
      contentRemoved: r.contentRemoved === true,
      leftovers: r.leftovers === true,
      retries: Array.isArray(r.retries) ? r.retries : [],
    };
  } catch {
    return null;
  }
}
const PAGE_ID = /^[A-Za-z0-9]{6,32}$/;

admin.post("/pages/:id/takedown", async (c) => {
  const id = c.req.param("id");
  if (!PAGE_ID.test(id)) return c.json({ error: "Not a page id" }, 400);
  let body: { reason?: unknown } = {};
  try {
    body = ((await c.req.json()) as typeof body | null) ?? {};
  } catch {
    // no body: no reason, refused below
  }
  // eslint-disable-next-line no-control-regex
  const reason = typeof body.reason === "string" ? body.reason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
  if (reason.length === 0 || reason.length > 500) return c.json({ error: "Say why in reason (1 to 500 characters)" }, 400);
  const requestId = c.get("requestId");

  let page: Awaited<ReturnType<typeof loadPage>>;
  try {
    page = await loadPage(c.env, id);
  } catch (err) {
    log("error", "admin_page_takedown_failed", { id, stage: "load", error: String(err) }, requestId);
    return c.json({ error: "Could not read the page. Try again." }, 503);
  }

  let ownerId: number | null = null;
  let title: string | null = null;
  let contentRemoved: boolean;
  let leftovers = false;
  if (page !== null) {
    ({ ownerId, title } = page.row);
    try {
      ({ contentRemoved } = await deletePage(c.env, page, (work) => c.executionCtx.waitUntil(work)));
    } catch (err) {
      log("error", "admin_page_takedown_failed", { id, stage: "delete", error: String(err) }, requestId);
      return c.json({ error: "Could not delete the page. Try again." }, 503);
    }
  } else {
    // Not live: an expired page's row is marked deleted too, so it can't be
    // restored or claimed back in its 30-day window (lib/free-limits.ts);
    // then what the viewer could still serve is removed.
    let rowMarked = false;
    try {
      const gone = await getPageRow(c.env.DB, id);
      if (gone !== null && gone.deletedAt === null) {
        ({ ownerId, title } = gone);
        await markPageDeleted(c.env.DB, id, Date.now());
        rowMarked = true;
      }
      leftovers = await pageLeftovers(c.env, id);
    } catch (err) {
      log("error", "admin_page_takedown_failed", { id, stage: "leftovers", error: String(err) }, requestId);
      return c.json({ error: "Could not read the page. Try again." }, 503);
    }
    if (!leftovers && !rowMarked) return c.json({ error: "No page with that id" }, 404);
    try {
      await removeLeftovers(c.env, id);
      contentRemoved = true;
    } catch (err) {
      log("error", "admin_page_takedown_failed", { id, stage: "leftovers", error: String(err) }, requestId);
      contentRemoved = false;
    }
  }

  const at = new Date().toISOString();
  let reports = 0;
  try {
    // Its abuse reports (routes/report.ts) are dealt with, every page of the listing.
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const listed = await c.env.PAGES_KV.list({ prefix: `report:${id}:`, ...(cursor !== undefined ? { cursor } : {}) });
      await Promise.all(listed.keys.map((k) => c.env.PAGES_KV.delete(k.name)));
      reports += listed.keys.length;
      if (listed.list_complete) break;
      cursor = listed.cursor;
    }
    // A retry (after a 202) keeps the first takedown's owner, title, reason
    // and time, which only that call could read from the live page, and adds
    // itself to `retries`.
    const earlier = parseTakedownRecord(await c.env.PAGES_KV.get(`takedown:${id}`));
    if (earlier !== null) {
      ownerId = earlier.ownerId;
      title = earlier.title;
    }
    const record: TakedownRecord = earlier === null
      ? { id, reason, at, ownerId, title, contentRemoved, leftovers, retries: [] }
      : { ...earlier, contentRemoved, retries: [...earlier.retries, { at, reason, contentRemoved }].slice(-20) };
    await c.env.PAGES_KV.put(`takedown:${id}`, JSON.stringify(record), { expirationTtl: TAKEDOWN_RECORD_SECONDS });
  } catch (err) {
    // The page is gone (or going); only the bookkeeping failed. The log line below still says what happened.
    log("warn", "admin_page_takedown_record_failed", { id, error: String(err) }, requestId);
  }
  log("warn", "admin_page_takedown", { id, reason, ownerId, title, reports, contentRemoved, leftovers }, requestId);
  return c.json(
    {
      ok: contentRemoved,
      id, reason, owner_id: ownerId, title, reports_cleared: reports, at,
      content_removed: contentRemoved,
      ...(contentRemoved ? {} : { error: "The page is deleted, but its HTML or cache record is still there. Call again to finish." }),
    },
    contentRemoved ? 200 : 202,
  );
});

// GET /api/admin/upgrade-funnel — upgrade prompts per place over ?days= (1 to
// 90, default 14): shown → clicked → checkout → paid, plus dismissed and
// alert opt-ins, totals and one row per day (lib/upgrade-prompts.ts).
// docs/growth/upgrade-funnel.md says how to read it.
admin.get("/upgrade-funnel", async (c) => {
  const days = parseFunnelDays(c.req.query("days"));
  if (days === null) return c.json({ error: "days must be a whole number from 1 to 90" }, 400);
  return c.json(await loadFunnel(c.env.DB, days, Date.now()));
});

// GET /api/admin/team-waitlist — how many asked for Team (lib/team-waitlist.ts):
// totals, distinct company domains, signed in, last 7 days and per day. Counts
// only, never an address. Pass mark for the 1–14 Dec test: 5+ teams.
admin.get("/team-waitlist", async (c) => c.json(await countWaitlist(c.env.DB, Date.now())));

// GET /api/admin/founding — Founding Pro (lib/founding.ts): whether it's on,
// and places claimed, held and left.
admin.get("/founding", async (c) => {
  const now = Date.now();
  const claimed = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM founding_pro WHERE claimed_at IS NOT NULL").first<{ n: number }>();
  const taken = await foundingTaken(c.env.DB, now);
  return c.json({
    on: foundingOn(c.env, now),
    coupon_set: foundingCoupon(c.env) !== null,
    cap: FOUNDING_CAP,
    claimed: Number(claimed?.n ?? 0),
    held: taken - Number(claimed?.n ?? 0),
    left: Math.max(0, FOUNDING_CAP - taken),
  });
});

// GET /api/admin/gallery?show=reported|hidden — the gallery's review queue
// (lib/gallery.ts): pages with reports since their last review (default), or
// hidden ones. POST /api/admin/gallery/:id {hide: true|false} hides a page
// from the gallery, or keeps it listed (marked reviewed: it skips the wait and
// older reports stop counting). Neither touches the page itself; use
// takedown above for that.
admin.get("/gallery", async (c) => {
  const show = c.req.query("show") ?? "reported";
  if (show !== "reported" && show !== "hidden") return c.json({ error: "show must be reported or hidden" }, 400);
  return c.json({ pages: await reviewQueue(c.env.DB, show) });
});

admin.post("/gallery/:id", async (c) => {
  let body: { hide?: unknown } = {};
  try {
    body = (await c.req.json()) ?? {};
  } catch {
    return c.json({ error: "Send {\"hide\": true} or {\"hide\": false}" }, 400);
  }
  if (typeof body.hide !== "boolean") return c.json({ error: "Send {\"hide\": true} or {\"hide\": false}" }, 400);
  const entry = await reviewEntry(c.env.DB, c.req.param("id") ?? "", body.hide, Date.now());
  if (entry === null) return c.json({ error: "That page was never in the gallery" }, 404);
  log("warn", "admin_gallery_review", { id: entry.pageId, hide: body.hide }, c.get("requestId"));
  return c.json({ ok: true, entry });
});

// POST /api/admin/domains/:hostname/suspend — stop a custom domain for abuse
// (lib/custom-domains.ts suspendDomain). Body: { reason }. It stops serving at
// once and leaves Cloudflare; the row keeps the hostname, so its account can't
// remove and re-add it. DELETE /api/admin/domains/:hostname frees it for good.
admin.post("/domains/:hostname/suspend", async (c) => {
  const n = normalizeHostname(c.req.param("hostname"));
  if (!n.ok) return c.json({ error: "Not a hostname" }, 400);
  let body: { reason?: unknown } = {};
  try {
    body = ((await c.req.json()) as typeof body | null) ?? {};
  } catch {
    // no body
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 3) return c.json({ error: "Say why in reason" }, 400);
  const row = await holderOf(c.env.DB, n.hostname);
  if (row === null) return c.json({ error: "No account holds that domain" }, 404);
  const r = await suspendDomain(c.env.DB, saasConfig(c.env), row, reason, Date.now());
  log("warn", "custom_domain_suspended", { hostname: n.hostname, owner: row.userId, cloudflare: r.cloudflare }, c.get("requestId"));
  return c.json({ hostname: n.hostname, suspended: true, owner: row.userId, cloudflare_removed: r.cloudflare });
});

admin.delete("/domains/:hostname", async (c) => {
  const n = normalizeHostname(c.req.param("hostname"));
  if (!n.ok) return c.json({ error: "Not a hostname" }, 400);
  const row = await holderOf(c.env.DB, n.hostname);
  if (row === null) return c.json({ error: "No account holds that domain" }, 404);
  const finished = await removeDomain(c.env.DB, saasConfig(c.env), row);
  log("warn", "custom_domain_removed_by_operator", { hostname: n.hostname, owner: row.userId, finished }, c.get("requestId"));
  return c.json({ hostname: n.hostname, removed: true, finished });
});

export { admin };
