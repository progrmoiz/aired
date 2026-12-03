/**
 * Slide decks: parsing and the small viewer that runs inside a published
 * deck. Imports only import-free modules, so tests load it directly.
 *
 * A deck is either:
 *   - Markdown split into slides on lines that are just `---` (outside code
 *     blocks), when its front matter says `type: deck` (or `slides`,
 *     `marp: true`) or the publisher asks for a deck; or
 *   - HTML whose slides are its top-level <section> elements, when it has
 *     <meta name="aired" content="deck"> or the publisher asks for a deck.
 *
 * Speaker notes are `Note:` (or `Notes:`) to the end of a Markdown slide, any
 * <!-- comment --> in a Markdown slide, and <aside class="notes"> in HTML.
 * They are cut out of the public HTML here, at publish time, and kept beside
 * the page for its owner only (lib/page-content.ts, routes/presenter.ts).
 *
 * The viewer (DECK_RUNTIME_CSS / DECK_RUNTIME_JS) shows one slide at a time,
 * scaled to fit: arrow keys, Space, Page Up/Down, Home/End, swipe on phones,
 * F for fullscreen, S for the speaker view, and `#/3` in the URL opens
 * slide 3. It only uses what the page sandbox already allows.
 */

import { asciiLower, beforeFirst, beforeLast, closeTagEnd, replaceElements, replaceOpenTags, replaceTags, tagsIn } from "./html-tags.ts";

/** The logical slide size; slides are scaled to fit the window. */
export const SLIDE_WIDTH = 1280;
export const SLIDE_HEIGHT = 720;

/** Most slides a deck can have, and the longest note kept per slide. */
export const MAX_SLIDES = 300;
export const MAX_NOTE_CHARS = 10_000;

export type FrontMatter = Record<string, string>;

/**
 * `---`-fenced `key: value` lines at the very top of a Markdown file. Only
 * flat keys; quotes around a value are dropped. Anything that isn't front
 * matter leaves the text as it was.
 */
/**
 * One `key: value` front matter line as [key, value], as
 * /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/ reads it, or null. Not that regex: on a
 * line of many spaces ending in a line separator (U+2028) its \s* and .*
 * tried every split of the spaces, seconds on a crafted file.
 */
export function frontMatterLine(line: string): [string, string] | null {
  const key = /^[A-Za-z_][\w-]*/.exec(line);
  if (key === null) return null;
  let i = key[0].length;
  while (i < line.length && /\s/.test(line[i]!)) i++;
  if (line[i] !== ":") return null;
  i++;
  while (i < line.length && /\s/.test(line[i]!)) i++;
  const value = line.slice(i);
  // (.*)$ without the m flag: the value can't hold a line terminator.
  return /[\n\r\u2028\u2029]/.test(value) ? null : [key[0], value];
}

export function splitFrontMatter(md: string): { data: FrontMatter; body: string } {
  const text = md.replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (m === null) return { data: {}, body: text };
  const data: FrontMatter = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const kv = frontMatterLine(line);
    // Not flat key: value lines: not front matter (maybe a slide that starts with a rule).
    if (kv === null) return { data: {}, body: text };
    data[kv[0].toLowerCase()] = kv[1].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { data, body: text.slice(m[0].length) };
}

/** Whether front matter asks for a deck. */
export function frontMatterIsDeck(data: FrontMatter): boolean {
  const type = (data.type ?? data.layout ?? "").toLowerCase();
  return type === "deck" || type === "slides" || type === "presentation" || data.marp === "true" || data.deck === "true" || data.slides === "true";
}

/** Lines of Markdown, each marked with whether it sits inside a fenced code block. */
function fencedLines(md: string): Array<{ line: string; code: boolean }> {
  const out: Array<{ line: string; code: boolean }> = [];
  let fence: string | null = null;
  for (const line of md.split(/\r?\n/)) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null && f !== null) {
      fence = f[1]!;
      out.push({ line, code: true });
    } else if (fence !== null) {
      out.push({ line, code: true });
      if (f !== null && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) fence = null;
    } else {
      out.push({ line, code: false });
    }
  }
  return out;
}

