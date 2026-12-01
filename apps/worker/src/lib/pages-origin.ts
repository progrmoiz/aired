/**
 * Pages on their own registrable domain (e.g. https://aired.page), apart
 * from aired.sh, so a page can never share a site, cookies or a parent
 * domain with the dashboard and the API. Off until the owner buys the
 * domain and sets PAGES_ORIGIN (docs/plan/pages-domain-setup.md).
 *
 * When on:
 *   - aired.sh/p/<id> and /embed/<id> (GET/HEAD) redirect to the same path
 *     on PAGES_ORIGIN (302 until PAGES_REDIRECT_PERMANENT=1, then 301), so
 *     every link ever shared keeps working.
 *   - PAGES_ORIGIN serves only the page itself and what the page needs on
 *     its own origin: the viewer, embeds, a multi-file site's pages and
 *     files (signed grant paths too), the PIN and "only these people"
 *     gates, the install-as-app files, viewer downloads and the gallery
 *     heart. Anything else there sends the visitor to the same path on
 *     aired.sh. aired's own session cookie and credentials are stripped there.
 *   - Data rooms on aired.sh frame their items from PAGES_ORIGIN: the room
 *     allows it as a frame source, and a page opened through a room allows
 *     aired.sh as its frame ancestor (routes/viewer.ts, lib/room-page.ts).
 *   - No aired session reaches PAGES_ORIGIN, so a page locked to data rooms
 *     opens there only through a room, for its owner too: the refusal points
 *     the owner to their rooms on aired.sh, where the room's owner view opens
 *     it. (aired.sh can't show it instead: its /p/<id> moves here.)
 *   - New links (publish answers, details, lists) use PAGES_ORIGIN.
 *   - The data layer, comments, live channel and other page calls keep
 *     going to aired.sh, as they do today from a sandboxed page.
 *
 * Imports only lib/origin.ts (itself import-free), so tests load it directly.
 */
import { siteOrigin } from "./origin.ts";

export type PagesEnv = { PAGES_ORIGIN?: string; SITE_ORIGIN?: string; PAGES_REDIRECT_PERMANENT?: string };

const siteOf = (env: PagesEnv) => siteOrigin(env);

/**
 * The pages origin, or null while it's off. Only a bare https origin on a
 * host other than the site's (http is allowed for localhost, for local dev).
 */
export function pagesOriginConfig(env: PagesEnv): { origin: string; host: string } | null {
  const raw = (env.PAGES_ORIGIN ?? "").trim();
  if (raw === "") return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname.endsWith(".localhost");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  if (u.username !== "" || u.password !== "" || (u.pathname !== "/" && u.pathname !== "") || u.search !== "" || u.hash !== "") return null;
  // Never the site's host, a host under it or over it, or anything under aired.sh: pages must not
  // share a site (and so its cookies) with the dashboard and the API.
  const site = new URL(siteOf(env)).hostname.toLowerCase();
  const host = u.hostname.toLowerCase();
  if (isUnder(host, site) || isUnder(site, host) || isUnder(host, "aired.sh")) return null;
  return { origin: u.origin, host: u.host };
}

const isUnder = (host: string, zone: string): boolean => host === zone || host.endsWith(`.${zone}`);

/** Where page links point: PAGES_ORIGIN when on, else `fallback` (the site's origin). */
export function pageBase(env: PagesEnv, fallback: string): string {
  return pagesOriginConfig(env)?.origin ?? fallback;
}

/** The host page requests arrive on, lowercased, port kept (for local dev). */
const hostOf = (req: Request) => new URL(req.url).host.toLowerCase().replace(/\.$/, "");

/** Whether this request is for the pages origin. */
export function isPagesHost(req: Request, env: PagesEnv): boolean {
  const cfg = pagesOriginConfig(env);
  return cfg !== null && hostOf(req) === cfg.host;
}

const ID = "[A-Za-z0-9_-]{1,64}";
/**
 * GET/HEAD paths the pages origin serves: the page, its embed, its app files,
 * viewer downloads, each person's own data source page (routes/viewer-sources.ts),
 * the "save as you" hand-over from aired.sh (routes/page-db.ts) and the data
 * source sign-in callback for those people (routes/source-connect.ts).
 */
const PAGE_GETS = new RegExp(
  `^/(?:p/${ID}/?|embed/${ID}|p/${ID}/(?:app|manifest\\.webmanifest|sw\\.js|icon-(?:180|192|512)(?:-maskable)?\\.png|pdf|png|pptx|source(?:/[^/]{1,200})?|as-me/accept)|connect/mcp/callback/ocl_[A-Za-z0-9_-]{12})$`,
);
/**
 * POST paths: the PIN and "only these people" gates, a person's own data source page, and the closing tools'
 * lead form and accept window (routes/closing-viewer.ts), whose cookies live on the page's origin.
 */
