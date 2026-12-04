/**
 * The brand book's interactive layer (lib/design-book.ts draws the book):
 * the Search box at the top of the left menu, comments (a pin on each
 * section and named thing, and an "All comments" panel), the "Ask your AI"
 * menu, and what the book's one script needs.
 *
 * The page still reads fully with script off: the comments are drawn here
 * on the server, the Ask menu is a <details> with the prompt in a text box
 * and plain links, and only the Search box (hidden until the script shows
 * it), the pins and the comment form need the script.
 *
 * The script (lib/design-book-script.ts) is first-party, served from aired
 * at /ds/assets/book.js, and allowed by a nonce made for each response
 * (bookCsp). It can only fetch this book's own comment endpoints. The search
 * index and the script's settings are JSON in <script type="application/json">
 * blocks, which never run; every "<", ">" and "&" in them is escaped, so no
 * text the owner wrote can close the block.
 *
 * Contract for the book's sections (other code draws them): an element that
 * stands for one named thing may carry data-anchor="<name>"; the script pins
 * those, and falls back to the first text of each `.tok` element. Each
 * section is a <section id="..."> with an <h2>.
 *
 * No runtime imports besides escaping, so tests load it directly.
 */

import { icon } from "./book-icons.ts";
import { BOOK_JS_VERSION } from "./design-book-script.ts";
import { escapeHtml } from "./doc-render.ts";
import type { DsThreadOut } from "./design-comments.ts";
import type { SystemLevel } from "./design-people.ts";

const e = escapeHtml;

export type BookPeople = {
  /** The nonce this response's CSP allows the script with. */
  nonce: string;
  /** The book key the page was opened with (id or share token). */
  key: string;
  /** The caller's level, or null for a visitor with only the share link. */
  level: SystemLevel | null;
  /** Opened by the share link. */
  viaLink: boolean;
  signedIn: boolean;
  /** Anyone with the link may comment (the owner's switch). */
  linkComments: boolean;
  /** Every thread (open and resolved), for the panel and the pins. */
  threads: DsThreadOut[];
  /** "Ask your AI": the prompt to copy, and the app links (null when the prompt can't go in a URL). */
  ask: { prompt: string; urlPrompt: string | null };
};

/** Who may post: anyone with a level, or a link visitor when the owner allows it. */
export const canComment = (p: Pick<BookPeople, "level" | "viaLink" | "linkComments">): boolean => p.level !== null || (p.viaLink && p.linkComments);
/** Who may resolve: those who can edit. */
export const canResolve = (p: Pick<BookPeople, "level">): boolean => p.level === "admin" || p.level === "edit";

/**
 * The book's one CSP, with this response's nonce. Script: only aired's own,
 * by the nonce (the people script and, with live previews, the frame
 * script; lib/design-book.ts); no eval. Styles inline and Google Fonts;
 * fonts from Google and aired (uploaded fonts); images, video and frames
 * from aired only (assets, live previews); fetches only to this book's
 * comment endpoints.
 */
