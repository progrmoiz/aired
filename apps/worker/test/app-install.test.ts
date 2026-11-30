import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// Installable pages: the manifest, app shell, service worker and icons
// (routes/app.ts, lib/app-install.ts, lib/app-icon.ts), the tags and
// offline headers on /p/:id, and the installable switch. The service
// worker itself runs here against a fake browser (caches, fetch, events).
const { Hono } = await import("hono");
const { viewer } = await import("../src/routes/viewer.ts");
const { api } = await import("../src/routes/api.ts");
const { appRoutes } = await import("../src/routes/app.ts");
const { insertPageRow, rowFromMetadata, markPageDeleted } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, parseMetadata, hashToken } = await import("@aired/core");
const { parseOptions } = await import("../src/lib/page-options.ts");
const { pinCookieValue } = await import("../src/lib/pin-hash.ts");
const install = await import("../src/lib/app-install.ts");
const { iconLetter, pngSize, renderIcon, encodePng } = await import("../src/lib/app-icon.ts");

const NOW = Date.now();
const DAY = 86_400_000;
const TOKEN = "tok_page_update_secret";
const SITE = "https://aired.test";
const SECRET = "test-session-secret-0123456789abcdef";

// --- Rules ------------------------------------------------------------------

const PUBLIC = { ownerId: 7, pin: null, access: null, reads: null, permanent: true, expiresAt: null } as const;

test("only a public page in an account, without a view limit, can be installed", () => {
  assert.equal(install.installRefusal(PUBLIC, NOW), null);
  assert.equal(install.installRefusal({ ...PUBLIC, installable: true }, NOW), null);
  assert.equal(install.installRefusal({ ...PUBLIC, permanent: false, expiresAt: new Date(NOW + DAY).toISOString() }, NOW), null);
  assert.equal(install.installRefusal({ ...PUBLIC, ownerId: null }, NOW), "anonymous");
  assert.equal(install.installRefusal({ ...PUBLIC, pin: "pbkdf2$x" }, NOW), "pin");
  assert.equal(install.installRefusal({ ...PUBLIC, access: "people" }, NOW), "people");
  assert.equal(install.installRefusal({ ...PUBLIC, reads: 5 }, NOW), "view_limit");
  assert.equal(install.installRefusal({ ...PUBLIC, installable: false }, NOW), "off");
  assert.equal(install.installRefusal({ ...PUBLIC, permanent: false, expiresAt: new Date(NOW - 1).toISOString() }, NOW), "expired");
  assert.equal(install.installRefusal({ ...PUBLIC, permanent: false, expiresAt: "junk" }, NOW), "expired", "an unreadable expiry fails closed");
});

test("a copy is kept only of a response that names nobody, on an installable page", () => {
  assert.equal(install.offlineMark({ refusal: null, embed: false, personal: false }), "store");
  assert.equal(install.offlineMark({ refusal: null, embed: false, personal: true }), "keep");
  assert.equal(install.offlineMark({ refusal: null, embed: true, personal: false }), "drop");
  for (const r of ["pin", "people", "view_limit", "off", "anonymous", "expired"] as const) {
    assert.equal(install.offlineMark({ refusal: r, embed: false, personal: false }), "drop", r);
  }
  const h = new Headers();
  install.applyOfflineHeaders(h, "drop", null);
  assert.equal(h.get("X-Aired-Offline"), null);
  install.applyOfflineHeaders(h, "store", new Date(NOW + DAY).toISOString());
  assert.equal(h.get("X-Aired-Offline"), "1");
  assert.equal(h.get("X-Aired-Expires"), String(Date.parse(new Date(NOW + DAY).toISOString())));
});

