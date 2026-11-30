import { Hono, type Context, type Next } from "hono";
import { getCookie } from "hono/cookie";
import type { AppBindings } from "../types.js";
import { parseMetadata } from "@aired/core";
import { notFoundPage } from "../lib/not-found.js";
import { viewWrite } from "../lib/view-write.js";
import { EMBED_CSP, PAGE_CSP } from "../middleware/security.js";
import { contentTypeOf, extensionOf, isHtmlPath } from "../lib/site-files.ts";
import { setOf, siteFileKey } from "../lib/site-store.ts";
import { checkCountedMark, grantInWindow, parseGrant, siteNeedsGrant, verifyGrant, type GrantRoom, type GrantVia } from "../lib/site-grant.ts";
import { countedCookie, encodeSitePath, grantNetwork, siteFolder } from "../lib/site-links.ts";
import { plainNotFound, servePage } from "./viewer.js";
import { embedCard, embedRefusal } from "../lib/embed.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { teamPlanEnabled } from "../lib/entitlements.ts";
import { roomLockMaterial } from "../lib/rooms-store.ts";
import { roomVisitThrough, type RoomVisit } from "./rooms.ts";


/**
 * Serving a multi-file site (lib/site-store.ts) under its link:
 *
 *   /p/<id>/                 the entry page (index.html)
 *   /p/<id>/about.html       another page of the site
 *   /p/<id>/docs/            docs/index.html
 *   /p/<id>/about            about.html, or docs/ when it's a folder
 *   /p/<id>/assets/app.css   a file
 *   /p/<id>/~<grant>/…       the same, signed, for a gated site (lib/site-grant.ts)
 *   /embed/<id>/…            the same, for an embed (public sites only)
 *
 * Pages (.html) go through the viewer, so every page feature works on each
 * of them: the PIN, "only these people", view limits, expiry, opens and
 * recipient links, the aired bar, live reload. Other files are served from
 * R2 as their name says, with nosniff, the page sandbox as their CSP (an
 * SVG opened on its own runs as sandboxed as a page), no referrer, ETags
 * and byte ranges (video needs them). They're open to any origin
 * (Access-Control-Allow-Origin: *) because the page that loads them runs
 * in an opaque origin, and fonts and module scripts need CORS from there.
 *
 * A gated site's files need its grant; a page with a view limit is only
 * counted on the way in. A site locked to data rooms is gated too: its
 * grant is minted only through a room that holds it (or for its owner) and
 * dies with any change to its rooms (lib/site-grant.ts), so neither its
 * files nor its pages open outside a room, and in-room links keep working.
 * A locked site is never embedded. Expired and deleted pages answer 404 for every
 * file. The routes aired already has under /p/<id>/ (the app manifest,
 * exports, the PDF, the PIN form) are mounted before this and win; an
 * upload can't use those names (lib/site-files.ts).
 *
 * Only .ts imports beyond the viewer, so the HTTP tests run it.
 */
const siteServe = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

type C = Context<AppBindings>;

