/**
 * Design systems: what an account's brand kit grew into. Each account can
 * keep several (one per client, say), one of them the default, and each is
 * a small brand book that people browse and agents read before they make a
 * deck, doc or dashboard: a README written as the brand book, tokens, logos,
 * and a few simple components. lib/brand-store.ts keeps them,
 * routes/design-systems.ts and routes/brand.ts serve them,
 * lib/design-book.ts draws the browsable page.
 *
 * The tokens follow the shape of Claude's design-system `tokens.json`: each
 * token is `{name, value, usage}`, and a colour carries one value per theme
 * (`{"light": "#ffffff", "dark": "#0a0a0b"}`). On top of the tokens a system
 * keeps the brand kit's simple settings (name, heading and body fonts,
 * footer, base radius, density) and `roles`, which name the colour tokens
 * aired's own Markdown docs and decks draw with (primary, accent,
 * background, text). A brand kit from before design systems (tokens JSON
 * without `v: 2`) reads as a one-theme system with the same values
 * (fromSettings), so nothing is lost.
 *
 * Safety. Everything here is the account holder's input and reaches pages
 * other people open and agents that read it, so nothing is passed through:
 * - colours are hex only (#rgb, #rgba, #rrggbb, #rrggbbaa);
 * - token, theme and component names are lowercase letters, digits and
 *   dashes, so they're safe as CSS custom property names and file names;
 * - fonts come from the allow-list in lib/brand-kit.ts by exact name; no
 *   uploaded font files (a font file is a parser attack surface in every
 *   viewer's browser, and licences rarely allow re-hosting);
 * - sizes, weights and spacing are numbers in a range; a shadow is parsed
 *   into numbers and a hex colour and written back from them;
 * - usage notes, group names and the README are text, drawn escaped (the
 *   README through the Markdown renderer with raw HTML off);
 * - component snippets are rebuilt from an allow-list of HTML elements and
 *   attributes (sanitizeComponentHtml), their CSS can load nothing
 *   (safeSvgCss), and they are only ever shown in a sandboxed frame that
 *   runs no script (lib/design-book.ts).
 *
 * Every scan of text that came from outside (CSS, Markdown, HTML) is linear:
 * indexOf loops, or regexes anchored on short, bounded strings.
 *
 * Imports only lib/brand-kit.ts (itself import-free), so tests load it directly.
 */

import {
  BRAND_LIMITS,
  DEFAULT_SETTINGS,
  DENSITIES,
  FONTS,
  brandVars,
  contrast,
  fontName,
  fontStack,
  hexColor,
  isDark,
  mergeSettings,
  onColor,
  plainText,
  safeSvgCss,
  type BrandSettings,
  type Density,
} from "./brand-kit.ts";

export const DS_LIMITS = {
  themes: 4,
  colors: 200,
  typeStyles: 40,
  scale: 30,
  components: 16,
  shadowLayers: 4,
  readmeBytes: 64 * 1024,
  componentHtmlBytes: 12 * 1024,
  componentCssBytes: 12 * 1024,
  usageMax: 400,
  groupMax: 40,
  nameMax: 40,
  slugMax: 40,
  /** Distinct Google Fonts families one system can load. */
  googleFamilies: 6,
} as const;

/** Slugs a system can't take: they're words in the API's and CLI's paths. */
export const RESERVED_SLUGS = new Set(["default", "none", "import", "new", "fonts", "preview", "true", "false", "all"]);

// --- Shapes ---------------------------------------------------------------------------

export type Theme = { id: string; name: string };
export type ColorToken = { name: string; group: string; value: Record<string, string>; usage: string };
export type TypeStyle = { name: string; group: string; family: string; size: number; weight: number; lineHeight: number; letterSpacing: number; usage: string };
export type ScaleToken = { name: string; value: number; usage: string };
export type ShadowLayer = { inset: boolean; x: number; y: number; blur: number; spread: number; color: string };
export type ShadowToken = { name: string; value: string; usage: string };
export type Roles = { primary: string | null; accent: string | null; background: string | null; text: string | null };

