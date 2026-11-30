/**
 * Brand kits: an account's logo, colours, fonts, footer, corner radius and
 * density, saved once and used by every page its AI tools publish
 * (lib/brand-store.ts keeps them, routes/brand.ts serves them). This file is
 * the pure part: checking what was sent, the CSS the kit becomes, and the
 * two ways it reaches a page.
 *
 * - For agents: get_brand_kit hands over the kit and a ready `:root` block
 *   of CSS variables (`--brand-primary` …), so AI tools write HTML in those
 *   colours and fonts from the start.
 * - On publish, opt-in per page (`brand: true`): an HTML page gets only that
 *   variables block and the font stylesheet link in its <head>, plus base
 *   fonts on body and headings if the page asks with
 *   `<meta name="aired-brand" content="fonts">`. A Markdown doc or deck that
 *   aired renders (lib/doc-render.ts) is drawn in the kit: colours, fonts,
 *   radius, density, the logo and the footer.
 *
 * Safety. Everything in a kit is the account holder's input and ends up in
 * pages other people open, so nothing is passed through as written:
 * - colours are `#rgb` or `#rrggbb` only, stored as lowercase `#rrggbb`;
 * - fonts come from FONTS (Google Fonts families) or SYSTEM_FONTS by exact
 *   name; the CSS and the stylesheet URL are built from the list, never
 *   from what was sent;
 * - radius and density are a number in range and one of three words;
 * - the name and footer are plain text, capped, control characters
 *   removed, and HTML-escaped wherever they're drawn; they never go into CSS;
 * - a logo is PNG, JPEG, WebP or SVG by its bytes (not its Content-Type),
 *   at most LOGO_MAX_BYTES; an SVG is rebuilt from an allow-list of
 *   elements and attributes (sanitizeLogoSvg), and is only ever shown as an
 *   image (an <img> data: URI in pages, and served with a sandboxing CSP).
 *
 * No imports, so tests load it directly.
 */

export const BRAND_LIMITS = {
  nameMax: 60,
  footerMax: 120,
  chartMax: 8,
  radiusMax: 32,
  /** Largest logo upload, in bytes. A logo travels inside every branded Markdown page as a data: URI. */
  logoMaxBytes: 100 * 1024,
  /** Largest PNG logo, in pixels a side. */
  logoMaxSide: 4096,
} as const;

export const DENSITIES = ["compact", "comfortable", "spacious"] as const;
export type Density = (typeof DENSITIES)[number];
const DENSITY_SCALE: Record<Density, number> = { compact: 0.82, comfortable: 1, spacious: 1.18 };

export const LOGO_VARIANTS = ["light", "dark"] as const;
/** `light`: drawn on light backgrounds. `dark`: drawn on dark backgrounds. */
export type LogoVariant = (typeof LOGO_VARIANTS)[number];

export type LogoType = "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml";
export const LOGO_EXT: Record<LogoType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" };

/** A stored logo (R2 key and what was checked about it). */
export type LogoRef = { key: string; type: LogoType; bytes: number; hash: string; width: number | null; height: number | null };

type FontCategory = "sans" | "serif" | "mono" | "display";

/**
 * The Google Fonts families a kit may use: popular text faces that all have
 * regular (400) and bold (700) weights, which is what the stylesheet link
 * asks for (Google refuses a request for a weight a family lacks). Names
 * are letters, digits and spaces only, so they're safe in CSS and in the URL.
 */
