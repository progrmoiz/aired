import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractTitle } from "@aired/core";
import { cardTitle } from "../src/lib/mcp-card.ts";
import { pageMeta } from "../src/lib/aired-bar.ts";
import { iconLinks } from "../src/lib/favicon.ts";
import { firstHeading, htmlIsDeck, htmlText } from "../src/lib/deck.ts";
import { appTitle, themeColorOf } from "../src/lib/app-install.ts";
import { attr, elementText, tagsIn } from "../src/lib/html-tags.ts";

/**
 * Crafted pages that made the old regexes rescan the rest of the input from
 * every position. At 200 KB each took 2–4 seconds (the Markdown heading over
 * 80); a page can be megabytes. Linear code does a megabyte in milliseconds,
 * so a generous budget still fails loudly if a quadratic regex comes back.
 */
const SIZE = 1024 * 1024;
const BUDGET_MS = 400;
const crafted = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));

function fast<T>(name: string, run: () => T): T {
  const start = performance.now();
  const out = run();
  const ms = performance.now() - start;
  assert.ok(ms < BUDGET_MS, `${name} took ${ms.toFixed(0)} ms on ${SIZE} bytes`);
  return out;
}

test("page titles: crafted HTML with endless unclosed <title stays fast", () => {
  for (const unit of ["<title", "<title ", "<title>x<", "<TITLE a='"]) {
    const html = crafted(unit);
    assert.equal(fast(`extractTitle ${unit}`, () => extractTitle(html)), null);
    assert.equal(fast(`cardTitle ${unit}`, () => cardTitle({ html })), null);
    fast(`appTitle ${unit}`, () => appTitle(html, null));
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

test("Markdown card titles: crafted headings and front matter stay fast and read the same", () => {
  // The old /^#[ \t]+(.+?)[ \t#]*$/m took over 80 s on 200 KB of this.
  const heading = "# " + " #".repeat(SIZE / 2) + "x";
  assert.match(fast("h1 hashes", () => cardTitle({ markdown: heading })) ?? "", /^# # #/);
  fast("h1 spaces", () => cardTitle({ markdown: "# a" + " ".repeat(SIZE) + "b" }));
  fast("front matter", () => cardTitle({ markdown: "---\ntitle: x" + " ".repeat(SIZE) + "y\n---\n" }));
  fast("many lines", () => cardTitle({ markdown: crafted("#\n") }));

  assert.equal(cardTitle({ markdown: "# Plan ##\n\nbody" }), "Plan");
  assert.equal(cardTitle({ markdown: "intro\n\n# Later heading  \n" }), "Later heading");
  assert.equal(cardTitle({ markdown: "## Not an h1\n# The h1" }), "The h1");
  assert.equal(cardTitle({ markdown: "# \n# Real" }), "Real", "an empty heading doesn't count");
  assert.equal(cardTitle({ markdown: "---\ntitle: \"Quoted\"  \n---\n# Heading" }), "Quoted");
  assert.equal(cardTitle({ markdown: "---\r\ntitle: 'CRLF'\r\n---\r\n" }), "CRLF");
  assert.equal(cardTitle({ markdown: "---\nauthor: me\n---\n# From heading" }), "From heading");
  assert.equal(cardTitle({ markdown: "#hashtag only" }), null);
});

test("meta description and OG tags: a head full of unclosed <meta stays fast", () => {
  const head = crafted("<meta ");
  const got = fast("pageMeta", () => pageMeta(`<html><head>${head}</head><body></body></html>`));
  assert.deepEqual([...got.has], []);
  assert.equal(got.description, undefined);
  fast("pageMeta no head end", () => pageMeta(crafted("<meta name=description ")));
  const real = pageMeta(`<head><meta property="og:title" content="T"><META NAME="description" content="A &amp; B"><meta-x name="description" content="no"></head>`);
  assert.deepEqual([...real.has], ["og:title"]);
  assert.equal(real.description, "A & B");
});

test("theme-color and icons: crafted <meta and <link stay fast", () => {
  assert.equal(fast("themeColorOf", () => themeColorOf(crafted("<meta "))), null);
  assert.equal(themeColorOf(`<head><meta name="theme-color" content="#336699"></head>`), "#336699");
  assert.deepEqual(fast("iconLinks", () => iconLinks(crafted("<link "), "https://example.com/")), []);
  assert.deepEqual(
    iconLinks(`<link rel="icon" href="/a.png" sizes="32x32"><LINK REL='icon' HREF='/b.svg'><link rel=stylesheet href=/c.css>`, "https://example.com/"),
    ["https://example.com/b.svg", "https://example.com/a.png"],
  );
});

test("slide titles: crafted unclosed headings stay fast and read the same", () => {
  assert.equal(fast("htmlIsDeck", () => htmlIsDeck(crafted("<meta "))), false);
  assert.equal(htmlIsDeck(crafted("<meta name=x>") + '<META name="aired" content="deck">'), true, "a marker after many metas still counts");
  for (const unit of ["<h1>", "<h1 ", "<h2>x</h1>", "<h1></h1 x"]) {
    fast(`firstHeading ${unit}`, () => firstHeading(crafted(unit)));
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

test("the shared tag reader: indexes stay right after characters that lowercase longer", () => {
  const html = "İİİİ<meta name='a' content='b'><title>T</title>";
  assert.deepEqual(tagsIn(html, "meta"), ["<meta name='a' content='b'>"]);
  assert.equal(elementText(html, "title"), "T");
  assert.equal(attr("<meta name='a' content='b'>", "content"), "b");
  // attr on one enormous tag is linear too.
  fast("attr", () => attr("<meta" + " name".repeat(SIZE / 5) + ">", "content"));
  fast("attr spaces", () => attr("<meta content" + " ".repeat(SIZE) + "x>", "content"));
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
