/**
 * A design system's brand book page (GET /ds/:key, routes/design-systems.ts),
 * laid out like Claude's design-system viewer: Overview (a cover and the
 * README), Colors (a table per theme with swatches and contrast badges),
 * Typography, Spacing, Corner radius, Shadows, Components (live previews),
 * Assets and Files.
 *
 * The page runs no script of the owner's. It may run aired's own scripts,
 * each allowed by one nonce made for the response (bookCsp): the people
 * script (/ds/assets/book.js: search, comments, Ask your AI; with `people`
 * set) and, when there are live previews, a small inline script that sizes
 * those frames and copies usage snippets. Without either, no script at all
 * (BOOK_CSP). It reads fully either way. Everything the owner
 * wrote is escaped; the README goes through aired's Markdown renderer with
 * raw HTML off; colours, sizes and fonts come from checked tokens. Snippet
 * previews are separate documents in `<iframe sandbox="">` frames (no
 * script, no same-origin, no forms, no popups), each served with its own
 * sandboxing CSP. Live component previews run React in
 * `<iframe sandbox="allow-scripts">` frames (still no same-origin, forms or
 * popups) under their own strict CSP (routes/design-components.ts). Editing
 * happens in the dashboard; this page is read-only, for the
 * owner (by the system's id, signed in) or anyone with the share link.
 */

import { escapeHtml, renderMarkdown } from "./doc-render.ts";
import { categoryOf, encodePath, groupsInOrder, labelOf, sectionLabel, uploadedFamilies, type AssetGroup, type DsFile } from "./ds-files.ts";
import { contrast as contrastHex, isDark, onColor, type LogoRef } from "./brand-kit.ts";
import { autoCoverHtml, COVER_CSS } from "./design-cover.ts";
import { icon, iconTemplate, type IconName } from "./book-icons.ts";
import {
  backgroundOf,
  colorGroups,
  colorIn,
  contrastReport,
  extraTitle,
  familyStackOf,
  flatten,
  isTextToken,
  isThemedMap,
  lengthCss,
  lengthPx,
  lineHeightCss,
  pickTheme,
  swatchContrast,
  systemFontsHrefs,
  valueIn,
  weightCss,
  type Component,
  type ExtraFamily,
  type Length,
  type SystemTokens,
  type Themed,
} from "./design-system.ts";
import { isPipeline, type Editing, type LastChange } from "./ds-versions.ts";
import { commentsSection, headerExtras, navComments, PEOPLE_CSS, scriptTags, searchBox, searchIndex, type BookPeople } from "./design-book-people.ts";


export type BookInput = {
  key: string;
  slug: string;
  tokens: SystemTokens;
  readme: string | null;
  components: Component[];
  logo: { light: LogoRef | null; dark: LogoRef | null };
  systemId: string;
  isDefault: boolean;
  owner: boolean;
  share: "private" | "people" | "link";
  theme?: string | null;
  updatedAt: number;
  /** History (lib/ds-versions.ts): who changed it last, how and why. */
  lastChange?: LastChange | null;
  /** "code": kept in a repository; the book says "Synced from code". */
  editing?: Editing;
  /** An earlier version shown read-only (?v=<n>, the owner only). */
  version?: { n: number; at: number; by: string | null; via: string | null; note?: string | null } | null;
  /** The system's file store (lib/ds-files.ts): cover, extra sections, asset groups, fonts, and the Files list. */
  store?: BookStore;
  /** Live components (routes/design-components.ts bookLive), or null/absent for none. */
  live?: BookLive | null;
  /** The nonce of the one small script the page runs when it has live previews (frame heights, copy buttons). */
  scriptNonce?: string | null;
  /** Search, comments, Ask your AI and the script (lib/design-book-people.ts). Absent: the plain book, no script. */
  people?: BookPeople;
  /** Where "Edit in dashboard" goes, when the viewer can edit (default: the owner's #brand/<slug>). */
  editHref?: string | null;
};

/** What the Components section shows of a system's live components. */
export type BookLive = {
  namespace: string | null;
  /** How a page loads them: components.js and components.css. Null without a bundle.js. */
  loader: { js: string; css: string } | null;
  items: Array<{
    name: string;
    group: string;
    height: number;
    subtitle: string;
    readme: string;
    props: Array<{ name: string; type: string; optional: boolean; doc: string }>;
    usage: { react: string; element: string };
    hasPreview: boolean;
  }>;
};

export type BookStore = {
  files: DsFile[];
  groups: AssetGroup[];
  sections: Array<{ file: DsFile; text: string }>;
  /** @font-face blocks for the uploaded fonts (site-relative links). */
  faces: string;
  generated: Array<{ path: string; type: string; size: number | null; url: string; note: string }>;
};

/** "?v=<n>" for the links of a book that shows an earlier version, else "". */
const vParam = (input: BookInput, sep: "?" | "&"): string => (input.version ? `${sep}v=${input.version.n}` : "");