/** Everything stored in brand_kits.tokens for a design system. */
export type SystemTokens = {
  v: 2;
  name: string;
  footer: string | null;
  density: Density;
  /** The base corner radius in px (the brand kit's), used by aired's docs and decks. */
  radius: number;
  fonts: { heading: string; body: string; mono: string };
  themes: Theme[];
  colors: ColorToken[];
  roles: Roles;
  type: TypeStyle[];
  spacing: ScaleToken[];
  radii: ScaleToken[];
  shadows: ShadowToken[];
};

export type Component = { name: string; slug: string; group: string; html: string; css: string; usage: string; height: number };

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** A token, theme or component name as aired keeps it: lowercase, words joined by dashes. Null if nothing usable is left. */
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
const PROTO_NAMES = new Set(["constructor", "prototype", "proto", "__proto__", "hasownproperty", "tostring", "valueof", "isprototypeof", "tolocalestring", "propertyisenumerable"]);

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

/** A design-token colour: hex only, #rgb/#rgba/#rrggbb/#rrggbbaa, kept as lowercase #rrggbb or #rrggbbaa (alpha ff dropped). */
export function tokenColor(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const v = input.trim().toLowerCase();
  if (v.length > 9 || v[0] !== "#") return null;
  const h = v.slice(1);
  if (!/^[0-9a-f]+$/.test(h)) return null;
  let full: string;
  if (h.length === 3 || h.length === 4) full = [...h].map((c) => c + c).join("");
  else if (h.length === 6 || h.length === 8) full = h;
  else return null;
  if (full.length === 8 && full.endsWith("ff")) full = full.slice(0, 6);
  return `#${full}`;
}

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

const DEFAULT_TYPE: TypeStyle[] = [
  { name: "display", group: "Headings", family: "Inter", size: 48, weight: 700, lineHeight: 1.1, letterSpacing: -0.02, usage: "Cover titles and the one big number." },
  { name: "h1", group: "Headings", family: "Inter", size: 34, weight: 700, lineHeight: 1.2, letterSpacing: -0.015, usage: "Page and slide titles." },
  { name: "h2", group: "Headings", family: "Inter", size: 26, weight: 600, lineHeight: 1.25, letterSpacing: -0.01, usage: "Section headings." },
  { name: "h3", group: "Headings", family: "Inter", size: 20, weight: 600, lineHeight: 1.3, letterSpacing: 0, usage: "Sub-sections and card titles." },
  { name: "body", group: "Text", family: "Inter", size: 16, weight: 400, lineHeight: 1.6, letterSpacing: 0, usage: "Paragraphs and lists." },
  { name: "small", group: "Text", family: "Inter", size: 13, weight: 400, lineHeight: 1.5, letterSpacing: 0, usage: "Captions, footnotes and table labels." },
  { name: "code", group: "Code", family: "JetBrains Mono", size: 14, weight: 400, lineHeight: 1.55, letterSpacing: 0, usage: "Code, IDs and numbers that line up." },
];

const DEFAULT_SPACING: ScaleToken[] = [4, 8, 12, 16, 24, 32, 48, 64].map((v, i) => ({ name: `space-${i + 1}`, value: v, usage: i === 3 ? "The default gap inside cards." : i === 5 ? "Between sections." : "" }));
const DEFAULT_RADII: ScaleToken[] = [
  { name: "sm", value: 4, usage: "Chips, inputs' inner parts." },
  { name: "md", value: 8, usage: "Buttons and inputs." },
  { name: "lg", value: 12, usage: "Cards and callouts." },
  { name: "full", value: 999, usage: "Pills and avatars." },
];
const DEFAULT_SHADOWS: ShadowToken[] = [
  { name: "sm", value: "0 1px 2px 0 #0000001a", usage: "Buttons and small raised things." },
  { name: "md", value: "0 8px 24px -8px #00000033", usage: "Popovers and cards that float." },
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
    spacing: DEFAULT_SPACING.map((t) => ({ ...t })),
    radii: DEFAULT_RADII.map((t) => ({ ...t })),
    shadows: DEFAULT_SHADOWS.map((t) => ({ ...t })),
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
    spacing: [],
    radii: [],
    shadows: [],
  };
}

// --- Reading what was stored ------------------------------------------------------------

