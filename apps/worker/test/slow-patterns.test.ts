import { test } from "node:test";
import "./helpers/worker-stubs.ts";
import { assertLinear, repeatTo, type GrowthOptions } from "./helpers/growth.ts";

/**
 * A standing guard against slow-pattern bugs: regexes that backtrack, or scans
 * that rescan the rest of the input from every position, so a crafted page
 * (or stylesheet, or Markdown file) of a few hundred KB takes seconds. That
 * shape turned up in four separate features in one week (titles and meta
 * tags, the early script, deck parsing, brand kits, design-system import).
 *
 * Every function here reads untrusted HTML, CSS, Markdown or text (pages,
 * stylesheets, logos, design files, other servers' answers). Each runs
 * on every adversarial input of its kind at 32 KB and 128 KB, and the time on
 * the big input must stay near 4x the small one (linear), not 16x
 * (quadratic). See helpers/growth.ts: the check compares the two runs, so a
 * busy machine slows both alike and doesn't fail it.
 *
 * Adding a function: put a line in CASES with the kind of text it reads. If it
 * only reads part of its input (a <head>, a <section>), give it a `wrap` that
 * puts the crafted text there. If it caps its input, give it `sizes` below the
 * cap. Extra crafted units go in `units`.
 */

const { extractTitle } = await import("@aired/core");
const deck = await import("../src/lib/deck.ts");
const tags = await import("../src/lib/html-tags.ts");
const { injectEarlyScript } = await import("../src/lib/sandbox-shim.ts");
const { detectSpam } = await import("../src/lib/spam.ts");
const { cardTitle } = await import("../src/lib/mcp-card.ts");
const { pageMeta, injectAiredBar } = await import("../src/lib/aired-bar.ts");
const { iconLinks, sanitizeSvg } = await import("../src/lib/favicon.ts");
const install = await import("../src/lib/app-install.ts");
const { stripAuthorAppTags } = await import("../src/lib/app-tags.ts");
const { printHtml } = await import("../src/lib/pdf-export.ts");
const { shotHtml, servedKind, publicMarkdown } = await import("../src/lib/export-formats.ts");
const brand = await import("../src/lib/brand-kit.ts");
const ds = await import("../src/lib/design-system.ts");
const imp = await import("../src/lib/design-import.ts");
const diff = await import("../src/lib/version-diff.ts");
const md = await import("../src/lib/doc-render.ts");
const { buildContent } = await import("../src/lib/page-content.ts");
const { streamStop } = await import("../src/lib/source-mcp.ts");
const { deviceOf } = await import("../src/lib/opens.ts");

type Kind = "html" | "css" | "markdown" | "svg" | "text";

/** Inputs that made a regex or scan restart from every position: unclosed tags, open comments, runs of one character. */
const UNITS: Record<Kind, string[]> = {
  html: [
    "<", "<title", "<title ", "<TITLE a='", "<head ", "<html ", "<HEAD\t", "<meta ", "<meta name=description ", "<link ", "<link rel=icon ",
    "<body ", "<section", "<section>", "<aside class=notes>", "<aside class='", "<script", "<script>", "<style>", "<!--", "<!-- c -->",
    "</body>", "</head>", "<h1", "<h1>", "<svg ", "<img src=", "<a href='", "&#x", "<meta name=aired-brand ", "<style id=\"aired-brand\">",
    " ", "\n", "a ",
  ],
  css: ["/*", "url(", "url( ", "url(#a ", "@import ", "--x:", "--brand-", ":root{", "a{b:", "{", "'", '"', "\\", "rgb(", "#", "@media ", ";", " ", "font-family:", "var(--"],
  markdown: ["#", "# ", " #", "#\n", "---\n", "-", "*", "_", "`", "```", "[", "](", "<!--", "Note:", "|", ">", "\n", " ", "<", "![", "**a", "1. ", "title: x"],
  text: ["x", " ", "\n", "\r", "\r\n", "data: ", "\n\r", ":", "{"],
  svg: ["<", "<svg ", "<!---->", "<!--", "<style>", "<script", "<rect style=\"fill:url(", "url(", "/*", "<![CDATA[", "<?", "&#", " ", "<!DOCTYPE [", "<!a>", "<!a[", "<!a[]>", "<a href=", "<x:script>"],
};

