/**
 * Starting a design system from what a brand already has: a stylesheet
 * (tokens.css, any CSS with custom properties), a DESIGN.md or other brand
 * notes in Markdown, a tokens.json (aired's or Claude's design-system
 * shape), or a website's URL. Each gives a draft change for
 * lib/design-system.ts applyTokens (plus a README and maybe a logo); the
 * owner reviews it in the dashboard. Nothing here trusts its input: every
 * value goes through applyTokens' checks afterwards, and every scan is
 * linear (indexOf loops and character walks; the few regexes run on short,
 * capped strings and can't backtrack across each other).
 *
 * The website import fetches through lib/source-net.ts safeFetch (https
 * only, public addresses only, redirects re-checked, byte caps, a
 * deadline), reads the page's own CSS (inline <style> and up to three
 * stylesheets), its fonts and a logo. No browser: what a page draws with
 * script isn't seen.
 */

import { FONTS, checkLogo, fontName, tagAttrs, type LogoCheck } from "./brand-kit.ts";
import { DS_LIMITS, tokenColor, tokenName } from "./design-system.ts";
import { safeFetch, SourceFetchError, type Resolver } from "./source-net.ts";

export const IMPORT_LIMITS = {
  cssBytes: 400 * 1024,
  markdownBytes: 128 * 1024,
  pageBytes: 1024 * 1024,
  stylesheetBytes: 400 * 1024,
  stylesheets: 3,
  logoBytes: 100 * 1024,
  /** A declaration or prelude longer than this is skipped. */
  pieceMax: 2000,
  timeoutMs: 10_000,
} as const;

type Change = Record<string, unknown>;

export type ImportDraft = {
  change: Change;
  readme: string | null;
  logo: Extract<LogoCheck, { ok: true }> | null;
  notes: string[];
  source: Record<string, unknown>;
};

// --- CSS ------------------------------------------------------------------------------

/** CSS with its comments removed, by indexOf (an unclosed comment runs to the end, as in CSS). */
export function stripCssComments(css: string): string {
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

export type CssDecl = { context: string[]; prop: string; value: string };

/**
 * Every declaration in a stylesheet with the preludes it sits in (selectors
 * and at-rules, outermost first). One pass over the characters: `{` opens a
 * block, `}` closes one, `;` ends a declaration. Strings and nested braces
 * inside values aren't understood; they only make a declaration be skipped.
 */
export function cssDeclarations(input: string, maxDecls = 5000): CssDecl[] {
  const css = stripCssComments(input.slice(0, IMPORT_LIMITS.cssBytes));
  const stack: string[] = [];
  const out: CssDecl[] = [];
  let start = 0;
  const piece = (end: number) => (end - start > IMPORT_LIMITS.pieceMax ? "" : css.slice(start, end).trim());
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === "{") {
      stack.push(piece(i).toLowerCase());
      if (stack.length > 32) return out;
      start = i + 1;
    } else if (ch === ";" || ch === "}") {
      const d = piece(i);
      const colon = d.indexOf(":");
      if (stack.length > 0 && colon > 0) {
        out.push({ context: [...stack], prop: d.slice(0, colon).trim().toLowerCase(), value: d.slice(colon + 1).trim() });
        if (out.length >= maxDecls) return out;
      }
      if (ch === "}") stack.pop();
      start = i + 1;
    }
  }
  return out;
}

/** The theme a block belongs to, from its preludes: data-theme="x", .dark / .theme-x, or prefers-color-scheme. Null for the base. */
export function themeOfContext(context: string[]): string | null {
  for (let k = context.length - 1; k >= 0; k--) {
    const p = context[k]!;
    const at = p.indexOf("data-theme");
    if (at !== -1) {
      let j = at + 10;
      while (p[j] === " " || p[j] === "~" || p[j] === "|" || p[j] === "^") j++;
      if (p[j] === "=") {
        j++;
        while (p[j] === " ") j++;
        const q = p[j] === '"' || p[j] === "'" ? p[j++] : "";
        let e = j;
        while (e < p.length && e - j < 30 && /[a-z0-9_-]/.test(p[e]!)) e++;
        const id = tokenName(p.slice(j, e), 24);
        if (id !== null && (q === "" || p[e] === q)) return id;
      }
    }
    if (p.includes("prefers-color-scheme") && p.includes("dark")) return "dark";
    if (p.includes("prefers-color-scheme") && p.includes("light")) return "light";
    if (/(^|[\s,>])\.dark(\b|$)/.test(p.slice(0, 200)) || p.includes("[data-mode=\"dark\"]")) return "dark";
    const th = p.indexOf(".theme-");
    if (th !== -1) {
      let e = th + 7;
      while (e < p.length && e - th < 32 && /[a-z0-9-]/.test(p[e]!)) e++;
      const id = tokenName(p.slice(th + 7, e), 24);
      if (id !== null) return id;
    }
  }
  return null;
}

