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
 * - fonts are a name on FONTS or SYSTEM_FONTS, or any Google Fonts family
 *   name of letters, digits and spaces (isGoogleFamily): nothing that can
 *   leave a quoted CSS string or a URL query; system stacks come from the
 *   list, never from what was sent;
 * - radius and density are a number in range and one of three words;
 * - the name and footer are plain text, capped, control characters
 *   removed, and HTML-escaped wherever they're drawn; they never go into CSS;
 * - a logo is PNG, JPEG, WebP or SVG by its bytes (not its Content-Type),
 *   at most LOGO_MAX_BYTES; an SVG is rebuilt from an allow-list of
 *   elements and attributes (sanitizeLogoSvg), and is only ever shown as an
 *   image (an <img> data: URI in pages, and served with a sandboxing CSP).
 *
 * The aired badge (lib/aired-bar.ts) is not part of this: a kit never
 * replaces or hides it. Free pages keep "Shared with aired", Pro pages have
 * none as before, and no logo is floated over a page's HTML.
 *
 * Everything that reads a page or an upload here is a linear scan (indexOf,
 * or regexes that can't backtrack across each other): these run on every
 * branded publish and on uploads.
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

/** Every font name on aired's own list, Google families first (the dashboard's suggestions). */
export const FONT_NAMES: readonly string[] = [...Object.keys(FONTS), ...Object.keys(SYSTEM_FONTS)];

const FONT_LOOKUP = new Map(FONT_NAMES.map((n) => [n.toLowerCase(), n]));

/**
 * A Google Fonts family name as aired accepts one: letters, digits and single
 * spaces, at most 40 characters ("Noto Sans JP", "42dot Sans"). Nothing that
 * can leave a quoted CSS string or a URL's query (no quotes, commas,
 * semicolons, slashes or brackets). Whether Google really has the family
 * isn't known here: each family is fetched with its own stylesheet link
 * (fontsHrefs), so a misspelt one can't stop the others loading.
 */
const GOOGLE_FAMILY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]| (?! ))*$/;
/** Words CSS reads as generic families or keywords: never a Google family. */
const NOT_FAMILIES = new Set(["serif", "sans", "monospace", "cursive", "fantasy", "math", "emoji", "fangsong", "inherit", "initial", "unset", "revert", "default", "none", "auto", "normal"]);
/** Uploaded font names (another part of aired cleans them): letters, digits, spaces and dashes, at most 60. */
const UPLOADED_RE = /^[A-Za-z0-9][A-Za-z0-9 -]{0,59}$/;

/** Whether a name can be a Google Fonts family (any, not only aired's list). */
export function isGoogleFamily(name: string): boolean {
  return name.length <= 40 && GOOGLE_FAMILY_RE.test(name) && !name.endsWith(" ") && !NOT_FAMILIES.has(name.toLowerCase()) && SYSTEM_FONTS[name] === undefined;
}

/**
 * The canonical name of a font a kit may use, or null: one on aired's list
 * (case and spacing forgiven), a system stack, one of `uploaded` (the
 * system's own font files, matched without case), or any other Google Fonts
 * family name (isGoogleFamily), kept as written.
 */
