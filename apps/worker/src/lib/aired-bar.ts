/**
 * The "Shared with aired" badge added to every published page, plus the
 * OG tags that go in <head>.
 *
 * The badge sits bottom-right. A small script looks at what is painted
 * behind it and switches between a dark glass style (on dark pages, the
 * default) and a light one (on light pages), so it never looks pasted on.
 * Hover (or tap, on touch screens) reveals the view count and a report link.
 * Pages owned by a Pro account get the OG tags only (badge: false), unless
 * the owner turned the badge on (lib/badge-pref.ts).
 *
 * When the owner lets viewers download (allow_pdf, lib/pdf-export.ts), the
 * badge gets a "Download" menu, always visible: PDF, PNG, PowerPoint for
 * decks, and the Markdown or HTML (lib/export-formats.ts viewerDownloadLinks);
 * a Pro page, which has no badge, gets the same menu as a small button of
 * its own in the same corner. Neither is printed or drawn in exports.
 *
 * At /embed/:id (lib/embed.ts) the page gets neither: a quieter
 * "Made with aired" link on Free and anonymous pages, nothing on Pro unless the
 * owner turned the badge on.
 */

import { embedHeadTags, renderEmbedBadge } from "./embed.ts";
import type { DownloadLink } from "./export-formats.ts";
import { installHint } from "./app-install.ts";
import { attr, tagsIn } from "./html-tags.ts";

export interface AiredBarOptions {
  /** siteOrigin(env): where the badge, report link and OG image point. */
  origin: string;
  id: string;
  title: string;
  readCount: number;
  /** The badge link's ?ref= the tagged post that brought the visitor (lib/ref-store.ts). Defaults to "badge"; never names the page. */
  badgeRef?: string;
  /** Show the badge. Defaults to true; false for pages owned by a Pro account that hasn't turned it on. */
  badge?: boolean;
  /** Added to the og:image URL as ?v= (og-shot.ts versionFromEtag). */
  imageVersion?: string;
  /** The viewer's PDF download link (lib/pdf-export.ts viewerPdfHref), or null for none. Ignored when downloads has links. */
  pdfHref?: string | null;
  /** The viewer's Download menu (lib/export-formats.ts viewerDownloadLinks); empty or absent for none. */
  downloads?: DownloadLink[];
  /**
   * Drawn at /embed/:id: a canonical link to the page instead of the OG
   * tags, and the small "Made with aired" link instead of the badge (none
   * when badge is false). Never a PDF button.
   */
  embed?: boolean;
  /** The page can be installed as an app (lib/app-install.ts): an "Install app" link in the badge's hover row. */
  appInstall?: boolean;
  /**
   * When the page expires (ISO), or null/absent when it never does: the
   * badge shows a live countdown ("Expires in 6d 14h"; renderCountdown).
   */
  expiresAt?: string | null;
  /** Published without an account: the countdown links to sign-in ("Sign in to keep it"). */
  anonymous?: boolean;
  /** The time the countdown starts from (Unix ms); tests pin it. Defaults to now. */
  nowMs?: number;
  /**
   * The page is listed in the public gallery (lib/gallery.ts): a heart button
   * with its count, in the badge, or on its own on a page with no badge.
   */
  heart?: { count: number; token: string };
  /** Where the page's own files are (lib/pages-origin.ts pageBase), for the install link. Default: origin. */
  pagesOrigin?: string;
}

export const badgeHref = (origin: string, ref = "badge"): string => `${origin}/?ref=${encodeURIComponent(ref)}`;
export const OG_DESCRIPTION = "Shared with aired. Turn HTML into a link anyone can open.";

export function injectAiredBar(html: string, opts: AiredBarOptions): string {
  if (opts.embed === true) {
    return injectHeadAndBody(html, embedHeadTags(opts.origin, opts.id), opts.badge === false ? "" : renderEmbedBadge(opts.origin));
  }
  const ogTags = renderOgTags(opts, html);
  let out = html.replace(/<\/head>/i, `${ogTags}\n</head>`);
  if (out === html) out = ogTags + "\n" + html;
  const menu = opts.downloads !== undefined && opts.downloads.length > 0;
  let bar =
    opts.badge === false
      ? menu ? renderDownloadMenu(opts.downloads!, true) : opts.pdfHref ? renderPdfButton(opts.pdfHref) : ""
      : renderAiredBar(opts);
  if (opts.heart !== undefined) bar += renderHeart(opts.origin, opts.id, opts.heart.count, opts.heart.token, opts.badge === false ? (bar === "" ? "corner" : "above") : "bar");
  if (bar === "") return out;
  const barOut = out.replace(/<\/body>/i, `${bar}\n</body>`);
  return barOut === out ? out + bar : barOut;
}