type Case = {
  name: string;
  kind: Kind;
  run: (input: string) => unknown;
  /** Where the crafted text goes in a whole input. */
  wrap?: (crafted: string) => string;
  units?: string[];
  opts?: GrowthOptions;
};

const BAR = { origin: "https://aired.test", id: "pg", title: "T", readCount: 0 };
const BRAND = brand.parseSettings(null);
const TOKENS = ds.defaultTokens("Acme");
const page = (body: string) => `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`;
const SIZES_24K: GrowthOptions = { sizes: [6 * 1024, 24 * 1024], floorMs: 5 };
/** markdown-it is linear but slow per byte: smaller inputs keep the file quick, and quadratic code still shows. */
const MARKDOWN_IT: GrowthOptions = { sizes: [16 * 1024, 64 * 1024], floorMs: 10, reps: 3 };

/** For crafted text inside an attribute or declaration value. */
const VALUE_UNITS = ["a ", " ", "(", "a( ", ")", "&#", "'", "\u2028", "x\u2028 ", ", "];
/** One front matter line of a crafted value; "x" and a line separator at the end made the old line regex try every split. */
const FRONT_LINE = (s: string) => `---\ntitle:${s}x\u2028\n---\nbody`;
const FRONT_UNITS = [" ", "\t", " :", "a "];