export const FONTS: Readonly<Record<string, FontCategory>> = {
  Inter: "sans",
  Roboto: "sans",
  "Open Sans": "sans",
  Lato: "sans",
  Montserrat: "sans",
  Poppins: "sans",
  "Source Sans 3": "sans",
  "IBM Plex Sans": "sans",
  "DM Sans": "sans",
  Manrope: "sans",
  "Work Sans": "sans",
  Nunito: "sans",
  "Nunito Sans": "sans",
  Raleway: "sans",
  Rubik: "sans",
  "Space Grotesk": "sans",
  Outfit: "sans",
  "Plus Jakarta Sans": "sans",
  "Noto Sans": "sans",
  "PT Sans": "sans",
  Karla: "sans",
  Mulish: "sans",
  Figtree: "sans",
  Sora: "sans",
  Urbanist: "sans",
  Lexend: "sans",
  Archivo: "sans",
  Barlow: "sans",
  "Josefin Sans": "sans",
  "Instrument Sans": "sans",
  Geist: "sans",
  "Red Hat Display": "sans",
  Oswald: "display",
  Lora: "serif",
  Merriweather: "serif",
  "Playfair Display": "serif",
  "Libre Baskerville": "serif",
  "EB Garamond": "serif",
  Fraunces: "serif",
  "Crimson Pro": "serif",
  "PT Serif": "serif",
  "Noto Serif": "serif",
  "Source Serif 4": "serif",
  "Roboto Slab": "serif",
  "IBM Plex Serif": "serif",
  "DM Serif Display": "display",
  "Roboto Mono": "mono",
  "JetBrains Mono": "mono",
  "IBM Plex Mono": "mono",
  "Fira Code": "mono",
  "Space Mono": "mono",
};

/** Font stacks that load nothing: the reader's own system faces. */
export const SYSTEM_FONTS: Readonly<Record<string, string>> = {
  "system-sans": 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  "system-serif": 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
  "system-mono": 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
};

const FALLBACK: Record<FontCategory, string> = {
  sans: SYSTEM_FONTS["system-sans"]!,
  display: SYSTEM_FONTS["system-sans"]!,
  serif: SYSTEM_FONTS["system-serif"]!,
  mono: SYSTEM_FONTS["system-mono"]!,
};

/** Every font name a kit accepts, Google families first. */
export const FONT_NAMES: readonly string[] = [...Object.keys(FONTS), ...Object.keys(SYSTEM_FONTS)];

const FONT_LOOKUP = new Map(FONT_NAMES.map((n) => [n.toLowerCase(), n]));

/** The canonical name of an allowed font (case and spacing forgiven), or null. */
export function fontName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  return FONT_LOOKUP.get(input.trim().replace(/\s+/g, " ").toLowerCase()) ?? null;
}

/** The CSS font-family value for an allowed font name. */
export function fontStack(name: string): string {
  const sys = SYSTEM_FONTS[name];
  if (sys !== undefined) return sys;
  const cat = FONTS[name];
  return cat === undefined ? FALLBACK.sans : `"${name}", ${FALLBACK[cat]}`;
}

/** The Google Fonts stylesheet for the kit's fonts, or null when they're all system stacks. */
export function fontsHref(fonts: readonly string[]): string | null {
  const google = [...new Set(fonts)].filter((f) => FONTS[f] !== undefined);
  if (google.length === 0) return null;
  return `https://fonts.googleapis.com/css2?${google.map((f) => `family=${f.replace(/ /g, "+")}:wght@400;700`).join("&")}&display=swap`;
}

// --- The kit ------------------------------------------------------------------------

export type BrandColors = { primary: string; accent: string; background: string; text: string; chart: string[] };

/** A kit as the API, MCP and dashboard see it (logo URLs are added by routes/brand.ts). */
export type BrandKit = {
  id: string;
  name: string;
  colors: BrandColors;
  fonts: { heading: string; body: string };
  footer: string | null;
  radius: number;
  density: Density;
  logo: { light: LogoRef | null; dark: LogoRef | null };
  createdAt: number;
  updatedAt: number;
};

/** The settings part of a kit, stored as JSON in brand_kits.tokens. */
export type BrandSettings = Omit<BrandKit, "id" | "logo" | "createdAt" | "updatedAt">;

export const DEFAULT_SETTINGS: BrandSettings = {
  name: "My brand",
  colors: { primary: "#4f46e5", accent: "#f59e0b", background: "#ffffff", text: "#111113", chart: [] },
  fonts: { heading: "Inter", body: "Inter" },
  footer: null,
  radius: 8,
  density: "comfortable",
};

/** `#rgb` or `#rrggbb` (any case) as lowercase `#rrggbb`; null for anything else. */
export function hexColor(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  return null;
}