test("name, colours and letter come from the page; aired's colours when it names none", () => {
  const look = install.appLook(
    `<html><head><title>  Weekly &amp; tracker for the whole climbing team  </title><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#111"><meta name="theme-color" content="rgb(22, 163, 74)"><style>:root{--x:1} body { margin:0; background: #FAFAF7 url(x.png) }</style></head><body></body></html>`,
    null, iconLetter,
  );
  assert.equal(look.name, "Weekly & tracker for the whole climbing team");
  assert.equal(look.shortName, "Weekly &");
  assert.ok(Array.from(look.shortName).length <= install.SHORT_NAME_MAX);
  assert.equal(look.theme, "#16a34a", "the theme-color without a media query wins");
  assert.equal(look.background, "#fafaf7");
  assert.equal(look.letter, "W");

  const plain = install.appLook("<p>hi</p>", "📊 École stats", iconLetter);
  assert.equal(plain.name, "📊 École stats");
  assert.equal(plain.letter, "E", "emoji skipped, accent dropped");
  assert.equal(plain.theme, install.AIRED_THEME);
  assert.equal(plain.background, install.AIRED_THEME);
  assert.equal(install.appLook("<title>🎉🎉</title>", null, iconLetter).letter, null, "no letter: aired's mark");
  assert.equal(install.appLook(`<body style="background-color: #222">`, null, iconLetter).theme, "#222222", "the background stands in for a theme colour");
  assert.equal(install.appLook(`<style>body{background:linear-gradient(red,blue)}</style>`, null, iconLetter).background, install.AIRED_THEME);
  assert.equal(install.appLook(`<style>body{margin:0;background:#f4f7f2}</style>`, null, iconLetter).background, "#f4f7f2", "a rule right after <style>");
  assert.equal(install.normalizeColor("rgba(0,0,0,0.1)"), null, "see-through is no colour");
  assert.equal(install.normalizeColor("transparent"), null);
  assert.equal(install.normalizeColor("javascript:alert(1)"), null);
});

test("icons are real PNGs at the size asked, glyph contrasting with the tile", async () => {
  for (const [size, shape] of [[192, "any"], [512, "maskable"], [180, "apple"]] as const) {
    const png = await encodePng(renderIcon({ size, color: "#7c6aef", letter: "A", shape }), size, size);
    assert.deepEqual(pngSize(png), { width: size, height: size });
  }
  const any = renderIcon({ size: 64, color: "#ffffff", letter: "M", shape: "any" });
  assert.equal(any[3], 0, "an 'any' icon has see-through corners");
  const full = renderIcon({ size: 64, color: "#ffffff", letter: "M", shape: "maskable" });
  assert.equal(full[3], 255, "a maskable icon is full bleed");
  // Centre pixel of an "I" on white is the dark glyph.
  const ii = renderIcon({ size: 64, color: "#ffffff", letter: "I", shape: "apple" });
  const c = (32 * 64 + 32) * 4;
  assert.ok(ii[c]! < 60, "dark glyph on a light tile");
});

// --- Routes over fake bindings ------------------------------------------------

function fakeR2() {
  const objects = new Map<string, string>();
  return {
    objects,
    async get(key: string) {
      const v = objects.get(key);
      return v === undefined ? null : { etag: "e1", async text() { return v; }, body: new Blob([v]).stream(), customMetadata: {} };
    },
    async put(key: string, v: string) { objects.set(key, v); return { etag: "e1" }; },
    async head(key: string) { return objects.has(key) ? { key, etag: "e1" } : null; },
    async delete() {},
  };
}

function fakeKv(store: Map<string, string>) {
  return {
    async get(key: string, opts?: unknown) {
      const v = store.get(key) ?? null;
      return v !== null && typeof opts === "object" && opts !== null && (opts as { type?: string }).type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, v: string) { store.set(key, v); },
    async delete(key: string) { store.delete(key); },
  };
}

const PAGE_HTML = `<!doctype html><html><head><title>Climbing log</title><meta name="theme-color" content="#16a34a"><script src="https://cdn.test/lib.js"></script><script type="module" src="https://cdn.test/mod.js"></script><link rel="stylesheet" href="https://cdn.test/style.css"></head><body style="background:#fafaf7"><h1>Secret numbers</h1></body></html>`;

