/**
 * Custom thumbnails: the image a page shows in the owner's dashboard grid
 * and as its link preview (og:image), instead of the automatic screenshot.
 * Rules only, importing brand-kit.ts for the image header reader (itself
 * free of runtime imports), so tests load this directly.
 *
 * Two kinds (pages.thumb, migrations/0036_transfers_thumbnails.sql):
 *   - upload: a PNG, JPEG or WebP the owner sends. Never SVG (it's a
 *     document that can run script). Checked by its bytes, not by what the
 *     upload claims: the magic number, the file's own structure (PNG chunks
 *     with IHDR first and IEND last, JPEG markers from SOI to EOI, WebP's
 *     RIFF length), its size in pixels within THUMB_LIMITS. Metadata goes:
 *     EXIF and XMP (camera, GPS location, editing history), text chunks and
 *     comments are stripped, so a phone photo can't publish where it was
 *     taken. Stored at pages/<id>/thumb and served as that type only, with
 *     nosniff and a CSP that runs nothing.
 *   - moment: the screenshotter (og-render.ts) scrolls to `scroll` pixels,
 *     or shows slide `slide` of a deck, before it shoots. Kept across
 *     updates: each new version is shot at the same moment.
 *
 * Which pages may show it in public is unchanged (og-shot.ts shotAllowed):
 * a page with a PIN, a list of people or a view limit keeps the title card
 * at /og/:id, whatever the owner set. The owner always sees it on their tile.
 */

import type { PageThumb } from "@aired/core";
import { imageSize } from "./brand-kit.ts";

export type ThumbType = "image/png" | "image/jpeg" | "image/webp";

export const THUMB_LIMITS = {
  /** Largest upload, in bytes (before metadata is stripped). */
  maxBytes: 3 * 1024 * 1024,
  /** Smallest and largest side, in pixels. */
  minWidth: 200,
  minHeight: 100,
  maxSide: 6000,
  /** Largest image, in pixels: 4096×4096 (a 6000×6000 PNG would decode to 144 MB in every browser that draws it). */
  maxPixels: 4096 * 4096,
  /** Furthest scroll position a moment may ask for, in CSS pixels. */
  maxScroll: 50_000,
  /** Highest slide number a moment may ask for. */
  maxSlide: 500,
};

export const thumbKey = (id: string): string => `pages/${id}/thumb`;

export type ThumbCheck =
  | { ok: true; type: ThumbType; bytes: Uint8Array; width: number; height: number }
  | { ok: false; status: 413 | 415 | 422; code: "payload_too_large" | "unsupported_media_type" | "invalid_image"; error: string };

const fail = (status: 413 | 415 | 422, code: "payload_too_large" | "unsupported_media_type" | "invalid_image", error: string): ThumbCheck => ({ ok: false, status, code, error });

/** The real type of the bytes, PNG, JPEG or WebP only, or null. */
export function sniffThumb(b: Uint8Array): ThumbType | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

const LABEL: Record<ThumbType, string> = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP" };

/**
 * An uploaded thumbnail, checked and cleaned. The bytes returned are what to
 * store: the same image with its metadata removed.
 */
export function checkThumb(bytes: Uint8Array): ThumbCheck {
  if (bytes.length === 0) return fail(422, "invalid_image", "The image file is empty.");
  if (bytes.length > THUMB_LIMITS.maxBytes) {
    return fail(413, "payload_too_large", `The image is ${(bytes.length / 1024 / 1024).toFixed(1)} MB; the limit is ${THUMB_LIMITS.maxBytes / 1024 / 1024} MB. Export a smaller JPEG or WebP.`);
  }
  const type = sniffThumb(bytes);
  if (type === null) return fail(415, "unsupported_media_type", "The thumbnail must be a PNG, JPEG or WebP image (SVG isn't allowed).");
  const label = LABEL[type];
  const cleaned = type === "image/png" ? cleanPng(bytes) : type === "image/jpeg" ? cleanJpeg(bytes) : cleanWebp(bytes);
  if (cleaned === null) return fail(422, "invalid_image", `That ${label} file is damaged or isn't a plain image. Export it again.`);
  const size = imageSize(type, cleaned);
  if (size === null) return fail(422, "invalid_image", `Couldn't read the ${label}'s size. Export it again.`);
  const { width, height } = size;
  if (width < THUMB_LIMITS.minWidth || height < THUMB_LIMITS.minHeight) {
    return fail(422, "invalid_image", `The image is ${width}×${height}; a thumbnail needs at least ${THUMB_LIMITS.minWidth}×${THUMB_LIMITS.minHeight} pixels (1200×630 is ideal).`);
  }
  if (width > THUMB_LIMITS.maxSide || height > THUMB_LIMITS.maxSide || width * height > THUMB_LIMITS.maxPixels) {
    return fail(422, "invalid_image", `The image is ${width}×${height}; the most is ${THUMB_LIMITS.maxSide} pixels a side and ${(THUMB_LIMITS.maxPixels / 1_000_000).toFixed(1)} million pixels (1200×630 is ideal).`);
  }
  return { ok: true, type, bytes: cleaned, width, height };
}

