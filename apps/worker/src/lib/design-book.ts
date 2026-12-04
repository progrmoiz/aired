/**
 * A design system's brand book page (GET /ds/:key, routes/design-systems.ts),
 * laid out like Claude's design-system viewer: Overview (a cover and the
 * README), Colors (a table per theme with swatches and contrast badges),
 * Typography, Spacing, Corner radius, Shadows, Components (live previews),
 * Assets and Files.
 *
 * The page runs no script of its own unless it has live previews (its CSP
 * says so). Everything the owner wrote is escaped; the README goes through
 * aired's Markdown renderer with raw HTML off; colours, sizes and fonts come
 * from checked tokens. Snippet previews are separate documents in
 * `<iframe sandbox="">` frames (no script, no same-origin, no forms, no
 * popups), each served with its own sandboxing CSP. Live component previews
 * run React in `<iframe sandbox="allow-scripts">` frames (still no
 * same-origin, forms or popups) under their own strict CSP
 * (routes/design-components.ts); only then does this page run one small
 * script by nonce, to size those frames and copy usage snippets. Editing
 * happens in the dashboard; this page is read-only, for the
 * owner (by the system's id, signed in) or anyone with the share link.
 */

import { escapeHtml, renderMarkdown } from "./doc-render.ts";
import { fontStack, isDark, type LogoRef } from "./brand-kit.ts";
import {
  backgroundOf,
  colorIn,
  contrastReport,
  isTextToken,
  pickTheme,
  swatchContrast,
  systemFontsHref,
  type Component,
  type SystemTokens,
} from "./design-system.ts";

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
  share: "private" | "link";
  theme?: string | null;
  updatedAt: number;
  /** Live components (routes/design-components.ts bookLive), or null/absent for none. */
  live?: BookLive | null;
  /** The nonce of the one small script the page runs when it has live previews (frame heights, copy buttons). */
  scriptNonce?: string | null;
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

/** The brand book page's CSP: no script anywhere, styles inline, Google Fonts, images and frames from aired only. */
export const BOOK_CSP =
  "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

/**
 * The book's CSP when it frames live previews: the same, plus one script by
 * nonce (bookScript) that sizes each preview frame to what it reports and
 * runs the Copy buttons. The previews run their own scripts in frames with
 * sandbox="allow-scripts" and no same-origin (routes/design-components.ts).
 */
export const bookCspWithScript = (nonce: string): string => `${BOOK_CSP}; script-src 'nonce-${nonce}'`;

/** A component preview's CSP: a sandboxed document that loads only fonts and draws only styles. */
export const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; base-uri 'none'; form-action 'none'; sandbox";

const e = escapeHtml;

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

function badge(ratio: number): string {
  const cls = ratio >= 4.5 ? "ok" : ratio >= 3 ? "mid" : "low";
  return `<span class="cr ${cls}" title="Contrast on this theme's background">${ratio >= 4.5 ? "✓ " : ""}${ratio.toFixed(1)}:1</span>`;
}

function cover(t: SystemTokens, themeId: string): string {
  const pick = [t.roles.primary, t.roles.accent, t.roles.text, ...t.colors.map((c) => c.name)]
    .filter((n, i, all): n is string => n !== null && all.indexOf(n) === i)
    .map((n) => colorIn(t, n, themeId))
    .filter((v): v is string => v !== null && v.length === 7)
    .filter((v, i, all) => all.indexOf(v) === i && v !== backgroundOf(t, themeId))
    .slice(0, 4);
  const bg = backgroundOf(t, themeId);
  const blocks = pick.map((hex, i) => `<span class="blk b${i}" style="background:${hex}"></span>`).join("");
  return `<div class="cover" style="background:${bg};color:${colorIn(t, t.roles.text, themeId)?.slice(0, 7) ?? (isDark(bg) ? "#ededef" : "#111113")}">
<div class="cover-name" style="font-family:${e(fontStack(t.fonts.heading))}">${e(t.name)}</div>
<div class="cover-blocks">${blocks}</div></div>`;
}