/** Plain text on one line: control characters and line breaks become spaces, bidi and zero-width characters go, runs of space one, capped. */
export function plainText(input: string, max: number): string {
  const t = input
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    // Direction overrides and zero-width characters, which could reorder or hide what's shown.
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(t);
  return chars.length > max ? chars.slice(0, max).join("").trim() : t;
}

export type SettingsResult = { ok: true; settings: BrandSettings; warnings: string[] } | { ok: false; error: string; field: string };

const COLOR_KEYS = ["primary", "accent", "background", "text"] as const;

/**
 * A change to a kit's settings, merged onto `base`: fields left out keep
 * their value, `footer: null` (or "") removes the footer and `chart: []` the
 * chart colours. Accepts flat keys too (`primary`, `heading_font`, …), so the
 * CLI's flags and an agent's call can send either shape. Refuses the first
 * bad field, naming it; contrast problems are warnings, not errors.
 */
export function mergeSettings(base: BrandSettings, input: unknown): SettingsResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return { ok: false, error: "Send the brand kit as a JSON object.", field: "body" };
  const b = input as Record<string, unknown>;
  const out: BrandSettings = { ...base, colors: { ...base.colors, chart: [...base.colors.chart] }, fonts: { ...base.fonts } };
  const bad = (field: string, error: string): SettingsResult => ({ ok: false, error, field });

  if (b.name !== undefined) {
    if (typeof b.name !== "string") return bad("name", "name must be text.");
    const name = plainText(b.name, BRAND_LIMITS.nameMax);
    if (name === "") return bad("name", `name must be 1 to ${BRAND_LIMITS.nameMax} characters.`);
    out.name = name;
  }

  const colors = b.colors === undefined ? {} : b.colors;
  if (typeof colors !== "object" || colors === null || Array.isArray(colors)) return bad("colors", "colors must be an object like {\"primary\": \"#4f46e5\"}.");
  const c = colors as Record<string, unknown>;
  for (const key of COLOR_KEYS) {
    const v = c[key] ?? b[key];
    if (v === undefined) continue;
    const hex = hexColor(v);
    if (hex === null) return bad(key, `${key} must be a hex colour like #4f46e5 or #fff.`);
    out.colors[key] = hex;
  }
  const chart = c.chart ?? b.chart;
  if (chart !== undefined) {
    const list = typeof chart === "string" ? chart.split(",").map((s) => s.trim()).filter((s) => s !== "") : chart;
    if (!Array.isArray(list)) return bad("chart", "chart must be a list of hex colours.");
    if (list.length > BRAND_LIMITS.chartMax) return bad("chart", `chart can have at most ${BRAND_LIMITS.chartMax} colours.`);
    const hexes: string[] = [];
    for (const v of list) {
      const hex = hexColor(v);
      if (hex === null) return bad("chart", "Every chart colour must be a hex colour like #4f46e5.");
      hexes.push(hex);
    }
    out.colors.chart = hexes;
  }

  const fonts = b.fonts === undefined ? {} : b.fonts;
  if (typeof fonts !== "object" || fonts === null || Array.isArray(fonts)) return bad("fonts", "fonts must be an object like {\"heading\": \"Inter\", \"body\": \"Inter\"}.");
  const f = fonts as Record<string, unknown>;
  const pairs: Array<[keyof BrandSettings["fonts"], unknown]> = [
    ["heading", f.heading ?? b.heading_font ?? b.font],
    ["body", f.body ?? b.body_font ?? b.font],
  ];
  for (const [key, v] of pairs) {
    if (v === undefined) continue;
    const name = fontName(v);
    if (name === null) return bad(`${key}_font`, `${key} font must be one of the allowed fonts (GET /api/brand/fonts lists them), like Inter, Lora or system-sans.`);
    out.fonts[key] = name;
  }

  if (b.footer !== undefined) {
    if (b.footer === null) out.footer = null;
    else if (typeof b.footer !== "string") return bad("footer", "footer must be text, or null to remove it.");
    else {
      const t = plainText(b.footer, BRAND_LIMITS.footerMax);
      out.footer = t === "" ? null : t;
    }
  }

  if (b.radius !== undefined) {
    const r = typeof b.radius === "string" && /^\d+(\.\d+)?(px)?$/.test(b.radius.trim()) ? Number.parseFloat(b.radius) : b.radius;
    if (typeof r !== "number" || !Number.isFinite(r) || r < 0 || r > BRAND_LIMITS.radiusMax) return bad("radius", `radius must be a number of pixels from 0 to ${BRAND_LIMITS.radiusMax}.`);
    out.radius = Math.round(r);
  }

  if (b.density !== undefined) {
    const d = typeof b.density === "string" ? b.density.trim().toLowerCase() : b.density;
    if (!DENSITIES.includes(d as Density)) return bad("density", `density must be one of ${DENSITIES.join(", ")}.`);
    out.density = d as Density;
  }

  return { ok: true, settings: out, warnings: contrastWarnings(out.colors) };
}