async function setup() {
  const { db, raw } = fakeD1();
  const r2 = fakeR2();
  const kv = new Map<string, string>();
  const tokenHash = await hashToken(TOKEN);
  const add = async (id: string, ownerId: number | null, extra: Record<string, unknown> = {}, html = PAGE_HTML) => {
    const meta = {
      id, title: "Climbing log", size: html.length, tokenHash, pin: null, reads: null, readCount: 0, permanent: true,
      createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId, project: null, ...extra,
    };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, html);
  };
  await add("pubpage01", 7);
  await add("pubpage02", 7, { title: "Other" }, `<title>Beta board</title><body>Other page</body>`);
  await add("anonpage1", null);
  await add("propage01", 8);
  await add("pinpage01", 7, { pin: "1234" });
  await add("peoplepg1", 7, { access: "people" });
  await add("limitpg01", 7, { reads: 3 });
  await add("offpage01", 7, { installable: false });
  await add("soonpage1", 7, { permanent: false, expiresAt: new Date(NOW + DAY).toISOString() });
  await add("expired01", 7, { permanent: false, expiresAt: new Date(NOW - 1000).toISOString() });
  kv.set("ent:8", JSON.stringify({ status: "active", currentPeriodEnd: new Date(NOW + 30 * DAY).toISOString() }));

  const env = {
    DB: db, PAGES_BUCKET: r2, PAGES_KV: fakeKv(kv), SESSION_SECRET: SECRET, SITE_ORIGIN: SITE, BILLING_ENABLED: "1",
    VIEWS: { writeDataPoint() {} },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const uid = c.req.header("X-Test-User");
    c.set("user" as never, (uid ? { id: Number(uid), login: `u${uid}`, email: null, name: null } : null) as never);
    c.set("via" as never, (uid ? "key" : null) as never);
    await next();
  });
  app.route("/api", api);
  app.route("/", appRoutes);
  app.route("/", viewer);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} };
  let ipN = 0;
  const fetch = async (path: string, init: RequestInit & { user?: number } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", `198.51.100.${++ipN % 250}`);
    headers.set("X-Aired-Request", "1");
    if (init.user !== undefined) headers.set("X-Test-User", String(init.user));
    const res = await app.fetch(new Request(path.startsWith("http") ? path : `${SITE}${path}`, { ...init, headers }), env as never, ctx as never);
    while (pending.length) await pending.shift();
    return res;
  };
  const views = (id: string) => (raw.prepare("SELECT count FROM page_views WHERE page_id = ?").get(id) as { count: number } | undefined)?.count ?? 0;
  const remove = async (id: string) => {
    await markPageDeleted(db, id, Date.now());
    kv.delete(`page:${id}`);
  };
  return { db, raw, kv, env, fetch, views, remove };
}

const GATED = ["anonpage1", "pinpage01", "peoplepg1", "limitpg01", "offpage01", "expired01", "nosuchpg1"];

test("the manifest: the page's name, colours and icons; start_url and scope only that page", async () => {
  const t = await setup();
  const res = await t.fetch("/p/pubpage01/manifest.webmanifest");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") ?? "", /^application\/manifest\+json/);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*", "the page's opaque origin fetches it");
  assert.equal(res.headers.get("Access-Control-Allow-Credentials"), null);
  const m = await res.json() as Record<string, unknown> & { icons: Array<{ src: string; sizes: string; purpose: string; type: string }> };
  assert.equal(m.name, "Climbing log");
  assert.equal(m.short_name, "Climbing log");
  assert.equal(m.display, "standalone");
  assert.equal(m.start_url, "/p/pubpage01/app");
  assert.equal(m.id, "/p/pubpage01/app");
  assert.equal(m.scope, "/p/pubpage01");
  assert.equal(m.theme_color, "#16a34a");
  assert.equal(m.background_color, "#fafaf7");
  const sizes = m.icons.map((i) => `${i.sizes}:${i.purpose}`).sort();
  assert.deepEqual(sizes, ["192x192:any", "192x192:maskable", "512x512:any", "512x512:maskable"]);
  for (const icon of m.icons) {
    assert.equal(icon.type, "image/png");
    assert.match(icon.src, /^\/p\/pubpage01\/icon-(192|512)(-maskable)?\.png\?v=/);
  }
  assert.equal(t.views("pubpage01"), 0, "no view counted");

  // Page B's manifest never reaches page A, and vice versa.
  const other = await (await t.fetch("/p/pubpage02/manifest.webmanifest")).json() as Record<string, unknown>;
  assert.equal(other.scope, "/p/pubpage02");
  assert.equal(other.name, "Beta board");
  assert.doesNotMatch(JSON.stringify(other), /pubpage01/);
  assert.doesNotMatch(JSON.stringify(m), /pubpage02/);
  // start_url sits inside scope; scope is that one page's path, nothing above it.
  assert.ok((m.start_url as string).startsWith(m.scope as string));
  assert.notEqual(m.scope, "/p/");
  assert.notEqual(m.scope, "/");
});