export const CASES: Case[] = [
  // Titles, meta tags and icons
  { name: "extractTitle", kind: "html", run: (s) => extractTitle(s) },
  { name: "cardTitle html", kind: "html", run: (s) => cardTitle({ html: s }) },
  { name: "pageMeta", kind: "html", run: (s) => pageMeta(s), wrap: (s) => `<html><head>${s}</head><body></body></html>` },
  { name: "injectAiredBar", kind: "html", run: (s) => injectAiredBar(s, BAR) },
  { name: "iconLinks", kind: "html", run: (s) => iconLinks(s, "https://example.com/") },
  { name: "appTitle", kind: "html", run: (s) => install.appTitle(s, null) },
  { name: "themeColorOf", kind: "html", run: (s) => install.themeColorOf(s) },
  { name: "backgroundOf (app)", kind: "html", run: (s) => install.backgroundOf(s) },
  { name: "ownIconOf", kind: "html", run: (s) => install.ownIconOf(s) },
  { name: "appLook + appHeadTags", kind: "html", run: (s) => install.appHeadTags("https://aired.test", "pg", install.appLook(s, "Fallback", () => "A"), s) },
  // Decks: marker, sections, notes, text, headings, runtime
  { name: "htmlIsDeck", kind: "html", run: (s) => deck.htmlIsDeck(s) },
  { name: "topLevelSections", kind: "html", run: (s) => deck.topLevelSections(s) },
  { name: "parseHtmlDeck", kind: "html", run: (s) => deck.parseHtmlDeck(s), wrap: (s) => `<section>${s}</section>` },
  { name: "parseHtmlDeck many slides", kind: "html", run: (s) => deck.parseHtmlDeck(s), units: ["<!-- c --><section><h1>t</h1><aside class=notes>n</aside></section>"] },
  { name: "stripNotes", kind: "html", run: (s) => deck.stripNotes(s) },
  { name: "htmlText", kind: "html", run: (s) => deck.htmlText(s), units: ["a" + " ".repeat(1000) + "b", "<li ", "<br"] },
  { name: "firstHeading", kind: "html", run: (s) => deck.firstHeading(s) },
  { name: "injectDeckRuntime", kind: "html", run: (s) => deck.injectDeckRuntime(s) },
  // The early script and head injection (every view)
  { name: "injectEarlyScript", kind: "html", run: (s) => injectEarlyScript(s, "<s>") },
  { name: "openTagEnd head", kind: "html", run: (s) => tags.openTagEnd(s, "head") },
  { name: "beforeFirst </head>", kind: "html", run: (s) => tags.beforeFirst(s, "</head>", "x") },
  { name: "beforeLast </body>", kind: "html", run: (s) => tags.beforeLast(s, "</body>", "x") },
  { name: "tagsIn meta", kind: "html", run: (s) => tags.tagsIn(s, "meta") },
  { name: "elementText title", kind: "html", run: (s) => tags.elementText(s, "title") },
  { name: "attr", kind: "html", run: (s) => tags.attr(s, "content"), units: [" name", " ", "content", "content=", "='"], wrap: (s) => `<meta${s}>` },
  { name: "replaceElements script/style", kind: "html", run: (s) => tags.replaceElements(s, ["script", "style"], " ") },
  { name: "replaceTags", kind: "html", run: (s) => tags.replaceTags(s, " ") },
  // Spam checks
  { name: "detectSpam", kind: "html", run: (s) => detectSpam(s, null) },
  // Export helpers (PDF, PNG, Markdown download)
  { name: "printHtml deck", kind: "html", run: (s) => printHtml(s, { kind: "deck", footer: true }) },
  { name: "printHtml page", kind: "html", run: (s) => printHtml(s, { kind: "page", footer: false }) },
  { name: "shotHtml", kind: "html", run: (s) => shotHtml(s, { footer: true, full: true }) },
  { name: "servedKind", kind: "html", run: (s) => servedKind(s) },
  { name: "publicMarkdown", kind: "markdown", run: (s) => publicMarkdown(s, "deck") },
  // Brand kits
  { name: "brandMeta", kind: "html", run: (s) => brand.brandMeta(s) },
  { name: "asksForBrandFonts", kind: "html", run: (s) => brand.asksForBrandFonts(s) },
  { name: "injectBrandHtml", kind: "html", run: (s) => brand.injectBrandHtml(s, BRAND) },
  { name: "tagAttrs", kind: "html", run: (s) => brand.tagAttrs(s), wrap: (s) => `<meta ${s}>`, units: ["name=x ", "a='", 'b="', "c=", " "] },
  { name: "safeSvgCss", kind: "css", run: (s) => brand.safeSvgCss(s) },
  { name: "sanitizeLogoSvg", kind: "svg", run: (s) => brand.sanitizeLogoSvg(s), wrap: (s) => `<svg>${s}</svg>` },
  { name: "opensAsSvg", kind: "svg", run: (s) => brand.opensAsSvg(s) },
  { name: "checkLogo (svg text)", kind: "svg", run: (s) => brand.checkLogo(new TextEncoder().encode(s)) },
  // Design systems: component HTML, README, tokens.css and DESIGN.md import, the URL import's tag scanner
  { name: "sanitizeComponentHtml", kind: "html", run: (s) => ds.sanitizeComponentHtml(s), opts: SIZES_24K },
  { name: "checkReadme", kind: "markdown", run: (s) => ds.checkReadme(s), opts: { sizes: [16 * 1024, 64 * 1024] } },
  { name: "stripCssComments", kind: "css", run: (s) => imp.stripCssComments(s) },
  { name: "cssDeclarations", kind: "css", run: (s) => imp.cssDeclarations(s) },
  { name: "importCss (tokens.css)", kind: "css", run: (s) => imp.importCss(s) },
  { name: "importCss in :root", kind: "css", run: (s) => imp.importCss(s), wrap: (s) => `:root{--brand-primary:#4f46e5;${s}}` },
  { name: "importMarkdown (DESIGN.md)", kind: "markdown", run: (s) => imp.importMarkdown(s), opts: { sizes: [32 * 1024, 128 * 1024] } },
  { name: "looseColors", kind: "markdown", run: (s) => imp.looseColors(s), units: ["#", "#abc", "primary: #", "- **", "`#"] },
  { name: "design-import tagsIn link", kind: "html", run: (s) => imp.tagsIn(s, "link") },
  { name: "design-import tagsIn meta", kind: "html", run: (s) => imp.tagsIn(s, "meta") },
  // Version diff
  { name: "readPage", kind: "html", run: (s) => diff.readPage(s) },
  { name: "shortenDataUris", kind: "html", run: (s) => diff.shortenDataUris(s), units: ["data:", "data:image/png;base64,", "src=\"data:"] },
  { name: "summarizeChange", kind: "html", run: (s) => diff.summarizeChange(s, s + "x") },
  { name: "diffVersions", kind: "html", run: (s) => diff.diffVersions({ html: s, markdown: null }, { html: "<p>x</p>", markdown: null }) },
  // App tags (the node stand-in for HTMLRewriter; workerd parses like a browser)
  { name: "stripAuthorAppTags", kind: "html", run: (s) => stripAuthorAppTags(s, undefined), units: ["<meta name=", "<link rel=", "<meta name='apple-mobile-web-app-title' ", "&#"] },
  // Markdown
  { name: "renderMarkdown", kind: "markdown", run: (s) => md.renderMarkdown(s), opts: MARKDOWN_IT },
  { name: "renderMarkdownPage deck", kind: "markdown", run: (s) => md.renderMarkdownPage(s, { deck: true }), opts: MARKDOWN_IT },
  { name: "firstMarkdownHeading", kind: "markdown", run: (s) => md.firstMarkdownHeading(s), opts: MARKDOWN_IT },
  { name: "cardTitle markdown", kind: "markdown", run: (s) => cardTitle({ markdown: s }), units: [" #", "# a ", "---\ntitle: x "] },
  { name: "splitFrontMatter", kind: "markdown", run: (s) => deck.splitFrontMatter(s), wrap: (s) => `---\n${s}\n---\nbody` },
  { name: "splitSlides", kind: "markdown", run: (s) => deck.splitSlides(s) },
  { name: "takeComments", kind: "markdown", run: (s) => deck.takeComments(s) },
  { name: "slideNotes", kind: "markdown", run: (s) => deck.slideNotes(s) },
  { name: "buildContent markdown", kind: "markdown", run: (s) => buildContent({ markdown: s }), opts: MARKDOWN_IT },
  // Crafted text inside values, where a scan for the tag itself is fine but the
  // value's own parsing isn't (an inline style's split, a front matter line).
  { name: "backgroundOf inline style", kind: "html", run: (s) => install.backgroundOf(s), wrap: (s) => `<body style="background:${s}">`, units: VALUE_UNITS },
  { name: "backgroundOf style block", kind: "html", run: (s) => install.backgroundOf(s), wrap: (s) => `<style>body{background:${s}}</style>`, units: VALUE_UNITS, opts: { sizes: [12 * 1024, 48 * 1024], floorMs: 5 } },
  { name: "backgroundOf selectors", kind: "css", run: (s) => install.backgroundOf(s), wrap: (s) => `<style>${s}{background:#fff}</style>`, units: ["/* ", "/*a", ", ", "/*"], opts: { sizes: [12 * 1024, 48 * 1024], floorMs: 5 } },
  { name: "themeColorOf content", kind: "html", run: (s) => install.themeColorOf(s), wrap: (s) => `<meta name="theme-color" content="${s}">`, units: VALUE_UNITS },
  { name: "pageMeta content", kind: "html", run: (s) => pageMeta(s), wrap: (s) => `<head><meta name="description" content="${s}"></head>`, units: VALUE_UNITS },
  { name: "iconLinks href", kind: "html", run: (s) => iconLinks(s, "https://example.com/"), wrap: (s) => `<link rel="icon" href="${s}">`, units: VALUE_UNITS },
  { name: "titles: text", kind: "html", run: (s) => [extractTitle(s), cardTitle({ html: s }), install.appTitle(s, null)], wrap: (s) => `<title>${s}</title>`, units: VALUE_UNITS },
  { name: "brandMeta content", kind: "html", run: (s) => brand.brandMeta(s), wrap: (s) => `<head><meta name="aired-brand" content="${s}"></head>`, units: VALUE_UNITS },
  { name: "front matter line (splitFrontMatter)", kind: "markdown", run: (s) => deck.splitFrontMatter(s), wrap: FRONT_LINE, units: FRONT_UNITS },
  { name: "front matter line (publicMarkdown)", kind: "markdown", run: (s) => publicMarkdown(s, "doc"), wrap: FRONT_LINE, units: FRONT_UNITS },
  { name: "front matter line (cardTitle)", kind: "markdown", run: (s) => cardTitle({ markdown: s }), wrap: FRONT_LINE, units: FRONT_UNITS },
  { name: "front matter line (renderMarkdownPage)", kind: "markdown", run: (s) => md.renderMarkdownPage(s, { deck: true }), wrap: FRONT_LINE, units: FRONT_UNITS, opts: MARKDOWN_IT },
  // A visitor's User-Agent header (every open beacon)
  { name: "deviceOf (User-Agent)", kind: "text", run: (s) => deviceOf(s), units: ["Android ", "Android", "android Mobile ", "iPad"], opts: { sizes: [8 * 1024, 32 * 1024], floorMs: 5 } },
  // Text from other servers: an MCP server's event stream, fed in 64-byte chunks as it arrives
  { name: "streamStop (MCP event stream)", kind: "text", run: (s) => { const stop = streamStop(7); for (let i = 0; i < s.length; i += 64) stop(s.slice(i, i + 64)); }, wrap: (s) => `event: message\ndata: ${s}` },
  // Favicons fetched from sites aired signed (capped at 100 KB)
  { name: "sanitizeSvg (favicon)", kind: "svg", run: (s) => sanitizeSvg(s), opts: { sizes: [24 * 1024, 96 * 1024], floorMs: 10 } },
  // One href (or handler) followed by a long run: the old href regex's \s* and [^"']* tried every split (22 s on 100 KB).
  { name: "sanitizeSvg (favicon) attribute values", kind: "svg", run: (s) => sanitizeSvg(s), wrap: (s) => `<svg ${s}`, units: ['href="' , "href='", 'xlink:href="', 'onload="', "a=", " "].flatMap((u) => [u + " ", u]), opts: { sizes: [24 * 1024, 96 * 1024], floorMs: 10 } },
  { name: "sanitizeSvg (favicon) one href then spaces", kind: "svg", run: (s) => sanitizeSvg(s), wrap: (s) => `<svg href="${s}`, units: [" ", "\t", "a "], opts: { sizes: [24 * 1024, 96 * 1024], floorMs: 10 } },
  { name: "sanitizeSvg (favicon) one href='", kind: "svg", run: (s) => sanitizeSvg(s), wrap: (s) => `<svg href='${s}`, units: [" ", "\t"], opts: { sizes: [24 * 1024, 96 * 1024], floorMs: 10 } },
];