function colorsSection(t: SystemTokens): string {
  const head = t.themes.map((th) => `<th>${e(th.name)}<span class="sub">${e(th.id)}</span></th>`).join("");
  const groups = new Map<string, typeof t.colors>();
  for (const c of t.colors) groups.set(c.group || "Colours", [...(groups.get(c.group || "Colours") ?? []), c]);
  let rows = "";
  for (const [group, list] of groups) {
    rows += `<tr class="grp"><td colspan="${t.themes.length + 1}">${e(group)}</td></tr>`;
    for (const c of list) {
      const roles = (Object.entries(t.roles) as Array<[string, string | null]>).filter(([, v]) => v === c.name).map(([k]) => `<span class="role">${e(k)}</span>`).join("");
      const cells = t.themes
        .map((th) => {
          const v = c.value[th.id] ?? "";
          const bg = backgroundOf(t, th.id);
          return `<td><span class="sw-wrap" style="background:${bg}"><span class="sw" style="background:${v}"></span></span><code>${e(v)}</code>${isTextToken(t, c.name) || c.name === t.roles.primary ? badge(swatchContrast(t, c.name, th.id)) : ""}</td>`;
        })
        .join("");
      rows += `<tr><td><div class="tok">${e(c.name)}${roles}</div>${c.usage !== "" ? `<div class="use">${e(c.usage)}</div>` : ""}</td>${cells}</tr>`;
    }
  }
  const checks = contrastReport(t)
    .map((c) => `<li class="${c.pass ? "pass" : "fail"}"><span>${c.pass ? "✓" : "✕"}</span> <code>${e(c.fg)}</code> on <code>${e(c.bg)}</code> · ${e(c.theme)} · <b>${c.ratio.toFixed(2)}:1</b> <span class="sub">needs ${c.min}:1</span></li>`)
    .join("");
  return `<section id="colors"><h2>Colors</h2><p class="lede">${t.colors.length} colours in ${t.themes.length} theme${t.themes.length === 1 ? "" : "s"}. Text colours and the primary colour show their contrast on that theme's background (4.5:1 or more reads well).</p>
<div class="tbl"><table class="colors"><thead><tr><th>Name</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>
<h3>Contrast checks</h3><ul class="checks">${checks || "<li>No text colours to check.</li>"}</ul></section>`;
}

function typeSection(t: SystemTokens): string {
  if (t.type.length === 0) {
    return `<section id="typography"><h2>Typography</h2><p class="lede">Headings in <b>${e(t.fonts.heading)}</b>, body in <b>${e(t.fonts.body)}</b>. No type styles yet.</p></section>`;
  }
  const rows = t.type
    .map(
      (s) => `<div class="type-row"><div class="type-meta"><div class="tok">${e(s.name)}</div><span class="chip">${e(s.family)} · ${s.size} · ${s.weight}</span><div class="sub">line ${s.lineHeight} · tracking ${s.letterSpacing}em${s.group !== "" ? ` · ${e(s.group)}` : ""}</div>${s.usage !== "" ? `<div class="use">${e(s.usage)}</div>` : ""}</div>
<div class="type-sample" style="font-family:${e(fontStack(s.family))};font-size:${Math.min(s.size, 72)}px;font-weight:${s.weight};line-height:${s.lineHeight};letter-spacing:${s.letterSpacing}em">The quick brown fox jumps over the lazy dog</div></div>`,
    )
    .join("");
  return `<section id="typography"><h2>Typography</h2><p class="lede">Headings in <b>${e(t.fonts.heading)}</b>, body in <b>${e(t.fonts.body)}</b>, code in <b>${e(t.fonts.mono)}</b>.</p>${rows}</section>`;
}

function scaleSection(id: string, title: string, list: Array<{ name: string; value: number | string; usage: string }>, draw: (v: number | string) => string): string {
  const rows = list.map((s) => `<div class="scale-row"><div class="tok">${e(s.name)}<span class="sub">${e(typeof s.value === "number" ? `${s.value}px` : s.value)}</span>${s.usage !== "" ? `<div class="use">${e(s.usage)}</div>` : ""}</div>${draw(s.value)}</div>`).join("");
  return `<section id="${id}"><h2>${title}</h2>${rows || `<p class="lede">None yet.</p>`}</section>`;
}

