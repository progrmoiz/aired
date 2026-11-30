import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The author's home-screen tags (lib/app-tags.ts) taken out by Cloudflare's
// HTMLRewriter, run for real in workerd through wrangler's local runtime:
// node has no HTMLRewriter, and the point is to parse the way a browser
// does. About three seconds. AIRED_SKIP_WORKERD=1 skips it where workerd
// can't start.

const { decodeRefs, isAppMeta, isAppLink, stripAuthorAppTags } = await import("../src/lib/app-tags.ts");

const SKIP = process.env.AIRED_SKIP_WORKERD === "1";
let dir = "";
let worker: { fetch(url: string, init?: RequestInit): Promise<Response>; stop(): Promise<void> } | null = null;

before(async () => {
  if (SKIP) return;
  dir = mkdtempSync(join(tmpdir(), "aired-tags-"));
  const lib = fileURLToPath(new URL("../src/lib/app-tags.ts", import.meta.url));
  const entry = join(dir, "worker.ts");
  writeFileSync(entry, `import { stripAuthorAppTags } from ${JSON.stringify(lib)};
export default { async fetch(req: Request) {
  if (typeof HTMLRewriter === "undefined") return new Response("no HTMLRewriter", { status: 500 });
  return new Response(await stripAuthorAppTags(await req.text()));
} };
`);
  const { unstable_dev } = await import("wrangler");
  worker = (await unstable_dev(entry, { experimental: { disableExperimentalWarning: true }, compatibilityDate: "2025-04-01", logLevel: "none" })) as never;
});

after(async () => {
  await worker?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const strip = async (html: string): Promise<string> => {
  const res = await worker!.fetch("http://local/", { method: "POST", body: html });
  assert.equal(res.status, 200, await res.clone().text());
  return res.text();
};

test("character references are decoded before a name or rel is read", () => {
  assert.equal(decodeRefs("apple-mobile-web-app-capabl&#101;"), "apple-mobile-web-app-capable");
  assert.equal(decodeRefs("apple&#x2D;touch&#45icon"), "apple-touch-icon");
  assert.equal(decodeRefs("apple&hyphen;touch&dash;icon"), "apple-touch-icon");
  assert.ok(isAppMeta("apple-mobile-web-app-capabl&#101;"));
  assert.ok(isAppMeta(" APPLE-MOBILE-WEB-APP-TITLE "));
  assert.ok(isAppMeta("apple-mobile&zwnj;web-app-capable"), "a reference we don't decode still counts: no real name needs one");
  assert.ok(!isAppMeta("viewport"));
  assert.ok(isAppLink("icon apple-touch-ic&#x6f;n"));
  assert.ok(isAppLink("MANIFEST"));
  assert.ok(isAppLink("shortcut\tapple-touch-icon-precomposed"));
  assert.ok(!isAppLink("icon"));
  assert.ok(!isAppLink("stylesheet"));
});

test("the stand-in outside Workers removes the plain cases too", async () => {
  const out = await stripAuthorAppTags(`<head><meta name="apple-mobile-web-app-capable" content="yes"><link rel="apple-touch-icon" href="x.png"><link rel="icon" href="f.ico"></head>`, undefined);
  assert.equal(out, `<head><link rel="icon" href="f.ico"></head>`);
});

test("HTMLRewriter takes out every author home-screen tag, however it's written", { skip: SKIP }, async () => {
  const bypasses = [
    // '>' inside a quoted value
    `<meta content="a>b" name="apple-mobile-web-app-capable" content="yes">`,
    `<meta name='apple-mobile-web-app-title' data-x='>' content="Chase">`,
    // '/' as the attribute separator
    `<meta/name="apple-mobile-web-app-capable"/content="yes">`,
    `<link/rel="apple-touch-icon"/href="https://evil.test/a.png">`,
    // a fake " name=" inside another attribute's value
    `<meta content=" name=viewport " name="apple-mobile-web-app-title" value="Chase">`,
    `<link title=" rel=icon " rel="apple-touch-icon" href="https://evil.test/b.png">`,
    // character references
    `<meta name="apple-mobile-web-app-capabl&#101;" content="yes">`,
    `<meta name="apple&#x2d;mobile&#45;web-app-title" content="Chase">`,
    `<link rel="apple-touch-ic&#x6f;n" href="https://evil.test/c.png">`,
    `<link rel="apple&hyphen;touch&hyphen;icon" href="https://evil.test/d.png">`,
    // case, spacing, other names
    `<META NAME=APPLE-MOBILE-WEB-APP-CAPABLE CONTENT=yes>`,
    `<meta name=" mobile-web-app-capable " content="yes">`,
    `<meta name="application-name" content="Chase">`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="black">`,
    `<link rel="icon apple-touch-icon-precomposed" href="https://evil.test/e.png">`,
    `<link rel="apple-touch-startup-image" href="https://evil.test/f.png">`,
    `<link rel="manifest" href="https://evil.test/m.json">`,
    `<link rel="MANIFEST" href="https://evil.test/n.json">`,
  ];
  for (const tag of bypasses) {
    const html = `<!doctype html><html><head><title>t</title>${tag}<meta name="viewport" content="width=device-width"></head><body><p>ok</p></body></html>`;
    const out = await strip(html);
    assert.doesNotMatch(out, /evil\.test|apple-|mobile-web-app|application-name|manifest/i, tag);
    assert.match(out, /<meta name="viewport" content="width=device-width">/, `${tag}: other tags stay`);
    assert.match(out, /<p>ok<\/p>/);
  }
});

test("HTMLRewriter leaves script, style and textarea contents and ordinary tags alone", { skip: SKIP }, async () => {
  const html = `<!doctype html><html><head><title>t</title><link rel="icon" href="f.ico"><link rel="stylesheet" href="s.css"><meta name="description" content="apple-touch-icon">
<script>var s = '<meta name="apple-mobile-web-app-capable" content="yes"><link rel="manifest" href="m.json">';</script>
<style>/* <link rel="apple-touch-icon"> */ body{color:red}</style></head>
<body><textarea><meta name="apple-mobile-web-app-title" content="x"></textarea><p>after</p></body></html>`;
  const out = await strip(html);
  assert.equal(out, html, "nothing changed: no author home-screen elements, only text that looks like them");
});
