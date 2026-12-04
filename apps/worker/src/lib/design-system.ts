/**
 * Design systems: what an account's brand kit grew into. Each account can
 * keep several (one per client, say), one of them the default, and each is
 * a small brand book that people browse and agents read before they make a
 * deck, doc or dashboard: a README written as the brand book, tokens, logos,
 * and a few simple components. lib/brand-store.ts keeps them,
 * routes/design-systems.ts and routes/brand.ts serve them,
 * lib/design-book.ts draws the browsable page.
 *
 * The tokens follow the grammar of Claude's design-system `tokens.json`
 * (tokensJson writes it exactly; changeFromTokensJson reads it back): each
 * token is `{name, value, usage}`; a colour carries one value per theme
 * (`{"light": "#ffffff", "dark": "#0a0a0b"}`), and so may spacing, radius
 * and shadow tokens (Claude allows it for colour and shadow only); type
 * styles sit in groups with font families; any other family (opacity,
 * z-index, motion …) is a list of plain CSS values. On top of the tokens a
 * system keeps the brand kit's simple settings (name, heading and body
 * fonts, footer, base radius, density) and `roles`, which name the colour
 * tokens aired's own Markdown docs and decks draw with (primary, accent,
 * background, text). A brand kit from before design systems (tokens JSON
 * without `v: 2`) reads as a one-theme system with the same values
 * (fromSettings), and a system stored before this grammar reads the same
 * as it did (its numbers keep their meaning), so nothing is lost.
 *
 * Safety. Everything here is the account holder's input and reaches pages
 * other people open and agents that read it, so nothing is passed through:
 * - colours are hex, a CSS colour function with plain numbers, or an alias
 *   of another colour token (lib/color-space.ts rebuilds them; no var(),
 *   url(), color-mix() or names);
 * - token names are letters, digits, `_`, `.` and `-` (a `.` is escaped in
 *   CSS); theme ids, family keys and slugs are lowercase; none can leave a
 *   CSS custom property, a class name, an attribute value or a file name;
 * - fonts are names of letters, digits and spaces (lib/brand-kit.ts
 *   fontName) or a family key whose stack is letters, digits, spaces,
 *   quotes, commas, dots and dashes only; no uploaded font bytes here;
 * - lengths and numbers are parsed and written back from what was parsed;
 *   a shadow is parsed into lengths and a colour; other families' values
 *   are a short allow-listed character set with balanced brackets and no
 *   url() or var();
 * - usage notes, group names and the README are text, drawn escaped (the
 *   README through the Markdown renderer with raw HTML off);
 * - component snippets are rebuilt from an allow-list of HTML elements and
 *   attributes (sanitizeComponentHtml), their CSS can load nothing
 *   (safeSvgCss), and they are only ever shown in a sandboxed frame that
 *   runs no script (lib/design-book.ts).
 *
 * Every scan of text that came from outside (CSS, Markdown, HTML) is linear:
 * indexOf loops, or regexes anchored on short, bounded strings. Alias chains
 * are resolved with a memo, once per token and theme.
 *
 * Imports only lib/brand-kit.ts and lib/color-space.ts (both import-free), so
 * tests load it directly.
 */

import {
  BRAND_LIMITS,
  DEFAULT_SETTINGS,
  DENSITIES,
  FONTS,
  SYSTEM_FONTS,
  brandVars,
  contrast,
  fontName,
  fontStack,
  fontsHrefs,
  isDark,
  isGoogleFamily,
  mergeSettings,
  onColor,
  plainText,
  safeSvgCss,
  type BrandSettings,
  type Density,
} from "./brand-kit.ts";
import { aliasOf, colorToHex, colorValue, hexValue } from "./color-space.ts";

export const DS_LIMITS = {
  themes: 8,
  colors: 600,
  typeStyles: 80,
  typeGroups: 12,
  /** Tokens in each of spacing, radius, shadow and every other family. */
  scale: 60,
  extraFamilies: 12,
  /** type.families entries, and Google Fonts families one system loads. */
  families: 12,
  fontFiles: 64,
  components: 16,
  shadowLayers: 8,
  aliasDepth: 16,
  readmeBytes: 64 * 1024,
  componentHtmlBytes: 12 * 1024,
  componentCssBytes: 12 * 1024,
  usageMax: 1000,
  noteMax: 400,
  sampleMax: 200,
  groupMax: 40,
  nameMax: 40,
  slugMax: 40,
  /** Distinct Google Fonts families one system can load. */
  googleFamilies: 12,
} as const;

/** Slugs a system can't take: they're words in the API's and CLI's paths. */
export const RESERVED_SLUGS = new Set(["default", "none", "import", "new", "fonts", "preview", "true", "false", "all"]);

// --- Shapes ---------------------------------------------------------------------------

export type Theme = { id: string; name: string };
export type ColorToken = { name: string; group: string; value: Record<string, string>; usage: string };
/** A CSS length as Claude's grammar has it: a number (px) or a string like "12px", "0.75rem", "1em", "50%", "0". */
export type Length = number | string;
/** One value for every theme, or one per theme id. */
export type Themed<T> = T | Record<string, T>;
export type TypeStyle = {
  name: string;
  group: string;
  /** A font name (lib/brand-kit.ts fontName) or a key of `families`. */
  family: string;
  size: Length;
  /** 1–1000, or a range "300 800" (rendered at its first number). */
  weight: number | string;
  /** A unitless number under 10, or a length. */
  lineHeight: Length;
  /** "normal", "0", or a length with its unit ("-0.02em", "1px"). */
  letterSpacing: string;
  fontStyle: "normal" | "italic";
  opticalSize: number | null;
  sample: string;
  usage: string;
};
export type FontFamily = { key: string; stack: string };
/** An uploaded font face, as Claude's `type.fonts[]` lists it (the bytes live elsewhere). */
export type FontFile = { family: string; file: string; weight: string; style: "normal" | "italic" | "oblique"; features?: string; unicodeRange?: string };
export type ScaleToken = { name: string; value: Themed<Length>; usage: string };
export type ShadowLayer = { inset: boolean; x: string; y: string; blur: string; spread: string; color: string | null };
export type ShadowToken = { name: string; value: Themed<string>; usage: string };
export type ExtraToken = { name: string; value: number | string; usage: string };
/** Any other token family (opacity, zIndex, motion …): plain CSS values, one section each. */
export type ExtraFamily = { key: string; note: string; tokens: ExtraToken[] };
export type FamilyNotes = { color?: string; spacing?: string; radius?: string; shadow?: string };
export type Roles = { primary: string | null; accent: string | null; background: string | null; text: string | null };

/** Everything stored in brand_kits.tokens for a design system. */
export type SystemTokens = {
  v: 2;
  name: string;
  footer: string | null;
  density: Density;
  /** The base corner radius in px (the brand kit's), used by aired's docs and decks. */
  radius: number;
  /** Font names or family keys. */
  fonts: { heading: string; body: string; mono: string };
  themes: Theme[];
  colors: ColorToken[];
  roles: Roles;
  type: TypeStyle[];
  families: FontFamily[];
  fontFiles: FontFile[];
  spacing: ScaleToken[];
  radii: ScaleToken[];
  shadows: ShadowToken[];
  extras: ExtraFamily[];
  notes: FamilyNotes;
};

export type Component = { name: string; slug: string; group: string; html: string; css: string; usage: string; height: number };

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** Token and type style names, as Claude's tokens.json has them: case kept. */
export const TOKEN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Theme ids and font family keys: the same, lowercase. */
const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** A component name or slug as aired keeps it: lowercase, words joined by dashes. Null if nothing usable is left. */
export function tokenName(input: unknown, max = 48): string | null {
  if (typeof input !== "string") return null;
  const s = input
    .trim()
    .toLowerCase()
    .slice(0, 200)
    .replace(/^-+/, "")
    .replace(/[\s_.\/]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return s !== "" && NAME_RE.test(s) && !PROTO_NAMES.has(s) ? s : null;
}

/** Names that are properties of every JS object: never a theme or token id (they're keys in per-theme value maps). */
const PROTO_NAMES = new Set(["constructor", "prototype", "proto", "__proto__", "hasownproperty", "tostring", "valueof", "isprototypeof", "tolocalestring", "propertyisenumerable", "__definegetter__", "__definesetter__", "__lookupgetter__", "__lookupsetter__"]);

/**
 * A token or type style name in Claude's grammar, `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}`,
 * case kept: a leading `--` or `.` goes, spaces and slashes become dashes,
 * anything else is dropped. Null if nothing usable is left.
 */
export function tokenId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input
    .trim()
    .slice(0, 200)
    .replace(/^(--|\.)+/, "")
    .replace(/[\s/]+/g, "-")
    .replace(/[^A-Za-z0-9_.-]/g, "")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64);
  return s !== "" && TOKEN_NAME_RE.test(s) && !PROTO_NAMES.has(s.toLowerCase()) && !PROTO_NAMES.has(input.trim().toLowerCase()) ? s : null;
}

/** A theme id or font family key: like tokenId, lowercase. */
export function keyId(input: unknown, max = 64): string | null {
  if (typeof input !== "string") return null;
  const s = input
    .trim()
    .toLowerCase()
    .slice(0, 200)
    .replace(/^(--|\.)+/, "")
    .replace(/[\s/]+/g, "-")
    .replace(/[^a-z0-9_.-]/g, "")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, max)
    .replace(/[-_.]+$/, "");
  return s !== "" && KEY_RE.test(s) && !PROTO_NAMES.has(s) && !PROTO_NAMES.has(input.trim().toLowerCase()) ? s : null;
}

/** A system's slug from its name ("Acme (client)" → "acme-client"); "brand" when nothing is left. */
export function slugify(name: string): string {
  const s = tokenName(name.normalize("NFKD").replace(/[̀-ͯ]/g, ""), DS_LIMITS.slugMax) ?? "brand";
  return RESERVED_SLUGS.has(s) ? `${s}-system` : s;
}

/** Whether a slug is one a system can have (and a CLI or agent can send). */
export const validSlug = (s: unknown): s is string => typeof s === "string" && s.length <= DS_LIMITS.slugMax && NAME_RE.test(s) && !RESERVED_SLUGS.has(s);

/** Text over several lines (a usage note): control characters other than line breaks go, as do bidi and zero-width characters; capped. */
export function noteText(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  const t = input
    .slice(0, max * 4)
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const chars = Array.from(t);
  return chars.length > max ? chars.slice(0, max).join("").trim() : t;
}

/** A hex colour (#rgb/#rgba/#rrggbb/#rrggbbaa) as lowercase #rrggbb or #rrggbbaa (alpha ff dropped). For any token colour, see colorValue. */
export function tokenColor(input: unknown): string | null {
  return typeof input === "string" ? hexValue(input) : null;
}

export { colorValue, colorToHex } from "./color-space.ts";

/** A colour with alpha laid over an opaque background, as #rrggbb (what a reader sees). */
export function flatten(color: string, background: string): string {
  if (color.length !== 9) return color.slice(0, 7);
  const a = Number.parseInt(color.slice(7, 9), 16) / 255;
  const ch = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16);
  const bg = background.slice(0, 7);
  const mix = [1, 3, 5].map((i) => Math.round(ch(color, i) * a + ch(bg, i) * (1 - a)));
  return `#${mix.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

// --- Defaults -------------------------------------------------------------------------

const DEFAULT_THEMES: Theme[] = [
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
];

const c2 = (light: string, dark: string) => ({ light, dark });

const DEFAULT_COLORS: ColorToken[] = [
  { name: "background", group: "Surfaces", value: c2("#ffffff", "#0b0b0d"), usage: "Page background." },
  { name: "surface", group: "Surfaces", value: c2("#f5f5f7", "#151518"), usage: "Cards, table headers and raised areas." },
  { name: "border", group: "Surfaces", value: c2("#e4e4e7", "#2a2a2f"), usage: "Hairlines, dividers and card outlines." },
  { name: "text", group: "Text", value: c2("#111113", "#ededef"), usage: "Body text and headings." },
  { name: "text-muted", group: "Text", value: c2("#55555d", "#a1a1a8"), usage: "Captions, labels and secondary text. Passes 4.5:1 on background." },
  { name: "primary", group: "Brand", value: c2("#4f46e5", "#8b83ff"), usage: "Buttons, links and the main accent. One per screen." },
  { name: "on-primary", group: "Brand", value: c2("#ffffff", "#0b0b0d"), usage: "Text and icons on primary." },
  { name: "accent", group: "Brand", value: c2("#d97706", "#fbbf24"), usage: "Highlights and quotes, sparingly." },
  { name: "success", group: "States", value: c2("#15803d", "#4ade80"), usage: "Positive changes and confirmations." },
  { name: "danger", group: "States", value: c2("#b91c1c", "#f87171"), usage: "Errors and negative changes." },
];

const ts = (name: string, group: string, family: string, size: number, weight: number, lineHeight: number, letterSpacing: string, usage: string): TypeStyle => ({
  name, group, family, size, weight, lineHeight, letterSpacing, fontStyle: "normal", opticalSize: null, sample: "", usage,
});

const DEFAULT_TYPE: TypeStyle[] = [
  ts("display", "Headings", "Inter", 48, 700, 1.1, "-0.02em", "Cover titles and the one big number."),
  ts("h1", "Headings", "Inter", 34, 700, 1.2, "-0.015em", "Page and slide titles."),
  ts("h2", "Headings", "Inter", 26, 600, 1.25, "-0.01em", "Section headings."),
  ts("h3", "Headings", "Inter", 20, 600, 1.3, "0", "Sub-sections and card titles."),
  ts("body", "Text", "Inter", 16, 400, 1.6, "0", "Paragraphs and lists."),
  ts("small", "Text", "Inter", 13, 400, 1.5, "0", "Captions, footnotes and table labels."),
  ts("code", "Code", "JetBrains Mono", 14, 400, 1.55, "0", "Code, IDs and numbers that line up."),
];

const DEFAULT_SPACING: ScaleToken[] = [4, 8, 12, 16, 24, 32, 48, 64].map((v, i) => ({ name: `space-${i + 1}`, value: v, usage: i === 3 ? "The default gap inside cards." : i === 5 ? "Between sections." : "" }));
const DEFAULT_RADII: ScaleToken[] = [
  { name: "radius-sm", value: 4, usage: "Chips, inputs' inner parts." },
  { name: "radius-md", value: 8, usage: "Buttons and inputs." },
  { name: "radius-lg", value: 12, usage: "Cards and callouts." },
  { name: "radius-full", value: 999, usage: "Pills and avatars." },
];
const DEFAULT_SHADOWS: ShadowToken[] = [
  { name: "shadow-sm", value: { light: "0 1px 2px 0 #0000001a", dark: "0 1px 2px 0 #00000066" }, usage: "Buttons and small raised things." },
  { name: "shadow-md", value: { light: "0 8px 24px -8px #00000033", dark: "0 8px 24px -8px #000000b3" }, usage: "Popovers and cards that float." },
];
const DEFAULT_EXTRAS: ExtraFamily[] = [
  {
    key: "motion",
    note: "How long things take to move, and how they ease.",
    tokens: [
      { name: "duration-fast", value: "120ms", usage: "Hover and press feedback." },
      { name: "duration-base", value: "200ms", usage: "Menus, popovers and most transitions." },
      { name: "ease-out", value: "cubic-bezier(0.2, 0, 0, 1)", usage: "Things arriving on screen." },
    ],
  },
];

export const DEFAULT_README = `# Brand book