/** Stored settings JSON back into settings; anything unreadable falls back to the defaults. */
export function parseSettings(json: string | null): BrandSettings {
  if (json === null) return DEFAULT_SETTINGS;
  try {
    const r = mergeSettings(DEFAULT_SETTINGS, JSON.parse(json));
    return r.ok ? r.settings : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// --- Colour maths ------------------------------------------------------------------

function rgb(hex: string): [number, number, number] {
  return [Number.parseInt(hex.slice(1, 3), 16), Number.parseInt(hex.slice(3, 5), 16), Number.parseInt(hex.slice(5, 7), 16)];
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Whether a background reads as dark (light text, the dark logo). */
export const isDark = (background: string): boolean => luminance(background) < 0.18;

/** Black or white, whichever reads better on this colour (text on a primary button). */
export const onColor = (hex: string): string => (contrast(hex, "#ffffff") >= contrast(hex, "#111113") ? "#ffffff" : "#111113");

function contrastWarnings(c: BrandColors): string[] {
  const out: string[] = [];
  const body = contrast(c.text, c.background);
  if (body < 4.5) out.push(`Text on background is ${body.toFixed(1)}:1; 4.5:1 or more reads well for body text.`);
  const link = contrast(c.primary, c.background);
  if (link < 3) out.push(`Primary on background is ${link.toFixed(1)}:1; links and headings in it may be hard to see (3:1 or more).`);
  return out;
}

// --- CSS ------------------------------------------------------------------------

/** The kit's variables for one :root rule, without the braces. `logoUrl` gives --brand-logo (an aired URL). */
export function brandVars(s: BrandSettings, logo: { light: string | null; dark: string | null } = { light: null, dark: null }): string {
  const c = s.colors;
  const mix = (pct: number) => `color-mix(in srgb, ${c.text} ${pct}%, ${c.background})`;
  const vars: Array<[string, string]> = [
    ["--brand-primary", c.primary],
    ["--brand-on-primary", onColor(c.primary)],
    ["--brand-accent", c.accent],
    ["--brand-on-accent", onColor(c.accent)],
    ["--brand-background", c.background],
    ["--brand-text", c.text],
    ["--brand-muted", mix(68)],
    ["--brand-subtle", mix(50)],
    ["--brand-surface", mix(4)],
    ["--brand-border", mix(14)],
    ["--brand-font-heading", fontStack(s.fonts.heading)],
    ["--brand-font-body", fontStack(s.fonts.body)],
    ["--brand-radius", `${s.radius}px`],
    ["--brand-space", String(DENSITY_SCALE[s.density])],
  ];
  c.chart.forEach((hex, i) => vars.push([`--brand-chart-${i + 1}`, hex]));
  // URLs aired made from the kit id and a hash: letters, digits, / . : - only.
  const url = (u: string | null) => (u !== null && /^https?:\/\/[A-Za-z0-9.:\-/?=_]+$/.test(u) ? `url("${u}")` : null);
  const own = isDark(c.background) ? (logo.dark ?? logo.light) : (logo.light ?? logo.dark);
  for (const [name, u] of [["--brand-logo", url(own)], ["--brand-logo-light", url(logo.light)], ["--brand-logo-dark", url(logo.dark)]] as const) {
    if (u !== null) vars.push([name, u]);
  }
  return vars.map(([k, v]) => `${k}:${v}`).join(";");
}

/** The whole block get_brand_kit gives agents: variables, plus base fonts they can keep or drop. */
export function brandCss(s: BrandSettings, logo?: { light: string | null; dark: string | null }): string {
  return `:root{${brandVars(s, logo)}}`;
}

// --- Into an HTML page -------------------------------------------------------------

/** The meta tag a page adds to have aired set body and heading fonts from the kit. */
export const FONT_OPT_IN = /<meta\b[^>]*\bname\s*=\s*["']?aired-brand["']?[^>]*\bcontent\s*=\s*["']?[^"'>]*\bfonts\b/i;
const OLD_BLOCK = /<style id="aired-brand">[^<]*<\/style>\s*|<link id="aired-brand-fonts"[^>]*>\s*/g;

/**
 * An HTML page with the kit: a `<style id="aired-brand">` of CSS variables
 * (and, when the page asks with `<meta name="aired-brand" content="fonts">`,
 * zero-specificity body and heading fonts) and the font stylesheet link, at
 * the top of <head> so the page's own CSS comes after and wins. Nothing else
 * in the page changes. Republishing replaces an earlier block instead of
 * adding a second.
 */
export function injectBrandHtml(html: string, s: BrandSettings, logo?: { light: string | null; dark: string | null }): string {
  const clean = html.replace(OLD_BLOCK, "");
  const fonts = FONT_OPT_IN.test(clean)
    ? `:where(body){font-family:var(--brand-font-body)}:where(h1,h2,h3,h4,h5,h6){font-family:var(--brand-font-heading)}`
    : "";
  const href = fontsHref([s.fonts.heading, s.fonts.body]);
  const block =
    (href !== null ? `<link id="aired-brand-fonts" rel="stylesheet" href="${href}">` : "") +
    `<style id="aired-brand">:root{${brandVars(s, logo)}}${fonts}</style>`;
  const head = /<head\b[^>]*>/i.exec(clean);
  if (head !== null) return clean.slice(0, head.index + head[0].length) + block + clean.slice(head.index + head[0].length);
  const root = /<html\b[^>]*>/i.exec(clean);
  if (root !== null) return clean.slice(0, root.index + root[0].length) + `<head>${block}</head>` + clean.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(clean);
  if (doctype !== null) return clean.slice(0, doctype[0].length) + block + clean.slice(doctype[0].length);
  return block + clean;
}

// --- For aired's Markdown docs and decks -------------------------------------------

/** What doc-render needs: the settings and the logo to draw, as a data: URI (or null). */
export type RenderBrand = { settings: BrandSettings; logo: string | null };

export const densityScale = (d: Density): number => DENSITY_SCALE[d];

/** Which logo a page with this background shows: the variant made for it, else the other one. */
export function logoFor(background: string, logo: { light: LogoRef | null; dark: LogoRef | null }): LogoRef | null {
  return isDark(background) ? (logo.dark ?? logo.light) : (logo.light ?? logo.dark);
}

// --- Logos ----------------------------------------------------------------------------

export type LogoCheck = { ok: true; type: LogoType; bytes: Uint8Array; width: number | null; height: number | null } | { ok: false; error: string };

/** The real type of the bytes (not what the upload claimed), or null. */
export function sniffLogo(b: Uint8Array): LogoType | null {
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 16 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (opensAsSvg(new TextDecoder().decode(b.subarray(0, 4096)))) return "image/svg+xml";
  return null;
}

/**
 * Whether text opens with an <svg> element, after any BOM, whitespace, XML
 * declaration, comments and DOCTYPE. A plain scan with indexOf, never a
 * regex that could backtrack: the input is an upload.
 */
export function opensAsSvg(text: string): boolean {
  const s = text.replace(/^\ufeff/, "");
  let i = 0;
  for (let n = 0; n < 100; n++) {
    while (i < s.length && (s[i] === " " || s[i] === "\n" || s[i] === "\r" || s[i] === "\t")) i++;
    let end = -1;
    if (s.startsWith("<!--", i)) end = s.indexOf("-->", i + 4) + 3;
    else if (s.startsWith("<?", i)) end = s.indexOf("?>", i + 2) + 2;
    else if (s.slice(i, i + 9).toLowerCase() === "<!doctype") end = s.indexOf(">", i) + 1;
    else return s.slice(i, i + 4).toLowerCase() === "<svg" && (s[i + 4] === ">" || s[i + 4] === " " || s[i + 4] === "\n" || s[i + 4] === "\r" || s[i + 4] === "\t" || s[i + 4] === "/");
    if (end <= 0) return false;
    i = end;
  }
  return false;
}

/**
 * An uploaded logo, checked: allowed type by its bytes, under the size cap,
 * a PNG no larger than logoMaxSide a side, an SVG rebuilt by
 * sanitizeLogoSvg. The bytes returned are what to store.
 */
export function checkLogo(bytes: Uint8Array): LogoCheck {
  if (bytes.length === 0) return { ok: false, error: "The logo file is empty." };
  if (bytes.length > BRAND_LIMITS.logoMaxBytes) return { ok: false, error: `The logo is ${Math.ceil(bytes.length / 1024)} KB; the limit is ${BRAND_LIMITS.logoMaxBytes / 1024} KB. Export a smaller PNG or an SVG.` };
  const type = sniffLogo(bytes);
  if (type === null) return { ok: false, error: "The logo must be a PNG, JPEG, WebP or SVG file." };
  if (type === "image/png") {
    const w = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
    const h = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
    if (w === 0 || h === 0 || w > BRAND_LIMITS.logoMaxSide || h > BRAND_LIMITS.logoMaxSide) return { ok: false, error: `The PNG must be at most ${BRAND_LIMITS.logoMaxSide}×${BRAND_LIMITS.logoMaxSide} pixels.` };
    return { ok: true, type, bytes, width: w, height: h };
  }
  if (type === "image/svg+xml") {
    const svg = sanitizeLogoSvg(new TextDecoder().decode(bytes));
    if (svg === null) return { ok: false, error: "That SVG couldn't be used as a logo: it needs an <svg> root, no DOCTYPE or entities, and no CSS that loads other files (@import, url() to another file)." };
    const out = new TextEncoder().encode(svg);
    if (out.length > BRAND_LIMITS.logoMaxBytes) return { ok: false, error: `The logo is over ${BRAND_LIMITS.logoMaxBytes / 1024} KB.` };
    return { ok: true, type, bytes: out, width: null, height: null };
  }
  return { ok: true, type, bytes, width: null, height: null };
}

/** SVG elements a logo may use: shapes, text, gradients, clips and masks. Anything else goes, with its contents. */
const SVG_ELEMENTS = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "defs",
  "lineargradient", "radialgradient", "stop", "clippath", "mask", "symbol", "use", "title", "desc", "style",
]);
/** Elements whose text content is kept. */
const TEXT_ELEMENTS = new Set(["text", "tspan", "title", "desc", "style"]);

const SVG_ATTRS = new Set([
  "id", "class", "viewbox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "d", "points",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray",
  "stroke-dashoffset", "stroke-opacity", "opacity", "transform", "gradientunits", "gradienttransform", "spreadmethod", "offset", "stop-color",
  "stop-opacity", "clip-path", "clip-rule", "clippathunits", "mask", "maskunits", "maskcontentunits", "preserveaspectratio", "xmlns",
  "xmlns:xlink", "version", "font-family", "font-size", "font-weight", "font-style", "text-anchor", "letter-spacing", "dominant-baseline",
  "display", "visibility", "color", "vector-effect", "style", "href", "xlink:href", "dx", "dy", "role", "aria-label", "aria-hidden",
]);

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    const n = k.startsWith("#x") ? Number.parseInt(k.slice(2), 16) : Number.parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
  });
}

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * CSS in a logo (a style attribute or <style>), if it can't load or run
 * anything: no @import or @font-face, no url() except to an element in the
 * SVG, no image-set() or src(), no expression(), javascript: or backslash
 * escapes (which could spell them).
 */
