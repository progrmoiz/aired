import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { AppBindings } from "../types.js";
import { extractTitle, parseMetadata, serializeMetadata } from "@aired/core";
import { getPageRow, updatePagePin } from "../lib/pages-store.ts";
import { applyPageHeaders } from "../middleware/security.js";
import { badgeRef, refTag } from "../lib/ref-tag.ts";
import { countRefVisit } from "../lib/ref-store.ts";
import { readShowBadge } from "../lib/badge-pref.ts";
import { isBotAgent } from "../lib/opens.ts";
import { countCountryView, countPageView } from "../lib/view-counts.ts";
import { viewEvent, viewerCountry } from "../lib/view-event.ts";
import { SANDBOX_SHIM, injectEarlyScript } from "../lib/sandbox-shim.js";
import { injectAiredBar } from "../lib/aired-bar.js";
import { siteOrigin } from "../lib/origin.ts";
import { pageBase, pagesOriginConfig } from "../lib/pages-origin.ts";
import { versionFromEtag } from "../lib/og-shot.js";
import { imageVersion } from "../lib/thumbnail.ts";
import { getEntitlements } from "../lib/entitlements.js";
import { notFoundPage } from "../lib/not-found.js";
import { viewWrite } from "../lib/view-write.js";
import { hashPin, isPinHash, pinCookieValue, verifyPin, verifyPinCookie } from "../lib/pin-hash.js";
import { underBurstLimit } from "../lib/burst-limit.js";
import { pinGuessKeys } from "../lib/pin-guess.js";
import { networkKey } from "../lib/visitor-key.js";
import { releasePinAttempt, reservePinAttempt } from "../lib/pin-failures.js";
import { dataLayerFor, VIEWER_COOKIE } from "../lib/collect-page.ts";
import { usesDataLayer } from "../lib/collect-runtime.ts";
import { accessGate, logVisit } from "./access.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { viewerPdfHref } from "../lib/pdf-export.ts";
import { servedKind, viewerDownloadLinks } from "../lib/export-formats.ts";
import { liveReloadFor } from "../lib/live-reload.ts";
import { liveChannelFor } from "../lib/live-channel.ts";
import { pushToRoom } from "../lib/room-push.ts";
import { consentCookieName, consentCookieUser, verifyConsentCookie } from "../lib/viewer-identity.ts";
import type { KnownViewer } from "../lib/collect-page.ts";
import { slideBeaconFor } from "../lib/slide-beacon.ts";
import { openBeaconForRequest } from "./opens.ts";
import { roomRulesFor, roomVisitFor, type RoomVisit } from "./rooms.ts";
import { roomOnlyRefusal } from "../lib/room-page.ts";
import { withRoomLock } from "../lib/room-lock.ts";
import { roomLockMaterial } from "../lib/rooms-store.ts";
import { docViewFor } from "../lib/doc-serve.ts";
import { commentPanelFor } from "../lib/comment-panel.ts";
import { commentCounts } from "../lib/comments-store.ts";
import { leadGate } from "../lib/lead-gate.ts";
import { closingPanelFor } from "../lib/closing-panel.ts";
import { acceptedSummary } from "../lib/closing-store.ts";
import { versionOf } from "../lib/closing.ts";
import { CLOSING_LIMITS } from "../lib/closing-limits.ts";
import { embedCard, embedRefusal, oembedDiscoveryTags } from "../lib/embed.ts";
import { pageDataFlags } from "../lib/source-store.ts";
import { dataPanelFor } from "../lib/data-panel.ts";
import { refreshStaleOnOpen } from "../lib/source-runner.ts";
import { appHeadTags, appLook, applyOfflineHeaders, installRefusal, offlineMark, ownerNamed, standaloneNotice } from "../lib/app-install.ts";
import { stripAuthorAppTags } from "../lib/app-tags.ts";
import { loadUserRecord, signedInUser } from "../lib/user-record.ts";
import { isGithubId } from "../lib/user-link.ts";
import { iconLetter } from "../lib/app-icon.ts";
import { galleryState, recordSeen } from "../lib/gallery.ts";
import { galleryVisitorKey, heartToken } from "./gallery.ts";
import type { Context } from "hono";
import { setOf } from "../lib/site-store.ts";
import { siteNeedsGrant, type GrantRoom } from "../lib/site-grant.ts";
import { siteRedirect } from "../lib/site-links.ts";

