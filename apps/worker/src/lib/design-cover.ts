/**
 * The automatic cover of a design system: a 1200×630 card drawn from the
 * system itself (its name and logo, its biggest type style, its tagline,
 * its key colours, its corner radius and a primary button), in one theme.
 * Shown at the top of the brand book when no cover was uploaded, and on its
 * own at /ds/:key/cover for the dashboard's preview.
 *
 * It scales with its box (container query units), so the same markup reads
 * at 1200px in the book and at 300px in a dashboard card.
 *
 * Safety: every colour is a checked token flattened to sRGB hex, every font
 * stack comes from familyStackOf (checked names), every length from a
 * checked token; the name and tagline are escaped text. The logo is an
 * aired-made URL shown in <img>. No script.
 */
import { contrast, isDark, onColor } from "./brand-kit.ts";
import {
  backgroundOf,
  colorIn,
  familyStackOf,
  flatten,
  type SystemTokens,
  type TypeStyle,
} from "./design-system.ts";
import { escapeHtml as e } from "./doc-render.ts";

export type CoverInput = {
  tokens: SystemTokens;
  themeId: string;
  readme: string | null;
  /** The logo for this theme's ground (light logo on a light ground), as an aired URL, already escaped for an attribute; or null. */
  logoSrc: string | null;
};

