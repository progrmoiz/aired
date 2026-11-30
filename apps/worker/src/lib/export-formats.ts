import { versionFromEtag } from "./og-shot.ts";
import { FOOTER_TEXT, PDF_GRANT_TTL_SECONDS, pdfFilename, pdfViewerGrant, viewerPdfAllowed, type PdfPage } from "./pdf-export.ts";
import { slideNotes, splitFrontMatter, splitSlides, takeComments } from "./deck.ts";
import { beforeFirst, beforeLast } from "./html-tags.ts";

/**
 * Exports besides PDF: a PNG of a page or of a deck's slides (one, or all
 * as a .zip), a PowerPoint file of a deck, and the page's Markdown or HTML.
 * The rules, kept apart from the browser work (lib/export-render.ts) and
 * the routes (routes/exports.ts), as for PDFs (lib/pdf-export.ts). Imports
 * og-shot.ts, pdf-export.ts and deck.ts only, so tests load it directly.
 *
 * Who may download is the PDF rule, unchanged: the page's owner always; a
 * viewer only when the owner turned on allow_pdf ("let viewers download"),
 * the page has no view limit, and the viewer could open the page right now
 * (PIN entered, or still on the people list). Speaker notes (PowerPoint
 * notes pages, the Markdown of a deck) are for the signed-in owner only.
 *
 * Images cost browser time, out of the PDFs' share of it (lib/pdf-export.ts
 * pdfLane), and are kept in R2 per page version so asking again is free:
 *   pages/<id>/export/<version>/png-<width>-<screen|full>-<1|2>x-<mark|clean>.png  a page
 *   pages/<id>/export/<version>/slides-<1|2>x-<mark|clean>/<n>.png                 a deck's slides
 *   pages/<id>/export/<version>/layout.json                                        where each slide's text sits (editable PowerPoint)
 * A zip or PowerPoint file is put together from those on each download,
 * streamed, never kept. An update or delete removes them all (forgetShots).
 */

export type ExportFormat = "png" | "zip" | "pptx" | "md" | "html";
export type Scale = 1 | 2;
export type Width = "desktop" | "mobile";
export type PptxMode = "pictures" | "editable";

/** What one download is. Its name (specName) is the token's and the cache's. */
export type ExportSpec =
  | { format: "png"; deck: false; width: Width; full: boolean; scale: Scale; footer: boolean }
  | { format: "png"; deck: true; slide: number; scale: Scale; footer: boolean }
  | { format: "zip"; scale: Scale; footer: boolean }
  | { format: "pptx"; mode: PptxMode; scale: Scale; footer: boolean; notes: boolean }
  | { format: "md"; full: boolean }
  | { format: "html" };

const mark = (footer: boolean) => (footer ? "mark" : "clean");

export function specName(s: ExportSpec): string {
  switch (s.format) {
    case "png":
      return s.deck ? `slide-${s.slide}-${s.scale}x-${mark(s.footer)}` : `png-${s.width}-${s.full ? "full" : "screen"}-${s.scale}x-${mark(s.footer)}`;
    case "zip":
      return `zip-${s.scale}x-${mark(s.footer)}`;
    case "pptx":
      return `pptx-${s.mode}-${s.scale}x-${mark(s.footer)}${s.notes ? "-notes" : ""}`;
    case "md":
      return s.full ? "md-source" : "md-public";
    case "html":
      return "html";
  }
}