const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
const hex2 = (n: number) => clamp255(n).toString(16).padStart(2, "0");

/** A CSS colour as hex: #hex, rgb()/rgba() or hsl()/hsla() with plain numbers, a few names. Null otherwise. */
export function cssColor(input: string): string | null {
  const v = input.trim().toLowerCase();
  if (v.length > 80) return null;
  if (v.startsWith("#")) return tokenColor(v);
  if (v === "white") return "#ffffff";
  if (v === "black") return "#000000";
  const fn = v.startsWith("rgb") ? "rgb" : v.startsWith("hsl") ? "hsl" : null;
  if (fn === null) return null;
  const open = v.indexOf("(");
  const close = v.indexOf(")");
  if (open === -1 || close !== v.length - 1) return null;
  const parts = v.slice(open + 1, close).split(/[\s,/]+/).filter((p) => p !== "");
  if (parts.length < 3 || parts.length > 4) return null;
  const num = (p: string) => {
    const pct = p.endsWith("%");
    const deg = p.endsWith("deg");
    const n = Number.parseFloat(pct ? p.slice(0, -1) : deg ? p.slice(0, -3) : p);
    return Number.isFinite(n) && /^-?\d*\.?\d+(%|deg)?$/.test(p) ? { n, pct } : null;
  };
  const ns = parts.map(num);
  if (ns.some((n) => n === null)) return null;
  const [a, b, c, d] = ns as Array<{ n: number; pct: boolean }>;
  const alpha = d === undefined ? 1 : d.pct ? d.n / 100 : d.n;
  let r: number, g: number, bl: number;
  if (fn === "rgb") {
    const ch = (x: { n: number; pct: boolean }) => (x.pct ? (x.n * 255) / 100 : x.n);
    [r, g, bl] = [ch(a!), ch(b!), ch(c!)];
  } else {
    const h = (((a!.n % 360) + 360) % 360) / 360;
    const s = b!.n / 100;
    const l = c!.n / 100;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const conv = (t: number) => {
      const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
      if (x < 1 / 6) return p + (q - p) * 6 * x;
      if (x < 1 / 2) return q;
      if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
      return p;
    };
    [r, g, bl] = [conv(h + 1 / 3) * 255, conv(h) * 255, conv(h - 1 / 3) * 255];
  }
  const a8 = Math.max(0, Math.min(1, alpha));
  return tokenColor(`#${hex2(r)}${hex2(g)}${hex2(bl)}${a8 < 1 ? hex2(a8 * 255) : ""}`);
}

/** The largest px number in a value ("16px", "1.25rem", "clamp(32px, 4vw, 44px)"), or null. */
export function cssPx(value: string): number | null {
  const v = value.trim().toLowerCase();
  if (v.length > 120) return null;
  let best: number | null = null;
  for (const word of v.split(/[\s,()]+/)) {
    let n: number | null = null;
    if (/^-?\d*\.?\d+px$/.test(word)) n = Number.parseFloat(word);
    else if (/^-?\d*\.?\d+rem$/.test(word)) n = Number.parseFloat(word) * 16;
    else if (word === "0") n = 0;
    if (n !== null && Number.isFinite(n)) best = best === null ? n : Math.max(best, n);
  }
  return best;
}