Write how this brand looks and speaks here. Agents read this README and the tokens before they make a deck, doc or dashboard, so be concrete.

## Principles

- Clear before clever: one idea per slide, one message per chart.
- Plenty of space; let the content breathe.

## Voice

Plain, warm and direct. Short sentences. Say what changed and why it matters.

## Colour rules

- Primary is for the main action and links only, never large fills.
- Body text uses \`text\`; secondary text uses \`text-muted\`. Both pass 4.5:1 in every theme.

## Do and don't

- Do use the logo once per page or slide, top left.
- Don't stretch, recolour or redraw the logo.
`;

const cloneThemed = <T>(v: Themed<T>): Themed<T> => (typeof v === "object" && v !== null ? { ...(v as Record<string, T>) } : v);

/** A new system: aired's defaults, two themes. */
export function defaultTokens(name = "My brand"): SystemTokens {
  return {
    v: 2,
    name,
    footer: null,
    density: "comfortable",
    radius: 8,
    fonts: { heading: "Inter", body: "Inter", mono: "JetBrains Mono" },
    themes: DEFAULT_THEMES.map((t) => ({ ...t })),
    colors: DEFAULT_COLORS.map((t) => ({ ...t, value: { ...t.value } })),
    roles: { primary: "primary", accent: "accent", background: "background", text: "text" },
    type: DEFAULT_TYPE.map((t) => ({ ...t })),
    families: [],
    fontFiles: [],
    spacing: DEFAULT_SPACING.map((t) => ({ ...t })),
    radii: DEFAULT_RADII.map((t) => ({ ...t })),
    shadows: DEFAULT_SHADOWS.map((t) => ({ ...t, value: cloneThemed(t.value) })),
    extras: DEFAULT_EXTRAS.map((f) => ({ ...f, tokens: f.tokens.map((t) => ({ ...t })) })),
    notes: {},
  };
}

/** A brand kit from before design systems, as a one-theme system with the same values. */
export function fromSettings(s: BrandSettings): SystemTokens {
  const t: Theme = { id: isDark(s.colors.background) ? "dark" : "light", name: isDark(s.colors.background) ? "Dark" : "Light" };
  const one = (hex: string) => ({ [t.id]: hex });
  const colors: ColorToken[] = [
    { name: "background", group: "Surfaces", value: one(s.colors.background), usage: "Page background." },
    { name: "text", group: "Text", value: one(s.colors.text), usage: "Body text and headings." },
    { name: "primary", group: "Brand", value: one(s.colors.primary), usage: "Links, headings' accents and the deck's top bar." },
    { name: "accent", group: "Brand", value: one(s.colors.accent), usage: "Highlights and quotes." },
    ...s.colors.chart.map((hex, i) => ({ name: `chart-${i + 1}`, group: "Charts", value: one(hex), usage: i === 0 ? "Chart series, in order." : "" })),
  ];
  return {
    v: 2,
    name: s.name,
    footer: s.footer,
    density: s.density,
    radius: s.radius,
    fonts: { heading: s.fonts.heading, body: s.fonts.body, mono: "system-mono" },
    themes: [t],
    colors,
    roles: { primary: "primary", accent: "accent", background: "background", text: "text" },
    type: [],
    families: [],
    fontFiles: [],
    spacing: [],
    radii: [],
    shadows: [],
    extras: [],
    notes: {},
  };
}

// --- Reading what was stored ------------------------------------------------------------

/**
 * Stored tokens JSON as a system: v2 checked again (leniently: a value that
 * no longer passes is dropped alone, never the system), a brand kit's v1
 * settings converted, anything unreadable the defaults.
 */
export function parseTokens(json: string | null, name?: string): SystemTokens {
  let raw: unknown = null;
  try {
    raw = json === null ? null : JSON.parse(json);
  } catch {
    raw = null;
  }
  if (typeof raw === "object" && raw !== null && (raw as { v?: unknown }).v === 2) {
    const base = defaultTokens(name);
    // A system stored before families, font files and other families existed has none of them.
    const empty: SystemTokens = { ...base, families: [], fontFiles: [], extras: [], notes: {} };
    const r = applyTokens(empty, raw, { replace: true, lenient: true });
    if (r.ok) return r.tokens;
  }
  if (typeof raw === "object" && raw !== null) {
    const m = mergeSettings(DEFAULT_SETTINGS, raw);
    if (m.ok) return fromSettings(name !== undefined ? { ...m.settings, name } : m.settings);
  }
  return fromSettings(name !== undefined ? { ...DEFAULT_SETTINGS, name } : DEFAULT_SETTINGS);
}

// --- Checking values --------------------------------------------------------------------

export type TokensResult = { ok: true; tokens: SystemTokens; warnings: string[] } | { ok: false; error: string; field: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A number from a number or a string like "16px" / "1.5" / "-0.02em", within [min, max]; null otherwise. */
export function numberIn(input: unknown, min: number, max: number, unit: "px" | "em" | "" = ""): number | null {
  let n: number;
  if (typeof input === "number") n = input;
  else if (typeof input === "string") {
    const s = input.trim().toLowerCase();
    if (s.length > 24) return null;
    const m = /^(-?\d+(?:\.\d+)?)(px|em|rem)?$/.exec(s);
    if (m === null) return null;
    if (m[2] !== undefined && unit === "") return null;
    n = Number.parseFloat(m[1]!);
    if (m[2] === "rem" && unit === "px") n *= 16;
  } else return null;
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Math.round(n * 1000) / 1000;
}

const round = (n: number) => Math.round(n * 10000) / 10000;
const LENGTH_RE = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|%)$/;

/** Ranges a length may take, in px (rem and em count as 16px, % as itself). */
type LengthRange = { min: number; max: number; percent?: boolean };

/**
 * A length in Claude's grammar: a number (px), or "12px", "0.75rem", "1em",
 * "50%" or "0". Its JSON type is kept (a number stays a number) so a
 * tokens.json reads back as it was written. Null when it isn't one or is
 * out of range.
 */