const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0;
const u32le = (b: Uint8Array, i: number) => (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)) >>> 0;
const tag = (b: Uint8Array, i: number) => String.fromCharCode(b[i]!, b[i + 1]!, b[i + 2]!, b[i + 3]!);

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** PNG chunks that carry text, dates or EXIF: removed. Everything else (pixels, palette, colour profile) stays. */
const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);

/**
 * A PNG walked chunk by chunk: IHDR first, IEND last with nothing after it,
 * every chunk inside the file, chunk names letters only. Metadata chunks go.
 * Null when it isn't a well-formed PNG.
 */
export function cleanPng(b: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8;
  let first = true;
  for (let n = 0; n < 100_000; n++) {
    if (i + 12 > b.length) return null;
    const len = u32be(b, i);
    const name = tag(b, i + 4);
    if (!/^[A-Za-z]{4}$/.test(name) || len > b.length - i - 12) return null;
    if (first && (name !== "IHDR" || len !== 13)) return null;
    first = false;
    const end = i + 12 + len;
    if (!PNG_DROP.has(name)) parts.push(b.subarray(i, end));
    i = end;
    if (name === "IEND") return i === b.length ? concat(parts) : null;
  }
  return null;
}

/**
 * A JPEG walked marker by marker from SOI to the start of scan, then to its
 * EOI, which must end the file. APP1 (EXIF, XMP), APP3 to APP13, APP15 and
 * comments go; APP0 (JFIF), APP2 (colour profile) and APP14 (Adobe colour
 * transform) stay. Null when it isn't a well-formed JPEG.
 */