/** Markdown split into slides on `---` lines outside code blocks. Empty slides are dropped. */
export function splitSlides(body: string): string[] {
  const slides: string[] = [];
  let cur: string[] = [];
  for (const { line, code } of fencedLines(body)) {
    if (!code && /^\s{0,3}-{3,}\s*$/.test(line)) {
      slides.push(cur.join("\n"));
      cur = [];
    } else {
      cur.push(line);
    }
  }
  slides.push(cur.join("\n"));
  return slides.filter((s) => s.trim() !== "").slice(0, MAX_SLIDES);
}

/**
 * HTML comments outside code blocks, cut out of Markdown. Returns the text
 * without them and what they said. Unclosed comments run to the end.
 */
export function takeComments(md: string): { text: string; comments: string[] } {
  const comments: string[] = [];
  const kept: string[] = [];
  let open: string[] | null = null;
  for (const { line, code } of fencedLines(md)) {
    if (code && open === null) {
      kept.push(line);
      continue;
    }
    let rest = line;
    let out = "";
    while (rest !== "") {
      if (open !== null) {
        const end = rest.indexOf("-->");
        if (end === -1) {
          open.push(rest);
          rest = "";
        } else {
          open.push(rest.slice(0, end));
          comments.push(open.join("\n").trim());
          open = null;
          rest = rest.slice(end + 3);
        }
      } else {
        const start = rest.indexOf("<!--");
        if (start === -1) {
          out += rest;
          rest = "";
        } else {
          out += rest.slice(0, start);
          open = [];
          rest = rest.slice(start + 4);
        }
      }
    }
    // A line that was only a comment goes away entirely.
    if (out.trim() !== "" || line.trim() === "" || !/<!--|-->/.test(line)) kept.push(out);
  }
  if (open !== null) comments.push(open.join("\n").trim());
  return { text: kept.join("\n"), comments: comments.filter((c) => c !== "") };
}

/** One Markdown slide without its notes, and its notes. */
export function slideNotes(slide: string): { body: string; notes: string } {
  const { text, comments } = takeComments(slide);
  const lines = fencedLines(text);
  const at = lines.findIndex(({ line, code }) => !code && /^\s{0,3}notes?:/i.test(line));
  const notes = [...comments];
  let body = text;
  if (at !== -1) {
    body = lines.slice(0, at).map((l) => l.line).join("\n");
    const first = lines[at]!.line.replace(/^\s{0,3}notes?:\s*/i, "");
    notes.push([first, ...lines.slice(at + 1).map((l) => l.line)].join("\n").trim());
  }
  return { body: body.trim(), notes: capNote(notes.filter((n) => n !== "").join("\n\n")) };
}

const capNote = (n: string): string => (n.length > MAX_NOTE_CHARS ? n.slice(0, MAX_NOTE_CHARS) : n);

/** How far into a page htmlIsDeck looks for its marker: the marker belongs in <head>. */
export const DECK_MARKER_SCAN = 64 * 1024;

/**
 * Whether HTML marks itself as a deck: <meta name="aired" content="deck"> in
 * its first DECK_MARKER_SCAN characters. Runs on every publish, before the
 * size check, so it reads a bounded slice and finds tags with indexOf
 * (tagsIn), not a <meta[^>]*> regex that rescans the page for every
 * unclosed "<meta".
 */
