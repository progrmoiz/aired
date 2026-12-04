import { htmlIsDeck, injectDeckRuntime, parseHtmlDeck, splitFrontMatter } from "./deck.ts";
import { renderMarkdownPage } from "./doc-render.ts";
import { brandMeta, injectBrandHtml, type RenderBrand } from "./brand-kit.ts";

/**
 * What a publish or update turns into before it's stored
 * (lib/pages-service.ts prepareContent): the public HTML, plus — for Markdown and decks — a
 * sidecar kept beside it in R2 at `pages/<id>/doc.json`.
 *
 * - Plain HTML: stored as sent, no sidecar.
 * - Markdown: rendered to a doc or a deck (lib/doc-render.ts). The sidecar
 *   keeps the Markdown, so get_page and the page resource can return it.
 * - An HTML deck: its notes asides are cut out and the deck viewer is added.
 *   The sidecar keeps the HTML as sent, notes and all.
 *
 * The sidecar is the owner's: speaker notes and the source are read only by
 * owner routes (GET /api/pages/:id/source, /p/:id/presenter). The public
 * page never has them.
 */

export type PageKind = "page" | "doc" | "deck";

export type DocSidecar = {
  v: 1;
  kind: "doc" | "deck";
  format: "markdown" | "html";
  /** What was published, before rendering: Markdown, or the deck's HTML with its notes. */
  source: string;
  slides: number;
  /** Deck only: speaker notes and titles, one per slide. */
  notes: string[];
  titles: Array<string | null>;
};

export type PageContent = {
  /** The HTML to store and serve. Never holds speaker notes. */
  html: string;
  /** The title the content gives itself, if any (front matter, first heading, <title>). */
  title: string | null;
  kind: PageKind;
  sidecar: DocSidecar | null;
};

export type ContentInput = { html?: string; markdown?: string; deck?: boolean };

/**
 * The account's brand kit, for a publish that asked for it (`brand: true`,
 * lib/pages-service.ts). Markdown is drawn in it (lib/doc-render.ts); HTML
 * gets only its CSS variables and font link (lib/brand-kit.ts injectBrandHtml).
 * `logoUrls` are the kit's public logo links, for --brand-logo in HTML.
 */
export type ContentBrand = RenderBrand & {
  logoUrls: { light: string | null; dark: string | null };
  /** The design system's token variables for HTML pages (lib/design-system.ts tokenVarsFor), and its slug. */
  vars?: string;
  system?: string;
  /** The system's live components for HTML pages (lib/design-components.ts componentTags): components.js and components.css by its components key. */
  components?: { js: string; css: string };
};

export const sidecarKey = (id: string): string => `pages/${id}/doc.json`;

/** Which design system a publish asked for: a slug, or null for the default; and a theme, if one was named. */
export type BrandAsk = { slug: string | null; theme: string | null };

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A brand value from front matter or a meta tag: on (the default), off, or a system's slug. */
function brandValue(v: string): "on" | "off" | string | null {
  const t = v.trim().toLowerCase();
  if (t === "true" || t === "yes" || t === "on" || t === "default") return "on";
  if (t === "false" || t === "no" || t === "off" || t === "none") return "off";
  return SLUG.test(t) ? t : null;
}

/**
 * Whether, and with which design system, a publish wants to be branded:
 * `brand: true` (the default system) or `brand: "<slug>"` in the body, or
 * (unless the body says `brand: false`) the content asks itself, so a page
 * keeps its brand across updates without the flag: Markdown front matter
 * `brand: true` or `brand: <slug>` (and `theme: <theme id>`), or an HTML
 * page whose <head> has `<meta name="aired-brand" ...>`, whose content may
 * hold `system:<slug>` and `theme:<id>` besides `fonts`. A body's slug wins
 * over the content's. Null when no brand is wanted.
 */
export function brandAsk(input: ContentInput & { brand?: boolean | string }): BrandAsk | null {
  if (input.brand === false) return null;
  let fromContent: BrandAsk | null = null;
  if (typeof input.markdown === "string") {
    const data = splitFrontMatter(input.markdown).data;
    const v = brandValue(data.brand ?? "");
    const theme = typeof data.theme === "string" && SLUG.test(data.theme.trim().toLowerCase()) ? data.theme.trim().toLowerCase() : null;
    if (v === "on") fromContent = { slug: null, theme };
    else if (v !== null && v !== "off") fromContent = { slug: v, theme };
    else if (input.brand !== undefined) fromContent = { slug: null, theme };
  } else {
    // The first 64 KB only, tag by tag with indexOf (lib/brand-kit.ts brandMeta): this runs on
    // every publish, before the size check.
    const meta = brandMeta(input.html ?? "");
    if (meta !== null) {
      let slug: string | null = null;
      let theme: string | null = null;
      for (const w of meta.toLowerCase().split(/[\s,]+/).slice(0, 8)) {
        if (w.startsWith("system:") && SLUG.test(w.slice(7))) slug = w.slice(7);
        else if (w.startsWith("theme:") && SLUG.test(w.slice(6))) theme = w.slice(6);
      }
      fromContent = { slug, theme };
    }
  }
  if (typeof input.brand === "string") return { slug: input.brand, theme: fromContent?.theme ?? null };
  if (input.brand === true) return fromContent ?? { slug: null, theme: null };
  return fromContent;
}