export function cleanJpeg(b: Uint8Array): Uint8Array | null {
  if (b.length < 4 || b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return null;
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2;
  let frame = false;
  for (let n = 0; n < 10_000; n++) {
    if (i + 4 > b.length || b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return null;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (len < 2 || i + 2 + len > b.length) return null;
    const end = i + 2 + len;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) frame = true;
    if (marker === 0xda) {
      // Start of scan: the entropy-coded data and any later scans run to the EOI.
      if (!frame) return null;
      parts.push(b.subarray(i));
      return concat(parts);
    }
    const drop = marker === 0xfe || marker === 0xe1 || (marker >= 0xe3 && marker <= 0xed) || marker === 0xef;
    if (!drop) parts.push(b.subarray(i, end));
    i = end;
  }
  return null;
}

/** WebP chunks that carry metadata: removed (and their VP8X flags cleared). */
const WEBP_DROP = new Set(["EXIF", "XMP "]);

/**
 * A WebP: RIFF length matching the file, chunks inside it, one image chunk
 * (VP8, VP8L, or VP8X with ANIM or VP8 frames). EXIF and XMP chunks go.
 * Null when it isn't a well-formed WebP.
 */
export function cleanWebp(b: Uint8Array): Uint8Array | null {
  if (b.length < 20 || u32le(b, 4) + 8 !== b.length) return null;
  const parts: Uint8Array[] = [];
  let i = 12;
  let image = false;
  let vp8x: Uint8Array | null = null;
  for (let n = 0; n < 10_000 && i < b.length; n++) {
    if (i + 8 > b.length) return null;
    const name = tag(b, i);
    const len = u32le(b, i + 4);
    if (!/^[A-Z0-9 ]{4}$/i.test(name) || len > b.length - i - 8) return null;
    const end = i + 8 + len + (len & 1);
    if (end > b.length) return null;
    if (name === "VP8 " || name === "VP8L" || name === "ANMF") image = true;
    if (name === "VP8X") {
      if (len < 10) return null;
      // A copy whose EXIF (0x08) and XMP (0x04) flags are cleared.
      vp8x = b.slice(i, end);
      vp8x[8] = vp8x[8]! & ~0x0c;
      parts.push(vp8x);
    } else if (!WEBP_DROP.has(name)) {
      parts.push(b.subarray(i, end));
    }
    i = end;
  }
  if (i !== b.length || !image) return null;
  const body = concat(parts);
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  const size = body.length + 4;
  head[4] = size & 0xff; head[5] = (size >> 8) & 0xff; head[6] = (size >> 16) & 0xff; head[7] = (size >>> 24) & 0xff;
  return concat([head, body]);
}

/** A new thumbnail version: 12 random letters and digits. */
export function newThumbVersion(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  const r = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(r, (x) => abc[x % abc.length]).join("");
}

export type MomentInput = { ok: true; scroll: number; slide: number | null } | { ok: false; error: string; field: string };

/** A moment from a request: {scroll} in CSS pixels, or {slide} (1 is the first). */
export function parseMoment(body: Record<string, unknown>): MomentInput {
  const { scroll, slide } = body;
  if (slide !== undefined && slide !== null) {
    if (typeof slide !== "number" || !Number.isInteger(slide) || slide < 1 || slide > THUMB_LIMITS.maxSlide) {
      return { ok: false, error: `slide is a slide number, 1 to ${THUMB_LIMITS.maxSlide}`, field: "slide" };
    }
    if (scroll !== undefined && scroll !== null && scroll !== 0) return { ok: false, error: "Send scroll or slide, not both", field: "scroll" };
    return { ok: true, scroll: 0, slide };
  }
  if (scroll === undefined || scroll === null) return { ok: false, error: "Send scroll (pixels from the top) or slide (a slide number)", field: "scroll" };
  if (typeof scroll !== "number" || !Number.isInteger(scroll) || scroll < 0 || scroll > THUMB_LIMITS.maxScroll) {
    return { ok: false, error: `scroll is whole pixels from the top, 0 to ${THUMB_LIMITS.maxScroll}`, field: "scroll" };
  }
  return { ok: true, scroll, slide: null };
}

/**
 * The `?v=` on og:image and the tile URL: from the page HTML's etag
 * (og-shot.ts versionFromEtag) for the automatic screenshot, the upload's own
 * version for an upload, and both for a moment (a new version of the page is
 * a new picture, and so is a new moment).
 */
export function imageVersion(htmlVersion: string, thumb: PageThumb | null | undefined): string {
  if (thumb === null || thumb === undefined) return htmlVersion;
  if (thumb.kind === "upload") return `u${thumb.v}`;
  return `${htmlVersion.slice(0, 8)}m${thumb.v.slice(0, 6)}`;
}

/** The thumbnail as the API answers it. */
export function thumbOut(thumb: PageThumb | null | undefined): Record<string, unknown> {
  if (thumb === null || thumb === undefined) return { kind: "auto" };
  if (thumb.kind === "upload") return { kind: "upload", type: thumb.type, version: thumb.v };
  return { kind: "moment", ...(thumb.slide !== null ? { slide: thumb.slide } : { scroll: thumb.scroll }), version: thumb.v };
}

/** Headers for serving an uploaded thumbnail: an image only, never a document. */
export function thumbHeaders(type: ThumbType, cacheControl: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Content-Type": type,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Content-Disposition": "inline",
    ...extra,
  };
}

/** The script that puts a page at its moment before the shot: a deck's slide through its own viewer (#/n), else a scroll. */
export function momentScript(thumb: Extract<PageThumb, { kind: "moment" }>): string {
  if (thumb.slide !== null) {
    const n = thumb.slide;
    return `new Promise(function(done){var n=${n},t0=Date.now();location.hash="#/"+n;
function el(){return document.querySelector('[data-aired-slide="'+n+'"]')}
(function wait(){var e=el();if(e&&!e.classList.contains("aired-off")){requestAnimationFrame(function(){requestAnimationFrame(function(){done(true)})})}
else if(Date.now()-t0>1500)done(false);else setTimeout(wait,16)})()})`;
  }
  return `new Promise(function(done){window.scrollTo(0,${thumb.scroll});requestAnimationFrame(function(){requestAnimationFrame(function(){done(true)})})})`;
}