export function htmlIsDeck(html: string): boolean {
  for (const tag of tagsIn(html.slice(0, DECK_MARKER_SCAN), "meta", Infinity)) {
    if (/\bname\s*=\s*["']?aired["'\s/>]/i.test(tag) && /\bcontent\s*=\s*["']?deck["'\s/>]/i.test(tag)) return true;
  }
  return false;
}

// The scans below take a deck anyone can publish, so they stay linear in its
// size: indexOf, never a [^>]* or lazy regex that rescans the rest of the
// page for every unclosed "<script", "<section" or "<aside" (quadratic).

const OPAQUE = ["script", "style", "textarea", "template"];
const isWordChar = (ch: string | undefined) => ch !== undefined && /\w/.test(ch);

/**
 * Ranges of <script>, <style>, <textarea>, <template> and comments, where
 * tags don't count, sorted and not overlapping. As
 * /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi
 * finds them: an unclosed one runs to the end.
 */
function opaqueRanges(html: string): Array<[number, number]> {
  const lower = asciiLower(html);
  const ranges: Array<[number, number]> = [];
  // Once no ">" is left, no element can open any more (comments still can).
  let noGt = false;
  for (let i = 0; (i = lower.indexOf("<", i)) !== -1; ) {
    if (lower.startsWith("<!--", i)) {
      const close = lower.indexOf("-->", i + 4);
      const end = close === -1 ? lower.length : close + 3;
      ranges.push([i, end]);
      i = end;
      continue;
    }
    const name = noGt ? undefined : OPAQUE.find((n) => lower.startsWith(n, i + 1) && !isWordChar(lower[i + 1 + n.length]));
    if (name === undefined) { i++; continue; }
    const gt = lower.indexOf(">", i + 1 + name.length);
    if (gt === -1) { noGt = true; i++; continue; }
    const close = closeTagEnd(lower, name, gt + 1);
    const end = close === null ? lower.length : close.end;
    ranges.push([i, end]);
    i = end;
  }
  return ranges;
}

/** [start, end) of each top-level <section> in HTML, outer tags included. */
export function topLevelSections(html: string): Array<[number, number]> {
  const skip = opaqueRanges(html);
  const lower = asciiLower(html);
  const out: Array<[number, number]> = [];
  let depth = 0;
  let start = -1;
  // Tags come in order and the ranges are sorted, so one pointer walks them (not a search per tag).
  let r = 0;
  for (let i = 0; (i = lower.indexOf("<", i)) !== -1; ) {
    const closing = lower[i + 1] === "/";
    const at = i + (closing ? 2 : 1);
    if (!lower.startsWith("section", at) || isWordChar(lower[at + 7])) { i++; continue; }
    const gt = lower.indexOf(">", at + 7);
    // No ">" left: no later tag can end either.
    if (gt === -1) break;
    while (r < skip.length && skip[r]![1] <= i) r++;
    const skipped = r < skip.length && skip[r]![0] <= i;
    if (!skipped) {
      if (!closing) {
        if (depth === 0) start = i;
        depth++;
      } else if (depth > 0) {
        depth--;
        if (depth === 0) out.push([start, gt + 1]);
      }
    }
    i = gt + 1;
  }
  return out.slice(0, MAX_SLIDES);
}

/** HTML as plain text: tags out, block ends as line breaks, the common entities decoded. */
export function htmlText(html: string): string {
  // Elements, <li> and tags go in one pass each (lib/html-tags.ts): the regexes
  // rescanned the rest of the text for every unclosed "<script", "<li" or "<".
  const noCode = replaceElements(html, ["script", "style"], "");
  const lines = replaceOpenTags(
    noCode.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr|blockquote|pre)\s*>/gi, "\n"),
    "li",
    "- ",
  );
  // Spaces and tabs at the end of each line, trimmed by hand ([ \t]+\n rescans every run of spaces).
  return decodeEntities(replaceTags(lines, ""))
    .split("\n")
    .map((line) => {
      let end = line.length;
      while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
      return line.slice(0, end);
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return named[e.toLowerCase()] ?? all;
  });
}

/** How much of one <aside> opening tag is read for its class. */
export const ASIDE_TAG_SCAN = 8 * 1024;

const isSpaceChar = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

/** Whether `text` has "notes" as a word (\bnotes\b): no letter, digit or _ on either side. */
function hasNotesWord(text: string): boolean {
  for (let j = 0; (j = text.indexOf("notes", j)) !== -1; j += 5) {
    if (!isWordChar(text[j - 1]) && !isWordChar(text[j + 5])) return true;
  }
  return false;
}

/**
 * Whether an <aside> opening tag's class names "notes", as
 * /\bclass\s*=\s*(?:"[^"]*\bnotes\b[^"]*"|'[^']*\bnotes\b[^']*'|notes\b)/i
 * decided, with indexOf scans over the first ASIDE_TAG_SCAN characters: that
 * regex backtracks over a long unclosed quoted value (quadratic), and anyone
 * can publish a deck.
 */
