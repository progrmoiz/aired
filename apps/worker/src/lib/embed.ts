/**
 * Embeds: a page in an iframe on someone else's site (GET /embed/:id in
 * routes/viewer.ts), the oEmbed answer that turns a pasted /p/ link into
 * one (GET /api/oembed, routes/oembed.ts), and the snippets the dashboard,
 * the CLI and the MCP servers hand out.
 *
 * Only a page anyone may open, for as long as it lives, can be embedded:
 * no PIN, not "only these people", no view limit, not expired, and its
 * owner hasn't turned "Allow embedding" off (allow_embed, on by default).
 * Everything else answers a small card that links to the page itself, so
 * a gate is never drawn inside someone else's site and a view limit isn't
 * spent by a page that happens to load it.
 *
 * /p/:id keeps refusing to be framed (frame-ancestors 'none' and
 * X-Frame-Options: DENY). Only /embed/:id lets any site frame it; the page
 * runs in the same sandbox either way (middleware/security.ts), so the
 * embedding site and the page can't reach each other or aired.sh.
 *
 * No runtime imports, so tests load it directly.
 */

export type EmbedPage = {
  pin: string | null;
  access?: "people" | null;
  reads: number | null;
  permanent: boolean;
  expiresAt: string | null;
  /** Absent: on (pages from before the setting). */
  allowEmbed?: boolean;
  /** The closing tools (lib/closing.ts): a page that asks for name and email first is never framed. */
  closing?: { lead: unknown } | null;
};

/** Why a page can't be embedded. */
export type EmbedRefusal = "expired" | "pin" | "people" | "view_limit" | "lead" | "off";

export function embedRefusal(page: EmbedPage, nowMs: number): EmbedRefusal | null {
  if (!page.permanent && page.expiresAt !== null) {
    const end = Date.parse(page.expiresAt);
    if (!Number.isFinite(end) || end <= nowMs) return "expired";
  }
  if (page.access === "people") return "people";
  if (page.pin !== null) return "pin";
  if (page.reads !== null) return "view_limit";
  if (page.closing != null && page.closing.lead != null) return "lead";
  if (page.allowEmbed === false) return "off";
  return null;
}

/** What each refusal means, for owners (get_page, the dashboard, the CLI). Never shown to visitors. */
export const REFUSAL_TEXT: Record<EmbedRefusal, string> = {
  expired: "it has expired",
  pin: "it needs a PIN",
  people: "only the people on its list can open it",
  view_limit: "it has a view limit",
  lead: "it asks for name and email before viewing",
  off: "embedding is turned off for it",
};

export const embedUrl = (origin: string, id: string): string => `${origin}/embed/${encodeURIComponent(id)}`;
export const pageUrl = (origin: string, id: string): string => `${origin}/p/${encodeURIComponent(id)}`;
export const imageUrl = (origin: string, id: string): string => `${origin}/og/${encodeURIComponent(id)}`;

/** The embed link when the page can be embedded now, else null. */
export function embedUrlFor(origin: string, id: string, page: EmbedPage, nowMs: number): string | null {
  return embedRefusal(page, nowMs) === null ? embedUrl(origin, id) : null;
}

export type EmbedKind = "page" | "doc" | "deck";

/** Default frame sizes: a deck at 16:9, a page or doc a little taller than wide. */
export const EMBED_SIZE: Record<"deck" | "page", { width: number; height: number }> = {
  deck: { width: 960, height: 540 },
  page: { width: 800, height: 600 },
};
const MIN_WIDTH = 200;
const MIN_HEIGHT = 150;

/**
 * The frame's size for a kind, within the consumer's maxwidth and
 * maxheight (oEmbed). A deck keeps 16:9; a page just gets narrower or
 * shorter, since it scrolls.
 */
export function embedSize(kind: EmbedKind, max: { width?: number; height?: number } = {}): { width: number; height: number } {
  const base = EMBED_SIZE[kind === "deck" ? "deck" : "page"];
  let { width, height } = base;
  const mw = max.width !== undefined && max.width > 0 ? Math.max(MIN_WIDTH, Math.floor(max.width)) : undefined;
  const mh = max.height !== undefined && max.height > 0 ? Math.max(MIN_HEIGHT, Math.floor(max.height)) : undefined;
  if (kind === "deck") {
    const ratio = base.height / base.width;
    if (mw !== undefined && width > mw) { width = mw; height = Math.round(mw * ratio); }
    if (mh !== undefined && height > mh) { height = mh; width = Math.round(mh / ratio); }
  } else {
    if (mw !== undefined && width > mw) width = mw;
    if (mh !== undefined && height > mh) height = mh;
  }
  return { width, height };
}

/**
 * The iframe to paste into a site, a doc tool or a CMS. Full width up to its
 * size, so it fits a phone; a deck keeps 16:9 as it shrinks. The referrer
 * policy is stated so the owner still sees which site it's on (just the
 * host: lib/view-event.ts) when the host page sends no referrer.
 */
