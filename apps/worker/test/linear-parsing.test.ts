import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractTitle } from "@aired/core";
import { cardTitle } from "../src/lib/mcp-card.ts";
import { pageMeta } from "../src/lib/aired-bar.ts";
import { iconLinks } from "../src/lib/favicon.ts";
import { DECK_MARKER_SCAN, firstHeading, htmlIsDeck, htmlText } from "../src/lib/deck.ts";
import { appTitle, themeColorOf } from "../src/lib/app-install.ts";
import { attr, elementText, tagsIn } from "../src/lib/html-tags.ts";
import { assertLinear } from "./helpers/growth.ts";

/**
 * Crafted pages that made the old regexes rescan the rest of the input from
 * every position. At 200 KB each took 2–4 seconds (the Markdown heading over
 * 80); a page can be megabytes. Each case is checked by how its time grows
 * from 32 KB to 128 KB of crafted input (helpers/growth.ts: about 4x is
 * linear, 16x quadratic), not against a wall-clock budget, so a busy machine
 * doesn't fail it; the answer is then read on a megabyte.
 */
const SIZE = 1024 * 1024;
const crafted = (unit: string, size = SIZE) => unit.repeat(Math.ceil(size / unit.length));

async function fast<I, T>(name: string, make: (size: number) => I, run: (input: I) => T): Promise<T> {
  await assertLinear(name, make, run);
  return run(make(SIZE));
}

test("page titles: crafted HTML with endless unclosed <title stays fast", async () => {
  for (const unit of ["<title", "<title ", "<title>x<", "<TITLE a='"]) {
    const make = (n: number) => crafted(unit, n);
    assert.equal(await fast(`extractTitle ${unit}`, make, (html) => extractTitle(html)), null);
    assert.equal(await fast(`cardTitle ${unit}`, make, (html) => cardTitle({ html })), null);
    await fast(`appTitle ${unit}`, make, (html) => appTitle(html, null));
  }
});

test("page titles: same answers as the old regex on ordinary pages", () => {
  const old = (html: string) => /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || null;
  for (const html of [
    "<html><head><title>Hello</title></head></html>",
    "<TITLE lang='en'>  Spaced  </Title>",
    "<title></title><title>Second</title>",
    "<title>a<b>c</b></title><svg><title>icon</title></svg>",
    "<title <title>x</title>",
    "<title>never closed",
    "no title at all",
    "<title>İstanbul</title>",
    "<p>İİİ</p><title>after a long-lowercase letter</title>",
  ]) {
    assert.equal(extractTitle(html), old(html), html);
    assert.equal(cardTitle({ html }), old(html), html);
  }
  assert.equal(extractTitle("<titlebar>x</title>"), null, "a different tag isn't a title");
});