/** A page that has used up its view limit. */
function viewLimitReached(): Response {
  return new Response(
    `<!DOCTYPE html><html><head><title>Gone</title></head><body>
      <h1>410 Gone</h1>
      <p>This page has reached its maximum view limit and is no longer available.</p>
      </body></html>`,
    { status: 410, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

/** Whether the signed-in caller owns the page. */
function viewerIsOwner(user: { id: number } | null | undefined, ownerId: number | null): boolean {
  return user !== null && user !== undefined && ownerId !== null && user.id === ownerId;
}

/** How long a correct PIN entry lets the browser in. */
const PIN_COOKIE_SECONDS = 3600;

const viewer = new Hono<AppBindings>();

// GET /p/:id — serve the published HTML page
viewer.get("/p/:id", (c) => servePage(c, false, c.req.param("id") ?? ""));

// GET /embed/:id — the same page for an iframe on another site (lib/embed.ts):
// only a page anyone may open, for as long as it lives, and whose owner
// hasn't turned embedding off. Anything else gets a card linking to /p/:id,
// before the gate or a view count.
viewer.get("/embed/:id", (c) => servePage(c, true, c.req.param("id") ?? ""));

// GET /oembed — the short form of GET /api/oembed (routes/oembed.ts).
viewer.get("/oembed", (c) => {
  const search = new URL(c.req.url).search;
  return c.redirect(`/api/oembed${search}`, 308);
});

/**
 * A page of a multi-file site (routes/site-serve.ts): which HTML to serve
 * and what the site route already knows. Absent for /p/:id and /embed/:id.
 */
export type SiteDoc = {
  /** The R2 key of a page in the site; null for its entry page (pages/<id>/index.html). */
  key: string | null;
  /** The entry page's etag: live reload and previews follow the site, not one of its pages. */
  entryEtag: string | null;
  /** Under a valid grant (lib/site-grant.ts): the PIN was passed and the view counted. */
  granted: boolean;
  /** The view was counted by the redirect that brought the visitor here. */
  counted: boolean;
  /** The page's path in the site ("" for the entry page). */
  path: string;
  /**
   * A room-locked site's page opened under a grant minted through a room
   * (lib/site-grant.ts), checked by routes/site-serve.ts against the room
   * now: the room context its relative links can't carry as ?rk=.
   */
  roomVisit?: RoomVisit | null;
  /** The site's folder when it isn't /p/<id>/ (a custom domain's /<path>/: routes/custom-host.ts). */
  folder?: string;
};

/**
 * Serve a page. `customHost` (routes/custom-host.ts): the page is opened at
 * an owner's custom domain. Everything else is the same, but no cookie is
 * read or set there (custom-host.ts also strips them), so a page with a PIN
 * or a list of people sends the visitor to its gate on aired.sh, missing
 * pages get a plain 404, and it isn't installable as an app.
 * `site`: a page of a multi-file site (routes/site-serve.ts).
 */
export async function servePage(c: Context<AppBindings>, embed: boolean, id: string, customHost: string | null = null, site?: SiteDoc): Promise<Response> {
  const origin = siteOrigin(c.env);
  const custom = customHost !== null;
  const missing = (message?: string) => (custom ? plainNotFound() : notFoundPage(c.env.ASSETS, c.req.url, message));

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  if (raw === null) {
    return embed ? embedCard(origin, id, "gone") : missing();
  }

  const metadata = parseMetadata(raw);
  if (metadata === null) {
    return c.text("Page metadata is corrupted", 500);
  }

  // Expired, a PIN, a list of people, a view limit or the owner's switch:
  // never in someone else's frame. Nothing is read or counted.
  const refusal = embedRefusal(metadata, Date.now());
  if (embed && refusal !== null) {
    return embedCard(origin, id, refusal === "expired" ? "gone" : "refused");
  }

  // An expired page KV still hands out for a moment is gone, like a missing one.
  const write = viewWrite(metadata, Date.now());
  if (write.expired) {
    return missing();
  }

  // A gate needs a cookie, and custom domains never get one: the gate is on aired.sh.
  // The lead gate's form sets one too (lib/lead-gate.ts), so it goes there as well.
  if (custom && (metadata.pin !== null || metadata.access === "people" || leadGated(metadata))) {
    return gateRedirect(origin, id, new URL(c.req.url).searchParams.get("r"));
  }

  // View limit, from the count frozen in the KV record. The D1 count below
  // is the one that decides; this only skips the work for a page long gone.
  if (metadata.reads !== null && metadata.readCount >= metadata.reads) {
    return viewLimitReached();
  }

  // Check PIN protection (a site's grant says it was passed: lib/site-grant.ts)
  if (metadata.pin !== null && site?.granted !== true) {
    // The cookie is an HMAC token from verify-pin, never the PIN itself.
    const allowed = await verifyPinCookie(
      c.env.SESSION_SECRET,
      id,
      getCookie(c, `pin_${id}`),
      Math.floor(Date.now() / 1000),
    );
    if (!allowed) {
      return new Response(renderPinPage(id), {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
  }

  // "Only these people" (routes/access.ts): the signed-in owner, or a
  // cookie for an email still on the list. Everyone else gets the gate,
  // which says nothing about the page. A D1 error fails closed.
  let visitor: string | null = null;
  let entries: string[] = [];
  const restricted = metadata.access === "people";
  if (restricted) {
    const gate = await accessGate(c, id, metadata.ownerId, metadata.createdBy ?? null);
    if (gate instanceof Response) return gate;
    visitor = gate.email;
    entries = gate.entries;
  }

  // Opened through a data room (?rk=, routes/rooms.ts): after the page's own
  // PIN and list, never instead of them. The room only names the visitor
  // and can turn downloads off; a bad or stale link is just ignored.
  // A site's pages opened under a room grant carry the room in the grant instead (routes/site-serve.ts).
  const linkVisit = embed ? null : await roomVisitFor(c, id, metadata.ownerId).catch((err) => {
    console.error("room visit check failed", { id, err: String(err) });
    return null;
  });
  const roomVisit = linkVisit ?? (embed ? null : (site?.roomVisit ?? null));
  // What rooms ask of this page wherever it's opened: a page locked to rooms
  // opens for its owner, or through a live room that holds it, and nobody else;
  // a page in a room with downloads off has none at its plain address either.
  // A D1 error fails closed for owned pages.
  const pageOwner = viewerIsOwner(c.get("user"), metadata.ownerId);
  let rules = { roomOnly: false, noDownload: false };
  if (metadata.ownerId !== null) {
    try {
      rules = await roomRulesFor(c, id);
    } catch (err) {
      console.error("room rules check failed", { id, err: String(err) });
      return new Response("This page can't be opened right now. Try again in a minute.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "30" } });
    }
  }
  if (rules.roomOnly && roomVisit === null && !pageOwner) {
    return embed ? embedCard(origin, id, "refused") : roomOnlyRefusal(!custom && pagesOriginConfig(c.env) !== null ? origin : null);
  }
  const allowPdf = metadata.allowPdf === true && roomVisit?.download !== false && !(roomVisit === null && !pageOwner && rules.noDownload);
  // "Ask for name and email before viewing" (lib/lead-gate.ts): the form,
  // until this browser has given them. Not on a people-only page, not for
  // the signed-in owner. The email given links the visitor's opens to the lead.
  const lead = await leadGate(c, { id, title: metadata.title, ownerId: metadata.ownerId, access: metadata.access, closing: metadata.closing });
  if (lead instanceof Response) return lead;
  const leadEmail = lead === null ? null : lead.email;
  // Every token this load gets is tied to the page's gate; a locked page's gate
  // also holds its rooms, so changing or deleting a room ends them (lib/room-lock.ts).
  let gateMat = gateMaterial(metadata.pin, metadata.access, entries, leadGated(metadata));
  let roomLock: string | null = null;
  if (rules.roomOnly) {
    try {
      roomLock = await roomLockMaterial(c.env.DB, id, Date.now());
      gateMat = withRoomLock(gateMat, roomLock);
    } catch (err) {
      console.error("room lock read failed", { id, err: String(err) });
      return new Response("This page can't be opened right now. Try again in a minute.", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "30" } });
    }
  }

  // Count the view while R2 fetches the HTML: one D1 write (lib/view-counts.ts),
  // atomic, so a view limit holds. No KV write. If D1 fails, the page still
  // opens and the view goes uncounted.
  // A site's pages opened under its grant, or right after the redirect that counted the view, don't count again.
  const skipCount = site !== undefined && (site.granted || site.counted);
  const counting = skipCount
    ? Promise.resolve({ counted: true as const, count: metadata.readCount })
    : countPageView(c.env.DB, id, metadata.readCount, metadata.reads).catch((err) => {
        console.error("view count failed", { id, err });
        return null;
      });
  // Data sources (lib/data-panel.ts): whether this page shows a Data
  // button or table downloads, read alongside the HTML. Owned pages only;
  // not in an embed (the frame is for looking at the page). A D1 error
  // just leaves them off.
  const dataFlags = metadata.ownerId !== null && !embed
    ? pageDataFlags(c.env.DB, id).catch((err) => {
        console.error("data flags read failed", { id, err: String(err) });
        return null;
      })
    : Promise.resolve(null);
  // The public gallery (lib/gallery.ts): only a page its owner listed there
  // is indexed by search engines and gets the heart. Never one with a PIN, a
  // list of people or a view limit, nor in an embed. A D1 error leaves it
  // unlisted (noindex), the safe side.
  const gallery = !embed && metadata.ownerId !== null && !restricted && metadata.pin === null && metadata.reads === null
    ? galleryState(c.env.DB, id, Date.now()).catch((err) => {
        console.error("gallery state read failed", { id, err: String(err) });
        return null;
      })
    : Promise.resolve(null);
  const obj = await c.env.PAGES_BUCKET.get(site?.key ?? `pages/${id}/index.html`);
  const counted = await counting;
  if (obj === null) {
    return missing("Page content not found");
  }
  if (counted !== null && !counted.counted) {
    return viewLimitReached();
  }
  // Opened through a link we tagged (lib/ref-tag.ts): one more for that tag,
  // page and day, here so a multi-file site's redirect counts once too. Not
  // link-preview bots. A D1 error just leaves it uncounted.
  const visitRef = embed ? null : refTag(new URL(c.req.url).searchParams.get("ref"));
  if (visitRef !== null && !skipCount && counted !== null && !isBotAgent(c.req.header("User-Agent"))) {
    c.executionCtx.waitUntil(
      countRefVisit(c.env.DB, visitRef, id, Date.now()).catch((err) => console.error("ref visit count failed", { id, err: String(err) })),
    );
  }
  // A multi-file site (lib/site-store.ts): the view is counted, now into the
  // site's folder, where its relative links work, signed when it's gated.
  // A site locked to rooms always goes under a grant that says how the visitor came in: the room
  // that let them in (its ?rk= link doesn't survive the site's relative links), or as the owner.
  // A site opened through a room it isn't locked to gets one too, signed over that room's gate,
  // so its other pages stay in the room's frame (lib/site-grant.ts).
  const roomVia = roomVisit === null ? null : { kind: "room" as const, roomId: roomVisit.roomId, download: roomVisit.download, gate: roomVisit.gate };
  const siteRoom: GrantRoom | null = roomLock !== null
    ? { lock: roomLock, via: roomVia ?? { kind: "owner", ownerId: metadata.ownerId! } }
    : roomVia !== null ? { lock: null, via: roomVia } : null;
  if ((site === undefined && setOf(obj) !== null) || (site !== undefined && !site.granted && siteNeedsGrant(metadata, siteRoom !== null))) {
    return siteRedirect({
      secret: c.env.SESSION_SECRET, id, embed, gate: metadata, path: site?.path ?? "", search: new URL(c.req.url).search, nowSec: Math.floor(Date.now() / 1000),
      // The list as the gate just read it; a view limit's grant is also tied to the visitor's network (lib/site-links.ts).
      entries, headers: c.req.raw.headers,
      room: siteRoom,
      // On a custom domain the site lives under the path it was opened at, or its id (routes/custom-host.ts).
      folder: site?.folder ?? (custom ? `/${id}/` : undefined),
      // A grant minted on a custom domain works only there (lib/site-grant.ts).
      host: customHost,
    });
  }
  const etag = site?.entryEtag ?? obj.etag;
  const newReadCount = counted !== null ? counted.count : metadata.readCount + 1;
  // That was the last view the page allows: open tabs reconnect and are
  // refused (the socket route checks the D1 count), as their db calls are.
  if (counted !== null && metadata.reads !== null && counted.count >= metadata.reads) {
    c.executionCtx.waitUntil(pushToRoom(c.env, id, { t: "recheck" }));
  }

  // The author's own home-screen tags go (lib/app-tags.ts, HTMLRewriter):
  // aired adds its own, brand-checked ones. rawHtml is only read for the
  // page's look.
  const rawHtml = await obj.text();
  const html = await stripAuthorAppTags(rawHtml);

  // The details Pro owners see (lib/view-event.ts): page, owner, country,
  // referrer host and day. Never the IP. writeDataPoint doesn't block.
  const now = Date.now();
  if (!skipCount) try {
    c.env.VIEWS?.writeDataPoint(
      viewEvent({ pageId: id, ownerId: metadata.ownerId, headers: c.req.raw.headers, siteHost: new URL(siteOrigin(c.env)).host, nowMs: now }),
    );
  } catch (err) {
    console.error("view event write failed", { id, err });
  }
  // The public per-country totals (GET /api/stats), in the background.
  if (counted !== null && !skipCount) {
    const country = viewerCountry(c.req.raw.headers);
    c.executionCtx.waitUntil(
      countCountryView(c.env.DB, country).catch((err) => console.error("country view count failed", { id, err })),
    );
  }

  // Which listed person opened it, for the owner (never the owner themself).
  if (visitor !== null && metadata.ownerId !== null) logVisit(c, id, metadata.ownerId, visitor);

  const headers = new Headers();
  const galleryNow = await gallery;
  // Never indexed or hearted when opened through a data room, or locked to rooms (lib/room-lock.ts).
  const listed = galleryNow?.listed === true && roomVisit === null && !rules.roomOnly;
  applyPageHeaders(headers, { indexable: listed, embed });
  // Switched on (waiting or listed): count this network, once a day (lib/gallery.ts):
  // the visitors a new entry needs, and what trending ranks by.
  if (galleryNow?.waiting === true || galleryNow?.listed === true) {
    c.executionCtx.waitUntil(
      galleryVisitorKey(c.env.SESSION_SECRET, "seen", id, c.req.raw.headers)
        .then((who) => recordSeen(c.env.DB, id, who, Date.now()))
        .catch((err) => console.error("gallery seen write failed", { id, err: String(err) })),
    );
  }
  // Listed: the heart's token is this viewer's own, so no shared cache keeps the page.
  const heart = listed ? { count: galleryNow!.hearts, token: await heartToken(c.env.SESSION_SECRET, id, c.req.raw.headers, Date.now()) } : undefined;
  if (heart !== undefined) headers.set("Cache-Control", "private, no-store");
  // A private page is for this browser only: no shared cache keeps a copy.
  if (restricted) headers.set("Cache-Control", "private, no-store");
  // Inside a data room the page sits in the room's frame on aired's own origin, which
  // is another origin when pages are served from PAGES_ORIGIN (lib/pages-origin.ts).
  // Never loosened on a custom domain: rooms frame items from aired's own hosts only.
  if (roomVisit !== null) {
    headers.set("Cache-Control", "private, no-store");
    if (!custom) {
      const onPagesOrigin = pagesOriginConfig(c.env) !== null;
      headers.set("Content-Security-Policy", (headers.get("Content-Security-Policy") ?? "").replace("frame-ancestors 'none'", onPagesOrigin ? `frame-ancestors 'self' ${origin}` : "frame-ancestors 'self'"));
      // X-Frame-Options can't name another origin: there, frame-ancestors alone decides.
      if (onPagesOrigin) headers.delete("X-Frame-Options");
      else headers.set("X-Frame-Options", "SAMEORIGIN");
    }
  }
  // Nor a page behind the lead gate: a cached copy would skip the form.
  if (metadata.closing?.lead != null) headers.set("Cache-Control", "private, no-store");

  // Extract title from HTML for OG tags (linear: a crafted page can't make this slow).
  const pageTitle = extractTitle(html) || metadata.title || "Shared page";

  // Pro owners get no badge unless they turned it on (lib/badge-pref.ts).
  // Anonymous pages skip the lookup; if the plan can't be read, show the
  // badge rather than break the page. If the choice can't, a Pro page stays
  // without one.
  let badge = true;
  let plan: "free" | "pro" = "free";
  if (metadata.ownerId !== null) {
    try {
      const ent = await getEntitlements(c.env, metadata.ownerId);
      badge = ent.badge;
      plan = ent.paid ? "pro" : "free";
      // Not for a team's pages (a negative owner): the choice is a person's.
      if (!badge && metadata.ownerId > 0) {
        badge = await readShowBadge(c.env.DB, metadata.ownerId).catch((err) => {
          console.error("badge choice read failed", { id, err: String(err) });
          return false;
        });
      }
    } catch {
      badge = true;
    }
  }

  // Who the viewer is, for aired.viewer and aired.db (lib/viewer-identity.ts):
  // the email an "only these people" page confirmed, or an aired account
  // that chose "save as you" on this page; anyone else is anonymous. A
  // signed-in viewer is never named to a page without that choice.
  const viewerUser = c.get("user");
  let known: KnownViewer = null;
  if (visitor !== null) known = { kind: "email", email: visitor };
  else if (viewerUser && metadata.ownerId !== null && usesDataLayer(html)) {
    const agreed = await verifyConsentCookie(c.env.SESSION_SECRET, id, viewerUser.id, getCookie(c, consentCookieName(id)), Math.floor(now / 1000)).catch(() => false);
    if (agreed) known = { kind: "aired", userId: viewerUser.id, name: viewerUser.name ?? viewerUser.login, email: viewerUser.email };
  } else if (!viewerUser && !custom && pagesOriginConfig(c.env) !== null && metadata.ownerId !== null && usesDataLayer(html)) {
    // On the pages origin there's no aired session: the cookie aired.sh handed over names the account (routes/page-db.ts).
    const uid = await consentCookieUser(c.env.SESSION_SECRET, id, getCookie(c, consentCookieName(id)), Math.floor(now / 1000)).catch(() => null);
    const rec = uid === null ? null : await loadUserRecord(c.env.PAGES_KV, uid).catch(() => null);
    if (rec !== null) {
      const u = signedInUser(rec);
      known = { kind: "aired", userId: u.id, name: u.name ?? u.login, email: u.email };
    }
  }

  // window.aired for pages that use the data layer (lib/collect-page.ts):
  // a per-viewer token, so the response is never cached.
  const dataLayer = await dataLayerFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, ownerId: metadata.ownerId, pin: gateMat, html, cookie: getCookie(c, VIEWER_COOKIE), nowMs: now, known, pageOrigin: pageBase(c.env, siteOrigin(c.env)),
  });
  if (dataLayer !== null) {
    headers.set("Cache-Control", "private, no-store");
    if (dataLayer.setCookie !== null) headers.append("Set-Cookie", dataLayer.setCookie);
  }

  // The owner's "let viewers download a PDF" (lib/pdf-export.ts). A PIN
  // page's link carries a grant, so the response is never cached. Not in
  // an embed: the frame is for looking at the page.
  // A PDF document (lib/doc-serve.ts): its viewer gets signed links to the
  // file, and its own Download button instead of the exports below.
  const docView = await docViewFor({
    db: c.env.DB, secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, html, gate: gateMat, download: allowPdf, via: roomVisit !== null ? { kind: "room", roomId: roomVisit.roomId, roomGate: roomVisit.gate } : pageOwner ? { kind: "owner" } : { kind: "page" }, plan, nowMs: now,
  }).catch((err) => {
    console.error("document config failed", { id, err: String(err) });
    return { isDoc: false, script: "" };
  });
  if (docView.script !== "") headers.set("Cache-Control", "private, no-store");
  // A page locked to rooms has no export links for visitors (the export routes refuse them too).
  const pdfHref = embed || docView.isDoc || rules.roomOnly ? null : await viewerPdfHref(
    siteOrigin(c.env),
    { id, pin: metadata.pin, allowPdf, reads: metadata.reads },
    c.env.SESSION_SECRET,
    Math.floor(now / 1000),
  ).catch(() => null);
  if (pdfHref !== null && metadata.pin !== null) headers.set("Cache-Control", "private, no-store");
  // The same rule gives the Download menu: PDF, PNG, PowerPoint for decks,
  // and the Markdown or HTML (lib/export-formats.ts).
  const downloads = pdfHref === null ? [] : await viewerDownloadLinks(
    siteOrigin(c.env),
    { id, pin: metadata.pin, allowPdf, reads: metadata.reads },
    servedKind(html),
    c.env.SESSION_SECRET,
    Math.floor(now / 1000),
  ).catch(() => []);

  // Live reload (lib/live-reload.ts): an open tab picks up a new version
  // of the page within seconds. Tied to the page's gate, like the data layer.
  const liveReload = await liveReloadFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, gate: gateMat, etag, nowMs: now,
  }).catch((err) => {
    console.error("live reload token failed", { id, err });
    return "";
  });

  // The live channel (lib/live-channel.ts): one socket to the page's room,
  // so reloads, data and db changes are pushed, not polled. With the data
  // layer it carries the db token (the room knows the viewer); otherwise a
  // watch token. Off whenever live reload is.
  const channel = liveReload === "" ? "" : await liveChannelFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, gate: gateMat, etag, dbToken: dataLayer?.dbToken ?? null, nowMs: now,
  }).catch((err) => {
    console.error("live channel token failed", { id, err });
    return "";
  });

  // Per-slide analytics (lib/slide-beacon.ts): a Pro owner's deck, opened
  // by anyone but its signed-in owner, reports which slides were seen and
  // for how long. A page-scoped token, tied to the gate; no viewer id.
  const slideBeacon = await slideBeaconFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, html, ownerId: metadata.ownerId,
    viewerId: viewerUser ? viewerUser.id : null, plan, gate: gateMat, nowMs: now,
  }).catch((err) => {
    console.error("slide beacon token failed", { id, err });
    return "";
  });
  // Different for the owner than for everyone else: no shared cache keeps it.
  if (slideBeacon !== "") headers.set("Cache-Control", "private, no-store");

  // Who opened it (routes/opens.ts): an owned page opened by anyone but its
  // owner or a bot reports an open once it has been on screen a moment,
  // under the visitor's confirmed email or recipient link (?r=) if any.
  // One open per visit to a site: its other pages opened under the grant don't report another.
  const openBeacon = site !== undefined && site.granted && site.key !== null ? { script: "", recipient: false, recipientKey: "" } : await openBeaconForRequest(c, {
    id, ownerId: metadata.ownerId, tokenHash: metadata.tokenHash, visitorEmail: visitor ?? roomVisit?.email ?? null, typedEmail: leadEmail, html, embed, gate: gateMat, nowMs: now,
  }).catch((err) => {
    console.error("open beacon failed", { id, err: String(err) });
    return { script: "", recipient: false, recipientKey: "" };
  });
  // A token per page load: no cache may hand one load's beacon to another.
  if (openBeacon.script !== "") headers.set("Cache-Control", "private, no-store");

  // Comments (lib/comment-panel.ts): the owner turned them on. A token tied
  // to the gate, naming the owner when it's them looking; never anyone else.
  const commentPanel = await commentPanelFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, ownerId: metadata.ownerId, allowComments: metadata.allowComments === true, embed,
    viewerId: viewerUser ? viewerUser.id : null, verifiedEmail: visitor, gate: gateMat,
    open: async () => (await commentCounts(c.env.DB, id, metadata.ownerId!)).open, raised: badge || pdfHref !== null, nowMs: now,
  }).catch((err) => {
    console.error("comment panel failed", { id, err });
    return "";
  });
  if (commentPanel !== "") headers.set("Cache-Control", "private, no-store");

  // Closing tools (lib/closing-panel.ts): the book-a-call button and, on
  // Pro, "Accept". A token per load, tied to the gate and the version shown.
  const closingPanel = await closingPanelFor({
    secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, ownerId: metadata.ownerId, closing: metadata.closing, acceptAllowed: CLOSING_LIMITS[plan].accept, embed,
    viewerId: viewerUser ? viewerUser.id : null, gate: gateMat, version: versionOf(etag), roomLink: linkVisit !== null ? new URL(c.req.url).searchParams.get("rk") : null, pageOrigin: custom ? origin : pageBase(c.env, siteOrigin(c.env)), recipient: openBeacon.recipientKey,
    accepted: () => acceptedSummary(c.env.DB, id, metadata.ownerId!), nowMs: now,
  }).catch((err) => {
    console.error("closing panel failed", { id, err: String(err) });
    return "";
  });
  if (closingPanel !== "") headers.set("Cache-Control", "private, no-store");

  // The Data button and table downloads (lib/data-panel.ts), for a page
  // with sources or named datasets whose owner shows them to this visitor.
  // Its token is tied to the gate and says whether the owner is looking.
  const flags = await dataFlags;
  let dataPanel = "";
  if (flags !== null) {
    const isOwner = viewerUser !== null && viewerUser.id === metadata.ownerId;
    const hasData = flags.sources > 0 || flags.hasData;
    const panel = hasData && (flags.dataPanel === "everyone" || (flags.dataPanel === "owner" && isOwner));
    dataPanel = await dataPanelFor({
      secret: c.env.SESSION_SECRET, origin: siteOrigin(c.env), id, gate: gateMat, panel, tables: flags.allowTables, owner: isOwner, ownerId: metadata.ownerId, nowMs: now,
    }).catch((err) => {
      console.error("data panel token failed", { id, err: String(err) });
      return "";
    });
    if (dataPanel !== "") headers.set("Cache-Control", "private, no-store");
    // "Refresh on open if older than": stale sources refresh in the
    // background, and the open page gets the new rows on its next poll.
    if (flags.sources > 0) c.executionCtx.waitUntil(refreshStaleOnOpen(c.env, id).catch((err) => console.error("stale refresh failed", { id, err: String(err) })));
  }

  // Installable as an app (lib/app-install.ts): a public page in an account
  // whose owner left the switch on gets a manifest and iOS's tags, and its
  // response tells the page's service worker whether it may keep a copy
  // for offline. Never a copy that names its viewer or holds the owner's
  // tokens ("keep": the last anonymous copy stays).
  const install = embed ? "embed" : custom || rules.roomOnly ? "off" : installRefusal(metadata, now);
  const personal = known !== null || visitor !== null || (viewerUser != null && viewerUser.id === metadata.ownerId);
  applyOfflineHeaders(headers, offlineMark({ refusal: install === "embed" ? "off" : install, embed, personal }), metadata.permanent ? null : metadata.expiresAt);
  // Only Pro pages use their own icon; a title that poses as a brand gets
  // the neutral name (the owner's name is only looked up then, rarely).
  let look = install === null ? appLook(rawHtml, metadata.title, iconLetter, { pro: plan === "pro" }) : null;
  if (look !== null && look.flagged !== null && metadata.ownerId !== null) {
    const rec = await loadUserRecord(c.env.PAGES_KV, metadata.ownerId).catch(() => null);
    look = ownerNamed(look, rec?.name ?? (rec !== null && isGithubId(metadata.ownerId) ? rec.login : null), iconLetter);
  }
  // The install files live on the page's own origin (lib/pages-origin.ts).
  const appTags = look !== null ? appHeadTags(pageBase(c.env, siteOrigin(c.env)), id, look, html, { pro: plan === "pro" }) : "";

  // The shim must run before page scripts, so it goes in after the bar's
  // own <head> injection.
  const wrappedHtml = injectEarlyScript(
    injectAiredBar(html, {
      origin: siteOrigin(c.env),
      id,
      title: pageTitle,
      readCount: newReadCount,
      badge,
      badgeRef: badgeRef({
        pageId: id,
        isPublic: !restricted && metadata.pin === null && metadata.reads === null && roomVisit === null && !rules.roomOnly && !leadGated(metadata),
        visit: visitRef,
      }),
      // Changes with every update and every thumbnail change, so previews fetch the new picture.
      imageVersion: imageVersion(versionFromEtag(obj.etag), metadata.thumb),
      pdfHref,
      downloads,
      embed,
      appInstall: install === null,
      // A live countdown on any page with an expiry; without an account, "Sign in to keep it" (lib/free-limits.ts).
      expiresAt: metadata.permanent ? null : metadata.expiresAt,
      anonymous: metadata.ownerId === null,
      nowMs: now,
      heart,
      pagesOrigin: pageBase(c.env, siteOrigin(c.env)),
    }),
    // Tell oEmbed consumers (WordPress; Iframely for Notion and Coda once it
    // approves the domain) how to embed it, when it can be: first in <head>.
    (!embed && refusal === null && !rules.roomOnly ? oembedDiscoveryTags(siteOrigin(c.env), id, pageTitle) : "") +
      appTags + (embed ? "" : standaloneNotice(pageBase(c.env, siteOrigin(c.env)), id)) + SANDBOX_SHIM + docView.script + channel + (dataLayer?.script ?? "") + liveReload + slideBeacon + openBeacon.script + commentPanel + closingPanel + dataPanel,
  );

  return new Response(wrappedHtml, { status: 200, headers });
}