/** The request's site path, split into its grant (if any) and the decoded path; null for a path no file can have. */
export function sitePathOf(rest: string): { grant: string | null; path: string; folder: boolean } | null {
  const raw = rest.split("/");
  let grant: string | null = null;
  if (raw.length > 0 && raw[0]!.startsWith("~")) {
    grant = raw.shift()!.slice(1);
  }
  const folder = raw.length === 0 || raw[raw.length - 1] === "";
  if (folder && raw.length > 0) raw.pop();
  const parts: string[] = [];
  for (const seg of raw) {
    let d: string;
    try {
      d = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (d === "" || d === "." || d === ".." || d.includes("/") || d.includes("\\")) return null;
    parts.push(d);
  }
  return { grant, path: parts.join("/"), folder };
}

const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

async function serveSite(c: C, next: Next, embed: boolean): Promise<Response | void> {
  const id = c.req.param("id") ?? "";
  const url = new URL(c.req.url);
  const folderUrl = siteFolder(id, embed);
  // /p/<id> itself (no slash) is the viewer's.
  if (!url.pathname.startsWith(folderUrl)) return next();
  if (!PAGE_ID.test(id)) return notFoundPage(c.env.ASSETS, c.req.url);
  return serveSiteAt(c, { id, folder: folderUrl, embed, customHost: null }, url.pathname.slice(folderUrl.length));
}

/**
 * Where a site is served from: aired.sh's /p/<id>/ or /embed/<id>/, or a
 * folder on its owner's custom domain (routes/custom-host.ts: /<path>/ or
 * /<page-id>/, no cookies there).
 */
export type SiteMount = { id: string; folder: string; embed: boolean; customHost: string | null };

/** Serve `rest` (the request path after the mount's folder) of the site at this mount. */
export async function serveSiteAt(c: C, m: SiteMount, rest: string): Promise<Response> {
  const { id, embed } = m;
  const url = new URL(c.req.url);
  const folderUrl = m.folder;
  const missing = (): Response | Promise<Response> => (m.customHost !== null ? plainNotFound() : notFoundPage(c.env.ASSETS, c.req.url));
  const parsed = sitePathOf(rest);
  if (parsed === null) return missing();

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const meta = raw === null ? null : parseMetadata(raw);
  if (meta === null || viewWrite(meta, Date.now()).expired) return missing();
  // /embed/<id>/…: only a page that may be embedded, files included (lib/embed.ts).
  if (embed) {
    const refusal = embedRefusal(meta, Date.now());
    if (refusal !== null) return embedCard(siteOrigin(c.env), id, refusal === "expired" ? "gone" : "refused");
  }

  const head = await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`);
  const set = setOf(head);
  if (head === null) return missing();
  // A single-file page asked for as a folder: its own link.
  if (set === null) {
    if (parsed.path === "" && parsed.grant === null) return c.redirect(`${folderUrl.slice(0, -1)}${url.search}`, 308);
    return missing();
  }

  const nowSec = Math.floor(Date.now() / 1000);
  // Locked to data rooms (lib/room-lock.ts): its rooms as they are now, from D1. A D1 error fails closed.
  let lock: string | null = null;
  if (meta.ownerId !== null) {
    try {
      lock = await roomLockMaterial(c.env.DB, id, Date.now());
    } catch (err) {
      console.error("room lock read failed for a site", { id, err: String(err) });
      return plain(503, "This page can't be opened right now. Try again in a minute.");
    }
  }
  if (lock !== null && embed) return embedCard(siteOrigin(c.env), id, "refused");
  const gated = siteNeedsGrant(meta, lock !== null);
  let granted = false;
  let via: GrantVia | null = null;
  // Cheap checks first, nothing read for them: the segment's shape and its expiry window.
  const parts0 = parsed.grant === null ? null : parseGrant(parsed.grant);
  const parts = parts0 !== null && grantInWindow(parts0, meta, nowSec) ? parts0 : null;
  // A locked site takes only grants with a via (an owner's for its owner now); an unlocked one plain grants
  // when it's gated, and room grants from a room that opened it (lib/site-grant.ts).
  const fits = parts !== null && (lock !== null
    ? parts.via !== null && (parts.via.kind === "room" || parts.via.ownerId === meta.ownerId)
    : parts.via === null ? gated : parts.via.kind === "room");
  if (parts !== null && fits) {
    // The grant is tied to the people list as it is now and, for a view limit or a room, to the visitor's network.
    let entries: string[] = [];
    try {
      if (meta.access === "people") entries = await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env));
    } catch (err) {
      console.error("access list read failed for a site grant", { id, err: String(err) });
      return plain(503, "This page can't be opened right now. Try again in a minute.");
    }
    const net = await grantNetwork(c.env.SESSION_SECRET, meta, c.req.raw.headers, parts.via);
    // A grant with a via was signed over a locked site's rooms now, or (unlocked) the room gate it carries.
    const room: GrantRoom | null = parts.via === null ? null : { lock, via: parts.via };
    granted = await verifyGrant(c.env.SESSION_SECRET, id, meta, { entries, net, host: m.customHost }, parts, nowSec, room);
    if (granted) via = parts.via;
  }
  const goBack = () => new Response(null, {
    status: 302,
    headers: { Location: `${folderUrl}${encodeSitePath(parsed.path)}${parsed.folder && parsed.path !== "" ? "/" : ""}${url.search}`, "Cache-Control": "private, no-store" },
  });
  // A page under a room grant: that room, checked now. On a site that isn't locked, a room that no longer
  // opens it (or whose gate changed) ends the grant: back to the plain path. A locked one the viewer refuses.
  const pageVisit = async (): Promise<RoomVisit | null | Response> => {
    const visit = await grantRoomVisit(c, id, meta.ownerId, via);
    if (visit === null && via?.kind === "room" && lock === null) return goBack();
    return visit;
  };
  if (parsed.grant !== null) {
    // An old or wrong grant (or a site no longer gated): the same path without it, where the gate is.
    if (!granted) return goBack();
  }
  const base = granted ? `${folderUrl}~${parsed.grant}/` : folderUrl;

  // Which file: the entry page, a page, a folder's index.html, or a file.
  let path = parsed.path;
  if (parsed.folder && path !== "") path = `${path}/index.html`;
  if (path === "" || path === "index.html") {
    if (path === "index.html") return c.redirect(`${base}${url.search}`, 301);
    const visit = await pageVisit();
    if (visit instanceof Response) return visit;
    return entryPage(c, m, granted, head.etag, granted ? visit : null);
  }
  let key = siteFileKey(id, set, path);
  if (!isHtmlPath(path) && path.lastIndexOf(".") <= path.lastIndexOf("/")) {
    // No extension: about → about.html, docs → docs/ (when it's a folder).
    if ((await c.env.PAGES_BUCKET.head(siteFileKey(id, set, `${path}.html`))) !== null) {
      path = `${path}.html`;
      key = siteFileKey(id, set, path);
    } else if ((await c.env.PAGES_BUCKET.head(siteFileKey(id, set, `${path}/index.html`))) !== null) {
      return c.redirect(`${base}${encodeSitePath(path)}/${url.search}`, 301);
    } else {
      return missing();
    }
  }

  if (isHtmlPath(path)) {
    // A page of the site: checked it's there before the viewer counts a view for it.
    if ((await c.env.PAGES_BUCKET.head(key)) === null) return missing();
    const visit = await pageVisit();
    if (visit instanceof Response) return visit;
    return servePage(c, embed, id, m.customHost, { key, entryEtag: head.etag, granted, counted: false, path, roomVisit: granted ? visit : null, folder: folderUrl });
  }

  // A file. A gated site's need its grant (the gate and the view count happen on its pages).
  if (gated && !granted) return plain(403, "This file belongs to a protected page. Open the page first.");
  return serveFile(c, key, path, embed, gated, missing);
}

/**
 * A page opened under a grant minted through a room: that room, checked now
 * (live, still holding the page, the owner's), for the viewer. Null for any
 * other grant, or when the room no longer opens it (the viewer then refuses
 * a locked page). A D1 error answers 503.
 */
async function grantRoomVisit(c: C, id: string, ownerId: number | null, via: GrantVia | null): Promise<RoomVisit | null | Response> {
  if (via === null || via.kind !== "room") return null;
  try {
    const visit = await roomVisitThrough(c, via.roomId, id, ownerId, via.download);
    // The room's gate as the grant was minted under it: a new PIN, list or mode ends it.
    return visit !== null && visit.gate === via.gate ? visit : null;
  } catch (err) {
    console.error("room check failed for a site page", { id, err: String(err) });
    return plain(503, "This page can't be opened right now. Try again in a minute.");
  }
}

/**
 * The entry page, through the viewer; skips the count the redirect from
 * /p/<id> already made. A custom domain has no cookie, so its /<path> sends
 * the visitor to /<path>/ without counting and the count happens here.
 */
async function entryPage(c: C, m: SiteMount, granted: boolean, etag: string, roomVisit: RoomVisit | null): Promise<Response> {
  const name = countedCookie(m.id);
  const counted = !granted && m.customHost === null && (await checkCountedMark(c.env.SESSION_SECRET, m.id, getCookie(c, name), Math.floor(Date.now() / 1000)));
  const res = await servePage(c, m.embed, m.id, m.customHost, { key: null, entryEtag: etag, granted, counted, path: "", roomVisit, folder: m.folder });
  if (counted) res.headers.append("Set-Cookie", `${name}=; Path=${m.folder}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return res;
}

/** Types that render as a document of their own when opened (scripts in SVG and XML, a PDF viewer): downloaded instead. */
const DOWNLOAD_WHEN_OPENED = new Set(["svg", "xml", "pdf"]);
/** Opaque bytes (zip-based and binary formats): always a download when opened. */
const DOWNLOAD_ALWAYS = new Set(["bin", "riv", "lottie"]);
const DOCUMENT_DESTS = new Set(["document", "iframe", "frame", "embed", "object", "fencedframe"]);

/**
 * Whether a file is answered as a download: an SVG, XML or PDF opened as a
 * page (a link, the address bar, a frame) rather than loaded by one, and
 * binary formats always. A site's pages go through the viewer, with the
 * aired bar and the spam screen; these would be pages on aired.sh without
 * either. No Sec-Fetch-Dest (an old browser): treated as opened.
 */
export function downloadOnly(path: string, dest: string | undefined, mode: string | undefined): boolean {
  const ext = extensionOf(path);
  if (DOWNLOAD_ALWAYS.has(ext)) return true;
  if (!DOWNLOAD_WHEN_OPENED.has(ext)) return false;
  return mode === "navigate" || dest === undefined || DOCUMENT_DESTS.has(dest);
}

/** One stored file, with its type, conditional requests and byte ranges. */
async function serveFile(c: C, key: string, path: string, embed: boolean, gated: boolean, missing: () => Response | Promise<Response>): Promise<Response> {
  const obj = await c.env.PAGES_BUCKET.get(key, { onlyIf: c.req.raw.headers, range: c.req.raw.headers });
  if (obj === null) return missing();
  const headers = new Headers({
    "Content-Type": contentTypeOf(path),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": embed ? EMBED_CSP : PAGE_CSP,
    "Referrer-Policy": "no-referrer",
    "Access-Control-Allow-Origin": "*",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Robots-Tag": "noindex",
    "Accept-Ranges": "bytes",
    // Revalidated every time (a 304 when unchanged), so an update shows at once.
    "Cache-Control": gated ? "private, no-cache" : "public, no-cache",
    ETag: obj.httpEtag,
  });
  // These answer differently by how they were asked for: a cache mustn't hand the download to an <img>, or the reverse.
  if (DOWNLOAD_WHEN_OPENED.has(extensionOf(path))) headers.set("Vary", "Sec-Fetch-Dest, Sec-Fetch-Mode");
  if (downloadOnly(path, c.req.header("Sec-Fetch-Dest"), c.req.header("Sec-Fetch-Mode"))) {
    const name = (path.slice(path.lastIndexOf("/") + 1) || "file").replace(/[^A-Za-z0-9._-]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${name}"`);
  }
  if (!("body" in obj) || obj.body === null) return new Response(null, { status: 304, headers });
  const body = obj as R2ObjectBody;
  const range = body.range as { offset?: number; length?: number; suffix?: number } | undefined;
  if (range !== undefined && c.req.header("Range") !== undefined) {
    const start = range.suffix !== undefined ? Math.max(0, body.size - range.suffix) : (range.offset ?? 0);
    const length = range.suffix !== undefined ? Math.min(range.suffix, body.size) : (range.length ?? body.size - start);
    headers.set("Content-Range", `bytes ${start}-${start + length - 1}/${body.size}`);
    headers.set("Content-Length", String(length));
    return new Response(body.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(body.size));
  return new Response(body.body, { status: 200, headers });
}

siteServe.get("/p/:id/*", (c, next) => serveSite(c, next, false));
siteServe.get("/embed/:id/*", (c, next) => serveSite(c, next, true));

export { siteServe };