test("Markdown card titles: crafted headings and front matter stay fast and read the same", async () => {
  // The old /^#[ \t]+(.+?)[ \t#]*$/m took over 80 s on 200 KB of this.
  assert.match((await fast("h1 hashes", (n) => "# " + " #".repeat(n / 2) + "x", (markdown) => cardTitle({ markdown }))) ?? "", /^# # #/);
  await fast("h1 spaces", (n) => "# a" + " ".repeat(n) + "b", (markdown) => cardTitle({ markdown }));
  await fast("front matter", (n) => "---\ntitle: x" + " ".repeat(n) + "y\n---\n", (markdown) => cardTitle({ markdown }));
  await fast("many lines", (n) => crafted("#\n", n), (markdown) => cardTitle({ markdown }));

  assert.equal(cardTitle({ markdown: "# Plan ##\n\nbody" }), "Plan");
  assert.equal(cardTitle({ markdown: "intro\n\n# Later heading  \n" }), "Later heading");
  assert.equal(cardTitle({ markdown: "## Not an h1\n# The h1" }), "The h1");
  assert.equal(cardTitle({ markdown: "# \n# Real" }), "Real", "an empty heading doesn't count");
  assert.equal(cardTitle({ markdown: "---\ntitle: \"Quoted\"  \n---\n# Heading" }), "Quoted");
  assert.equal(cardTitle({ markdown: "---\r\ntitle: 'CRLF'\r\n---\r\n" }), "CRLF");
  assert.equal(cardTitle({ markdown: "---\nauthor: me\n---\n# From heading" }), "From heading");
  assert.equal(cardTitle({ markdown: "#hashtag only" }), null);
});

test("meta description and OG tags: a head full of unclosed <meta stays fast", async () => {
  const got = await fast("pageMeta", (n) => `<html><head>${crafted("<meta ", n)}</head><body></body></html>`, pageMeta);
  assert.deepEqual([...got.has], []);
  assert.equal(got.description, undefined);
  await fast("pageMeta no head end", (n) => crafted("<meta name=description ", n), pageMeta);
  const real = pageMeta(`<head><meta property="og:title" content="T"><META NAME="description" content="A &amp; B"><meta-x name="description" content="no"></head>`);
  assert.deepEqual([...real.has], ["og:title"]);
  assert.equal(real.description, "A & B");
});

test("theme-color and icons: crafted <meta and <link stay fast", async () => {
  assert.equal(await fast("themeColorOf", (n) => crafted("<meta ", n), themeColorOf), null);
  assert.equal(themeColorOf(`<head><meta name="theme-color" content="#336699"></head>`), "#336699");
  assert.deepEqual(await fast("iconLinks", (n) => crafted("<link ", n), (html) => iconLinks(html, "https://example.com/")), []);
  assert.deepEqual(
    iconLinks(`<link rel="icon" href="/a.png" sizes="32x32"><LINK REL='icon' HREF='/b.svg'><link rel=stylesheet href=/c.css>`, "https://example.com/"),
    ["https://example.com/b.svg", "https://example.com/a.png"],
  );
});

test("slide titles: crafted unclosed headings stay fast and read the same", async () => {
  assert.equal(await fast("htmlIsDeck", (n) => crafted("<meta ", n), htmlIsDeck), false);
  for (const unit of ["<meta>", "<meta name=aired>", "<META NAME = ", "<meta name=\"aired\" content=x>"]) {
    assert.equal(await fast(`htmlIsDeck ${unit}`, (n) => crafted(unit, n), htmlIsDeck), false);
  }
  // It reads only the first DECK_MARKER_SCAN characters, where the marker belongs (<head>).
  const marker = '<META name="aired" content="deck">';
  const filler = (n: number) => "<meta name=x>".repeat(Math.ceil(n / 13)).slice(0, n);
  assert.equal(htmlIsDeck(filler(DECK_MARKER_SCAN - marker.length) + marker), true, "a marker inside the scanned slice counts after many metas");
  assert.equal(htmlIsDeck(filler(DECK_MARKER_SCAN) + marker), false, "past the slice it isn't read");
  for (const unit of ["<h1>", "<h1 ", "<h2>x</h1>", "<h1></h1 x"]) {
    await fast(`firstHeading ${unit}`, (n) => crafted(unit, n), firstHeading);
  }
  const old = (html: string) => {
    const m = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i.exec(html);
    return m === null ? null : htmlText(m[2]!).replace(/\s+/g, " ").trim() || null;
  };
  for (const html of [
    "<h1>Title</h1>",
    "<H2 class='x'>Two</h2 >",
    "<h1>open<h2>Second</h2>",
    "<h1x>no</h1x><h3>Three</h3>",
    "<h1>a</h2><h1>b</h1>",
    "<h1>first</h1 x><h1>second</h1>",
    "plain",
  ]) {
    assert.equal(firstHeading(html), old(html), html);
  }
});

test("the shared tag reader: indexes stay right after characters that lowercase longer", async () => {
  const html = "İİİİ<meta name='a' content='b'><title>T</title>";
  assert.deepEqual(tagsIn(html, "meta"), ["<meta name='a' content='b'>"]);
  assert.equal(elementText(html, "title"), "T");
  assert.equal(attr("<meta name='a' content='b'>", "content"), "b");
  // attr on one enormous tag is linear too.
  await fast("attr", (n) => "<meta" + " name".repeat(n / 5) + ">", (tag) => attr(tag, "content"));
  await fast("attr spaces", (n) => "<meta content" + " ".repeat(n) + "x>", (tag) => attr(tag, "content"));
});

test("no <tag[^>]*> regex reads untrusted page HTML in the server", () => {
  // Each file that reads a page's title, meta, links or headings.
  for (const file of ["routes/viewer.ts", "lib/aired-bar.ts", "lib/favicon.ts", "lib/mcp-card.ts", "lib/deck.ts", "lib/app-install.ts", "lib/html-tags.ts"]) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    // Ignore the service worker source app-install.ts serves to browsers (a template string).
    const code = src.split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join("\n");
    const server = file === "lib/app-install.ts" ? code.replace(/function linkedAssets\(html\)[\s\S]*?\n}\n/, "") : code;
    assert.doesNotMatch(server, /[/(]<(title|meta|link|h\(\[1-6\]\))[^/\n]*\[\^>\]\*/, file);
  }
  const core = readFileSync(new URL("../../../packages/core/src/validate.ts", import.meta.url), "utf8");
  assert.doesNotMatch(core.split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join("\n"), /<title\[\^>\]\*/);
});

