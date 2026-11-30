import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { underBurstLimit } from "../lib/burst-limit.js";
import { siteOrigin } from "../lib/origin.ts";
import { apiError } from "../lib/errors.ts";
import { loadPage, type LoadedPage } from "../lib/page-write.ts";
import { readSidecar, type DocSidecar } from "../lib/page-content.ts";
import { BrowserUnavailable } from "../lib/browser-budget.ts";
import { versionFromEtag } from "../lib/og-shot.ts";
import { PDF_LINK_TTL_SECONDS, PDF_MAX_HTML_BYTES, paperFor, parsePaper, pdfFilename, pdfLinkToken, viewerPdfAllowed } from "../lib/pdf-export.ts";
import { topLevelSections } from "../lib/deck.ts";
import {
  CONTENT_TYPES,
  EXPORT_LINK_TTL_SECONDS,
  MAX_EXPORT_SLIDES,
  MAX_LAYOUT_FILE_BYTES,
  MAX_PNG_BYTES,
  PAGE_SHOT_TIMEOUT_MS,
  deckShotTimeoutMs,
  exportFilename,
  exportLinkToken,
  layoutKey,
  looksLikePng,
  pagePngKey,
  parsePngOptions,
  parsePptxOptions,
  pngSize,
  publicMarkdown,
  readExportLinkToken,
  shotHtml,
  slideKey,
  slideOfKey,
  slidesDir,
  specName,
  type ExportFormat,
  type ExportSpec,
  type Scale,
} from "../lib/export-formats.ts";
import { renderDeck, renderPagePng } from "../lib/export-render.ts";
import { parseSlideLayout, type SlideLayout } from "../lib/slide-layout.ts";
import { pptxEntries, type PptxSlide } from "../lib/pptx.ts";
import { crc32, zipStream, type ZipEntry } from "../lib/zip.ts";
import { FOOTER_TEXT } from "../lib/pdf-export.ts";
import { UNAVAILABLE, PdfTooBig, callerOf, footerFor, makePdf, viewerUnlocked, LOCKED_MESSAGE, NOTES_MESSAGE, type Caller } from "./pdf.ts";
import { ownerAccess, pageFor, sentUpdateToken } from "../lib/pages-service.ts";

/**
 * Exports besides PDF (rules in lib/export-formats.ts, the browser in
 * lib/export-render.ts):
 *
 *   GET  /p/:id/png      a PNG: a page (?width=desktop|mobile, ?full=1, ?scale=1|2)
 *                        or a deck's slide (?slide=N), or all slides as a .zip (?slide=all).
 *   GET  /p/:id/pptx     a deck as PowerPoint: ?mode=pictures|editable, ?scale=1|2, ?notes=1 (owner only).
 *   GET  /p/:id/source   the page's Markdown when it was published from Markdown, else its HTML (?format=md|html).
 *   GET  /p/:id/<any>?t=…  a download link from the route below: one export of one version, for 15 minutes, never a new render.
 *   POST /api/pages/:id/export  the owner (update token or signed in) gets a download link for
 *                        { format: "png"|"pptx"|"pdf"|"md"|"html", … } (CLI `aired export`, export_page).
 *
 * Who may download is the PDF rule (routes/pdf.ts): the signed-in owner,
 * or a viewer who could open the page right now when the owner allows
 * downloads (allow_pdf) and the page has no view limit. A locked page
 * gives one refusal whatever is asked. An export never counts a view.
 * Same hourly limit as PDFs (TIERS.pdf), the same per-minute guard on new
 * renders (PDF_BURST) and the same share of browser time.
 */
const exportsRouter = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
export const DOWNLOADS_OFF_MESSAGE = "The owner of this page hasn't turned on downloads.";