export function parseSpec(name: string): ExportSpec | null {
  if (name.length > 60) return null;
  let m: RegExpExecArray | null;
  if ((m = /^png-(desktop|mobile)-(full|screen)-([12])x-(mark|clean)$/.exec(name))) {
    return { format: "png", deck: false, width: m[1] as Width, full: m[2] === "full", scale: Number(m[3]) as Scale, footer: m[4] === "mark" };
  }
  if ((m = /^slide-([1-9]\d{0,2})-([12])x-(mark|clean)$/.exec(name))) {
    return { format: "png", deck: true, slide: Number(m[1]), scale: Number(m[2]) as Scale, footer: m[3] === "mark" };
  }
  if ((m = /^zip-([12])x-(mark|clean)$/.exec(name))) return { format: "zip", scale: Number(m[1]) as Scale, footer: m[2] === "mark" };
  if ((m = /^pptx-(pictures|editable)-([12])x-(mark|clean)(-notes)?$/.exec(name))) {
    return { format: "pptx", mode: m[1] as PptxMode, scale: Number(m[2]) as Scale, footer: m[3] === "mark", notes: m[4] !== undefined };
  }
  if (name === "md-source" || name === "md-public") return { format: "md", full: name === "md-source" };
  if (name === "html") return { format: "html" };
  return null;
}

// --- Keys -----------------------------------------------------------------------

export const exportPrefix = (id: string): string => `pages/${id}/export/`;
const versionDir = (id: string, htmlEtag: string) => `${exportPrefix(id)}${versionFromEtag(htmlEtag)}/`;

/** A page's PNG. */
export function pagePngKey(id: string, htmlEtag: string, s: { width: Width; full: boolean; scale: Scale; footer: boolean }): string {
  return `${versionDir(id, htmlEtag)}png-${s.width}-${s.full ? "full" : "screen"}-${s.scale}x-${mark(s.footer)}.png`;
}

/** The folder of a deck's slide images at one scale, with or without the mark. */
export function slidesDir(id: string, htmlEtag: string, scale: Scale, footer: boolean): string {
  return `${versionDir(id, htmlEtag)}slides-${scale}x-${mark(footer)}/`;
}

export const slideKey = (dir: string, n: number): string => `${dir}${n}.png`;
export const layoutKey = (id: string, htmlEtag: string): string => `${versionDir(id, htmlEtag)}layout.json`;

/** The slide number of a key in slidesDir, or null. */
export function slideOfKey(dir: string, key: string): number | null {
  if (!key.startsWith(dir)) return null;
  const m = /^([1-9]\d{0,2})\.png$/.exec(key.slice(dir.length));
  return m === null ? null : Number(m[1]);
}

// --- Limits ---------------------------------------------------------------------

/** Most slides one image export (all slides, PowerPoint) draws: about two minutes of browser time at 2x. */
export const MAX_EXPORT_SLIDES = 100;
/** A full-page PNG stops at this many device pixels tall (Chrome's own limit is 16,384). */
export const MAX_FULL_HEIGHT_DEVICE_PX = 16_000;
/**
 * …and at this many device pixels in all. A page of noise doesn't compress,
 * and the screenshot arrives whole (base64, then decoded) before its size
 * can be checked: 6M pixels is at most about 24 MB of PNG, which a Worker's
 * 128 MB holds. Desktop: 4,687 CSS px tall at 1x, 1,171 at 2x.
 */
export const MAX_SHOT_DEVICE_PIXELS = 6_000_000;

/** How tall (CSS px) a full-page shot may be at this width and scale. */
export function maxFullHeightCss(widthCss: number, scale: Scale): number {
  return Math.floor(Math.min(MAX_FULL_HEIGHT_DEVICE_PX / scale, MAX_SHOT_DEVICE_PIXELS / (widthCss * scale * scale)));
}
/** A PNG bigger than this isn't kept or sent. */
export const MAX_PNG_BYTES = 30 * 1024 * 1024;
/** What the layout probe may return for one slide, and a layout.json at most. */
export const MAX_PROBE_BYTES = 256 * 1024;
export const MAX_LAYOUT_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Longest one browser run may take for a page, and for a deck of `slides`
 * slides drawn. Measured with the remote browser: about 10 seconds to
 * launch and draw the first slide, then about 1.2 seconds a slide at 2x
 * (0.7 at 1x). These leave room over that, and 100 slides at 2x fit.
 */