// --- Second round: edits that run on every view, and deck parsing at publish ---------------

const { injectEarlyScript } = await import("../src/lib/sandbox-shim.ts");
const { ASIDE_TAG_SCAN, injectDeckRuntime, parseHtmlDeck, stripNotes, topLevelSections } = await import("../src/lib/deck.ts");
const { detectSpam } = await import("../src/lib/spam.ts");
const { replaceElements, replaceTags, replaceOpenTags, openTagEnd, beforeLast } = await import("../src/lib/html-tags.ts");

test("the early script: a page of repeated <head or <html stays fast on every view, and lands where it did", async () => {
  // At 300 KB of "<head " the old /<head(?:\s[^>]*)?>/ took 6.9 s.
  for (const unit of ["<head ", "<html ", "<head x", "<HEAD\t"]) await fast(`injectEarlyScript ${unit}`, (n) => crafted(unit, n), (html) => injectEarlyScript(html, "<s>"));
  const old = (html: string, script: string) => {
    for (const p of [/<head(?:\s[^>]*)?>/i, /<html(?:\s[^>]*)?>/i, /^\s*<!doctype[^>]*>/i]) {
      const m = p.exec(html);
      if (m) return html.slice(0, m.index + m[0].length) + script + html.slice(m.index + m[0].length);
    }
    return script + html;
  };
  for (const html of [
    "<!doctype html><html lang=en><head><title>x</title></head><body></body></html>",
    "<!DOCTYPE html><HTML><HEAD data-x='1'>",
    "<header>not a head</header><head>",
    "<html><body>no head</body></html>",
    "  <!doctype html><p>only a doctype</p>",
    "<p>nothing at all</p>",
    "<head",
    "<head\n>",
    "İİ<head>after long lowercase</head>",
  ]) assert.equal(injectEarlyScript(html, "<s>"), old(html, "<s>"), html);
});