/** Stored tokens JSON as a system: v2 checked again, a brand kit's v1 settings converted, anything unreadable the defaults. */
export function parseTokens(json: string | null, name?: string): SystemTokens {
  let raw: unknown = null;
  try {
    raw = json === null ? null : JSON.parse(json);
  } catch {
    raw = null;
  }
  if (typeof raw === "object" && raw !== null && (raw as { v?: unknown }).v === 2) {
    const r = applyTokens(defaultTokens(name), raw, { replace: true });
    if (r.ok) return r.tokens;
  }
  if (typeof raw === "object" && raw !== null) {
    const m = mergeSettings(DEFAULT_SETTINGS, raw);
    if (m.ok) return fromSettings(name !== undefined ? { ...m.settings, name } : m.settings);
  }
  return fromSettings(name !== undefined ? { ...DEFAULT_SETTINGS, name } : DEFAULT_SETTINGS);
}

// --- Checking changes -------------------------------------------------------------------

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

/**
 * A shadow like `0 1px 2px 0 #0000001a, inset 0 0 0 1px #fff` parsed into
 * layers: optional `inset`, two to four lengths (px, or a bare 0), and a hex
 * colour. Anything else (var(), rgba(), keywords, url()) is refused. Split on
 * commas and spaces with plain string methods: the input is short and capped.
 */
export function parseShadow(input: unknown): ShadowLayer[] | null {
  if (typeof input !== "string") return null;
  const s = input.trim().toLowerCase();
  if (s === "" || s.length > 300) return null;
  if (s === "none") return [];
  const layers: ShadowLayer[] = [];
  for (const part of s.split(",")) {
    const words = part.trim().split(/\s+/).filter((w) => w !== "");
    let inset = false;
    let color: string | null = null;
    const lengths: number[] = [];
    for (const w of words) {
      if (w === "inset" && !inset) { inset = true; continue; }
      if (w.startsWith("#")) {
        if (color !== null) return null;
        color = tokenColor(w);
        if (color === null) return null;
        continue;
      }
      const n = w === "0" ? 0 : /^-?\d+(\.\d+)?px$/.test(w) ? Number.parseFloat(w) : null;
      if (n === null || Math.abs(n) > 400) return null;
      lengths.push(n);
    }
    if (lengths.length < 2 || lengths.length > 4 || color === null) return null;
    if ((lengths[2] ?? 0) < 0) return null;
    layers.push({ inset, x: lengths[0]!, y: lengths[1]!, blur: lengths[2] ?? 0, spread: lengths[3] ?? 0, color });
  }
  if (layers.length === 0 || layers.length > DS_LIMITS.shadowLayers) return null;
  return layers;
}

/** Shadow layers written back as CSS, from the parsed numbers only. */
export function shadowCss(layers: ShadowLayer[]): string {
  if (layers.length === 0) return "none";
  const px = (n: number) => (n === 0 ? "0" : `${n}px`);
  return layers.map((l) => `${l.inset ? "inset " : ""}${px(l.x)} ${px(l.y)} ${px(l.blur)} ${px(l.spread)} ${l.color}`).join(", ");
}

type Bad = { ok: false; error: string; field: string };
const bad = (field: string, error: string): Bad => ({ ok: false, error, field });

function checkThemes(input: unknown): Theme[] | Bad {
  if (!Array.isArray(input)) return bad("themes", 'themes must be a list like [{"id": "light", "name": "Light"}, {"id": "dark", "name": "Dark"}].');
  if (input.length === 0 || input.length > DS_LIMITS.themes) return bad("themes", `A design system has 1 to ${DS_LIMITS.themes} themes.`);
  const out: Theme[] = [];
  for (const t of input) {
    const id = tokenName(isObj(t) ? (t.id ?? t.name) : t, 24);
    if (id === null) return bad("themes", "Every theme needs an id of letters, digits and dashes, like light or dark.");
    if (out.some((o) => o.id === id)) return bad("themes", `Two themes are called ${id}.`);
    const name = plainText(String(isObj(t) && typeof t.name === "string" ? t.name : id), 30) || id;
    out.push({ id, name });
  }
  return out;
}