export function bookCsp(nonce: string, commentsBase: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "media-src 'self'",
    "frame-src 'self'",
    `connect-src ${commentsBase}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** A fresh nonce: 16 random bytes, base64. */
export function newBookNonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** JSON that can sit inside a <script type="application/json"> block. */
export function jsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

// --- Search ------------------------------------------------------------------------

export type SearchItem = { s: string; n: string; k: string; v?: string; u?: string };

type Themed = string | number | Record<string, string | number>;
type IndexSource = {
  tokens: {
    colors?: Array<{ name: string; group?: string; value?: Record<string, string>; usage?: string }>;
    type?: Array<{ name: string; family?: string; size?: number | string; weight?: number | string; group?: string; usage?: string }>;
    families?: Array<{ key: string; stack: string }>;
    spacing?: Array<{ name: string; value?: Themed; usage?: string }>;
    radii?: Array<{ name: string; value?: Themed; usage?: string }>;
    shadows?: Array<{ name: string; value?: Themed; usage?: string }>;
    /** Other token families (opacity, z-index, motion …): each its own section, tokens-<key>. */
    extras?: Array<{ key: string; tokens: Array<{ name: string; value?: number | string; usage?: string }> }>;
  };
  components: Array<{ name: string; group?: string; usage?: string }>;
  /** Live React components (routes/design-components.ts). */
  live?: Array<{ name: string; group?: string; subtitle?: string; readme?: string }>;
  logo: { light: unknown; dark: unknown };
  /** The menu's sections, extra brand-book sections included: [id, label]. */
  sections: ReadonlyArray<readonly [string, string]>;
  /** The file store (lib/ds-files.ts): assets with their group, and uploaded font families. */
  files?: Array<{ path: string; kind: string; group?: string | null; family?: string | null }>;
};

const cut = (s: unknown, n = 200): string => String(s ?? "").slice(0, n);
const px = (v: number | string | undefined): string => (typeof v === "number" ? `${v}px` : cut(v, 120));
/** A themed value as one line: "8px", or "light 8px / dark 12px". */
const themed = (v: Themed | undefined): string => (typeof v === "object" && v !== null ? Object.entries(v).map(([t, x]) => `${t} ${px(x)}`).join(" / ") : px(v));

/**
 * What the Search box looks through: every section (extra brand-book
 * sections too), colour, type style, font family, spacing, radius, shadow
 * and other token family, component (snippets and live ones), logo, asset
 * and uploaded font, with its value and usage note. At most 2,000 entries.
 */
export function searchIndex(src: IndexSource): SearchItem[] {
  const out: SearchItem[] = [];
  for (const [id, label] of src.sections) out.push({ s: id, n: cut(label, 80), k: "Section" });
  const t = src.tokens;
  for (const c of t.colors ?? []) out.push({ s: "colors", n: cut(c.name, 80), k: "Colour", v: Object.values(c.value ?? {}).join(" "), u: cut([c.group, c.usage].filter(Boolean).join(" · ")) });
  const fontName = (ref: string) => { const fam = (t.families ?? []).find((f) => f.key === ref); return ((fam?.stack ?? ref).split(",")[0] ?? ref).replace(/["']/g, "").trim() || ref; };
  for (const x of t.type ?? []) out.push({ s: "typography", n: cut(x.name, 80), k: "Type style", v: `${cut(fontName(x.family ?? ""), 60)} ${px(x.size)} ${x.weight ?? ""}`.trim(), u: cut([x.group, x.usage].filter(Boolean).join(" · ")) });
  for (const f of t.families ?? []) out.push({ s: "typography", n: cut(f.key, 80), k: "Font family", v: cut(f.stack, 120) });
  for (const [s, k, list] of [["spacing", "Spacing", t.spacing], ["radius", "Corner radius", t.radii], ["shadows", "Shadow", t.shadows]] as const) {
    for (const x of list ?? []) out.push({ s, n: cut(x.name, 80), k, v: themed(x.value), u: cut(x.usage) });
  }
  for (const f of t.extras ?? []) for (const x of f.tokens) out.push({ s: `tokens-${f.key}`, n: cut(x.name, 80), k: cut(f.key, 40), v: cut(x.value, 120), u: cut(x.usage) });
  for (const c of src.components) out.push({ s: "components", n: cut(c.name, 80), k: "Component", u: cut([c.group, c.usage].filter(Boolean).join(" · ")) });
  for (const c of src.live ?? []) out.push({ s: "components", n: cut(c.name, 80), k: "Component", u: cut([c.group, c.subtitle].filter(Boolean).join(" · ")) });
  if (src.logo.light !== null) out.push({ s: "assets", n: "Logo for light backgrounds", k: "Asset" });
  if (src.logo.dark !== null) out.push({ s: "assets", n: "Logo for dark backgrounds", k: "Asset" });
  for (const f of src.files ?? []) {
    const name = f.path.slice(f.path.lastIndexOf("/") + 1);
    if (f.kind === "asset") out.push({ s: "assets", n: cut(name, 80), k: "Asset", u: cut(f.group) });
    else if (f.kind === "font") out.push({ s: "assets", n: cut(f.family ?? name, 80), k: "Font", v: cut(name, 80) });
  }
  return out.slice(0, 2000);
}

/** The Search box at the top of the left menu: hidden until the script runs (it filters in the browser). */
export function searchBox(): string {
  return `<div class="ds-search" id="ds-search" hidden>${icon("search", "ico s-ico")}<label class="sr" for="ds-q">Search this design system</label><input id="ds-q" type="search" placeholder="Search" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="ds-results" aria-autocomplete="list"><button type="button" class="s-clear" id="ds-q-clear" aria-label="Clear search" hidden>${icon("x")}</button><kbd class="s-key" id="ds-q-hint" aria-hidden="true">/</kbd>
<div class="ds-pop" id="ds-pop" hidden><ul id="ds-results" class="ds-results" role="listbox" aria-label="Search results"></ul><div class="ds-pop-foot" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> to move</span><span><kbd>↵</kbd> to open</span><span><kbd>esc</kbd> to close</span></div></div></div>`;
}

// --- Header: Ask your AI, comments ------------------------------------------------

const CLAUDE_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" class="brand-ico claude"><path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>`;
const CHATGPT_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" class="brand-ico"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.0719.0719 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.4069-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>`;

/**
 * The prompts "Ask your AI" offers. `prompt` is copied (it stays on the
 * person's machine); `urlPrompt` goes in claude.ai / chatgpt.com links, so
 * it holds only the slug (or ds_ reference) and the book link, and only
 * when the system is shared. A visitor with only the share link gets a
 * prompt that reads the book's public files.
 */
export function askPrompts(input: {
  name: string;
  /** What an agent names it with: the slug for its owner and team, ds_<id> for invited people. */
  ref: string;
  /** The link this book was opened with. */
  bookUrl: string;
  share: "private" | "people" | "link";
  /** The caller has an aired level on it (owner, team, invited). False: a link visitor. */
  member: boolean;
}): { prompt: string; urlPrompt: string | null } {
  const mcp = (ref: string, link: string) =>
    `Use my design system ${JSON.stringify(ref)} from aired for this. With the aired MCP server: call list_design_systems, then get_design_system with slug ${JSON.stringify(ref)}, follow its README and tokens, and publish with publish_html and brand: ${JSON.stringify(ref)}. Brand book: ${link}`;
  if (!input.member) {
    const files = `Use the design system at ${input.bookUrl} for this. First read ${input.bookUrl}/README.md (the brand book: voice, colour rules, do and don't) and ${input.bookUrl}/tokens.json (colours per theme, type, spacing, radius, shadows), then follow them for every colour, font and size.`;
    return { prompt: files, urlPrompt: input.share === "link" ? files : null };
  }
  const prompt = mcp(input.ref, input.bookUrl);
  return { prompt, urlPrompt: input.share === "private" ? null : prompt };
}

/** The header's "Ask your AI" menu and comments button. Works with script off (<details>, plain links, a text box). */
export function headerExtras(p: BookPeople): string {
  const open = p.threads.filter((t) => t.status === "open").length;
  const links =
    p.ask.urlPrompt !== null
      ? `<a class="ask-item" href="https://claude.ai/new?q=${encodeURIComponent(p.ask.urlPrompt)}" target="_blank" rel="noopener noreferrer">${CLAUDE_SVG}<span>Open in Claude</span>${icon("arrow-up-right", "ico ext")}</a>
<a class="ask-item" href="https://chatgpt.com/?q=${encodeURIComponent(p.ask.urlPrompt)}" target="_blank" rel="noopener noreferrer">${CHATGPT_SVG}<span>Open in ChatGPT</span>${icon("arrow-up-right", "ico ext")}</a>`
      : `<p class="ask-note">Share this design system to open it in Claude or ChatGPT straight from here. Copy the prompt instead.</p>`;
  return `<a class="btn" href="#comments" id="ds-comments-btn">${icon("message")}<span>Comments</span>${open > 0 ? `<span class="count">${open}</span>` : ""}</a>
<details class="ask" id="ds-ask"><summary class="btn">${icon("sparkles")}<span>Ask your AI</span>${icon("chevron-down", "ico chev")}</summary><div class="ask-menu">
<p class="ask-title">Use this design system in any AI tool</p>
<button type="button" class="ask-item primary" id="ds-copy-prompt" hidden>${icon("copy")}<span>Copy the prompt</span></button>
${links}
<details class="ask-more"><summary>${icon("chevron-right", "ico chev")}See the prompt</summary><label class="sr" for="ds-prompt">A prompt for any AI</label><textarea id="ds-prompt" readonly rows="6">${e(p.ask.prompt)}</textarea></details></div></details>`;
}

/** The left menu's Comments entry, with the open count. */
export function navComments(p: BookPeople): string {
  const open = p.threads.filter((t) => t.status === "open").length;
  return `<a href="#comments">${icon("message")}<span>Comments</span>${open > 0 ? `<span class="n">${open}</span>` : ""}</a>`;
}

const LABELS: Record<string, string> = {
  overview: "Overview", colors: "Colors", typography: "Typography", spacing: "Spacing", radius: "Corner radius", shadows: "Shadows", components: "Components", assets: "Assets", files: "Files",
};
/** A section's name in words: the fixed ones, then a token family (tokens-zIndex → "Z index") or an extra section (doc-voice → "Voice"). */
const sectionLabel = (s: string): string => {
  if (LABELS[s] !== undefined) return LABELS[s];
  const bare = s.replace(/^(tokens|doc)-/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.]+/g, " ").toLowerCase();
  return bare.replace(/^./, (c) => c.toUpperCase());
};
const day = (iso: string): string => iso.slice(0, 10);