test("before the last </body> and the first </head>: fast, and the same place as the lookahead regex", async () => {
  const make = (n: number) => crafted("</body>", n);
  await fast("injectDeckRuntime </body>", make, injectDeckRuntime);
  await fast("beforeLast", make, (html) => beforeLast(html, "</body>", "x"));
  const old = (h: string, m: string) => (/<\/body>/i.test(h) ? h.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${m}</body>`) : h + m);
  for (const h of ["<body>a</body>", "<body>a</body><script>'</body>'</script></body>", "no body", "</body></body>"]) {
    assert.equal(beforeLast(h, "</body>", "M") ?? h + "M", old(h, "M"), h);
  }
  // The same place for an upper-case tag, which now keeps its own case (the regex rewrote it).
  assert.equal(beforeLast("<p></p></BODY>", "</body>", "M"), "<p></p>M</BODY>");
});

test("deck parsing: crafted unclosed <script, <section, <aside and comments stay fast", async () => {
  // About 1.3 s each on 140 KB before.
  for (const unit of ["<script ", "<section ", "<aside ", "<aside class=notes>", "<!--", "<style>x</script>", "<section><!--", "<"]) {
    await fast(`topLevelSections ${unit}`, (n) => crafted(unit, n), topLevelSections);
    await fast(`stripNotes ${unit}`, (n) => crafted(unit, n), stripNotes);
  }
  await fast("parseHtmlDeck notes", (n) => "<section>" + crafted("<aside class=notes>", n) + "</section>", parseHtmlDeck);
  await fast("parseHtmlDeck many slides", (n) => crafted("<!-- c --><section><h1>t</h1><aside class=notes>n</aside></section>", n), parseHtmlDeck);
  for (const unit of ["<", "<script", "<li ", "<br", "a" + " ".repeat(1000) + "b", "<style>"]) await fast(`htmlText ${unit.slice(0, 8)}`, (n) => crafted(unit, n), htmlText);
});

test("deck notes: one long <aside> tag with an unclosed class value stays fast", async () => {
  // `<aside class="` and "notes " 50,000 times, no closing quote: 6.8 s in stripNotes and 13.7 s in parseHtmlDeck with the regex.
  for (const tag of [
    (n: number) => '<aside class="' + "notes ".repeat(n / 6) + ">x</aside>",
    (n: number) => "<aside class='" + "notes ".repeat(n / 6) + ">x</aside>",
    (n: number) => '<aside class="' + "x".repeat(n) + ">x</aside>",
    (n: number) => "<aside " + 'class="a" '.repeat(n / 10) + ">x</aside>",
    (n: number) => "<aside " + "class= ".repeat(n / 7) + ">x</aside>",
  ]) {
    await fast("stripNotes long tag", tag, stripNotes);
    await fast("parseHtmlDeck long tag", (n) => `<section>${tag(n)}</section>`, parseHtmlDeck);
  }
  // Only the first ASIDE_TAG_SCAN characters of a tag are read for its class.
  const late = `<aside ${"data-x=1 ".repeat(ASIDE_TAG_SCAN / 9 + 1)}class="notes">n</aside>`;
  assert.equal(stripNotes(late), late);
  assert.equal(stripNotes('<aside data-x=1 class="notes">n</aside>k'), "k");
});

test("deck notes: the class check matches the regex it replaces", () => {
  const OLD = /\bclass\s*=\s*(?:"[^"]*\bnotes\b[^"]*"|'[^']*\bnotes\b[^']*'|notes\b)/i;
  for (const attrs of [
    ' class="notes"', " class='slide notes'", " class=notes", ' CLASS = "Notes"', ' class="slide-notes"', ' class="notesy"', ' class="my_notes"',
    ' data-class="notes"', ' subclass="notes"', ' class="a" class="notes"', ' class="unclosed notes', " class='x\" notes'", ' class=notesy',
    ' class="a\'b" title=\'notes\'', ' class=""', ' class', ' class=  \n "notes"', ' title="class=notes"',
  ]) {
    const html = `<aside${attrs}>body</aside>tail`;
    assert.equal(stripNotes(html) === "tail", OLD.test(attrs), attrs);
  }
});

test("deck parsing: same slides, notes and titles as the old regexes on ordinary decks", () => {
  const oldOpaque = (html: string) => [...html.matchAll(/<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi)].map((m) => [m.index!, m.index! + m[0].length] as [number, number]);
  const oldSections = (html: string) => {
    const skip = oldOpaque(html);
    const out: Array<[number, number]> = [];
    let depth = 0, start = -1;
    for (const m of html.matchAll(/<(\/?)section\b[^>]*>/gi)) {
      if (skip.some(([a, b]) => m.index! >= a && m.index! < b)) continue;
      if (m[1] === "") { if (depth === 0) start = m.index!; depth++; } else if (depth > 0) { depth--; if (depth === 0) out.push([start, m.index! + m[0].length]); }
    }
    return out;
  };
  const NOTES = /<aside\b[^>]*\bclass\s*=\s*(?:"[^"]*\bnotes\b[^"]*"|'[^']*\bnotes\b[^']*'|notes\b)[^>]*>([\s\S]*?)<\/aside\s*>/gi;
  const oldStrip = (html: string) => { let out = html; for (let i = 0; i < 10; i++) { const n = out.replace(NOTES, ""); if (n === out) break; out = n; } return out; };
  const decks = [
    `<!doctype html><meta name="aired" content="deck"><section><h1>One</h1><aside class="notes">Say <b>hi</b></aside></section><section><h2 class=x>Two</h2><p>body</p><aside class='slide notes'>second</aside></section>`,
    `<section>a<section>nested</section>b</section><SECTION>c</SECTION >`,
    `<script>var s = "<section>no</section>";</script><section>yes</section><!-- <section>commented</section> --><textarea><section></textarea><section>two</section>`,
    `<template><section>t</section></template><style>section{}</style><section>s</section><!-- unclosed <section>`,
    `<section><aside class=notes>outer <aside>inner</aside> tail</aside></section><aside class="notes">loose</aside><aside class="sidebar">kept</aside>`,
    `<section data-class="notes"><aside data-class="notes">counted by the old regex too</aside></section><sections>not a section</sections>`,
    `<section><ul><li>one<li class=x>two</ul><br/>end&amp;more   \n\n\n\nlast</section>`,
    `<section><aside class="notes">never closed</section>`,
  ];
  for (const html of decks) {
    assert.deepEqual(topLevelSections(html), oldSections(html), html);
    assert.equal(stripNotes(html), oldStrip(html), html);
    const deck = parseHtmlDeck(html);
    const oldNotes = oldSections(html).map(([a, b]) => [...html.slice(a, b).matchAll(NOTES)].map((m) => oldText(m[1]!)).filter((n) => n !== "").join("\n\n"));
    assert.deepEqual(deck.notes, oldNotes, html);
  }
});

/** htmlText as it was, for comparing. */
function oldText(html: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") { const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all; }
    return named[e.toLowerCase()] ?? all;
  });
  return decode(html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr|blockquote|pre)\s*>/gi, "\n").replace(/<li\b[^>]*>/gi, "- ").replace(/<[^>]*>/g, ""))
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