const PAGE_POSTS = new RegExp(`^/p/${ID}/(?:verify-pin|access/send|access/verify|lead|accept|source/[a-z][a-z0-9_]{0,39})$`);
/**
 * A multi-file site's pages and files (routes/site-serve.ts): anything under
 * /p/<id>/ or /embed/<id>/, the signed /~<grant>/ form included. Not the
 * routes there that need an aired session, which stay on aired.sh: the
 * owner's presenter view and the start of "save as you" (its /accept is
 * the pages origin's, above). A site can't have files by those names
 * (lib/site-files.ts RESERVED_TOP).
 */
const SITE_PATH = new RegExp(`^/(?:p|embed)/${ID}/(.*)$`);
const SITE_ONLY = new Set(["presenter", "as-me"]);
/** The gallery heart (routes/gallery.ts): no credentials, open CORS, a token bound to the viewer's network. */
const HEART = new RegExp(`^/c/${ID}/heart$`);

/** Whether the pages origin answers this method and path itself. Linear: anchored patterns, no nested repeats. */
export function pagesOriginServes(method: string, pathname: string): boolean {
  if (method === "POST") return PAGE_POSTS.test(pathname) || HEART.test(pathname);
  if (method !== "GET" && method !== "HEAD") return false;
  if (PAGE_GETS.test(pathname) || HEART.test(pathname)) return true;
  const site = SITE_PATH.exec(pathname);
  if (site === null) return false;
  const top = site[1]!.split("/", 1)[0]!;
  return !SITE_ONLY.has(top);
}
/** What aired.sh redirects to the pages origin: the page and its embed. */
const MOVED = new RegExp(`^/(?:p/${ID}/?|embed/${ID})$`);

/**
 * aired's own credentials, never accepted on the pages origin.
 * KEEP THIS IN STEP: any new cookie that signs someone in to aired (lib/cookies.ts),
 * and any new credential header (pagesHostDecision deletes Authorization,
 * aired-Session and X-Admin-Token), must be added here too, or pages could see it.
 */
export const SITE_COOKIES = new Set(["aired_session", "aired_workos_sid", "aired_oauth_state"]);

export type PagesHostDecision = { kind: "serve"; request: Request } | { kind: "redirect"; location: string } | { kind: "not_found" };

/**
 * A request on the pages origin: what it may reach. Served requests lose
 * aired's session cookies, the CLI session header, API keys and the admin
 * token. A GET for anything else goes to the same path on aired.sh (the
 * target is always the site's origin).
 */
export function pagesHostDecision(req: Request, env: PagesEnv): PagesHostDecision {
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  const allowed = pagesOriginServes(method, url.pathname);
  if (!allowed) {
    if (method !== "GET" && method !== "HEAD") return { kind: "not_found" };
    return { kind: "redirect", location: `${siteOf(env)}${url.pathname.replace(/^\/+/, "/")}${url.search}` };
  }
  const headers = new Headers(req.headers);
  headers.delete("Authorization");
  headers.delete("aired-Session");
  headers.delete("X-Admin-Token");
  const cookie = headers.get("Cookie");
  if (cookie !== null) {
    const kept = cookie
      .split(";")
      .map((p) => p.trim())
      .filter((p) => p !== "" && !SITE_COOKIES.has(p.slice(0, p.indexOf("=") === -1 ? p.length : p.indexOf("=")).trim()));
    if (kept.length === 0) headers.delete("Cookie");
    else headers.set("Cookie", kept.join("; "));
  }
  return { kind: "serve", request: new Request(req.url, { method: req.method, headers, body: method === "POST" ? req.body : null, ...(method === "POST" ? { duplex: "half" } : {}) } as RequestInit) };
}

/** On aired.sh: where an old page link goes when the pages origin is on, or null to serve it here. */
export function movedPageLocation(req: Request, env: PagesEnv): string | null {
  const cfg = pagesOriginConfig(env);
  if (cfg === null) return null;
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return null;
  const url = new URL(req.url);
  return MOVED.test(url.pathname) ? `${cfg.origin}${url.pathname}${url.search}` : null;
}

/**
 * aired.sh → the pages origin. A 302 that nothing caches while the move may
 * still be undone (turning PAGES_ORIGIN off then can't leave browsers looping
 * between the two). Once the switch is final, set PAGES_REDIRECT_PERMANENT=1
 * for a cacheable 301 that also moves search ranking over.
 */
export function movedRedirect(location: string, env: PagesEnv): Response {
  return env.PAGES_REDIRECT_PERMANENT === "1"
    ? new Response(null, { status: 301, headers: { Location: location, "Cache-Control": "public, max-age=86400", "Referrer-Policy": "no-referrer" } })
    : new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

/** The pages domain aired would use; requests for it while PAGES_ORIGIN is off go back to the site. */
export const KNOWN_PAGES_HOSTS = ["aired.page"];

/** For aired.page while PAGES_ORIGIN is off: the same path on the site (GET/HEAD only), or null. */
export function pagesHostWhileOff(req: Request, env: PagesEnv): string | null {
  if (pagesOriginConfig(env) !== null) return null;
  const url = new URL(req.url);
  if (!KNOWN_PAGES_HOSTS.includes(url.hostname.toLowerCase().replace(/\.$/, ""))) return null;
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return null;
  return `${siteOf(env)}${url.pathname.replace(/^\/+/, "/")}${url.search}`;
}