/** A component README for its card: a leading "# <Name>" isn't repeated; raw HTML is off. */
function componentReadme(name: string, readme: string): string {
  const text = readme.replace(/^\s*#\s+(.{1,80})\n/, (m, title: string) => (title.trim().toLowerCase() === name.toLowerCase() ? "" : m));
  return text.trim() === "" ? "" : `<div class="readme comp-readme">${renderMarkdown(text)}</div>`;
}

function copyBlock(label: string, text: string): string {
  return `<div class="usage"><div class="usage-head"><span class="sub">${e(label)}</span><button type="button" class="copy" data-copy>Copy</button></div><pre><code>${e(text)}</code></pre></div>`;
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
    return `<div class="comp live" id="component-${e(c.name)}"><div class="comp-head"><div class="tok">${e(c.name)}</div>${c.subtitle !== "" ? `<span class="sub">${e(c.subtitle)}</span>` : ""}<span class="grow"></span><span class="chip">React</span></div>
${frame}
${componentReadme(c.name, c.readme)}${props}
<details class="use"><summary>Use it</summary>${copyBlock("React", c.usage.react)}${copyBlock("Any HTML page, no build", c.usage.element)}</details></div>`;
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
if(!pre||!navigator.clipboard)return;navigator.clipboard.writeText(pre.textContent||"").then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy"},1500)},function(){})});
})();`;

function componentsSection(input: BookInput, themeId: string): string {
  const live = input.live !== undefined && input.live !== null && input.live.items.length > 0 ? input.live : null;
  if (input.components.length === 0 && live === null) return `<section id="components"><h2>Components</h2><p class="lede">No components yet.</p></section>`;
  if (input.components.length === 0 && live !== null) return `<section id="components"><h2>Components</h2>${liveSection(input, live, themeId)}</section>`;
  const rows = input.components
    .map(
      (c) => `<div class="comp"><div class="comp-head"><div class="tok">${e(c.name)}</div>${c.group !== "" ? `<span class="chip">${e(c.group)}</span>` : ""}</div>
<iframe class="comp-frame" sandbox="" loading="lazy" referrerpolicy="no-referrer" title="${e(c.name)} preview" style="height:${c.height}px" src="/ds/${e(input.key)}/components/${e(c.slug)}/preview?theme=${e(themeId)}"></iframe>
${c.usage !== "" ? `<div class="notes"><b>Usage notes</b><p>${e(c.usage).replace(/\n/g, "<br>")}</p></div>` : ""}</div>`,
    )
    .join("");
  const snippets = `<p class="lede">${live !== null ? "HTML snippets" : "Live previews"} in the ${e(themeId)} theme. Each runs in a sandboxed frame.</p>${rows}`;
  return `<section id="components"><h2>Components</h2>${live !== null ? `${liveSection(input, live, themeId)}<h3>HTML snippets</h3>${snippets}` : snippets}</section>`;
}

function assetsSection(input: BookInput): string {
  const tile = (variant: "light" | "dark") => {
    const ref = input.logo[variant];
    const bg = variant === "light" ? "#ffffff" : "#0b0b0d";
    return `<figure class="asset" style="background:${bg}">${ref !== null ? `<img src="/brand/${e(input.systemId)}/${variant}?v=${e(ref.hash)}" alt="${e(input.tokens.name)} logo for ${variant} backgrounds">` : `<span class="sub">No ${variant} logo</span>`}<figcaption>Logo · ${variant} backgrounds${ref !== null ? ` · ${e(ref.type.slice(6))}` : ""}</figcaption></figure>`;
  };
  return `<section id="assets"><h2>Assets</h2><div class="assets">${tile("light")}${tile("dark")}</div></section>`;
}

function filesSection(input: BookInput): string {
  const base = `/ds/${e(input.key)}`;
  const files = [
    ["README.md", "Document · shown in Overview"],
    ["tokens.json", "Data file · shown in Colors, Typography, Spacing"],
    ["tokens.css", "Generated from tokens.json: CSS variables per theme"],
    ["export.zip", "Everything: README, tokens, logos, components"],
  ];
  return `<section id="files"><h2>Files</h2><ul class="files">${files.map(([f, d]) => `<li><a href="${base}/${f}" download>${f}</a><span class="sub">${d}</span></li>`).join("")}</ul></section>`;
}

/** The brand book page. */
export function bookHtml(input: BookInput): string {
  const t = input.tokens;
  const theme = pickTheme(t, input.theme ?? null);
  const fonts = systemFontsHref(t);
  const readme = input.readme !== null && input.readme.trim() !== "" ? renderMarkdown(input.readme) : `<p class="lede">No README yet.${input.owner ? " Write one in the dashboard: agents read it before they make anything." : ""}</p>`;
  const themes = t.themes.map((th) => `<a class="pill${th.id === theme.id ? " on" : ""}" href="?theme=${e(th.id)}">${e(th.name)}</a>`).join("");
  const updated = new Date(input.updatedAt).toISOString().slice(0, 10);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${e(t.name)} · design system · aired</title>
${fonts !== null ? `<link rel="stylesheet" href="${fonts}">` : ""}
<style>${BOOK_CSS}</style></head>
<body>
<header class="top"><a class="home" href="/">aired</a><span class="crumb">Design systems</span><span class="crumb">${e(t.name)}</span>
<span class="grow"></span>${input.isDefault ? `<span class="chip strong">Default</span>` : ""}<span class="chip">${input.share === "link" ? "Shared by link · read-only" : "Private"}</span>
${input.owner ? `<a class="btn" href="/dashboard#brand/${e(input.slug)}">Edit in dashboard</a>` : ""}<a class="btn" href="/ds/${e(input.key)}/export.zip" download>Export ZIP</a></header>
<div class="wrap"><nav class="side"><div class="themes"><span class="sub">Theme</span>${themes}</div>${NAV.map(([id, label]) => `<a href="#${id}">${label}${id === "files" ? ` <span class="sub">4</span>` : ""}</a>`).join("")}</nav>
<main>
<section id="overview">${cover(t, theme.id)}<div class="meta"><code>${e(input.slug)}</code> · updated ${updated} · publish with <code>--brand ${e(input.slug)}</code></div><article class="readme">${readme}</article></section>
${colorsSection(t)}
${typeSection(t)}
${scaleSection("spacing", "Spacing", t.spacing, (v) => `<span class="bar" style="width:${Math.min(Number(v), 400)}px"></span>`)}
${scaleSection("radius", "Corner radius", t.radii, (v) => `<span class="rad" style="border-radius:${Math.min(Number(v), 999)}px"></span>`)}
${scaleSection("shadows", "Shadows", t.shadows, (v) => `<span class="shd" style="box-shadow:${String(v)}"></span>`)}
${componentsSection(input, theme.id)}
${assetsSection(input)}
${filesSection(input)}
</main></div>${input.scriptNonce && input.live && input.live.items.length > 0 ? `<script nonce="${e(input.scriptNonce)}">${BOOK_SCRIPT}</script>` : ""}</body></html>`;
}