test("htmlText: same text as before", () => {
  for (const html of [
    "<p>One</p><p>Two &amp; three</p>",
    "<ul><li>a</li><li class=x>b</li></ul>",
    "<style>p{}</style><script>alert('<p>')</script>text<br>next<BR/>last",
    "<style>a</script>b</style>c<script>d</style>e</script>f",
    "keep < this and > that",
    "<b>x</b>  \t\nline   \n\n\n\nend",
    "<script>never closed <p>x</p>",
    "a<>b<<c>d",
  ]) assert.equal(htmlText(html), oldText(html), html);
});

test("the shared element and tag scans match the regexes they replace", async () => {
  const cases = ["<script>a</script>b<SCRIPT x>c</script >d", "<scripts>x</scripts>", "<script>open", "<a><b>", "a<>b", "<<x>", "<li>1<li x>2<lix>3", "<li"];
  for (const h of cases) {
    assert.equal(replaceElements(h, ["script", "style"], ""), h.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ""), h);
    assert.equal(replaceTags(h, ""), h.replace(/<[^>]*>/g, ""), h);
    assert.equal(replaceTags(h, " ", true), h.replace(/<[^>]+>/g, " "), h);
    assert.equal(replaceOpenTags(h, "li", "- "), h.replace(/<li\b[^>]*>/gi, "- "), h);
  }
  assert.equal(openTagEnd("<header><head>", "head"), 14);
  // The spam check reads visible text in one pass too.
  await fast("detectSpam <script", (n) => crafted("<script ", n), (html) => detectSpam(html, null));
  await fast("detectSpam <style", (n) => crafted("<style>", n), (html) => detectSpam(html, null));
});