const hex7 = (v: string | null): string | null => (v !== null && /^#[0-9a-f]{6}/i.test(v) ? v.slice(0, 7).toLowerCase() : null);

function rgb(h: string): [number, number, number] {
  return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
}
const dist = (a: string, b: string): number => {
  const [r1, g1, b1] = rgb(a);
  const [r2, g2, b2] = rgb(b);
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
};
/** How colourful a colour is, 0–1 (max − min channel). */
const chroma = (h: string): number => {
  const c = rgb(h);
  return (Math.max(...c) - Math.min(...c)) / 255;
};

/** The colour a token name resolves to in this theme, flattened over the ground, as #rrggbb. */
function solid(t: SystemTokens, name: string | null, themeId: string, ground: string): string | null {
  const v = colorIn(t, name, themeId);
  return v === null ? null : hex7(flatten(v, ground));
}

/** A quieter surface for the right-hand panel: the closest other surface/background colour to the ground, else a tint of it. */
function panelColor(t: SystemTokens, themeId: string, ground: string, text: string): string {
  let best: { hex: string; d: number } | null = null;
  for (const c of t.colors) {
    if (c.name === t.roles.background || !/^(surface|bg|background|canvas|base|neutral|gray|grey|paper)([-_.]|$)/i.test(c.name)) continue;
    if (/(inverse|stage|overlay|nav|scrim|sunken)/i.test(c.name)) continue;
    const h = solid(t, c.name, themeId, ground);
    if (h === null || h === ground) continue;
    const d = dist(h, ground);
    if (d < 4 || d > 60) continue;
    if (best === null || d < best.d) best = { hex: h, d };
  }
  if (best !== null) return best.hex;
  return hex7(flatten(`${text}0f`, ground)) ?? ground;
}

/** A secondary text colour: a muted/secondary text token if there is one that still reads, else the text colour. */
function mutedColor(t: SystemTokens, themeId: string, ground: string, text: string): string {
  for (const c of t.colors) {
    if (!/(secondary|muted|subtle|soft)/i.test(c.name) || !/^(text|ink|fg|foreground|copy|content|label)([-_.]|$)/i.test(c.name)) continue;
    const h = solid(t, c.name, themeId, ground);
    if (h !== null && contrast(h, ground) >= 4.5) return h;
  }
  return text;
}

/** Up to six colours that tell the system apart: primary, accent, then the most colourful distinct ones, then the text colour. */
function keyColors(t: SystemTokens, themeId: string, ground: string, text: string): Array<{ name: string; hex: string }> {
  const out: Array<{ name: string; hex: string }> = [];
  const push = (name: string | null) => {
    if (name === null || out.length >= 6) return;
    const h = solid(t, name, themeId, ground);
    if (h === null || dist(h, ground) < 24 || out.some((o) => o.name === name || dist(o.hex, h) < 36)) return;
    out.push({ name, hex: h });
  };
  push(t.roles.primary);
  push(t.roles.accent);
  const rest = t.colors
    .filter((c) => !/(hover|pressed|active|disabled|overlay|alpha|scrim)/i.test(c.name))
    .map((c) => ({ name: c.name, hex: solid(t, c.name, themeId, ground) }))
    .filter((c): c is { name: string; hex: string } => c.hex !== null)
    .sort((a, b) => chroma(b.hex) - chroma(a.hex));
  // Brand colours before status colours (success, warning …) and before variants made for another ground (…-on-stage).
  const status = /(^|[-_.])(status|success|warning|danger|error|info|positive|negative|critical)([-_.]|$)/i;
  const variant = /(^|[-_.])on([-_.]|$)/i;
  for (const c of rest) if (chroma(c.hex) > 0.12 && !status.test(c.name) && !variant.test(c.name)) push(c.name);
  push(t.roles.text);
  for (const c of rest) if (chroma(c.hex) > 0.12 && !variant.test(c.name)) push(c.name);
  if (out.length < 3) for (const c of rest) push(c.name);
  void text;
  return out;
}

/** The biggest type style, for the name. */
function displayStyle(t: SystemTokens): TypeStyle | null {
  let best: TypeStyle | null = null;
  let size = 0;
  for (const s of t.type) {
    const px = parseFloat(String(s.size));
    const n = /rem$/.test(String(s.size)) ? px * 16 : px;
    if (Number.isFinite(n) && n > size) { size = n; best = s; }
  }
  return best;
}

/** The README's tagline: a "Tagline:" line, else its first plain sentence; at most 120 characters, Markdown marks removed. */
export function taglineOf(readme: string | null): string | null {
  if (readme === null) return null;
  const clean = (s: string) => s.replace(/[*_`#>]+/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  const lines = readme.split("\n", 400);
  for (const l of lines) {
    // "Tagline: …" or "**Tagline:** …", by plain scanning.
    const low = l.trim().replace(/^\*\*/, "").toLowerCase();
    if (!low.startsWith("tagline")) continue;
    const colon = l.indexOf(":");
    if (colon === -1) continue;
    const v = clean(l.slice(colon + 1));
    if (v !== "") return v.length > 120 ? `${v.slice(0, 117)}…` : v;
  }
  for (const l of lines) {
    const s = l.trim();
    if (s === "" || /^(#|[-*+] |\d+\.|\||>|```|<)/.test(s)) continue;
    const first = clean(s).split(/(?<=[.!?])\s/)[0] ?? "";
    if (first.length >= 12) return first.length > 120 ? `${first.slice(0, 117)}…` : first;
  }
  return null;
}

/** The radius buttons and cards take: a pill-ish token when the system has one, else the largest radius up to 28px, else 10px. */
function radii(t: SystemTokens): { button: string; card: string } {
  const px = (v: string) => {
    const n = parseFloat(v);
    return /rem$/.test(v) ? n * 16 : n;
  };
  const vals = t.radii.map((r) => ({ name: r.name, v: typeof r.value === "string" ? r.value : Object.values(r.value)[0] ?? "" })).filter((r) => r.v !== "");
  const pill = vals.find((r) => /pill|full|round(ed)?$/i.test(r.name) || px(r.v) >= 999);
  const cardish = vals.map((r) => px(r.v)).filter((n) => Number.isFinite(n) && n > 0 && n <= 28).sort((a, b) => b - a)[0];
  const card = cardish !== undefined ? `${cardish}px` : "14px";
  return { button: pill !== undefined ? "999px" : card, card };
}