/** Why an export can't be made, as a status, an API code and words. */
class ExportError extends Error {
  readonly status: 400 | 403 | 404 | 410 | 413 | 422 | 502 | 503;
  readonly code: string;
  constructor(status: ExportError["status"], code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const GONE = () => new ExportError(410, "link_expired", "This download link has expired. Ask for a new one.");

type Want =
  | { format: "png"; width: "desktop" | "mobile"; full: boolean; scale: Scale; slide: number | "all" | null }
  | { format: "pptx"; mode: "pictures" | "editable"; scale: Scale; notes: boolean }
  | { format: "md"; full: boolean }
  | { format: "html"; full: boolean }
  | { format: "source"; full: boolean };

type Made = {
  spec: ExportSpec;
  body: ReadableStream<Uint8Array> | Uint8Array;
  bytes: number;
  htmlEtag: string;
  cached: boolean;
  /** For the API's answer. */
  info: Record<string, unknown>;
};

type Ctx = Context<AppBindings>;

function deckSlides(sidecar: DocSidecar | null, html: string | null): number {
  if (sidecar?.kind === "deck" && sidecar.slides > 0) return sidecar.slides;
  return html !== null ? topLevelSections(html).length : 0;
}

async function readHtml(c: Ctx, id: string): Promise<{ html: string; etag: string }> {
  const obj = await c.env.PAGES_BUCKET.get(`pages/${id}/index.html`);
  if (obj === null) throw new ExportError(404, "not_found", "Page not found");
  const html = await obj.text();
  if (new TextEncoder().encode(html).byteLength > PDF_MAX_HTML_BYTES) throw new ExportError(413, "too_large", "This page is too big to export.");
  return { html, etag: obj.etag };
}

async function burst(c: Ctx, caller: Caller): Promise<void> {
  if (!(await underBurstLimit(c.env.PDF_BURST, caller.key))) throw new BrowserUnavailable("busy", 60);
}

type Shot = { key: string; size: number; crc: number };

/** The slide images kept for this version at this scale, by slide number. */
async function keptSlides(c: Ctx, dir: string): Promise<Map<number, Shot>> {
  const out = new Map<number, Shot>();
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const listed = await c.env.PAGES_BUCKET.list({ prefix: dir, limit: 1000, include: ["customMetadata"], ...(cursor !== undefined ? { cursor } : {}) } as R2ListOptions);
    for (const o of listed.objects) {
      const n = slideOfKey(dir, o.key);
      const crc = Number(o.customMetadata?.crc);
      if (n === null || !Number.isInteger(crc) || crc < 0 || !(o.size > 0)) continue;
      out.set(n, { key: o.key, size: o.size, crc });
    }
    if (!listed.truncated) break;
    cursor = (listed as { cursor?: string }).cursor;
    if (cursor === undefined) break;
  }
  return out;
}

/**
 * A deck's slide images (all of `need`) at this scale, and with `layout`
 * every slide's layout plus images of the slides that aren't simple: from
 * R2 when kept, else drawn now (if `render`) and kept.
 */
async function deckAssets(
  c: Ctx,
  page: LoadedPage,
  etag: string,
  total: number,
  o: { scale: Scale; footer: boolean; need: Set<number>; layout: boolean },
  caller: Caller,
  render: boolean,
): Promise<{ shots: Map<number, Shot>; layouts: SlideLayout[] | null; cached: boolean }> {
  const id = page.row.id;
  const dir = slidesDir(id, etag, o.scale, o.footer);
  const shots = await keptSlides(c, dir);
  let layouts: SlideLayout[] | null = null;
  if (o.layout) {
    const kept = await c.env.PAGES_BUCKET.get(layoutKey(id, etag));
    // Never read a layout file bigger than any this code writes.
    if (kept !== null && kept.size <= MAX_LAYOUT_FILE_BYTES) {
      try {
        const raw: unknown = JSON.parse(await kept.text());
        if (Array.isArray(raw) && raw.length === total) layouts = raw.map(parseSlideLayout);
      } catch {
        layouts = null;
      }
    }
  }
  const need = new Set(o.need);
  if (layouts !== null) layouts.forEach((l, i) => !l.simple && need.add(i + 1));
  const missing = [...need].filter((n) => !shots.has(n));
  if (missing.length === 0 && (!o.layout || layouts !== null)) return { shots, layouts, cached: true };
  if (!render) throw GONE();

  const { html, etag: htmlEtag } = await readHtml(c, id);
  if (htmlEtag !== etag) throw new ExportError(503, "unavailable", "The page changed while exporting. Try again.");
  await burst(c, caller);
  const drawn = o.layout && layouts === null ? total : missing.length;
  const t0 = Date.now();
  let bytesOut = 0;
  const written: string[] = [];
  const raw = await renderDeck(
    c.env,
    id,
    shotHtml(html, { footer: o.footer, full: false }),
    {
      scale: o.scale,
      total,
      shoot: new Set(missing),
      have: new Set(shots.keys()),
      layout: o.layout && layouts === null,
      onShot: async (n, png) => {
        if (!looksLikePng(png) || png.byteLength > MAX_PNG_BYTES) throw new Error(`slide ${n} isn't a usable PNG`);
        const crc = crc32(png);
        const key = slideKey(dir, n);
        await c.env.PAGES_BUCKET.put(key, png, { httpMetadata: { contentType: "image/png" }, customMetadata: { html: etag, crc: String(crc) } });
        written.push(key);
        shots.set(n, { key, size: png.byteLength, crc });
        bytesOut += png.byteLength;
      },
    },
    caller,
    deckShotTimeoutMs(drawn, o.scale, o.layout),
  );
  if (o.layout && layouts === null) {
    layouts = raw.map((r) => parseSlideLayout(r));
    // renderDeck keeps the layouts within MAX_LAYOUT_FILE_BYTES, so this always fits.
    const json = JSON.stringify(raw.map((r) => r ?? null));
    if (json.length <= MAX_LAYOUT_FILE_BYTES) {
      try {
        await c.env.PAGES_BUCKET.put(layoutKey(id, etag), json, { httpMetadata: { contentType: "application/json" }, customMetadata: { html: etag } });
        written.push(layoutKey(id, etag));
      } catch (err) {
        console.error("export layout write failed", { id, err: String(err) });
      }
    }
  }
  // Updated or deleted while the browser ran (forgetShots ran before these
  // writes): drop them rather than leave files for a version that's gone.
  const now = await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`);
  if (now === null || now.etag !== etag) {
    if (written.length > 0) await c.env.PAGES_BUCKET.delete(written).catch(() => {});
    throw new ExportError(503, "unavailable", "The page changed while exporting. Try again.");
  }
  console.log({ event: "export", id, what: o.layout ? "deck-layout" : "deck", scale: o.scale, slides: drawn, ms: Date.now() - t0, bytes: bytesOut });
  for (const n of need) if (!shots.has(n)) throw new ExportError(502, "export_failed", `Slide ${n} didn't draw. Try again.`);
  return { shots, layouts, cached: false };
}

const r2Image = (c: Ctx, s: Shot) => ({
  size: s.size,
  crc: s.crc,
  open: async () => (await c.env.PAGES_BUCKET.get(s.key))?.body ?? null,
});

/** What a request asks for, as one export of this page: the format checked against what the page is. */
async function specFor(c: Ctx, page: LoadedPage, sidecar: DocSidecar | null, want: Want): Promise<ExportSpec> {
  const deck = sidecar?.kind === "deck";
  if (want.format === "md" || want.format === "html" || want.format === "source") {
    const md = want.format === "md" || (want.format === "source" && sidecar?.format === "markdown");
    if (!md) return { format: "html" };
    if (sidecar === null || sidecar.format !== "markdown") throw new ExportError(422, "not_markdown", "This page wasn't published from Markdown. Ask for html instead.");
    return { format: "md", full: want.full };
  }
  const footer = await footerFor(c, page.row.ownerId);
  if (want.format === "pptx") {
    if (!deck) throw new ExportError(422, "not_a_deck", "PowerPoint is for decks. This page isn't one: export png or pdf instead.");
    return { format: "pptx", mode: want.mode, scale: want.scale, footer, notes: want.notes };
  }
  if (!deck) {
    if (want.slide !== null) throw new ExportError(400, "invalid_input", "This page isn't a deck, so it has no slides. Leave slide out.");
    return { format: "png", deck: false, width: want.width, full: want.full, scale: want.scale, footer };
  }
  if (want.slide === "all") return { format: "zip", scale: want.scale, footer };
  return { format: "png", deck: true, slide: want.slide ?? 1, scale: want.scale, footer };
}

/**
 * Make (or find) one export of the page's live version. `render` false
 * (a download link) only serves what's kept: never a browser.
 */
async function produce(c: Ctx, page: LoadedPage, sidecar: DocSidecar | null, spec: ExportSpec, caller: Caller, render: boolean, linkVersion?: string): Promise<Made> {
  const id = page.row.id;
  const head = await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`);
  if (head === null) throw new ExportError(404, "not_found", "Page not found");
  const etag = head.etag;
  if (linkVersion !== undefined && versionFromEtag(etag) !== linkVersion) throw new ExportError(410, "link_expired", "The page has changed since this link was made. Ask for a new one.");
  const kind = sidecar?.kind ?? "page";
  const deck = kind === "deck";

  // Markdown and HTML: no browser.
  if (spec.format === "md") {
    if (sidecar === null || sidecar.format !== "markdown") throw render ? new ExportError(422, "not_markdown", "This page wasn't published from Markdown.") : GONE();
    const bytes = new TextEncoder().encode(spec.full ? sidecar.source : publicMarkdown(sidecar.source, sidecar.kind));
    return { spec, body: bytes, bytes: bytes.byteLength, htmlEtag: etag, cached: true, info: { kind } };
  }
  if (spec.format === "html") {
    const obj = await c.env.PAGES_BUCKET.get(`pages/${id}/index.html`);
    if (obj === null) throw new ExportError(404, "not_found", "Page not found");
    const bytes = new Uint8Array(await obj.arrayBuffer());
    return { spec, body: bytes, bytes: bytes.byteLength, htmlEtag: obj.etag, cached: true, info: { kind } };
  }

  // A page's PNG.
  if (spec.format === "png" && !spec.deck) {
    if (deck) throw render ? new ExportError(400, "invalid_input", "This page is a deck: ask for a slide.") : GONE();
    const hit = await c.env.PAGES_BUCKET.get(pagePngKey(id, etag, spec));
    if (hit !== null) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      if (looksLikePng(bytes)) return { spec, body: bytes, bytes: bytes.byteLength, htmlEtag: etag, cached: true, info: { kind, ...dims(bytes) } };
    }
    if (!render) throw GONE();
    const { html, etag: htmlEtag } = await readHtml(c, id);
    await burst(c, caller);
    const t0 = Date.now();
    const bytes = await renderPagePng(c.env, id, shotHtml(html, { footer: spec.footer, full: spec.full }), spec, caller, PAGE_SHOT_TIMEOUT_MS);
    if (!looksLikePng(bytes)) throw new ExportError(502, "export_failed", "The image didn't finish. Try again; if it keeps failing, run check_page: the page may hang the browser.");
    if (bytes.byteLength > MAX_PNG_BYTES) throw new ExportError(413, "too_large", "The image came out too big. Try scale 1, or the first screen only.");
    console.log({ event: "export", id, what: specName(spec), ms: Date.now() - t0, bytes: bytes.byteLength });
    try {
      // The page may have been updated while the browser ran: keep only an image of the live version.
      const current = await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`);
      if (current !== null && current.etag === htmlEtag) await c.env.PAGES_BUCKET.put(pagePngKey(id, htmlEtag, spec), bytes, { httpMetadata: { contentType: "image/png" }, customMetadata: { html: htmlEtag } });
    } catch (err) {
      console.error("export cache write failed", { id, err: String(err) });
    }
    return { spec, body: bytes, bytes: bytes.byteLength, htmlEtag, cached: false, info: { kind, ...dims(bytes) } };
  }

  // A deck from here on.
  if (!deck) throw render ? new ExportError(422, "not_a_deck", "This page isn't a deck.") : GONE();
  const total = deckSlides(sidecar, null);
  if (total === 0) throw new ExportError(422, "not_a_deck", "This deck has no slides.");
  const all = () => new Set(Array.from({ length: total }, (_, i) => i + 1));

  if (spec.format === "png") {
    if (spec.slide > total) throw render ? new ExportError(400, "invalid_input", `This deck has ${total} slide${total === 1 ? "" : "s"}.`) : GONE();
    const got = await deckAssets(c, page, etag, total, { scale: spec.scale, footer: spec.footer, need: new Set([spec.slide]), layout: false }, caller, render);
    const obj = await c.env.PAGES_BUCKET.get(got.shots.get(spec.slide)!.key);
    if (obj === null) throw render ? new ExportError(502, "export_failed", "The image didn't finish. Try again.") : GONE();
    const bytes = new Uint8Array(await obj.arrayBuffer());
    return { spec, body: bytes, bytes: bytes.byteLength, htmlEtag: etag, cached: got.cached, info: { kind, slide: spec.slide, slides: total, scale: spec.scale, ...dims(bytes) } };
  }

  if (total > MAX_EXPORT_SLIDES) {
    throw new ExportError(413, "too_many_slides", `This deck has ${total} slides; ${spec.format === "zip" ? "an image" : "a PowerPoint"} export takes up to ${MAX_EXPORT_SLIDES}. Export single slides, or the PDF.`);
  }

  if (spec.format === "zip") {
    const got = await deckAssets(c, page, etag, total, { scale: spec.scale, footer: spec.footer, need: all(), layout: false }, caller, render);
    const width = String(total).length;
    const entries: ZipEntry[] = [...all()].map((n) => ({ name: `slide-${String(n).padStart(width, "0")}.png`, ...r2Image(c, got.shots.get(n)!) }));
    const zipped = zipStream(entries);
    return { spec, body: zipped.body, bytes: zipped.size, htmlEtag: etag, cached: got.cached, info: { kind, slides: total, scale: spec.scale } };
  }

  // PowerPoint.
  const editable = spec.mode === "editable";
  const got = await deckAssets(c, page, etag, total, { scale: spec.scale, footer: spec.footer, need: editable ? new Set() : all(), layout: editable }, caller, render);
  const slides: PptxSlide[] = [];
  let editableCount = 0;
  for (let n = 1; n <= total; n++) {
    const layout = got.layouts?.[n - 1] ?? null;
    const text = editable && layout !== null && layout.simple ? layout : null;
    const shot = got.shots.get(n);
    if (text === null && shot === undefined) throw render ? new ExportError(502, "export_failed", `Slide ${n} didn't draw. Try again.`) : GONE();
    if (text !== null) editableCount++;
    slides.push({
      image: text !== null ? null : r2Image(c, shot!),
      layout: text,
      title: sidecar?.titles[n - 1] ?? null,
      notes: spec.notes ? (sidecar?.notes[n - 1] ?? null) : null,
    });
  }
  const zipped = zipStream(
    pptxEntries({
      title: page.row.title ?? sidecar?.titles[0] ?? id,
      slides,
      footer: spec.footer ? FOOTER_TEXT : null,
      createdAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    }),
  );
  return {
    spec,
    body: zipped.body,
    bytes: zipped.size,
    htmlEtag: etag,
    cached: got.cached,
    info: { kind, slides: total, mode: spec.mode, editable_slides: editableCount, notes: spec.notes, scale: spec.scale },
  };
}