function hasNotesClass(tag: string): boolean {
  const lower = asciiLower(tag.slice(0, ASIDE_TAG_SCAN));
  // Quote kinds with no closing quote left: no later value can close with them either.
  const unclosed = new Set<string>();
  for (let i = 0; (i = lower.indexOf("class", i)) !== -1; i += 5) {
    if (isWordChar(lower[i - 1])) continue;
    let k = i + 5;
    while (isSpaceChar(lower[k])) k++;
    if (lower[k] !== "=") continue;
    k++;
    while (isSpaceChar(lower[k])) k++;
    const q = lower[k];
    if (q === '"' || q === "'") {
      if (unclosed.has(q)) continue;
      const end = lower.indexOf(q, k + 1);
      if (end === -1) { unclosed.add(q); continue; }
      if (hasNotesWord(lower.slice(k + 1, end))) return true;
    } else if (lower.startsWith("notes", k) && !isWordChar(lower[k + 5])) {
      return true;
    }
  }
  return false;
}

/**
 * Every <aside class="... notes ...">…</aside>, left to right and not
 * overlapping: from the opening tag to the first </aside> after it, as
 * /<aside\b[^>]*\bclass…notes…[^>]*>([\s\S]*?)<\/aside\s*>/gi matched them,
 * in one pass. `inner` is the content between the tags.
 */
function notesAsides(html: string): Array<{ start: number; end: number; inner: string }> {
  const lower = asciiLower(html);
  const out: Array<{ start: number; end: number; inner: string }> = [];
  for (let i = 0; (i = lower.indexOf("<aside", i)) !== -1; ) {
    if (isWordChar(lower[i + 6])) { i += 6; continue; }
    const gt = lower.indexOf(">", i + 6);
    if (gt === -1) break;
    if (!hasNotesClass(html.slice(i + 6, gt))) { i = gt + 1; continue; }
    const close = closeTagEnd(lower, "aside", gt + 1);
    // No </aside> left: no later notes aside can close either.
    if (close === null) break;
    out.push({ start: i, end: close.end, inner: html.slice(gt + 1, close.start) });
    i = close.end;
  }
  return out;
}

/** `html` without the given ranges. */
function cut(html: string, ranges: Array<{ start: number; end: number }>): string {
  let out = "";
  let last = 0;
  for (const r of ranges) {
    out += html.slice(last, r.start);
    last = r.end;
  }
  return out + html.slice(last);
}

/** The first heading's text in a piece of HTML, for slide titles. */
export function firstHeading(html: string): string | null {
  const inner = headingInner(html);
  if (inner === null) return null;
  const t = htmlText(inner).replace(/\s+/g, " ").trim();
  return t === "" ? null : t.slice(0, 200);
}

/**
 * What's inside the first <hN>…</hN>, as /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i
 * took it, in one pass: that regex rescans the rest of a slide for every
 * unclosed "<h1", which is quadratic on a crafted deck.
 */
function headingInner(html: string): string | null {
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  // Levels with no usable closing tag after a heading of theirs: later
  // headings of that level have none either, so each level is scanned once.
  const noClose = new Set<string>();
  for (let i = 0; (i = lower.indexOf("<h", i)) !== -1; ) {
    const level = lower[i + 2];
    const after = lower[i + 3];
    i += 2;
    if (level === undefined || level < "1" || level > "6") continue;
    // \b after the digit: the next character isn't a letter, digit or _.
    if (after !== undefined && /\w/.test(after)) continue;
    if (noClose.has(level)) continue;
    const open = lower.indexOf(">", i);
    if (open === -1) return null;
    // The first closing tag of the same level that ends in optional space and ">".
    const close = "</h" + level;
    for (let j = open + 1; (j = lower.indexOf(close, j)) !== -1; ) {
      let k = j + close.length;
      while (k < lower.length && /\s/.test(lower[k]!)) k++;
      if (lower[k] === ">") return html.slice(open + 1, j);
      j = k;
    }
    // None for this level; a heading of another level might still have one, as the regex would find.
    noClose.add(level);
    i = open + 1;
  }
  return null;
}

export type HtmlDeck = {
  /** The HTML with every notes aside removed. The viewer isn't added yet. */
  html: string;
  /** One entry per slide; "" when a slide has no notes. */
  notes: string[];
  titles: Array<string | null>;
};

/**
 * An HTML deck's slides and notes. Every <aside class="notes"> is removed,
 * including ones outside a slide, so no note reaches the public page.
 */