/** The first allow-listed family in a font-family value, or null. */
export function cssFamily(value: string): string | null {
  for (const part of value.slice(0, 300).split(",")) {
    const f = fontName(part.trim().replace(/^['"]|['"]$/g, ""));
    if (f !== null && FONTS[f] !== undefined) return f;
  }
  return null;
}

/** Resolve var(--x) and var(--x, fallback) in a value from a lookup, a few levels deep. */
function resolveVars(value: string, lookup: (name: string) => string | undefined): string {
  let v = value;
  for (let depth = 0; depth < 4 && v.includes("var("); depth++) {
    let out = "";
    let i = 0;
    for (;;) {
      const at = v.indexOf("var(", i);
      if (at === -1) { out += v.slice(i); break; }
      const close = v.indexOf(")", at);
      if (close === -1) { out += v.slice(i); break; }
      const inner = v.slice(at + 4, close);
      const comma = inner.indexOf(",");
      const name = (comma === -1 ? inner : inner.slice(0, comma)).trim().replace(/^--/, "");
      const fallback = comma === -1 ? "" : inner.slice(comma + 1).trim();
      out += v.slice(i, at) + (lookup(name) ?? fallback);
      i = close + 1;
    }
    v = out.slice(0, 400);
  }
  return v;
}

const ROLE_HINTS: Record<"background" | "text" | "primary" | "accent", string[]> = {
  background: ["bg", "background", "page", "canvas", "base", "surface"],
  text: ["text-1", "text-primary", "text", "fg", "foreground", "body", "ink", "content"],
  primary: ["primary", "brand", "accent", "mark", "action", "link"],
  accent: ["accent", "mark", "secondary", "highlight", "ring", "brand-2"],
};

/** Tailwind-style palette steps (blue-500, color-pink-500) and framework internals (tw-…): never a role. */
const PALETTE = /^(color-)?(slate|gray|grey|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|black|white)(-\d+)?$/;

/**
 * The colour token a role most likely is, by name: one that is a hint or
 * ends in -hint first, then one with the hint as a whole part of its name
 * (split on dashes, so "pink" never counts as "ink").
 */
function guessRole(names: string[], role: keyof typeof ROLE_HINTS, taken: Set<string>): string | null {
  const hints = ROLE_HINTS[role];
  const bad = (n: string) => taken.has(n) || n.startsWith("tw-") || PALETTE.test(n) || /hover|active|pressed|disabled|muted|subtle|on-|-on|border|hairline|shadow|glow|tint|overlay|offset|2$|3$/.test(n);
  for (const h of hints) {
    const exact = names.find((n) => !bad(n) && (n === h || n.endsWith(`-${h}`)));
    if (exact !== undefined) return exact;
  }
  for (const h of hints) {
    const parts = h.split("-");
    const loose = names.find((n) => {
      if (bad(n)) return false;
      const segs = n.split("-");
      for (let i = 0; i + parts.length <= segs.length; i++) if (parts.every((p, j) => segs[i + j] === p)) return true;
      return false;
    });
    if (loose !== undefined) return loose;
  }
  return null;
}

const groupOf = (name: string): string =>
  /text|fg|foreground|ink/.test(name) ? "Text" : /bg|background|surface|canvas|sidebar|popover|code/.test(name) ? "Surfaces" : /border|line|hairline|divider|ring/.test(name) ? "Lines" : /ok|success|warn|danger|error|info/.test(name) ? "States" : /chart|series|data/.test(name) ? "Charts" : "Brand";

/**
 * A stylesheet's custom properties as a draft change: colours (one value per
 * theme, themes from data-theme / .dark / prefers-color-scheme blocks),
 * spacing, radius and shadow tokens, type sizes as type styles, and fonts.
 * Roles are guessed from token names.
 */
export function importCss(css: string): { change: Change; notes: string[] } {
  const decls = cssDeclarations(css);
  const notes: string[] = [];
  // The base theme's id: its color-scheme, else light.
  let baseScheme: string | null = null;
  const byTheme = new Map<string | null, Map<string, string>>();
  for (const d of decls) {
    const theme = themeOfContext(d.context);
    if (theme === null && d.prop === "color-scheme" && baseScheme === null) baseScheme = d.value.toLowerCase().includes("dark") ? "dark" : "light";
    if (!d.prop.startsWith("--")) continue;
    const name = tokenName(d.prop.slice(2));
    if (name === null) continue;
    let m = byTheme.get(theme);
    if (m === undefined) { m = new Map(); byTheme.set(theme, m); }
    if (!m.has(name)) m.set(name, d.value.slice(0, 400));
  }
  const baseId = baseScheme ?? "light";
  const base = byTheme.get(null) ?? new Map<string, string>();
  const otherIds = [...byTheme.keys()].filter((k): k is string => k !== null && k !== baseId).slice(0, DS_LIMITS.themes - 1);
  const themes = [baseId, ...otherIds];
  const lookupIn = (theme: string) => (name: string) => (theme === baseId ? undefined : byTheme.get(theme)?.get(name)) ?? base.get(name) ?? byTheme.get(baseId)?.get(name);
  const baseLookup = lookupIn(baseId);

  const colors: Array<{ name: string; group: string; value: Record<string, string>; usage: string }> = [];
  const spacing: Array<{ name: string; value: number; usage: string }> = [];
  const radii: Array<{ name: string; value: number; usage: string }> = [];
  const shadows: Array<{ name: string; value: string; usage: string }> = [];
  const type: Array<Record<string, unknown>> = [];
  let sans: string | null = null;
  let mono: string | null = null;
  let heading: string | null = null;
  const allNames = new Set<string>([...base.keys(), ...(byTheme.get(baseId)?.keys() ?? [])]);
  for (const t of otherIds) for (const k of byTheme.get(t)!.keys()) allNames.add(k);

  for (const name of allNames) {
    const raw = resolveVars(baseLookup(name) ?? byTheme.get(otherIds[0] ?? "")?.get(name) ?? "", baseLookup);
    const hex = cssColor(raw);
    if (hex !== null) {
      if (colors.length >= DS_LIMITS.colors) continue;
      const value: Record<string, string> = {};
      for (const th of themes) value[th] = cssColor(resolveVars(lookupIn(th)(name) ?? raw, lookupIn(th))) ?? hex;
      colors.push({ name, group: groupOf(name), value, usage: "" });
      continue;
    }
    if (/font/.test(name) && raw.includes(",")) {
      const fam = cssFamily(raw);
      if (fam !== null) {
        if (/mono|code/.test(name)) mono ??= fam;
        else if (/head|display|title/.test(name)) heading ??= fam;
        else sans ??= fam;
      }
      continue;
    }
    if (/shadow|elevation/.test(name)) {
      const v = shadowFromCss(raw);
      if (v !== null && shadows.length < DS_LIMITS.scale) shadows.push({ name, value: v, usage: "" });
      continue;
    }
    const px = cssPx(raw);
    if (px === null) continue;
    if (/radius|rounded|corner/.test(name)) { if (radii.length < DS_LIMITS.scale && px <= 999) radii.push({ name, value: px, usage: "" }); continue; }
    if (/space|spacing|gap|gutter|pad|margin|size-\d/.test(name)) { if (spacing.length < DS_LIMITS.scale && px <= 400) spacing.push({ name, value: px, usage: "" }); continue; }
    if (/(^|-)(text|font-size|fs|type)(-|$)/.test(name) && px >= 8 && px <= 160 && type.length < DS_LIMITS.typeStyles) {
      type.push({ name, group: "Sizes", family: sans ?? "Inter", size: px, weight: px >= 24 ? 600 : 400, lineHeight: px >= 24 ? 1.2 : 1.5, letterSpacing: 0, usage: "" });
    }
  }
  // Type styles take the sans family found anywhere in the file.
  for (const t of type) if (sans !== null) t.family = sans;

  const change: Change = {};
  if (colors.length > 0) {
    change.themes = themes.map((id) => ({ id, name: id.slice(0, 1).toUpperCase() + id.slice(1) }));
    change.colors = colors;
    const names = colors.map((c) => c.name);
    const taken = new Set<string>();
    const roles: Record<string, string> = {};
    for (const role of ["background", "text", "primary", "accent"] as const) {
      const n = guessRole(names, role, taken);
      if (n !== null) { roles[role] = n; taken.add(n); }
    }
    change.roles = roles;
  } else notes.push("No colours found in the CSS (custom properties like --primary: #4f46e5).");
  if (spacing.length > 0) change.spacing = spacing;
  if (radii.length > 0) change.radii = radii;
  if (shadows.length > 0) change.shadows = shadows;
  if (type.length > 0) change.type = type;
  if (sans !== null || heading !== null || mono !== null) {
    change.fonts = { heading: heading ?? sans ?? "Inter", body: sans ?? heading ?? "Inter", ...(mono !== null ? { mono } : {}) };
  }
  return { change, notes };
}

/** A CSS box-shadow with var()s resolved and rgb()/hsl() colours turned to hex, in the form parseShadow takes; null if it can't be. */
function shadowFromCss(value: string): string | null {
  const v = value.trim().toLowerCase();
  if (v.length > 300 || v.includes("url(")) return null;
  // Replace each rgb()/hsl() call with hex, by indexOf.
  let out = "";
  let i = 0;
  for (;;) {
    let at = -1;
    for (const fn of ["rgba(", "rgb(", "hsla(", "hsl("]) {
      const k = v.indexOf(fn, i);
      if (k !== -1 && (at === -1 || k < at)) at = k;
    }
    if (at === -1) { out += v.slice(i); break; }
    const close = v.indexOf(")", at);
    if (close === -1) return null;
    const hex = cssColor(v.slice(at, close + 1));
    if (hex === null) return null;
    out += v.slice(i, at) + hex;
    i = close + 1;
  }
  return out.trim();
}

// --- Markdown -------------------------------------------------------------------------

/**
 * A DESIGN.md (or any brand notes in Markdown) as a draft: the text becomes
 * the README; ```css blocks are read as CSS; and lines that name a colour
 * ("Primary: #4f46e5", "| Background | `#0a0a0b` |", "bg: '#0a0a0b'") become
 * colour tokens when the CSS gave none.
 */
export function importMarkdown(md: string): { change: Change; readme: string; notes: string[] } {
  const text = md.slice(0, IMPORT_LIMITS.markdownBytes).replace(/\r\n?/g, "\n");
  // Fenced css blocks, by indexOf.
  let css = "";
  for (let i = text.indexOf("```"); i !== -1; ) {
    const lineEnd = text.indexOf("\n", i);
    if (lineEnd === -1) break;
    const lang = text.slice(i + 3, lineEnd).trim().toLowerCase();
    const close = text.indexOf("\n```", lineEnd);
    if (close === -1) break;
    if (lang === "css" || lang === "scss") css += text.slice(lineEnd + 1, close) + "\n";
    i = text.indexOf("```", close + 4);
  }
  const fromCss = importCss(css);
  const change = fromCss.change;
  const notes: string[] = [];
  if (change.colors === undefined) {
    const colors = looseColors(text);
    if (colors.length > 0) {
      change.colors = colors.map((c) => ({ name: c.name, group: groupOf(c.name), value: c.hex, usage: "" }));
      const names = colors.map((c) => c.name);
      const taken = new Set<string>();
      const roles: Record<string, string> = {};
      for (const role of ["background", "text", "primary", "accent"] as const) {
        const n = guessRole(names, role, taken);
        if (n !== null) { roles[role] = n; taken.add(n); }
      }
      change.roles = roles;
    } else notes.push("No colours found: add them on the Colors tab.");
  }
  if (change.fonts === undefined) {
    const fam = firstFamilyIn(text);
    if (fam !== null) change.fonts = { heading: fam, body: fam };
  }
  return { change, readme: text, notes: [...notes, ...fromCss.notes.filter(() => change.colors === undefined)] };
}

/** Colours named on their own line in prose, tables or code: the label is the words before the hex. */
export function looseColors(text: string): Array<{ name: string; hex: string }> {
  const out: Array<{ name: string; hex: string }> = [];
  let lineStart = 0;
  for (let n = 0; n < 4000 && lineStart < text.length; n++) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    lineStart = lineEnd + 1;
    if (line.length > 300) continue;
    const at = line.indexOf("#");
    if (at <= 0) continue;
    let e = at + 1;
    while (e < line.length && e - at <= 9 && /[0-9a-fA-F]/.test(line[e]!)) e++;
    if (e < line.length && /[0-9a-zA-Z_]/.test(line[e]!)) continue;
    const hex = tokenColor(line.slice(at, e));
    if (hex === null) continue;
    let label = line.slice(0, at).replace(/[`*'"]/g, " ");
    const pipe = label.split("|").map((p) => p.trim()).filter((p) => p !== "");
    label = (pipe.length > 0 ? pipe[pipe.length > 1 && /^[(:=,-]*$/.test(pipe[pipe.length - 1]!) ? pipe.length - 2 : pipe.length - 1]! : "").replace(/^[-+>\s]+/, "").replace(/[:=(,\s-]+$/, "");
    const words = label.split(/\s+/).filter((w) => w !== "").slice(-3).join(" ");
    const name = tokenName(words);
    if (name === null || /^\d/.test(name) || out.some((o) => o.name === name)) continue;
    out.push({ name, hex });
    if (out.length >= 60) break;
  }
  return out;
}

/** The first allow-listed font family a text names. */
function firstFamilyIn(text: string): string | null {
  const lower = text.slice(0, 32 * 1024).toLowerCase();
  let best: { at: number; name: string } | null = null;
  for (const name of Object.keys(FONTS)) {
    const at = lower.indexOf(name.toLowerCase());
    if (at !== -1 && (best === null || at < best.at)) best = { at, name };
  }
  return best?.name ?? null;
}

// --- tokens.json ----------------------------------------------------------------------

export { changeFromTokensJson } from "./design-system.ts";

// --- A website -------------------------------------------------------------------------

export type UrlImportDeps = { fetcher?: typeof fetch; resolve: Resolver; ownHosts: readonly string[]; now?: () => number };

/** One tag's attributes, by indexOf from `<name`; at most `max` tags in the first `limit` characters. */
export function tagsIn(html: string, name: string, max = 200, limit = IMPORT_LIMITS.pageBytes): Array<{ attrs: Map<string, string>; end: number }> {
  const lower = html.slice(0, limit).toLowerCase();
  const out: Array<{ attrs: Map<string, string>; end: number }> = [];
  const open = `<${name}`;
  for (let i = lower.indexOf(open); i !== -1 && out.length < max; ) {
    const next = lower[i + open.length];
    if (next !== " " && next !== ">" && next !== "\n" && next !== "\t" && next !== "\r" && next !== "/") {
      i = lower.indexOf(open, i + open.length);
      continue;
    }
    const end = lower.indexOf(">", i);
    if (end === -1) break;
    // The next search starts after this tag's end, long or not, so each character is scanned once.
    if (end - i <= 2048) out.push({ attrs: tagAttrs(html.slice(i + open.length, end)), end: end + 1 });
    i = lower.indexOf(open, end + 1);
  }
  return out;
}

/** The text of every <style> element, by indexOf, capped. */
function inlineStyles(html: string): string {
  const lower = html.slice(0, IMPORT_LIMITS.pageBytes).toLowerCase();
  let css = "";
  for (let i = lower.indexOf("<style"); i !== -1 && css.length < IMPORT_LIMITS.cssBytes; i = lower.indexOf("<style", i + 6)) {
    const start = lower.indexOf(">", i);
    if (start === -1) break;
    const end = lower.indexOf("</style", start);
    if (end === -1) break;
    css += html.slice(start + 1, end) + "\n";
    i = end;
  }
  return css.slice(0, IMPORT_LIMITS.cssBytes);
}

/** A page's <title>, as plain text. */
function pageTitle(html: string): string | null {
  const lower = html.slice(0, 64 * 1024).toLowerCase();
  const i = lower.indexOf("<title");
  if (i === -1) return null;
  const s = lower.indexOf(">", i);
  const e = lower.indexOf("</title", s);
  if (s === -1 || e === -1 || e - s > 400) return null;
  return decodeBasic(html.slice(s + 1, e)).replace(/\s+/g, " ").trim() || null;
}

const decodeBasic = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");

/** A value's words split on spaces outside parentheses ("1px solid rgb(0, 0, 0)" → 3 words), one pass. */
function topLevelWords(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of v) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === " " || ch === "\t" || ch === "\n")) {
      if (cur !== "") out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur !== "") out.push(cur);
  return out;
}

/** Colours a stylesheet uses most, when it has no custom properties: by property kind, counted. */
function usedColors(css: string): { background: string[]; text: string[]; saturated: string[] } {
  const bg = new Map<string, number>();
  const fg = new Map<string, number>();
  const all = new Map<string, number>();
  for (const d of cssDeclarations(css, 20000)) {
    if (d.prop.startsWith("--")) continue;
    const isBg = d.prop === "background" || d.prop === "background-color";
    const isFg = d.prop === "color";
    if (!isBg && !isFg && d.prop !== "border-color" && d.prop !== "fill" && d.prop !== "border") continue;
    for (const word of topLevelWords(d.value.slice(0, 200))) {
      const hex = cssColor(word);
      if (hex === null || hex.length === 9) continue;
      const m = isBg ? bg : isFg ? fg : all;
      m.set(hex, (m.get(hex) ?? 0) + 1);
      all.set(hex, (all.get(hex) ?? 0) + 1);
    }
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h);
  const sat = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const s = max === min ? 0 : l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
    return s >= 0.35 && l >= 0.18 && l <= 0.82;
  };
  return { background: top(bg), text: top(fg), saturated: top(all).filter(sat) };
}

/** A logo candidate's URL from a page: an SVG icon, an <img> called logo, an apple-touch-icon, then any icon. */
function logoCandidates(html: string, base: URL): string[] {
  const out: string[] = [];
  const push = (href: string | undefined) => {
    if (href === undefined || href === "" || href.length > 2000 || href.startsWith("data:")) return;
    try {
      const u = new URL(href, base);
      if (u.protocol === "https:" && !out.includes(u.toString())) out.push(u.toString());
    } catch {
      /* not a URL */
    }
  };
  const links = tagsIn(html, "link", 200);
  for (const l of links) if ((l.attrs.get("rel") ?? "").includes("icon") && (l.attrs.get("type") ?? "").includes("svg")) push(l.attrs.get("href"));
  for (const img of tagsIn(html, "img", 300)) {
    const hay = `${img.attrs.get("class") ?? ""} ${img.attrs.get("id") ?? ""} ${img.attrs.get("alt") ?? ""} ${img.attrs.get("src") ?? ""}`.toLowerCase();
    if (hay.includes("logo")) { push(img.attrs.get("src")); break; }
  }
  for (const l of links) if ((l.attrs.get("rel") ?? "").includes("apple-touch-icon")) push(l.attrs.get("href"));
  for (const l of links) if ((l.attrs.get("rel") ?? "").split(/\s+/).includes("icon")) push(l.attrs.get("href"));
  return out.slice(0, 4);
}

/**
 * A website as a draft design system: its CSS custom properties (or, when
 * it has none, the colours its CSS uses most), its fonts (font-family
 * declarations and Google Fonts links, kept only when on aired's list), its
 * theme-color, and a logo (checked like any upload). Throws
 * SourceFetchError when the page itself can't be fetched; a stylesheet or
 * logo that can't be is noted and skipped.
 */
export async function importUrl(rawUrl: string, deps: UrlImportDeps): Promise<ImportDraft> {
  const now = deps.now ?? Date.now;
  const deadline = now() + IMPORT_LIMITS.timeoutMs;
  const opts = (maxBytes: number) => ({ deadline, maxBytes, ownHosts: deps.ownHosts, resolve: deps.resolve, ...(deps.fetcher !== undefined ? { fetcher: deps.fetcher } : {}) });
  /**
   * Pages and stylesheets are read up to `keep` characters and then cut off,
   * not refused: a big site's first megabyte holds its <head> and the start of
   * its CSS, which is where its custom properties live. The byte cap
   * (`hard`) still stops a body that never ends.
   */
  const firstPart = (keep: number, hard: number) => {
    let seen = 0;
    return { ...opts(hard), stopWhen: (chunk: string) => (seen += chunk.length) >= keep };
  };
  const headers = { Accept: "text/html,text/css;q=0.9,*/*;q=0.5", "User-Agent": "aired-design-import/1" };
  const page = await safeFetch(rawUrl, { method: "GET", headers }, firstPart(IMPORT_LIMITS.pageBytes, IMPORT_LIMITS.pageBytes * 3));
  const base = new URL(page.url);
  const html = page.text.slice(0, IMPORT_LIMITS.pageBytes);
  const notes: string[] = [];

  let css = inlineStyles(html);
  const families: string[] = [];
  let sheets = 0;
  for (const l of tagsIn(html, "link", 200)) {
    const rel = (l.attrs.get("rel") ?? "").toLowerCase();
    const href = l.attrs.get("href") ?? "";
    if (!rel.split(/\s+/).includes("stylesheet") || href === "" || href.length > 2000) continue;
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if (u.hostname === "fonts.googleapis.com") {
      for (const fam of u.searchParams.getAll("family")) {
        const f = fontName(fam.split(":")[0]!.replace(/\+/g, " "));
        if (f !== null && FONTS[f] !== undefined && !families.includes(f)) families.push(f);
      }
      continue;
    }
    if (sheets >= IMPORT_LIMITS.stylesheets || u.protocol !== "https:") continue;
    sheets++;
    try {
      const r = await safeFetch(u.toString(), { method: "GET", headers }, firstPart(IMPORT_LIMITS.stylesheetBytes, IMPORT_LIMITS.stylesheetBytes * 5));
      css += "\n" + r.text.slice(0, IMPORT_LIMITS.stylesheetBytes);
    } catch (err) {
      notes.push(`Skipped a stylesheet on ${u.hostname.slice(0, 80)}: ${(err instanceof Error ? err.message : "couldn't fetch it").replace(/\.+$/, "")}.`);
    }
    if (css.length > IMPORT_LIMITS.cssBytes) break;
  }

  const fromCss = importCss(css);
  const change = fromCss.change;
  // No custom properties: the colours the CSS uses most.
  if (change.colors === undefined) {
    const used = usedColors(css);
    const themeColor = tagsIn(html, "meta", 200).find((m) => m.attrs.get("name") === "theme-color")?.attrs.get("content");
    const tc = themeColor !== undefined ? cssColor(themeColor) : null;
    const pick: Array<[string, string | undefined]> = [
      ["background", used.background[0] ?? "#ffffff"],
      ["text", used.text[0] ?? "#111113"],
      ["primary", tc ?? used.saturated[0]],
      ["accent", used.saturated.find((h) => h !== (tc ?? used.saturated[0]))],
    ];
    const colors = pick.filter((p): p is [string, string] => p[1] !== undefined).map(([name, hex]) => ({ name, group: groupOf(name), value: hex, usage: "" }));
    used.saturated.filter((h) => !colors.some((c) => c.value === h)).slice(0, 4).forEach((hex, i) => colors.push({ name: `brand-${i + 1}`, group: "Brand", value: hex, usage: "" }));
    change.colors = colors;
    change.roles = { background: "background", text: "text", ...(colors.some((c) => c.name === "primary") ? { primary: "primary" } : {}), ...(colors.some((c) => c.name === "accent") ? { accent: "accent" } : {}) };
  }
  // Fonts: the CSS's own families, else the Google Fonts it links.
  const cssFams: string[] = [];
  for (const d of cssDeclarations(css, 20000)) {
    if (d.prop !== "font-family" && d.prop !== "font") continue;
    const f = cssFamily(d.value);
    if (f !== null && !cssFams.includes(f)) cssFams.push(f);
    if (cssFams.length >= 3) break;
  }
  const fams = [...cssFams, ...families.filter((f) => !cssFams.includes(f))];
  if (change.fonts === undefined && fams.length > 0) change.fonts = { heading: fams[0], body: fams.find((f) => FONTS[f] !== "mono") ?? fams[0] };
  if (fams.length === 0) notes.push("No font from aired's list found; Inter is the starting point.");

  // A logo, checked like any upload.
  let logo: ImportDraft["logo"] = null;
  for (const href of logoCandidates(html, base)) {
    try {
      const r = await safeFetch(href, { method: "GET", headers: { Accept: "image/svg+xml,image/png,image/webp,image/jpeg;q=0.9" } }, opts(IMPORT_LIMITS.logoBytes));
      const bytes = r.raw ?? new TextEncoder().encode(r.text);
      const checked = checkLogo(bytes);
      if (checked.ok) { logo = checked; break; }
    } catch {
      /* try the next one */
    }
  }
  if (logo === null) notes.push("No usable logo found (an SVG or PNG up to 100 KB); upload one.");

  const title = pageTitle(html);
  const description = tagsIn(html, "meta", 200).find((m) => m.attrs.get("name") === "description")?.attrs.get("content");
  const name = (title ?? base.hostname).split(/\s[|–—-]\s/)[0]!.slice(0, 60);
  change.name = name;
  const readme = [
    `# ${name.replace(/[#*_`[\]<>]/g, "")}`,
    "",
    `A starting draft imported from ${base.origin} on ${new Date(now()).toISOString().slice(0, 10)}. Check the colours, fonts and logo, then write how the brand speaks and what to avoid.`,
    ...(description !== undefined && description.trim() !== "" ? ["", `> ${decodeBasic(description).replace(/[\r\n<>]+/g, " ").slice(0, 300)}`] : []),
    "",
    "## Voice",
    "",
    "(How should decks and docs sound? Who are they for?)",
    "",
    "## Do and don't",
    "",
    "- Do use the logo once per page or slide.",
  ].join("\n");
  return { change, readme, logo, notes: [...fromCss.notes.filter(() => false), ...notes], source: { kind: "url", url: base.origin + base.pathname, imported_at: new Date(now()).toISOString() } };
}

export { SourceFetchError };