// POST /p/:id/verify-pin — verify PIN, set cookie, redirect
viewer.post("/p/:id/verify-pin", async (c) => {
  const id = c.req.param("id");

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    // Try form data fallback
    try {
      const form = await c.req.formData();
      body = { pin: form.get("pin") };
    } catch {
      return c.json({ error: "Invalid request body" }, 400);
    }
  }

  if (typeof body !== "object" || body === null) {
    return c.json({ error: "Request body must be a JSON object" }, 400);
  }

  const { pin } = body as Record<string, unknown>;
  if (typeof pin !== "string") {
    return c.json({ error: "pin is required" }, 400);
  }

  // Limit guesses per page and visitor, and per page in all (lib/pin-guess.ts).
  // The address only goes into the key through a keyed hash, never stored.
  const keys = pinGuessKeys(id, await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown"));
  if (
    !(await underBurstLimit(c.env.PIN_GUESS, keys.visitor)) ||
    !(await underBurstLimit(c.env.PIN_GUESS_PAGE, keys.page))
  ) {
    return c.json({ error: "Too many tries. Wait a minute and try again." }, 429);
  }

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  if (raw === null) {
    return c.json({ error: "Page not found" }, 404);
  }

  const metadata = parseMetadata(raw);
  if (metadata === null) {
    return c.json({ error: "Page metadata is corrupted" }, 500);
  }

  if (metadata.pin === null) {
    return c.json({ error: "Page is not PIN protected" }, 400);
  }

  // The global cap (lib/pin-failures.ts): reserve the attempt atomically
  // before checking, so parallel guesses can't slip past. If D1 fails, the
  // per-location limits above still apply.
  let reserved = false;
  try {
    if (!(await reservePinAttempt(c.env.DB, id, Date.now()))) {
      return c.json({ error: "Too many wrong PINs for this page. Try again in 15 minutes." }, 429);
    }
    reserved = true;
  } catch (err) {
    console.error("pin attempt reservation failed", { id, err });
  }

  const check = await verifyPin(pin, metadata.pin);
  if (!check.ok) {
    return c.json({ error: "Incorrect PIN" }, 403);
  }
  // Only wrong PINs use up the page's budget.
  if (reserved) {
    c.executionCtx.waitUntil(
      releasePinAttempt(c.env.DB, id).catch((err) => console.error("pin attempt release failed", { id, err })),
    );
  }

  // A page from before hashing holds the PIN as typed: store it hashed now.
  // Keeps the page's expiry; skipped if it's about to expire (view-write.ts).
  if (check.needsRehash) {
    const hashed = await hashPin(pin);
    c.executionCtx.waitUntil(
      (async () => {
        // Re-read right before writing: skip a page that's gone, already
        // rehashed, or whose PIN changed, and keep everything else as it is now.
        const freshRaw = await c.env.PAGES_KV.get(`page:${id}`);
        const fresh = freshRaw === null ? null : parseMetadata(freshRaw);
        if (fresh === null || fresh.pin !== metadata.pin || fresh.pin === null || isPinHash(fresh.pin)) return;
        // The row decides: if the page changed meanwhile (made "only these
        // people", or a new PIN), this KV copy is stale and must not go back.
        const row = await getPageRow(c.env.DB, id);
        if (row === null || row.access === "people" || row.pin !== fresh.pin) return;
        const write = viewWrite(fresh, Date.now());
        if (write.expired || write.options === null) return;
        await c.env.PAGES_KV.put(`page:${id}`, serializeMetadata({ ...fresh, pin: hashed }), write.options);
        // The D1 row holds the PIN too (lib/pages-store.ts).
        await updatePagePin(c.env.DB, id, fresh.pin, hashed, Date.now());
      })().catch((err) => {
        console.error("pin rehash failed", { id, err });
      }),
    );
  }

  // Set a cookie and return success — client handles redirect
  const expSec = Math.floor(Date.now() / 1000) + PIN_COOKIE_SECONDS;
  const headers = new Headers();
  headers.set("Content-Type", "application/json");
  // HttpOnly so JS can't read it; SameSite=Strict for security. An HMAC token,
  // not the PIN, so the cookie reveals nothing.
  headers.set(
    "Set-Cookie",
    `pin_${id}=${await pinCookieValue(c.env.SESSION_SECRET, id, expSec)}; Path=/p/${id}; HttpOnly; Secure; SameSite=Strict; Max-Age=${PIN_COOKIE_SECONDS}`,
  );

  return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
});