test("gated, anonymous, switched-off, expired, missing and deleted pages: no manifest, icons or shell; the worker removes itself", async () => {
  const t = await setup();
  await t.remove("soonpage1");
  for (const id of [...GATED, "soonpage1"]) {
    const man = await t.fetch(`/p/${id}/manifest.webmanifest`);
    assert.equal(man.status, 404, `${id}: manifest`);
    assert.doesNotMatch(await man.text(), /Climbing|Secret/, `${id}: nothing about the page`);
    assert.equal((await t.fetch(`/p/${id}/icon-192.png`)).status, 404, `${id}: icon`);
    const shell = await t.fetch(`/p/${id}/app`);
    assert.equal(shell.status, 302, `${id}: shell`);
    assert.equal(shell.headers.get("Location"), `/p/${id}`, `${id}: to the page, where its gate or 404 is`);
    const sw = await t.fetch(`/p/${id}/sw.js`);
    assert.equal(sw.status, 200, `${id}: worker`);
    const code = await sw.text();
    assert.match(code, /registration\.unregister\(\)/, `${id}: unregisters`);
    assert.match(code, new RegExp(`caches\\.delete\\("aired-app-${id}"\\)`), `${id}: deletes its copy`);
    assert.doesNotMatch(code, /addEventListener\("fetch"/, `${id}: answers nothing`);
    assert.equal(t.views(id), 0, `${id}: no view counted`);
  }
  // Not a page id at all: plain 404s.
  for (const bad of ["a", "has.dot", "x".repeat(40)]) {
    assert.equal((await t.fetch(`/p/${bad}/sw.js`)).status, 404, bad);
    assert.equal((await t.fetch(`/p/${bad}/app`)).status, 404, bad);
  }
});

test("the worker: scope /p/<id> through Service-Worker-Allowed, no-cache, and it only answers that page's navigations", async () => {
  const t = await setup();
  const sw = await t.fetch("/p/pubpage01/sw.js");
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("Content-Type") ?? "", /^text\/javascript/);
  assert.equal(sw.headers.get("Service-Worker-Allowed"), "/p/pubpage01");
  assert.equal(sw.headers.get("Cache-Control"), "no-cache");
  const code = await sw.text();
  assert.match(code, /"page":"\/p\/pubpage01"/);
  assert.match(code, /"cache":"aired-app-pubpage01"/);
  assert.doesNotMatch(code, /pubpage02/);
  assert.doesNotMatch(code, /navigationPreload\.enable|preloadResponse/, "no preload: ignored navigations (downloads, other pages) would be fetched twice");
  assert.match(code, /navigationPreload\.disable\(\)/);
  assert.equal(t.views("pubpage01"), 0);
});