export function lengthValue(input: unknown, range: LengthRange): Length | null {
  if (typeof input === "number") return Number.isFinite(input) && input >= range.min && input <= range.max ? round(input) : null;
  if (typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  if (s === "0") return "0";
  if (s.length > 24) return null;
  const m = LENGTH_RE.exec(s);
  if (m === null) return null;
  const n = Number.parseFloat(m[1]!);
  const unit = m[2]!;
  if (unit === "%" && !range.percent) return null;
  const px = unit === "rem" || unit === "em" ? n * 16 : n;
  if (!Number.isFinite(n) || px < range.min || px > range.max) return null;
  return `${round(n)}${unit}`;
}

/** A length as CSS (a number is px). */
export const lengthCss = (v: Length): string => (typeof v === "number" ? (v === 0 ? "0" : `${v}px`) : v);

/** A line height as CSS: a number stays unitless (a multiple of the font size), a length as it is. */
export const lineHeightCss = (v: Length): string => (typeof v === "number" ? String(v) : v);

/** About how many px a length is, for drawing a sample (rem and em at 16px). */
export function lengthPx(v: Length): number {
  if (typeof v === "number") return v;
  const m = LENGTH_RE.exec(v);
  if (m === null) return 0;
  const n = Number.parseFloat(m[1]!);
  return m[2] === "rem" || m[2] === "em" ? n * 16 : n;
}

/** A themed value in one theme: the value itself, or the theme's entry, else the first theme's. */
export function valueIn<T>(v: Themed<T>, themeId: string, firstTheme: string): T {
  if (typeof v !== "object" || v === null) return v;
  const m = v as Record<string, T>;
  return m[themeId] ?? m[firstTheme] ?? (Object.values(m)[0] as T);
}

/** Whether a themed value differs between themes. */
export const isThemedMap = <T>(v: Themed<T>): v is Record<string, T> => typeof v === "object" && v !== null;

/**
 * A shadow like `0 1px 2px 0 #0000001a, inset 0 0 0 1px rgb(0 0 0 / 10%)`
 * parsed into layers: optional `inset`, two to four lengths (px, rem, em or
 * a bare 0) and at most one colour (hex or a colour function). Anything else
 * (var(), url(), keywords) is refused. Layers split on commas outside
 * brackets, words on spaces outside brackets, in one pass over a short,
 * capped string.
 */
export function parseShadow(input: unknown): ShadowLayer[] | null {
  if (typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  if (s === "" || s.length > 400) return null;
  if (s === "none") return [];
  const layers: ShadowLayer[] = [];
  for (const part of splitTop(s, ",")) {
    let inset = false;
    let color: string | null = null;
    const lengths: string[] = [];
    for (const w of splitTop(part, " ")) {
      if (w === "inset" && !inset) { inset = true; continue; }
      if (w.startsWith("#") || w.includes("(")) {
        if (color !== null) return null;
        color = colorValue(w);
        if (color === null || aliasOf(color) !== null) return null;
        continue;
      }
      const l = lengthValue(w === "0" ? "0" : w, { min: -400, max: 400 });
      if (l === null || typeof l === "number") return null;
      lengths.push(l);
    }
    if (lengths.length < 2 || lengths.length > 4) return null;
    if ((lengths[2] ?? "0").startsWith("-")) return null;
    layers.push({ inset, x: lengths[0]!, y: lengths[1]!, blur: lengths[2] ?? "0", spread: lengths[3] ?? "0", color });
  }
  if (layers.length === 0 || layers.length > DS_LIMITS.shadowLayers) return null;
  return layers;
}

/** A string split on `sep` (a comma or a space) outside brackets; empty pieces dropped. One pass. */
function splitTop(s: string, sep: "," | " "): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    const isSep = sep === " " ? ch === " " || ch === "\t" || ch === "\n" : ch === sep;
    if (depth === 0 && isSep) {
      if (cur.trim() !== "") out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim() !== "") out.push(cur.trim());
  return out;
}

/** Shadow layers written back as CSS, from the parsed parts only. */
export function shadowCss(layers: ShadowLayer[]): string {
  if (layers.length === 0) return "none";
  return layers.map((l) => `${l.inset ? "inset " : ""}${l.x} ${l.y} ${l.blur} ${l.spread}${l.color !== null ? ` ${l.color}` : ""}`).join(", ");
}

/** A shadow as stored (rebuilt from its parts), or null. */
const shadowValue = (input: unknown): string | null => {
  const layers = parseShadow(input);
  return layers === null ? null : shadowCss(layers);
};

/** A plain CSS value for a family other than colour, type, spacing, radius and shadow: Claude's rule. */
export function extraValue(input: unknown): number | string | null {
  if (typeof input === "number") return Number.isFinite(input) && Math.abs(input) <= 1e9 ? round(input) : null;
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/\s+/g, " ");
  if (s === "" || s.length > 200 || !/^[A-Za-z0-9 #%(),./+_-]+$/.test(s)) return null;
  const lower = s.toLowerCase();
  if (lower.includes("url(") || lower.includes("var(") || lower.includes("expression(") || lower.includes("image(") || lower.includes("attr(")) return null;
  let depth = 0;
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return null;
  }
  return depth === 0 ? s : null;
}

/** A font family stack (Claude's type.families): names, quotes, commas, dots and dashes; balanced quotes; at most 200 characters. */
export function familyStack(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/\s+/g, " ");
  if (s === "" || s.length > 200 || !/^[\p{L}\p{N} ,"'_.-]+$/u.test(s)) return null;
  if ((s.split('"').length - 1) % 2 !== 0 || (s.split("'").length - 1) % 2 !== 0) return null;
  return s;
}

/** A theme's colour with every alias followed: a hex or functional colour, or null. */
export function rawColor(t: SystemTokens, name: string | null, themeId: string): string | null {
  if (name === null) return null;
  const tok = t.colors.find((c) => c.name === name);
  return tok === undefined ? null : (tok.value[themeId] ?? tok.value[t.themes[0]?.id ?? ""] ?? null);
}

/**
 * A colour token's value in a theme as sRGB hex (#rrggbb or #rrggbbaa):
 * aliases followed (at most DS_LIMITS.aliasDepth), functions converted. Null
 * when there's no such token.
 */
export function colorIn(t: SystemTokens, name: string | null, themeId: string): string | null {
  let cur = name;
  for (let depth = 0; cur !== null && depth <= DS_LIMITS.aliasDepth; depth++) {
    const v = rawColor(t, cur, themeId);
    if (v === null) return null;
    const a = aliasOf(v);
    if (a === null) return colorToHex(v);
    if (a === cur) return null;
    cur = a;
  }
  return null;
}

// --- Checking changes -------------------------------------------------------------------

type Bad = { ok: false; error: string; field: string };
const bad = (field: string, error: string): Bad => ({ ok: false, error, field });

/** How a change is checked: strictly (the first bad value is refused, naming it) or leniently (a bad value is dropped alone and noted). */
type Ctx = { lenient: boolean; notes: string[]; uploaded: string[]; legacyEm: boolean };

/** In strict mode, the refusal; in lenient mode, a note and null (skip this value). */
function skip(ctx: Ctx, field: string, msg: string): Bad | null {
  if (!ctx.lenient) return bad(field, msg);
  if (ctx.notes.length < 40) ctx.notes.push(`Left out: ${msg}`);
  return null;
}

function checkThemes(input: unknown, ctx: Ctx): Theme[] | Bad {
  if (!Array.isArray(input)) return bad("themes", 'themes must be a list like [{"id": "light", "name": "Light"}, {"id": "dark", "name": "Dark"}].');
  if (input.length === 0 || (!ctx.lenient && input.length > DS_LIMITS.themes)) return bad("themes", `A design system has 1 to ${DS_LIMITS.themes} themes.`);
  const out: Theme[] = [];
  for (const t of input.slice(0, DS_LIMITS.themes)) {
    const id = keyId(isObj(t) ? (t.id ?? t.name) : t);
    if (id === null) return bad("themes", "Every theme needs an id of letters, digits, dots and dashes, like light or dark.");
    if (out.some((o) => o.id === id)) return bad("themes", `Two themes are called ${id}.`);
    const name = plainText(String(isObj(t) && typeof t.name === "string" ? t.name : id), 30) || id;
    out.push({ id, name });
  }
  return out;
}

/**
 * A value that may be one for every theme or one per theme, checked by
 * `parse`. A theme left out takes the first theme's value; a first theme
 * left out borrows the first later theme's (Claude's rule). Collapses to one
 * value when every theme has the same. Null: no valid value (or, strictly, a
 * bad one); the message says which.
 */
function themedValue<T>(input: unknown, themes: Theme[], parse: (v: unknown) => T | null): { value: Themed<T> } | { error: string } {
  if (!isObj(input)) {
    const v = parse(input);
    return v === null ? { error: "" } : { value: v };
  }
  const per: Record<string, T> = {};
  let firstBad: string | null = null;
  for (const th of themes) {
    const raw = input[th.id];
    if (raw === undefined) continue;
    const v = parse(raw);
    if (v === null) { firstBad ??= th.id; continue; }
    per[th.id] = v;
  }
  if (firstBad !== null) return { error: firstBad };
  const firstId = themes[0]!.id;
  const borrowed = per[firstId] ?? themes.map((th) => per[th.id]).find((v) => v !== undefined);
  if (borrowed === undefined) return { error: "" };
  per[firstId] = borrowed;
  for (const th of themes) per[th.id] ??= per[firstId]!;
  const vals = themes.map((th) => JSON.stringify(per[th.id]));
  return { value: vals.every((v) => v === vals[0]) ? per[firstId]! : per };
}

function checkColors(input: unknown, themes: Theme[], ctx: Ctx): ColorToken[] | Bad {
  if (!Array.isArray(input)) return bad("colors", 'colors must be a list of {"name", "value", "usage"} tokens.');
  if (!ctx.lenient && input.length > DS_LIMITS.colors) return bad("colors", `A design system has at most ${DS_LIMITS.colors} colours.`);
  const out: ColorToken[] = [];
  const seen = new Set<string>();
  for (const t of input.slice(0, DS_LIMITS.colors)) {
    if (!isObj(t)) { const s = skip(ctx, "colors", "every colour is an object with a name and a value."); if (s) return s; continue; }
    const name = tokenId(t.name);
    if (name === null) { const s = skip(ctx, "colors", `a colour's name (${String(t.name).slice(0, 40)}) must be letters, digits, dots, underscores and dashes.`); if (s) return s; continue; }
    if (seen.has(name)) { const s = skip(ctx, "colors", `two colours are called ${name}.`); if (s) return s; continue; }
    const r = themedValue(t.value, themes, colorValue);
    if ("error" in r) {
      const where = r.error !== "" ? ` in ${r.error}` : "";
      const s = skip(ctx, "colors", `${name}${where} must be a hex colour (#4f46e5), a colour function with plain numbers (rgb(), hsl(), oklch(), oklab(), lab(), lch(), color()) or another colour's name in braces, like "{brand-500}"${where === "" ? ' (or one per theme, like {"light": "#fff", "dark": "#000"})' : ""}.`);
      if (s) return s;
      continue;
    }
    seen.add(name);
    const value: Record<string, string> = {};
    for (const th of themes) value[th.id] = valueIn(r.value, th.id, themes[0]!.id);
    out.push({ name, group: plainText(typeof t.group === "string" ? t.group : "", DS_LIMITS.groupMax), value, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return resolveAliases(out, themes, ctx);
}

/**
 * Every alias checked once per token and theme (memoised, so linear): an
 * alias of a missing colour, of itself, in a cycle or at the end of a chain
 * over DS_LIMITS.aliasDepth deep is refused (or, leniently, the theme takes
 * the first theme's value, and a colour with no good value at all drops).
 */
function resolveAliases(colors: ColorToken[], themes: Theme[], ctx: Ctx): ColorToken[] | Bad {
  const by = new Map(colors.map((c) => [c.name, c]));
  const first = themes[0]!.id;
  const memo = new Map<string, number>();
  const IN_PROGRESS = -2;
  const fallback = new Map<string, true>();
  const depthOf = (name: string, theme: string): number => {
    const key = `${name}\u0000${theme}`;
    const m = memo.get(key);
    if (m === IN_PROGRESS) return -1;
    if (m !== undefined) return m;
    memo.set(key, IN_PROGRESS);
    const tok = by.get(name);
    const tryValue = (v: string | undefined): number => {
      if (v === undefined) return -1;
      const a = aliasOf(v);
      if (a === null) return 0;
      if (a === name) return -1;
      const d = depthOf(a, theme);
      return d < 0 || d + 1 > DS_LIMITS.aliasDepth ? -1 : d + 1;
    };
    let d = tok === undefined ? -1 : tryValue(tok.value[theme]);
    if (d < 0 && tok !== undefined && theme !== first) {
      d = tryValue(tok.value[first]);
      if (d >= 0) fallback.set(key, true);
    }
    memo.set(key, d);
    return d;
  };
  /** The concrete value a colour has in the first theme, its aliases followed (only called when that resolves). */
  const concreteFirst = (name: string): string => {
    let cur = name;
    for (let i = 0; i <= DS_LIMITS.aliasDepth; i++) {
      const v = by.get(cur)?.value[first] ?? "#000000";
      const a = aliasOf(v);
      if (a === null) return v;
      cur = a;
    }
    return "#000000";
  };
  const why = (c: ColorToken, theme: string) => {
    const target = aliasOf(c.value[theme] ?? "") ?? aliasOf(c.value[first] ?? "") ?? "";
    return target === c.name ? "points at itself" : !by.has(target) ? `points at {${target}}, which isn't a colour here` : `is part of a loop or a chain over ${DS_LIMITS.aliasDepth} deep`;
  };
  const out: ColorToken[] = [];
  for (const c of colors) {
    if (depthOf(c.name, first) < 0) {
      const s = skip(ctx, "colors", `${c.name} in ${first} ${why(c, first)}.`);
      if (s) return s;
      continue;
    }
    for (const th of themes.slice(1)) {
      const key = `${c.name}\u0000${th.id}`;
      const d = depthOf(c.name, th.id);
      if (d >= 0 && !fallback.has(key)) continue;
      const s = skip(ctx, "colors", `${c.name} in ${th.id} ${why(c, th.id)}.`);
      if (s) return s;
      c.value[th.id] = d >= 0 ? c.value[first]! : concreteFirst(c.name);
    }
    out.push(c);
  }
  // Colours that pointed at one that dropped are dropped with it (they resolved through it).
  return out.length === colors.length ? out : resolveAliases(out, themes, ctx);
}

/** A font reference: a key of `families`, or a font name (any Google family, a system stack, an uploaded family). */
function fontRef(input: unknown, families: FontFamily[], ctx: Ctx, fontFiles: FontFile[]): string | null {
  if (typeof input !== "string") return null;
  const key = keyId(input);
  if (key !== null && families.some((f) => f.key === key) && input.trim().toLowerCase() === key) return key;
  return fontName(input, [...ctx.uploaded, ...fontFiles.map((f) => f.family)]);
}

function checkFamilies(input: unknown, ctx: Ctx): FontFamily[] | Bad {
  const entries: Array<[unknown, unknown]> = Array.isArray(input)
    ? input.filter(isObj).map((f) => [f.key ?? f.name, f.stack ?? f.value] as [unknown, unknown])
    : isObj(input) ? Object.entries(input) : [];
  if (!Array.isArray(input) && !isObj(input)) return bad("families", 'families must be an object like {"sans": "\\"Inter\\", system-ui, sans-serif"}.');
  const out: FontFamily[] = [];
  for (const [k, v] of entries) {
    if (out.length >= DS_LIMITS.families) { const s = skip(ctx, "families", `a design system has at most ${DS_LIMITS.families} font families.`); if (s) return s; break; }
    const key = keyId(k);
    const stack = familyStack(v);
    if (key === null || stack === null) { const s = skip(ctx, "families", `font family ${String(k).slice(0, 40)}: a key of letters, digits and dashes, and a font stack like "Inter", system-ui, sans-serif (no ; { } < > \\ or brackets, quotes balanced, up to 200 characters).`); if (s) return s; continue; }
    if (out.some((f) => f.key === key)) { const s = skip(ctx, "families", `two font families are called ${key}.`); if (s) return s; continue; }
    out.push({ key, stack });
  }
  return out;
}

const FONT_FILE_RE = /^(?:fonts\/)?([A-Za-z0-9][A-Za-z0-9 _.()-]{0,119})$/;

function checkFontFiles(input: unknown, ctx: Ctx): FontFile[] | Bad {
  if (!Array.isArray(input)) return bad("fonts", "type.fonts must be a list of {family, file, weight, style}.");
  const out: FontFile[] = [];
  for (const f of input.slice(0, DS_LIMITS.fontFiles)) {
    if (!isObj(f)) continue;
    const family = typeof f.family === "string" ? f.family.trim().replace(/\s+/g, " ") : "";
    const m = typeof f.file === "string" ? FONT_FILE_RE.exec(f.file.trim()) : null;
    const file = m !== null && !m[1]!.includes("..") && /\.(woff2?|ttf|otf|ttc)$/i.test(m[1]!) ? `fonts/${m[1]}` : null;
    if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/.test(family) || file === null) { const s = skip(ctx, "fonts", `font file ${family.slice(0, 40) || "?"}: a family of letters, digits, spaces and dashes, and a file like fonts/Brand-Regular.woff2.`); if (s) return s; continue; }
    const w = typeof f.weight === "number" ? String(f.weight) : typeof f.weight === "string" ? f.weight.trim() : "400";
    const weight = weightValue(w);
    const style = f.style === "italic" || f.style === "oblique" ? f.style : "normal";
    const face: FontFile = { family, file, weight: typeof weight === "string" ? weight : String(weight ?? 400), style };
    if (typeof f.features === "string" && /^"[a-zA-Z0-9]{4}" \d{1,3}(, ?"[a-zA-Z0-9]{4}" \d{1,3}){0,15}$/.test(f.features.trim())) face.features = f.features.trim();
    if (typeof f.unicodeRange === "string" && /^U\+[0-9A-Fa-f?]{1,6}(-[0-9A-Fa-f]{1,6})?(, ?U\+[0-9A-Fa-f?]{1,6}(-[0-9A-Fa-f]{1,6})?){0,31}$/.test(f.unicodeRange.trim())) face.unicodeRange = f.unicodeRange.trim();
    out.push(face);
  }
  return out;
}

/** A font weight: 1–1000 (a number stays a number), "300 800" (a range), or normal/bold as 400/700. */
function weightValue(input: unknown): number | string | null {
  if (input === undefined) return 400;
  if (typeof input === "number") return Number.isFinite(input) && input >= 1 && input <= 1000 ? round(input) : null;
  if (typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  if (s === "normal") return 400;
  if (s === "bold") return 700;
  const m = /^(\d{1,4}(?:\.\d+)?)(?: (\d{1,4}(?:\.\d+)?))?$/.exec(s);
  if (m === null) return null;
  const a = Number.parseFloat(m[1]!);
  const b = m[2] === undefined ? null : Number.parseFloat(m[2]);
  if (a < 1 || a > 1000 || (b !== null && (b < a || b > 1000))) return null;
  return b === null ? `${round(a)}` : `${round(a)} ${round(b)}`;
}

/** The first number of a weight (a range renders at its start). */
export const weightCss = (w: number | string): number => (typeof w === "number" ? w : Number.parseFloat(w) || 400);

/** Letter spacing: "normal", a length, or a number (em in aired's own list form, px in Claude's). Always a string with its unit. */
function trackingValue(input: unknown, legacyEm: boolean): string | null {
  if (input === undefined) return "0";
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return null;
    if (legacyEm) return Math.abs(input) <= 2 ? (input === 0 ? "0" : `${round(input)}em`) : null;
    return Math.abs(input) <= 50 ? (input === 0 ? "0" : `${round(input)}px`) : null;
  }
  if (typeof input === "string" && input.trim().toLowerCase() === "normal") return "normal";
  const l = lengthValue(input, { min: -50, max: 50 });
  return l === null ? null : lengthCss(l);
}

function checkType(input: unknown, families: FontFamily[], fontFiles: FontFile[], fonts: SystemTokens["fonts"], ctx: Ctx): TypeStyle[] | Bad {
  if (!Array.isArray(input)) return bad("type", "type must be a list of type styles, or Claude's {families, groups} object.");
  if (!ctx.lenient && input.length > DS_LIMITS.typeStyles) return bad("type", `A design system has at most ${DS_LIMITS.typeStyles} type styles.`);
  const out: TypeStyle[] = [];
  const groups = new Set<string>();
  for (const t of input.slice(0, DS_LIMITS.typeStyles)) {
    if (!isObj(t)) { const s = skip(ctx, "type", "every type style is an object."); if (s) return s; continue; }
    const name = tokenId(t.name);
    const label = name ?? String(t.name).slice(0, 40);
    const fail = (msg: string) => skip(ctx, "type", `${label}: ${msg}`);
    if (name === null) { const s = skip(ctx, "type", "every type style needs a name of letters, digits, dots and dashes, like h1 or body."); if (s) return s; continue; }
    if (out.some((o) => o.name === name)) { const s = fail("two type styles have this name."); if (s) return s; continue; }
    const group = plainText(typeof t.group === "string" ? t.group : "", DS_LIMITS.groupMax);
    if (!groups.has(group) && groups.size >= DS_LIMITS.typeGroups) { const s = fail(`a design system has at most ${DS_LIMITS.typeGroups} type groups.`); if (s) return s; continue; }
    const famIn = t.family ?? t.font ?? t.fontFamily;
    const family = famIn === undefined ? fonts.body : fontRef(famIn, families, ctx, fontFiles);
    if (family === null) { const s = fail("the font must be a Google Fonts family name (letters, digits and spaces, like Inter), system-sans, system-serif, system-mono, an uploaded font, or a key of type.families."); if (s) return s; continue; }
    const size = lengthValue(t.size ?? t.fontSize ?? t.font_size, { min: 4, max: 1000, percent: true });
    if (size === null) { const s = fail('the size must be a length like 16 (px), "16px", "1rem", "1.2em" or "120%".'); if (s) return s; continue; }
    const weight = weightValue(t.weight ?? t.fontWeight ?? t.font_weight);
    if (weight === null) { const s = fail('the weight is 1 to 1000 (like 400 or 700), "normal", "bold", or a range like "300 800".'); if (s) return s; continue; }
    const lhIn = t.lineHeight ?? t.line_height;
    let lineHeight: Length | null = 1.4;
    if (lhIn !== undefined) {
      if (typeof lhIn === "number") lineHeight = lhIn > 0 && lhIn < 10 ? round(lhIn) : null;
      else if (typeof lhIn === "string" && /^\d*\.?\d+$/.test(lhIn.trim())) lineHeight = Number.parseFloat(lhIn) > 0 && Number.parseFloat(lhIn) < 10 ? lhIn.trim() : null;
      else if (typeof lhIn === "string" && lhIn.trim().toLowerCase() === "normal") lineHeight = "normal";
      else lineHeight = lengthValue(lhIn, { min: 1, max: 1000, percent: true });
    }
    if (lineHeight === null) { const s = fail('line height is a number under 10 (like 1.5) or a length like "24px".'); if (s) return s; continue; }
    const letterSpacing = trackingValue(t.letterSpacing ?? t.letter_spacing ?? t.tracking, ctx.legacyEm);
    if (letterSpacing === null) { const s = fail(`letter spacing is a length like "-0.02em" or "1px"${ctx.legacyEm ? " (a plain number is em)" : ""}.`); if (s) return s; continue; }
    const fsIn = t.fontStyle ?? t.font_style;
    const fontStyle = fsIn === "italic" ? "italic" : "normal";
    if (fsIn !== undefined && fsIn !== "italic" && fsIn !== "normal") { const s = fail("font style is normal or italic."); if (s) return s; }
    const osIn = t.opticalSize ?? t.optical_size;
    const opticalSize = osIn === undefined || osIn === null ? null : typeof osIn === "number" && Number.isFinite(osIn) && osIn > 0 && osIn <= 1000 ? round(osIn) : typeof osIn === "string" && /^\d{1,4}(\.\d+)?$/.test(osIn.trim()) ? round(Number.parseFloat(osIn)) : null;
    if (osIn !== undefined && osIn !== null && opticalSize === null) { const s = fail("optical size is a number, like 32."); if (s) return s; }
    groups.add(group);
    out.push({
      name, group, family, size, weight, lineHeight, letterSpacing, fontStyle, opticalSize,
      sample: plainText(typeof t.sample === "string" ? t.sample : "", DS_LIMITS.sampleMax),
      usage: noteText(t.usage, DS_LIMITS.usageMax),
    });
  }
  return out;
}

type ScaleFamily = "spacing" | "radii" | "shadows";
const SCALE_RANGE: Record<"spacing" | "radii", LengthRange> = { spacing: { min: -2000, max: 10000, percent: true }, radii: { min: 0, max: 10000, percent: true } };

function checkScale(field: "spacing" | "radii", input: unknown, themes: Theme[], ctx: Ctx): ScaleToken[] | Bad {
  if (!Array.isArray(input)) return bad(field, `${field} must be a list of {"name", "value", "usage"} tokens (value a length like 16, "16px" or "1rem", or one per theme).`);
  if (!ctx.lenient && input.length > DS_LIMITS.scale) return bad(field, `${field} has at most ${DS_LIMITS.scale} tokens.`);
  const out: ScaleToken[] = [];
  for (const t of input.slice(0, DS_LIMITS.scale)) {
    if (!isObj(t)) { const s = skip(ctx, field, `every ${field} token is an object.`); if (s) return s; continue; }
    const name = tokenId(t.name);
    if (name === null) { const s = skip(ctx, field, `every ${field} token needs a name of letters, digits, dots and dashes.`); if (s) return s; continue; }
    if (out.some((o) => o.name === name)) { const s = skip(ctx, field, `two ${field} tokens are called ${name}.`); if (s) return s; continue; }
    const r = themedValue(t.value, themes, (v) => lengthValue(v, SCALE_RANGE[field]));
    if ("error" in r) { const s = skip(ctx, field, `${name}${r.error !== "" ? ` in ${r.error}` : ""} must be a length: a number (px), or like "16px", "1rem", "1em", "50%" or "0"${field === "radii" ? ", not negative" : ""}.`); if (s) return s; continue; }
    out.push({ name, value: r.value, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return out;
}

function checkShadows(input: unknown, themes: Theme[], ctx: Ctx): ShadowToken[] | Bad {
  if (!Array.isArray(input)) return bad("shadows", 'shadows must be a list of {"name", "value", "usage"} tokens.');
  if (!ctx.lenient && input.length > DS_LIMITS.scale) return bad("shadows", `shadows has at most ${DS_LIMITS.scale} tokens.`);
  const out: ShadowToken[] = [];
  for (const t of input.slice(0, DS_LIMITS.scale)) {
    if (!isObj(t)) { const s = skip(ctx, "shadows", "every shadow is an object."); if (s) return s; continue; }
    const name = tokenId(t.name);
    if (name === null) { const s = skip(ctx, "shadows", "every shadow needs a name of letters, digits, dots and dashes."); if (s) return s; continue; }
    if (out.some((o) => o.name === name)) { const s = skip(ctx, "shadows", `two shadows are called ${name}.`); if (s) return s; continue; }
    const r = themedValue(t.value, themes, shadowValue);
    if ("error" in r) { const s = skip(ctx, "shadows", `${name}${r.error !== "" ? ` in ${r.error}` : ""}: a shadow is like "0 4px 12px 0 #00000026": lengths, a hex or rgb()/oklch() colour, optional inset, up to ${DS_LIMITS.shadowLayers} layers (or one per theme).`); if (s) return s; continue; }
    out.push({ name, value: r.value, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return out;
}

/** Top-level keys that are never another token family. */
const NOT_EXTRA = new Set([
  "v", "meta", "aired", "name", "footer", "density", "radius", "radii", "fonts", "themes", "color", "colors", "roles", "type", "typography", "type_styles",
  "families", "font_files", "fontfiles", "spacing", "shadow", "shadows", "extras", "notes", "readme", "components", "theme", "slug", "new_slug", "make_default",
  "share", "logo", "logo_light", "logo_dark", "chart", "tokens_json", "message", "sync", "via", "editing", "link_comments", "primary", "accent", "background", "text", "heading_font", "body_font", "font", "mono_font", "source",
]);

/** A family key for another token family: a letter, then letters, digits, `_` and `-` (opacity, zIndex, motion). */
export function extraKey(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const k = input.trim();
  return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(k) && !NOT_EXTRA.has(k.toLowerCase()) && !PROTO_NAMES.has(k.toLowerCase()) ? k : null;
}

/** A family's section title from its key: "zIndex" → "Z index", "font_feature" → "Font feature". */
export function extraTitle(key: string): string {
  const words = key.replace(/[_-]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim().toLowerCase();
  return words.slice(0, 1).toUpperCase() + words.slice(1);
}

function checkExtraFamily(key: string, input: unknown, ctx: Ctx): ExtraFamily | Bad | null {
  const list = isObj(input) && Array.isArray(input.tokens) ? input.tokens : Array.isArray(input) ? input : null;
  if (list === null) return skip(ctx, key, `${key} must be {"note": "…", "tokens": [{"name", "value", "usage"}]}.`);
  if (!ctx.lenient && list.length > DS_LIMITS.scale) return bad(key, `${key} has at most ${DS_LIMITS.scale} tokens.`);
  const tokens: ExtraToken[] = [];
  for (const t of list.slice(0, DS_LIMITS.scale)) {
    if (!isObj(t)) continue;
    const name = tokenId(t.name);
    if (name === null) { const s = skip(ctx, key, `every ${key} token needs a name of letters, digits, dots and dashes.`); if (s) return s; continue; }
    if (tokens.some((o) => o.name === name)) { const s = skip(ctx, key, `two ${key} tokens are called ${name}.`); if (s) return s; continue; }
    const value = extraValue(t.value);
    if (value === null) { const s = skip(ctx, key, `${key}.${name} must be one plain CSS value like 0.5, 10, "200ms" or "cubic-bezier(0.2, 0, 0, 1)": letters, digits, spaces and # % ( ) , . / + _ - only, brackets balanced, no url() or var(), up to 200 characters.`); if (s) return s; continue; }
    tokens.push({ name, value, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return { key, note: noteText(isObj(input) ? input.note : "", DS_LIMITS.noteMax), tokens };
}

function checkExtras(input: unknown, ctx: Ctx): ExtraFamily[] | Bad {
  const entries: Array<[unknown, unknown]> = Array.isArray(input) ? input.filter(isObj).map((f) => [f.key ?? f.name, f] as [unknown, unknown]) : isObj(input) ? Object.entries(input) : [];
  if (!Array.isArray(input) && !isObj(input)) return bad("extras", 'extras must be a list like [{"key": "opacity", "tokens": [{"name": "muted", "value": 0.6}]}].');
  const out: ExtraFamily[] = [];
  for (const [k, v] of entries) {
    const key = extraKey(k);
    if (key === null) { const s = skip(ctx, "extras", `a token family's key (${String(k).slice(0, 32)}) must start with a letter, then letters, digits, _ and -, and not be one of the built-in families.`); if (s) return s; continue; }
    if (out.some((f) => f.key === key)) continue;
    if (out.length >= DS_LIMITS.extraFamilies) { const s = skip(ctx, "extras", `a design system has at most ${DS_LIMITS.extraFamilies} other token families.`); if (s) return s; break; }
    const f = checkExtraFamily(key, v, ctx);
    if (f === null) continue;
    if ("ok" in f) return f;
    out.push(f);
  }
  return out;
}

/**
 * The one CSS namespace every family but type shares (`--<name>`): a name
 * taken by an earlier family (colours, spacing, radius, shadows, then other
 * families) is refused; leniently, the later token is renamed with its
 * family in front ("sm" in shadows → "shadow-sm") when that's free, else
 * dropped. Only the families in `changed` are checked against the rest.
 */
function claimNames(out: SystemTokens, changed: Set<string>, ctx: Ctx): Bad | null {
  const taken = new Map<string, string>();
  const lists: Array<[string, string, Array<{ name: string }>]> = [
    ["colors", "color", out.colors],
    ["spacing", "space", out.spacing],
    ["radii", "radius", out.radii],
    ["shadows", "shadow", out.shadows],
    ...out.extras.map((f) => [`extra:${f.key}`, f.key, f.tokens] as [string, string, Array<{ name: string }>]),
  ];
  const label = (fam: string) => (fam.startsWith("extra:") ? fam.slice(6) : fam);
  for (const [fam, prefix, list] of lists) {
    for (let i = 0; i < list.length; i++) {
      const tok = list[i]!;
      const owner = taken.get(tok.name);
      if (owner === undefined) { taken.set(tok.name, fam); continue; }
      const field = changed.has(fam) ? label(fam) : changed.has(owner) ? label(owner) : label(fam);
      const msg = `${tok.name} is in both ${label(owner)} and ${label(fam)}; every token family shares one set of names (they become CSS variables --<name>).`;
      if (!ctx.lenient) return bad(field, msg);
      const renamed = `${prefix}-${tok.name}`.slice(0, 64);
      if (TOKEN_NAME_RE.test(renamed) && !taken.has(renamed) && !list.some((o) => o.name === renamed)) {
        ctx.notes.push(`Renamed ${label(fam)} ${tok.name} to ${renamed}: ${label(owner)} already has ${tok.name}.`);
        tok.name = renamed;
        taken.set(renamed, fam);
      } else {
        ctx.notes.push(`Left out ${label(fam)} ${tok.name}: ${label(owner)} already has it.`);
        list.splice(i, 1);
        i--;
      }
    }
  }
  return null;
}

const ROLE_KEYS = ["primary", "accent", "background", "text"] as const;
const LEGACY_KEYS = ["name", "primary", "accent", "background", "text", "chart", "heading_font", "body_font", "font", "footer", "radius", "density", "colors", "fonts"];

/**
 * Claude's tokens.json families in a change, as aired's lists: `color`
 * ({themes, tokens}), `type` ({fonts, families, groups}), `spacing` /
 * `radius` / `shadow` ({note?, tokens}) and any other top-level {tokens}
 * key (another family). aired's own shapes pass through untouched.
 */
function fromClaudeShape(input: Record<string, unknown>): Record<string, unknown> {
  const b: Record<string, unknown> = { ...input };
  const notes: FamilyNotes = isObj(b.notes) ? { ...(b.notes as FamilyNotes) } : {};
  let touchedNotes = false;
  const meta = isObj(b.meta) ? b.meta : {};
  const airedMeta = isObj(meta.aired) ? meta.aired : isObj(b.aired) ? b.aired : {};
  const colorGroups = isObj(airedMeta.colorGroups) ? airedMeta.colorGroups : {};
  if (isObj(b.color) && Array.isArray(b.color.tokens)) {
    const c = b.color;
    if (Array.isArray(c.themes) && b.themes === undefined) b.themes = c.themes;
    b.colors = (c.tokens as unknown[]).map((t) => (isObj(t) && typeof t.name === "string" && t.group === undefined && typeof colorGroups[t.name] === "string" ? { ...t, group: colorGroups[t.name] } : t));
    if (typeof c.note === "string") { notes.color = c.note; touchedNotes = true; }
    delete b.color;
  }
  if (isObj(b.type) || isObj(b.typography)) {
    const ty = (isObj(b.type) ? b.type : b.typography) as Record<string, unknown>;
    const familyFonts = isObj(airedMeta.familyFonts) ? airedMeta.familyFonts : {};
    const fams = isObj(ty.families) ? { ...ty.families } : {};
    // Families aired's own export made from a font name read back as that name.
    const asName = new Map<string, string>();
    for (const [k, name] of Object.entries(familyFonts)) {
      if (typeof name === "string" && typeof fams[k] === "string" && fontName(name) !== null && fams[k] === fontStack(fontName(name)!)) {
        asName.set(k, fontName(name)!);
        delete fams[k];
      }
    }
    const ref = (k: unknown) => (typeof k === "string" && asName.has(k) ? asName.get(k) : k);
    if (b.families === undefined) b.families = fams;
    if (Array.isArray(ty.fonts) && b.fontFiles === undefined && b.font_files === undefined) b.fontFiles = ty.fonts;
    if (Array.isArray(ty.groups)) {
      const styles: unknown[] = [];
      for (const g of ty.groups) {
        if (!isObj(g) || !Array.isArray(g.styles)) continue;
        const group = typeof g.name === "string" ? g.name : "";
        for (const s of g.styles) {
          if (!isObj(s)) continue;
          // Claude's numbers are px; aired's own list form reads a plain letter-spacing number as em.
          const ls = s.letterSpacing;
          styles.push({ ...s, group, family: ref(s.family ?? g.family), letterSpacing: typeof ls === "number" ? (ls === 0 ? "0" : `${ls}px`) : ls });
        }
      }
      b.type = styles;
    } else delete b.type;
    delete b.typography;
    if (isObj(airedMeta.fonts) && b.fonts === undefined) {
      const f = airedMeta.fonts;
      b.fonts = { heading: ref(f.heading), body: ref(f.body), mono: ref(f.mono) };
    } else if (b.fonts === undefined) {
      // A Claude system has no heading/body fonts: its first group's family draws both, a mono-ish family the code.
      const keys = Object.keys(fams).filter((k) => keyId(k) === k);
      const firstGroup = Array.isArray(ty.groups) ? ty.groups.find((g) => isObj(g) && typeof g.family === "string") : undefined;
      const main = isObj(firstGroup) && typeof firstGroup.family === "string" ? ref(firstGroup.family) : keys[0];
      const mono = keys.find((k) => /mono|code/.test(k));
      if (typeof main === "string") b.fonts = { heading: main, body: main, ...(mono !== undefined ? { mono } : {}) };
    }
  }
  for (const [from, to, note] of [["spacing", "spacing", "spacing"], ["radius", "radii", "radius"], ["shadow", "shadows", "shadow"]] as const) {
    const v = b[from];
    if (isObj(v) && Array.isArray(v.tokens)) {
      b[to] = v.tokens;
      if (typeof v.note === "string") { notes[note] = v.note; touchedNotes = true; }
      if (from !== to) delete b[from];
    }
  }
  if (b.radius !== undefined && !(typeof b.radius === "number" || typeof b.radius === "string")) delete b.radius;
  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(b)) {
    if (isObj(v) && Array.isArray(v.tokens) && extraKey(k) !== null) {
      extras[k] = v;
      delete b[k];
    }
  }
  if (Object.keys(extras).length > 0) b.extrasMerge = extras;
  if (touchedNotes) b.notes = notes;
  for (const k of ["roles", "footer", "density"] as const) if (b[k] === undefined && airedMeta[k] !== undefined) b[k] = airedMeta[k];
  if (b.radius === undefined && typeof airedMeta.radius === "number") b.radius = airedMeta.radius;
  if (b.fonts === undefined && isObj(airedMeta.fonts)) b.fonts = airedMeta.fonts;
  return b;
}

/**
 * A change to a system's tokens, merged onto `base`. Families sent replace
 * that family whole (`colors`, `type`, `families`, `fontFiles`, `spacing`,
 * `radii`, `shadows`, `extras`, `themes`); families left out stay. Claude's
 * tokens.json shape is read too (`color`, `type` as {families, groups},
 * `radius`/`shadow` as {tokens}, and any other {tokens} key, which replaces
 * that one other family). The brand kit's flat fields still work
 * (`primary`, `heading_font`, `footer`, `chart`, …): a colour sets that
 * role's token in `theme` (the first theme when not given), so CLIs and
 * agents written for brand kits keep working.
 *
 * Strict by default: refuses the first bad field, naming it; contrast
 * problems are warnings. `lenient: true` (stored systems, imports) drops a
 * bad value alone and says so in the warnings, as Claude's page does.
 * `replace: true` reads a whole stored system. `uploadedFonts`: family names
 * of the system's own font files, accepted wherever a font goes.
 */
export function applyTokens(
  base: SystemTokens,
  input: unknown,
  opts: { replace?: boolean; theme?: string; lenient?: boolean; uploadedFonts?: readonly string[] } = {},
): TokensResult {
  if (!isObj(input)) return bad("body", "Send the design system as a JSON object.");
  const b = fromClaudeShape(input);
  const ctx: Ctx = { lenient: opts.lenient === true, notes: [], uploaded: [...(opts.uploadedFonts ?? [])], legacyEm: true };
  const out: SystemTokens = {
    ...base,
    fonts: { ...base.fonts },
    themes: base.themes.map((t) => ({ ...t })),
    colors: base.colors.map((t) => ({ ...t, value: { ...t.value } })),
    roles: { ...base.roles },
    type: base.type.map((t) => ({ ...t })),
    families: base.families.map((f) => ({ ...f })),
    fontFiles: base.fontFiles.map((f) => ({ ...f })),
    spacing: base.spacing.map((t) => ({ ...t, value: cloneThemed(t.value) })),
    radii: base.radii.map((t) => ({ ...t, value: cloneThemed(t.value) })),
    shadows: base.shadows.map((t) => ({ ...t, value: cloneThemed(t.value) })),
    extras: base.extras.map((f) => ({ ...f, tokens: f.tokens.map((t) => ({ ...t })) })),
    notes: { ...base.notes },
  };
  const changed = new Set<string>();
  /** A family's check: strictly its refusal; leniently, a refused family keeps its old tokens. */
  const take = <T>(field: string, r: T | Bad, set: (v: T) => void): Bad | null => {
    if (isObj(r) && (r as { ok?: unknown }).ok === false) {
      if (!ctx.lenient) return r as Bad;
      ctx.notes.push(`Left out ${field}: ${(r as Bad).error}`);
      return null;
    }
    set(r as T);
    changed.add(field);
    return null;
  };

  if (b.themes !== undefined) {
    const themes = checkThemes(b.themes, ctx);
    if ("ok" in themes) return themes;
    // Values keep their theme where it stays; a new theme starts from the first one's.
    const oldFirst = base.themes[0]?.id ?? "";
    out.themes = themes;
    for (const c of out.colors) {
      const next: Record<string, string> = {};
      for (const t of themes) next[t.id] = c.value[t.id] ?? c.value[oldFirst] ?? Object.values(c.value)[0] ?? "#000000";
      c.value = next;
    }
    const rethemed = <T>(v: Themed<T>): Themed<T> => {
      if (!isThemedMap(v)) return v;
      const next: Record<string, T> = {};
      for (const t of themes) next[t.id] = valueIn(v, t.id, oldFirst);
      const vals = themes.map((t) => JSON.stringify(next[t.id]));
      return vals.every((x) => x === vals[0]) ? next[themes[0]!.id]! : next;
    };
    for (const list of [out.spacing, out.radii] as ScaleToken[][]) for (const s of list) s.value = rethemed(s.value);
    for (const s of out.shadows) s.value = rethemed(s.value);
  }
  if (b.colors !== undefined && Array.isArray(b.colors)) {
    const e = take("colors", checkColors(b.colors, out.themes, ctx), (v) => { out.colors = v; });
    if (e) return e;
  } else if (b.colors !== undefined && !isObj(b.colors)) return bad("colors", "colors must be a list of colour tokens.");
  if (b.families !== undefined) {
    const e = take("families", checkFamilies(b.families, ctx), (v) => { out.families = v; });
    if (e) return e;
  }
  const filesIn = b.fontFiles ?? b.font_files;
  if (filesIn !== undefined) {
    const e = take("fonts", checkFontFiles(filesIn, ctx), (v) => { out.fontFiles = v; });
    if (e) return e;
  }
  if (isObj(b.fonts)) {
    for (const k of ["heading", "body", "mono"] as const) {
      const v = b.fonts[k];
      if (v === undefined) continue;
      const f = fontRef(v, out.families, ctx, out.fontFiles);
      if (f === null) { const s = skip(ctx, `${k}_font`, `the ${k} font must be a Google Fonts family name (letters, digits and spaces, like Inter), system-sans, system-serif, system-mono, an uploaded font, or a key of type.families.`); if (s) return s; continue; }
      out.fonts[k] = f;
    }
  }
  if (b.mono_font !== undefined) {
    const mono = fontRef(b.mono_font, out.families, ctx, out.fontFiles);
    if (mono === null) return bad("mono_font", "mono font must be a Google Fonts family name or system-mono.");
    out.fonts.mono = mono;
  }
  if (b.type !== undefined || b.type_styles !== undefined) {
    const e = take("type", checkType(b.type ?? b.type_styles, out.families, out.fontFiles, out.fonts, ctx), (v) => { out.type = v; });
    if (e) return e;
  }
  if (b.spacing !== undefined) {
    const e = take("spacing", checkScale("spacing", b.spacing, out.themes, ctx), (v) => { out.spacing = v; });
    if (e) return e;
  }
  if (b.radii !== undefined) {
    const e = take("radii", checkScale("radii", b.radii, out.themes, ctx), (v) => { out.radii = v; });
    if (e) return e;
  }
  if (b.shadows !== undefined) {
    const e = take("shadows", checkShadows(b.shadows, out.themes, ctx), (v) => { out.shadows = v; });
    if (e) return e;
  }
  if (b.extras !== undefined) {
    const e = take("extras", checkExtras(b.extras, ctx), (v) => { out.extras = v; for (const f of v) changed.add(`extra:${f.key}`); });
    if (e) return e;
  }
  if (isObj(b.extrasMerge)) {
    const r = checkExtras(b.extrasMerge, ctx);
    if ("ok" in r) { if (!ctx.lenient) return r; }
    else {
      for (const f of r) {
        const at = out.extras.findIndex((o) => o.key === f.key);
        if (at !== -1) out.extras[at] = f;
        else if (out.extras.length < DS_LIMITS.extraFamilies) out.extras.push(f);
        else { const s = skip(ctx, f.key, `a design system has at most ${DS_LIMITS.extraFamilies} other token families.`); if (s) return s; continue; }
        changed.add(`extra:${f.key}`);
      }
    }
  }
  if (isObj(b.notes)) {
    for (const k of ["color", "spacing", "radius", "shadow"] as const) {
      const v = b.notes[k];
      if (v === undefined) continue;
      const n = noteText(v, DS_LIMITS.noteMax);
      if (n === "") delete out.notes[k];
      else out.notes[k] = n;
    }
  }
  if (b.roles !== undefined) {
    if (!isObj(b.roles)) return bad("roles", 'roles must be an object like {"primary": "brand-500", "background": "bg"}.');
    for (const k of ROLE_KEYS) {
      const v = b.roles[k];
      if (v === undefined) continue;
      if (v === null) { out.roles[k] = null; continue; }
      const n = tokenId(v);
      if (n === null || !out.colors.some((c) => c.name === n)) { const s = skip(ctx, "roles", `roles.${k} must name one of the system's colours.`); if (s) return s; continue; }
      out.roles[k] = n;
    }
  }

  // The brand kit's flat fields, through the brand kit's own checks.
  if (LEGACY_KEYS.some((k) => b[k] !== undefined)) {
    const theme = opts.theme !== undefined ? out.themes.find((t) => t.id === opts.theme) : out.themes[0];
    if (theme === undefined) return bad("theme", `There's no theme called ${String(opts.theme)}; this system has ${out.themes.map((t) => t.id).join(", ")}.`);
    const current = settingsFor(out, theme.id);
    const legacy: Record<string, unknown> = { ...b };
    // `colors` here may be a v2 list (handled above) or the brand kit's object; fonts were read above (they may be family keys).
    if (Array.isArray(legacy.colors)) delete legacy.colors;
    if (opts.replace) delete legacy.colors;
    delete legacy.fonts;
    const headingIn = b.heading_font ?? b.font;
    const bodyIn = b.body_font ?? b.font;
    delete legacy.heading_font;
    delete legacy.body_font;
    delete legacy.font;
    if (typeof legacy.radius !== "number" && typeof legacy.radius !== "string") delete legacy.radius;
    const m = mergeSettings(current, legacy, { uploadedFonts: [...ctx.uploaded, ...out.fontFiles.map((f) => f.family)] });
    if (!m.ok) {
      if (!ctx.lenient) return m;
      ctx.notes.push(`Left out ${m.field}: ${m.error}`);
    } else {
      out.name = m.settings.name;
      out.footer = m.settings.footer;
      out.radius = m.settings.radius;
      out.density = m.settings.density;
    }
    const setFont = (k: "heading" | "body", v: unknown): Bad | null => {
      if (v === undefined) return null;
      const f = fontRef(v, out.families, ctx, out.fontFiles);
      if (f === null) return skip(ctx, `${k}_font`, `the ${k} font must be a Google Fonts family name (letters, digits and spaces, like Inter or Noto Sans JP) or system-sans, system-serif, system-mono.`);
      // Type styles that used the old font follow the new one.
      const headingStyle = (n: string) => /^(h[1-6]|display|title|heading.*)$/i.test(n);
      for (const st of out.type) if (headingStyle(st.name) === (k === "heading") && st.family === out.fonts[k] && f !== out.fonts[k]) st.family = f;
      out.fonts[k] = f;
      return null;
    };
    const eh = setFont("heading", headingIn);
    if (eh) return eh;
    const eb = setFont("body", bodyIn);
    if (eb) return eb;
    if (!opts.replace && m.ok) {
      const lc = isObj(b.colors) ? b.colors : {};
      for (const k of ROLE_KEYS) {
        if (lc[k] === undefined && b[k] === undefined) continue;
        setRoleColor(out, k, theme.id, m.settings.colors[k]);
      }
      if (lc.chart !== undefined || b.chart !== undefined) {
        out.colors = out.colors.filter((c) => !/^chart-\d+$/.test(c.name));
        m.settings.colors.chart.forEach((hex, i) => {
          const value: Record<string, string> = {};
          for (const t of out.themes) value[t.id] = hex;
          out.colors.push({ name: `chart-${i + 1}`, group: "Charts", value, usage: i === 0 ? "Chart series, in order." : "" });
        });
        if (out.colors.length > DS_LIMITS.colors) return bad("chart", `A design system has at most ${DS_LIMITS.colors} colours.`);
        changed.add("colors");
      }
    }
  }

  const clash = claimNames(out, changed, ctx);
  if (clash !== null) return clash;
  // Roles that point at a colour that's gone fall back to a colour of that name, else none.
  for (const k of ROLE_KEYS) {
    const r = out.roles[k];
    if (r !== null && !out.colors.some((c) => c.name === r)) out.roles[k] = out.colors.some((c) => c.name === k) ? k : null;
  }
  // A role left empty when the colours change is guessed from the names (surface-page, ink-primary, action-primary, link-default …), unless this change set it to null.
  if (changed.has("colors")) {
    for (const k of ROLE_KEYS) {
      if (out.roles[k] !== null || (isObj(b.roles) && b.roles[k] === null)) continue;
      out.roles[k] = guessRole(out.colors.map((c) => c.name), k);
    }
  }
  // A font that names a family key that's gone falls back to the body font, else Inter.
  const goneKey = (f: string) => base.families.some((x) => x.key === f) && !out.families.some((x) => x.key === f);
  const famOk = (f: string) => out.families.some((x) => x.key === f) || (!goneKey(f) && fontName(f, [...ctx.uploaded, ...out.fontFiles.map((x) => x.family)]) !== null);
  for (const k of ["heading", "body", "mono"] as const) if (!famOk(out.fonts[k])) out.fonts[k] = k === "mono" ? "system-mono" : "Inter";
  for (const s of out.type) if (!famOk(s.family)) s.family = out.fonts.body;
  return { ok: true, tokens: out, warnings: [...ctx.notes, ...contrastWarnings(out)] };
}

/** Name patterns for each role, best first: exact names, then a stem with a "main" ending, then any name with that stem. Names for hover, pressed, disabled, inverse and on-… states never count. */
const ROLE_GUESS: Record<(typeof ROLE_KEYS)[number], { exact: string[]; stem: RegExp }> = {
  background: { exact: ["background", "bg", "surface-page", "page", "canvas", "surface", "base", "bg-page", "background-page", "surface-default", "bg-default", "background-default"], stem: /^(background|bg|surface|canvas|page)([-_.]|$)/ },
  text: { exact: ["text", "foreground", "fg", "ink", "text-primary", "ink-primary", "fg-primary", "foreground-primary", "text-default", "fg-default", "body"], stem: /^(text|ink|fg|foreground|copy)([-_.]|$)/ },
  primary: { exact: ["primary", "brand", "action-primary", "brand-primary", "action", "primary-500", "brand-500", "brand-600", "cta", "interactive"], stem: /^(primary|brand|action|cta|interactive)([-_.]|$)/ },
  accent: { exact: ["accent", "link", "link-default", "secondary", "accent-primary", "highlight", "accent-500", "action-secondary"], stem: /^(accent|link|highlight|secondary)([-_.]|$)/ },
};
const STATE_NAME = /(^|[-_.])(hover|pressed|active|focus|disabled|inverse|on|alpha|subtle|muted|tertiary|overlay)([-_.]|$)/i;

/** The colour a role most likely means, from the colours' names; null when none fits. */
export function guessRole(names: string[], role: (typeof ROLE_KEYS)[number]): string | null {
  const g = ROLE_GUESS[role];
  const lower = names.map((n) => n.toLowerCase());
  for (const e of g.exact) { const i = lower.indexOf(e); if (i >= 0) return names[i]!; }
  const i = lower.findIndex((n) => g.stem.test(n) && !STATE_NAME.test(n));
  return i >= 0 ? names[i]! : null;
}

/** Set the colour a role names, in one theme; a missing token is added with that value in every theme. */
function setRoleColor(t: SystemTokens, role: (typeof ROLE_KEYS)[number], themeId: string, hex: string): void {
  const name = t.roles[role] ?? role;
  let tok = t.colors.find((c) => c.name === name);
  if (tok === undefined) {
    const value: Record<string, string> = {};
    for (const th of t.themes) value[th.id] = hex;
    tok = { name, group: role === "background" ? "Surfaces" : role === "text" ? "Text" : "Brand", value, usage: "" };
    t.colors.push(tok);
  }
  tok.value[themeId] = hex;
  t.roles[role] = name;
}

// --- What aired's renderers need --------------------------------------------------------

const ROLE_FALLBACK: Record<(typeof ROLE_KEYS)[number], string> = { primary: "#4f46e5", accent: "#f59e0b", background: "#ffffff", text: "#111113" };

/** The theme a page asks for: by id, else by light/dark, else the system's first. */
export function pickTheme(t: SystemTokens, want?: string | null): Theme {
  const first = t.themes[0] ?? { id: "light", name: "Light" };
  if (typeof want !== "string" || want === "") return first;
  const w = want.trim().toLowerCase();
  const byId = t.themes.find((th) => th.id === w);
  if (byId !== undefined) return byId;
  if (w === "dark" || w === "light") {
    const byScheme = t.themes.find((th) => isDark(backgroundOf(t, th.id)) === (w === "dark"));
    if (byScheme !== undefined) return byScheme;
  }
  return first;
}

/** A theme's opaque background colour. */
export function backgroundOf(t: SystemTokens, themeId: string): string {
  return (colorIn(t, t.roles.background, themeId) ?? ROLE_FALLBACK.background).slice(0, 7);
}

/** The CSS font-family stack a font reference stands for: a family's stack, or a font name's. */
export function familyStackOf(t: SystemTokens, ref: string): string {
  return t.families.find((f) => f.key === ref)?.stack ?? fontStack(ref);
}

/** Fonts every reader has, never asked of Google Fonts when a stack names them first. */
const LOCAL_FONTS = new Set([
  "arial", "helvetica", "helvetica neue", "georgia", "times", "times new roman", "courier", "courier new", "verdana", "tahoma", "trebuchet ms",
  "segoe ui", "sf pro", "sf pro text", "sf pro display", "sf mono", "menlo", "monaco", "consolas", "cambria", "calibri", "system-ui", "ui-sans-serif",
  "ui-serif", "ui-monospace", "ui-rounded", "-apple-system", "blinkmacsystemfont", "sans-serif", "serif", "monospace", "liberation mono", "dejavu sans",
]);

/** The font a reference loads and the brand kit calls it by: a font name itself, or the first family of a key's stack (a system stack when that's a local font). */
export function fontNameOf(t: SystemTokens, ref: string): string {
  const fam = t.families.find((f) => f.key === ref);
  if (fam === undefined) return ref;
  const firstName = fam.stack.split(",")[0]!.trim().replace(/^["']|["']$/g, "");
  const lower = fam.stack.toLowerCase();
  if (LOCAL_FONTS.has(firstName.toLowerCase()) || fontName(firstName, t.fontFiles.map((f) => f.family)) === null) {
    return lower.includes("mono") ? "system-mono" : lower.includes("serif") && !lower.includes("sans-serif") ? "system-serif" : "system-sans";
  }
  return fontName(firstName, t.fontFiles.map((f) => f.family)) ?? "system-sans";
}

/**
 * The brand kit settings for one theme of a system: what aired's Markdown
 * renderer (lib/doc-render.ts) and the HTML variables (lib/brand-kit.ts
 * brandVars) draw with. Colours are sRGB hex (aliases followed, functions
 * converted); colours with alpha are laid over the background.
 */
export function settingsFor(t: SystemTokens, themeId?: string): BrandSettings {
  const theme = pickTheme(t, themeId);
  const bg = backgroundOf(t, theme.id);
  const role = (k: (typeof ROLE_KEYS)[number]) => flatten(colorIn(t, t.roles[k], theme.id) ?? ROLE_FALLBACK[k], bg);
  const chart = t.colors
    .filter((c) => /^chart-[1-8]$/.test(c.name))
    .sort((a, b) => Number(a.name.slice(6)) - Number(b.name.slice(6)))
    .map((c) => flatten(colorIn(t, c.name, theme.id) ?? "#000000", bg))
    .slice(0, BRAND_LIMITS.chartMax);
  return {
    name: t.name,
    colors: { primary: role("primary"), accent: role("accent"), background: bg, text: role("text"), chart },
    fonts: { heading: fontNameOf(t, t.fonts.heading), body: fontNameOf(t, t.fonts.body) },
    footer: t.footer,
    radius: Math.min(t.radius, BRAND_LIMITS.radiusMax),
    density: DENSITIES.includes(t.density) ? t.density : "comfortable",
  };
}

/**
 * Every font family the system loads by name (heading and body first, then
 * mono and the type styles' fonts; a family key counts by its stack's first
 * font), not the uploaded ones, at most DS_LIMITS.googleFamilies Google
 * families. What aired asks Google Fonts for.
 */
export function systemFonts(t: SystemTokens): string[] {
  const refs = [t.fonts.heading, t.fonts.body, t.fonts.mono, ...t.type.map((s) => s.family), ...t.families.map((f) => f.key)];
  const uploaded = new Set(t.fontFiles.map((f) => f.family.toLowerCase()));
  const out: string[] = [];
  let google = 0;
  for (const r of refs) {
    const f = fontNameOf(t, r);
    if (out.includes(f) || uploaded.has(f.toLowerCase())) continue;
    if (FONTS[f] !== undefined || isGoogleFamily(f)) {
      if (google >= DS_LIMITS.googleFamilies) continue;
      google++;
    }
    out.push(f);
  }
  return out;
}

/** The Google Fonts stylesheets for a system: aired's list in one link, each other family in its own. `uploaded`: families that load from the system's own files. */
export function systemFontsHrefs(t: SystemTokens, opts: { uploaded?: readonly string[] } = {}): string[] {
  return fontsHrefs(systemFonts(t), [...(opts.uploaded ?? []), ...t.fontFiles.map((f) => f.family)], fontWeightsOf(t));
}

/** The weights each font's type styles use, by font name ({"Inter": [400, 600]}), so its stylesheet loads them. */
export function fontWeightsOf(t: SystemTokens): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const s of t.type) {
    const f = fontNameOf(t, s.family);
    const w = Number(s.weight);
    if (!Number.isFinite(w)) continue;
    const list = (out[f] ??= []);
    if (!list.includes(w)) list.push(w);
  }
  return out;
}

/**
 * The type styles as classes for a branded HTML page: `.display-xl` (Claude's
 * name) and `.ds-text-display-xl` (aired's), each wrapped in :where() so it
 * weighs nothing and any rule the page writes wins.
 */
export function typeClassesCss(t: SystemTokens): string {
  return t.type.map((s) => `:where(.${cssIdent(s.name)},.ds-text-${cssIdent(s.name)}){${typeRule(s)}}`).join("");
}

/** The first of systemFontsHrefs, or null. */
export function systemFontsHref(t: SystemTokens, opts: { uploaded?: readonly string[] } = {}): string | null {
  return systemFontsHrefs(t, opts)[0] ?? null;
}

// --- tokens.css ---------------------------------------------------------------------------

/** A token name as a CSS custom property: `--name`, with `.` escaped (`--space-1\.5`). Names are [A-Za-z0-9_.-] only. */
export const cssVar = (name: string): string => `--${name.replace(/\./g, "\\.")}`;

/** A name as a CSS class selector's identifier: `.` escaped, and a leading digit as a hex escape (`.\31 0px`). */
export function cssIdent(name: string): string {
  const body = name.replace(/\./g, "\\.");
  return /^[0-9]/.test(name) ? `\\3${name[0]} ${body.slice(1)}` : body;
}

/** A colour value as CSS: an alias as var(--other), anything else as stored (rebuilt hex or colour function). */
const colorCss = (v: string): string => {
  const a = aliasOf(v);
  return a === null ? v : `var(${cssVar(a)})`;
};

/**
 * One theme's variables: every colour, spacing, radius and shadow token
 * (Claude's bare --<name>, and aired's --color-, --space-, --radius- and
 * --shadow- names), the brand kit's --brand-* for it, and color-scheme.
 * Every theme block declares them all again, so an alias follows the theme
 * it's read in.
 */
function themeVars(t: SystemTokens, themeId: string): string {
  const first = t.themes[0]?.id ?? themeId;
  const prefixed: string[] = [];
  const bare: string[] = [];
  for (const c of t.colors) {
    const v = colorCss(c.value[themeId] ?? Object.values(c.value)[0] ?? "#000000");
    prefixed.push(`--color-${cssVar(c.name).slice(2)}:${v}`);
    bare.push(`${cssVar(c.name)}:${v}`);
  }
  for (const [prefix, list] of [["space", t.spacing], ["radius", t.radii]] as const) {
    for (const s of list) {
      const v = lengthCss(valueIn(s.value, themeId, first));
      prefixed.push(`--${prefix}-${cssVar(s.name).slice(2)}:${v}`);
      bare.push(`${cssVar(s.name)}:${v}`);
    }
  }
  for (const s of t.shadows) {
    const v = valueIn(s.value, themeId, first);
    prefixed.push(`--shadow-${cssVar(s.name).slice(2)}:${v}`);
    bare.push(`${cssVar(s.name)}:${v}`);
  }
  const s = settingsFor(t, themeId);
  return [...prefixed, brandVars(s), ...bare, `color-scheme:${isDark(s.colors.background) ? "dark" : "light"}`].join(";");
}

/** Variables that don't change with the theme: fonts, families, type styles, other families. */
function sharedVars(t: SystemTokens): string {
  const out: string[] = [
    `--font-heading:${familyStackOf(t, t.fonts.heading)}`,
    `--font-body:${familyStackOf(t, t.fonts.body)}`,
    `--font-mono:${familyStackOf(t, t.fonts.mono)}`,
  ];
  for (const f of t.families) out.push(`--font-${cssVar(f.key).slice(2)}:${f.stack}`);
  for (const s of t.type) {
    const n = cssVar(s.name).slice(2);
    out.push(
      `--text-${n}-family:${familyStackOf(t, s.family)}`,
      `--text-${n}-size:${lengthCss(s.size)}`,
      `--text-${n}-weight:${weightCss(s.weight)}`,
      `--text-${n}-line-height:${lineHeightCss(s.lineHeight)}`,
      `--text-${n}-letter-spacing:${s.letterSpacing}`,
    );
  }
  for (const f of t.extras) for (const tok of f.tokens) out.push(`${cssVar(tok.name)}:${tok.value}`);
  return out.join(";");
}

/**
 * The CSS variables only, for one theme (no classes): what an HTML page
 * published with the system gets in its <head>, so nothing collides with the
 * page's own class names.
 */
export function tokenVarsFor(t: SystemTokens, themeId?: string): string {
  const theme = pickTheme(t, themeId);
  return `:root{${sharedVars(t)};${themeVars(t, theme.id)}}`;
}

/** One type style's declarations, from its variables. */
function typeRule(s: TypeStyle): string {
  const n = cssVar(s.name).slice(2);
  return `font-family:var(--text-${n}-family);font-size:var(--text-${n}-size);font-weight:var(--text-${n}-weight);line-height:var(--text-${n}-line-height);letter-spacing:var(--text-${n}-letter-spacing)${s.fontStyle === "italic" ? ";font-style:italic" : ""}${s.opticalSize !== null ? `;font-variation-settings:'opsz' ${s.opticalSize}` : ""}`;
}

/**
 * tokens.css: custom properties for every token. The first theme is :root
 * and [data-theme="<first>"]; the first theme of the other scheme (dark when
 * the first is light, or the other way) follows `prefers-color-scheme`;
 * every further theme answers `[data-theme="<id>"]`. Each type style is a
 * `.<name>` class (Claude's) and a `.ds-text-<name>` class (aired's).
 * Everything is built from checked values (rebuilt colours and lengths,
 * checked font names and stacks, names of [A-Za-z0-9_.-] with `.` escaped).
 * `fontFaces`: @font-face rules for uploaded fonts (built elsewhere from
 * checked files), placed after the header; empty by default.
 */
export function tokensCss(t: SystemTokens, opts: { fontFaces?: string } = {}): string {
  const first = t.themes[0]!;
  const firstDark = isDark(backgroundOf(t, first.id));
  const other = t.themes.find((th) => isDark(backgroundOf(t, th.id)) !== firstDark);
  const lines = [`/* ${cssComment(t.name)} — generated by aired from tokens.json */`];
  if (opts.fontFaces !== undefined && opts.fontFaces.trim() !== "") lines.push(opts.fontFaces.trim());
  lines.push(`:root,[data-theme="${first.id}"]{${sharedVars(t)};${themeVars(t, first.id)}}`);
  if (other !== undefined) lines.push(`@media (prefers-color-scheme:${firstDark ? "light" : "dark"}){:root:not([data-theme]){${themeVars(t, other.id)}}}`);
  for (const th of t.themes.slice(1)) lines.push(`[data-theme="${th.id}"]{${themeVars(t, th.id)}}`);
  for (const s of t.type) lines.push(`.${cssIdent(s.name)},.ds-text-${cssIdent(s.name)}{${typeRule(s)}}`);
  return lines.join("\n") + "\n";
}

/**
 * Text safe inside a CSS comment, by allow-list: letters, digits, spaces and
 * . , & ( ) ' _ - only. No * or / survives, so nothing can end the comment
 * (a name like "x *\/ :root{…} /*" or "*</" can't), and no < or \ either.
 */
export const cssComment = (s: string): string => s.replace(/[^\p{L}\p{N} .,&()'_-]/gu, "").slice(0, 80);

/**
 * The type styles aired's Markdown renderer applies, by their names: h1, h2,
 * h3, body and code (and display or title for a deck's cover). Docs take the
 * whole style; decks keep their slide-sized type and take the family,
 * weight, line height and letter spacing.
 */
export function typeCss(t: SystemTokens, kind: "doc" | "deck"): string {
  const by = new Map(t.type.map((s) => [s.name.toLowerCase(), s]));
  const rule = (sel: string, s: TypeStyle | undefined, withSize: boolean) =>
    s === undefined
      ? ""
      : `${sel}{font-family:${familyStackOf(t, s.family)};font-weight:${weightCss(s.weight)};line-height:${lineHeightCss(s.lineHeight)};letter-spacing:${s.letterSpacing}${s.fontStyle === "italic" ? ";font-style:italic" : ""}${withSize ? `;font-size:${lengthCss(s.size)}` : ""}}`;
  if (kind === "doc") {
    return [rule("h1", by.get("h1"), true), rule("h2", by.get("h2"), true), rule("h3", by.get("h3"), true), rule("body", by.get("body"), true), rule("code,pre.code", by.get("code"), false)].join("");
  }
  return [
    rule(".slide h1", by.get("h1"), false),
    rule(".slide h2", by.get("h2"), false),
    rule(".slide h3", by.get("h3"), false),
    rule(".slide", by.get("body"), false),
    rule(".slide.lead h1", by.get("display") ?? by.get("title"), false),
    rule(".slide code,.slide pre.code", by.get("code"), false),
  ].join("");
}

// --- Colour groups ------------------------------------------------------------------------

/**
 * Colours in the rows they're shown in: by their group when they have one;
 * else by name stem when two or more share it ("bg-000", "bg-100" → bg), as
 * Claude's page divides them; the rest under "Colours". Order: as they come.
 */
export function colorGroups(t: Pick<SystemTokens, "colors">): Array<{ name: string; fromStem: boolean; colors: ColorToken[] }> {
  const stemOf = (n: string) => {
    const i = Math.max(n.lastIndexOf("-"), n.lastIndexOf("_"), n.lastIndexOf("."));
    return i > 0 ? n.slice(0, i) : null;
  };
  const counts = new Map<string, number>();
  for (const c of t.colors) if (c.group === "") { const s = stemOf(c.name); if (s !== null) counts.set(s, (counts.get(s) ?? 0) + 1); }
  const out: Array<{ name: string; fromStem: boolean; colors: ColorToken[] }> = [];
  for (const c of t.colors) {
    const stem = c.group === "" ? stemOf(c.name) : null;
    const name = c.group !== "" ? c.group : stem !== null && (counts.get(stem) ?? 0) >= 2 ? stem : "Colours";
    const fromStem = c.group === "" && name !== "Colours";
    let g = out.find((x) => x.name === name && x.fromStem === fromStem);
    if (g === undefined) { g = { name, fromStem, colors: [] }; out.push(g); }
    g.colors.push(c);
  }
  return out;
}

// --- Contrast -----------------------------------------------------------------------------

export type ContrastCheck = { theme: string; fg: string; bg: string; ratio: number; pass: boolean; min: number };

/**
 * Contrast checks for every theme: every colour whose name says it's text
 * (isTextToken) on the background, primary on the background (3:1 is enough
 * for large text and UI), and every on-<x> colour on <x> (on-primary on
 * primary, on-accent on accent …; an automatic black or white when primary
 * has none). Aliases are followed and colour functions converted to sRGB;
 * alpha is laid over what's underneath first.
 */
export function contrastReport(t: SystemTokens): ContrastCheck[] {
  const out: ContrastCheck[] = [];
  for (const th of t.themes) {
    const bg = backgroundOf(t, th.id);
    const bgName = t.roles.background ?? "background";
    const add = (fgName: string, bgTok: string, fg: string, back: string, min: number) => {
      const ratio = Math.round(contrast(flatten(fg, back), back) * 100) / 100;
      out.push({ theme: th.id, fg: fgName, bg: bgTok, ratio, pass: ratio >= min, min });
    };
    const seen = new Set<string>();
    // Text made for the inverse surface (ink-inverse, text-inverse) is checked on that surface (surface-inverse, bg-inverse …), not on the page.
    const inverseBg = t.colors.find((c) => /(^|[-_.])inverse([-_.]|$)/i.test(c.name) && !isTextToken(t, c.name) && /^(surface|bg|background|canvas|fill|base)([-_.]|$)/i.test(c.name))?.name ?? null;
    for (const c of t.colors) {
      if (!isTextToken(t, c.name) || seen.has(c.name)) continue;
      seen.add(c.name);
      const fg = colorIn(t, c.name, th.id) ?? "#000000";
      if (inverseBg !== null && /(^|[-_.])inverse([-_.]|$)/i.test(c.name)) {
        const under = flatten(colorIn(t, inverseBg, th.id) ?? bg, bg);
        add(c.name, inverseBg, fg, under, 4.5);
        continue;
      }
      add(c.name, bgName, fg, bg, 4.5);
    }
    const primaryName = t.roles.primary;
    const primary = colorIn(t, primaryName, th.id);
    if (primary !== null && primaryName !== null) {
      add(primaryName, bgName, primary, bg, 3);
      const onName = `on-${primaryName}`;
      const on = colorIn(t, onName, th.id) ?? (primaryName === "primary" ? null : colorIn(t, "on-primary", th.id));
      const flatPrimary = flatten(primary, bg);
      add(on !== null ? (t.colors.some((c) => c.name === onName) ? onName : "on-primary") : "auto (on primary)", primaryName, on ?? onColor(flatPrimary), flatPrimary, 4.5);
    }
    // Every other on-<x> on its <x>.
    for (const c of t.colors) {
      if (!/^on-/i.test(c.name)) continue;
      const under = c.name.slice(3);
      if (under === primaryName || (primaryName !== null && c.name === "on-primary")) continue;
      const u = colorIn(t, under, th.id);
      if (u === null) continue;
      const flatU = flatten(u, bg);
      add(c.name, under, colorIn(t, c.name, th.id) ?? "#000000", flatU, 4.5);
    }
  }
  return out;
}

/** Whether a colour is meant for text on the page background, by its role or name (text…, fg…, foreground, muted, ink, label, …-text), so its contrast matters. Not on-… colours (they sit on another colour). */
export function isTextToken(t: SystemTokens, name: string): boolean {
  const n = name.toLowerCase();
  if (n.startsWith("on-") || n.includes("-on-")) return false;
  return name === t.roles.text || /^(text|fg|foreground|muted|ink|copy|label)([-_.]|$)/.test(n) || /[-_.](text|fg|foreground|ink|copy|label)([-_.]\d+)?$/.test(n) || n.includes("text-");
}

/** Each colour's contrast on its theme's background, for the badge beside a swatch. */
export function swatchContrast(t: SystemTokens, name: string, themeId: string): number {
  const bg = backgroundOf(t, themeId);
  const v = colorIn(t, name, themeId);
  return v === null ? 1 : Math.round(contrast(flatten(v, bg), bg) * 100) / 100;
}

function contrastWarnings(t: SystemTokens): string[] {
  return contrastReport(t)
    .filter((c) => !c.pass)
    .slice(0, 12)
    .map((c) => `${c.fg} on ${c.bg} in ${c.theme} is ${c.ratio.toFixed(1)}:1; ${c.min}:1 or more reads well.`);
}

// --- README ---------------------------------------------------------------------------------

export type ReadmeResult = { ok: true; readme: string } | { ok: false; error: string };

/** A README as stored: text, line breaks normalised, no NULs or bidi controls, capped. */
export function checkReadme(input: unknown): ReadmeResult {
  if (typeof input !== "string") return { ok: false, error: "readme must be Markdown text." };
  const text = input.replace(/\r\n?/g, "\n").replace(/[\u0000\u202a-\u202e\u2066-\u2069]/g, "");
  if (new TextEncoder().encode(text).length > DS_LIMITS.readmeBytes) return { ok: false, error: `The README is over ${DS_LIMITS.readmeBytes / 1024} KB.` };
  return { ok: true, readme: text };
}

// --- Components -----------------------------------------------------------------------------

/** HTML elements a component snippet may use. Anything else is dropped with what's inside it. */
const HTML_ELEMENTS = new Set([
  "div", "span", "p", "a", "button", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "b", "em", "i", "u", "small", "code", "pre", "kbd",
  "mark", "sub", "sup", "br", "hr", "ul", "ol", "li", "dl", "dt", "dd", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
  "colgroup", "col", "section", "article", "header", "footer", "nav", "aside", "main", "figure", "figcaption", "blockquote", "label",
  "input", "select", "option", "textarea", "fieldset", "legend", "progress", "meter", "details", "summary", "time", "abbr",
]);
const VOID_ELEMENTS = new Set(["br", "hr", "input", "col"]);
/** Elements dropped with everything inside them: they run code, embed documents, or hold raw text. Other unknown elements are unwrapped (their tag goes, their content stays). */
const DROP_WITH_CONTENT = new Set([
  "script", "style", "template", "iframe", "frameset", "frame", "object", "applet", "svg", "math", "noscript", "noembed", "noframes",
  "xmp", "plaintext", "title", "head", "form", "canvas", "video", "audio", "picture", "map", "dialog", "slot", "portal", "listing",
]);
const HTML_ATTRS = new Set([
  "class", "id", "style", "role", "title", "href", "type", "value", "placeholder", "disabled", "checked", "selected", "readonly",
  "colspan", "rowspan", "scope", "for", "name", "min", "max", "step", "open", "datetime", "lang", "dir", "tabindex", "rows", "cols",
]);
/** input types that stay inert in a frame with no script and no form submission. */
const INPUT_TYPES = new Set(["text", "email", "search", "number", "checkbox", "radio", "range", "date", "password", "tel", "url", "button"]);

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    if (k === "nbsp") return " ";
    const n = k.startsWith("#x") ? Number.parseInt(k.slice(2), 16) : Number.parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
  });
}

/** Attributes of one tag's text (bounded), linear: no part of the pattern can backtrack across another. */
function attrsOf(body: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const a of body.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) out.push([a[1]!.toLowerCase(), decodeEntities(a[2] ?? a[3] ?? a[4] ?? "")]);
  return out;
}

/** A link a component may keep: #fragment, or http(s) and mailto. Anything else becomes "#". */
function safeHref(v: string): string {
  const t = v.trim();
  const flat = t.toLowerCase().replace(/[\s\u0000-\u001f]+/g, "");
  if (t.startsWith("#")) return t;
  if (flat.startsWith("https://") || flat.startsWith("http://") || flat.startsWith("mailto:")) return t;
  return "#";
}

/**
 * A component's HTML rebuilt from an allow-list: only HTML_ELEMENTS
 * (<script>, <style>, <iframe>, <object>, <form>, <svg>, <template> and the
 * rest of DROP_WITH_CONTENT go with their contents; <img>, <link>, <meta>,
 * <base>, <embed> and any other tag go, keeping their text), only HTML_ATTRS (no event handlers, no src, no srcdoc, no
 * formaction), href only to #, http(s) or mailto, style only if it can load
 * nothing (safeSvgCss). Comments go. Every name and value is written back
 * escaped, so malformed input can't smuggle markup through, and unclosed
 * elements are closed. Shown only in a sandboxed frame, as a second wall.
 */
export function sanitizeComponentHtml(input: string): string {
  const src = input.slice(0, DS_LIMITS.componentHtmlBytes * 2);
  const out: string[] = [];
  const stack: string[] = [];
  let skipDepth = 0;
  let skipName = "";
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf("<", i);
    const text = src.slice(i, lt === -1 ? src.length : lt);
    if (text !== "" && skipDepth === 0) out.push(escText(decodeEntities(text)));
    if (lt === -1) break;
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith("<!", lt) || src.startsWith("<?", lt)) {
      const end = src.indexOf(">", lt);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    const next = src[lt + 1];
    if (next === undefined || !(/[A-Za-z]/.test(next) || next === "/")) {
      if (skipDepth === 0) out.push("&lt;");
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    let quote = "";
    for (; j < src.length; j++) {
      const ch = src[j]!;
      if (quote !== "") { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (j >= src.length) break;
    const raw = src.slice(lt + 1, j);
    i = j + 1;
    const closing = raw.startsWith("/");
    const m = /^\/?\s*([A-Za-z][A-Za-z0-9-]{0,30})/.exec(raw);
    if (m === null) continue;
    const name = m[1]!.toLowerCase();
    const selfClosing = !closing && raw.endsWith("/");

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
      while (stack.length > at) out.push(`</${stack.pop()}>`);
      continue;
    }
    if (!HTML_ELEMENTS.has(name)) {
      if (DROP_WITH_CONTENT.has(name) && !selfClosing) { skipDepth = 1; skipName = name; }
      continue;
    }
    if (stack.length >= 64) continue; // deep nesting: drop the tag, keep its text
    const attrs: string[] = [];
    for (const [an, value] of attrsOf(raw.slice(m[0].length).replace(/\/$/, ""))) {
      const isAria = /^aria-[a-z]{1,20}$/.test(an);
      const isData = /^data-[a-z0-9-]{1,30}$/.test(an);
      if (!HTML_ATTRS.has(an) && !isAria && !isData) continue;
      if (attrs.some((a) => a.startsWith(`${an}=`))) continue;
      let v = value.slice(0, 1000);
      if (an === "href") {
        if (name !== "a") continue;
        v = safeHref(v);
      }
      if (an === "style" && !safeSvgCss(v)) continue;
      if (an === "type" && name === "input" && !INPUT_TYPES.has(v.trim().toLowerCase())) v = "text";
      if (an === "type" && name === "button") v = "button";
      attrs.push(`${an}="${escAttr(v)}"`);
    }
    if (name === "a" && attrs.some((a) => a.startsWith("href="))) attrs.push('rel="noopener noreferrer"');
    if (name === "button" && !attrs.some((a) => a.startsWith("type="))) attrs.push('type="button"');
    out.push(`<${name}${attrs.length > 0 ? " " + attrs.join(" ") : ""}>`);
    if (!VOID_ELEMENTS.has(name) && !selfClosing) stack.push(name);
  }
  while (stack.length > 0) out.push(`</${stack.pop()}>`);
  return out.join("");
}

export type ComponentsResult = { ok: true; components: Component[] } | { ok: false; error: string; field: string };

/** Component snippets as sent, checked and sanitised. Names become unique slugs (their file and URL names). */
export function checkComponents(input: unknown): ComponentsResult {
  if (!Array.isArray(input)) return { ok: false, error: 'components must be a list of {"name", "html", "css", "usage"}.', field: "components" };
  if (input.length > DS_LIMITS.components) return { ok: false, error: `A design system has at most ${DS_LIMITS.components} components.`, field: "components" };
  const out: Component[] = [];
  for (const c of input) {
    if (!isObj(c)) return { ok: false, error: "Every component is an object.", field: "components" };
    const name = plainText(typeof c.name === "string" ? c.name : "", DS_LIMITS.nameMax);
    const slug = tokenName(name, DS_LIMITS.slugMax);
    if (name === "" || slug === null) return { ok: false, error: "Every component needs a name, like Button or Stat tile.", field: "components" };
    if (out.some((o) => o.slug === slug)) return { ok: false, error: `Two components are called ${name}.`, field: "components" };
    if (typeof c.html !== "string" || c.html.trim() === "") return { ok: false, error: `${name}: html is required.`, field: "components" };
    if (new TextEncoder().encode(c.html).length > DS_LIMITS.componentHtmlBytes) return { ok: false, error: `${name}: html is over ${DS_LIMITS.componentHtmlBytes / 1024} KB.`, field: "components" };
    const css = typeof c.css === "string" ? c.css : "";
    if (new TextEncoder().encode(css).length > DS_LIMITS.componentCssBytes) return { ok: false, error: `${name}: css is over ${DS_LIMITS.componentCssBytes / 1024} KB.`, field: "components" };
    if (css !== "" && !safeSvgCss(css)) return { ok: false, error: `${name}: the CSS can't load anything: no @import, @font-face, url() to a file, backslash escapes or "<".`, field: "components" };
    const height = c.height === undefined ? 120 : numberIn(c.height, 40, 800, "px");
    if (height === null) return { ok: false, error: `${name}: height is 40 to 800 px.`, field: "components" };
    out.push({ name, slug, group: plainText(typeof c.group === "string" ? c.group : "", DS_LIMITS.groupMax), html: sanitizeComponentHtml(c.html), css, usage: noteText(c.usage, 1200), height: Math.round(height) });
  }
  return { ok: true, components: out };
}

/**
 * Stored components JSON back into components, sanitised again on the way
 * out (the stored copy was sanitised on the way in). No size checks here:
 * escaping on save can make a snippet longer than the cap it passed, and a
 * read must never drop what was saved. A malformed entry is skipped alone.
 */
export function parseComponents(json: string | null): Component[] {
  if (json === null || json === "") return [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: Component[] = [];
  for (const c of raw.slice(0, DS_LIMITS.components)) {
    if (!isObj(c) || typeof c.html !== "string") continue;
    const name = plainText(typeof c.name === "string" ? c.name : "", DS_LIMITS.nameMax);
    const slug = tokenName(name, DS_LIMITS.slugMax);
    if (name === "" || slug === null || out.some((o) => o.slug === slug)) continue;
    const css = typeof c.css === "string" && safeSvgCss(c.css) ? c.css : "";
    const height = numberIn(c.height, 40, 800, "px") ?? 120;
    out.push({ name, slug, group: plainText(typeof c.group === "string" ? c.group : "", DS_LIMITS.groupMax), html: sanitizeComponentHtml(c.html), css, usage: noteText(c.usage, 1200), height: Math.round(height) });
  }
  return out;
}

/** The starter components a new system gets. They use the --brand-* variables every system has (from its roles), so they follow any system's colours, fonts and radius. */
export const DEFAULT_COMPONENTS: Array<{ name: string; group: string; html: string; css: string; usage: string; height: number }> = [
  {
    name: "Button",
    group: "Actions",
    html: '<div class="row"><button class="btn">Get started</button><button class="btn btn-secondary">Learn more</button></div>',
    css: ".row{display:flex;gap:12px;align-items:center}.btn{font:600 15px/1 var(--brand-font-body);padding:12px 18px;border-radius:var(--brand-radius);border:1px solid transparent;background:var(--brand-primary);color:var(--brand-on-primary);cursor:pointer}.btn-secondary{background:transparent;color:var(--brand-text);border-color:var(--brand-border)}",
    usage: "One primary button per screen. Secondary buttons for everything else. Labels are verbs.",
    height: 90,
  },
  {
    name: "Card",
    group: "Layout",
    html: '<article class="card"><h3>Monthly report</h3><p>Visits grew 18% on October, mostly from search.</p></article>',
    css: ".card{max-width:360px;padding:16px 24px;border:1px solid var(--brand-border);border-radius:calc(var(--brand-radius) * 1.5);background:var(--brand-surface)}.card h3{margin:0 0 6px;font:600 20px/1.3 var(--brand-font-heading);color:var(--brand-text)}.card p{margin:0;color:var(--brand-muted);font:15px/1.5 var(--brand-font-body)}",
    usage: "Group one idea. A title and at most two lines of text.",
    height: 140,
  },
  {
    name: "Table",
    group: "Data",
    html: '<table class="t"><thead><tr><th>Channel</th><th class="n">Visits</th><th class="n">Change</th></tr></thead><tbody><tr><td>Search</td><td class="n">14,210</td><td class="n up">+22%</td></tr><tr><td>Direct</td><td class="n">8,930</td><td class="n">+4%</td></tr></tbody></table>',
    css: ".t{border-collapse:collapse;width:100%;max-width:440px;font:14px/1.4 var(--brand-font-body);color:var(--brand-text)}.t th,.t td{padding:10px 12px;border-bottom:1px solid var(--brand-border);text-align:left}.t th{font-weight:600;color:var(--brand-muted);background:var(--brand-surface)}.t .n{text-align:right;font-variant-numeric:tabular-nums}.t .up{color:var(--brand-primary)}",
    usage: "Numbers right-aligned with tabular figures. No zebra stripes.",
    height: 150,
  },
  {
    name: "Callout",
    group: "Feedback",
    html: '<aside class="callout"><strong>Next month</strong><p>The pricing page, where most visitors leave.</p></aside>',
    css: ".callout{max-width:420px;padding:14px 16px;border-radius:calc(var(--brand-radius) * 1.5);background:color-mix(in srgb,var(--brand-accent) 16%,var(--brand-background));color:var(--brand-text);font:15px/1.5 var(--brand-font-body)}.callout strong{display:block;margin-bottom:2px}.callout p{margin:0}",
    usage: "One per page at most, for the thing the reader must not miss.",
    height: 110,
  },
  {
    name: "Stat tile",
    group: "Data",
    html: '<div class="stat"><span class="label">Sign-ups</span><b>680</b><span class="delta">+11% on October</span></div>',
    css: ".stat{display:inline-flex;flex-direction:column;gap:4px;min-width:180px;padding:16px 18px;border:1px solid var(--brand-border);border-radius:calc(var(--brand-radius) * 1.5);background:var(--brand-background);font-family:var(--brand-font-body)}.label{font-size:13px;color:var(--brand-muted)}.stat b{font:700 34px/1.1 var(--brand-font-heading);color:var(--brand-text);letter-spacing:-.02em}.delta{font-size:13px;color:var(--brand-primary)}",
    usage: "The one number that matters, its label, and what it changed against.",
    height: 130,
  },
];

/**
 * A component's preview page: the system's fonts and variables in one theme,
 * then the snippet. Served sandboxed (routes/design-systems.ts). Every font
 * link the system has (systemFontsHrefs), and `fontFaces`: @font-face
 * blocks for its uploaded fonts (lib/ds-files.ts fontFaceCss, checked
 * files); `uploaded` names those families so Google is never asked for them.
 */
export function componentPreviewHtml(t: SystemTokens, comp: Component, themeId?: string, opts: { fontFaces?: string; uploaded?: readonly string[] } = {}): string {
  const theme = pickTheme(t, themeId);
  const hrefs = systemFontsHrefs(t, { uploaded: opts.uploaded ?? [] });
  return `<!doctype html><html lang="en" data-theme="${theme.id}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${hrefs
    .map((h) => `<link rel="stylesheet" href="${h}">`)
    .join("")}<style>${tokensCss(t, { fontFaces: opts.fontFaces ?? "" })}html,body{margin:0;background:var(--color-background,${backgroundOf(t, theme.id)});color:var(--color-text);font-family:var(--font-body)}body{padding:16px;box-sizing:border-box}</style><style>${comp.css}</style></head><body>${comp.html}</body></html>`;
}

// --- tokens.json, as exported --------------------------------------------------------------

/** A key for a font name in type.families ("JetBrains Mono" → "jetbrains-mono"), not one already taken. */
function familyKeyFor(name: string, taken: Set<string>): string {
  const base = keyId(name.replace(/\s+/g, "-")) ?? "font";
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  taken.add(key);
  return key;
}

/** A themed value as Claude writes it: one value when every theme agrees, else one per theme. */
const themedOut = <T>(v: Themed<T>): Themed<T> => v;
const colorOut = (t: SystemTokens, value: Record<string, string>): string | Record<string, string> => {
  const vals = t.themes.map((th) => value[th.id] ?? "");
  return vals.every((v) => v === vals[0]) ? vals[0]! : Object.fromEntries(t.themes.map((th) => [th.id, value[th.id] ?? vals[0]!]));
};
const withUsage = <T extends Record<string, unknown>>(o: T, usage: string): T & { usage?: string } => (usage !== "" ? { ...o, usage } : o);

/**
 * The tokens as a file, in exactly the grammar of Claude's design-system
 * tokens.json: `color` {themes, tokens}, `type` {fonts, families, groups},
 * `spacing`, `radius`, `shadow` and each other family as {note?, tokens}.
 * A Claude Design System reads it as it is. What only aired has (roles, the
 * base radius, density, footer, which font each generated family stands
 * for, colour groups) rides in `meta.aired`, which changeFromTokensJson
 * reads back, so a round trip loses nothing.
 */
export function tokensJson(t: SystemTokens, meta: { slug: string; source?: unknown } = { slug: "" }): Record<string, unknown> {
  // Font names used directly get a generated family key; families keep theirs.
  const taken = new Set(t.families.map((f) => f.key));
  const keyOf = new Map<string, string>();
  const familyFonts: Record<string, string> = {};
  const families: Record<string, string> = {};
  for (const f of t.families) families[f.key] = f.stack;
  const refKey = (ref: string): string => {
    if (t.families.some((f) => f.key === ref)) return ref;
    let k = keyOf.get(ref);
    if (k === undefined) {
      k = familyKeyFor(ref, taken);
      keyOf.set(ref, k);
      familyFonts[k] = ref;
      families[k] = fontStack(ref);
    }
    return k;
  };
  const fontKeys = { heading: refKey(t.fonts.heading), body: refKey(t.fonts.body), mono: refKey(t.fonts.mono) };
  const groups: Array<{ name: string; family: string; styles: Array<Record<string, unknown>> }> = [];
  for (const s of t.type) {
    const gname = s.group;
    let g = groups.find((x) => x.name === gname);
    const fam = refKey(s.family);
    if (g === undefined) { g = { name: gname, family: fam, styles: [] }; groups.push(g); }
    const style: Record<string, unknown> = { name: s.name, fontSize: s.size, lineHeight: s.lineHeight, fontWeight: s.weight, letterSpacing: s.letterSpacing };
    if (s.fontStyle === "italic") style.fontStyle = "italic";
    if (s.opticalSize !== null) style.opticalSize = s.opticalSize;
    if (fam !== g.family) style.family = fam;
    if (s.sample !== "") style.sample = s.sample;
    g.styles.push(withUsage(style, s.usage));
  }
  const colorGroups: Record<string, string> = {};
  for (const c of t.colors) if (c.group !== "") colorGroups[c.name] = c.group;
  const fam = (note: string | undefined, tokens: Array<Record<string, unknown>>) => ({ ...(note !== undefined && note !== "" ? { note } : {}), tokens });
  const out: Record<string, unknown> = {
    meta: {
      name: t.name,
      slug: meta.slug,
      generator: "aired",
      ...(meta.source !== undefined && meta.source !== null ? { source: meta.source } : {}),
      aired: { roles: t.roles, fonts: fontKeys, footer: t.footer, radius: t.radius, density: t.density, familyFonts, colorGroups },
    },
    color: {
      themes: t.themes.map((th) => ({ id: th.id, name: th.name })),
      ...(t.notes.color !== undefined ? { note: t.notes.color } : {}),
      tokens: t.colors.map((c) => withUsage({ name: c.name, value: colorOut(t, c.value) }, c.usage)),
    },
    type: {
      fonts: t.fontFiles.map((f) => ({ ...f })),
      families,
      groups,
    },
    spacing: fam(t.notes.spacing, t.spacing.map((s) => withUsage({ name: s.name, value: themedOut(s.value) }, s.usage))),
    radius: fam(t.notes.radius, t.radii.map((s) => withUsage({ name: s.name, value: themedOut(s.value) }, s.usage))),
    shadow: fam(t.notes.shadow, t.shadows.map((s) => withUsage({ name: s.name, value: themedOut(s.value) }, s.usage))),
  };
  for (const f of t.extras) out[f.key] = fam(f.note, f.tokens.map((x) => withUsage({ name: x.name, value: x.value }, x.usage)));
  return out;
}

/**
 * A tokens.json read back into a change applyTokens takes: Claude's grammar
 * (what tokensJson writes, and any Claude Design System's file), or aired's
 * older export (`colors`, `type`, `spacing` … as plain lists, settings under
 * `aired`). Null when it holds no tokens.
 */
export function changeFromTokensJson(input: unknown): Record<string, unknown> | null {
  if (!isObj(input)) return null;
  const meta = isObj(input.meta) ? input.meta : {};
  const isClaude = (isObj(input.color) && Array.isArray(input.color.tokens)) || (isObj(input.type) && (Array.isArray(input.type.groups) || isObj(input.type.families)));
  if (isClaude) {
    // applyTokens reads Claude's families itself (fromClaudeShape); only what's around them is picked here.
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) if (k !== "meta" && (isObj(v) || Array.isArray(v))) out[k] = v;
    out.meta = { aired: isObj(meta.aired) ? meta.aired : {} };
    if (typeof meta.name === "string") out.name = meta.name;
    // A whole file: a family it doesn't have is empty (Claude shows no section), not the defaults.
    if (out.spacing === undefined) out.spacing = [];
    if (out.radius === undefined && out.radii === undefined) out.radii = [];
    if (out.shadow === undefined && out.shadows === undefined) out.shadows = [];
    out.extras = [];
    return out;
  }
  const out: Record<string, unknown> = {};
  const themesIn = Array.isArray(meta.themes) ? meta.themes : null;
  const colors = Array.isArray(input.colors) ? input.colors.filter(isObj) : [];
  // Themes: given, else every key seen in colours' per-theme values.
  let themes: Array<{ id: string; name: string }> | null = null;
  if (themesIn !== null) themes = themesIn.filter(isObj).map((t) => ({ id: String(t.id ?? t.name ?? ""), name: String(t.name ?? t.id ?? "") }));
  else {
    const ids: string[] = [];
    for (const c of colors) if (isObj(c.value)) for (const k of Object.keys(c.value)) if (!ids.includes(k) && ids.length < DS_LIMITS.themes) ids.push(k);
    if (ids.length > 0) themes = ids.map((id) => ({ id, name: id.slice(0, 1).toUpperCase() + id.slice(1) }));
  }
  if (themes !== null && themes.length > 0) out.themes = themes.slice(0, DS_LIMITS.themes);
  if (colors.length > 0) out.colors = colors.slice(0, DS_LIMITS.colors).map((c) => ({ name: c.name, group: c.group, value: c.value, usage: c.usage }));
  const type = Array.isArray(input.type) ? input.type : Array.isArray(input.typography) ? input.typography : null;
  if (type !== null) {
    out.type = type.filter(isObj).slice(0, DS_LIMITS.typeStyles).map((s) => {
      const v = isObj(s.value) ? s.value : s;
      return { name: s.name, group: s.group, family: v.family ?? v.fontFamily, size: v.size ?? v.fontSize, weight: v.weight ?? v.fontWeight, lineHeight: v.lineHeight, letterSpacing: v.letterSpacing, usage: s.usage };
    });
  }
  for (const [from, to] of [["spacing", "spacing"], ["radius", "radii"], ["radii", "radii"], ["shadow", "shadows"], ["shadows", "shadows"]] as const) {
    const list = input[from];
    if (Array.isArray(list)) out[to] = list.filter(isObj).slice(0, DS_LIMITS.scale).map((s) => ({ name: s.name, value: s.value, usage: s.usage }));
  }
  const aired = isObj(input.aired) ? input.aired : null;
  if (aired !== null) {
    if (isObj(aired.roles)) out.roles = aired.roles;
    if (isObj(aired.fonts)) {
      out.fonts = { heading: aired.fonts.heading, body: aired.fonts.body, mono: aired.fonts.mono };
    }
    for (const k of ["footer", "radius", "density"] as const) if (aired[k] !== undefined) out[k] = aired[k];
  }
  if (typeof meta.name === "string") out.name = meta.name;
  return Object.keys(out).length === 0 ? null : out;
}