// --- Helpers ---

/** A custom domain's 404: plain, with nothing of aired's site in it. */
export function plainNotFound(): Response {
  return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/**
 * From a custom domain to the same page on aired.sh, for its PIN or list
 * of people. The target is always the site's own origin and the page id;
 * only a recipient link's code (?r=, letters and digits) goes along.
 */
function gateRedirect(origin: string, id: string, recipient: string | null): Response {
  const r = recipient !== null && /^[A-Za-z0-9_-]{1,64}$/.test(recipient) ? `?r=${recipient}` : "";
  return new Response(null, { status: 302, headers: { Location: `${origin}/p/${encodeURIComponent(id)}${r}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

function renderPinPage(id: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>PIN Required — aired.sh</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0a0a0a;
      color: #e5e5e5;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .container {
      text-align: center;
      padding: 2rem;
      max-width: 360px;
      width: 100%;
    }
    h1 {
      font-size: 1.25rem;
      font-weight: 600;
      margin-bottom: 0.5rem;
    }
    p {
      color: #888;
      font-size: 0.875rem;
      margin-bottom: 1.5rem;
    }
    input {
      width: 100%;
      padding: 0.75rem 1rem;
      font-size: 1rem;
      background: #1a1a1a;
      border: 1px solid #333;
      border-radius: 6px;
      color: #e5e5e5;
      text-align: center;
      letter-spacing: 0.25em;
      outline: none;
      margin-bottom: 1rem;
    }
    input:focus { border-color: #555; }
    button {
      width: 100%;
      padding: 0.75rem;
      font-size: 0.9rem;
      font-weight: 500;
      background: #e5e5e5;
      color: #0a0a0a;
      border: none;
      border-radius: 6px;
      cursor: pointer;
    }
    button:hover { background: #fff; }
    .error {
      color: #f87171;
      font-size: 0.8rem;
      margin-top: 0.5rem;
      display: none;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>PIN Required</h1>
    <p>This page is protected. Enter the PIN to view it.</p>
    <form id="pin-form">
      <input
        type="password"
        id="pin-input"
        name="pin"
        inputmode="numeric"
        placeholder="Enter PIN"
        autocomplete="off"
        maxlength="20"
        autofocus
      />
      <button type="submit">Unlock</button>
      <p class="error" id="error-msg">Incorrect PIN. Try again.</p>
    </form>
  </div>
  <script>
    const form = document.getElementById('pin-form');
    const input = document.getElementById('pin-input');
    const errorMsg = document.getElementById('error-msg');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorMsg.style.display = 'none';
      const pin = input.value.trim();
      if (!pin) return;

      const res = await fetch('/p/${id}/verify-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
        credentials: 'same-origin',
      });

      if (res.ok) {
        window.location.reload();
      } else {
        errorMsg.style.display = 'block';
        input.value = '';
        input.focus();
      }
    });
  </script>
</body>
</html>`;
}

export { viewer };