test("the app shell: aired's markup only, a strict CSP, the manifest, and it registers the worker", async () => {
  const t = await setup();
  const res = await t.fetch("/p/pubpage01/app");
  assert.equal(res.status, 200);
  const csp = res.headers.get("Content-Security-Policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get("X-Aired-Offline"), "1");
  const html = await res.text();
  assert.match(html, /<link rel="manifest" href="\/p\/pubpage01\/manifest\.webmanifest" \/>/);
  assert.match(html, /<title>Climbing log<\/title>/);
  assert.match(html, /serviceWorker\.register\(C\.sw, \{ scope: C\.scope \}\)/);
  assert.match(html, /"sw":"\/p\/pubpage01\/sw\.js","scope":"\/p\/pubpage01"/);
  assert.doesNotMatch(html, /Secret numbers|cdn\.test/, "none of the page's content runs here");
  assert.equal(t.views("pubpage01"), 0);

  // A title can't break out of the shell.
  await t.fetch("/api/pages/pubpage02", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "x" }), user: 7 });
  t.env.PAGES_BUCKET.objects.set("pages/pubpage02/index.html", `<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>`);
  const evil = await (await t.fetch("/p/pubpage02/app")).text();
  assert.doesNotMatch(evil, /<script>alert/);
  assert.match(evil, /&lt;\/title&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("icons: PNGs at 180, 192 and 512 (maskable too); made-up versions redirect instead of redrawing", async () => {
  const t = await setup();
  const m = await (await t.fetch("/p/pubpage01/manifest.webmanifest")).json() as { icons: Array<{ src: string; sizes: string }> };
  for (const icon of m.icons) {
    const res = await t.fetch(icon.src);
    assert.equal(res.status, 200, icon.src);
    assert.equal(res.headers.get("Content-Type"), "image/png");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    const size = Number(icon.sizes.split("x")[0]);
    assert.deepEqual(pngSize(new Uint8Array(await res.arrayBuffer())), { width: size, height: size });
  }
  const v = m.icons[0]!.src.split("?v=")[1];
  const apple = await t.fetch(`/p/pubpage01/icon-180.png?v=${v}`);
  assert.deepEqual(pngSize(new Uint8Array(await apple.arrayBuffer())), { width: 180, height: 180 });
  const stale = await t.fetch("/p/pubpage01/icon-512.png?v=random");
  assert.equal(stale.status, 302);
  assert.equal(stale.headers.get("Location"), `/p/pubpage01/icon-512.png?v=${v}`);
  assert.equal((await t.fetch("/p/pubpage01/icon-64.png")).status, 404, "only the sizes we make");
  assert.equal(t.views("pubpage01"), 0);
});

test("a page's own inline PNG icon (192px or more) becomes its app icon", async () => {
  const t = await setup();
  const own = await encodePng(renderIcon({ size: 192, color: "#ff0000", letter: "Z", shape: "apple" }), 192, 192);
  const b64 = btoa(String.fromCharCode(...own));
  t.env.PAGES_BUCKET.objects.set("pages/pubpage02/index.html", `<head><title>Own</title><link rel="icon" href="data:image/png;base64,${b64}"></head>`);
  const m = await (await t.fetch("/p/pubpage02/manifest.webmanifest")).json() as { icons: Array<{ src: string; purpose: string }> };
  const anyIcon = m.icons.find((i) => i.purpose === "any" && i.src.includes("192"))!;
  const bytes = new Uint8Array(await (await t.fetch(anyIcon.src)).arrayBuffer());
  assert.deepEqual(bytes, own, "served as given");
  // A small one, or anything that isn't a PNG, is ignored.
  const tiny = await encodePng(renderIcon({ size: 32, color: "#ff0000", letter: "Z", shape: "apple" }), 32, 32);
  assert.equal(install.ownIconOf(`<link rel="icon" href="data:image/png;base64,${btoa(String.fromCharCode(...tiny))}">`), null);
  assert.equal(install.ownIconOf(`<link rel="icon" href="data:image/png;base64,${btoa("<svg onload=alert(1)>")}">`), null);
  assert.equal(install.ownIconOf(`<link rel="icon" href="https://evil.test/icon.png">`), null, "remote icons are never fetched");
});

test("/p/<id>: an installable page gets the manifest, iOS tags and a storable response; others get none", async () => {
  const t = await setup();
  const res = await t.fetch("/p/pubpage01");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Aired-Offline"), "1");
  assert.equal(res.headers.get("X-Aired-Expires"), null, "a permanent page never expires offline");
  assert.match(res.headers.get("Content-Security-Policy") ?? "", /sandbox allow-scripts/, "still sandboxed");
  const html = await res.text();
  assert.match(html, /<link rel="manifest" href="https:\/\/aired\.test\/p\/pubpage01\/manifest\.webmanifest" crossorigin="anonymous" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="Climbing log" \/>/);
  assert.match(html, /<link rel="apple-touch-icon" href="https:\/\/aired\.test\/p\/pubpage01\/icon-180\.png\?v=/);
  assert.equal((html.match(/name="theme-color"/g) ?? []).length, 1, "the page's own theme-color stays the only one");
  assert.match(html, /class="__aired-app" hidden>Install app<\/a>/, "the badge's install link, shown by script where it works");

  const soon = await t.fetch("/p/soonpage1");
  assert.equal(soon.headers.get("X-Aired-Offline"), "1");
  assert.ok(Number(soon.headers.get("X-Aired-Expires")) > NOW, "a page with an expiry says when the copy stops");

  for (const id of ["anonpage1", "pinpage01", "peoplepg1", "limitpg01", "offpage01"]) {
    const r = await t.fetch(`/p/${id}`);
    assert.equal(r.headers.get("X-Aired-Offline"), null, id);
    const body = await r.text();
    assert.doesNotMatch(body, /rel="manifest"|apple-mobile-web-app|class="__aired-app"/, id);
  }
  // Even with the PIN entered, a PIN page is never saved for offline.
  const cookie = await pinCookieValue(SECRET, "pinpage01", Math.floor(Date.now() / 1000) + 600);
  const unlocked = await t.fetch("/p/pinpage01", { headers: { Cookie: `pin_pinpage01=${cookie}` } });
  assert.match(await unlocked.text(), /Secret numbers/);
  assert.equal(unlocked.headers.get("X-Aired-Offline"), null);
  // An embed is someone else's frame: nothing.
  const embed = await t.fetch("/embed/pubpage01");
  assert.equal(embed.headers.get("X-Aired-Offline"), null);
  assert.doesNotMatch(await embed.text(), /rel="manifest"/);
  // The signed-in owner's own view holds owner-only tokens: keep the last copy, don't save this one.
  const owner = await t.fetch("/p/pubpage01", { user: 7 });
  assert.equal(owner.headers.get("X-Aired-Offline"), "keep");
  // A Pro page has no badge, but installs all the same.
  const pro = await (await t.fetch("/p/propage01")).text();
  assert.match(pro, /rel="manifest"/);
  assert.doesNotMatch(pro, /__aired-app/);
});

test("the switch: installable through PATCH and get_page details; on by default, off removes everything", async () => {
  const t = await setup();
  const details = await (await t.fetch("/api/pages/pubpage01/details", { user: 7 })).json() as Record<string, unknown>;
  assert.equal(details.installable, true);
  assert.equal(details.appUrl, `${SITE}/p/pubpage01/app`);
  assert.equal(details.appBlocked, null);
  const pin = await (await t.fetch("/api/pages/pinpage01/details", { user: 7 })).json() as Record<string, unknown>;
  assert.equal(pin.appUrl, null);
  assert.equal(pin.appBlocked, "it needs a PIN");

  const off = await t.fetch("/api/pages/pubpage01", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installable: false }), user: 7 });
  assert.equal(off.status, 200);
  const offBody = await off.json() as Record<string, unknown>;
  assert.equal(offBody.installable, false);
  assert.equal(offBody.appUrl, null);
  assert.equal(offBody.appBlocked, "installing is turned off for it");
  assert.deepEqual(offBody.changed, ["installable"]);
  assert.equal(parseMetadata(t.kv.get("page:pubpage01")!)!.installable, false, "the KV record follows the row");
  assert.equal((await t.fetch("/p/pubpage01/manifest.webmanifest")).status, 404);
  assert.match(await (await t.fetch("/p/pubpage01/sw.js")).text(), /unregister/);
  const page = await t.fetch("/p/pubpage01");
  assert.equal(page.headers.get("X-Aired-Offline"), null);
  assert.doesNotMatch(await page.text(), /rel="manifest"/);

  const on = await t.fetch("/api/pages/pubpage01", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installable: true }), user: 7 });
  assert.equal((await on.json() as Record<string, unknown>).appUrl, `${SITE}/p/pubpage01/app`);
  assert.equal((await t.fetch("/p/pubpage01/manifest.webmanifest")).status, 200);

  // Only the owner (or the update token) can change it.
  const stranger = await t.fetch("/api/pages/pubpage01", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installable: false }), user: 9 });
  assert.equal(stranger.status, 403);
  assert.deepEqual(parseOptions({ installable: "yes" }), { ok: false, error: "installable must be true or false" });
  assert.deepEqual(parseOptions({ installable: false }), { ok: true, change: { installable: false } });
});