/** Whether a publish wants a design system at all (brandAsk). */
export function wantsBrand(input: ContentInput & { brand?: boolean | string }): boolean {
  return brandAsk(input) !== null;
}

/** The publish body's content as a page. Markdown wins when both are sent. */
export function buildContent(input: ContentInput, brand: ContentBrand | null = null): PageContent {
  if (typeof input.markdown === "string") {
    const r = renderMarkdownPage(input.markdown, { deck: input.deck === true, brand });
    return {
      html: r.html,
      title: r.title,
      kind: r.kind,
      sidecar: { v: 1, kind: r.kind, format: "markdown", source: input.markdown, slides: r.kind === "deck" ? r.notes.length : 0, notes: r.notes, titles: r.titles },
    };
  }
  const html = brand === null ? (input.html ?? "") : injectBrandHtml(input.html ?? "", brand.settings, brand.logoUrls, { vars: brand.vars, fonts: brand.fonts, system: brand.system, ...(brand.uploadedFonts !== undefined ? { uploadedFonts: brand.uploadedFonts } : {}), ...(brand.fontWeights !== undefined ? { fontWeights: brand.fontWeights } : {}), ...(brand.components !== undefined ? { components: brand.components } : {}) });
  if (input.deck === true || htmlIsDeck(html)) {
    const deck = parseHtmlDeck(html);
    if (deck.notes.length > 0) {
      return {
        html: injectDeckRuntime(deck.html),
        title: null,
        kind: "deck",
        sidecar: { v: 1, kind: "deck", format: "html", source: input.html ?? "", slides: deck.notes.length, notes: deck.notes, titles: deck.titles },
      };
    }
    // Asked for a deck but no <section> slides: an ordinary page, but still no notes.
    return { html: deck.html, title: null, kind: "page", sidecar: null };
  }
  return { html, title: null, kind: "page", sidecar: null };
}

/** A stored sidecar, or null when there is none or it can't be read. */
export function parseSidecar(text: string | null): DocSidecar | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Partial<DocSidecar>;
    if (v.v !== 1 || (v.kind !== "doc" && v.kind !== "deck") || (v.format !== "markdown" && v.format !== "html") || typeof v.source !== "string") return null;
    return {
      v: 1,
      kind: v.kind,
      format: v.format,
      source: v.source,
      slides: typeof v.slides === "number" ? v.slides : 0,
      notes: Array.isArray(v.notes) ? v.notes.map((n) => (typeof n === "string" ? n : "")) : [],
      titles: Array.isArray(v.titles) ? v.titles.map((t) => (typeof t === "string" ? t : null)) : [],
    };
  } catch {
    return null;
  }
}

/** The sidecar of a page, from R2. */
export async function readSidecar(bucket: R2Bucket, id: string): Promise<DocSidecar | null> {
  const obj = await bucket.get(sidecarKey(id));
  return obj === null ? null : parseSidecar(await obj.text());
}

/**
 * Store a page's sidecar, or remove the old one when the new content has
 * none (a deck updated with plain HTML is a plain page again).
 */
export async function writeSidecar(bucket: R2Bucket, id: string, sidecar: DocSidecar | null): Promise<void> {
  if (sidecar === null) {
    await bucket.delete(sidecarKey(id));
    return;
  }
  await bucket.put(sidecarKey(id), JSON.stringify(sidecar), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
}

/** The speaker view of a deck: notes and slide titles, for its signed-in owner only. */
export const presenterUrl = (origin: string, id: string): string => `${origin}/p/${id}/presenter`;

/**
 * Extra fields for a publish or update answer: nothing for a plain page;
 * the kind for a doc; for a deck also its slide count, how many slides have
 * notes, and the speaker view's link. Never the notes themselves.
 */
export function contentFields(origin: string, id: string, sidecar: DocSidecar | null): Record<string, unknown> {
  if (sidecar === null) return {};
  if (sidecar.kind === "doc") return { kind: "doc" };
  return { kind: "deck", slides: sidecar.slides, slides_with_notes: sidecar.notes.filter((n) => n !== "").length, presenter_url: presenterUrl(origin, id) };
}

/** The kind of a page, from its sidecar. */
export const kindOf = (sidecar: DocSidecar | null): PageKind => sidecar?.kind ?? "page";