export function iframeSnippet(origin: string, id: string, title: string, kind: EmbedKind, size = embedSize(kind)): string {
  const style = kind === "deck"
    ? `width:100%;max-width:${size.width}px;height:auto;aspect-ratio:16/9;border:0;border-radius:8px`
    : `width:100%;max-width:${size.width}px;height:${size.height}px;border:0;border-radius:8px`;
  return `<iframe src="${escapeAttr(embedUrl(origin, id))}" title="${escapeAttr(title)}" width="${size.width}" height="${size.height}" frameborder="0" style="${style}" loading="lazy" allow="fullscreen; clipboard-write" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
}

/**
 * For places that strip iframes (GitHub READMEs, most Markdown): the
 * page's preview image, linked to the page.
 */
export function markdownSnippet(origin: string, id: string, title: string): string {
  const alt = title.replace(/[\[\]\\]/g, "").replace(/\s+/g, " ").trim() || "aired page";
  return `[![${alt}](${imageUrl(origin, id)})](${pageUrl(origin, id)})`;
}

/** The three ways to embed a page, for get_page, `aired embed` and the dashboard. */
export function embedCodes(origin: string, id: string, title: string, kind: EmbedKind): { embed_url: string; iframe: string; markdown: string } {
  return { embed_url: embedUrl(origin, id), iframe: iframeSnippet(origin, id, title, kind), markdown: markdownSnippet(origin, id, title) };
}

// --- oEmbed ---------------------------------------------------------------

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The page id in a link oEmbed is asked about, or null when it isn't a page
 * on this site: http(s), this site's host (or www.), and /p/<id> or
 * /embed/<id>. Query and fragment are ignored (#/3 opens a deck's slide 3,
 * but the frame starts at the first).
 */
export function oembedTarget(raw: string, siteOrigin: string): string | null {
  if (raw.length > 2048) return null;
  let url: URL;
  let site: URL;
  try {
    url = new URL(raw.trim());
    site = new URL(siteOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== site.hostname.toLowerCase().replace(/^www\./, "")) return null;
  if (url.port !== site.port) return null;
  const m = /^\/(?:p|embed)\/([^/]+)\/?$/.exec(url.pathname);
  if (m === null) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  return ID.test(id) ? id : null;
}

/** A whole number from a query value, or undefined when it isn't one. */
export function sizeParam(v: string | undefined): number | undefined {
  if (v === undefined || !/^\d{1,5}$/.test(v.trim())) return undefined;
  const n = Number(v.trim());
  return n > 0 ? n : undefined;
}

export type OEmbed = {
  version: "1.0";
  type: "rich";
  provider_name: "aired";
  provider_url: string;
  title: string;
  html: string;
  width: number;
  height: number;
  thumbnail_url: string;
  thumbnail_width: number;
  thumbnail_height: number;
  cache_age: number;
};

/** How long a consumer may keep the answer: an owner can turn embedding off. */
export const OEMBED_CACHE_SECONDS = 3600;

/** The oEmbed answer for an embeddable page (oembed.com, section 2.3.4, type "rich"). */
export function oembedResponse(input: {
  origin: string;
  id: string;
  title: string | null;
  kind: EmbedKind;
  maxwidth?: number;
  maxheight?: number;
  /** og-shot.ts versionFromEtag, so a new version gets a new thumbnail. */
  imageVersion?: string;
}): OEmbed {
  const title = input.title?.trim() || "aired page";
  const size = embedSize(input.kind, { width: input.maxwidth, height: input.maxheight });
  const thumb = imageUrl(input.origin, input.id) + (input.imageVersion ? `?v=${encodeURIComponent(input.imageVersion)}` : "");
  return {
    version: "1.0",
    type: "rich",
    provider_name: "aired",
    provider_url: input.origin,
    title,
    html: iframeSnippet(input.origin, input.id, title, input.kind, size),
    width: size.width,
    height: size.height,
    thumbnail_url: thumb,
    thumbnail_width: 1200,
    thumbnail_height: 630,
    cache_age: OEMBED_CACHE_SECONDS,
  };
}

/**
 * What a page that can be embedded says about it at the top of its <head>
 * (consumers stop reading early: WordPress at 150 KB or </head>): the
 * oEmbed discovery link (oembed.com, section 4), and Iframely's own
 * `rel="iframely app"` link to the frame. Iframely (Notion's paste, Coda)
 * only acts on either once it has approved the domain.
 */
export function oembedDiscoveryTags(origin: string, id: string, title: string): string {
  const href = `${origin}/api/oembed?url=${encodeURIComponent(pageUrl(origin, id))}&format=json`;
  return `<link rel="alternate" type="application/json+oembed" href="${escapeAttr(href)}" title="${escapeAttr(title)}" />` +
    `<link rel="iframely app" href="${escapeAttr(embedUrl(origin, id))}" media="(aspect-ratio: 4/3)" />`;
}

// --- What an embed draws --------------------------------------------------

/**
 * The small link in the corner of a Free owner's (or an anonymous) embed.
 * Pro embeds have none unless the owner turned the badge on. Quieter than the page's badge: no view count, no
 * menu, and it fades back after a moment.
 */
export function renderEmbedBadge(origin: string): string {
  return `
<!-- aired embed badge -->
<style>
  #__aired-embed { all: initial; position: fixed; right: 8px; bottom: 8px; z-index: 2147483647; display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 8px 0 6px; border-radius: 6px; box-sizing: border-box; cursor: pointer;
    font: 500 11px/1 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; -webkit-font-smoothing: antialiased; white-space: nowrap; text-decoration: none;
    background: rgba(22, 22, 26, 0.72); color: rgba(237, 237, 239, 0.82); border: 1px solid rgba(255, 255, 255, 0.08);
    backdrop-filter: saturate(160%) blur(10px); -webkit-backdrop-filter: saturate(160%) blur(10px); opacity: 0.78; transition: opacity 160ms ease; }
  #__aired-embed:hover, #__aired-embed:focus-visible { opacity: 1; }
  #__aired-embed:focus-visible { outline: 2px solid #4dabf7; outline-offset: 2px; }
  #__aired-embed svg { width: 11px; height: 11px; flex: none; color: #74c0fc; }
  #__aired-embed b { font-weight: 600; color: #ededef; }
  @media print { #__aired-embed { display: none; } }
</style>
<a id="__aired-embed" href="${escapeAttr(`${origin}/?ref=embed`)}" target="_blank" rel="noopener" aria-label="Made with aired"><svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="9" cy="23" r="3.5" fill="currentColor"/><path d="M9 13a10 10 0 0 1 10 10M9 6a17 17 0 0 1 17 17" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg><span>Made with <b>aired</b></span></a>`;
}

/**
 * The embed's own <head> lines: a canonical link, so search engines index
 * the page and not its frame, and a deck's layout for a short frame. The
 * deck's phone layout (lib/deck.ts) lifts its controls 72px for a phone's
 * home bar, which in a 190px-tall frame puts them mid-slide: in a frame
 * they sit at the bottom, and the "Made with aired" link moves to the top
 * corner so the two don't meet.
 */
export function embedHeadTags(origin: string, id: string): string {
  return `<link rel="canonical" href="${escapeAttr(pageUrl(origin, id))}" />
<style>@media (max-width:640px){html.aired-deck .aired-deck-ui{bottom:8px}html.aired-deck .aired-toast{bottom:56px}html.aired-deck #__aired-embed{top:8px;bottom:auto}}</style>`;
}

/** CSP for the embed's cards: no scripts, nothing loaded, any site may frame it. */
export const EMBED_CARD_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors *";

/**
 * What /embed/:id answers for a page it won't show: "gone" for one that
 * doesn't exist or has expired (404), "refused" for one that needs a PIN,
 * is for named people, has a view limit or has embedding off (403). Both
 * link to the page on aired, which decides who gets in. Neither says why,
 * or anything about the page.
 */
export function embedCard(origin: string, id: string, kind: "gone" | "refused"): Response {
  const heading = kind === "gone" ? "This page isn't available" : "This page can't be shown here";
  const body = kind === "gone"
    ? `It may have expired or been deleted. <a href="${escapeAttr(origin)}/?ref=embed" target="_blank" rel="noopener">aired.sh</a>`
    : `<a href="${escapeAttr(pageUrl(origin, id))}" target="_blank" rel="noopener">Open it on aired.sh</a>`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${heading} · aired</title>
<style>
  :root { color-scheme: light dark; }
  html, body { height: 100%; margin: 0; }
  body { display: grid; place-items: center; padding: 16px; box-sizing: border-box; font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Inter', 'Segoe UI', system-ui, sans-serif; background: #fafafa; color: #18181b; -webkit-font-smoothing: antialiased; }
  .card { max-width: 340px; text-align: center; padding: 20px 22px; border: 1px solid rgba(10, 10, 11, 0.1); border-radius: 12px; background: #fff; }
  h1 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
  p { margin: 0; color: #52525b; }
  a { color: #1971c2; font-weight: 500; text-underline-offset: 3px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0a0a0b; color: #ededef; }
    .card { background: #141416; border-color: rgba(255, 255, 255, 0.1); }
    p { color: #a1a1aa; }
    a { color: #74c0fc; }
  }
</style>
</head>
<body><div class="card" role="status"><h1>${heading}</h1><p>${body}</p></div></body>
</html>`;
  return new Response(html, {
    status: kind === "gone" ? 404 : 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": EMBED_CARD_CSP,
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  });
}

function escapeAttr(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