function threadHtml(t: DsThreadOut): string {
  const where = `<a href="#${e(t.anchor.section)}">${e(sectionLabel(t.anchor.section))}</a>${t.anchor.name !== null ? ` · <span class="th-name">${e(t.anchor.name)}</span>` : ""}`;
  const replies = t.replies
    .map((r) => `<li class="reply"><div class="th-meta"><b>${e(r.author.name)}</b> <time datetime="${e(r.created_at)}">${day(r.created_at)}</time></div><p>${e(r.body)}</p></li>`)
    .join("");
  return `<li class="thread${t.status === "resolved" ? " resolved" : ""}" data-id="${e(t.id)}" data-status="${t.status}" data-sec="${e(t.anchor.section)}" data-name="${e(t.anchor.name ?? "")}">
<div class="th-where">${where}${t.status === "resolved" ? ` <span class="chip">Resolved</span>` : ""}</div>
<div class="th-meta"><b>${e(t.author.name)}</b> <time datetime="${e(t.created_at)}">${day(t.created_at)}</time></div><p>${e(t.body)}</p>
${replies !== "" ? `<ol class="replies">${replies}</ol>` : ""}</li>`;
}

/** The "All comments" panel, drawn on the server so it reads with script off. */
export function commentsSection(p: BookPeople): string {
  const open = p.threads.filter((t) => t.status === "open").length;
  const resolved = p.threads.length - open;
  const who = canComment(p)
    ? `Leave a note on a colour, type style, component or section, or on the whole book. Agents can read and answer them.`
    : p.viaLink
      ? `Anyone with the link can read comments. Only people the owner invited can add them.`
      : `Sign in to comment.`;
  return `<section id="comments" class="ds-comments"><h2>Comments</h2>
<p class="lede"><span id="ds-cm-lede">${open} open · ${resolved} resolved.</span> ${e(who)}</p>
<div class="cm-bar" id="ds-cm-bar" hidden><div class="seg" role="group" aria-label="Show"><button type="button" data-filter="open" class="on">Open</button><button type="button" data-filter="resolved">Resolved</button><button type="button" data-filter="all">All</button></div>${canComment(p) ? `<button type="button" class="btn" id="ds-cm-new">${icon("message-plus")}<span>New comment</span></button>` : ""}</div>
<ol class="threads" id="ds-threads">${p.threads.map(threadHtml).join("") || `<li class="empty"><b>No comments yet</b><span>${canComment(p) ? "Hover over any colour, type style, component or asset and press its comment button, or start one about the whole book." : "Comments people leave on this book show up here."}</span></li>`}</ol>
${canComment(p) ? `<noscript><p class="lede">Turn on JavaScript to add a comment.</p></noscript>` : ""}</section>`;
}

