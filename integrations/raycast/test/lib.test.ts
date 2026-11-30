import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentFor, expiryLabel, publish, update, USER_AGENT, AiredError } from "../src/lib/aired.ts";
import { entryFor, packHtml } from "../src/lib/pack.ts";

test("contentFor picks HTML or Markdown", () => {
  assert.deepEqual(contentFor("<!doctype html><p>x</p>"), { html: "<!doctype html><p>x</p>" });
  assert.deepEqual(contentFor("# Title\n\n- one"), { markdown: "# Title\n\n- one" });
  assert.deepEqual(contentFor("<div>hi</div>"), { html: "<div>hi</div>" });
  assert.deepEqual(contentFor("anything", "notes.md"), { markdown: "anything" });
  assert.deepEqual(contentFor("# looks like md", "page.html"), { html: "# looks like md" });
});

test("expiryLabel", () => {
  const now = Date.parse("2026-11-30T10:00:00Z");
  assert.equal(expiryLabel(null, now), "never expires");
  assert.equal(expiryLabel("2026-12-07T10:00:01Z", now), "expires in 7d");
  assert.equal(expiryLabel("2026-11-30T15:30:00Z", now), "expires in 5h");
  assert.equal(expiryLabel("2026-11-30T10:20:00Z", now), "expires in 20m");
  assert.equal(expiryLabel("2026-11-29T10:00:00Z", now), "expired");
});

function fakeFetch(status: number, body: unknown, seen: Array<{ url: string; init: RequestInit }>) {
  return (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

test("publish sends the extension's User-Agent, ttl or permanent, and the API key", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const f = fakeFetch(200, { id: "abc", url: "https://aired.sh/p/abc", update_token: "at_x", expiresAt: null }, seen);
  const r = await publish({ html: "<p>x</p>" }, { expiry: "604800", title: "T" }, f);
  assert.equal(r.id, "abc");
  const h = seen[0].init.headers as Record<string, string>;
  assert.equal(h["User-Agent"], USER_AGENT);
  assert.match(USER_AGENT, /^aired-raycast\/\d+\.\d+\.\d+ \(darwin\)$/);
  assert.equal(h["Authorization"], undefined);
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { html: "<p>x</p>", title: "T", ttl: 604800 });
  await publish({ markdown: "# x" }, { expiry: "permanent", apiKey: " aired_sk_123 " }, f);
  assert.equal((seen[1].init.headers as Record<string, string>)["Authorization"], "Bearer aired_sk_123");
  assert.deepEqual(JSON.parse(String(seen[1].init.body)), { markdown: "# x", permanent: true });
});

test("a rate limit comes back as a plain-language error", async () => {
  const f = fakeFetch(429, { error: { code: "rate_limited", message: "Rate limit exceeded." } }, []);
  await assert.rejects(publish({ html: "<p>x</p>" }, { expiry: "86400" }, f), (e: unknown) => e instanceof AiredError && e.code === "rate_limited" && /20 an hour/.test(e.message));
});

test("update sends the token in the body to the same page", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  await update("abc", { html: "<p>v2</p>" }, { updateToken: "at_x" }, fakeFetch(200, { ok: true }, seen));
  assert.equal(seen[0].url, "https://aired.sh/api/pages/abc");
  assert.equal(seen[0].init.method, "PUT");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { html: "<p>v2</p>", update_token: "at_x" });
});

test("packHtml inlines local CSS, scripts, images and CSS urls, and reports what's missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "aired-pack-"));
  mkdirSync(join(dir, "img"));
  writeFileSync(join(dir, "img", "dot.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "style.css"), "body{background:url('img/dot.png')}");
  writeFileSync(join(dir, "app.js"), "document.body.dataset.ok='1'</script>");
  writeFileSync(
    join(dir, "index.html"),
    `<html><head><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="https://cdn.example/x.css"></head>` +
      `<body><img src="./img/dot.png"><img src="gone.png"><a href="other.html">x</a><script type="module" src="app.js"></script></body></html>`,
  );
  assert.equal(entryFor(dir), join(dir, "index.html"));
  const p = packHtml(join(dir, "index.html"));
  assert.match(p.html, /<style>body\{background:url\("data:image\/png;base64,/);
  assert.match(p.html, /href="https:\/\/cdn\.example\/x\.css"/);
  assert.match(p.html, /<img src="data:image\/png;base64,/);
  assert.match(p.html, /<script type="module">document\.body\.dataset\.ok='1'<\\\/script><\/script>/);
  assert.deepEqual(p.missing.sort(), ["gone.png", "other.html"]);
});

test("a folder without index.html has no entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "aired-pack-"));
  assert.equal(entryFor(dir), null);
});