function dims(png: Uint8Array): { pixel_width?: number; pixel_height?: number } {
  const d = pngSize(png);
  return d === null ? {} : { pixel_width: d.width, pixel_height: d.height };
}

/** A stream with a known length, so the download says how big it is. */
function sized(body: ReadableStream<Uint8Array> | Uint8Array, size: number): ReadableStream<Uint8Array> | Uint8Array {
  if (body instanceof Uint8Array) return body;
  const Fixed = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream;
  if (typeof Fixed !== "function") return body;
  const f = new Fixed(size);
  body.pipeTo(f.writable).catch(() => {});
  return f.readable;
}

function download(made: Made, filename: string): Response {
  const format = made.spec.format as ExportFormat;
  return new Response(sized(made.body, made.bytes), {
    status: 200,
    headers: {
      "Content-Type": CONTENT_TYPES[format],
      "Content-Disposition": `attachment; filename="${filename.replace(/[^\x20-\x7e]|"/g, "_")}"`,
      "Content-Length": String(made.bytes),
      "Cache-Control": "private, no-store",
      // A downloaded HTML or SVG never runs as aired.sh.
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function refuse(status: number, message: string, retryAfter?: number): Response {
  const headers: Record<string, string> = { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
  if (retryAfter !== undefined) headers["Retry-After"] = String(retryAfter);
  return new Response(message, { status, headers });
}

const IMAGE_UNAVAILABLE: Record<BrowserUnavailable["reason"], string> = {
  budget: "Exports have used today's browser time (yours or everyone's). Files made before still download; new ones start again at 00:00 UTC.",
  busy: "The browser is busy. Try again after Retry-After seconds.",
  storage: "Couldn't read the export budget. Try again shortly.",
  no_browser: "Image export isn't available on this server.",
};

const CODES: Record<BrowserUnavailable["reason"], string> = { budget: "export_budget", busy: "export_busy", storage: "export_unavailable", no_browser: "export_unavailable" };

/** The options a GET asks for. */
function wantFromQuery(c: Ctx, what: "png" | "pptx" | "source"): Want | ExportError {
  const q = c.req.query();
  if (what === "png") {
    const o = parsePngOptions(q);
    return o.ok ? { format: "png", ...o.value } : new ExportError(400, "invalid_input", o.error);
  }
  if (what === "pptx") {
    const o = parsePptxOptions(q);
    return o.ok ? { format: "pptx", ...o.value } : new ExportError(400, "invalid_input", o.error);
  }
  const f = q.format;
  if (f !== undefined && f !== "md" && f !== "html") return new ExportError(400, "invalid_input", 'format must be "md" or "html"');
  return { format: f ?? "source", full: false };
}

async function viewerDownload(c: Ctx, what: "png" | "pptx" | "source"): Promise<Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return refuse(404, "Page not found");
  let page: LoadedPage | null;
  try {
    page = await loadPage(c.env, id);
  } catch (err) {
    console.error("export page lookup failed", { id, err: String(err) });
    return refuse(503, "Could not load this page. Try again in a minute.", 30);
  }
  if (page === null) return refuse(404, "Page not found");

  let sidecar: DocSidecar | null;
  try {
    sidecar = await readSidecar(c.env.PAGES_BUCKET, id);
  } catch (err) {
    console.error("export sidecar read failed", { id, err: String(err) });
    return refuse(503, "Could not load this page. Try again in a minute.", 30);
  }

  try {
    // A download link: one export of the version it was made for, from what's kept.
    const t = c.req.query("t");
    if (t !== undefined) {
      const link = await readExportLinkToken(c.env.SESSION_SECRET, id, t, Math.floor(Date.now() / 1000));
      if (link === null || !linkFits(what, link.spec)) return refuse(410, "This download link has expired. Ask for a new one.");
      const made = await produce(c, page, sidecar, link.spec, { key: "link", tier: "viewer" }, false, link.version);
      return download(made, exportFilename(page.row.title, id, made.spec));
    }

    const user = c.get("user");
    const isOwner = user !== null && user !== undefined && page.row.ownerId !== null && user.id === page.row.ownerId;
    const want = wantFromQuery(c, what);
    if (!isOwner) {
      const unlocked = await viewerUnlocked(c, page);
      if (unlocked instanceof Response) return unlocked;
      if (!unlocked) return refuse(403, LOCKED_MESSAGE.replace("the PDF", "it"));
      if (!(want instanceof ExportError) && want.format === "pptx" && want.notes) return refuse(403, NOTES_MESSAGE);
      if (!viewerPdfAllowed(page.row)) return refuse(403, DOWNLOADS_OFF_MESSAGE);
    }
    if (want instanceof ExportError) return refuse(want.status, want.message);
    // The owner's Markdown is the source as published (aired pull); a viewer's has no notes or comments.
    if (isOwner && (want.format === "md" || want.format === "source")) want.full = true;
    const caller = await callerOf(c, "viewer");
    const made = await produce(c, page, sidecar, await specFor(c, page, sidecar, want), caller, true);
    return download(made, exportFilename(page.row.title, id, made.spec));
  } catch (err) {
    if (err instanceof BrowserUnavailable) return refuse(UNAVAILABLE[err.reason].status, IMAGE_UNAVAILABLE[err.reason], err.waitSeconds ?? undefined);
    if (err instanceof ExportError) return refuse(err.status, err.message);
    console.error("export failed", { id, what, err: String(err) });
    return refuse(502, "The export didn't finish. Try again; if it keeps failing, the page may hang the browser.");
  }
}

/** A link names one export; it's only good at the path for that kind of file. */
function linkFits(what: "png" | "pptx" | "source", spec: ExportSpec): boolean {
  if (what === "png") return spec.format === "png" || spec.format === "zip";
  if (what === "pptx") return spec.format === "pptx";
  return spec.format === "md" || spec.format === "html";
}

exportsRouter.get("/p/:id/png", rateLimit(TIERS.pdf), (c) => viewerDownload(c, "png"));
exportsRouter.get("/p/:id/pptx", rateLimit(TIERS.pdf), (c) => viewerDownload(c, "pptx"));
exportsRouter.get("/p/:id/source", rateLimit(TIERS.pdf), (c) => viewerDownload(c, "source"));

const FORMATS = new Set(["png", "pptx", "pdf", "md", "html"]);

// POST /api/pages/:id/export — make (or reuse) an export and answer a
// download link that works for 15 minutes.
exportsRouter.post("/api/pages/:id/export", requireCsrfHeader, rateLimit(TIERS.pdf), async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  let body: Record<string, unknown> = {};
  const raw = await c.req.text();
  if (raw.length > 4096) return apiError(c, 413, "too_large", "Request body is too big");
  if (raw.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
      body = parsed as Record<string, unknown>;
    } catch {
      return apiError(c, 400, "invalid_json", "Invalid JSON body");
    }
  }
  const format = body.format;
  if (typeof format !== "string" || !FORMATS.has(format)) return apiError(c, 400, "invalid_input", 'format must be "png", "pptx", "pdf", "md" or "html"', { field: "format" });

  let want: Want | null = null;
  if (format === "png") {
    const o = parsePngOptions(body);
    if (!o.ok) return apiError(c, 400, "invalid_input", o.error, { field: o.field });
    want = { format: "png", ...o.value };
  } else if (format === "pptx") {
    const o = parsePptxOptions(body);
    if (!o.ok) return apiError(c, 400, "invalid_input", o.error, { field: o.field });
    want = { format: "pptx", ...o.value };
  } else if (format === "md" || format === "html") {
    want = { format, full: true };
  } else if (body.notes !== undefined && typeof body.notes !== "boolean") {
    return apiError(c, 400, "invalid_input", "notes must be true or false", { field: "notes" });
  }
  const paper = parsePaper(body.paper);
  if (paper === undefined) return apiError(c, 400, "invalid_input", 'paper must be "a4" or "letter"', { field: "paper" });

  const page = await pageFor(c, id, "export");
  if (page instanceof Response) return page;
  const access = await ownerAccess(c, page, sentUpdateToken(c, body.update_token));
  if (!access.ok) return apiError(c, access.status, access.code, access.error);
  const user = c.get("user");
  const signedInOwner = user !== null && user !== undefined && page.row.ownerId !== null && user.id === page.row.ownerId;
  const notes = (want !== null && want.format === "pptx" && want.notes) || (format === "pdf" && body.notes === true);
  if (notes && !signedInOwner) return apiError(c, 403, "owner_required", `${NOTES_MESSAGE} An update token isn't enough.`);

  let sidecar: DocSidecar | null;
  try {
    sidecar = await readSidecar(c.env.PAGES_BUCKET, id);
  } catch (err) {
    console.error("export sidecar read failed", { id, err: String(err) });
    return apiError(c, 503, "unavailable", "Could not load this page. Try again shortly.");
  }
  const caller = await callerOf(c, "free");
  const origin = siteOrigin(c.env);

  if (format === "pdf") {
    try {
      const made = await makePdf(c, page, sidecar, { paper: paper ?? paperFor(c.req.header("CF-IPCountry")), notes: body.notes === true }, caller);
      const expSec = Math.floor(Date.now() / 1000) + PDF_LINK_TTL_SECONDS;
      const token = await pdfLinkToken(c.env.SESSION_SECRET, id, made.htmlEtag, made.variant, expSec);
      return c.json({
        id, url: `${origin}/p/${id}`, format: "pdf",
        download_url: `${origin}/p/${encodeURIComponent(id)}/pdf?t=${encodeURIComponent(token)}`,
        expires_at: new Date(expSec * 1000).toISOString(),
        filename: pdfFilename(page.row.title, id, made.variant.notes),
        content_type: "application/pdf",
        bytes: made.bytes.byteLength, kind: made.variant.kind, cached: made.cached, footer: made.variant.footer,
        pages: made.pages, paper: made.variant.kind === "deck" ? null : made.variant.paper, notes: made.variant.notes,
      });
    } catch (err) {
      return apiFailure(c, id, err);
    }
  }

  let made: Made;
  try {
    made = await produce(c, page, sidecar, await specFor(c, page, sidecar, want!), caller, true);
  } catch (err) {
    return apiFailure(c, id, err);
  }
  // The body was only needed for its size: the link serves it.
  if (!(made.body instanceof Uint8Array)) made.body.cancel().catch(() => {});
  const expSec = Math.floor(Date.now() / 1000) + EXPORT_LINK_TTL_SECONDS;
  const token = await exportLinkToken(c.env.SESSION_SECRET, id, made.htmlEtag, made.spec, expSec);
  const path = made.spec.format === "pptx" ? "pptx" : made.spec.format === "md" || made.spec.format === "html" ? "source" : "png";
  return c.json({
    id,
    url: `${origin}/p/${id}`,
    format: made.spec.format,
    download_url: `${origin}/p/${encodeURIComponent(id)}/${path}?t=${encodeURIComponent(token)}`,
    expires_at: new Date(expSec * 1000).toISOString(),
    filename: exportFilename(page.row.title, id, made.spec),
    content_type: CONTENT_TYPES[made.spec.format as ExportFormat],
    bytes: made.bytes,
    cached: made.cached,
    footer: "footer" in made.spec ? made.spec.footer : false,
    ...made.info,
  });
});

function apiFailure(c: Ctx, id: string, err: unknown): Response {
  if (err instanceof BrowserUnavailable) {
    if (err.waitSeconds !== null) c.header("Retry-After", String(err.waitSeconds));
    return apiError(c, UNAVAILABLE[err.reason].status, CODES[err.reason], IMAGE_UNAVAILABLE[err.reason]);
  }
  if (err instanceof PdfTooBig) return apiError(c, 413, "too_large", "This page is too big to turn into a PDF.");
  if (err instanceof ExportError) return apiError(c, err.status, err.code, err.message);
  console.error("export failed", { id, err: String(err) });
  return apiError(c, 502, "export_failed", "The export didn't finish. Try again; if it keeps failing, run check_page: the page may hang the browser.");
}

export { exportsRouter };