function injectHeadAndBody(html: string, head: string, body: string): string {
  let out = html.replace(/<\/head>/i, `${head}\n</head>`);
  if (out === html) out = head + "\n" + html;
  if (body === "") return out;
  const bodyOut = out.replace(/<\/body>/i, `${body}\n</body>`);
  return bodyOut === out ? out + body : bodyOut;
}

/** The longest page description aired copies into og:description. */
export const OG_DESCRIPTION_MAX = 200;

/**
 * The link-preview tags aired adds. With the page's HTML, it fills only
 * what the page leaves out: a page's own og:title, og:description,
 * og:image, og:type or twitter:card wins, so crawlers never see two
 * conflicting sets. og:description falls back to the page's
 * <meta name="description">, then to aired's line.
 */
export function renderOgTags({ origin, id, title, imageVersion }: AiredBarOptions, html = ""): string {
  const own = pageMeta(html);
  const ogImageUrl =
    `${origin}/og/${encodeURIComponent(id)}` +
    (imageVersion ? `?v=${encodeURIComponent(imageVersion)}` : "");
  const description = own.description ? escapeAttr(clip(own.description, OG_DESCRIPTION_MAX)) : OG_DESCRIPTION;
  const tags: string[] = [];
  if (!own.has.has("og:title")) tags.push(`<meta property="og:title" content="${escapeAttr(title)}" />`);
  if (!own.has.has("og:description")) tags.push(`<meta property="og:description" content="${description}" />`);
  if (!own.has.has("og:type")) tags.push(`<meta property="og:type" content="website" />`);
  if (!own.has.has("og:image")) {
    tags.push(
      `<meta property="og:image" content="${ogImageUrl}" />`,
      `<meta property="og:image:width" content="1200" />`,
      `<meta property="og:image:height" content="630" />`,
    );
    if (!own.has.has("twitter:image")) tags.push(`<meta name="twitter:image" content="${ogImageUrl}" />`);
  }
  if (!own.has.has("twitter:card")) tags.push(`<meta name="twitter:card" content="summary_large_image" />`);
  return `\n  <!-- aired OG tags -->${tags.map((t) => `\n  ${t}`).join("")}`;
}

const META_KEYS = new Set(["og:title", "og:description", "og:image", "og:type", "twitter:card", "twitter:image", "description"]);