export function fontName(input: unknown, uploaded: readonly string[] = []): string | null {
  if (typeof input !== "string") return null;
  const tidy = input.trim().replace(/^["']|["']$/g, "").replace(/\s+/g, " ");
  if (tidy === "" || tidy.length > 60) return null;
  const known = FONT_LOOKUP.get(tidy.toLowerCase());
  if (known !== undefined) return known;
  const up = uploaded.find((u) => u.toLowerCase() === tidy.toLowerCase() && UPLOADED_RE.test(u));
  if (up !== undefined) return up;
  return isGoogleFamily(tidy) ? tidy : null;
}

/** The CSS font-family value for a font name fontName gave (a system stack, or the name quoted with a fallback). */
export function fontStack(name: string): string {
  const sys = SYSTEM_FONTS[name];
  if (sys !== undefined) return sys;
  const cat = FONTS[name];
  if (cat !== undefined) return `"${name}", ${FALLBACK[cat]}`;
  // Any other name was checked by fontName (letters, digits, spaces, dashes): safe inside quotes.
  return UPLOADED_RE.test(name) ? `"${name}", ${FALLBACK.sans}` : FALLBACK.sans;
}

const MAX_GOOGLE_FAMILIES = 12;

/** The Google families among `fonts` (aired's list or any valid name), not system stacks or `exclude`, at most 12. */
function googleFamilies(fonts: readonly string[], exclude: readonly string[] = []): string[] {
  const skip = new Set(exclude.map((f) => f.toLowerCase()));
  const out: string[] = [];
  for (const f of fonts) {
    if (out.includes(f) || skip.has(f.toLowerCase())) continue;
    if (FONTS[f] === undefined && !isGoogleFamily(f)) continue;
    out.push(f);
    if (out.length >= MAX_GOOGLE_FAMILIES) break;
  }
  return out;
}

/** One family's part of a Google Fonts URL: aired's list at 400 and 700 (they all have both), any other family at its default weight. */
const familyParam = (f: string) => `family=${f.replace(/ /g, "+")}${FONTS[f] !== undefined ? ":wght@400;700" : ""}`;

/** One Google Fonts stylesheet for every family, or null when they're all system stacks. */
export function fontsHref(fonts: readonly string[], exclude: readonly string[] = []): string | null {
  const google = googleFamilies(fonts, exclude);
  if (google.length === 0) return null;
  return `https://fonts.googleapis.com/css2?${google.map(familyParam).join("&")}&display=swap`;
}

/**
 * The Google Fonts stylesheets for a set of families: aired's own list in one
 * link, then one link per other family, so a name Google doesn't have (it
 * answers 400 for the whole request) can't stop the rest loading.
 * `exclude`: families that load from elsewhere (uploaded font files).
 */
export function fontsHrefs(fonts: readonly string[], exclude: readonly string[] = [], weights: Readonly<Record<string, readonly number[]>> = {}): string[] {
  const google = googleFamilies(fonts, exclude);
  const known = google.filter((f) => FONTS[f] !== undefined);
  const other = google.filter((f) => FONTS[f] === undefined);
  const out: string[] = [];
  if (known.length > 0) out.push(`https://fonts.googleapis.com/css2?${known.map(familyParam).join("&")}&display=swap`);
  for (const f of other) out.push(`https://fonts.googleapis.com/css2?${familyParam(f)}&display=swap`);
  // The weights the type styles use beyond what those links load (600 for headings …), one more link per
  // family: if Google lacks one, only that link fails and the base weights still load.
  for (const f of google) {
    if (out.length >= MAX_FONT_LINKS) break;
    const base = FONTS[f] !== undefined ? [400, 700] : [400];
    const more = [...new Set(weights[f] ?? [])].filter((w) => Number.isInteger(w) && w >= 100 && w <= 900 && w % 100 === 0 && !base.includes(w)).sort((a, b) => a - b);
    if (more.length > 0) out.push(`https://fonts.googleapis.com/css2?family=${f.replace(/ /g, "+")}:wght@${more.join(";")}&display=swap`);
  }
  return out;
}

/** At most this many font links in a page's brand block (withoutOldBlock removes up to 14 on republish). */
const MAX_FONT_LINKS = 14;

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
export function mergeSettings(base: BrandSettings, input: unknown, opts: { uploadedFonts?: readonly string[] } = {}): SettingsResult {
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
    const name = fontName(v, opts.uploadedFonts);
    if (name === null) return bad(`${key}_font`, `${key} font must be a Google Fonts family name (letters, digits and spaces, like Inter or Noto Sans JP) or system-sans, system-serif, system-mono.`);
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
  const lv = brandLogoVars(s, logo);
  return vars.map(([k, v]) => `${k}:${v}`).join(";") + (lv !== "" ? `;${lv}` : "");
}

/** The logo variables alone (--brand-logo, -light, -dark), or "" when there's no logo. */
export function brandLogoVars(s: BrandSettings, logo: { light: string | null; dark: string | null } = { light: null, dark: null }): string {
  // URLs aired made from the kit id and a hash: letters, digits, / . : - only.
  const url = (u: string | null) => (u !== null && /^https?:\/\/[A-Za-z0-9.:\-/?=_]+$/.test(u) ? `url("${u}")` : null);
  const own = isDark(s.colors.background) ? (logo.dark ?? logo.light) : (logo.light ?? logo.dark);
  const out: string[] = [];
  for (const [name, u] of [["--brand-logo", url(own)], ["--brand-logo-light", url(logo.light)], ["--brand-logo-dark", url(logo.dark)]] as const) {
    if (u !== null) out.push(`${name}:${u}`);
  }
  return out.join(";");
}

/** The whole block get_brand_kit gives agents: variables, plus base fonts they can keep or drop. */
export function brandCss(s: BrandSettings, logo?: { light: string | null; dark: string | null }): string {
  return `:root{${brandVars(s, logo)}}`;
}

// --- Into an HTML page -------------------------------------------------------------

/** How much of a page's start is searched for its <head> tags. */
export const HEAD_SCAN_MAX = 65536;
/** A <meta> tag longer than this isn't read. */
const META_TAG_MAX = 2048;

/** A page's <head> as lowercase text: up to </head> or <body, at most HEAD_SCAN_MAX characters. */
function headText(html: string): string {
  const lower = html.slice(0, HEAD_SCAN_MAX).toLowerCase();
  const ends = [lower.indexOf("</head>"), lower.indexOf("<body")].filter((n) => n !== -1);
  return ends.length === 0 ? lower : lower.slice(0, Math.min(...ends));
}

/** A tag's attributes, read from one short tag (linear: no part of the pattern can backtrack across another). */
export function tagAttrs(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of tag.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    const name = a[1]!.toLowerCase();
    if (!out.has(name)) out.set(name, a[2] ?? a[3] ?? a[4] ?? "");
  }
  return out;
}

/**
 * The content of a page's `<meta name="aired-brand">` in its <head>, or null
 * when it has none. Each `<meta` is found with indexOf and only that short
 * tag is read, so no input makes this slow.
 */
export function brandMeta(html: string): string | null {
  const head = headText(html);
  for (let i = head.indexOf("<meta"); i !== -1; ) {
    const end = head.indexOf(">", i);
    if (end === -1) break;
    // Go on after this tag's end either way, so each character is scanned once.
    if (end - i > META_TAG_MAX) { i = head.indexOf("<meta", end); continue; }
    const attrs = tagAttrs(head.slice(i + 5, end));
    if (attrs.get("name") === "aired-brand") return attrs.get("content") ?? "";
    i = head.indexOf("<meta", end);
  }
  return null;
}

/** Whether the page asks for body and heading fonts too: `<meta name="aired-brand" content="fonts">`. */
export function asksForBrandFonts(html: string): boolean {
  const content = brandMeta(html);
  return content !== null && content.split(/[\s,]+/).includes("fonts");
}

/**
 * An earlier publish's block (the variables <style> and the font <link>),
 * cut out in one pass: each marker is looked for only in the first
 * HEAD_SCAN_MAX characters (where aired puts it), a bounded number of each, and
 * the kept pieces are joined once. Linear in the page's length, whatever it holds.
 */
function withoutOldBlock(html: string): string {
  const head = html.slice(0, HEAD_SCAN_MAX);
  const cuts: Array<[number, number]> = [];
  // A font link per family (up to 12, fontsHrefs), so up to 14 links; two of each other block.
  for (const [open, close, max] of [['<style id="aired-brand">', "</style>", 2], ['<style id="aired-brand" ', "</style>", 2], ['<link id="aired-brand-fonts', ">", 14], ['<link id="aired-brand-components"', ">", 2], ['<script id="aired-brand-components"', "</script>", 2]] as const) {
    let from = 0;
    for (let n = 0; n < max; n++) {
      const i = head.indexOf(open, from);
      if (i === -1) break;
      const j = html.indexOf(close, i + open.length);
      if (j === -1) break;
      let k = j + close.length;
      while (k < html.length && (html[k] === " " || html[k] === "\n" || html[k] === "\r" || html[k] === "\t")) k++;
      cuts.push([i, k]);
      from = k;
    }
  }
  if (cuts.length === 0) return html;
  cuts.sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let at = 0;
  for (const [i, k] of cuts) {
    if (k <= at) continue;
    parts.push(html.slice(at, Math.max(at, i)));
    at = Math.max(at, k);
  }
  parts.push(html.slice(at));
  return parts.join("");
}

/** A components URL as aired makes it: http(s), a host, then /ds/<key>/components.(js|css), nothing that could leave an attribute. */
const safeAiredUrl = (u: string): boolean => /^https?:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?\/ds\/[A-Za-z0-9]{8,32}\/components\.(js|css)$/.test(u);

/** Where a tag like <head …> opens and ends in the first HEAD_SCAN_MAX characters, by indexOf; null if absent. */
function findTag(html: string, name: string): { start: number; end: number } | null {
  const lower = html.slice(0, HEAD_SCAN_MAX).toLowerCase();
  for (let i = lower.indexOf("<" + name); i !== -1; i = lower.indexOf("<" + name, i + 1)) {
    const next = lower[i + name.length + 1];
    if (next !== ">" && next !== " " && next !== "\n" && next !== "\r" && next !== "\t" && next !== "/") continue;
    const end = lower.indexOf(">", i);
    return end === -1 ? null : { start: i, end: end + 1 };
  }
  return null;
}

/**
 * An HTML page with the kit: a `<style id="aired-brand">` of CSS variables
 * (and, when the page asks with `<meta name="aired-brand" content="fonts">`,
 * zero-specificity body and heading fonts) and the font stylesheet link, at
 * the top of <head> so the page's own CSS comes after and wins. Nothing else
 * in the page changes. Republishing replaces an earlier block instead of
 * adding a second. Every search is a linear indexOf scan of the page's start.
 */
export function injectBrandHtml(
  html: string,
  s: BrandSettings,
  logo?: { light: string | null; dark: string | null },
  extra: { vars?: string; fonts?: string[]; system?: string; /** Families that load from uploaded files, not Google. */ uploadedFonts?: string[]; /** The weights each family's type styles use (lib/design-system.ts fontWeightsOf). */ fontWeights?: Record<string, number[]>; components?: { js: string; css: string } } = {},
): string {
  const clean = withoutOldBlock(html);
  const fonts = asksForBrandFonts(clean)
    ? `:where(body){font-family:var(--brand-font-body)}:where(h1,h2,h3,h4,h5,h6){font-family:var(--brand-font-heading)}`
    : "";
  const hrefs = fontsHrefs(extra.fonts ?? [s.fonts.heading, s.fonts.body], extra.uploadedFonts, extra.fontWeights);
  // extra.vars is a design system's token variables (lib/design-system.ts tokenVarsFor), built from
  // checked values only. The system's slug isn't written into the page: a client's name shouldn't be public.
  // A design system's variables already hold --brand-*; only the logo's are added.
  const lv = brandLogoVars(s, logo);
  const vars = extra.vars !== undefined ? extra.vars + (lv !== "" ? `:root{${lv}}` : "") : `:root{${brandVars(s, logo)}}`;
  // A design system's live components (lib/design-components.ts componentTags): aired-made https URLs on the
  // site's origin with a random key, checked again here so nothing else can be written into the tag.
  const comps = extra.components !== undefined && safeAiredUrl(extra.components.css) && safeAiredUrl(extra.components.js) ? extra.components : null;
  const block =
    hrefs.map((href, i) => `<link id="aired-brand-fonts${i === 0 ? "" : `-${i + 1}`}" rel="stylesheet" href="${href}">`).join("") +
    `<style id="aired-brand">${vars}${fonts}</style>` +
    (comps !== null ? `<link id="aired-brand-components" rel="stylesheet" href="${comps.css}"><script id="aired-brand-components" src="${comps.js}"></script>` : "");
  const head = findTag(clean, "head");
  if (head !== null) return clean.slice(0, head.end) + block + clean.slice(head.end);
  const root = findTag(clean, "html");
  if (root !== null) return clean.slice(0, root.end) + `<head>${block}</head>` + clean.slice(root.end);
  const lead = clean.length - clean.trimStart().length;
  if (clean.slice(lead, lead + 9).toLowerCase() === "<!doctype") {
    const end = clean.indexOf(">", lead);
    if (end !== -1) return clean.slice(0, end + 1) + block + clean.slice(end + 1);
  }
  return block + clean;
}

// --- For aired's Markdown docs and decks -------------------------------------------

/** What doc-render needs: the settings and the logo to draw, as a data: URI (or null). */
export type RenderBrand = {
  settings: BrandSettings;
  logo: string | null;
  /** Every font family to load (a design system's type styles too); heading and body when absent. */
  fonts?: string[];
  /** Families that load from uploaded font files, not Google (never asked of Google Fonts). */
  uploadedFonts?: string[];
  /** The weights each family's type styles use (lib/design-system.ts fontWeightsOf), loaded beside the base weights. */
  fontWeights?: Record<string, number[]>;
  /** A design system's type styles as CSS for a doc and for a deck (lib/design-system.ts typeCss), built from checked values. */
  typeCss?: { doc: string; deck: string };
};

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
  if (type === "image/svg+xml") {
    const svg = sanitizeLogoSvg(new TextDecoder().decode(bytes));
    if (svg === null) return { ok: false, error: "That SVG couldn't be used as a logo: it needs an <svg> root, no DOCTYPE or entities, and no CSS that loads other files (@import, url() to another file)." };
    const out = new TextEncoder().encode(svg);
    if (out.length > BRAND_LIMITS.logoMaxBytes) return { ok: false, error: `The logo is over ${BRAND_LIMITS.logoMaxBytes / 1024} KB.` };
    return { ok: true, type, bytes: out, width: null, height: null };
  }
  // PNG, JPEG and WebP: their size in pixels, read from the header, capped like PNG's.
  const size = imageSize(type, bytes);
  const label = type === "image/png" ? "PNG" : type === "image/jpeg" ? "JPEG" : "WebP";
  if (size === null) return { ok: false, error: `Couldn't read the ${label}'s size; export it again as a PNG or an SVG.` };
  if (size.width === 0 || size.height === 0 || size.width > BRAND_LIMITS.logoMaxSide || size.height > BRAND_LIMITS.logoMaxSide) {
    return { ok: false, error: `The ${label} must be at most ${BRAND_LIMITS.logoMaxSide}×${BRAND_LIMITS.logoMaxSide} pixels.` };
  }
  return { ok: true, type, bytes, width: size.width, height: size.height };
}