/** The cover's markup (a scalable 1200×630 box). Its CSS is COVER_CSS. */
export function autoCoverHtml(input: CoverInput): string {
  const t = input.tokens;
  const ground = hex7(backgroundOf(t, input.themeId)) ?? "#ffffff";
  const dark = isDark(ground);
  const text = solid(t, t.roles.text, input.themeId, ground) ?? (dark ? "#f2f2f3" : "#111113");
  const muted = mutedColor(t, input.themeId, ground, text);
  const panel = panelColor(t, input.themeId, ground, text);
  const primary = solid(t, t.roles.primary, input.themeId, ground) ?? (dark ? "#f2f2f3" : "#111113");
  const onPrimaryName = t.roles.primary !== null && t.colors.some((c) => c.name === `on-${t.roles.primary}`) ? `on-${t.roles.primary}` : null;
  const onPrimary = (onPrimaryName !== null ? solid(t, onPrimaryName, input.themeId, primary) : null) ?? onColor(primary);
  const line = hex7(flatten(`${text}1f`, panel)) ?? panel;
  const disp = displayStyle(t);
  const headStack = familyStackOf(t, disp?.family ?? t.fonts.heading);
  const bodyStack = familyStackOf(t, t.fonts.body);
  const weight = disp !== null ? e(String(disp.weight)) : "700";
  const tracking = disp !== null && disp.letterSpacing !== "" && disp.letterSpacing !== "0" ? e(String(disp.letterSpacing)) : "-0.02em";
  const tagline = taglineOf(input.readme);
  const r = radii(t);
  const chips = keyColors(t, input.themeId, ground, text)
    .map((c) => `<li><span class="cv-dot" style="background:${c.hex}"></span><span class="cv-cn">${e(c.name)}</span></li>`)
    .join("");
  // A long name steps down so it stays on two lines.
  const nameSize = t.name.length > 22 ? 6.2 : t.name.length > 14 ? 7.6 : 9.2;
  const brand = input.logoSrc !== null ? `<img class="cv-logo" src="${input.logoSrc}" alt="">` : `<span class="cv-mark" style="background:${primary}"></span>`;
  return `<div class="cover cv" role="img" aria-label="${e(t.name)} design system cover" style="--cv-bg:${ground};--cv-fg:${text};--cv-mu:${muted};--cv-pn:${panel};--cv-ln:${line};--cv-pr:${primary};--cv-on:${onPrimary};--cv-rb:${r.button};--cv-rc:${r.card};color-scheme:${dark ? "dark" : "light"}">
<div class="cv-in">
<div class="cv-left">
<div class="cv-top">${brand}<span class="cv-kicker" style="font-family:${e(bodyStack)}">Design system</span></div>
<div class="cv-name" style="font-family:${e(headStack)};font-weight:${weight};letter-spacing:${tracking};font-size:${nameSize}cqw">${e(t.name)}</div>
${tagline !== null ? `<p class="cv-tag" style="font-family:${e(bodyStack)}">${e(tagline)}</p>` : ""}
${chips !== "" ? `<ul class="cv-chips" style="font-family:${e(bodyStack)}">${chips}</ul>` : ""}
</div>
<div class="cv-right" aria-hidden="true">
<div class="cv-card">
<div class="cv-aa" style="font-family:${e(headStack)};font-weight:${weight};letter-spacing:${tracking}">Aa</div>
<div class="cv-fonts" style="font-family:${e(bodyStack)}">${e(fontLabel(t, disp?.family ?? t.fonts.heading))}${fontLabel(t, t.fonts.body) !== fontLabel(t, disp?.family ?? t.fonts.heading) ? ` · ${e(fontLabel(t, t.fonts.body))}` : ""}</div>
<div class="cv-btns" style="font-family:${e(bodyStack)}"><span class="cv-btn">Primary</span><span class="cv-btn ghost">Secondary</span></div>
</div>
</div>
</div></div>`;
}

