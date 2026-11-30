import { Hono, type Context } from "hono";
import type { AppBindings, Env } from "../types.js";
import { parseMetadata } from "@aired/core";
import { siteOrigin } from "../lib/origin.ts";
import { pagesOriginConfig } from "../lib/pages-origin.ts";
import { getEntitlements } from "../lib/entitlements.js";
import { activeDomainForHost, isPageId, normalizePath, ownZones, pageForPath } from "../lib/custom-domains.ts";
import { plainNotFound, servePage } from "./viewer.js";

/**
 * Requests that arrive on an owner's custom domain (lib/custom-domains.ts).
 * index.ts sends every request whose host isn't aired's own here, before
 * any of the site's middleware, so on a custom domain:
 *
 *   - only pages are served: GET (and HEAD) of /, /<path> and /<page-id>.
 *     No API, dashboard, sign-in, assets or anything else: plain 404.
 *   - no cookie is ever read or set, and no credential accepted: Cookie and
 *     Authorization are stripped from the request, Set-Cookie from the
 *     response. A page with a PIN or a list of people sends its visitor to
 *     the gate on aired.sh (routes/viewer.ts).
 *   - the host only selects which active domain to look up. It grants
 *     nothing: a domain serves only after Cloudflare verified it and its
 *     TXT record matched, and only its own account's pages.
 *   - pages get the same headers as on aired.sh (CSP sandbox and all), from
 *     the same code (routes/viewer.ts servePage).
 *
 * An unknown host, or one not live yet, gets a plain 404.
 */

/** The host aired's own site answers on, and hosts that are always aired's: dev and preview deploys. */
export function isSiteHost(host: string, env: { SITE_ORIGIN?: string }): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h === new URL(siteOrigin(env)).hostname) return true;
  if (h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h.endsWith(".localhost")) return true;
  // `wrangler deploy` previews and the workers_dev URL.
  return h.endsWith(".workers.dev");
}

/** The custom host a request is for, or null when it's for aired's own site. */
export function customHostOf(req: Request, env: { SITE_ORIGIN?: string }): string | null {
  const host = new URL(req.url).hostname.toLowerCase().replace(/\.$/, "");
  return isSiteHost(host, env) ? null : host;
}

const app = new Hono<AppBindings>();
type C = Context<AppBindings>;

app.use("*", async (c, next) => {
  c.set("user", null);
  c.set("via", null);
  c.set("jti", null);
  c.set("authTime", null);
  c.set("apiKeyId", null);
  c.set("requestId", c.req.header("cf-ray") ?? crypto.randomUUID());
  await next();
  // Never a cookie on a custom domain, whatever any code path below added.
  c.res.headers.delete("Set-Cookie");
});

async function serve(c: C, segment: string | null): Promise<Response> {
  const host = new URL(c.req.url).hostname.toLowerCase().replace(/\.$/, "");
  // aired's own zones are never anyone's domain (lib/custom-domains.ts refuses them too).
  const pages = pagesOriginConfig(c.env);
  if (ownZones(new URL(siteOrigin(c.env)).host, pages === null ? [] : [pages.host]).some((z) => host === z || host.endsWith(`.${z}`))) return plainNotFound();
  let domain;
  try {
    domain = await activeDomainForHost(c.env.DB, host);
  } catch (err) {
    console.error("custom domain lookup failed", { err: String(err) });
    return new Response("Temporarily unavailable", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "30" } });
  }
  if (domain === null || domain.userId === null) return plainNotFound();
  const ownerId = domain.userId;
  // The plan that pays for it: a lapsed Pro stops serving (the domain is kept for when it comes back).
  const ent = await getEntitlements(c.env, ownerId).catch(() => null);
  if (ent === null || ent.customDomains < 1) return plainNotFound();

  let pageId: string | null = null;
  if (segment === null) pageId = domain.defaultPageId;
  else {
    const path = normalizePath(segment);
    if (path !== null) pageId = await pageForPath(c.env.DB, domain.id, path);
    if (pageId === null && isPageId(segment)) pageId = segment;
  }
  if (pageId === null) return plainNotFound();

  // Only the domain owner's own pages, whatever a stale path still says.
  const raw = await c.env.PAGES_KV.get(`page:${pageId}`);
  const meta = raw === null ? null : parseMetadata(raw);
  if (meta === null || meta.ownerId !== ownerId) return plainNotFound();
  return servePage(c, false, pageId, host);
}

app.on(["GET", "HEAD"], "/", (c) => serve(c, null));
app.on(["GET", "HEAD"], "/:segment", (c) => serve(c, c.req.param("segment")));
app.on(["GET", "HEAD"], "/:segment/", (c) => serve(c, c.req.param("segment")));
app.all("*", (c) => (c.req.method === "GET" || c.req.method === "HEAD" ? plainNotFound() : new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" } })));

/** Serve a request for a custom host: credentials stripped, then the page router above. */
export function serveCustomHost(req: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" } });
  }
  const headers = new Headers(req.headers);
  headers.delete("Cookie");
  headers.delete("Authorization");
  headers.delete("aired-Session");
  headers.delete("X-Admin-Token");
  return app.fetch(new Request(req.url, { method: req.method, headers }), env, ctx);
}
