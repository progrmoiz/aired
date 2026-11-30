import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { getEntitlements, planLimitError } from "../lib/entitlements.js";
import { saasConfig, DEFAULT_CNAME_TARGET } from "../lib/cf-saas.ts";
import { pagesOriginConfig } from "../lib/pages-origin.ts";
import {
  CHECK_MIN_MS,
  MAX_PATHS,
  PENDING_DAYS,
  addDomain,
  checkHostname,
  domainOut,
  getDomain,
  isPageId,
  listDomains,
  normalizeHostname,
  normalizePath,
  ownsLivePage,
  pathsFor,
  refreshDomain,
  removeDomain,
  removalBusy,
  removePath,
  setDefaultPage,
  setPath,
  type DomainRow,
} from "../lib/custom-domains.ts";

/**
 * Custom domains (lib/custom-domains.ts): a Pro account serves its pages at
 * its own subdomain. The pages themselves are served by routes/custom-host.ts.
 *
 *   GET    /api/domains                          the account's domains, its limit and whether the feature is on
 *   POST   /api/domains                          {hostname} adds one: answers the DNS records to create
 *   GET    /api/domains/:hostname                one domain, checked with Cloudflare again if it isn't live yet
 *   PATCH  /api/domains/:hostname                {default_page_id} the page at the domain's root (null: none)
 *   DELETE /api/domains/:hostname                stops serving at once and removes it at Cloudflare
 *   PUT    /api/domains/:hostname/paths/:path    {page_id} shows that page at https://<hostname>/<path>
 *   DELETE /api/domains/:hostname/paths/:path
 *
 * Signed in, any credential; a domain is always the caller's own. Adding
 * one, and mapping pages, needs a plan with custom domains (Pro: one).
 * Off (503 custom_domains_unavailable) until the Cloudflare secrets are set.
 */
const domains = new Hono<AppBindings>();
type C = Context<AppBindings>;

const signIn = (c: C) => apiError(c, 401, "unauthorized", "Sign in to use custom domains: they belong to an aired account.");
const unavailable = (c: C) =>
  apiError(c, 503, "custom_domains_unavailable", "Custom domains aren't switched on for this aired server yet.");
const notFound = (c: C) => apiError(c, 404, "not_found", "No such domain on your account.");
const storeDown = (c: C) => apiError(c, 503, "unavailable", "Could not reach the domain store. Please try again.");

const siteHost = (c: C) => new URL(siteOrigin(c.env)).host;
/** The pages origin's host (lib/pages-origin.ts), never anyone's custom domain. */
const pagesHosts = (c: C) => { const p = pagesOriginConfig(c.env); return p === null ? [] : [p.host]; };
const limitFor = async (c: C, uid: number) => (await getEntitlements(c.env, uid)).customDomains;
const needsPlan = (c: C) =>
  c.json({ ...planLimitError("custom_domains", siteOrigin(c.env), "custom-domains"), message: "Custom domains need Pro. Pro connects one domain." }, 402);

async function readJson(c: C): Promise<Record<string, unknown> | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Send a JSON object.", { field: "body" });
  return body as Record<string, unknown>;
}

/** The caller's domain named in the path, or the answer to send instead. */
async function ownDomain(c: C, uid: number): Promise<DomainRow | Response> {
  const n = normalizeHostname(c.req.param("hostname") ?? "");
  if (!n.ok) return notFound(c);
  try {
    return (await getDomain(c.env.DB, uid, n.hostname)) ?? notFound(c);
  } catch (err) {
    console.error("custom domain read failed", err);
    return storeDown(c);
  }
}

async function full(c: C, d: DomainRow) {
  return domainOut(d, await pathsFor(c.env.DB, d.id));
}

domains.get("/domains", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  const cfg = saasConfig(c.env);
  try {
    const [rows, limit] = await Promise.all([listDomains(c.env.DB, user.id), limitFor(c, user.id)]);
    return c.json({
      enabled: cfg !== null,
      limit,
      cname_target: cfg?.cnameTarget ?? DEFAULT_CNAME_TARGET,
      domains: await Promise.all(rows.map((d) => full(c, d))),
    });
  } catch (err) {
    console.error("custom domains list failed", err);
    return storeDown(c);
  }
});