const BOOK_CSS = `
:root{--bg:#f7f7f8;--panel:#fff;--line:#e4e4e7;--text:#111113;--muted:#5b5b63;--soft:#f1f1f3;--mark:#1971c2;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0b;--panel:#111113;--line:#26262a;--text:#ededef;--muted:#a1a1a6;--soft:#18181b;--mark:#4dabf7;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:inherit}code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.top{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;padding:12px 20px;background:var(--panel);border-bottom:1px solid var(--line)}
.home{font-weight:700;text-decoration:none}.crumb{color:var(--muted)}.crumb::before{content:"/";margin-right:10px;opacity:.5}.grow{flex:1}
.chip{display:inline-block;padding:2px 8px;border:1px solid var(--line);border-radius:999px;font-size:12px;color:var(--muted);white-space:nowrap}.chip.strong{color:var(--mark);border-color:var(--mark)}
.btn{padding:6px 12px;border:1px solid var(--line);border-radius:8px;text-decoration:none;font-size:13px;background:var(--soft)}
.wrap{display:grid;grid-template-columns:200px 1fr;max-width:1180px;margin:0 auto}
.side{position:sticky;top:57px;align-self:start;display:flex;flex-direction:column;gap:2px;padding:24px 12px}
.side a{padding:6px 10px;border-radius:8px;text-decoration:none}.side a:hover{background:var(--soft)}
.themes{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:14px}.pill{padding:3px 9px!important;border:1px solid var(--line);font-size:12px}.pill.on{background:var(--text);color:var(--bg);border-color:var(--text)}
main{padding:24px 28px 120px;min-width:0}section{margin-bottom:56px;scroll-margin-top:72px}
h2{font-size:22px;margin:0 0 6px;letter-spacing:-.01em}h3{font-size:15px;margin:28px 0 8px}.lede{color:var(--muted);margin:0 0 16px}
.sub{color:var(--muted);font-size:12px;margin-left:6px}
.cover{display:grid;grid-template-columns:1fr 1fr;min-height:260px;border-radius:16px;overflow:hidden;border:1px solid var(--line)}
.cover-name{align-self:end;padding:32px;font-size:44px;font-weight:700;letter-spacing:-.02em;line-height:1.05;overflow-wrap:anywhere}
.cover-blocks{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr}.blk{display:block}.blk.b0{grid-row:span 2}
.meta{color:var(--muted);margin:10px 2px 20px}
.readme{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:8px 28px 18px;max-width:760px}.readme h1{font-size:26px}.readme h2{font-size:19px;margin-top:22px}
.readme img{max-width:100%}.readme pre{overflow:auto;background:var(--soft);padding:12px;border-radius:8px}.readme table{border-collapse:collapse}.readme td,.readme th{border:1px solid var(--line);padding:6px 10px}
.tbl{overflow-x:auto;background:var(--panel);border:1px solid var(--line);border-radius:12px}
table.colors{border-collapse:collapse;width:100%}.colors th,.colors td{padding:10px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.colors th{font-size:12px;color:var(--muted);font-weight:600}.colors tr.grp td{background:var(--soft);font-weight:600;font-size:12px;color:var(--muted);padding:6px 14px}
.tok{font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}.use{color:var(--muted);font-size:12.5px;margin-top:3px;max-width:340px;white-space:pre-line}
.role{margin-left:6px;padding:0 6px;border-radius:4px;background:var(--soft);color:var(--mark);font:600 11px system-ui}
.sw-wrap{display:inline-flex;padding:3px;border-radius:7px;border:1px solid var(--line);vertical-align:middle;margin-right:8px}.sw{display:block;width:26px;height:26px;border-radius:5px;box-shadow:inset 0 0 0 1px rgba(127,127,127,.25)}
.cr{display:inline-block;margin-left:8px;padding:1px 6px;border-radius:5px;font-size:11px;font-weight:600}.cr.ok{background:#dcfce7;color:#166534}.cr.mid{background:#fef3c7;color:#92400e}.cr.low{background:#fee2e2;color:#991b1b}
.checks{list-style:none;padding:0;margin:0;display:grid;gap:4px}.checks li{padding:6px 10px;background:var(--panel);border:1px solid var(--line);border-radius:8px}.checks .pass span:first-child{color:#16a34a}.checks .fail span:first-child{color:#dc2626}
.type-row{display:grid;grid-template-columns:220px 1fr;gap:18px;align-items:center;padding:16px 0;border-bottom:1px solid var(--line)}.type-sample{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.scale-row{display:grid;grid-template-columns:220px 1fr;gap:18px;align-items:center;padding:12px 0;border-bottom:1px solid var(--line)}
.bar{display:block;height:14px;background:var(--mark);border-radius:3px;min-width:2px}.rad{display:block;width:72px;height:72px;background:var(--soft);border:2px solid var(--mark)}.shd{display:block;width:120px;height:72px;background:var(--panel);border-radius:10px;margin:8px}
.comp{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px;margin-bottom:16px}.comp-head{display:flex;gap:10px;align-items:center;margin-bottom:10px}
.comp-frame{display:block;width:100%;border:1px solid var(--line);border-radius:8px;background:#fff}.notes{margin-top:10px;font-size:13px;color:var(--muted)}.notes p{margin:4px 0 0}
.comp.live .comp-head .grow{flex:1}.frame-wrap{position:relative}.frame-failed{display:flex;align-items:center;justify-content:center;min-height:72px;border:1px dashed var(--line);border-radius:8px;color:var(--muted);font-size:13px}
.comp-readme{border:0;padding:4px 2px 0;background:none;max-width:none}.comp-readme h2{font-size:16px}.props-tbl{margin-top:10px}
table.props{border-collapse:collapse;width:100%;font-size:13px}.props th,.props td{padding:7px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}.props th{font-size:12px;color:var(--muted);font-weight:600}
details.use{margin-top:10px}details.use summary{cursor:pointer;font-weight:600;font-size:13px}.usage{margin-top:8px}.usage-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:4px}
.usage pre{margin:0;overflow:auto;background:var(--soft);padding:10px 12px;border-radius:8px;font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere}
.copy{font:12px system-ui;padding:3px 9px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--text);cursor:pointer}
.loader{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:6px 14px 14px;margin-bottom:18px}.loader p{margin:8px 0}
.assets{display:grid;grid-template-columns:1fr 1fr;gap:16px}.asset{margin:0;border:1px solid var(--line);border-radius:12px;min-height:160px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:20px}
.asset img{max-width:70%;max-height:90px}.asset figcaption{font-size:12px;color:#888}
.files{list-style:none;padding:0;margin:0;background:var(--panel);border:1px solid var(--line);border-radius:12px}.files li{padding:12px 16px;border-bottom:1px solid var(--line)}.files li:last-child{border-bottom:0}
@media (max-width:820px){.wrap{grid-template-columns:1fr}.side{position:static;flex-direction:row;flex-wrap:wrap}.cover{grid-template-columns:1fr}.type-row,.scale-row{grid-template-columns:1fr}}
`;