/** A time as the book shows it, the same for every viewer (the page runs no script): "4 Dec 2026, 14:05 UTC". */
function when(ms: number): string {
  const d = new Date(ms);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

/**
 * "Updated <when> by <who> via <via>": who only for the owner (it can be an
 * email), and "Synced from code" when the system is kept in code.
 */
function changeLine(input: BookInput): string {
  // An earlier version: its own stamp, not the live system's.
  const v = input.version ?? null;
  const l = v !== null ? { by: v.by, at: v.at, via: v.via ?? "unknown", note: v.note ?? null } : (input.lastChange ?? null);
  if (l === null) return `updated ${e(new Date(input.updatedAt).toISOString().slice(0, 10))}`;
  const by = input.owner && l.by !== null ? ` by ${e(l.by)}` : "";
  return `Updated ${e(when(l.at))}${by} via ${e(l.via)}${l.note !== null ? ` · “${e(l.note)}”` : ""}`;
}

/** The banners over the book: an earlier version, a pipeline that updates it. */
function banners(input: BookInput): string {
  const out: string[] = [];
  if (input.version) {
    const v = input.version;
    out.push(`<div class="banner ver" role="status"><b>Version ${v.n}</b> · ${e(when(v.at))}${v.by !== null ? ` · by ${e(v.by)}` : ""}${v.via !== null ? ` via ${e(v.via)}` : ""}. This is an earlier version, not the live system. <a href="/ds/${e(input.key)}">Back to the live version</a></div>`);
  } else if (isPipeline(input.lastChange?.via)) {
    out.push(`<div class="banner ci" role="status">A pipeline updates this system. Edits made here may be overwritten.</div>`);
  }
  return out.join("");
}

const SHARE_CHIP: Record<BookInput["share"], string> = { private: "Private", people: "Shared with people", link: "Shared by link · read-only" };

/** The brand book page's CSP: no script anywhere, styles inline, Google Fonts, images and frames from aired only. */
export const BOOK_CSP =
  "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; media-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/** A component preview's CSP: a sandboxed document that loads only fonts and draws only styles. */
export const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; base-uri 'none'; form-action 'none'; sandbox";
/** The same, also allowing the system's uploaded fonts from aired (`origin`/brand/…; the frame's own origin is opaque, so 'self' wouldn't match). */
export const previewCsp = (origin: string): string => PREVIEW_CSP.replace("font-src https://fonts.gstatic.com", `font-src https://fonts.gstatic.com ${origin}/brand/`);

const e = escapeHtml;
/** A theme's column title: its name, and its id under it only when that says something more ("Light", not "Light light"). */
const themeHead = (th: { id: string; name: string }) => `${e(th.name)}${th.id.toLowerCase() === th.name.toLowerCase() ? "" : `<span class="sub">${e(th.id)}</span>`}`;

/** A font reference as people say it: a family key's first font ("sans" → "Inter"), or the name as written. */
function fontLabel(t: SystemTokens, ref: string): string {
  const fam = t.families.find((f) => f.key === ref);
  return ((fam?.stack ?? ref).split(",")[0] ?? ref).replace(/["']/g, "").trim() || ref;
}

const NAV = [
  ["overview", "Overview"],
  ["colors", "Colors"],
  ["typography", "Typography"],
  ["spacing", "Spacing"],
  ["radius", "Corner radius"],
  ["shadows", "Shadows"],
  ["components", "Components"],
  ["assets", "Assets"],
  ["files", "Files"],
] as const;

/** The left menu: the fixed sections, with a section per other token family (opacity, motion …) after Shadows. */
function navItems(t: SystemTokens): Array<readonly [string, string]> {
  const extras = t.extras.map((f) => [`tokens-${f.key}`, extraTitle(f.key)] as const);
  const at = NAV.findIndex(([id]) => id === "shadows") + 1;
  return [...NAV.slice(0, at), ...extras, ...NAV.slice(at)];
}

function badge(ratio: number): string {
  const cls = ratio >= 4.5 ? "ok" : ratio >= 3 ? "mid" : "low";
  return `<span class="cr ${cls}" title="Contrast on this theme's background">${ratio >= 4.5 ? "✓ " : ""}${ratio.toFixed(1)}:1</span>`;
}

/** The automatic cover (lib/design-cover.ts), with the logo that suits this theme's ground. */
export function bookAutoCover(input: Pick<BookInput, "tokens" | "readme" | "logo" | "key" | "systemId" | "version">, themeId: string): string {
  const dark = isDark(backgroundOf(input.tokens, themeId));
  const variant = dark ? "dark" : "light";
  const ref = input.logo[variant];
  return autoCoverHtml({ tokens: input.tokens, themeId, readme: input.readme, logoSrc: ref !== null ? logoHref(input as BookInput, variant, ref) : null });
}

/** One theme's half of a colour card's swatch: the colour over that theme's ground, the theme's name, and a contrast badge where that matters. */
/** The surfaces text is read on: the page background and the other surface/background colours, not the ones made for another look (inverse, stage, overlay …). */
function readingSurfaces(t: SystemTokens): string[] {
  const out = t.roles.background !== null ? [t.roles.background] : [];
  for (const c of t.colors) {
    if (out.includes(c.name) || !/^(surface|bg|background|canvas|paper|base)([-_.]|$)/i.test(c.name)) continue;
    if (/(inverse|stage|overlay|scrim|nav|sunken|disabled|hover|pressed|active|alpha)/i.test(c.name)) continue;
    out.push(c.name);
  }
  return out;
}

/** A text colour's lowest contrast in one theme across the reading surfaces, and the surface where it's lowest. */
function worstContrast(t: SystemTokens, name: string, themeId: string): { ratio: number; on: string | null } {
  const page = backgroundOf(t, themeId);
  let worst = { ratio: swatchContrast(t, name, themeId), on: t.roles.background };
  const fg = colorIn(t, name, themeId);
  if (fg === null) return worst;
  for (const sname of readingSurfaces(t)) {
    const sv = colorIn(t, sname, themeId);
    if (sv === null) continue;
    const under = flatten(sv, page);
    const r = Math.round(contrastHex(flatten(fg, under), under) * 100) / 100;
    if (r < worst.ratio) worst = { ratio: r, on: sname };
  }
  return worst;
}

/** A colour value as people read it: a see-through one as its hex and opacity ("#ffffff 80%"), else as written. */
function readableValue(t: SystemTokens, name: string, raw: string, themeId: string): string {
  if (raw.startsWith("{")) return `<code>${e(raw)}</code> <span class="sub">→ ${e((colorIn(t, name, themeId) ?? "").slice(0, 7))}</span>`;
  const v = colorIn(t, name, themeId) ?? raw;
  if (/^#[0-9a-f]{8}$/i.test(v) && !raw.startsWith("#")) {
    const a = Math.round((parseInt(v.slice(7, 9), 16) / 255) * 100);
    return `<code title="${e(raw)}">${e(v.slice(0, 7))}</code> <span class="pct">${a}%</span>`;
  }
  return `<code>${e(raw)}</code>`;
}

function swatchHalf(t: SystemTokens, name: string, themeId: string, themeName: string, badgeFor: string | null, single: boolean): string {
  const ground = backgroundOf(t, themeId);
  const raw = colorIn(t, name, themeId) ?? "#000000";
  const flat = flatten(raw, ground).slice(0, 7);
  const ink = onColor(flat);
  const ratio = badgeFor === null ? null : badgeFor === "bg" ? worstContrast(t, name, themeId).ratio : onContrast(t, name, badgeFor, themeId);
  return `<div class="cs-half" style="background:linear-gradient(${e(raw)},${e(raw)}),${ground};color:${ink}">${single ? "" : `<span class="cs-theme">${e(themeName)}</span>`}${ratio !== null ? `<span class="cs-cr ${ratio >= 4.5 ? "ok" : ratio >= 3 ? "mid" : "low"}" title="Contrast on this theme's background">${ratio >= 4.5 ? "✓ " : ""}${ratio.toFixed(1)}</span>` : ""}</div>`;
}

/** Contrast of an on-<x> colour on its <x>, in one theme. */
function onContrast(t: SystemTokens, name: string, under: string, themeId: string): number {
  const page = backgroundOf(t, themeId);
  const u = colorIn(t, under, themeId);
  const fg = colorIn(t, name, themeId);
  if (u === null || fg === null) return 1;
  const base = flatten(u, page);
  return Math.round(contrastHex(flatten(fg, base), base) * 100) / 100;
}

/** What an on-colour sits on: "on-primary" → primary, "ink-on-action" → action (or action-primary, surface-stage for "stage" …), else null. */
function underOf(name: string, names: Set<string>): string | null {
  const at = name.toLowerCase().indexOf("on-");
  if (at === -1 || (at > 0 && !/[-_.]/.test(name[at - 1]!))) return null;
  const x = name.slice(at + 3);
  if (x === "") return null;
  if (names.has(x)) return x;
  const list = [...names];
  return list.find((n) => n.startsWith(`${x}-`) && !/(hover|pressed|active|disabled)/i.test(n)) ?? list.find((n) => n.endsWith(`-${x}`)) ?? null;
}

/** A section's heading with how many things it holds. */
const heading = (title: string, count: number | null) => `<h2>${e(title)}${count !== null ? ` <span class="h-n">${count}</span>` : ""}</h2>`;

function colorsSection(t: SystemTokens): string {
  const names = new Set(t.colors.map((c) => c.name));
  const single = t.themes.length === 1;
  let groups = "";
  for (const g of colorGroups(t)) {
    const cards = g.colors
      .map((c) => {
        const roles = (Object.entries(t.roles) as Array<[string, string | null]>).filter(([, v]) => v === c.name).map(([k]) => `<span class="role">${e(k)}</span>`).join("");
        // Text colours and primary: contrast on the reading surfaces; on-<x> (or ink-on-<x>): contrast on <x>
        // (or the colour that starts with it: ink-on-action on action-primary); inverse text: no badge here.
        const under = underOf(c.name, names);
        const badgeFor = under !== null ? under : /(^|[-_.])inverse([-_.]|$)/i.test(c.name) ? null : isTextToken(t, c.name) || c.name === t.roles.primary ? "bg" : null;
        const halves = t.themes.map((th) => swatchHalf(t, c.name, th.id, th.name, badgeFor, single)).join("");
        const values = t.themes
          .map((th) => {
            const raw = c.value[th.id] ?? "";
            return `<li>${single ? "" : `<span class="cv-t">${e(th.name)}</span>`}${readableValue(t, c.name, raw, th.id)}</li>`;
          })
          .join("");
        // Text that's hard to read somewhere says where, in each theme (like "hard to read on surface-alt").
        const warns = badgeFor === "bg" && !/(^|[-_.])inverse([-_.]|$)/i.test(c.name)
          ? t.themes
              .map((th) => ({ th, w: worstContrast(t, c.name, th.id) }))
              .filter(({ w }) => w.ratio < 4.5 && w.on !== null)
              .map(({ th, w }) => `<li>${icon("alert-triangle")}<span>${single ? "" : `${e(th.name)}: `}hard to read on <code>${e(w.on!)}</code> (${w.ratio.toFixed(1)}:1)</span></li>`)
              .join("")
          : "";
        return `<article class="ccard" data-anchor="${e(c.name)}"><div class="cs">${halves}</div><div class="cbody"><div class="tok">${e(c.name)}${roles}</div><ul class="cvals">${values}</ul>${warns !== "" ? `<ul class="cwarn">${warns}</ul>` : ""}${c.usage !== "" ? `<p class="use">${e(c.usage)}</p>` : ""}</div></article>`;
      })
      .join("");
    groups += `<div class="cgroup"><h3 class="ghead">${e(g.name)}${g.fromStem ? ` <span class="sub">grouped by name</span>` : ""} <span class="sub">${g.colors.length}</span></h3><div class="cgrid">${cards}</div></div>`;
  }
  const report = contrastReport(t);
  const fails = report.filter((c) => !c.pass);
  const checks = [...fails, ...report.filter((c) => c.pass)]
    .map((c) => `<li class="${c.pass ? "pass" : "fail"}"><span>${c.pass ? "✓" : "✕"}</span> <code>${e(c.fg)}</code> on <code>${e(c.bg)}</code> · ${e(c.theme)} · <b>${c.ratio.toFixed(2)}:1</b> <span class="sub">needs ${c.min}:1</span></li>`)
    .join("");
  const summary = report.length === 0 ? "" : `<details class="checks-box"${fails.length > 0 ? "" : ""}><summary>${icon("chevron-right", "ico chev")}<b>Contrast checks</b><span class="ck-pass">${report.length - fails.length} pass</span>${fails.length > 0 ? `<span class="ck-fail">${fails.length} below the line</span>` : ""}</summary><ul class="checks">${checks}</ul></details>`;
  return `<section id="colors">${heading("Colors", t.colors.length)}<p class="lede">${t.themes.length > 1 ? `Each colour in ${t.themes.map((th) => e(th.name)).join(" and ")}.` : ""}${t.notes.color !== undefined ? ` ${e(t.notes.color)}` : ""} Text colours, the primary colour and every on-colour show their contrast: 4.5 or more reads well.</p>
${groups}${summary}</section>`;
}

const SAMPLE_TEXT = "The quick brown fox jumps over the lazy dog";

function typeSection(t: SystemTokens): string {
  const fontsLine = `Headings in <b>${e(fontLabel(t, t.fonts.heading))}</b>, body in <b>${e(fontLabel(t, t.fonts.body))}</b>, code in <b>${e(fontLabel(t, t.fonts.mono))}</b>.`;
  const families = t.families.length === 0 ? "" : `<h3>Font families</h3><div class="tbl"><table class="colors"><tbody>${t.families.map((f) => `<tr data-anchor="${e(f.key)}"><td><div class="tok">${e(f.key)}</div><code class="sub">--font-${e(f.key)}</code></td><td><span class="fam" style="font-family:${e(f.stack)}">Aa Bb Cc 0123</span><div class="use"><code>${e(f.stack)}</code></div></td></tr>`).join("")}</tbody></table></div>`;
  const files = t.fontFiles.length === 0 ? "" : `<h3>Font files</h3><ul class="checks">${t.fontFiles.map((f) => `<li><b>${e(f.family)}</b> · ${e(f.weight)} · ${e(f.style)} <code class="sub">${e(f.file)}</code></li>`).join("")}</ul>`;
  if (t.type.length === 0) return `<section id="typography">${heading("Typography", 0)}<p class="lede">${fontsLine} No type styles yet.</p>${families}${files}</section>`;
  const groups = new Map<string, typeof t.type>();
  for (const s of t.type) groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
  let rows = "";
  for (const [group, list] of groups) {
    rows += `<div class="tgroup">${group !== "" || groups.size > 1 ? `<h3 class="ghead">${e(group || "Other")} <span class="sub">${list.length}</span></h3>` : ""}<div class="panel">`;
    rows += list
      .map((s) => {
        const stack = familyStackOf(t, s.family);
        const style = `font-family:${e(stack)};font-size:${e(lengthCss(s.size))};font-weight:${weightCss(s.weight)};line-height:${e(lineHeightCss(s.lineHeight))};letter-spacing:${e(s.letterSpacing)}${s.fontStyle === "italic" ? ";font-style:italic" : ""}${s.opticalSize !== null ? `;font-variation-settings:'opsz' ${s.opticalSize}` : ""}`;
        const meta = [e(fontLabel(t, s.family)), e(lengthCss(s.size)), e(String(s.weight)), `line ${e(lineHeightCss(s.lineHeight))}`, `tracking ${e(s.letterSpacing)}`, ...(s.fontStyle === "italic" ? ["italic"] : []), ...(s.opticalSize !== null ? [`opsz ${s.opticalSize}`] : [])].join(" · ");
        return `<div class="type-row" data-anchor="${e(s.name)}"><div class="type-meta"><div class="tok">${e(s.name)}</div><div class="spec">${meta}</div>${s.usage !== "" ? `<div class="use">${e(s.usage)}</div>` : ""}</div>
<div class="type-sample" style="${style}">${e(s.sample || SAMPLE_TEXT)}</div></div>`;
      })
      .join("");
    rows += `</div></div>`;
  }
  return `<section id="typography">${heading("Typography", t.type.length)}<p class="lede">${fontsLine} Each style at its real size.</p>${rows}${families}${files}</section>`;
}

/** A themed value written out: one value, or "Light 8px · Dark 12px". */
function themedText<T>(t: SystemTokens, v: Themed<T>, show: (x: T) => string): string {
  if (!isThemedMap(v)) return e(show(v));
  const first = t.themes[0]?.id ?? "";
  return t.themes.map((th) => `${e(th.name)} ${e(show(valueIn(v, th.id, first)))}`).join(" · ");
}

/** The values of a token that may differ by theme, written out ("8px", or "Light 8px · Dark 12px"). */
function valueText<T>(t: SystemTokens, v: Themed<T>, show: (x: T) => string): string {
  return isThemedMap(v) && t.themes.length > 1 ? themedText(t, v, show) : e(show(valueIn(v, t.themes[0]?.id ?? "", t.themes[0]?.id ?? "")));
}

/** A row of a token list: name and usage, the value, and a sample. */
const tokenRow = (name: string, value: string, usage: string, sample: string) =>
  `<div class="trow" data-anchor="${e(name)}"><div class="tmeta"><div class="tok">${e(name)}</div>${usage !== "" ? `<div class="use">${e(usage)}</div>` : ""}</div><code class="tval">${value}</code><div class="tviz">${sample}</div></div>`;

/** Spacing: a list with a bar per step, drawn to scale (the first theme's value). */
function spacingSection(t: SystemTokens): string {
  const list = t.spacing;
  if (list.length === 0) return `<section id="spacing">${heading("Spacing", 0)}<p class="lede">None yet.</p></section>`;
  const first = t.themes[0]?.id ?? "";
  const max = Math.max(1, ...list.map((s) => px(valueIn(s.value, first, first))));
  const rows = list
    .map((s) => {
      const v = px(valueIn(s.value, first, first));
      return tokenRow(s.name, valueText(t, s.value, lengthCss), s.usage, `<span class="bar" style="width:${Math.max(2, Math.round((v / max) * 100))}%"></span>`);
    })
    .join("");
  return `<section id="spacing">${heading("Spacing", list.length)}${t.notes.spacing !== undefined ? `<p class="lede">${e(t.notes.spacing)}</p>` : ""}<div class="panel tlist">${rows}</div></section>`;
}

/** Corner radius or shadows: a tile per token with its sample, one half per theme when any value changes with the theme. */
/** A shadow in short, like Claude's viewer: "0, 2 · 8px · 6%" (offsets, blur and the colour's opacity), or "2 layers". */
export function shadowSummary(v: string): string {
  const layers: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) { layers.push(v.slice(start, i)); start = i + 1; }
  }
  layers.push(v.slice(start));
  if (layers.length > 1) return `${layers.length} layers`;
  const one = layers[0]!.trim();
  const colorAt = Math.max(one.indexOf("rgb"), one.indexOf("#"), one.indexOf("hsl"), one.indexOf("oklch"));
  const lengths = (colorAt > 0 ? one.slice(0, colorAt) : one).replace("inset", "").trim().split(/\s+/).filter((x) => x !== "").map((x) => x.replace(/px$/, ""));
  const color = colorAt >= 0 ? one.slice(colorAt) : "";
  let alpha = "";
  const m = /,\s*([0-9.]+)\s*\)$/.exec(color);
  if (m !== null) alpha = ` · ${Math.round(Number.parseFloat(m[1]!) * 100)}%`;
  else if (/^#[0-9a-f]{8}$/i.test(color.trim())) alpha = ` · ${Math.round((parseInt(color.trim().slice(7, 9), 16) / 255) * 100)}%`;
  if (lengths.length < 2) return one;
  return `${lengths[0]}, ${lengths[1]}${lengths[2] !== undefined ? ` · ${lengths[2]}px` : ""}${alpha}${one.startsWith("inset") ? " · inset" : ""}`;
}

function tileSection<T>(t: SystemTokens, id: string, title: string, note: string | undefined, list: Array<{ name: string; value: Themed<T>; usage: string }>, show: (v: T) => string, draw: (v: T) => string, brief?: (v: T) => string): string {
  if (list.length === 0) return `<section id="${id}">${heading(title, 0)}<p class="lede">None yet.</p></section>`;
  const perTheme = list.some((s) => isThemedMap(s.value)) && t.themes.length > 1;
  const first = t.themes[0]?.id ?? "";
  const themes = perTheme ? t.themes : [t.themes[0]!];
  const tiles = list
    .map((s) => {
      const halves = themes
        .map((th) => `<div class="tt-half" style="--g:${backgroundOf(t, th.id).slice(0, 7)};background:color-mix(in srgb,${backgroundOf(t, th.id).slice(0, 7)} 93%,${onColor(backgroundOf(t, th.id).slice(0, 7))});color:${onColor(backgroundOf(t, th.id).slice(0, 7))}">${draw(valueIn(s.value, th.id, first))}${perTheme ? `<span class="cs-theme">${e(th.name)}</span>` : ""}</div>`)
        .join("");
      const val = brief !== undefined ? `<code class="tt-val" title="${valueText(t, s.value, show)}">${valueText(t, s.value, brief)}</code>` : `<code class="tt-val">${valueText(t, s.value, show)}</code>`;
      return `<article class="ttile" data-anchor="${e(s.name)}"><div class="tt-view">${halves}</div><div class="cbody"><div class="tok">${e(s.name)}</div>${val}${s.usage !== "" ? `<p class="use">${e(s.usage)}</p>` : ""}</div></article>`;
    })
    .join("");
  return `<section id="${id}">${heading(title, list.length)}${note !== undefined ? `<p class="lede">${e(note)}</p>` : ""}${perTheme ? `<p class="lede">These change with the theme.</p>` : ""}<div class="tgrid">${tiles}</div></section>`;
}

/** A sample for another family's value: opacity as a faded swatch, a duration or easing as a moving dot (still when the reader asks for less motion), else nothing. */
function extraSample(f: ExtraFamily, value: number | string): string {
  const key = f.key.toLowerCase();
  const v = String(value);
  if (key.includes("opacity") || key.includes("alpha")) {
    const n = typeof value === "number" ? value : v.endsWith("%") ? Number.parseFloat(v) / 100 : Number.parseFloat(v);
    if (Number.isFinite(n) && n >= 0 && n <= 1) return `<span class="op"><span style="opacity:${n}"></span></span>`;
  }
  if (key.includes("motion") || key.includes("duration") || key.includes("easing") || key.includes("transition") || key.includes("animation")) {
    if (/^\d+(\.\d+)?m?s$/.test(v)) return `<span class="mv"><span class="dot" style="animation-duration:${e(v)}"></span></span>`;
    if (/^(ease|ease-in|ease-out|ease-in-out|linear|cubic-bezier\([-0-9., ]+\)|steps\([0-9a-z, -]+\))$/.test(v)) return `<span class="mv"><span class="dot" style="animation-timing-function:${e(v)}"></span></span>`;
  }
  return "";
}

function extraSection(f: ExtraFamily): string {
  const rows = f.tokens.map((x) => tokenRow(x.name, e(String(x.value)), x.usage, extraSample(f, x.value))).join("");
  return `<section id="tokens-${e(f.key)}">${heading(extraTitle(f.key), f.tokens.length)}${f.note !== "" ? `<p class="lede">${e(f.note)}</p>` : ""}${rows === "" ? `<p class="lede">None yet.</p>` : `<div class="panel tlist">${rows}</div>`}</section>`;
}

const px = (v: Length) => lengthPx(v);

/** The token sections after Typography: spacing, corner radius, shadows, then each other family. */
function scaleSections(t: SystemTokens): string {
  return [
    spacingSection(t),
    tileSection<Length>(t, "radius", "Corner radius", t.notes.radius, t.radii, lengthCss, (v) => `<span class="rad" style="border-radius:${e(lengthCss(v))}"></span>`),
    tileSection<string>(t, "shadows", "Shadows", t.notes.shadow, t.shadows, (v) => v, (v) => `<span class="shd" style="box-shadow:${e(v)}"></span>`, shadowSummary),
    ...t.extras.map(extraSection),
  ].join("\n");
}

/** A component README for its card: a leading "# <Name>" isn't repeated; raw HTML is off. */
function componentReadme(name: string, readme: string): string {
  const text = readme.replace(/^\s*#\s+(.{1,80})\n/, (m, title: string) => (title.trim().toLowerCase() === name.toLowerCase() ? "" : m));
  // Headings get the component in their id ("button-props"), so eleven READMEs don't share one "props" anchor.
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return text.trim() === "" ? "" : `<div class="readme comp-readme">${renderMarkdown(text).replace(/<(h[1-6]) id="/g, `<$1 id="${slug}-`)}</div>`;
}

function copyBlock(label: string, text: string): string {
  return `<div class="usage"><div class="usage-head"><span class="sub">${e(label)}</span><button type="button" class="copy" data-copy>${icon("copy")}<span>Copy</span></button></div><pre><code>${e(text)}</code></pre></div>`;
}

/** Live components, by group: a running preview, the README, props from index.d.ts, and copy-ready usage. */
function liveSection(input: BookInput, live: BookLive, themeId: string): string {
  const groups = new Map<string, BookLive["items"]>();
  for (const c of live.items) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);
  const ordered = [...groups.entries()].sort((a, b) => (a[0] === "" ? 1 : 0) - (b[0] === "" ? 1 : 0));
  const card = (c: BookLive["items"][number]) => {
    const h = Math.max(40, Math.min(4000, c.height));
    const frame = c.hasPreview
      ? `<div class="frame-wrap"><iframe class="comp-frame" data-live sandbox="allow-scripts" loading="lazy" referrerpolicy="no-referrer" title="${e(c.name)} preview" style="height:${h}px" src="/ds/${e(input.key)}/live/${e(c.name)}?theme=${e(themeId)}"></iframe><div class="frame-failed" style="display:none">Preview failed to load</div></div>`
      : `<div class="frame-failed">No preview yet</div>`;
    const props =
      c.props.length > 0
        ? `<div class="tbl props-tbl"><table class="props"><thead><tr><th>Prop</th><th>Type</th><th>Notes</th></tr></thead><tbody>${c.props
            .map((p) => `<tr><td><code>${e(p.name)}${p.optional ? "?" : ""}</code></td><td><code>${e(p.type)}</code></td><td>${e(p.doc)}</td></tr>`)
            .join("")}</tbody></table></div>`
        : "";
    return `<div class="comp live" id="component-${e(c.name)}" data-anchor="${e(c.name)}"><div class="comp-head"><div class="tok">${e(c.name)}</div>${c.subtitle !== "" ? `<span class="sub">${e(c.subtitle)}</span>` : ""}<span class="grow"></span><span class="chip">React</span></div>
${frame}
${componentReadme(c.name, c.readme)}${props}
<details class="use-it"><summary>${icon("chevron-right", "ico chev")}Use it</summary>${copyBlock("React", c.usage.react)}${copyBlock("Any HTML page, no build", c.usage.element)}</details></div>`;
  };
  const body = ordered.map(([g, list]) => `${g !== "" ? `<h3>${e(g)}</h3>` : ordered.length > 1 ? "<h3>Other</h3>" : ""}${list.map(card).join("")}`).join("");
  const loader =
    live.loader !== null && live.namespace !== null
      ? `<div class="loader"><p><b>Use these on a page.</b> Load the two files below, then use <code>window.${e(live.namespace)}.&lt;Name&gt;</code> with React, or write <code>&lt;aired-component name="Button"&gt;</code> anywhere in the HTML. Pages published with <code>--brand ${e(input.slug)}</code> get them by themselves.</p>${copyBlock("In <head>", `<link rel="stylesheet" href="${live.loader.css}">\n<script src="${live.loader.js}"></script>`)}</div>`
      : `<p class="lede">No components bundle yet, so the previews have nothing to draw.${input.owner ? " Upload bundle.js in the dashboard, or with aired brand bundle." : ""}</p>`;
  return `<p class="lede">${live.items.length} live React component${live.items.length === 1 ? "" : "s"}${live.namespace !== null ? ` in <code>window.${e(live.namespace)}</code>` : ""}, drawn in the ${e(themeId)} theme. Each preview runs in a sandboxed frame.</p>${loader}${body}`;
}

/** The book's one script, when it has live previews: grow each frame to the height it reports (40 to 4000 px), show "Preview failed to load" when one says so, and copy usage snippets. */
const BOOK_SCRIPT = `(function(){
var frames=document.querySelectorAll("iframe[data-live]");
addEventListener("message",function(e){var d=e.data;if(!d||d.airedPreview!==1)return;for(var i=0;i<frames.length;i++){var f=frames[i];if(f.contentWindow!==e.source)continue;
if(d.failed===true){f.style.display="none";var m=f.nextElementSibling;if(m)m.style.display="flex"}
else if(typeof d.h==="number"&&isFinite(d.h)){f.style.height=Math.max(40,Math.min(4000,Math.ceil(d.h)))+"px"}}});
document.addEventListener("click",function(e){var b=e.target&&e.target.closest?e.target.closest("button[data-copy]"):null;if(!b)return;var pre=b.parentElement&&b.parentElement.parentElement?b.parentElement.parentElement.querySelector("pre"):null;
if(!pre||!navigator.clipboard)return;navigator.clipboard.writeText(pre.textContent||"").then(function(){var sp=b.querySelector("span"),ic=b.querySelector("svg"),t=document.getElementById("ds-icons"),ck=t&&t.content?t.content.querySelector('[data-i="check"]'):null;
if(b._t)clearTimeout(b._t);if(ic&&ck&&!b._ic){b._ic=ic;var c=ck.cloneNode(true);c.removeAttribute("data-i");b.replaceChild(c,ic)}b.classList.add("done");if(sp)sp.textContent="Copied";
b._t=setTimeout(function(){b.classList.remove("done");if(sp)sp.textContent="Copy";var now=b.querySelector("svg");if(b._ic&&now){b.replaceChild(b._ic,now);b._ic=null}},1600)},function(){})});
})();`;

function componentsSection(input: BookInput, themeId: string): string {
  const live = input.live !== undefined && input.live !== null && input.live.items.length > 0 ? input.live : null;
  if (input.components.length === 0 && live === null) return `<section id="components"><h2>Components</h2><p class="lede">No components yet.</p></section>`;
  if (input.components.length === 0 && live !== null) return `<section id="components"><h2>Components</h2>${liveSection(input, live, themeId)}</section>`;
  const rows = input.components
    .map(
      (c) => `<div class="comp" data-anchor="${e(c.name)}"><div class="comp-head"><div class="tok">${e(c.name)}</div>${c.group !== "" ? `<span class="chip">${e(c.group)}</span>` : ""}</div>
<iframe class="comp-frame" sandbox="" loading="lazy" referrerpolicy="no-referrer" title="${e(c.name)} preview" style="height:${c.height}px" src="/ds/${e(input.key)}/components/${e(c.slug)}/preview?theme=${e(themeId)}${vParam(input, "&")}"></iframe>
${c.usage !== "" ? `<div class="notes"><b>Usage notes</b><p>${e(c.usage).replace(/\n/g, "<br>")}</p></div>` : ""}</div>`,
    )
    .join("");
  const snippets = `<p class="lede">${live !== null ? "HTML snippets" : "Live previews"} in the ${e(themeId)} theme. Each runs in a sandboxed frame.</p>${rows}`;
  return `<section id="components"><h2>Components</h2>${live !== null ? `${liveSection(input, live, themeId)}<h3>HTML snippets</h3>${snippets}` : snippets}</section>`;
}

const EMPTY_STORE: BookStore = { files: [], groups: [], sections: [], faces: "", generated: [] };

function size(n: number | null): string {
  if (n === null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.ceil(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A stored file's link; on a version view, that version's copy (routes/design-files.ts ?version=). */
const fileHref = (input: BookInput, f: DsFile) => `/ds/${e(input.key)}/files/${e(encodePath(f.path))}?v=${e(f.sha256.slice(0, 16))}${input.version ? `&amp;version=${input.version.n}` : ""}`;
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const sectionId = (f: DsFile) => `doc-${f.path.replace(/^sections\//, "").replace(/\.md$/, "")}`;
const manage = (input: BookInput, what: string) => (input.owner ? `<a class="btn small" href="/dashboard#brand/${e(input.slug)}">${what}</a>` : "");

/** A logo's link: the version's own copy on a version view (?v=<n>), else the live file. */
function logoHref(input: BookInput, variant: "light" | "dark", ref: LogoRef, escape = true): string {
  const href = input.version ? `/ds/${input.key}/logo/${variant}?v=${input.version.n}` : `/brand/${input.systemId}/${variant}?v=${ref.hash}`;
  return escape ? e(href) : href;
}

function logoTile(input: BookInput, variant: "light" | "dark"): string {
  const ref = input.logo[variant];
  if (ref === null) return "";
  const bg = variant === "light" ? "#ffffff" : "#0b0b0d";
  return `<figure class="tile" data-anchor="Logo for ${variant} backgrounds"><div class="tile-media" style="background:${bg}"><img src="${logoHref(input, variant, ref)}" alt="${e(input.tokens.name)} logo for ${variant} backgrounds"></div><figcaption>Logo · ${variant} backgrounds <span class="sub">${e(ref.type.slice(6))}</span></figcaption></figure>`;
}

/** A file made for dark grounds by its name (logo-dark.svg, mark-white.png): drawn on a dark tile so it shows. */
const DARK_FILE = /(^|[-_.])(dark|white|inverse|on-dark|reversed)([-_.]|$)/i;

function assetTile(input: BookInput, f: DsFile): string {
  const cat = categoryOf(f.type);
  const name = e(baseName(f.path));
  const cap = `<figcaption>${name} <span class="sub">${e(labelOf(f.type))} · ${size(f.size)}</span></figcaption>`;
  if (cat === "image") return `<figure class="tile" data-anchor="${name}"><div class="tile-media checker${DARK_FILE.test(baseName(f.path)) ? " on-dark" : ""}"><img src="${fileHref(input, f)}" alt="${name}" loading="lazy"></div>${cap}</figure>`;
  if (cat === "video") return `<figure class="tile" data-anchor="${name}"><div class="tile-media"><video controls preload="metadata" src="${fileHref(input, f)}"></video></div>${cap}</figure>`;
  return "";
}

function assetsSection(input: BookInput, store: BookStore): string {
  const groups = groupsInOrder(store.groups, store.files);
  const assets = store.files.filter((f) => f.kind === "asset");
  const logos = logoTile(input, "light") + logoTile(input, "dark");
  const blocks: string[] = [];
  const hasLogosGroup = groups.some((g) => g.name.toLowerCase() === "logos");
  if (logos !== "" && !hasLogosGroup) blocks.push(`<div class="agroup"><h3>Logos</h3><div class="tiles t-m">${logos}</div></div>`);
  for (const g of groups) {
    const list = assets.filter((f) => f.group === g.name);
    const isLogos = g.name.toLowerCase() === "logos";
    if (list.length === 0 && g.readme === null && !(isLogos && logos !== "")) continue;
    const tiles = (isLogos ? logos : "") + list.map((f) => assetTile(input, f)).join("");
    const rows = list.filter((f) => categoryOf(f.type) !== "image" && categoryOf(f.type) !== "video");
    blocks.push(`<div class="agroup"><h3>${e(g.name)} <span class="sub">${list.length + (isLogos ? (input.logo.light ? 1 : 0) + (input.logo.dark ? 1 : 0) : 0)}</span></h3>
${g.readme !== null && withoutTitle(g.readme).trim() !== "" ? `<div class="greadme">${renderMarkdown(withoutTitle(g.readme))}</div>` : ""}
${tiles !== "" ? `<div class="tiles t-${g.tile}">${tiles}</div>` : ""}
${rows.length > 0 ? `<ul class="files dl">${rows.map((f) => `<li><a href="${fileHref(input, f)}" download>${e(baseName(f.path))}</a><span class="sub">${e(labelOf(f.type))} · ${size(f.size)}</span></li>`).join("")}</ul>` : ""}</div>`);
  }
  const fonts = store.files.filter((f) => f.kind === "font");
  if (fonts.length > 0) {
    blocks.push(`<div class="agroup"><h3>Fonts <span class="sub">${fonts.length}</span></h3><div class="fonts">${fonts
      .map((f) => {
        const fam = f.meta.family ?? "Brand font";
        const style = `font-family:&quot;${e(fam)}&quot;,system-ui,sans-serif;font-weight:${e((f.meta.weight ?? "400").split(" ")[0]!)};font-style:${f.meta.style === "italic" ? "italic" : "normal"}`;
        return `<div class="font-card" data-anchor="${e(fam)}"><div class="specimen" style="${style}">Aa Bb Cc 0123</div><div class="tok">${e(fam)}</div><span class="sub">${e(f.meta.weight ?? "400")} · ${f.meta.style === "italic" ? "italic" : "normal"} · ${e(labelOf(f.type))} · <a href="${fileHref(input, f)}" download>${e(baseName(f.path))}</a></span></div>`;
      })
      .join("")}</div></div>`);
  }
  const body = blocks.join("\n") || `<p class="lede">No assets yet.${input.owner ? " Add logos, icons, images and fonts in the dashboard." : ""}</p>`;
  return `<section id="assets"><div class="sec-head"><h2>Assets</h2>${manage(input, "Manage in dashboard")}</div>${body}</section>`;
}

/** Every file the system has, generated ones first, each with its type, size and a Download link. */
function fileRows(input: BookInput, store: BookStore): Array<{ path: string; type: string; size: number | null; href: string; note: string }> {
  const rows: Array<{ path: string; type: string; size: number | null; href: string; note: string }> = store.generated.map((g) => ({ path: g.path, type: g.type, size: g.size, href: `${g.url}${vParam(input, g.url.includes("?") ? "&" : "?")}`, note: g.note }));
  for (const variant of ["light", "dark"] as const) {
    const ref = input.logo[variant];
    if (ref !== null) rows.push({ path: `logo-${variant}.${ref.type === "image/svg+xml" ? "svg" : ref.type.slice(6).replace("jpeg", "jpg")}`, type: ref.type, size: ref.bytes, href: logoHref(input, variant, ref, false), note: `Logo for ${variant} backgrounds` });
  }
  for (const f of store.files) {
    const note = f.kind === "section" ? `Section · ${sectionLabel(f.path, f.meta.title)}` : f.kind === "cover" ? "Cover · shown in Overview" : f.kind === "font" ? `Font · ${f.meta.family ?? ""}` : `Asset · ${f.group ?? ""}`;
    rows.push({ path: f.path, type: f.type, size: f.size, href: `/ds/${input.key}/files/${encodePath(f.path)}?v=${f.sha256.slice(0, 16)}${input.version ? `&version=${input.version.n}` : ""}`, note });
  }
  return rows;
}

/** Which shelf a file sits on in the Files list: documents, stylesheets, data, the download, logos, fonts, the cover, or its asset group. */
function fileShelf(r: { path: string; type: string; note: string }): string {
  if (r.type === "application/zip") return "Download";
  if (r.type === "text/css") return "Stylesheets";
  if (r.type === "application/json" && !r.path.startsWith("assets/")) return "Data";
  if (r.type === "text/markdown" && !r.path.startsWith("assets/")) return "Documents";
  if (r.note.startsWith("Logo for")) return "Logos";
  if (r.note.startsWith("Font")) return "Fonts";
  if (r.note.startsWith("Cover")) return "Cover";
  const g = r.note.startsWith("Asset · ") ? r.note.slice(8) : "";
  return g !== "" ? `Assets · ${g}` : "Assets";
}

function filesSection(input: BookInput, store: BookStore): string {
  const rows = fileRows(input, store);
  const shelves = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = fileShelf(r);
    shelves.set(k, [...(shelves.get(k) ?? []), r]);
  }
  const order = ["Documents", "Stylesheets", "Data", "Download", "Logos", "Cover", "Fonts"];
  const keys = [...shelves.keys()].sort((a, b) => (order.indexOf(a) === -1 ? 99 : order.indexOf(a)) - (order.indexOf(b) === -1 ? 99 : order.indexOf(b)) || a.localeCompare(b));
  const body = keys
    .map((k) => `<tr class="fgrp"><td colspan="4">${e(k)} <span class="sub">${shelves.get(k)!.length}</span></td></tr>` + shelves.get(k)!
      .map((r) => `<tr><td><div class="frow">${icon(r.type.startsWith("image/") ? "image" : r.type === "text/css" || r.type === "application/json" ? "hash" : r.type === "application/zip" ? "download" : "file", "ico fico")}<div><span class="fname">${e(r.path)}</span><div class="sub nomargin">${e(r.note)}</div></div></div></td><td>${e(r.type === "application/zip" ? "ZIP" : r.type === "text/css" ? "CSS" : labelOf(r.type))}</td><td class="num">${size(r.size)}</td><td><a class="dl" href="${e(r.href)}" download>${icon("download")}<span>Download</span></a></td></tr>`)
      .join(""))
    .join("");
  return `<section id="files"><div class="sec-head"><h2>Files</h2>${manage(input, "Manage in dashboard")}</div><p class="lede">${rows.length} files. README.md, tokens.json, tokens.css and export.zip are made from the system each time.</p>
<div class="tbl"><table class="ftable"><thead><tr><th>Name</th><th>Type</th><th class="num">Size</th><th></th></tr></thead><tbody>${body}</tbody></table></div></section>`;
}

/** The menu: Overview, each extra section, then the token views, Assets and Files (with a count). */
/** The menu's entries in order: Overview, each extra section, then the token views, Components, Assets and Files. */
function menuItems(input: BookInput, store: BookStore): Array<[string, string, string]> {
  const items: Array<[string, string, string]> = [["overview", "Overview", ""]];
  for (const { file } of store.sections) items.push([sectionId(file), sectionLabel(file.path, file.meta.title), " sub-item"]);
  for (const [id, label] of navItems(input.tokens)) if (id !== "overview") items.push([id, label, ""]);
  return items;
}

/** Each menu entry's icon (Lucide), by section. */
function navIcon(id: string): IconName {
  const fixed: Record<string, IconName> = { overview: "book", colors: "palette", typography: "type", spacing: "move-h", radius: "square-dashed", shadows: "layers", components: "component", assets: "image", files: "folder" };
  if (fixed[id] !== undefined) return fixed[id];
  if (id.startsWith("doc-")) return "file";
  const k = id.replace(/^tokens-/, "").toLowerCase();
  if (k.includes("opacity") || k.includes("alpha")) return "contrast";
  if (k.includes("motion") || k.includes("duration") || k.includes("easing") || k.includes("animation")) return "zap";
  if (k.includes("layout") || k.includes("grid") || k.includes("breakpoint")) return "layout";
  return "hash";
}

function nav(input: BookInput, store: BookStore): string {
  const items = menuItems(input, store);
  const count = fileRows(input, store).length;
  return items.map(([id, label, cls]) => `<a class="${cls.trim()}" href="#${e(id)}">${cls.trim() === "sub-item" ? "" : icon(navIcon(id))}<span>${e(label)}</span>${id === "files" ? `<span class="n">${count}</span>` : ""}</a>`).join("");
}

/** A section's text without its first line when that line is a "# " heading (the section's <h2> shows the title). */
function withoutTitle(text: string): string {
  let i = 0;
  while (i < text.length && (text[i] === "\n" || text[i] === "\r" || text[i] === " " || text[i] === "\t")) i++;
  if (text[i] !== "#" || (text[i + 1] !== " " && text[i + 1] !== "\t")) return text;
  const nl = text.indexOf("\n", i);
  return nl === -1 ? "" : text.slice(nl + 1);
}

/** Each extra section with its own <h2> (its title; a leading "# " heading in the text isn't repeated), so it can take comments. */
function sectionsHtml(store: BookStore): string {
  return store.sections
    .map(({ file, text }) => {
      const title = sectionLabel(file.path, file.meta.title);
      const body = withoutTitle(text);
      return `<section id="${e(sectionId(file))}"><h2>${e(title)}</h2><article class="readme">${renderMarkdown(body)}</article></section>`;
    })
    .join("\n");
}

function overviewCover(input: BookInput, store: BookStore, themeId: string): string {
  const c = store.files.find((f) => f.kind === "cover");
  if (c === undefined) return bookAutoCover(input, themeId);
  return `<div class="cover cover-img"><img src="${fileHref(input, c)}" alt="${e(input.tokens.name)} cover"></div>`;
}

/** The brand book page. */
export function bookHtml(input: BookInput): string {
  const t = input.tokens;
  const theme = pickTheme(t, input.theme ?? null);
  const readme = input.readme !== null && input.readme.trim() !== "" ? renderMarkdown(input.readme) : `<p class="lede">No README yet.${input.owner ? " Write one in the dashboard: agents read it before they make anything." : ""}</p>`;
  const themes = t.themes.map((th) => `<a class="pill${th.id === theme.id ? " on" : ""}" href="?theme=${e(th.id)}${vParam(input, "&")}"${th.id === theme.id ? ` aria-current="true"` : ""}>${e(th.name)}</a>`).join("");
  const store = input.store ?? EMPTY_STORE;
  const fonts = systemFontsHrefs(t, { uploaded: uploadedFamilies(store.files) });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${e(t.name)} · design system · aired</title>
${fonts.map((href) => `<link rel="stylesheet" href="${href}">`).join("")}
<style>${BOOK_CSS}${COVER_CSS}${input.people ? PEOPLE_CSS : ""}${store.faces !== "" ? `\n${store.faces}` : ""}</style>
${input.people ? scriptTags(input.people, searchIndex({ tokens: t, components: input.components, live: input.live?.items ?? [], logo: input.logo, sections: menuItems(input, store).map(([id, label]) => [id, label] as const), files: store.files.map((f) => ({ path: f.path, kind: f.kind, group: f.group, family: f.meta.family ?? null })) })) : ""}</head>
<body>
${iconTemplate()}
<header class="top"><a class="home" href="/">aired</a><span class="crumb">Design systems</span><span class="crumb">${e(t.name)}</span>
<span class="grow"></span>${input.editing === "code" ? `<span class="chip" title="Kept in a repository; edit it there">Synced from code</span>` : ""}${input.isDefault ? `<span class="chip strong">Default</span>` : ""}<span class="chip">${SHARE_CHIP[input.share]}</span>
${input.people ? headerExtras(input.people) : ""}${input.editHref ? `<a class="btn" href="${e(input.editHref)}">${icon("pencil")}<span>Edit in dashboard</span></a>` : input.owner ? `<a class="btn" href="/dashboard#brand/${e(input.slug)}">${icon("pencil")}<span>Edit in dashboard</span></a>` : ""}<a class="btn" href="/ds/${e(input.key)}/export.zip${vParam(input, "?")}" download>${icon("download")}<span>Export ZIP</span></a></header>
${banners(input)}
<div class="wrap"><nav class="side">${input.people ? searchBox() : ""}<div class="themes" role="group" aria-label="Theme"><span class="t-label">Theme</span><span class="t-seg">${themes}</span></div><div class="links">${nav(input, store)}${input.people ? navComments(input.people) : ""}</div></nav>
<main>
<section id="overview">${overviewCover(input, store, theme.id)}<div class="meta"><code>${e(input.slug)}</code> · ${changeLine(input)} · publish with <code>--brand ${e(input.slug)}</code></div><article class="readme">${readme}</article></section>
${sectionsHtml(store)}
${colorsSection(t)}
${typeSection(t)}
${scaleSections(t)}
${componentsSection(input, theme.id)}
${assetsSection(input, store)}
${filesSection(input, store)}
${input.people ? commentsSection(input.people) : ""}
</main></div>${input.scriptNonce && input.live && input.live.items.length > 0 ? `<script nonce="${e(input.scriptNonce)}">${BOOK_SCRIPT}</script>` : ""}</body></html>`;
}

const BOOK_CSS = `
:root{--bg:#f7f7f8;--panel:#fff;--line:#e4e4e7;--text:#111113;--muted:#5b5b63;--soft:#f1f1f3;--mark:#1971c2;--ease:cubic-bezier(.23,1,.32,1);color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0b;--panel:#111113;--line:#26262a;--text:#ededef;--muted:#a1a1a6;--soft:#18181b;--mark:#4dabf7;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit}code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.top{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:10px;padding:12px 20px;background:var(--panel);border-bottom:1px solid var(--line)}
.home{font-weight:700;text-decoration:none}.crumb{color:var(--muted)}.crumb::before{content:"/";margin-right:10px;opacity:.5}.grow{flex:1}
.chip{display:inline-block;padding:2px 8px;border:1px solid var(--line);border-radius:999px;font-size:12px;color:var(--muted);white-space:nowrap}.chip.strong{color:var(--text);background:var(--soft)}
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border:1px solid var(--line);border-radius:8px;text-decoration:none;font-size:13px;line-height:1.4;background:var(--panel);color:var(--text);cursor:pointer;white-space:nowrap;transition:transform 160ms var(--ease),background-color 150ms ease}
.btn:active{transform:scale(.97)}.ico{width:15px;height:15px;flex:none}.btn .ico{color:var(--muted)}.btn .count{margin-left:1px}@media (hover:hover) and (pointer:fine){.btn:hover{background:var(--soft)}}
.btn:focus-visible,.side a:focus-visible,.pill:focus-visible{outline:2px solid var(--mark);outline-offset:2px}
.wrap{display:grid;grid-template-columns:200px 1fr;max-width:1180px;margin:0 auto}
.side{position:sticky;top:57px;z-index:5;align-self:start;display:flex;flex-direction:column;gap:2px;padding:24px 12px}
.links{display:flex;flex-direction:column;gap:1px}.links a{position:relative;padding:6px 10px;border-radius:8px;text-decoration:none;color:var(--muted);transition:background-color 120ms ease,color 120ms ease}.links a.on{color:var(--text);background:var(--soft);font-weight:500}.side a{text-decoration:none}@media (hover:hover) and (pointer:fine){.links a:hover{color:var(--text);background:var(--soft)}}
.themes{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 2px 16px 10px}.t-label{font-size:12px;color:var(--muted)}.t-seg{display:inline-flex;gap:2px;padding:3px;background:var(--soft);border-radius:9px}
.side .pill{padding:3px 10px;border-radius:7px;font-size:12.5px;color:var(--muted);transition:transform 160ms var(--ease),color 120ms ease}.side .pill:active{transform:scale(.96)}.side .pill.on{background:var(--panel);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.08)}
main{padding:24px 28px 120px;min-width:0}section{margin-bottom:56px;scroll-margin-top:72px}
h2{font-size:22px;margin:0 0 6px;letter-spacing:-.01em}h3{font-size:15px;margin:28px 0 8px}.lede{color:var(--muted);margin:0 0 16px}
.sub{color:var(--muted);font-size:12px;margin-left:6px}
.cover{border-radius:16px;overflow:hidden;border:1px solid var(--line)}
.meta{color:var(--muted);margin:10px 2px 20px}
.readme{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:8px 28px 18px;max-width:760px}.readme h1{font-size:26px}.readme h2{font-size:19px;margin-top:22px}
.readme img{max-width:100%}.readme table{display:block;max-width:100%;overflow-x:auto}.readme pre{overflow:auto;background:var(--soft);padding:12px;border-radius:8px}.readme table{border-collapse:collapse}.readme td,.readme th{border:1px solid var(--line);padding:6px 10px}
.tbl{overflow-x:auto;background:var(--panel);border:1px solid var(--line);border-radius:12px}
table.colors{border-collapse:collapse;width:100%}.colors th,.colors td{padding:10px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.colors th{font-size:12px;color:var(--muted);font-weight:600}.colors tr.grp td{background:var(--soft);font-weight:600;font-size:12px;color:var(--muted);padding:6px 14px}
.tok{font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}.use{color:var(--muted);font-size:12.5px;margin-top:3px;max-width:340px;white-space:pre-line}
.role{margin-left:6px;padding:0 6px;border-radius:4px;background:var(--soft);color:var(--mark);font:600 11px system-ui}
.sw-wrap{display:inline-flex;padding:3px;border-radius:7px;border:1px solid var(--line);vertical-align:middle;margin-right:8px}.sw{display:block;width:26px;height:26px;border-radius:5px;box-shadow:inset 0 0 0 1px rgba(127,127,127,.25)}
.cr{display:inline-block;margin-left:8px;padding:1px 6px;border-radius:5px;font-size:11px;font-weight:600}.cr.ok{background:#dcfce7;color:#166534}.cr.mid{background:#fef3c7;color:#92400e}.cr.low{background:#fee2e2;color:#991b1b}
.checks{list-style:none;padding:0;margin:0;display:grid;gap:4px;grid-template-columns:repeat(auto-fill,minmax(min(100%,330px),1fr))}.checks li{padding:6px 10px;background:var(--panel);border:1px solid var(--line);border-radius:8px;font-size:13px;min-width:0;overflow-wrap:anywhere}.checks .pass span:first-child{color:#16a34a}.checks .fail span:first-child{color:#dc2626}
.type-row{display:grid;grid-template-columns:240px minmax(0,1fr);gap:20px;align-items:center;padding:18px 0;border-bottom:1px solid var(--line)}.spec{color:var(--muted);font-size:12.5px;margin-top:3px;font-variant-numeric:tabular-nums}.type-meta .use{margin-top:6px}.type-sample{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scale-row{display:grid;grid-template-columns:220px 1fr;gap:18px;align-items:center;padding:12px 0;border-bottom:1px solid var(--line)}
.scale .scale-cell{display:flex;align-items:center;min-height:56px;padding:8px 10px;border-radius:8px;border:1px solid var(--line);margin-bottom:6px}.tgrp{color:var(--muted);text-transform:none}
.fam{font-size:22px}.op{display:inline-block;width:56px;height:32px;border-radius:6px;background:var(--mark)}
.mv{display:block;position:relative;width:160px;height:14px;border-radius:7px;background:var(--soft)}.mv .dot{position:absolute;left:0;top:1px;width:12px;height:12px;border-radius:50%;background:var(--mark);animation:ds-move 1.2s ease-in-out infinite alternate}
@keyframes ds-move{to{left:calc(100% - 12px)}}@media (prefers-reduced-motion:reduce){.mv .dot{animation:none}}
.bar{display:block;height:14px;background:var(--mark);border-radius:3px;min-width:2px}.rad{display:block;width:72px;height:72px;background:var(--soft);border:2px solid var(--mark)}.shd{display:block;width:120px;height:72px;background:var(--panel);border-radius:10px;margin:8px}
.comp{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:16px}.comp-head{display:flex;gap:10px;align-items:center;margin-bottom:10px}
.comp-frame{display:block;width:100%;border:1px solid var(--line);border-radius:8px;background:#fff}.notes{margin-top:10px;font-size:13px;color:var(--muted)}.notes p{margin:4px 0 0}
.sec-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:6px}.sec-head h2{margin:0}.btn.small{padding:4px 10px;font-size:12px}
.side a.sub-item{padding-left:22px;font-size:13px;color:var(--muted)}
.cover-img{display:block;min-height:0;background:var(--soft)}.cover-img img{display:block;width:100%;max-height:420px;object-fit:cover}
.agroup{margin:18px 0 28px}.agroup h3{margin:0 0 8px}.greadme{color:var(--muted);font-size:13.5px;max-width:720px}.greadme p{margin:4px 0 10px}
.tiles{display:grid;gap:12px}.t-l{grid-template-columns:1fr}.t-m{grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}.t-s{grid-template-columns:repeat(auto-fill,minmax(150px,1fr))}.t-xs{grid-template-columns:repeat(auto-fill,minmax(96px,1fr))}
.tile{margin:0;border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--panel);display:flex;flex-direction:column;min-width:0}
.tile-media{display:flex;align-items:center;justify-content:center;padding:16px;aspect-ratio:4/3}.t-l .tile-media{aspect-ratio:auto;min-height:200px}.t-xs .tile-media{padding:8px;aspect-ratio:1}
.tile-media img{max-width:100%;max-height:100%;object-fit:contain}.t-l .tile-media img{max-height:480px}.tile-media video{width:100%;max-height:100%;border-radius:6px;background:#000}
.checker{background:repeating-conic-gradient(rgba(127,127,127,.12) 0 25%,transparent 0 50%) 0 0/16px 16px}.checker.on-dark{background:#18181b repeating-conic-gradient(rgba(255,255,255,.06) 0 25%,transparent 0 50%) 0 0/16px 16px}
.tile figcaption{font-size:12px;padding:8px 10px;border-top:1px solid var(--line);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.t-xs figcaption{display:none}
.fonts{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.font-card{border:1px solid var(--line);border-radius:12px;padding:14px;background:var(--panel)}.specimen{font-size:26px;line-height:1.2;margin-bottom:8px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.comp.live .comp-head .grow{flex:1}.frame-wrap{position:relative}.frame-failed{display:flex;align-items:center;justify-content:center;min-height:72px;border:1px dashed var(--line);border-radius:8px;color:var(--muted);font-size:13px}
.comp-readme{border:0;padding:4px 2px 0;background:none;max-width:none}.comp-readme h2{font-size:16px}.props-tbl{margin-top:10px;overflow-x:auto}
table.props{border-collapse:collapse;width:100%;font-size:13px}.props th,.props td{padding:7px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}.props th{font-size:12px;color:var(--muted);font-weight:600}
details.use-it{margin-top:10px}details.use-it summary{display:inline-flex;align-items:center;gap:6px;padding:4px 8px 4px 4px;border-radius:7px;cursor:pointer;font-weight:600;font-size:13px;list-style:none;user-select:none}details.use-it summary::-webkit-details-marker{display:none}details.use-it .chev{width:14px;height:14px;color:var(--muted);transition:transform 200ms var(--ease)}details.use-it[open] .chev{transform:rotate(90deg)}@media (hover:hover) and (pointer:fine){details.use-it summary:hover{background:var(--soft)}}.usage{margin-top:8px}.usage-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px}
.usage pre{margin:0;overflow:auto;background:var(--soft);padding:10px 12px;border-radius:8px;font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere}
.copy{display:inline-flex;align-items:center;gap:5px;font:12px system-ui;padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--text);cursor:pointer;transition:transform 160ms var(--ease),color 120ms ease,border-color 120ms ease}.copy .ico{width:13px;height:13px}.copy:active{transform:scale(.96)}.copy.done{color:#16a34a;border-color:color-mix(in srgb,#16a34a 40%,var(--line))}
.dl{display:inline-flex;align-items:center;gap:6px;color:var(--text);text-decoration:none;font-size:13px}.dl .ico{width:14px;height:14px;color:var(--muted)}@media (hover:hover) and (pointer:fine){.dl:hover span{text-decoration:underline;text-underline-offset:2px}.copy:hover{background:var(--soft)}}
.loader{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:6px 14px 14px;margin-bottom:18px}.loader p{margin:8px 0}
.files{list-style:none;padding:0;margin:0;background:var(--panel);border:1px solid var(--line);border-radius:12px}.files li{padding:12px 16px;border-bottom:1px solid var(--line)}.files li:last-child{border-bottom:0}
.ftable{border-collapse:collapse;width:100%}.ftable th,.ftable td{padding:10px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}.ftable th{font-size:12px;color:var(--muted);font-weight:600}.ftable .num{text-align:right;white-space:nowrap}
.fname{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;overflow-wrap:anywhere}.sub.nomargin{margin-left:0}
.banner{max-width:1180px;margin:12px auto 0;padding:10px 16px;border-radius:10px;font-size:13px}.banner.ci{background:#fff4e6;color:#a34700}.banner.ver{background:#e7f5ff;color:#1864ab}.banner a{font-weight:600}
@media (prefers-color-scheme:dark){.banner.ci{background:#3b2410;color:#ffc078}.banner.ver{background:#0f2a40;color:#a5d8ff}}
.wrap{grid-template-columns:224px minmax(0,1fr);max-width:1320px}
main{padding:28px 40px 120px}section{margin-bottom:96px}
section>h2{display:flex;align-items:center;gap:10px;font-size:26px;font-weight:650;letter-spacing:-.02em;line-height:1.2;margin:0 0 8px}
.h-n{display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;background:var(--soft);color:var(--muted);font-size:12px;font-weight:600;letter-spacing:0}
section>.lede{max-width:72ch;font-size:14.5px;line-height:1.6;margin:0 0 24px}
.ghead{display:flex;align-items:baseline;gap:8px;margin:30px 0 12px;font-size:13px;font-weight:600;color:var(--text);text-transform:none;letter-spacing:0}.ghead .sub{margin-left:0}
.cgroup:first-of-type .ghead,.tgroup:first-of-type .ghead{margin-top:6px}
.cgrid,.tgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(212px,1fr));gap:14px}
.ccard,.ttile{display:flex;flex-direction:column;min-width:0;background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:hidden;transition:border-color 150ms ease,box-shadow 200ms ease}
.cs{display:flex;height:96px;border-bottom:1px solid var(--line)}
.cs-half,.tt-half{position:relative;flex:1;min-width:0}.cs-half+.cs-half,.tt-half+.tt-half{box-shadow:inset 1px 0 0 rgba(127,127,127,.2)}
.cs-theme{position:absolute;left:10px;bottom:8px;font:600 10px/1 system-ui;letter-spacing:.06em;text-transform:uppercase;opacity:.72}
.cs-cr{position:absolute;right:8px;bottom:7px;padding:2px 6px;border-radius:5px;font:600 10.5px/1.3 system-ui;background:rgba(255,255,255,.9);color:#166534}.cs-cr.mid{color:#92400e}.cs-cr.low{color:#b91c1c}
.cbody{display:grid;gap:6px;align-content:start;padding:12px 14px 14px;min-width:0}
.cbody .tok{line-height:22px;overflow-wrap:anywhere}.cbody .role{display:inline-block;margin-left:6px;line-height:16px;vertical-align:1px}
.cvals{list-style:none;margin:0;padding:0;display:grid;gap:2px}.cvals li{display:flex;align-items:baseline;gap:8px;min-width:0;font-size:12px}.cvals code{font-size:12px;overflow-wrap:anywhere}.cv-t{flex:none;width:42px;font-size:11.5px;color:var(--muted)}
.ccard .use,.ttile .use{max-width:none;margin:2px 0 0;font-size:12.5px;line-height:1.5;color:var(--muted);white-space:normal}
.pct{font-size:11.5px;color:var(--muted)}
.cwarn{list-style:none;margin:2px 0 0;padding:0;display:grid;gap:3px}.cwarn li{display:flex;align-items:flex-start;gap:6px;font-size:12px;color:#b45309}.cwarn .ico{width:13px;height:13px;margin-top:2px;flex:none}.cwarn code{font-size:11.5px;color:inherit}
.links a{display:flex;align-items:center;gap:9px}.links a .ico{width:16px;height:16px;color:var(--muted);flex:none}.links a.on .ico{color:var(--text)}.links a .n{margin-left:auto;font-size:12px;color:var(--muted)}.links a.sub-item{padding-left:35px}
.ftable tr.fgrp td{padding:14px 14px 6px;background:transparent;font-size:12px;font-weight:600;color:var(--text);border-bottom:1px solid var(--line)}.ftable tr.fgrp td .sub{margin-left:4px}.frow{display:flex;align-items:flex-start;gap:10px}.fico{width:16px;height:16px;margin-top:2px;color:var(--muted)}
.checks-box{margin-top:24px;background:var(--panel);border:1px solid var(--line);border-radius:12px}
.checks-box>summary{display:flex;align-items:center;gap:10px;padding:12px 14px;cursor:pointer;list-style:none;user-select:none;font-size:13.5px}.checks-box>summary::-webkit-details-marker{display:none}
.checks-box .chev{width:14px;height:14px;color:var(--muted);transition:transform 200ms var(--ease)}.checks-box[open] .chev{transform:rotate(90deg)}
.ck-pass,.ck-fail{padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600}.ck-pass{background:#dcfce7;color:#166534}.ck-fail{background:#fee2e2;color:#991b1b}
.checks-box .checks{padding:0 14px 14px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.tgroup+.tgroup{margin-top:8px}.panel .type-row{padding:22px 24px;border-bottom:1px solid var(--line)}.panel .type-row:last-child{border-bottom:0}
.tlist .trow{display:grid;grid-template-columns:minmax(200px,1.3fr) minmax(96px,.55fr) minmax(0,2fr);gap:20px;align-items:center;padding:14px 20px;border-bottom:1px solid var(--line)}.tlist .trow:last-child{border-bottom:0}
.tmeta{min-width:0}.tmeta .use{max-width:none;margin-top:3px}.tval{font-size:12.5px;color:var(--text);overflow-wrap:anywhere}.tviz{min-width:0}
.tlist .bar{display:block;height:10px;min-width:2px;border-radius:999px;background:var(--mark)}
.tt-view{display:flex;height:132px;border-bottom:1px solid var(--line)}.tt-half{display:flex;align-items:center;justify-content:center}
.ttile .rad{width:64px;height:64px;background:color-mix(in srgb,var(--mark) 14%,transparent);border:2px solid var(--mark)}
.ttile .shd{width:104px;height:68px;margin:0;border-radius:12px;background:var(--g,#fff)}
.tt-val{font-size:12px;color:var(--muted);overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.tlist .op{display:block;width:120px;height:28px;border-radius:7px;overflow:hidden;background:repeating-conic-gradient(rgba(127,127,127,.16) 0 25%,transparent 0 50%) 0 0/10px 10px}.tlist .op span{display:block;height:100%;background:var(--mark)}
.tlist .mv{width:100%;max-width:280px}
@media (hover:hover) and (pointer:fine){.ccard:hover,.ttile:hover{border-color:color-mix(in srgb,var(--text) 18%,var(--line));box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px -12px rgba(0,0,0,.18)}.checks-box>summary:hover .chev{color:var(--text)}}
@media (max-width:820px){.banner{margin:12px 16px 0}.wrap{grid-template-columns:1fr}.side{position:static;padding:14px 16px 4px;min-width:0}.links{flex-direction:row;overflow-x:auto;margin:0 -16px;padding:0 16px 6px;scrollbar-width:none;white-space:nowrap}.links::-webkit-scrollbar{display:none}.side a.sub-item{display:none}main{padding:16px 16px 96px}.top{position:static;padding:10px 16px;gap:8px}.crumb{display:none}.type-row,.scale-row{grid-template-columns:1fr}}
@media (max-width:820px){main{padding:16px 16px 96px}section{margin-bottom:64px}section>h2{font-size:22px}.cgrid,.tgrid{grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}.cs{height:72px}.tlist .trow{grid-template-columns:minmax(0,1fr) auto;gap:6px 14px;padding:12px 14px}.tlist .tviz{grid-column:1 / -1}.panel .type-row{padding:16px}}
`;