export function parseHtmlDeck(html: string): HtmlDeck {
  const sections = topLevelSections(html);
  const notes: string[] = sections.map(() => "");
  const titles: Array<string | null> = [];
  for (const [i, [a, b]] of sections.entries()) {
    const part = html.slice(a, b);
    const asides = notesAsides(part);
    const found = asides.map((a) => htmlText(a.inner));
    notes[i] = capNote(found.filter((n) => n !== "").join("\n\n"));
    titles.push(firstHeading(cut(part, asides)));
  }
  return { html: stripNotes(html), notes, titles };
}

/** HTML with every notes aside removed (also ones that nest: repeated until none are left). */
export function stripNotes(html: string): string {
  let out = html;
  for (let i = 0; i < 10; i++) {
    const next = cut(out, notesAsides(out));
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Puts the viewer into a deck's HTML: its CSS at the end of <head>, its script at the end of <body>. */
export function injectDeckRuntime(html: string): string {
  const css = `<style id="aired-deck-css">${DECK_RUNTIME_CSS}</style>`;
  const js = `<script id="aired-deck-js">${DECK_RUNTIME_JS}</script>`;
  // indexOf / lastIndexOf, not a (?![\s\S]*<\/body>) lookahead that rescans the page for every </body>.
  const out = beforeFirst(html, "</head>", css) ?? css + html;
  return beforeLast(out, "</body>", js) ?? out + js;
}

/**
 * The viewer's CSS. Slides are the top-level <section>s, marked by the
 * script with data-aired-slide; only the current one shows. The controls
 * sit bottom-left, clear of the aired badge (bottom-right).
 */
export const DECK_RUNTIME_CSS = `
html.aired-deck,html.aired-deck body{margin:0;height:100%;overflow:hidden;background:#0b0b0c}
html.aired-deck [data-aired-slide]{position:fixed;left:50%;top:50%;width:${SLIDE_WIDTH}px;height:${SLIDE_HEIGHT}px;margin:0;box-sizing:border-box;overflow:hidden;transform:translate(-50%,-50%) scale(var(--aired-scale,1));transform-origin:center center}
html.aired-deck [data-aired-slide].aired-off{display:none!important}
.aired-deck-ui{position:fixed;left:16px;bottom:16px;z-index:2147483000;display:flex;align-items:center;gap:2px;padding:4px;border-radius:999px;background:rgba(17,17,19,.78);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);box-shadow:0 0 0 1px rgba(255,255,255,.1),0 8px 24px -8px rgba(0,0,0,.6);font:500 13px/1 -apple-system,BlinkMacSystemFont,'Inter','Segoe UI',sans-serif;color:#ededef;transition:opacity .2s cubic-bezier(.16,1,.3,1)}
.aired-deck-ui button{all:unset;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:32px;height:32px;padding:0 8px;border-radius:999px;color:#ededef;box-sizing:border-box}
.aired-deck-ui button:hover{background:rgba(255,255,255,.1)}
.aired-deck-ui button:focus-visible{outline:2px solid #4dabf7;outline-offset:1px}
.aired-deck-ui button[disabled]{opacity:.35;cursor:default;background:none}
.aired-deck-ui svg{width:16px;height:16px;flex:none}
.aired-deck-ui .aired-count{min-width:56px;text-align:center;font-variant-numeric:tabular-nums;color:#a1a1a6;padding:0 4px}
.aired-deck-ui .aired-label{font-size:13px}
html.aired-idle .aired-deck-ui{opacity:0;pointer-events:none}
html.aired-idle,html.aired-idle *{cursor:none!important}
.aired-toast{position:fixed;left:16px;bottom:64px;z-index:2147483000;padding:8px 12px;border-radius:8px;background:#ededef;color:#0a0a0b;font:500 13px/1.2 -apple-system,BlinkMacSystemFont,'Inter',sans-serif;opacity:0;transform:translateY(4px);transition:opacity .2s,transform .2s;pointer-events:none}
.aired-toast.aired-on{opacity:1;transform:none}
@media (max-width:640px){.aired-deck-ui .aired-label{display:none}.aired-deck-ui{left:50%;transform:translateX(-50%);bottom:72px}.aired-toast{left:50%;transform:translate(-50%,4px);bottom:124px}.aired-toast.aired-on{transform:translate(-50%,0)}}
@media (prefers-reduced-motion:reduce){.aired-deck-ui,.aired-toast{transition:none}}
@media print{
@page{size:${SLIDE_WIDTH}px ${SLIDE_HEIGHT}px;margin:0}
html.aired-deck,html.aired-deck body{height:auto;overflow:visible;background:none}
html.aired-deck [data-aired-slide],html.aired-deck [data-aired-slide].aired-off{display:block!important;position:relative;left:auto;top:auto;transform:none;break-after:page;page-break-after:always}
.aired-deck-ui,.aired-toast,#__aired-bar{display:none!important}
}`;

/**
 * The viewer's script. Plain ES5 so it runs anywhere. Messages to and from
 * the speaker view (routes/presenter.ts) carry slide numbers only, never
 * notes: the notes stay on the speaker view's side.
 */
export const DECK_RUNTIME_JS = `(function(){
var d=document,root=d.documentElement,W=${SLIDE_WIDTH},H=${SLIDE_HEIGHT};
var all=d.getElementsByTagName("section"),S=[];
for(var i=0;i<all.length;i++){var p=all[i].parentElement,nested=false;while(p){if(p.tagName==="SECTION"){nested=true;break}p=p.parentElement}if(!nested)S.push(all[i])}
if(!S.length)return;
var bodyBg=getComputedStyle(d.body).backgroundColor;
if(!bodyBg||bodyBg==="rgba(0, 0, 0, 0)"||bodyBg==="transparent")bodyBg="#ffffff";
root.classList.add("aired-deck");
for(var j=0;j<S.length;j++){S[j].setAttribute("data-aired-slide",String(j+1));var bg=getComputedStyle(S[j]).backgroundColor;if(bg==="rgba(0, 0, 0, 0)"||bg==="transparent")S[j].style.backgroundColor=bodyBg}
var cur=-1,speaker=null;
var ico={prev:'<path d="M10 3 5 8l5 5"/>',next:'<path d="m6 3 5 5-5 5"/>',full:'<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"/>',link:'<path d="M6.5 9.5 9.5 6.5M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1"/>'};
function svg(n){return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+ico[n]+'</svg>'}
var ui=d.createElement("div");ui.className="aired-deck-ui";ui.setAttribute("role","toolbar");ui.setAttribute("aria-label","Slides");
ui.innerHTML='<button type="button" data-a="prev" aria-label="Previous slide">'+svg("prev")+'</button><span class="aired-count" aria-live="polite"></span><button type="button" data-a="next" aria-label="Next slide">'+svg("next")+'</button><button type="button" data-a="full" aria-label="Present full screen">'+svg("full")+'<span class="aired-label">Present</span></button><button type="button" data-a="link" aria-label="Copy a link to this slide">'+svg("link")+'</button>';
d.body.appendChild(ui);
var toast=d.createElement("div");toast.className="aired-toast";toast.setAttribute("role","status");d.body.appendChild(toast);
var count=ui.querySelector(".aired-count"),bPrev=ui.querySelector('[data-a="prev"]'),bNext=ui.querySelector('[data-a="next"]');
function fit(){var s=Math.min(innerWidth/W,innerHeight/H);root.style.setProperty("--aired-scale",String(s))}
function fromHash(){var m=/^#\\/?(\\d+)$/.exec(location.hash);if(!m)return 0;var n=parseInt(m[1],10);return Math.min(Math.max(n,1),S.length)-1}
function tell(w){try{if(w&&!w.closed)w.postMessage({aired:"deck",slide:cur+1,total:S.length},location.origin)}catch(e){}}
function go(i){i=Math.min(Math.max(i,0),S.length-1);if(i===cur)return;for(var k=0;k<S.length;k++)S[k].classList.toggle("aired-off",k!==i);cur=i;
count.textContent=(i+1)+" / "+S.length;bPrev.disabled=i===0;bNext.disabled=i===S.length-1;
var h="#/"+(i+1);if(location.hash!==h){try{history.replaceState(null,"",h)}catch(e){location.replace(h)}}
tell(window.opener);tell(speaker)}
function note(t){toast.textContent=t;toast.classList.add("aired-on");clearTimeout(note.t);note.t=setTimeout(function(){toast.classList.remove("aired-on")},1800)}
var presenting=false,bFull=ui.querySelector('[data-a="full"]');
function fsEl(){return d.fullscreenElement||d.webkitFullscreenElement}
function present(on){presenting=on;root.classList.toggle("aired-presenting",on);bFull.querySelector(".aired-label").textContent=on?"Exit":"Present";bFull.setAttribute("aria-label",on?"Stop presenting":"Present full screen");fit();wake()}
function full(){try{if(presenting){present(false);if(fsEl())(d.exitFullscreen||d.webkitExitFullscreen).call(d);return}
present(true);var r=root.requestFullscreen||root.webkitRequestFullscreen;if(r){var p=r.call(root);if(p&&p.catch)p.catch(function(){})}}catch(e){}}
function copy(){var u=location.href.split("#")[0]+"#/"+(cur+1);function done(){note("Link to slide "+(cur+1)+" copied")}
function ask(){try{window.prompt("Link to this slide",u)}catch(e){}}
try{navigator.clipboard.writeText(u).then(done,ask)}catch(e){ask()}}
function openSpeaker(){var u=location.pathname.replace(/\\/+$/,"")+"/presenter#/"+(cur+1);try{speaker=window.open(u,"aired-speaker-"+location.pathname.split("/")[2],"popup,width=980,height=640")}catch(e){speaker=null}if(!speaker)note("Allow pop-ups to open the speaker view")}
ui.addEventListener("click",function(e){var b=e.target.closest&&e.target.closest("button");if(!b)return;var a=b.getAttribute("data-a");if(a==="prev")go(cur-1);else if(a==="next")go(cur+1);else if(a==="full")full();else if(a==="link")copy()});
d.addEventListener("keydown",function(e){var t=e.target;if(e.defaultPrevented||e.altKey||e.ctrlKey||e.metaKey)return;if(t&&(t.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))return;
var k=e.key;if(k==="ArrowRight"||k==="ArrowDown"||k==="PageDown"||k===" "||k==="Spacebar"||k==="n"){if(t&&t.tagName==="BUTTON"&&k===" ")return;e.preventDefault();go(cur+1)}
else if(k==="ArrowLeft"||k==="ArrowUp"||k==="PageUp"||k==="p"){e.preventDefault();go(cur-1)}
else if(k==="Home"){e.preventDefault();go(0)}else if(k==="End"){e.preventDefault();go(S.length-1)}
else if(k==="f"||k==="F"){e.preventDefault();full()}else if(k==="s"||k==="S"){e.preventDefault();openSpeaker()}
else if(k==="Escape"&&presenting&&!fsEl()){present(false)}});
var tx=null,ty=0;
d.addEventListener("touchstart",function(e){if(e.touches.length!==1){tx=null;return}tx=e.touches[0].clientX;ty=e.touches[0].clientY},{passive:true});
d.addEventListener("touchend",function(e){if(tx===null)return;var t=e.changedTouches[0],dx=t.clientX-tx,dy=t.clientY-ty;tx=null;if(Math.abs(dx)>40&&Math.abs(dx)>Math.abs(dy)*1.5)go(dx<0?cur+1:cur-1)},{passive:true});
var idle=null,wasFs=false;function wake(){root.classList.remove("aired-idle");clearTimeout(idle);if(presenting)idle=setTimeout(function(){root.classList.add("aired-idle")},2500)}
function fsChange(){var now=!!fsEl();if(wasFs&&!now&&presenting)present(false);wasFs=now;fit();wake()}
d.addEventListener("mousemove",wake);d.addEventListener("touchstart",wake,{passive:true});d.addEventListener("fullscreenchange",fsChange);d.addEventListener("webkitfullscreenchange",fsChange);
window.addEventListener("message",function(e){if(e.origin!==location.origin||!e.source||(e.source!==window.opener&&e.source!==speaker))return;var m=e.data;if(!m||m.aired!=="deck")return;
if(typeof m.go==="number"&&isFinite(m.go))go(Math.floor(m.go)-1);else if(m.hello){tell(e.source)}});
addEventListener("resize",fit);addEventListener("hashchange",function(){go(fromHash())});
fit();go(fromHash());
})();`;