/**
 * An image's size: PNG and WebP from their headers, JPEG from its first
 * frame header (a linear walk over the segments), SVG from the root's
 * viewBox or width and height. Null when it can't be read.
 */
export function imageSize(type: LogoType, b: Uint8Array): { width: number; height: number } | null {
  const u16be = (i: number) => (b[i]! << 8) | b[i + 1]!;
  if (type === "image/png") {
    if (b.length < 24) return null;
    return { width: ((b[16]! << 24) | (b[17]! << 16) | (b[18]! << 8) | b[19]!) >>> 0, height: ((b[20]! << 24) | (b[21]! << 16) | (b[22]! << 8) | b[23]!) >>> 0 };
  }
  if (type === "image/jpeg") {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      // Start of frame (baseline, progressive, ...), not DHT (C4), JPG (C8) or DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: u16be(i + 7), height: u16be(i + 5) };
      const len = u16be(i + 2);
      if (len < 2) return null;
      i += 2 + len;
    }
    return null;
  }
  if (type === "image/webp") {
    if (b.length < 30) return null;
    const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
    if (chunk === "VP8 ") return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff };
    if (chunk === "VP8L") return { width: 1 + (((b[22]! & 0x3f) << 8) | b[21]!), height: 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6)) };
    if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
    return null;
  }
  const text = new TextDecoder().decode(b.subarray(0, 4096));
  const start = text.toLowerCase().indexOf("<svg");
  const end = start === -1 ? -1 : text.indexOf(">", start);
  if (end === -1) return null;
  const attrs = tagAttrs(text.slice(start + 4, end));
  const vb = (attrs.get("viewbox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb[2]! > 0 && vb[3]! > 0) return { width: vb[2]!, height: vb[3]! };
  const w = Number.parseFloat(attrs.get("width") ?? "");
  const h = Number.parseFloat(attrs.get("height") ?? "");
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

/** A logo data: URI's width over height, for laying it out; 4 when its size can't be read. */
export function logoAspect(dataUri: string): number {
  const m = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,/.exec(dataUri);
  const bytes = m === null ? null : logoFromBase64(dataUri);
  const size = m === null || bytes === null ? null : imageSize(m[1] as LogoType, bytes);
  const r = size === null ? 4 : size.width / size.height;
  return Number.isFinite(r) && r > 0 ? Math.min(Math.max(r, 0.5), 8) : 4;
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
  return safeCssText(css) && safeCssText(withoutCssComments(css));
}

/** CSS with its comments removed, by indexOf (an unclosed comment runs to the end, as in CSS). */
function withoutCssComments(css: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const open = css.indexOf("/*", i);
    if (open === -1) return out + css.slice(i);
    out += css.slice(i, open);
    const close = css.indexOf("*/", open + 2);
    if (close === -1) return out;
    i = close + 2;
  }
}

const isCssSpace = (ch: string | undefined) => ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || ch === "\f";

/**
 * Every url( in lowercase CSS points inside the SVG: url(#id), url('#id')
 * or url("#id"), and nothing else. A manual scan: skip spaces, an optional
 * quote, the target, the same quote, spaces, then `)`. Linear, whatever the input.
 */
function urlsOnlyToFragments(c: string): boolean {
  for (let i = c.indexOf("url"); i !== -1; i = c.indexOf("url", i + 3)) {
    let j = i + 3;
    while (isCssSpace(c[j])) j++;
    if (c[j] !== "(") continue; // "url" as part of another word
    j++;
    while (isCssSpace(c[j])) j++;
    const quote = c[j] === '"' || c[j] === "'" ? c[j]! : "";
    if (quote !== "") j++;
    if (c[j] !== "#") return false;
    let k = j + 1;
    while (k < c.length && /[a-z0-9_.:-]/.test(c[k]!)) k++;
    if (k === j + 1) return false;
    if (quote !== "") {
      if (c[k] !== quote) return false;
      k++;
    }
    while (isCssSpace(c[k])) k++;
    if (c[k] !== ")") return false;
    i = k - 2;
  }
  return true;
}

function safeCssText(css: string): boolean {
  const c = css.toLowerCase();
  if (/[\\<]|@import|@font-face|@namespace|expression\s*\(|image-set\s*\(|\bsrc\s*\(|javascript:|behavior\s*:|-moz-binding/.test(c)) return false;
  return urlsOnlyToFragments(c);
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