/** A font's display name: a family key's first font, or the name as written. */
function fontLabel(t: SystemTokens, ref: string): string {
  const fam = t.families.find((f) => f.key === ref);
  const first = (fam?.stack ?? ref).split(",")[0] ?? ref;
  return first.replace(/["']/g, "").trim() || ref;
}

/** The cover's styles. Sized in container units so it scales with its box. */
export const COVER_CSS = `
.cv{container-type:inline-size;position:relative;width:100%;aspect-ratio:1200/630;overflow:hidden;background:var(--cv-bg);color:var(--cv-fg);border-radius:16px;border:1px solid var(--line,rgba(127,127,127,.25))}
.cv-in{position:absolute;inset:0;display:grid;grid-template-columns:1.25fr 1fr}
.cv-left{display:flex;flex-direction:column;padding:5.2cqw 4.6cqw 4.4cqw;min-width:0}
.cv-top{display:flex;align-items:center;gap:1.4cqw}
.cv-logo{display:block;height:2.6cqw;max-width:18cqw;object-fit:contain;object-position:left center}
.cv-mark{display:block;width:2.6cqw;height:2.6cqw;border-radius:30%}
.cv-kicker{font-size:1.25cqw;letter-spacing:.08em;text-transform:uppercase;color:var(--cv-mu);font-weight:600}
.cv-name{margin-top:auto;line-height:.98;overflow-wrap:anywhere;text-wrap:balance;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;padding-bottom:.08em}
.cv-tag{margin:1.6cqw 0 0;max-width:42cqw;font-size:1.75cqw;line-height:1.35;color:var(--cv-mu);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cv-chips{list-style:none;margin:3cqw 0 0;padding:0;display:flex;flex-wrap:wrap;gap:1.6cqw 2.2cqw}
.cv-chips li{display:flex;align-items:center;gap:.8cqw;min-width:0}
.cv-dot{display:block;width:2.4cqw;height:2.4cqw;border-radius:50%;box-shadow:inset 0 0 0 1px rgba(127,127,127,.28)}
.cv-cn{font-size:1.1cqw;color:var(--cv-mu);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;max-width:14cqw;overflow:hidden;text-overflow:ellipsis}
.cv-right{background:var(--cv-pn);display:flex;align-items:center;justify-content:center;padding:4cqw}
.cv-card{width:100%;max-width:34cqw;background:var(--cv-bg);border:1px solid var(--cv-ln);border-radius:var(--cv-rc);padding:3cqw 3cqw 3.2cqw;display:flex;flex-direction:column;gap:1.2cqw}
.cv-aa{font-size:11cqw;line-height:1;color:var(--cv-fg)}
.cv-fonts{font-size:1.25cqw;color:var(--cv-mu)}
.cv-btns{display:flex;gap:1.2cqw;margin-top:1.4cqw;flex-wrap:wrap}
.cv-btn{display:inline-flex;align-items:center;padding:1cqw 2.2cqw;border-radius:var(--cv-rb);background:var(--cv-pr);color:var(--cv-on);font-size:1.4cqw;font-weight:600;border:1px solid var(--cv-pr)}
.cv-btn.ghost{background:transparent;color:var(--cv-pr)}
@container (max-width:520px){.cv-in{grid-template-columns:1fr}.cv-right{display:none}.cv-name{font-size:14cqw!important}.cv-tag{font-size:3.4cqw;max-width:none}.cv-cn{display:none}.cv-dot{width:5cqw;height:5cqw}.cv-kicker{font-size:2.6cqw}.cv-logo,.cv-mark{height:5.2cqw}.cv-mark{width:5.2cqw}.cv-left{padding:7cqw}}
`;

/** The cover alone, as a page (for /ds/:key/cover): no script, the system's fonts, filling its frame. */
export function coverPage(html: string, fontHrefs: string[]): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
${fontHrefs.map((h) => `<link rel="stylesheet" href="${h}">`).join("")}
<style>html,body{margin:0;height:100%;background:transparent}body{display:flex;align-items:center}${COVER_CSS}.cv{border:0;border-radius:0}</style></head><body>${html}</body></html>`;
}
