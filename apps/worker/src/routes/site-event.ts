import { Hono } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { parseSiteEvent, siteEventPoint } from "../lib/site-event.ts";
import { countSite, visitSource } from "../lib/site-counts.ts";
import { visitPage } from "../lib/site-visit.ts";
import { siteOrigin } from "../lib/origin.ts";

const siteEvent = new Hono<AppBindings>();

// POST /api/site-event — count one click on a guide's agent menu
// (lib/site-event.ts). Body: { page, item }. Answers 204 with no body.
siteEvent.post("/site-event", rateLimit(TIERS.site_event), async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 400, "bad_request", "Invalid JSON body");
  }
  const parsed = parseSiteEvent(body);
  if (!parsed.ok) return apiError(c, 400, "bad_request", parsed.error);
  try {
    c.env.SITE_EVENTS?.writeDataPoint(siteEventPoint(parsed.page, parsed.item, Date.now()));
  } catch (err) {
    console.error("site event write failed", { err: String(err) });
  }
  return c.body(null, 204);
});

// POST /api/site-visit — count one arrival on a page of the site
// (lib/site-visit.ts). Body: { page, from?, utm?, ref? }. Answers 204 with no
// body, also when it isn't counted (a post from another website).
siteEvent.post("/site-visit", rateLimit(TIERS.site_visit), async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 400, "bad_request", "Invalid JSON body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "bad_request", "Body must be a JSON object");
  const site = siteOrigin(c.env);
  if (c.req.header("Origin") !== site) return c.body(null, 204);
  const v = body as Record<string, unknown>;
  try {
    await countSite(c.env.DB, { step: "visit", page: visitPage(v.page), source: await visitSource(c.env.DB, v, new URL(site).hostname) }, Date.now());
  } catch (err) {
    console.error("site visit count failed", { err: String(err) });
  }
  return c.body(null, 204);
});

export { siteEvent };