for (const c of CASES) {
  test(`stays linear on crafted input: ${c.name}`, async () => {
    for (const unit of c.units ?? UNITS[c.kind]) {
      const build = (n: number) => (c.wrap ?? ((x: string) => x))(repeatTo(unit, n));
      await assertLinear(`${c.name} on ${JSON.stringify(unit.slice(0, 24))}`, build, c.run, c.opts);
    }
  });
}

test("stays linear on crafted input: the website import (fetches a crafted page, its tag scans and CSS)", async () => {
  const site = (html: string) => (async () => new Response(html, { headers: { "Content-Type": "text/html" } })) as unknown as typeof fetch;
  for (const unit of ["<link ", "<link rel=stylesheet ", "<meta ", "<img ", "<style>", "<title", "<!--"]) {
    await assertLinear(
      `importUrl on ${JSON.stringify(unit)}`,
      (n) => site(page(repeatTo(unit, n))),
      (fetcher) => imp.importUrl("https://example.com/", { fetcher, resolve: async () => ["93.184.216.34"], ownHosts: [] }).catch(() => null),
      { reps: 3 },
    );
  }
});

test("the CASES list names every kind of reader the guard is meant to cover", () => {
  // A reminder for whoever trims this file: these groups are the point of it.
  const names = CASES.map((c) => c.name).join("\n");
  for (const want of ["extractTitle", "pageMeta", "iconLinks", "htmlIsDeck", "parseHtmlDeck", "topLevelSections", "injectEarlyScript", "detectSpam", "printHtml", "injectBrandHtml", "sanitizeLogoSvg", "importCss", "importMarkdown", "tagsIn", "diffVersions", "stripAuthorAppTags", "renderMarkdown"]) {
    if (!names.includes(want)) throw new Error(`no case for ${want}`);
  }
});