// --- The service worker, run against a fake browser ------------------------------

type SwRequest = { url: string; method: string; mode: string; headers: Headers };

class BasicResponse extends Response {
  override get type(): ResponseType { return "basic"; }
}

function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  const keyOf = (r: string | { url: string }) => (typeof r === "string" ? r : r.url);
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name)!;
    return {
      async put(req: string | { url: string }, res: Response) { m.set(keyOf(req), new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers })); },
      async match(req: string | { url: string }) { const r = m.get(keyOf(req)); return r ? r.clone() : undefined; },
      async keys() { return [...m.keys()].map((url) => ({ url })); },
      async delete(req: string | { url: string }) { return m.delete(keyOf(req)); },
    };
  };
  return { stores, api: { open, async delete(name: string) { return stores.delete(name); }, async match() { return undefined; } } };
}

async function bootWorker(code: string, net: (req: SwRequest | string, init?: RequestInit) => Promise<Response>) {
  const listeners = new Map<string, (e: unknown) => void>();
  const caches = fakeCaches();
  const state = { unregistered: false };
  const self = {
    location: { origin: SITE },
    addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    registration: { unregister: async () => { state.unregistered = true; return true; }, navigationPreload: null },
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  new Function("self", "caches", "fetch", code)(self, caches.api, net);
  const life = async (type: "install" | "activate") => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  /** A request through the worker: the response it gives, or null when it lets the network have it. */
  const request = async (path: string, init: { method?: string; mode?: string } = {}) => {
    const req: SwRequest = { url: `${SITE}${path}`, method: init.method ?? "GET", mode: init.mode ?? "navigate", headers: new Headers() };
    let answer: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    listeners.get("fetch")!({ request: req, preloadResponse: Promise.resolve(undefined), respondWith: (p: Promise<Response>) => { answer = p; }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    if (answer === null) return null;
    const res = await answer;
    await Promise.all(waits);
    return res as Response;
  };
  return { life, request, caches, state };
}

/** The network as the worker sees it: our routes, or a CDN, or nothing (offline). */
function network(t: Awaited<ReturnType<typeof setup>>, opts: { offline: boolean; cdn: Map<string, string>; seen: string[] }) {
  return async (req: SwRequest | string): Promise<Response> => {
    const url = typeof req === "string" ? req : req.url;
    opts.seen.push(url);
    if (opts.offline) throw new TypeError("Failed to fetch");
    if (url.startsWith("https://cdn.test/")) {
      const body = opts.cdn.get(url);
      return body === undefined ? new Response("nope", { status: 404 }) : new Response(body, { headers: { "Access-Control-Allow-Origin": "*" } });
    }
    const res = await t.fetch(url);
    return new BasicResponse(res.body, { status: res.status, headers: res.headers });
  };
}

async function workerFor(t: Awaited<ReturnType<typeof setup>>, id: string) {
  const cdn = new Map([["https://cdn.test/lib.js", "window.LIB = 1; // </script> inside"], ["https://cdn.test/style.css", "h1{color:red}"], ["https://cdn.test/mod.js", "export {}"]]);
  const net = { offline: false, cdn, seen: [] as string[] };
  const code = await (await t.fetch(`/p/${id}/sw.js`)).text();
  const w = await bootWorker(code, network(t, net));
  await w.life("install");
  await w.life("activate");
  return { ...w, net };
}

test("worker: online it serves the network's page and keeps a copy; offline it serves that copy, sandboxed, with the note", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage01");
  assert.ok(w.caches.stores.get("aired-app-pubpage01")?.has(`${SITE}/p/pubpage01/app`), "the shell is kept on install");
  assert.equal(t.views("pubpage01"), 0, "installing counts no view");

  const online = await w.request("/p/pubpage01");
  assert.equal(online!.status, 200);
  const fresh = await online!.text();
  assert.match(fresh, /Secret numbers/);
  assert.doesNotMatch(fresh, /__aired-offline/, "online: the live page, no note");
  assert.equal(t.views("pubpage01"), 1);
  const saved = w.caches.stores.get("aired-app-pubpage01")!;
  assert.ok(saved.has(`${SITE}/p/pubpage01`));
  assert.ok(saved.has("https://cdn.test/lib.js"), "linked scripts are kept");
  assert.ok(saved.has("https://cdn.test/style.css"), "linked stylesheets are kept");
  assert.ok(!saved.has("https://cdn.test/mod.js"), "module scripts aren't inlined, so not kept");

  w.net.offline = true;
  const off = await w.request("/p/pubpage01");
  assert.equal(off!.status, 200);
  assert.match(off!.headers.get("Content-Security-Policy") ?? "", /sandbox allow-scripts/, "the copy keeps the page's sandbox");
  assert.doesNotMatch(off!.headers.get("Content-Security-Policy") ?? "", /allow-same-origin/);
  const html = await off!.text();
  assert.match(html, /Secret numbers/);
  assert.match(html, /Offline: showing the last saved version/);
  assert.match(html, /<script>window\.LIB = 1; \/\/ <\\\/script> inside\n<\/script>/, "the script is inlined, its </script> defused");
  assert.match(html, /<style>h1\{color:red\}<\/style>/);
  assert.match(html, /type="module" src="https:\/\/cdn\.test\/mod\.js"/, "a module script is left as it was");
  assert.equal(t.views("pubpage01"), 1, "offline opens count nothing");

  const shell = await w.request("/p/pubpage01/app");
  assert.equal(shell!.status, 200, "the installed app opens offline");
  assert.match(await shell!.text(), /serviceWorker/);
});

test("worker: it never touches anything but that page's navigations", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage01");
  for (const [path, init] of [
    ["/p/pubpage02", {}], ["/p/pubpage01x", {}], ["/p/pubpage01/pdf", {}], ["/p/pubpage01/png", {}], ["/p/pubpage01/as-me", {}],
    ["/p/pubpage01/verify-pin", { method: "POST" }], ["/p/pubpage01", { method: "POST" }], ["/p/pubpage01", { mode: "cors" }], ["/p/pubpage01", { mode: "no-cors" }],
    ["/c/pubpage01/db/rows", { method: "POST", mode: "cors" }], ["/api/pages/pubpage01", { mode: "cors" }], ["/dashboard", {}],
  ] as const) {
    assert.equal(await w.request(path, init as { method?: string; mode?: string }), null, `${path} ${JSON.stringify(init)}`);
  }
  const before = w.net.seen.length;
  assert.equal(w.net.seen.slice(before).length, 0);
});

test("worker: a page that becomes gated or switched off loses its copy; a personal view keeps the last one", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage01");
  await w.request("/p/pubpage01");
  const key = `${SITE}/p/pubpage01`;
  assert.ok(w.caches.stores.get("aired-app-pubpage01")!.has(key));

  // The owner looks, signed in: no save, but the last copy stays.
  const net = network(t, w.net);
  const ownerFetch = async (req: SwRequest | string) => {
    const url = typeof req === "string" ? req : req.url;
    if (url === key) {
      const res = await t.fetch(url, { user: 7 });
      return new BasicResponse(res.body, { status: res.status, headers: res.headers });
    }
    return net(req);
  };
  const owner = await bootWorker(await (await t.fetch("/p/pubpage01/sw.js")).text(), ownerFetch);
  // Same cache store: copy the saved page into the owner's worker's fake browser.
  owner.caches.stores.set("aired-app-pubpage01", w.caches.stores.get("aired-app-pubpage01")!);
  await owner.request("/p/pubpage01");
  assert.ok(owner.caches.stores.get("aired-app-pubpage01")!.has(key), "keep: the anonymous copy stays");

  // The owner adds a PIN: the next online open gets the PIN prompt, and the copy goes.
  await t.fetch("/api/pages/pubpage01", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "4321" }), user: 7 });
  const prompt = await w.request("/p/pubpage01");
  assert.match(await prompt!.text(), /PIN Required/);
  assert.equal(w.caches.stores.get("aired-app-pubpage01")!.size, 0, "nothing of it is left");
  w.net.offline = true;
  const off = await w.request("/p/pubpage01");
  const offHtml = await off!.text();
  assert.doesNotMatch(offHtml, /Secret numbers/, "offline, someone without the PIN reads nothing");
  assert.match(offHtml, /hasn't been saved on this device/);
  assert.match(off!.headers.get("Content-Security-Policy") ?? "", /sandbox/);
});

