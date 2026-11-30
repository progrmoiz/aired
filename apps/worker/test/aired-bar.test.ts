import { test } from "node:test";
import assert from "node:assert/strict";
import { injectAiredBar, badgeHref, OG_DESCRIPTION } from "../src/lib/aired-bar.ts";

const opts = { origin: "https://aired.sh", id: "abc123", title: "Q3 report", readCount: 1284 };
const BADGE_HREF = badgeHref(opts.origin);

test("badge says Shared with aired and links home with a ref tag", () => {
  const out = injectAiredBar("<html><head></head><body><p>hi</p></body></html>", opts);
  assert.match(out, /Shared with <b>aired<\/b>/);
  assert.ok(out.includes(`href="${BADGE_HREF}"`));
  assert.ok(BADGE_HREF.includes("ref=badge"));
  assert.ok(out.includes("1,284 views"));
  assert.ok(out.includes("https://aired.sh/abuse?id=abc123"));
});

test("badge goes before </body> and OG tags before </head>", () => {
  const out = injectAiredBar("<html><head><title>x</title></head><body><p>hi</p></body></html>", opts);
  assert.ok(out.indexOf("aired OG tags") < out.indexOf("</head>"));
  assert.ok(out.indexOf('id="__aired-bar"') > out.indexOf("<p>hi</p>"));
  assert.ok(out.indexOf('id="__aired-bar"') < out.indexOf("</body>"));
  assert.ok(out.includes(`content="${OG_DESCRIPTION}"`));
});

test("works on fragments with no head or body", () => {
  const out = injectAiredBar("<h1>Hello</h1>", opts);
  assert.ok(out.startsWith("\n  <!-- aired OG tags -->"));
  assert.ok(out.trimEnd().endsWith("</script>"));
});

test("title and id are escaped", () => {
  const out = injectAiredBar("<head></head><body></body>", { origin: "https://aired.sh", id: 'a"b', title: '"><script>x</script>', readCount: 1 });
  assert.ok(!out.includes('"><script>x</script>'));
  assert.ok(out.includes("1 view<"));
  assert.ok(out.includes("og/a%22b"));
});

test("badge adapts to light pages", () => {
  const out = injectAiredBar("<body></body>", opts);
  assert.ok(out.includes("#__aired-bar.is-light"));
  assert.ok(out.includes("classList.toggle('is-light'"));
  // the regex inside the script must survive the template literal
  assert.ok(out.includes("rgba?\\(([^)]+)\\)"));
});

test("badge: false keeps the OG tags but drops all badge markup", () => {
  const out = injectAiredBar("<html><head></head><body><p>hi</p></body></html>", { ...opts, badge: false });
  assert.ok(out.includes("og:title"));
  assert.ok(out.includes('content="Q3 report"'));
  assert.ok(!out.includes("__aired-bar"));
  assert.ok(!out.includes("aired badge"));
  assert.ok(!out.includes("<script>"));
  assert.ok(!out.includes("<style>"));
  assert.ok(out.endsWith("<p>hi</p></body></html>"));
});

test("badge shows by default and with badge: true", () => {
  const html = "<html><head></head><body></body></html>";
  assert.ok(injectAiredBar(html, opts).includes('id="__aired-bar"'));
  assert.ok(injectAiredBar(html, { ...opts, badge: true }).includes('id="__aired-bar"'));
});

test("the badge, report link and OG image follow the deploy's origin", () => {
  const out = injectAiredBar("<head></head><body></body>", { ...opts, origin: "http://localhost:8787" });
  assert.ok(out.includes('href="http://localhost:8787/?ref=badge"'));
  assert.ok(out.includes("http://localhost:8787/abuse?id=abc123"));
  assert.ok(out.includes('content="http://localhost:8787/og/abc123"'));
  assert.ok(!out.includes("https://aired.sh"));
});

const count = (s: string, needle: string) => s.split(needle).length - 1;

test("og:description uses the page's own meta description, escaped and clipped", () => {
  const out = injectAiredBar(
    `<html><head><meta name="description" content="Q3 numbers &amp; &quot;wins&quot; <b>"></head><body></body></html>`.replace("<b>", "&lt;b&gt;"),
    opts,
  );
  assert.ok(out.includes(`<meta property="og:description" content="Q3 numbers &amp; &quot;wins&quot; &lt;b&gt;" />`));
  assert.ok(!out.includes(OG_DESCRIPTION));
  const long = "x".repeat(400);
  const clipped = injectAiredBar(`<head><meta content='${long}' name=description></head>`, opts);
  const m = clipped.match(/og:description" content="([^"]*)"/);
  assert.ok(m && Array.from(m[1]).length === 200 && m[1].endsWith("…"));
});

test("no description: aired's line; empty description: aired's line", () => {
  assert.ok(injectAiredBar("<head><title>t</title></head>", opts).includes(`content="${OG_DESCRIPTION}"`));
  assert.ok(injectAiredBar(`<head><meta name="description" content="  "></head>`, opts).includes(`content="${OG_DESCRIPTION}"`));
});

test("a page with its own OG tags gets one set only", () => {
  const html = `<html><head>
    <meta property="og:title" content="Mine">
    <meta property="og:description" content="My words">
    <meta property="og:image" content="https://example.com/a.png">
    <meta name="twitter:card" content="summary">
  </head><body></body></html>`;
  const out = injectAiredBar(html, opts);
  for (const key of ["og:title", "og:description", "og:image", "twitter:card"]) {
    assert.equal(count(out, `"${key}"`), 1, key);
  }
  assert.ok(!out.includes("/og/abc123"));
  assert.ok(!out.includes("twitter:image"));
  assert.ok(out.includes(`property="og:type" content="website"`));
});

test("a page with only og:title keeps aired's image and description", () => {
  const out = injectAiredBar(`<head><meta property="og:title" content="Mine"></head>`, opts);
  assert.equal(count(out, `"og:title"`), 1);
  assert.ok(!out.includes('content="Q3 report"'));
  assert.ok(out.includes("https://aired.sh/og/abc123"));
  assert.ok(out.includes(`content="${OG_DESCRIPTION}"`));
});

test("meta tags in the body don't count as the page's own", () => {
  const out = injectAiredBar(`<html><head></head><body><meta property="og:title" content="Nope"></body></html>`, opts);
  assert.ok(out.includes('content="Q3 report"'));
});