domains.post("/domains", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  const body = await readJson(c);
  if (body instanceof Response) return body;
  const check = await checkHostname(body["hostname"], siteHost(c), pagesHosts(c));
  if (!check.ok) return apiError(c, 400, "invalid_hostname", check.reason, { field: "hostname" });
  const limit = await limitFor(c, user.id);
  if (limit < 1) return needsPlan(c);
  const cfg = saasConfig(c.env);
  if (cfg === null) return unavailable(c);
  let result: Awaited<ReturnType<typeof addDomain>>;
  try {
    result = await addDomain(c.env.DB, cfg, user.id, check.hostname, limit, Date.now());
  } catch (err) {
    console.error("custom domain add failed", err);
    return storeDown(c);
  }
  if (!result.ok) {
    switch (result.reason) {
      case "limit":
        return apiError(c, 409, "limit_reached", `Your plan connects ${limit} custom domain${limit === 1 ? "" : "s"}. Remove one first.`, { limit });
      case "yours":
        return apiError(c, 409, "domain_exists", "That domain is already on your account.");
      case "removing":
        return apiError(c, 409, "domain_busy", "That domain is still being removed. Try again in a few minutes.");
      case "taken":
        // Says nothing about who holds it.
        return apiError(c, 409, "domain_taken", "That domain is already connected to aired. If it's yours, remove it from the other account first.");
      default:
        return apiError(c, 409, "domain_busy", "Too many accounts are trying to add that domain right now. Try again in a few days.");
    }
  }
  return c.json(
    {
      ...(await full(c, result.domain)),
      next: `Add the DNS records shown, then check with GET /api/domains/${result.domain.hostname}. A domain whose TXT record isn't found within ${PENDING_DAYS} days is removed.`,
    },
    201,
  );
});

domains.get("/domains/:hostname", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  let d = await ownDomain(c, user.id);
  if (d instanceof Response) return d;
  const cfg = saasConfig(c.env);
  const now = Date.now();
  // Not live yet, or the dashboard asking again: check DNS and Cloudflare, at most every few seconds.
  if (cfg !== null && d.status !== "active" && d.status !== "suspended" && (d.checkedAt === null || now - d.checkedAt >= CHECK_MIN_MS)) {
    try {
      d = await refreshDomain(c.env.DB, cfg, d, now);
    } catch (err) {
      console.error("custom domain check failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }
  return c.json(await full(c, d));
});

domains.patch("/domains/:hostname", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  const d = await ownDomain(c, user.id);
  if (d instanceof Response) return d;
  const body = await readJson(c);
  if (body instanceof Response) return body;
  if (!("default_page_id" in body)) return apiError(c, 400, "invalid_input", "Send default_page_id: a page id, or null for none.", { field: "default_page_id" });
  const pageId = body["default_page_id"];
  if (pageId !== null) {
    if ((await limitFor(c, user.id)) < 1) return needsPlan(c);
    if (!isPageId(pageId) || !(await ownsLivePage(c.env.DB, user.id, pageId, Date.now()))) {
      return apiError(c, 400, "invalid_input", "default_page_id must be one of your live pages.", { field: "default_page_id" });
    }
  }
  await setDefaultPage(c.env.DB, d.id, pageId as string | null);
  return c.json(await full(c, { ...d, defaultPageId: pageId as string | null }));
});

domains.delete("/domains/:hostname", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  const d = await ownDomain(c, user.id);
  if (d instanceof Response) return d;
  if (d.status === "suspended") return apiError(c, 409, "domain_suspended", "aired suspended this domain. Contact support to remove it.");
  // Just proved and being added at Cloudflare: removing it now could leave Cloudflare's copy behind.
  if (removalBusy(d, Date.now())) return apiError(c, 409, "domain_busy", "That domain is being set up right now. Try again in a minute.");
  const removed = await removeDomain(c.env.DB, saasConfig(c.env), d);
  return c.json({ hostname: d.hostname, removed: true, finished: removed, ...(removed ? {} : { note: "It stopped serving now; Cloudflare's copy is deleted within a few minutes." }) });
});

domains.put("/domains/:hostname/paths/:path", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  const d = await ownDomain(c, user.id);
  if (d instanceof Response) return d;
  const path = normalizePath(c.req.param("path"));
  if (path === null) return apiError(c, 400, "invalid_input", "A path is 1 to 64 lowercase letters, digits and dashes, like q4-report.", { field: "path" });
  const body = await readJson(c);
  if (body instanceof Response) return body;
  if ((await limitFor(c, user.id)) < 1) return needsPlan(c);
  const pageId = body["page_id"];
  if (!isPageId(pageId) || !(await ownsLivePage(c.env.DB, user.id, pageId, Date.now()))) {
    return apiError(c, 400, "invalid_input", "page_id must be one of your live pages.", { field: "page_id" });
  }
  if (!(await setPath(c.env.DB, d.id, path, pageId, Date.now()))) {
    return apiError(c, 409, "limit_reached", `A domain maps at most ${MAX_PATHS} paths.`, { limit: MAX_PATHS });
  }
  return c.json({ hostname: d.hostname, path, page_id: pageId, url: `https://${d.hostname}/${path}`, live: d.status === "active" });
});

domains.delete("/domains/:hostname/paths/:path", rateLimit(TIERS.domains), async (c) => {
  const user = c.get("user");
  if (!user) return signIn(c);
  const d = await ownDomain(c, user.id);
  if (d instanceof Response) return d;
  const path = normalizePath(c.req.param("path"));
  if (path === null || !(await removePath(c.env.DB, d.id, path))) return apiError(c, 404, "not_found", "That path isn't mapped on this domain.");
  return c.json({ hostname: d.hostname, path, removed: true });
});

export { domains };