function checkColors(input: unknown, themes: Theme[]): ColorToken[] | Bad {
  if (!Array.isArray(input)) return bad("colors", 'colors must be a list of {"name", "value", "usage"} tokens.');
  if (input.length > DS_LIMITS.colors) return bad("colors", `A design system has at most ${DS_LIMITS.colors} colours.`);
  const out: ColorToken[] = [];
  const seen = new Set<string>();
  for (const t of input) {
    if (!isObj(t)) return bad("colors", "Every colour is an object with a name and a value.");
    const name = tokenName(t.name);
    if (name === null) return bad("colors", "Every colour needs a name of letters, digits and dashes.");
    if (seen.has(name)) return bad("colors", `Two colours are called ${name}.`);
    seen.add(name);
    const value: Record<string, string> = {};
    if (typeof t.value === "string") {
      const hex = tokenColor(t.value);
      if (hex === null) return bad("colors", `${name} must be a hex colour like #4f46e5 (or one per theme).`);
      for (const th of themes) value[th.id] = hex;
    } else if (isObj(t.value)) {
      let first: string | null = null;
      for (const th of themes) {
        const v = t.value[th.id];
        if (v === undefined) continue;
        const hex = tokenColor(v);
        if (hex === null) return bad("colors", `${name} in ${th.id} must be a hex colour like #4f46e5.`);
        value[th.id] = hex;
        first ??= hex;
      }
      if (first === null) return bad("colors", `${name} needs a value for at least one theme (${themes.map((t) => t.id).join(", ")}).`);
      for (const th of themes) value[th.id] ??= value[themes[0]!.id] ?? first;
    } else return bad("colors", `${name} must have a value: a hex colour, or one per theme like {"light": "#fff", "dark": "#000"}.`);
    out.push({ name, group: plainText(typeof t.group === "string" ? t.group : "", DS_LIMITS.groupMax), value, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return out;
}

function checkType(input: unknown): TypeStyle[] | Bad {
  if (!Array.isArray(input)) return bad("type", "type must be a list of type styles.");
  if (input.length > DS_LIMITS.typeStyles) return bad("type", `A design system has at most ${DS_LIMITS.typeStyles} type styles.`);
  const out: TypeStyle[] = [];
  for (const t of input) {
    if (!isObj(t)) return bad("type", "Every type style is an object.");
    const name = tokenName(t.name);
    if (name === null) return bad("type", "Every type style needs a name of letters, digits and dashes, like h1 or body.");
    if (out.some((o) => o.name === name)) return bad("type", `Two type styles are called ${name}.`);
    const family = fontName(t.family ?? t.font);
    if (family === null) return bad("type", `${name}: the font must be one of aired's fonts (GET /api/brand/fonts lists them).`);
    const size = numberIn(t.size, 8, 160, "px");
    if (size === null) return bad("type", `${name}: size must be 8 to 160 px.`);
    const weight = t.weight === undefined ? 400 : numberIn(t.weight, 100, 900);
    if (weight === null || weight % 100 !== 0) return bad("type", `${name}: weight must be 100, 200 … 900.`);
    const lineHeight = t.lineHeight === undefined && t.line_height === undefined ? 1.4 : numberIn(t.lineHeight ?? t.line_height, 0.8, 3);
    if (lineHeight === null) return bad("type", `${name}: line height is a number from 0.8 to 3 (like 1.5).`);
    const letterSpacing = t.letterSpacing === undefined && t.letter_spacing === undefined ? 0 : numberIn(t.letterSpacing ?? t.letter_spacing, -0.2, 0.5, "em");
    if (letterSpacing === null) return bad("type", `${name}: letter spacing is in em, from -0.2 to 0.5.`);
    out.push({ name, group: plainText(typeof t.group === "string" ? t.group : "", DS_LIMITS.groupMax), family, size, weight, lineHeight, letterSpacing, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return out;
}

function checkScale(field: "spacing" | "radii", input: unknown, max: number): ScaleToken[] | Bad {
  if (!Array.isArray(input)) return bad(field, `${field} must be a list of {"name", "value", "usage"} tokens (value in px).`);
  if (input.length > DS_LIMITS.scale) return bad(field, `${field} has at most ${DS_LIMITS.scale} tokens.`);
  const out: ScaleToken[] = [];
  for (const t of input) {
    if (!isObj(t)) return bad(field, `Every ${field} token is an object.`);
    const name = tokenName(t.name);
    if (name === null) return bad(field, `Every ${field} token needs a name of letters, digits and dashes.`);
    if (out.some((o) => o.name === name)) return bad(field, `Two ${field} tokens are called ${name}.`);
    const value = numberIn(t.value, 0, max, "px");
    if (value === null) return bad(field, `${name} must be 0 to ${max} px.`);
    out.push({ name, value, usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return out;
}

function checkShadows(input: unknown): ShadowToken[] | Bad {
  if (!Array.isArray(input)) return bad("shadows", 'shadows must be a list of {"name", "value", "usage"} tokens.');
  if (input.length > DS_LIMITS.scale) return bad("shadows", `shadows has at most ${DS_LIMITS.scale} tokens.`);
  const out: ShadowToken[] = [];
  for (const t of input) {
    if (!isObj(t)) return bad("shadows", "Every shadow is an object.");
    const name = tokenName(t.name);
    if (name === null) return bad("shadows", "Every shadow needs a name of letters, digits and dashes.");
    if (out.some((o) => o.name === name)) return bad("shadows", `Two shadows are called ${name}.`);
    const layers = parseShadow(t.value);
    if (layers === null) return bad("shadows", `${name}: a shadow is like "0 4px 12px 0 #00000026": lengths in px and a hex colour, up to ${DS_LIMITS.shadowLayers} layers.`);
    out.push({ name, value: shadowCss(layers), usage: noteText(t.usage, DS_LIMITS.usageMax) });
  }
  return out;
}

const ROLE_KEYS = ["primary", "accent", "background", "text"] as const;
const LEGACY_KEYS = ["name", "primary", "accent", "background", "text", "chart", "heading_font", "body_font", "font", "footer", "radius", "density", "colors", "fonts"];

/**
 * A change to a system's tokens, merged onto `base`. Families sent replace
 * that family whole (`colors`, `type`, `spacing`, `radii`, `shadows`,
 * `themes`); families left out stay. The brand kit's flat fields still work
 * (`primary`, `heading_font`, `footer`, `chart`, …): a colour sets that
 * role's token in `theme` (the first theme when not given), so CLIs and
 * agents written for brand kits keep working. `replace: true` reads a whole
 * stored system. Refuses the first bad field, naming it; contrast problems
 * are warnings.
 */
export function applyTokens(base: SystemTokens, input: unknown, opts: { replace?: boolean; theme?: string } = {}): TokensResult {
  if (!isObj(input)) return bad("body", "Send the design system as a JSON object.");
  const b = input;
  const out: SystemTokens = {
    ...base,
    fonts: { ...base.fonts },
    themes: base.themes.map((t) => ({ ...t })),
    colors: base.colors.map((t) => ({ ...t, value: { ...t.value } })),
    roles: { ...base.roles },
    type: base.type.map((t) => ({ ...t })),
    spacing: base.spacing.map((t) => ({ ...t })),
    radii: base.radii.map((t) => ({ ...t })),
    shadows: base.shadows.map((t) => ({ ...t })),
  };

  if (b.themes !== undefined) {
    const themes = checkThemes(b.themes);
    if ("ok" in themes) return themes;
    // Colours keep their values for themes that stay; a new theme starts from the first one's.
    out.themes = themes;
    for (const c of out.colors) {
      const next: Record<string, string> = {};
      for (const t of themes) next[t.id] = c.value[t.id] ?? c.value[base.themes[0]?.id ?? ""] ?? Object.values(c.value)[0] ?? "#000000";
      c.value = next;
    }
  }
  if (b.colors !== undefined && Array.isArray(b.colors)) {
    const colors = checkColors(b.colors, out.themes);
    if ("ok" in colors) return colors;
    out.colors = colors;
  } else if (b.colors !== undefined && !isObj(b.colors)) return bad("colors", "colors must be a list of colour tokens.");
  if (b.type !== undefined || b.type_styles !== undefined) {
    const type = checkType(b.type ?? b.type_styles);
    if ("ok" in type) return type;
    out.type = type;
  }
  if (b.spacing !== undefined) {
    const s = checkScale("spacing", b.spacing, 400);
    if ("ok" in s) return s;
    out.spacing = s;
  }
  if (b.radii !== undefined) {
    const s = checkScale("radii", b.radii, 999);
    if ("ok" in s) return s;
    out.radii = s;
  }
  if (b.shadows !== undefined) {
    const s = checkShadows(b.shadows);
    if ("ok" in s) return s;
    out.shadows = s;
  }
  if (b.roles !== undefined) {
    if (!isObj(b.roles)) return bad("roles", 'roles must be an object like {"primary": "brand-500", "background": "bg"}.');
    for (const k of ROLE_KEYS) {
      const v = b.roles[k];
      if (v === undefined) continue;
      if (v === null) { out.roles[k] = null; continue; }
      const n = tokenName(v);
      if (n === null || !out.colors.some((c) => c.name === n)) return bad("roles", `roles.${k} must name one of the system's colours.`);
      out.roles[k] = n;
    }
  }
  if (isObj(b.fonts) && b.fonts.mono !== undefined) {
    const mono = fontName(b.fonts.mono);
    if (mono === null) return bad("mono_font", "mono font must be one of aired's fonts.");
    out.fonts.mono = mono;
  }
  if (b.mono_font !== undefined) {
    const mono = fontName(b.mono_font);
    if (mono === null) return bad("mono_font", "mono font must be one of aired's fonts.");
    out.fonts.mono = mono;
  }

  // The brand kit's flat fields, through the brand kit's own checks.
  if (LEGACY_KEYS.some((k) => b[k] !== undefined)) {
    const theme = opts.theme !== undefined ? out.themes.find((t) => t.id === opts.theme) : out.themes[0];
    if (theme === undefined) return bad("theme", `There's no theme called ${String(opts.theme)}; this system has ${out.themes.map((t) => t.id).join(", ")}.`);
    const current = settingsFor(out, theme.id);
    const legacy: Record<string, unknown> = { ...b };
    // `colors` here may be a v2 list (handled above) or the brand kit's object.
    if (Array.isArray(legacy.colors)) delete legacy.colors;
    if (opts.replace) delete legacy.colors;
    const m = mergeSettings(current, legacy);
    if (!m.ok) return m;
    out.name = m.settings.name;
    out.footer = m.settings.footer;
    out.radius = m.settings.radius;
    out.density = m.settings.density;
    // Type styles that used the old heading or body font follow the new one.
    const headingStyle = (n: string) => /^(h[1-6]|display|title|heading.*)$/.test(n);
    for (const st of out.type) {
      if (headingStyle(st.name) && st.family === out.fonts.heading && m.settings.fonts.heading !== out.fonts.heading) st.family = m.settings.fonts.heading;
      else if (!headingStyle(st.name) && st.family === out.fonts.body && m.settings.fonts.body !== out.fonts.body) st.family = m.settings.fonts.body;
    }
    out.fonts.heading = m.settings.fonts.heading;
    out.fonts.body = m.settings.fonts.body;
    if (!opts.replace) {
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
      }
    }
  }

  // Roles that point at a colour that's gone fall back to a colour of that name, else none.
  for (const k of ROLE_KEYS) {
    const r = out.roles[k];
    if (r !== null && !out.colors.some((c) => c.name === r)) out.roles[k] = out.colors.some((c) => c.name === k) ? k : null;
  }
  return { ok: true, tokens: out, warnings: contrastWarnings(out) };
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

/** A colour token's value in a theme (or the first theme), or null. */
export function colorIn(t: SystemTokens, name: string | null, themeId: string): string | null {
  if (name === null) return null;
  const tok = t.colors.find((c) => c.name === name);
  return tok === undefined ? null : (tok.value[themeId] ?? tok.value[t.themes[0]?.id ?? ""] ?? null);
}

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

/**
 * The brand kit settings for one theme of a system: what aired's Markdown
 * renderer (lib/doc-render.ts) and the HTML variables (lib/brand-kit.ts
 * brandVars) draw with. Colours with alpha are laid over the background.
 */
export function settingsFor(t: SystemTokens, themeId?: string): BrandSettings {
  const theme = pickTheme(t, themeId);
  const bg = backgroundOf(t, theme.id);
  const role = (k: (typeof ROLE_KEYS)[number]) => flatten(colorIn(t, t.roles[k], theme.id) ?? ROLE_FALLBACK[k], bg);
  const chart = t.colors
    .filter((c) => /^chart-[1-8]$/.test(c.name))
    .sort((a, b) => Number(a.name.slice(6)) - Number(b.name.slice(6)))
    .map((c) => flatten(c.value[theme.id] ?? Object.values(c.value)[0] ?? "#000000", bg))
    .slice(0, BRAND_LIMITS.chartMax);
  return {
    name: t.name,
    colors: { primary: role("primary"), accent: role("accent"), background: bg, text: role("text"), chart },
    fonts: { heading: t.fonts.heading, body: t.fonts.body },
    footer: t.footer,
    radius: Math.min(t.radius, BRAND_LIMITS.radiusMax),
    density: DENSITIES.includes(t.density) ? t.density : "comfortable",
  };
}

/** Every font family the system uses, Google ones capped at DS_LIMITS.googleFamilies (heading and body first). */
export function systemFonts(t: SystemTokens): string[] {
  const all = [t.fonts.heading, t.fonts.body, t.fonts.mono, ...t.type.map((s) => s.family)];
  const out: string[] = [];
  let google = 0;
  for (const f of all) {
    if (out.includes(f)) continue;
    if (FONTS[f] !== undefined) {
      if (google >= DS_LIMITS.googleFamilies) continue;
      google++;
    }
    out.push(f);
  }
  return out;
}

/** The Google Fonts stylesheet for a system: each family at the weights its type styles use (400 and 700 always). */
export function systemFontsHref(t: SystemTokens): string | null {
  const fams = systemFonts(t).filter((f) => FONTS[f] !== undefined);
  if (fams.length === 0) return null;
  const parts = fams.map((f) => {
    // Only 400 and 700 are asked for: every family on the list has them, and Google refuses a weight a family lacks.
    return `family=${f.replace(/ /g, "+")}:wght@400;700`;
  });
  return `https://fonts.googleapis.com/css2?${parts.join("&")}&display=swap`;
}

// --- tokens.css ---------------------------------------------------------------------------

/** One theme's colour variables, and the brand kit's --brand-* for it. */
function themeVars(t: SystemTokens, themeId: string): string {
  const colors = t.colors.map((c) => `--color-${c.name}:${c.value[themeId] ?? Object.values(c.value)[0]}`);
  const s = settingsFor(t, themeId);
  return [...colors, brandVars(s), `color-scheme:${isDark(s.colors.background) ? "dark" : "light"}`].join(";");
}

/** Variables that don't change with the theme: fonts, type, spacing, radius, shadows. */
function sharedVars(t: SystemTokens): string {
  const out: string[] = [
    `--font-heading:${fontStack(t.fonts.heading)}`,
    `--font-body:${fontStack(t.fonts.body)}`,
    `--font-mono:${fontStack(t.fonts.mono)}`,
  ];
  for (const s of t.type) {
    out.push(
      `--text-${s.name}-family:${fontStack(s.family)}`,
      `--text-${s.name}-size:${s.size}px`,
      `--text-${s.name}-weight:${s.weight}`,
      `--text-${s.name}-line-height:${s.lineHeight}`,
      `--text-${s.name}-letter-spacing:${s.letterSpacing}em`,
    );
  }
  for (const s of t.spacing) out.push(`--space-${s.name}:${s.value}px`);
  for (const r of t.radii) out.push(`--radius-${r.name}:${r.value}px`);
  for (const s of t.shadows) out.push(`--shadow-${s.name}:${s.value}`);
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

/**
 * tokens.css: custom properties for every token. The first theme is :root;
 * the first theme of the other scheme (dark when the first is light, or the
 * other way) follows `prefers-color-scheme`; every theme also answers
 * `[data-theme="<id>"]`. Each type style is a `.ds-text-<name>` class.
 * Everything is built from checked values (hex, allow-listed fonts, numbers,
 * names of [a-z0-9-]).
 */
export function tokensCss(t: SystemTokens): string {
  const first = t.themes[0]!;
  const firstDark = isDark(backgroundOf(t, first.id));
  const other = t.themes.find((th) => isDark(backgroundOf(t, th.id)) !== firstDark);
  const lines = [
    `/* ${cssComment(t.name)} — generated by aired from tokens.json */`,
    `:root{${sharedVars(t)};${themeVars(t, first.id)}}`,
  ];
  if (other !== undefined) lines.push(`@media (prefers-color-scheme:${firstDark ? "light" : "dark"}){:root:not([data-theme]){${themeVars(t, other.id)}}}`);
  for (const th of t.themes) lines.push(`[data-theme="${th.id}"]{${themeVars(t, th.id)}}`);
  for (const s of t.type) {
    lines.push(`.ds-text-${s.name}{font-family:var(--text-${s.name}-family);font-size:var(--text-${s.name}-size);font-weight:var(--text-${s.name}-weight);line-height:var(--text-${s.name}-line-height);letter-spacing:var(--text-${s.name}-letter-spacing)}`);
  }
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
  const by = new Map(t.type.map((s) => [s.name, s]));
  const rule = (sel: string, s: TypeStyle | undefined, withSize: boolean) =>
    s === undefined ? "" : `${sel}{font-family:${fontStack(s.family)};font-weight:${s.weight};line-height:${s.lineHeight};letter-spacing:${s.letterSpacing}em${withSize ? `;font-size:${s.size}px` : ""}}`;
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

// --- Contrast -----------------------------------------------------------------------------

export type ContrastCheck = { theme: string; fg: string; bg: string; ratio: number; pass: boolean; min: number };

/**
 * Contrast checks for every theme: text on background, every colour whose
 * name says it's text (text…, fg…, foreground, on-…, muted) on the
 * background, on-primary on primary, and primary on background (3:1 is
 * enough for large text and UI). Alpha is laid over the background first.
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
    for (const c of t.colors) {
      if (!isTextToken(t, c.name) || seen.has(c.name)) continue;
      seen.add(c.name);
      add(c.name, bgName, c.value[th.id] ?? "#000000", bg, 4.5);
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
  }
  return out;
}

/** Whether a colour is meant for text on the page background, by its role or name (text…, fg…, foreground, muted, …-text), so its contrast matters. Not on-… colours (they sit on another colour). */
export function isTextToken(t: SystemTokens, name: string): boolean {
  if (name.startsWith("on-") || name.includes("-on-")) return false;
  return name === t.roles.text || /^(text|fg|foreground|muted)(-|$)/.test(name) || /-(text|fg|foreground)(-\d+)?$/.test(name) || name.includes("text-");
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

/** A component's preview page: the system's fonts and variables in one theme, then the snippet. Served sandboxed (routes/design-systems.ts). */
export function componentPreviewHtml(t: SystemTokens, comp: Component, themeId?: string): string {
  const theme = pickTheme(t, themeId);
  const href = systemFontsHref(t);
  return `<!doctype html><html lang="en" data-theme="${theme.id}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">${
    href !== null ? `<link rel="stylesheet" href="${href}">` : ""
  }<style>${tokensCss(t)}html,body{margin:0;background:var(--color-background,${backgroundOf(t, theme.id)});color:var(--color-text);font-family:var(--font-body)}body{padding:16px;box-sizing:border-box}</style><style>${comp.css}</style></head><body>${comp.html}</body></html>`;
}

// --- tokens.json, as exported --------------------------------------------------------------

/** The tokens as a file: Claude's design-system list shape, plus aired's settings under `aired`. */
export function tokensJson(t: SystemTokens, meta: { slug: string; source?: unknown } = { slug: "" }): Record<string, unknown> {
  return {
    meta: { name: t.name, slug: meta.slug, generator: "aired", themes: t.themes, ...(meta.source !== undefined && meta.source !== null ? { source: meta.source } : {}) },
    colors: t.colors.map((c) => ({ name: c.name, group: c.group, value: c.value, usage: c.usage })),
    type: t.type.map((s) => ({ name: s.name, group: s.group, value: { family: s.family, size: s.size, weight: s.weight, lineHeight: s.lineHeight, letterSpacing: s.letterSpacing }, usage: s.usage })),
    spacing: t.spacing.map((s) => ({ name: s.name, value: `${s.value}px`, usage: s.usage })),
    radius: t.radii.map((s) => ({ name: s.name, value: `${s.value}px`, usage: s.usage })),
    shadow: t.shadows.map((s) => ({ name: s.name, value: s.value, usage: s.usage })),
    fonts: systemFonts(t).map((f) => ({ family: f, source: FONTS[f] !== undefined ? "google" : "system" })),
    aired: { roles: t.roles, fonts: t.fonts, footer: t.footer, radius: t.radius, density: t.density },
  };
}

/**
 * A tokens.json (aired's export above, or Claude's design-system shape with
 * `{name, value, usage}` lists) read back into a change applyTokens takes.
 */
export function changeFromTokensJson(input: unknown): Record<string, unknown> | null {
  if (!isObj(input)) return null;
  const out: Record<string, unknown> = {};
  const meta = isObj(input.meta) ? input.meta : {};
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