export const PAGE_SHOT_TIMEOUT_MS = 30_000;
export function deckShotTimeoutMs(slides: number, scale: Scale, layout: boolean): number {
  const per = (scale === 2 ? 1300 : 800) + (layout ? 150 : 0);
  return Math.min(180_000, 15_000 + per * Math.max(1, slides));
}

export const VIEWPORTS: Record<Width, { width: number; height: number; isMobile: boolean; hasTouch: boolean }> = {
  desktop: { width: 1280, height: 800, isMobile: false, hasTouch: false },
  mobile: { width: 390, height: 844, isMobile: true, hasTouch: true },
};

// --- Options from requests ------------------------------------------------------------

type Raw = Record<string, unknown>;
export type Parsed<T> = { ok: true; value: T } | { ok: false; field: string; error: string };
const bad = (field: string, error: string) => ({ ok: false as const, field, error });

function flag(v: unknown): boolean | undefined | null {
  if (v === undefined || v === null || v === "") return undefined;
  if (v === true || v === "1" || v === "true") return true;
  if (v === false || v === "0" || v === "false") return false;
  return null;
}

export function parseScale(v: unknown, dflt: Scale): Scale | null {
  if (v === undefined || v === null || v === "") return dflt;
  if (v === 1 || v === "1" || v === "1x") return 1;
  if (v === 2 || v === "2" || v === "2x") return 2;
  return null;
}

/** PNG options: width desktop|mobile, full (the whole page), scale 1|2, and for decks slide N or "all". */
export type PngWant = { width: Width; full: boolean; scale: Scale; slide: number | "all" | null };
export function parsePngOptions(o: Raw): Parsed<PngWant> {
  const width = o.width === undefined || o.width === null || o.width === "" ? "desktop" : o.width;
  if (width !== "desktop" && width !== "mobile") return bad("width", 'width must be "desktop" or "mobile"');
  const full = flag(o.full);
  if (full === null) return bad("full", "full must be true or false");
  const scale = parseScale(o.scale, 2);
  if (scale === null) return bad("scale", "scale must be 1 or 2");
  let slide: number | "all" | null = null;
  if (o.slide !== undefined && o.slide !== null && o.slide !== "") {
    if (o.slide === "all") slide = "all";
    else {
      const n = typeof o.slide === "number" ? o.slide : typeof o.slide === "string" && /^\d{1,4}$/.test(o.slide) ? Number(o.slide) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > 300) return bad("slide", 'slide must be a slide number (1 to 300) or "all"');
      slide = n;
    }
  }
  return { ok: true, value: { width, full: full ?? false, scale, slide } };
}

export type PptxWant = { mode: PptxMode; scale: Scale; notes: boolean };
export function parsePptxOptions(o: Raw): Parsed<PptxWant> {
  const mode = o.mode === undefined || o.mode === null || o.mode === "" ? "pictures" : o.mode;
  if (mode !== "pictures" && mode !== "editable") return bad("mode", 'mode must be "pictures" or "editable"');
  const scale = parseScale(o.scale, 2);
  if (scale === null) return bad("scale", "scale must be 1 or 2");
  const notes = flag(o.notes);
  if (notes === null) return bad("notes", "notes must be true or false");
  return { ok: true, value: { mode, scale, notes: notes ?? false } };
}

// --- Download links ---------------------------------------------------------------

export const EXPORT_LINK_TTL_SECONDS = 15 * 60;

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function linkMac(secret: string, id: string, version: string, name: string, expSec: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  // Its own purpose label: never valid as a PDF link, a grant, or anything else signed with the secret.
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`aired-export-link:v1:${id}:${version}:${name}:${expSec}`))));
}

/** A download link's `t`: `<spec>.<version>.<expiry>.<HMAC>`, for one export of one version. */
export async function exportLinkToken(secret: string, id: string, htmlEtag: string, spec: ExportSpec, expSec: number): Promise<string> {
  const version = versionFromEtag(htmlEtag);
  const name = specName(spec);
  return `${name}.${version}.${expSec}.${await linkMac(secret, id, version, name, expSec)}`;
}