export function safeSvgCss(css: string): boolean {
  // Checked as written and with CSS comments taken out, so a comment can't split a word it hides.
  return safeCssText(css) && safeCssText(css.replace(/\/\*[\s\S]*?\*\//g, ""));
}

function safeCssText(css: string): boolean {
  const c = css.toLowerCase();
  if (/[\\<]|@import|@font-face|@namespace|expression\s*\(|image-set\s*\(|\bsrc\s*\(|javascript:|behavior\s*:|-moz-binding/.test(c)) return false;
  for (const m of c.matchAll(/url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/g)) if (!m[2]!.trim().startsWith("#")) return false;
  // A url( this didn't match (odd quoting) is refused too.
  return (c.match(/url\s*\(/g) ?? []).length === [...c.matchAll(/url\s*\(\s*(['"]?)([^)'"]*)\1\s*\)/g)].length;
}

function safeAttr(name: string, value: string): boolean {
  const v = value.toLowerCase().replace(/[\s\u0000-\u001f]+/g, "");
  if (name === "href" || name === "xlink:href") return /^#[a-z0-9_.:-]+$/i.test(value.trim());
  if (name === "style") return safeSvgCss(value);
  if (/javascript:|vbscript:|data:|expression\(/.test(v)) return false;
  if (v.includes("url(") && !/^url\(['"]?#[a-z0-9_.:-]+['"]?\)$/i.test(value.trim())) return false;
  return true;
}

/**
 * An SVG logo rebuilt from an allow-list: only SVG_ELEMENTS (anything else
 * is dropped with everything inside it: <script>, <foreignObject>,
 * <image>, <a>, <iframe>, metadata), only SVG_ATTRS (no event handlers),
 * href only to `#id`, url() only to `#id`, CSS only if safeSvgCss. Comments
 * and processing instructions go. A DOCTYPE or ENTITY refuses the file, as
 * does anything that doesn't open with <svg>. Every name and value is
 * written back escaped, so a malformed tag can't smuggle markup through.
 * Null when it can't be used.
 */
export function sanitizeLogoSvg(input: string): string | null {
  const src = input.replace(/^\ufeff/, "");
  if (/<!doctype|<!entity/i.test(src)) return null;
  const out: string[] = [];
  const stack: string[] = [];
  let skipDepth = 0; // > 0 while inside a dropped element
  let skipName = "";
  let rootSeen = false;
  // A <style>'s text is gathered whole (comments dropped, CDATA unwrapped)
  // and checked once when it closes, so pieces can't join into @import.
  let styleText = "";
  /** Close the innermost open element; false when it was a <style> whose CSS isn't safe. */
  const closeTop = (): boolean => {
    const name = stack.pop()!;
    if (name === "style") {
      if (!safeSvgCss(styleText)) return false;
      out.push(escText(styleText));
      styleText = "";
    }
    out.push(`</${camel(name)}>`);
    return true;
  };
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    const text = src.slice(i, lt === -1 ? src.length : lt);
    if (text !== "" && skipDepth === 0 && stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top === "style") styleText += decodeEntities(text);
      else if (TEXT_ELEMENTS.has(top)) out.push(escText(decodeEntities(text)));
      else if (text.trim() === "") out.push(text.replace(/[^\s]/g, ""));
    }
    if (lt === -1) break;
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      const body = src.slice(lt + 9, end === -1 ? src.length : end);
      if (skipDepth === 0 && stack.length > 0 && stack[stack.length - 1] === "style") styleText += body;
      else if (skipDepth === 0 && stack.length > 0 && TEXT_ELEMENTS.has(stack[stack.length - 1]!)) out.push(escText(body));
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<?", lt) || src.startsWith("<!", lt)) {
      const end = src.indexOf(">", lt);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    // A tag: find its end, outside quotes.
    let j = lt + 1;
    let quote = "";
    for (; j < src.length; j++) {
      const ch = src[j]!;
      if (quote !== "") { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (j >= src.length) break; // an unterminated tag ends the file
    const raw = src.slice(lt + 1, j);
    i = j + 1;
    const closing = raw.startsWith("/");
    const m = /^\/?\s*([A-Za-z][\w:.-]*)/.exec(raw);
    if (m === null) continue;
    const name = m[1]!.toLowerCase();
    const selfClosing = !closing && /\/\s*$/.test(raw);

    if (skipDepth > 0) {
      if (name === skipName) {
        if (closing) skipDepth--;
        else if (!selfClosing) skipDepth++;
      }
      continue;
    }
    if (closing) {
      const at = stack.lastIndexOf(name);
      if (at === -1) continue;
      while (stack.length > at) if (!closeTop()) return null;
      continue;
    }
    // Nothing nests inside a <style>; elsewhere, only the allow-list, and one root <svg>.
    const allowed = stack[stack.length - 1] !== "style" && SVG_ELEMENTS.has(name) && (rootSeen ? name !== "svg" || stack.length > 0 : name === "svg");
    if (!rootSeen && name !== "svg") return null;
    if (!allowed) {
      if (!selfClosing) { skipDepth = 1; skipName = name; }
      continue;
    }
    if (rootSeen && stack.length === 0) continue; // nothing after the root closes
    rootSeen = true;
    const attrs: string[] = [];
    let hasXmlns = false;
    const body = raw.slice(m[0].length).replace(/\/\s*$/, "");
    for (const a of body.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const an = a[1]!.toLowerCase();
      if (!SVG_ATTRS.has(an)) continue;
      const value = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
      if (!safeAttr(an, value)) continue;
      if (an === "xmlns") { hasXmlns = true; attrs.push(`xmlns="http://www.w3.org/2000/svg"`); continue; }
      if (an === "xmlns:xlink") { attrs.push(`xmlns:xlink="http://www.w3.org/1999/xlink"`); continue; }
      attrs.push(`${camel(an)}="${escAttr(value)}"`);
    }
    if (name === "svg" && stack.length === 0 && !hasXmlns) attrs.unshift(`xmlns="http://www.w3.org/2000/svg"`);
    out.push(`<${camel(name)}${attrs.length > 0 ? " " + attrs.join(" ") : ""}${selfClosing ? "/" : ""}>`);
    if (!selfClosing) {
      stack.push(name);
      if (name === "style") styleText = "";
    }
  }
  if (!rootSeen) return null;
  while (stack.length > 0) if (!closeTop()) return null;
  return out.join("");
}

/** SVG's camelCase names, from the lowercase ones the sanitiser matches on. */
function camel(n: string): string {
  const map: Record<string, string> = {
    viewbox: "viewBox", lineargradient: "linearGradient", radialgradient: "radialGradient", clippath: "clipPath",
    gradientunits: "gradientUnits", gradienttransform: "gradientTransform", spreadmethod: "spreadMethod",
    clippathunits: "clipPathUnits", maskunits: "maskUnits", maskcontentunits: "maskContentUnits", preserveaspectratio: "preserveAspectRatio",
  };
  return map[n] ?? n;
}

/** A kit logo's public link (routes/brand.ts serves it); ?v= names the exact file, so it caches for good. */
export function logoUrl(origin: string, kitId: string, variant: LogoVariant, ref: LogoRef | null): string | null {
  return ref === null ? null : `${origin}/brand/${kitId}/${variant}?v=${ref.hash}`;
}

/** A logo's bytes as a data: URI for an <img>. */
export function logoDataUri(type: LogoType, bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${type};base64,${btoa(bin)}`;
}

/** A data: URI or plain base64 sent for a logo (the MCP and CLI send it this way), as bytes; null if it isn't one. */
export function logoFromBase64(input: string): Uint8Array | null {
  const m = /^data:[a-z0-9.+/-]+;base64,(.*)$/is.exec(input.trim());
  const b64 = (m !== null ? m[1]! : input).replace(/\s+/g, "");
  if (b64 === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  // Refuse before decoding anything past the cap.
  if (Math.floor((b64.length * 3) / 4) > BRAND_LIMITS.logoMaxBytes + 3) return new Uint8Array(BRAND_LIMITS.logoMaxBytes + 1);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Hex SHA-256 of some bytes, first 16 characters: logo file names and cache keys. */
export async function shortHash(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