/** The preview-related <meta> tags a page already has, read from its head. */
export function pageMeta(html: string): { has: Set<string>; description?: string } {
  const has = new Set<string>();
  let description: string | undefined;
  const headEnd = html.search(/<\/head>|<body[\s>]/i);
  const head = html.slice(0, headEnd === -1 ? 65536 : headEnd);
  // tagsIn, not a <meta[^>]*> regex: linear on a page full of unclosed "<meta".
  for (const tag of tagsIn(head, "meta")) {
    const key = (attr(tag, "property") ?? attr(tag, "name"))?.trim().toLowerCase();
    if (!key || !META_KEYS.has(key)) continue;
    const content = attr(tag, "content");
    if (content === undefined || content.trim() === "") continue;
    if (key === "description") {
      description ??= decodeEntities(content).replace(/\s+/g, " ").trim();
    } else {
      has.add(key);
    }
  }
  return { has, description: description || undefined };
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function clip(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

const PDF_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10"/></svg>`;

/** The download button on a page with no badge (Pro owners). */
export function renderPdfButton(href: string): string {
  return `
<!-- aired pdf -->
<style>
  #__aired-pdf { all: initial; position: fixed; bottom: 14px; right: 14px; z-index: 2147483647; display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border-radius: 8px; box-sizing: border-box; cursor: pointer;
    font: 500 12px/1 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; -webkit-font-smoothing: antialiased; white-space: nowrap;
    background: rgba(255, 255, 255, 0.9); color: rgba(10, 10, 11, 0.78); border: 1px solid rgba(10, 10, 11, 0.12);
    box-shadow: 0 1px 2px rgba(10, 10, 11, 0.06), 0 6px 20px rgba(10, 10, 11, 0.08); backdrop-filter: saturate(160%) blur(14px); -webkit-backdrop-filter: saturate(160%) blur(14px); }
  #__aired-pdf:hover { color: #0a0a0b; }
  #__aired-pdf:focus-visible { outline: 2px solid #4dabf7; outline-offset: 2px; }
  #__aired-pdf svg { width: 13px; height: 13px; flex: none; }
  @media print { #__aired-pdf { display: none; } }
</style>
<a id="__aired-pdf" href="${escapeAttr(href)}" rel="nofollow" aria-label="Download this page as a PDF">${PDF_ICON}<span>Download PDF</span></a>`;
}

const CHEVRON = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m4.5 10 3.5-3.5 3.5 3.5"/></svg>`;

/**
 * The Download menu: a <details>, so it opens without the page's help. On
 * the badge (standalone false) it sits inside #__aired-bar; on a Pro page it
 * stands alone in the corner. The "this slide" link gets the slide showing
 * (the deck's #/n) when it's clicked.
 */
export function renderDownloadMenu(links: DownloadLink[], standalone: boolean): string {
  const items = links
    .map((l) => `<a role="menuitem" href="${escapeAttr(l.href)}" rel="nofollow"${l.slide ? " data-aired-slide-link" : ""}>${escapeHtml(l.label)}</a>`)
    .join("");
  const menu = `<details class="__aired-dl"${standalone ? ' id="__aired-pdf"' : ""}><summary aria-label="Download this page">${PDF_ICON}<span>Download</span></summary><div class="__aired-dl-menu" role="menu" aria-label="Download as">${items}</div></details>`;
  const css = `<style>
  .__aired-dl { all: initial; position: relative; display: inline-flex; font: 500 12px/1 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; -webkit-font-smoothing: antialiased; color: inherit; }
  .__aired-dl > summary { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; list-style: none; font-weight: 600; white-space: nowrap; }
  .__aired-dl > summary::-webkit-details-marker { display: none; }
  .__aired-dl > summary:focus-visible { outline: 2px solid #4dabf7; outline-offset: 3px; border-radius: 4px; }
  .__aired-dl > summary svg { width: 12px; height: 12px; flex: none; color: inherit; }
  .__aired-dl-menu { position: absolute; right: -10px; bottom: calc(100% + 12px); min-width: 168px; padding: 4px; border-radius: 10px; box-sizing: border-box; display: flex; flex-direction: column; gap: 1px;
    background: rgba(22, 22, 26, 0.94); border: 1px solid rgba(255, 255, 255, 0.1); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35); backdrop-filter: saturate(160%) blur(14px); -webkit-backdrop-filter: saturate(160%) blur(14px); }
  :is(#__aired-bar, #__aired-pdf) .__aired-dl-menu a { all: unset; cursor: pointer; display: block; padding: 8px 10px; border-radius: 6px; color: rgba(237, 237, 239, 0.9); font: 500 13px/1.2 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; white-space: nowrap; }
  :is(#__aired-bar, #__aired-pdf) .__aired-dl-menu a:hover, :is(#__aired-bar, #__aired-pdf) .__aired-dl-menu a:focus-visible { background: rgba(255, 255, 255, 0.1); color: #fff; outline: none; }
  #__aired-bar.is-light .__aired-dl-menu, #__aired-pdf .__aired-dl-menu { background: rgba(255, 255, 255, 0.97); border-color: rgba(10, 10, 11, 0.1); box-shadow: 0 10px 30px rgba(10, 10, 11, 0.12); }
  #__aired-bar.is-light .__aired-dl-menu a, #__aired-pdf .__aired-dl-menu a { color: rgba(10, 10, 11, 0.82); }
  #__aired-bar.is-light .__aired-dl-menu a:hover, #__aired-bar.is-light .__aired-dl-menu a:focus-visible, #__aired-pdf .__aired-dl-menu a:hover, #__aired-pdf .__aired-dl-menu a:focus-visible { background: rgba(10, 10, 11, 0.06); color: #0a0a0b; }
  #__aired-bar .__aired-dl { margin-left: 8px; padding-left: 8px; border-left: 1px solid rgba(127, 127, 127, 0.35); }
  #__aired-pdf.__aired-dl { position: fixed; bottom: 14px; right: 14px; z-index: 2147483647; height: 28px; padding: 0 10px; border-radius: 8px; box-sizing: border-box; align-items: center;
    background: rgba(255, 255, 255, 0.9); color: rgba(10, 10, 11, 0.78); border: 1px solid rgba(10, 10, 11, 0.12); box-shadow: 0 1px 2px rgba(10, 10, 11, 0.06), 0 6px 20px rgba(10, 10, 11, 0.08); backdrop-filter: saturate(160%) blur(14px); -webkit-backdrop-filter: saturate(160%) blur(14px); }
  #__aired-pdf .__aired-dl-menu { right: -1px; bottom: calc(100% + 8px); }
  @media print { .__aired-dl { display: none !important; } }
</style>`;
  const js = `<script>
(function(){
  var menus = document.querySelectorAll('.__aired-dl');
  Array.prototype.forEach.call(menus, function(m){
    document.addEventListener('click', function(e){ if (m.open && !m.contains(e.target)) m.open = false; });
    document.addEventListener('keydown', function(e){ if (e.key === 'Escape' && m.open) { m.open = false; m.querySelector('summary').focus(); } });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-aired-slide-link]'), function(a){
    a.addEventListener('click', function(){
      var n = /^#\\/?(\\d+)$/.exec(location.hash);
      var u = a.getAttribute('href').replace(/([?&])slide=[^&]*&?/, '$1').replace(/[?&]$/, '');
      a.setAttribute('href', u + (u.indexOf('?') === -1 ? '?' : '&') + 'slide=' + (n ? n[1] : '1'));
    });
  });
})();
</script>`;
  return standalone ? `\n<!-- aired downloads -->\n${css}\n${menu}\n${js}` : `${css}${menu}${js}`;
}

/** The last week before expiry: the countdown turns amber (its words already say it). */
const SOON_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Time left as the countdown words: "6d 14h", "5h 20m", "12m", "40s".
 * The badge's script (COUNTDOWN_SCRIPT) does the same in the browser.
 */
export function countdownText(leftMs: number): string {
  if (leftMs <= 0) return "Expired";
  const s = Math.floor(leftMs / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  const left = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m` : `${s}s`;
  return `Expires in ${left}`;
}

/**
 * The countdown in the badge, for a page with an expiry: the words are the
 * text (never colour alone), with the exact time for screen readers and on
 * hover. role="timer" isn't a live region, so screen readers aren't
 * interrupted as it changes. A page without an account adds "Sign in to keep
 * it": sign in, then the dashboard offers to keep pages published in this
 * browser (and claim links do the rest).
 */
export function renderCountdown(origin: string, expiresAt: string, anonymous: boolean, nowMs: number): string {
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return "";
  const left = at - nowMs;
  const exact = new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return `<span class="__aired-exp${left <= SOON_MS ? " is-soon" : ""}"><span class="__aired-cd" role="timer" data-expires="${at}" title="Expires ${exact}"><span class="__aired-cdt">${countdownText(left)}</span><span class="__aired-sr"> (on ${exact})</span></span>${anonymous ? `<a href="${origin}/auth/login?return=%2Fdashboard" target="_blank" rel="noopener" class="__aired-keep" title="Published without an account, so it lasts 30 days. If it's yours, sign in free to keep it.">Sign in to keep it</a>` : ""}</span>`;
}

/**
 * Keeps the countdown current, cheaply: one timeout at a time, set for the
 * moment the words next change (hourly while days are left, each minute in
 * the last day, each second only in the last minute), and none at all while
 * the tab is hidden: it catches up when the tab is shown again.
 */
export const COUNTDOWN_SCRIPT = `<script>
(function(){
  var cd = document.querySelector('#__aired-bar .__aired-cd');
  if (!cd) return;
  var words = cd.querySelector('.__aired-cdt'), box = cd.parentNode, at = Number(cd.getAttribute('data-expires')), t = null;
  function text(ms){
    if (ms <= 0) return 'Expired';
    var s = Math.floor(ms / 1000), d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return 'Expires in ' + (d > 0 ? d + 'd ' + h + 'h' : h > 0 ? h + 'h ' + m + 'm' : m > 0 ? m + 'm' : s + 's');
  }
  function tick(){
    t = null;
    var left = at - Date.now();
    words.textContent = text(left);
    box.classList.toggle('is-soon', left <= ${SOON_MS});
    if (left <= 0 || document.hidden) return;
    var unit = left >= 86400000 ? 3600000 : left >= 60000 ? 60000 : 1000;
    t = setTimeout(tick, (left % unit || unit) + 20);
  }
  document.addEventListener('visibilitychange', function(){
    if (document.hidden) { if (t !== null) { clearTimeout(t); t = null; } }
    else if (t === null) tick();
  });
  tick();
})();
</script>`;

export function renderAiredBar({ origin, id, readCount, pdfHref, downloads, appInstall, expiresAt, anonymous, nowMs, pagesOrigin, badgeRef }: AiredBarOptions): string {
  const countdown = typeof expiresAt === "string" ? renderCountdown(origin, expiresAt, anonymous === true, nowMs ?? Date.now()) : "";
  const views = `${readCount.toLocaleString("en-US")} view${readCount !== 1 ? "s" : ""}`;
  return `
<!-- aired badge -->
<style>
  #__aired-bar {
    all: initial;
    position: fixed;
    bottom: 14px;
    right: 14px;
    z-index: 2147483647;
    display: inline-flex;
    align-items: center;
    height: 28px;
    padding: 0 10px 0 8px;
    border-radius: 8px;
    font: 500 12px/1 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
    letter-spacing: 0;
    white-space: nowrap;
    -webkit-font-smoothing: antialiased;
    background: rgba(22, 22, 26, 0.82);
    color: rgba(237, 237, 239, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.1);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25), 0 6px 20px rgba(0, 0, 0, 0.22);
    backdrop-filter: saturate(160%) blur(14px);
    -webkit-backdrop-filter: saturate(160%) blur(14px);
    transition: background 180ms ease, color 180ms ease, border-color 180ms ease, transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  #__aired-bar.is-light {
    background: rgba(255, 255, 255, 0.86);
    color: rgba(10, 10, 11, 0.62);
    border-color: rgba(10, 10, 11, 0.1);
    box-shadow: 0 1px 2px rgba(10, 10, 11, 0.06), 0 6px 20px rgba(10, 10, 11, 0.08);
  }
  #__aired-bar:hover, #__aired-bar:focus-within, #__aired-bar.is-open { transform: translateY(-1px); color: rgba(237, 237, 239, 0.92); }
  #__aired-bar.is-light:hover, #__aired-bar.is-light:focus-within, #__aired-bar.is-light.is-open { color: rgba(10, 10, 11, 0.85); }
  #__aired-bar a { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; color: inherit; }
  #__aired-bar a:focus-visible { outline: 2px solid #4dabf7; outline-offset: 3px; border-radius: 4px; }
  #__aired-bar svg { width: 12px; height: 12px; flex: none; color: #74c0fc; }
  #__aired-bar.is-light svg { color: #1971c2; }
  #__aired-bar b { font-weight: 600; color: #ededef; }
  #__aired-bar.is-light b { color: #0a0a0b; }
  #__aired-bar .__aired-meta {
    display: inline-flex; align-items: center; gap: 8px;
    max-width: 0; overflow: hidden; opacity: 0; margin-left: 0;
    transition: max-width 260ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 180ms ease, margin 260ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  #__aired-bar:hover .__aired-meta, #__aired-bar:focus-within .__aired-meta, #__aired-bar.is-open .__aired-meta { max-width: 280px; opacity: 1; margin-left: 8px; }
  #__aired-bar .__aired-sep { width: 1px; height: 10px; background: currentColor; opacity: 0.25; flex: none; }
  #__aired-bar .__aired-views { font-variant-numeric: tabular-nums; }
  #__aired-bar .__aired-report { opacity: 0.8; }
  #__aired-bar .__aired-report:hover, #__aired-bar .__aired-app:hover { opacity: 1; text-decoration: underline; }
  #__aired-bar .__aired-app { opacity: 0.8; }
  #__aired-bar .__aired-app[hidden], #__aired-bar .__aired-sep-app[hidden] { display: none; }
  #__aired-bar .__aired-exp { display: inline-flex; align-items: center; gap: 8px; margin-left: 8px; padding-left: 8px; border-left: 1px solid rgba(127, 127, 127, 0.35); font-variant-numeric: tabular-nums; }
  #__aired-bar .__aired-exp.is-soon .__aired-cd { color: #f5b759; font-weight: 600; }
  #__aired-bar.is-light .__aired-exp.is-soon .__aired-cd { color: #a15c00; }
  #__aired-bar .__aired-keep { font-weight: 600; text-decoration: underline; text-underline-offset: 2px; }
  #__aired-bar .__aired-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 420px) { #__aired-bar .__aired-exp ~ .__aired-meta, #__aired-bar .__aired-brand span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); } }
  #__aired-bar .__aired-pdf { gap: 5px; margin-left: 8px; padding-left: 8px; border-left: 1px solid currentColor; border-left-color: rgba(127, 127, 127, 0.35); font-weight: 600; }
  #__aired-bar .__aired-pdf svg { color: inherit; }
  #__aired-bar .__aired-pdf:hover { color: #ededef; }
  #__aired-bar.is-light .__aired-pdf:hover { color: #0a0a0b; }
  @media (prefers-reduced-motion: reduce) { #__aired-bar, #__aired-bar .__aired-meta { transition: none; } }
  @media print { #__aired-bar { display: none; } }
</style>
<div id="__aired-bar" role="complementary" aria-label="Shared with aired">
  <a href="${badgeHref(origin, badgeRef)}" target="_blank" rel="noopener" class="__aired-brand"><svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="9" cy="23" r="3.5" fill="currentColor"/><path d="M9 13a10 10 0 0 1 10 10M9 6a17 17 0 0 1 17 17" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg><span>Shared with <b>aired</b></span></a>${countdown !== "" ? `
  ${countdown}` : ""}${downloads !== undefined && downloads.length > 0 ? `
  ${renderDownloadMenu(downloads, false)}` : pdfHref ? `
  <a href="${escapeAttr(pdfHref)}" rel="nofollow" class="__aired-pdf" aria-label="Download this page as a PDF">${PDF_ICON}<span>PDF</span></a>` : ""}
  <span class="__aired-meta">
    <span class="__aired-sep"></span>
    <span class="__aired-views">${views}</span>
    <span class="__aired-sep"></span>
    <a href="${origin}/abuse?id=${encodeURIComponent(id)}" target="_blank" rel="noopener" class="__aired-report">Report</a>${appInstall === true ? `
    <span class="__aired-sep __aired-sep-app" hidden></span>
    ${installHint(pagesOrigin ?? origin, id)}` : ""}
  </span>
</div>
<script>
(function(){
  var bar = document.getElementById('__aired-bar');
  if (!bar) return;

  // Tap to open on touch screens, where there is no hover.
  if (!(window.matchMedia && window.matchMedia('(hover: hover)').matches)) {
    bar.addEventListener('click', function(e){ if (!e.target.closest('a, summary')) bar.classList.toggle('is-open'); });
    document.addEventListener('click', function(e){ if (!bar.contains(e.target)) bar.classList.remove('is-open'); });
  }

  // Match the page behind the badge: light glass on light pages, dark on dark.
  function bgOf(el){
    for (; el && el.nodeType === 1; el = el.parentElement) {
      var c = getComputedStyle(el).backgroundColor;
      var m = c && c.match(/rgba?\\(([^)]+)\\)/);
      if (!m) continue;
      var p = m[1].split(',').map(parseFloat);
      if (p.length < 4 || p[3] > 0.5) return p;
    }
    return null;
  }
  function luminance(p){
    var v = p.slice(0, 3).map(function(x){ x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  }
  function check(){
    var r = bar.getBoundingClientRect();
    var x = Math.max(0, r.left - 8), y = Math.min(innerHeight - 1, r.top + r.height / 2);
    var under = null;
    if (document.elementsFromPoint) {
      var hits = document.elementsFromPoint(x, y);
      for (var i = 0; i < hits.length; i++) { if (!bar.contains(hits[i])) { under = hits[i]; break; } }
    }
    var p = bgOf(under) || bgOf(document.body) || bgOf(document.documentElement) || [255, 255, 255];
    bar.classList.toggle('is-light', luminance(p) > 0.4);
  }
  var queued = false;
  function soon(){ if (queued) return; queued = true; requestAnimationFrame(function(){ queued = false; check(); }); }
  check();
  addEventListener('load', soon);
  addEventListener('scroll', soon, { passive: true });
  addEventListener('resize', soon);
})();
</script>${countdown !== "" ? `\n${COUNTDOWN_SCRIPT}` : ""}`;
}

const HEART_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13.6S2.6 10.5 2.6 6.7A2.9 2.9 0 0 1 8 5a2.9 2.9 0 0 1 5.4 1.7c0 3.8-5.4 6.9-5.4 6.9z" fill="currentColor" fill-opacity="var(--__aired-heart-fill, 0)" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`;

/**
 * The gallery heart (routes/gallery.ts): one per viewer network, no cookie.
 * Its calls go to /c/:id/heart as simple text/plain requests from the page's
 * opaque origin, with a token bound to this viewer's network (routes/gallery.ts heartToken). "bar" puts it inside the badge (positioned by the badge's
 * own CSS, moved in by script); "corner" stands alone bottom-right on a page
 * with no badge; "above" sits over that page's Download button.
 */
export function renderHeart(origin: string, id: string, count: number, token: string, where: "bar" | "corner" | "above"): string {
  const url = `${origin}/c/${encodeURIComponent(id)}/heart`;
  const label = (n: number) => `${n.toLocaleString("en-US")} heart${n === 1 ? "" : "s"}`;
  return `
<!-- aired heart -->
<style>
  #__aired-heart { all: initial; box-sizing: border-box; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
    font: 600 12px/1 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; -webkit-font-smoothing: antialiased; font-variant-numeric: tabular-nums; color: inherit; }
  #__aired-heart svg { width: 13px; height: 13px; flex: none; color: #e5484d; transition: transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1); }
  #__aired-heart[aria-pressed="true"] { --__aired-heart-fill: 1; }
  #__aired-heart:active svg { transform: scale(0.85); }
  #__aired-heart:focus-visible { outline: 2px solid #4dabf7; outline-offset: 3px; border-radius: 4px; }
  #__aired-heart[disabled] { cursor: default; opacity: 0.7; }
  #__aired-bar #__aired-heart { margin-right: 8px; padding-right: 8px; border-right: 1px solid rgba(127, 127, 127, 0.35); }
  #__aired-heart.__aired-solo { position: fixed; right: 14px; bottom: ${where === "above" ? "50px" : "14px"}; z-index: 2147483647; height: 28px; padding: 0 10px; border-radius: 8px;
    background: rgba(255, 255, 255, 0.9); color: rgba(10, 10, 11, 0.78); border: 1px solid rgba(10, 10, 11, 0.12);
    box-shadow: 0 1px 2px rgba(10, 10, 11, 0.06), 0 6px 20px rgba(10, 10, 11, 0.08); backdrop-filter: saturate(160%) blur(14px); -webkit-backdrop-filter: saturate(160%) blur(14px); }
  @media (prefers-reduced-motion: reduce) { #__aired-heart svg { transition: none; } }
  @media print { #__aired-heart { display: none !important; } }
</style>
<button type="button" id="__aired-heart" class="${where === "bar" ? "" : "__aired-solo"}" aria-pressed="false" aria-label="Give this page a heart (${label(count)})" title="Give this page a heart">${HEART_ICON}<span>${count.toLocaleString("en-US")}</span></button>
<script>
(function(){
  var b = document.getElementById('__aired-heart');
  if (!b) return;
  var bar = document.getElementById('__aired-bar');
  if (bar && !b.classList.contains('__aired-solo')) bar.insertBefore(b, bar.firstChild);
  var url = ${JSON.stringify(url)}, token = ${JSON.stringify(token)}, n = b.querySelector('span'), mine = false, busy = false;
  function show(s){
    if (!s || typeof s.hearts !== 'number') return;
    if (s.listed === false) { b.style.display = 'none'; return; }
    mine = !!s.mine; n.textContent = s.hearts.toLocaleString('en-US');
    b.setAttribute('aria-pressed', mine ? 'true' : 'false');
    b.setAttribute('aria-label', (mine ? 'Take back your heart (' : 'Give this page a heart (') + s.hearts.toLocaleString('en-US') + (s.hearts === 1 ? ' heart)' : ' hearts)'));
  }
  fetch(url, { credentials: 'omit', cache: 'no-store' }).then(function(r){ return r.ok ? r.json() : null; }).then(show).catch(function(){});
  b.addEventListener('click', function(e){
    e.stopPropagation();
    if (busy) return;
    busy = true; b.disabled = true;
    fetch(url, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ on: !mine, t: token }) })
      .then(function(r){ return r.json().catch(function(){ return null; }).then(function(j){ if (r.ok) show(j); else if (r.status === 429) b.title = 'Too many hearts for now. Try again later.'; }); })
      .catch(function(){})
      .then(function(){ busy = false; b.disabled = false; });
  });
})();
</script>`;
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