test("worker: a deleted page's copy goes and the worker unregisters itself", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage02");
  await w.request("/p/pubpage02");
  assert.ok(w.caches.stores.has("aired-app-pubpage02"));
  await t.remove("pubpage02");
  const gone = await w.request("/p/pubpage02");
  assert.equal(gone!.status, 404);
  assert.equal(w.caches.stores.has("aired-app-pubpage02"), false);
  assert.equal(w.state.unregistered, true);

  // The update check alone does it too: the removal worker.
  const code = await (await t.fetch("/p/pubpage02/sw.js")).text();
  const r = await bootWorker(code, async () => new Response(""));
  r.caches.stores.set("aired-app-pubpage02", new Map([["x", new Response("old")]]));
  r.caches.stores.set("aired-app-pubpage01", new Map([["y", new Response("A's copy")]]));
  await r.life("install");
  await r.life("activate");
  assert.equal(r.caches.stores.has("aired-app-pubpage02"), false);
  assert.ok(r.caches.stores.has("aired-app-pubpage01"), "another page's copy is never touched");
  assert.equal(r.state.unregistered, true);
});

test("worker: a saved copy is never shown past the page's expiry", async () => {
  const t = await setup();
  const w = await workerFor(t, "soonpage1");
  await w.request("/p/soonpage1");
  const store = w.caches.stores.get("aired-app-soonpage1")!;
  const key = `${SITE}/p/soonpage1`;
  const saved = store.get(key)!;
  const headers = new Headers(saved.headers);
  headers.set("X-Aired-Expires", String(Date.now() - 1));
  store.set(key, new Response(await saved.clone().arrayBuffer(), { headers }));
  w.net.offline = true;
  const off = await w.request("/p/soonpage1");
  assert.match(await off!.text(), /This page has expired/);
  assert.equal(w.caches.stores.has("aired-app-soonpage1"), false);
});

test("worker: a copy without the page's sandbox is never kept; caps hold", async () => {
  // A response that somehow lost its CSP isn't stored.
  const code = install.swScript("pubpage01", "1");
  const w = await bootWorker(code, async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/app")) return new BasicResponse("shell", { headers: { "X-Aired-Offline": "1" } });
    return new BasicResponse("<p>no csp</p>", { headers: { "X-Aired-Offline": "1", "Content-Type": "text/html" } });
  });
  await w.life("install");
  await w.request("/p/pubpage01");
  assert.equal(w.caches.stores.get("aired-app-pubpage01")!.has(`${SITE}/p/pubpage01`), false);
  assert.ok(install.OFFLINE_LIMITS.assetTotalBytes <= 8 * 1024 * 1024);
  assert.ok(install.OFFLINE_LIMITS.assets <= 16);
});