test("no per-view or deck regex rescans the rest of the page", () => {
  for (const file of ["lib/sandbox-shim.ts", "lib/deck.ts", "lib/pdf-export.ts", "lib/export-formats.ts", "lib/spam.ts"]) {
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    const code = src.split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join("\n");
    assert.doesNotMatch(code, /\(\?!\[\\s\\S\]\*/, `${file}: a lookahead over the rest of the page`);
    assert.doesNotMatch(code, /<(head|html|section|aside|li|script|style)\\b\[\^>\]\*|<(head|html)\(\?:\\s\[\^>\]\*\)/, `${file}: a [^>]* tag regex`);
    assert.doesNotMatch(code, /\.replace\(\/<\[\^>\]\*?\+?>\//, `${file}: a <[^>]*> tag strip`);
  }
});

test("front matter lines, CSS comments and a value's first part: same answers as the old regexes, fuzzed", async () => {
  const { frontMatterLine } = await import("../src/lib/deck.ts");
  const { firstValue, withoutComments } = await import("../src/lib/app-install.ts");
  const oldLine = (l: string) => { const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(l); return m === null ? null : [m[1], m[2]]; };
  const oldStrip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
  const oldFirst = (v: string) => v.split(/\s+(?![^(]*\))/)[0];
  // A seeded generator over the characters these care about, so a failure repeats.
  let seed = 12345;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
  const pick = (alphabet: string[], max: number) => Array.from({ length: rnd(max) }, () => alphabet[rnd(alphabet.length)]).join("");
  const lineChars = ["a", "Z", "_", "-", "1", ":", " ", "\t", " ", "\r", '"', "x"];
  const cssChars = ["/", "*", "a", " ", "{", "\n"];
  const valueChars = ["a", " ", "(", ")", ",", "\t", "#", "1"];
  for (let i = 0; i < 20_000; i++) {
    const l = pick(lineChars, 14);
    assert.deepEqual(frontMatterLine(l), oldLine(l), JSON.stringify(l));
    const c = pick(cssChars, 14);
    assert.equal(withoutComments(c), oldStrip(c), JSON.stringify(c));
    const v = pick(valueChars, 14).trim();
    // The old split only differs on unbalanced ")" (no colour has one); compare where parentheses balance.
    if (!/\)[^(]*$/.test(v.replace(/\([^()]*\)/g, "")) && (v.match(/\(/g)?.length ?? 0) === (v.match(/\)/g)?.length ?? 0)) assert.equal(firstValue(v), oldFirst(v), JSON.stringify(v));
  }
  for (const v of ["rgb(1, 2, 3) url(x)", "#fff", "red no-repeat", "hsl(0 0% 100% / .5) fixed", "var(--bg, #fff) center"]) assert.equal(firstValue(v), oldFirst(v), v);
});

test("the tablet check: same device as /Android(?!.*Mobile)/ did, on real and fuzzed user agents", async () => {
  const { deviceOf } = await import("../src/lib/opens.ts");
  const old = (ua: string) => (/iPad|Tablet|PlayBook|Silk|Kindle|(Android(?!.*Mobile))/i.test(ua) ? "tablet" : /Mobi|iPhone|iPod|Android|Windows Phone|IEMobile/i.test(ua) ? "mobile" : /Windows|Macintosh|Mac OS X|X11|Linux|CrOS/i.test(ua) ? "desktop" : "other");
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
  const parts = ["Android", "android", "Mobile", "MOBILE", " ", "Linux", "x", "Mobi"];
  for (let i = 0; i < 20_000; i++) {
    const ua = Array.from({ length: 1 + rnd(6) }, () => parts[rnd(parts.length)]).join("");
    assert.equal(deviceOf(ua), old(ua), ua);
  }
  for (const ua of ["Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 Chrome/120 Safari/537.36", "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36"]) assert.equal(deviceOf(ua), old(ua), ua);
});