export async function readExportLinkToken(secret: string, id: string, token: string, nowSec: number): Promise<{ spec: ExportSpec; version: string } | null> {
  if (token.length > 200) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [name, version, expPart, sig] = parts as [string, string, string, string];
  const spec = parseSpec(name);
  if (spec === null || !/^[A-Za-z0-9]{1,12}$/.test(version) || !/^\d{1,12}$/.test(expPart)) return null;
  const expSec = Number(expPart);
  if (expSec <= nowSec) return null;
  const want = await linkMac(secret, id, version, name, expSec);
  if (want.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0 ? { spec, version } : null;
}

// --- The viewer's Download menu -------------------------------------------------------

export type DownloadLink = { label: string; href: string; /** "slide": the badge's script adds the slide showing. */ slide?: boolean };

/** What the page is, from its stored HTML (no sidecar read on every view). */
export function servedKind(html: string): { deck: boolean; markdown: boolean } {
  return {
    deck: html.includes('<script id="aired-deck-js">'),
    markdown: /<meta name="generator" content="aired markdown">/.test(html),
  };
}

/**
 * The viewer's Download menu, or [] when viewers can't download this page
 * (same rule and same grant as the PDF button: lib/pdf-export.ts).
 */
export async function viewerDownloadLinks(
  origin: string,
  page: PdfPage & { id: string; pin: string | null },
  kind: { deck: boolean; markdown: boolean },
  secret: string | undefined,
  nowSec: number,
): Promise<DownloadLink[]> {
  if (!viewerPdfAllowed(page)) return [];
  let grant = "";
  if (page.pin !== null) {
    if (!secret) return [];
    grant = encodeURIComponent(await pdfViewerGrant(secret, page.id, page.pin, nowSec + PDF_GRANT_TTL_SECONDS));
  }
  const base = `${origin}/p/${encodeURIComponent(page.id)}`;
  const q = (path: string, params: string) => {
    const all = [params, grant !== "" ? `g=${grant}` : ""].filter((x) => x !== "").join("&");
    return `${base}/${path}${all !== "" ? `?${all}` : ""}`;
  };
  const links: DownloadLink[] = [{ label: "PDF", href: q("pdf", "") }];
  if (kind.deck) {
    links.push({ label: "This slide (PNG)", href: q("png", ""), slide: true });
    links.push({ label: "All slides (ZIP)", href: q("png", "slide=all") });
    links.push({ label: "PowerPoint", href: q("pptx", "") });
  } else {
    links.push({ label: "Image (PNG)", href: q("png", "full=1&scale=1") });
  }
  links.push(kind.markdown ? { label: "Markdown", href: q("source", "") } : { label: "HTML", href: q("source", "") });
  return links;
}

// --- What the browser draws --------------------------------------------------------

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * For screenshots: aired's own controls hidden, animations and transitions
 * at their end state (a slide caught mid-animation looks broken), and the
 * caret off.
 */
const SHOT_CSS = `.aired-deck-ui,.aired-toast,#__aired-bar,#__aired-pdf{display:none!important}
html.aired-idle,html.aired-idle *{cursor:auto!important}
*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:1ms!important;animation-delay:0s!important;animation-iteration-count:1!important;caret-color:transparent!important}
.aired-export-mark{position:fixed;right:16px;bottom:12px;z-index:2147483647;padding:5px 9px;border-radius:6px;background:rgba(255,255,255,.82);color:#55555c;font:500 12px/1 -apple-system,BlinkMacSystemFont,'Inter','Segoe UI',sans-serif;pointer-events:none}
.aired-export-foot{display:block;clear:both;margin:0;padding:18px 16px;text-align:center;color:#8a8a90;background:transparent;font:500 12px/1 -apple-system,BlinkMacSystemFont,'Inter','Segoe UI',sans-serif}`;

function intoHead(html: string, tag: string): string {
  return beforeFirst(html, "</head>", tag) ?? tag + html;
}

/** Before the last </body> (lastIndexOf, not a quadratic (?![\s\S]*<\/body>) lookahead). */
function beforeBodyEnd(html: string, markup: string): string {
  return beforeLast(html, "</body>", markup) ?? html + markup;
}

/**
 * The stored HTML as the browser should draw it for an image. Free images
 * get the "Made with aired" mark: in the corner of a slide or the first
 * screen, as a line under a full page.
 */
export function shotHtml(html: string, opts: { footer: boolean; full: boolean }): string {
  let out = intoHead(html, `<style id="aired-export-css">${SHOT_CSS}</style>`);
  if (opts.footer) {
    out = beforeBodyEnd(out, opts.full ? `<p class="aired-export-foot">${escapeHtml(FOOTER_TEXT)}</p>` : `<div class="aired-export-mark">${escapeHtml(FOOTER_TEXT)}</div>`);
  }
  return out;
}

// --- Markdown and HTML -------------------------------------------------------------

/** Front matter keys a viewer's copy keeps: what the page itself shows or is drawn with. */
export const PUBLIC_FRONT_MATTER = new Set(["title", "description", "lang", "theme", "type"]);

/**
 * A Markdown source as a viewer may have it: no speaker notes, no HTML
 * comments (in a doc they're hidden, in a deck they're notes), and only
 * the front matter keys the page shows (PUBLIC_FRONT_MATTER); a deck keeps
 * `type: deck` so it stays one. The owner gets the source as published
 * (aired pull).
 */
export function publicMarkdown(source: string, kind: "doc" | "deck"): string {
  const text = source.replace(/^﻿/, "");
  const { body } = splitFrontMatter(text);
  const front = text.slice(0, text.length - body.length);
  // Line by line, but a value that opens a quote without closing it may
  // run on (YAML would read the next lines into it), so nothing from that
  // line on is kept: a later "title:" could be part of a private value.
  const kept: string[] = [];
  for (const line of front.split(/\r?\n/)) {
    if (/^-{3,}\s*$/.test(line) || line.trim() === "") continue;
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (m === null) break;
    const value = m[2]!.trim();
    const q = value[0];
    if ((q === '"' || q === "'") && (value.length < 2 || value[value.length - 1] !== q)) break;
    if (PUBLIC_FRONT_MATTER.has(m[1]!.toLowerCase())) kept.push(line);
  }
  if (kind === "deck" && !kept.some((l) => /^type\s*:/i.test(l))) kept.unshift("type: deck");
  const head = kept.length > 0 ? `---\n${kept.join("\n")}\n---\n` : "";
  if (kind === "doc") return head + takeComments(body).text;
  const slides = splitSlides(body).map((s) => slideNotes(s).body);
  return head + slides.join("\n\n---\n\n") + "\n";
}

// --- Files --------------------------------------------------------------------------

/** The download's file name, from the page's title like a PDF's: `q3-review-slide-3.png`. */
export function exportFilename(title: string | null, id: string, spec: ExportSpec): string {
  const base = pdfFilename(title, id, false).replace(/\.pdf$/, "");
  switch (spec.format) {
    case "png":
      return spec.deck ? `${base}-slide-${spec.slide}.png` : `${base}${spec.width === "mobile" ? "-mobile" : ""}.png`;
    case "zip":
      return `${base}-slides.zip`;
    case "pptx":
      return `${base}${spec.notes ? "-notes" : ""}.pptx`;
    case "md":
      return `${base}.md`;
    case "html":
      return `${base}.html`;
  }
}

export const CONTENT_TYPES: Record<ExportFormat, string> = {
  png: "image/png",
  zip: "application/zip",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
};

/** A PNG's first bytes, so a broken render is never kept or served. */
export function looksLikePng(bytes: Uint8Array): boolean {
  return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

/** A PNG's pixel size, from its IHDR chunk. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!looksLikePng(bytes) || bytes.length < 24) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}