/** The script's settings, the search index and the script itself. */
export function scriptTags(p: BookPeople, index: SearchItem[]): string {
  const config = {
    base: `/ds/${p.key}/comments`,
    canComment: canComment(p),
    canResolve: canResolve(p),
    needsIdentity: p.level === null,
    prompt: p.ask.prompt,
    threads: p.threads,
  };
  return `<script type="application/json" id="ds-config">${jsonForScript(config)}</script>
<script type="application/json" id="ds-index">${jsonForScript(index)}</script>
<script src="/ds/assets/book.js?v=${BOOK_JS_VERSION}" nonce="${e(p.nonce)}" defer></script>`;
}

/** Styles for everything above, added after the book's own. */
export const PEOPLE_CSS = `
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.count{display:inline-block;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--mark);color:#fff;font:600 11px/18px system-ui;text-align:center}
.shadow-pop{box-shadow:0 1px 2px rgba(0,0,0,.06),0 12px 32px -8px rgba(0,0,0,.2)}
@keyframes ds-pop{from{opacity:0;transform:translateY(-4px) scale(.98)}}
@keyframes ds-fade{from{opacity:0}}

.ask{position:relative}.ask>summary{list-style:none;user-select:none}.ask>summary::-webkit-details-marker{display:none}
.ask>summary .chev{width:13px;height:13px;color:var(--muted);transition:transform 200ms var(--ease)}.ask[open]>summary .chev{transform:rotate(180deg)}.ask[open]>summary{background:var(--soft)}
.ask-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:30;width:300px;max-width:calc(100vw - 24px);display:grid;gap:2px;padding:6px;background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 12px 32px -8px rgba(0,0,0,.2);transform-origin:top right;animation:ds-pop 160ms var(--ease)}
.ask-title{margin:4px 8px 8px;font-size:12px;color:var(--muted)}
.ask-item{display:flex;align-items:center;gap:10px;width:100%;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:13.5px;line-height:1.3;text-decoration:none;cursor:pointer;text-align:left;transition:background-color 120ms ease,transform 160ms var(--ease)}
.ask-item:active{transform:scale(.98)}.ask-item:focus-visible{outline:2px solid var(--mark);outline-offset:-2px}
.ask-item.primary{justify-content:center;margin-bottom:4px;background:var(--text);color:var(--bg);font-weight:600}
.ask-item.primary.done{background:#16a34a;color:#fff}
.ask-item .ext{margin-left:auto;width:13px;height:13px;color:var(--muted)}
.brand-ico{width:16px;height:16px;flex:none}.brand-ico.claude{color:#d97757}.ask-note{font-size:12px;color:var(--muted);margin:2px 8px 6px}
.ask-more{margin-top:4px;padding-top:4px;border-top:1px solid var(--line)}
.ask-more>summary{list-style:none;display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;font-size:12.5px;color:var(--muted);cursor:pointer;user-select:none}.ask-more>summary::-webkit-details-marker{display:none}
.ask-more .chev{width:12px;height:12px;transition:transform 200ms var(--ease)}.ask-more[open] .chev{transform:rotate(90deg)}
.ask textarea{display:block;width:100%;margin:4px 0 2px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--soft);color:inherit;resize:vertical}

.ds-search{position:relative;margin-bottom:14px}
.ds-search .s-ico{position:absolute;left:10px;top:50%;transform:translateY(-50%);width:15px;height:15px;color:var(--muted);pointer-events:none}
.ds-search input{display:block;width:100%;height:34px;margin:0;padding:0 34px 0 32px;border:1px solid var(--line);border-radius:9px;background:var(--panel);color:inherit;font:inherit;font-size:13.5px;line-height:34px;transition:border-color 150ms ease,box-shadow 150ms ease}
.ds-search input::placeholder{color:var(--muted)}
.ds-search input:focus{outline:none;border-color:var(--mark);box-shadow:0 0 0 3px color-mix(in srgb,var(--mark) 18%,transparent)}
.ds-search input::-webkit-search-cancel-button,.ds-search input::-webkit-search-decoration{-webkit-appearance:none;appearance:none}
.s-key{position:absolute;right:8px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;min-width:20px;height:20px;padding:0 5px;font:500 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);background:var(--soft);border:1px solid var(--line);border-bottom-width:2px;border-radius:5px;pointer-events:none;transition:opacity 120ms ease}
.ds-search input:focus~.s-key,.ds-search input:not(:placeholder-shown)~.s-key{opacity:0}
.s-clear{position:absolute;right:5px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer}
.s-clear .ico{width:14px;height:14px}.s-clear:focus-visible{outline:2px solid var(--mark);outline-offset:0}
.ds-pop{position:absolute;left:0;top:calc(100% + 6px);z-index:30;width:420px;max-width:calc(100vw - 32px);background:var(--panel);border:1px solid var(--line);border-radius:12px;box-shadow:0 1px 2px rgba(0,0,0,.06),0 12px 32px -8px rgba(0,0,0,.2);overflow:hidden;transform-origin:top left;animation:ds-pop 160ms var(--ease)}
.ds-results{list-style:none;margin:0;padding:6px;max-height:min(56vh,440px);overflow:auto;overscroll-behavior:contain}
.ds-results li{display:grid;grid-template-columns:28px minmax(0,1fr) auto;column-gap:10px;row-gap:1px;align-items:center;padding:7px 8px;border-radius:8px;cursor:pointer;scroll-margin:6px}
.ds-results li[aria-selected=true]{background:var(--soft)}
.r-vis{grid-row:span 2;display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:7px;background:var(--soft);color:var(--muted);box-shadow:inset 0 0 0 1px rgba(127,127,127,.22);font:600 13px/1 system-ui;overflow:hidden}
.r-vis .ico{width:15px;height:15px}.r-vis.sw{background-image:none;box-shadow:inset 0 0 0 1px rgba(127,127,127,.28)}
.r-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:600 12.5px ui-monospace,SFMono-Regular,Menlo,monospace}
.r-name mark{background:color-mix(in srgb,var(--mark) 22%,transparent);color:inherit;border-radius:3px}
.r-kind{justify-self:end;font-size:11px;color:var(--muted)}
.r-sub{grid-column:2 / 4;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--muted)}
.ds-results li.none{display:block;padding:20px 10px;text-align:center;color:var(--muted);cursor:default}
.ds-pop-foot{display:flex;gap:14px;padding:7px 12px;border-top:1px solid var(--line);background:var(--bg);font-size:11.5px;color:var(--muted)}
.ds-pop-foot kbd{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 4px;margin-right:3px;font:500 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace;border:1px solid var(--line);border-radius:4px;background:var(--panel)}
@media (hover:none){.ds-pop-foot,.composer .hint{display:none}}
.ds-hit{animation:ds-hit 1.6s var(--ease)}
@keyframes ds-hit{0%,35%{background-color:color-mix(in srgb,var(--mark) 14%,transparent)}100%{background-color:transparent}}

.pin{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:22px;min-width:22px;margin-left:8px;padding:0 6px;border:1px solid var(--line);border-radius:999px;background:var(--panel);color:var(--muted);font:600 11px/1 system-ui;cursor:pointer;vertical-align:middle;transition:opacity 150ms ease,transform 160ms var(--ease),color 120ms ease,border-color 120ms ease}
.pin .ico{width:13px;height:13px}.pin.has{color:var(--mark);border-color:color-mix(in srgb,var(--mark) 45%,var(--line))}
.pin:active{transform:scale(.92)}.pin:focus-visible{outline:2px solid var(--mark);outline-offset:2px}.pin[aria-expanded=true]{color:var(--mark);border-color:var(--mark);opacity:1}
@media (hover:hover) and (pointer:fine){.pin:hover{color:var(--text);border-color:color-mix(in srgb,var(--text) 30%,var(--line))}.pin:not(.has){opacity:0}[data-anchor]:hover .pin,[data-ds-anchor]:hover .pin,[data-anchor]:focus-within .pin,section>h2:hover .pin,.meta:hover .pin,.pin:focus-visible,.pin[aria-expanded=true]{opacity:1}}

.threads{list-style:none;padding:0;margin:0;display:grid;gap:10px}
.thread{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px 14px}.thread.resolved{opacity:.72}.thread p{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}
.th-where{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--muted);margin-bottom:8px}.th-where a{color:inherit}.th-name{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text)}
.th-meta{display:flex;align-items:center;gap:8px;font-size:12.5px}.th-meta time{color:var(--muted)}
.avatar{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:50%;background:var(--soft);color:var(--muted);font:600 11px/1 system-ui;box-shadow:inset 0 0 0 1px var(--line)}
.replies{list-style:none;margin:10px 0 0;padding:0 0 0 14px;border-left:2px solid var(--line);display:grid;gap:10px}
.th-actions{display:flex;gap:6px;margin-top:10px}
.th-actions button{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:12px;padding:4px 10px;border:1px solid var(--line);border-radius:7px;background:var(--panel);color:inherit;cursor:pointer;transition:transform 160ms var(--ease),background-color 120ms ease}
.th-actions .ico{width:13px;height:13px}
.th-actions button:active,.seg button:active{transform:scale(.97)}
.cm-bar{display:flex;gap:10px;align-items:center;justify-content:space-between;margin-bottom:12px}
.seg{display:inline-flex;gap:2px;padding:3px;background:var(--soft);border-radius:9px}.seg button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:12.5px;padding:4px 11px;border-radius:7px;cursor:pointer;transition:transform 160ms var(--ease),color 120ms ease}.seg button.on{background:var(--panel);color:var(--text);box-shadow:0 1px 2px rgba(0,0,0,.08)}

.composer{display:grid;gap:8px;margin:0 0 14px;padding:12px;background:var(--panel);border:1px solid var(--line);border-radius:12px}
.composer.pop{position:absolute;z-index:40;width:340px;max-width:calc(100vw - 24px);margin:0;box-shadow:0 1px 2px rgba(0,0,0,.06),0 16px 40px -8px rgba(0,0,0,.22);transform-origin:var(--origin,top left);animation:ds-pop 160ms var(--ease)}
.composer .where{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)}.composer .where b{font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text)}
.composer textarea,.composer input{width:100%;font:inherit;font-size:13.5px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:inherit;transition:border-color 150ms ease,box-shadow 150ms ease}
.composer textarea{min-height:76px;resize:vertical}
.composer textarea:focus,.composer input:focus{outline:none;border-color:var(--mark);box-shadow:0 0 0 3px color-mix(in srgb,var(--mark) 18%,transparent)}
.composer .row{display:flex;gap:8px;flex-wrap:wrap}.composer .row input{flex:1;min-width:140px}
.composer .actions{display:flex;align-items:center;gap:8px}.composer .hint{margin-left:auto;font-size:11.5px;color:var(--muted)}
.composer .err{color:#dc2626;font-size:12.5px;margin:0}.composer .err:empty{display:none}
.btn.primary{background:var(--mark);border-color:var(--mark);color:#fff}.btn[disabled]{opacity:.6;cursor:default;transform:none}
@media (hover:hover) and (pointer:fine){.ask-item:hover{background:var(--soft)}.ask-item.primary:hover{background:var(--text);opacity:.88}.s-clear:hover{background:var(--soft);color:var(--text)}.th-actions button:hover{background:var(--soft)}.seg button:hover{color:var(--text)}.btn.primary:hover{background:color-mix(in srgb,var(--mark) 88%,#000)}.ask-more>summary:hover{color:var(--text)}}

.empty{color:var(--muted)}.threads .empty{display:grid;gap:4px;padding:28px 20px;text-align:center;background:var(--panel);border:1px dashed var(--line);border-radius:12px}.threads .empty b{color:var(--text);font-size:14px}.threads .empty span{max-width:46ch;margin:0 auto}

.ds-toast{position:fixed;left:50%;bottom:calc(20px + env(safe-area-inset-bottom,0px));z-index:60;display:flex;align-items:center;gap:10px;padding:9px 14px;border-radius:10px;background:var(--text);color:var(--bg);font-size:13px;box-shadow:0 12px 32px -8px rgba(0,0,0,.3);transform:translateX(-50%);transition:opacity 200ms ease,transform 260ms var(--ease)}
.ds-toast[data-hidden]{opacity:0;transform:translate(-50%,8px);transition-duration:150ms}.ds-toast a{color:inherit;font-weight:600;text-underline-offset:2px}.ds-toast .ico{width:15px;height:15px}

@media (prefers-reduced-motion:reduce){.ask-menu,.ds-pop,.composer.pop{animation:ds-fade 120ms ease}.ds-hit{animation:none;outline:2px solid var(--mark);outline-offset:4px;border-radius:6px}.ds-toast{transform:translateX(-50%)!important}.pin,.ask-item,.th-actions button,.seg button{transition:none}}
@media (max-width:820px){.top{flex-wrap:wrap;position:relative}.ask{position:static}.ask-menu{left:12px;right:12px;width:auto;max-width:none;top:calc(100% + 4px);transform-origin:top center}.ds-pop{width:calc(100vw - 32px)}}
`;
