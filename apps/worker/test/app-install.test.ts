import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";
import { assertLinear } from "./helpers/growth.ts";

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

const PUBLIC = { ownerId: 7, pin: null, access: null, reads: null, permanent: true, expiresAt: null, installable: true } as const;

test("only a public page in an account, without a view limit, can be installed", () => {
  assert.equal(install.installRefusal(PUBLIC, NOW), null);
  assert.equal(install.installRefusal({ ...PUBLIC, installable: true }, NOW), null);
  assert.equal(install.installRefusal({ ...PUBLIC, permanent: false, expiresAt: new Date(NOW + DAY).toISOString() }, NOW), null);
  assert.equal(install.installRefusal({ ...PUBLIC, ownerId: null }, NOW), "anonymous");
  assert.equal(install.installRefusal({ ...PUBLIC, pin: "pbkdf2$x" }, NOW), "pin");
  assert.equal(install.installRefusal({ ...PUBLIC, access: "people" }, NOW), "people");
  assert.equal(install.installRefusal({ ...PUBLIC, reads: 5 }, NOW), "view_limit");
  assert.equal(install.installRefusal({ ...PUBLIC, installable: false }, NOW), "off");
  assert.equal(install.installRefusal({ ...PUBLIC, installable: undefined }, NOW), "off", "a page from before the feature stays off");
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

  const plain = install.appLook("<p>hi</p>", "École stats", iconLetter);
  assert.equal(plain.name, "École stats");
  assert.equal(plain.letter, "E", "accent dropped");
  const emoji = install.appLook("<p>hi</p>", "📊 Sales", iconLetter);
  assert.equal(emoji.name, install.NEUTRAL_NAME, "an emoji isn't a plain character: the neutral name");
  assert.equal(plain.theme, install.AIRED_THEME);
  assert.equal(plain.background, install.AIRED_THEME);
  assert.equal(install.appLook("<title>🎉🎉</title>", null, iconLetter).name, install.NEUTRAL_NAME);
  assert.equal(iconLetter("🎉🎉"), null, "no letter: aired's mark");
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
      createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId, project: null, installable: true, ...extra,
    };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, html);
  };
  await add("pubpage001", 7);
  await add("pubpage002", 7, { title: "Other" }, `<title>Beta board</title><body>Other page</body>`);
  await add("anonpage01", null);
  await add("propage001", 8);
  await add("pinpage001", 7, { pin: "1234" });
  await add("peoplepg01", 7, { access: "people" });
  await add("limitpg001", 7, { reads: 3 });
  await add("offpage001", 7, { installable: false });
  await add("soonpage01", 7, { permanent: false, expiresAt: new Date(NOW + DAY).toISOString() });
  await add("expired001", 7, { permanent: false, expiresAt: new Date(NOW - 1000).toISOString() });
  // Published before installable pages existed: no field in KV, 0 in D1.
  await add("oldpage001", 7, { installable: undefined });
  // A title that poses as a bank.
  await add("phishpg001", 7, { title: "Chase Mobile" }, `<head><title>Chase Mobile Banking</title><link rel="apple-touch-icon" href="https://evil.test/chase.png"></head><body>Log in</body>`);
  // Owners' account records (lib/user-record.ts): a display name for 7; 8 is a GitHub account.
  kv.set("user:7", JSON.stringify({ login: "kim.lee", email: "kim.lee@corp.test", name: "Kim Lee" }));
  kv.set("user:8", JSON.stringify({ login: "octo-dev", email: null, name: null }));
  // An email sign-in account with no display name: its login is the email's local part, never shown.
  await add("janepage01", 1000000000009, { title: "Jane's list" }, `<title>Jane's list</title>`);
  kv.set("user:1000000000009", JSON.stringify({ login: "jane.doe", email: "jane.doe@corp.test", name: null }));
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
  const fetch = async (path: string, init: RequestInit & { user?: number; ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", init.ip ?? `198.51.100.${++ipN % 250}`);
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

const GATED = ["anonpage01", "pinpage001", "peoplepg01", "limitpg001", "offpage001", "expired001", "nosuchpg01", "oldpage001"];

test("the manifest: the page's name, colours and icons; start_url and scope only that page", async () => {
  const t = await setup();
  const res = await t.fetch("/p/pubpage001/manifest.webmanifest");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") ?? "", /^application\/manifest\+json/);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*", "the page's opaque origin fetches it");
  assert.equal(res.headers.get("Access-Control-Allow-Credentials"), null);
  const m = await res.json() as Record<string, unknown> & { icons: Array<{ src: string; sizes: string; purpose: string; type: string }> };
  assert.equal(m.name, "Climbing log");
  assert.equal(m.short_name, "Climbing log");
  assert.equal(m.display, "standalone");
  assert.equal(m.start_url, "/p/pubpage001/app");
  assert.equal(m.id, "/p/pubpage001/app");
  assert.equal(m.scope, "/p/pubpage001");
  assert.equal(m.theme_color, "#16a34a");
  assert.equal(m.background_color, "#fafaf7");
  const sizes = m.icons.map((i) => `${i.sizes}:${i.purpose}`).sort();
  assert.deepEqual(sizes, ["192x192:any", "192x192:maskable", "512x512:any", "512x512:maskable"]);
  for (const icon of m.icons) {
    assert.equal(icon.type, "image/png");
    assert.match(icon.src, /^\/p\/pubpage001\/icon-(192|512)(-maskable)?\.png\?v=/);
  }
  assert.equal(t.views("pubpage001"), 0, "no view counted");

  // Page B's manifest never reaches page A, and vice versa.
  const other = await (await t.fetch("/p/pubpage002/manifest.webmanifest")).json() as Record<string, unknown>;
  assert.equal(other.scope, "/p/pubpage002");
  assert.equal(other.name, "Beta board");
  assert.doesNotMatch(JSON.stringify(other), /pubpage001/);
  assert.doesNotMatch(JSON.stringify(m), /pubpage002/);
  // start_url sits inside scope; scope is that one page's path, nothing above it.
  assert.ok((m.start_url as string).startsWith(m.scope as string));
  assert.notEqual(m.scope, "/p/");
  assert.notEqual(m.scope, "/");
});

test("gated, anonymous, switched-off, expired, missing and deleted pages: no manifest, icons or shell; the worker removes itself", async () => {
  const t = await setup();
  await t.remove("soonpage01");
  for (const id of [...GATED, "soonpage01"]) {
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
  // Not a page id (ids are always 10 characters, so no scope is the start of another page's): plain 404s.
  for (const bad of ["a", "has.dot123", "x".repeat(40), "abcdefghi", "abcdefghijk"]) {
    assert.equal((await t.fetch(`/p/${bad}/sw.js`)).status, 404, bad);
    assert.equal((await t.fetch(`/p/${bad}/app`)).status, 404, bad);
  }
});

test("the worker: scope /p/<id> through Service-Worker-Allowed, no-cache, and it only answers that page's navigations", async () => {
  const t = await setup();
  const sw = await t.fetch("/p/pubpage001/sw.js");
  assert.equal(sw.status, 200);
  assert.match(sw.headers.get("Content-Type") ?? "", /^text\/javascript/);
  assert.equal(sw.headers.get("Service-Worker-Allowed"), "/p/pubpage001");
  assert.equal(sw.headers.get("Cache-Control"), "no-cache");
  const code = await sw.text();
  assert.match(code, /"page":"\/p\/pubpage001"/);
  assert.match(code, /"cache":"aired-app-pubpage001"/);
  assert.doesNotMatch(code, /pubpage002/);
  assert.doesNotMatch(code, /navigationPreload\.enable|preloadResponse/, "no preload: ignored navigations (downloads, other pages) would be fetched twice");
  assert.match(code, /navigationPreload\.disable\(\)/);
  assert.equal(t.views("pubpage001"), 0);
});

test("the app shell: aired's markup only, a strict CSP, the manifest, and it registers the worker", async () => {
  const t = await setup();
  const res = await t.fetch("/p/pubpage001/app");
  assert.equal(res.status, 200);
  const csp = res.headers.get("Content-Security-Policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get("X-Aired-Offline"), "1");
  const html = await res.text();
  assert.match(html, /<link rel="manifest" href="\/p\/pubpage001\/manifest\.webmanifest" \/>/);
  assert.match(html, /<title>Climbing log<\/title>/);
  assert.match(html, /sw\.register\(C\.sw, \{ scope: C\.scope \}\)/);
  assert.match(html, /"sw":"\/p\/pubpage001\/sw\.js","scope":"\/p\/pubpage001"/);
  assert.doesNotMatch(html, /Secret numbers|cdn\.test/, "none of the page's content runs here");
  assert.equal(t.views("pubpage001"), 0);

  // A title can't break out of the shell.
  await t.fetch("/api/pages/pubpage002", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "x" }), user: 7 });
  t.env.PAGES_BUCKET.objects.set("pages/pubpage002/index.html", `<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>`);
  const evil = await (await t.fetch("/p/pubpage002/app")).text();
  assert.doesNotMatch(evil, /<script>alert/);
  assert.match(evil, /&lt;\/title&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("icons: PNGs at 180, 192 and 512 (maskable too); made-up versions redirect instead of redrawing", async () => {
  const t = await setup();
  const m = await (await t.fetch("/p/pubpage001/manifest.webmanifest")).json() as { icons: Array<{ src: string; sizes: string }> };
  for (const icon of m.icons) {
    const res = await t.fetch(icon.src);
    assert.equal(res.status, 200, icon.src);
    assert.equal(res.headers.get("Content-Type"), "image/png");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    const size = Number(icon.sizes.split("x")[0]);
    assert.deepEqual(pngSize(new Uint8Array(await res.arrayBuffer())), { width: size, height: size });
  }
  const v = m.icons[0]!.src.split("?v=")[1];
  const apple = await t.fetch(`/p/pubpage001/icon-180.png?v=${v}`);
  assert.deepEqual(pngSize(new Uint8Array(await apple.arrayBuffer())), { width: 180, height: 180 });
  const stale = await t.fetch("/p/pubpage001/icon-512.png?v=random");
  assert.equal(stale.status, 302);
  assert.equal(stale.headers.get("Location"), `/p/pubpage001/icon-512.png?v=${v}`);
  assert.equal((await t.fetch("/p/pubpage001/icon-64.png")).status, 404, "only the sizes we make");
  assert.equal(t.views("pubpage001"), 0);
});

test("a page's own inline PNG icon (192px or more) becomes its app icon", async () => {
  const t = await setup();
  const own = await encodePng(renderIcon({ size: 192, color: "#ff0000", letter: "Z", shape: "apple" }), 192, 192);
  const b64 = btoa(String.fromCharCode(...own));
  const ownPage = `<head><title>Own</title><link rel="icon" href="data:image/png;base64,${b64}"></head>`;
  t.env.PAGES_BUCKET.objects.set("pages/propage001/index.html", ownPage);
  const m = await (await t.fetch("/p/propage001/manifest.webmanifest")).json() as { icons: Array<{ src: string; purpose: string }> };
  const anyIcon = m.icons.find((i) => i.purpose === "any" && i.src.includes("192"))!;
  const bytes = new Uint8Array(await (await t.fetch(anyIcon.src)).arrayBuffer());
  assert.deepEqual(bytes, own, "a Pro page's own icon, served as given");
  // The same page on a free account gets the letter icon, never its own.
  t.env.PAGES_BUCKET.objects.set("pages/pubpage002/index.html", ownPage);
  const free = await (await t.fetch("/p/pubpage002/manifest.webmanifest")).json() as { icons: Array<{ src: string; purpose: string }> };
  const freeIcon = free.icons.find((i) => i.purpose === "any" && i.src.includes("192"))!;
  const freeBytes = new Uint8Array(await (await t.fetch(freeIcon.src)).arrayBuffer());
  assert.notDeepEqual(freeBytes, own, "free: custom icons from page content are Pro only");
  assert.deepEqual(pngSize(freeBytes), { width: 192, height: 192 });
  // A small one, or anything that isn't a PNG, is ignored.
  const tiny = await encodePng(renderIcon({ size: 32, color: "#ff0000", letter: "Z", shape: "apple" }), 32, 32);
  assert.equal(install.ownIconOf(`<link rel="icon" href="data:image/png;base64,${btoa(String.fromCharCode(...tiny))}">`), null);
  assert.equal(install.ownIconOf(`<link rel="icon" href="data:image/png;base64,${btoa("<svg onload=alert(1)>")}">`), null);
  assert.equal(install.ownIconOf(`<link rel="icon" href="https://evil.test/icon.png">`), null, "remote icons are never fetched");
});

test("/p/<id>: an installable page gets the manifest, iOS tags and a storable response; others get none", async () => {
  const t = await setup();
  const res = await t.fetch("/p/pubpage001");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Aired-Offline"), "1");
  assert.equal(res.headers.get("X-Aired-Expires"), null, "a permanent page never expires offline");
  assert.match(res.headers.get("Content-Security-Policy") ?? "", /sandbox allow-scripts/, "still sandboxed");
  const html = await res.text();
  assert.match(html, /<link rel="manifest" href="https:\/\/aired\.test\/p\/pubpage001\/manifest\.webmanifest" crossorigin="anonymous" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="Climbing log" \/>/);
  assert.match(html, /<link rel="apple-touch-icon" href="https:\/\/aired\.test\/p\/pubpage001\/icon-180\.png\?v=/);
  assert.equal((html.match(/name="theme-color"/g) ?? []).length, 1, "the page's own theme-color stays the only one");
  assert.match(html, /class="__aired-app" hidden>Install app<\/a>/, "the badge's install link, shown by script where it works");

  const soon = await t.fetch("/p/soonpage01");
  assert.equal(soon.headers.get("X-Aired-Offline"), "1");
  assert.ok(Number(soon.headers.get("X-Aired-Expires")) > NOW, "a page with an expiry says when the copy stops");

  for (const id of ["anonpage01", "pinpage001", "peoplepg01", "limitpg001", "offpage001", "oldpage001"]) {
    const r = await t.fetch(`/p/${id}`);
    assert.equal(r.headers.get("X-Aired-Offline"), null, id);
    const body = await r.text();
    assert.doesNotMatch(body, /rel="manifest"|apple-mobile-web-app|class="__aired-app"/, id);
  }
  // Even with the PIN entered, a PIN page is never saved for offline.
  const cookie = await pinCookieValue(SECRET, "pinpage001", Math.floor(Date.now() / 1000) + 600);
  const unlocked = await t.fetch("/p/pinpage001", { headers: { Cookie: `pin_pinpage001=${cookie}` } });
  assert.match(await unlocked.text(), /Secret numbers/);
  assert.equal(unlocked.headers.get("X-Aired-Offline"), null);
  // An embed is someone else's frame: nothing.
  const embed = await t.fetch("/embed/pubpage001");
  assert.equal(embed.headers.get("X-Aired-Offline"), null);
  assert.doesNotMatch(await embed.text(), /rel="manifest"/);
  // The signed-in owner's own view holds owner-only tokens: keep the last copy, don't save this one.
  const owner = await t.fetch("/p/pubpage001", { user: 7 });
  assert.equal(owner.headers.get("X-Aired-Offline"), "keep");
  // A Pro page has no badge, but installs all the same.
  const pro = await (await t.fetch("/p/propage001")).text();
  assert.match(pro, /rel="manifest"/);
  assert.doesNotMatch(pro, /__aired-app/);
});

test("the switch: installable through PATCH and get_page details; on by default, off removes everything", async () => {
  const t = await setup();
  const details = await (await t.fetch("/api/pages/pubpage001/details", { user: 7 })).json() as Record<string, unknown>;
  assert.equal(details.installable, true);
  assert.equal(details.appUrl, `${SITE}/p/pubpage001/app`);
  assert.equal(details.appBlocked, null);
  const pin = await (await t.fetch("/api/pages/pinpage001/details", { user: 7 })).json() as Record<string, unknown>;
  assert.equal(pin.appUrl, null);
  assert.equal(pin.appBlocked, "it needs a PIN");

  const off = await t.fetch("/api/pages/pubpage001", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installable: false }), user: 7 });
  assert.equal(off.status, 200);
  const offBody = await off.json() as Record<string, unknown>;
  assert.equal(offBody.installable, false);
  assert.equal(offBody.appUrl, null);
  assert.equal(offBody.appBlocked, "installing is turned off for it");
  assert.deepEqual(offBody.changed, ["installable"]);
  assert.equal(parseMetadata(t.kv.get("page:pubpage001")!)!.installable, false, "the KV record follows the row");
  assert.equal((await t.fetch("/p/pubpage001/manifest.webmanifest")).status, 404);
  assert.match(await (await t.fetch("/p/pubpage001/sw.js")).text(), /unregister/);
  const page = await t.fetch("/p/pubpage001");
  assert.equal(page.headers.get("X-Aired-Offline"), null);
  assert.doesNotMatch(await page.text(), /rel="manifest"/);

  const on = await t.fetch("/api/pages/pubpage001", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installable: true }), user: 7 });
  assert.equal((await on.json() as Record<string, unknown>).appUrl, `${SITE}/p/pubpage001/app`);
  assert.equal((await t.fetch("/p/pubpage001/manifest.webmanifest")).status, 200);

  // Only the owner (or the update token) can change it.
  const stranger = await t.fetch("/api/pages/pubpage001", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ installable: false }), user: 9 });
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
  const request = async (path: string, init: { method?: string; mode?: string; drain?: boolean } = {}) => {
    const req: SwRequest = { url: `${SITE}${path}`, method: init.method ?? "GET", mode: init.mode ?? "navigate", headers: new Headers() };
    let answer: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    listeners.get("fetch")!({ request: req, preloadResponse: Promise.resolve(undefined), respondWith: (p: Promise<Response>) => { answer = p; }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    if (answer === null) return null;
    const res = (await answer) as Response;
    // As a browser would: read the page's response while the worker saves its copy.
    if (init.drain) {
      const [, ] = await Promise.all([res.clone().arrayBuffer(), Promise.all(waits)]);
      return res;
    }
    await Promise.all(waits);
    return res;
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
  const w = await workerFor(t, "pubpage001");
  assert.ok(w.caches.stores.get("aired-app-pubpage001")?.has(`${SITE}/p/pubpage001/app`), "the shell is kept on install");
  assert.equal(t.views("pubpage001"), 0, "installing counts no view");

  const online = await w.request("/p/pubpage001");
  assert.equal(online!.status, 200);
  const fresh = await online!.text();
  assert.match(fresh, /Secret numbers/);
  assert.doesNotMatch(fresh, /__aired-offline/, "online: the live page, no note");
  assert.equal(t.views("pubpage001"), 1);
  const saved = w.caches.stores.get("aired-app-pubpage001")!;
  assert.ok(saved.has(`${SITE}/p/pubpage001`));
  assert.ok(saved.has("https://cdn.test/lib.js"), "linked scripts are kept");
  assert.ok(saved.has("https://cdn.test/style.css"), "linked stylesheets are kept");
  assert.ok(!saved.has("https://cdn.test/mod.js"), "module scripts aren't inlined, so not kept");

  w.net.offline = true;
  const off = await w.request("/p/pubpage001");
  assert.equal(off!.status, 200);
  assert.match(off!.headers.get("Content-Security-Policy") ?? "", /sandbox allow-scripts/, "the copy keeps the page's sandbox");
  assert.doesNotMatch(off!.headers.get("Content-Security-Policy") ?? "", /allow-same-origin/);
  const html = await off!.text();
  assert.match(html, /Secret numbers/);
  assert.match(html, /Offline: showing the last saved version/);
  assert.match(html, /<script>window\.LIB = 1; \/\/ <\\\/script> inside\n<\/script>/, "the script is inlined, its </script> defused");
  assert.match(html, /<style>h1\{color:red\}<\/style>/);
  assert.match(html, /type="module" src="https:\/\/cdn\.test\/mod\.js"/, "a module script is left as it was");
  assert.equal(t.views("pubpage001"), 1, "offline opens count nothing");

  const shell = await w.request("/p/pubpage001/app");
  assert.equal(shell!.status, 200, "the installed app opens offline");
  assert.match(await shell!.text(), /serviceWorker/);
});

test("worker: it never touches anything but that page's navigations", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage001");
  for (const [path, init] of [
    ["/p/pubpage002", {}], ["/p/pubpage001x", {}], ["/p/pubpage001/pdf", {}], ["/p/pubpage001/png", {}], ["/p/pubpage001/as-me", {}],
    ["/p/pubpage001/verify-pin", { method: "POST" }], ["/p/pubpage001", { method: "POST" }], ["/p/pubpage001", { mode: "cors" }], ["/p/pubpage001", { mode: "no-cors" }],
    ["/c/pubpage001/db/rows", { method: "POST", mode: "cors" }], ["/api/pages/pubpage001", { mode: "cors" }], ["/dashboard", {}],
  ] as const) {
    assert.equal(await w.request(path, init as { method?: string; mode?: string }), null, `${path} ${JSON.stringify(init)}`);
  }
  const before = w.net.seen.length;
  assert.equal(w.net.seen.slice(before).length, 0);
});

test("worker: a page that becomes gated or switched off loses its copy; a personal view keeps the last one", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage001");
  await w.request("/p/pubpage001");
  const key = `${SITE}/p/pubpage001`;
  assert.ok(w.caches.stores.get("aired-app-pubpage001")!.has(key));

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
  const owner = await bootWorker(await (await t.fetch("/p/pubpage001/sw.js")).text(), ownerFetch);
  // Same cache store: copy the saved page into the owner's worker's fake browser.
  owner.caches.stores.set("aired-app-pubpage001", w.caches.stores.get("aired-app-pubpage001")!);
  await owner.request("/p/pubpage001");
  assert.ok(owner.caches.stores.get("aired-app-pubpage001")!.has(key), "keep: the anonymous copy stays");

  // The owner adds a PIN: the next online open gets the PIN prompt, and the copy goes.
  await t.fetch("/api/pages/pubpage001", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "4321" }), user: 7 });
  const prompt = await w.request("/p/pubpage001");
  assert.match(await prompt!.text(), /PIN Required/);
  assert.equal(w.caches.stores.get("aired-app-pubpage001")!.size, 0, "nothing of it is left");
  w.net.offline = true;
  const off = await w.request("/p/pubpage001");
  const offHtml = await off!.text();
  assert.doesNotMatch(offHtml, /Secret numbers/, "offline, someone without the PIN reads nothing");
  assert.match(offHtml, /hasn't been saved on this device/);
  assert.match(off!.headers.get("Content-Security-Policy") ?? "", /sandbox/);
});

test("worker: a deleted page's copy goes and the worker unregisters itself", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage002");
  await w.request("/p/pubpage002");
  assert.ok(w.caches.stores.has("aired-app-pubpage002"));
  await t.remove("pubpage002");
  const gone = await w.request("/p/pubpage002");
  assert.equal(gone!.status, 404);
  assert.equal(w.caches.stores.has("aired-app-pubpage002"), false);
  assert.equal(w.state.unregistered, true);

  // The update check alone does it too: the removal worker.
  const code = await (await t.fetch("/p/pubpage002/sw.js")).text();
  const r = await bootWorker(code, async () => new Response(""));
  r.caches.stores.set("aired-app-pubpage002", new Map([["x", new Response("old")]]));
  r.caches.stores.set("aired-app-pubpage001", new Map([["y", new Response("A's copy")]]));
  await r.life("install");
  await r.life("activate");
  assert.equal(r.caches.stores.has("aired-app-pubpage002"), false);
  assert.ok(r.caches.stores.has("aired-app-pubpage001"), "another page's copy is never touched");
  assert.equal(r.state.unregistered, true);
});

test("worker: a saved copy is never shown past the page's expiry", async () => {
  const t = await setup();
  const w = await workerFor(t, "soonpage01");
  await w.request("/p/soonpage01");
  const store = w.caches.stores.get("aired-app-soonpage01")!;
  const key = `${SITE}/p/soonpage01`;
  const saved = store.get(key)!;
  const headers = new Headers(saved.headers);
  headers.set("X-Aired-Expires", String(Date.now() - 1));
  store.set(key, new Response(await saved.clone().arrayBuffer(), { headers }));
  w.net.offline = true;
  const off = await w.request("/p/soonpage01");
  assert.match(await off!.text(), /This page has expired/);
  assert.equal(w.caches.stores.has("aired-app-soonpage01"), false);
});

test("worker: a copy without the page's sandbox is never kept; caps hold", async () => {
  // A response that somehow lost its CSP isn't stored.
  const code = install.swScript("pubpage001", "1");
  const w = await bootWorker(code, async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/app")) return new BasicResponse("shell", { headers: { "X-Aired-Offline": "1" } });
    return new BasicResponse("<p>no csp</p>", { headers: { "X-Aired-Offline": "1", "Content-Type": "text/html" } });
  });
  await w.life("install");
  await w.request("/p/pubpage001");
  assert.equal(w.caches.stores.get("aired-app-pubpage001")!.has(`${SITE}/p/pubpage001`), false);
  assert.ok(install.OFFLINE_LIMITS.assetTotalBytes <= 8 * 1024 * 1024);
  assert.ok(install.OFFLINE_LIMITS.assets <= 16);
});

// --- Review fixes ---------------------------------------------------------------

test("reading a page's look stays linear on crafted HTML (no regex that rescans per unclosed tag)", async () => {
  // By how the time grows from 32 KB to 128 KB (helpers/growth.ts), not a wall-clock budget.
  for (const unit of ["<link ", "<meta ", "<body ", "<title", "<style>", "html,", "<", "<body style=\"background:a "]) {
    await assertLinear(
      JSON.stringify(unit),
      (n) => unit.repeat(Math.floor(n / unit.length)) + "</head><body></body>",
      (html) => install.appHeadTags(SITE, "pubpage001", install.appLook(html, "Fallback", iconLetter), html),
    );
  }
  // The inline style's value, read part by part: split(/\s+(?![^(]*\))/) took about a second on 64 KB of "a ".
  await assertLinear("body background value", (n) => `<body style="background:${"a ".repeat(n / 2)}">`, (html) => install.backgroundOf(html));
});

test("an own icon's version changes with its bytes, so a changed icon isn't served stale", async () => {
  const a = await encodePng(renderIcon({ size: 192, color: "#ff0000", letter: "A", shape: "apple" }), 192, 192);
  const b = await encodePng(renderIcon({ size: 192, color: "#0000ff", letter: "A", shape: "apple" }), 192, 192);
  const page = (png: Uint8Array) => `<head><title>Same</title><meta name="theme-color" content="#111111"><link rel="icon" href="data:image/png;base64,${btoa(String.fromCharCode(...png))}"></head>`;
  const va = install.iconVersion(install.appLook(page(a), null, iconLetter, { pro: true }));
  const vb = install.iconVersion(install.appLook(page(b), null, iconLetter, { pro: true }));
  assert.notEqual(va, vb);
  assert.equal(install.ownIconOf(page(a))!.length, a.length);
});

test("the shell registers the worker only as the installed app or right after an install, never in a plain tab", async () => {
  const t = await setup();
  const html = await (await t.fetch("/p/pubpage001/app")).text();
  const script = html.split(/<script nonce="[^"]+">/)[1]!.split("</script>")[0]!;
  const run = (standalone: boolean) => {
    const calls: string[] = [];
    const listeners: Record<string, () => void> = {};
    const el = () => ({ hidden: true, textContent: "", addEventListener() {} });
    const els: Record<string, ReturnType<typeof el>> = {};
    const reg = { update: async () => { calls.push("update"); } };
    const navigator = {
      userAgent: "Mozilla/5.0 Chrome/130", maxTouchPoints: 0, standalone: undefined,
      serviceWorker: {
        register: async (url: string, o: { scope: string }) => { calls.push(`register ${url} ${o.scope}`); return reg; },
        getRegistration: async () => { calls.push("getRegistration"); return undefined; },
        ready: Promise.resolve(reg),
      },
    };
    const location = { replace: (u: string) => calls.push(`open ${u}`) };
    const document = { getElementById: (id: string) => (els[id] ??= el()) };
    const matchMedia = () => ({ matches: standalone });
    new Function("window", "navigator", "location", "document", "matchMedia", "addEventListener", "setTimeout", script)(
      { matchMedia }, navigator, location, document, matchMedia, (type: string, fn: () => void) => { listeners[type] = fn; }, () => 0,
    );
    return { calls, listeners };
  };
  const tab = run(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!tab.calls.some((c) => c.startsWith("register")), `a tab registers nothing: ${tab.calls}`);
  assert.ok(tab.calls.includes("getRegistration"), "an existing worker is re-checked");
  tab.listeners.appinstalled!();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(tab.calls.includes("register /p/pubpage001/sw.js /p/pubpage001"), "registered right after an install");
  const app = run(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(app.calls.filter((c) => !c.startsWith("update")), ["register /p/pubpage001/sw.js /p/pubpage001", "open /p/pubpage001"]);
});

// --- Impersonation, defaults, error answers, caps, rate limit --------------------

test("brand check: well-known brands and bank/login/wallet words can't name an app; ordinary titles can", async () => {
  const { impersonationRisk } = await import("../src/lib/app-brand.ts");
  for (const bad of ["Chase Mobile", "CHASE", "PayPa1 Login", "Wells-Fargo", "w e l l s f a r g o", "c h a s e", "Coinbase Wallet", "Verify your account",
    "Bank of America", "Microsoft 365 sign in", "Apple ID", "MetaMask", "Seed phrase backup", "Online Banking", "Casino bonus", "Trust Wallet", "IRS tax refund", "Netflix"]) {
    assert.notEqual(impersonationRisk(bad), null, bad);
  }
  for (const ok of ["Climbing Tracker", "Purchase orders", "Pineapple recipes", "Weekly team rota", "Q4 plan", "Sprint board", "Kim Lee", "Beta Board", "Poll: lunch Friday"]) {
    assert.equal(impersonationRisk(ok), null, ok);
  }
});

test("a flagged title: the app is named after its owner (or 'aired page'), with the letter icon and no full-screen tags on the page", async () => {
  const t = await setup();
  const m = await (await t.fetch("/p/phishpg001/manifest.webmanifest")).json() as Record<string, unknown>;
  assert.equal(m.name, "Kim Lee", "the owner's display name");
  assert.equal(m.short_name, "Kim Lee");
  assert.doesNotMatch(JSON.stringify(m), /Chase/i);
  const html = await (await t.fetch("/p/phishpg001")).text();
  assert.match(html, /rel="manifest"/);
  assert.doesNotMatch(html, /apple-mobile-web-app-capable|apple-mobile-web-app-title/, "no full screen from the page itself");
  assert.match(html, /Chase Mobile Banking/, "the page itself is untouched");
  const shell = await (await t.fetch("/p/phishpg001/app")).text();
  assert.match(shell, /<title>Kim Lee<\/title>/);
  assert.match(shell, /<h1>Kim Lee<\/h1>/);
  assert.doesNotMatch(shell, /<title>Chase|<h1>Chase/);

  const look = install.appLook(`<title>PayPal Login</title><meta name="theme-color" content="#003087">`, null, iconLetter);
  assert.equal(look.name, install.NEUTRAL_NAME);
  assert.equal(look.theme, install.AIRED_THEME, "nor the brand's colour");
  assert.equal(look.letter, "A");
  assert.equal(look.ownIcon, null);
  assert.equal(install.ownerNamed(look, "Kim Lee", iconLetter).name, "Kim Lee");
  assert.equal(install.ownerNamed(look, "PayPal Support", iconLetter).name, install.NEUTRAL_NAME, "an owner name that poses as a brand isn't used either");
  assert.equal(install.ownerNamed(install.appLook("<title>Ok</title>", null, iconLetter), "Kim", iconLetter).name, "Ok", "unflagged titles keep their name");
  // A flagged page never uses its own icon, even on Pro.
  const own = await encodePng(renderIcon({ size: 192, color: "#0000ff", letter: "C", shape: "apple" }), 192, 192);
  assert.equal(install.appLook(`<title>Chase</title><link rel="icon" href="data:image/png;base64,${btoa(String.fromCharCode(...own))}">`, null, iconLetter, { pro: true }).ownIcon, null);
});

test("a free page with its own apple-touch-icon gets no full-screen tags (iOS would show its icon); Pro does", () => {
  const html = `<head><title>Board</title><link rel="apple-touch-icon" href="https://cdn.test/logo.png"></head>`;
  const look = install.appLook(html, null, iconLetter);
  assert.doesNotMatch(install.appHeadTags(SITE, "pubpage001", look, html), /apple-mobile-web-app-capable/);
  assert.match(install.appHeadTags(SITE, "pubpage001", look, html, { pro: true }), /apple-mobile-web-app-capable/);
  assert.match(install.appHeadTags(SITE, "pubpage001", look, "<title>Board</title>"), /apple-mobile-web-app-capable/);
});

test("the install screen says who published it, that aired hosts it and isn't any company's app, and the page's address", async () => {
  const t = await setup();
  const kim = await (await t.fetch("/p/pubpage001/app")).text();
  assert.match(kim, /Published by <b>Kim Lee<\/b>/);
  assert.match(kim, /Hosted on aired\. This is not an official app of any company\./);
  assert.match(kim, /<a href="https:\/\/aired\.test\/p\/pubpage001">aired\.test\/p\/pubpage001<\/a>/);
  assert.doesNotMatch(kim, /kim\.lee/, "never the login made from an email");
  const gh = await (await t.fetch("/p/propage001/app")).text();
  assert.match(gh, /Published by <b>@octo-dev<\/b>/, "a GitHub account's public handle");
  const jane = await (await t.fetch("/p/janepage01/app")).text();
  assert.match(jane, /Published by <b>an aired account<\/b>/);
  assert.doesNotMatch(jane, /jane\.doe/);
  assert.equal(install.publisherName({ login: "x", name: "Chase Support", github: false }), null, "a display name that poses as a brand isn't shown");
});

test("installing is off for pages published before the feature and on for new ones", async () => {
  const t = await setup();
  const old = await (await t.fetch("/api/pages/oldpage001/details", { user: 7 })).json() as Record<string, unknown>;
  assert.equal(old.installable, false);
  assert.equal(old.appBlocked, "installing is turned off for it");
  assert.equal((t.raw.prepare("SELECT installable FROM pages WHERE id = 'oldpage001'").get() as { installable: number }).installable, 0);
  // A row written before the column existed gets the migration's default: off.
  t.raw.prepare("INSERT INTO pages (id, owner_id, title, size, token_hash, permanent, created_at, updated_at) VALUES ('legacy0001', 7, 't', 1, 'h', 1, 1, 1)").run();
  assert.equal((t.raw.prepare("SELECT installable FROM pages WHERE id = 'legacy0001'").get() as { installable: number }).installable, 0);
  assert.equal(parseMetadata(JSON.stringify({ id: "x", size: 1, tokenHash: "h", readCount: 0, permanent: true, createdAt: "2026-01-01T00:00:00Z" }))!.installable, false);

  const { setupApi } = await import("./helpers/api-app.ts");
  const s = setupApi();
  const pub = await (await s.post("/api/publish", { html: "<title>New</title><h1>Hi</h1>" }, { "X-Test-User": "7" })).json() as Record<string, string>;
  assert.equal((s.raw.prepare("SELECT installable FROM pages WHERE id = ?").get(pub.id) as { installable: number }).installable, 1, "new pages are on");
  assert.equal(parseMetadata((await s.env.PAGES_KV.get(`page:${pub.id}`))!)!.installable, true);
});

test("worker: an error answer while online is shown as it is, never the saved copy", async () => {
  const t = await setup();
  const w = await workerFor(t, "pubpage001");
  await w.request("/p/pubpage001");
  assert.ok(w.caches.stores.get("aired-app-pubpage001")!.has(`${SITE}/p/pubpage001`));
  const code = await (await t.fetch("/p/pubpage001/sw.js")).text();
  const down = await bootWorker(code, async () => new BasicResponse("gate unavailable", { status: 503 }));
  down.caches.stores.set("aired-app-pubpage001", w.caches.stores.get("aired-app-pubpage001")!);
  const res = await down.request("/p/pubpage001");
  assert.equal(res!.status, 503);
  assert.equal(await res!.text(), "gate unavailable");
});

test("worker: a body with no declared size is read in chunks and dropped past the cap", async () => {
  let pulled = 0;
  const chunk = new Uint8Array(1024 * 1024);
  const code = install.swScript("pubpage001", "1");
  const w = await bootWorker(code, async (req) => {
    const url = typeof req === "string" ? req : req.url;
    if (url.endsWith("/app")) return new BasicResponse("shell", { headers: { "X-Aired-Offline": "1" } });
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) { pulled++; if (pulled > 12) ctrl.close(); else ctrl.enqueue(chunk); },
    });
    return new BasicResponse(body, { headers: { "X-Aired-Offline": "1", "Content-Security-Policy": "sandbox allow-scripts" } });
  });
  await w.life("install");
  // The worker hands the page its response at once; the copy is only ever kept within the cap.
  const res = await w.request("/p/pubpage001", { drain: true });
  assert.equal(res!.status, 200);
  assert.equal(w.caches.stores.get("aired-app-pubpage001")!.has(`${SITE}/p/pubpage001`), false, "a 12 MB body with no size isn't kept");
  const src = install.swScript("pubpage001", "1");
  assert.match(src, /reader\.read\(\)/, "read in chunks");
  assert.match(src, /if \(total > max\) \{ reader\.cancel\(\)/, "and cancelled once past the cap");
});

test("the app routes have a per-caller rate limit", async () => {
  const t = await setup();
  let last = 0;
  for (let i = 0; i < 301; i++) last = (await t.fetch("/p/pubpage002/sw.js", { ip: "203.0.113.77" })).status;
  assert.equal(last, 429);
  assert.equal((await t.fetch("/p/pubpage002/manifest.webmanifest", { ip: "203.0.113.77" })).status, 429);
  assert.equal((await t.fetch("/p/pubpage002/manifest.webmanifest", { ip: "203.0.113.78" })).status, 200, "another caller is fine");
});

// --- Round 3: look-alikes, network rate limit, author tags ------------------------

test("app names: only plain characters (ASCII, Latin-1 letters, a few marks); everything else is the neutral name; brands matched on an ASCII skeleton", async () => {
  const { impersonationRisk, brandText } = await import("../src/lib/app-brand.ts");
  // Every bypass the reviews found: another alphabet, IPA letters, dotless i, ł, small capitals, invisible characters.
  for (const name of ["ΥΑΗΟΟ", "ᎪᏢᏢᏞᎬ", "PɑyPɑl", "ɡoogle", "Coınbase", "PayPał", "ᴘᴀʏᴘᴀʟ",
    "Pay\u200bPal", "Ch\u200base Mobile", "Coin\u00adbase", "Meta\u200dmask", "Bank\u2060ing", "Chase\u202e", "Pay\u3164Pal", "Cha\ufe0fse",
    "\u0421h\u0430se", "P\u0430yPal Login", "\u0391pple", "\u0420\u0430\u0443\u0440\u0430\u04cf", "\uff30\uff41\uff59\uff30\uff41\uff4c"]) {
    assert.equal(impersonationRisk(name), "characters", JSON.stringify(name));
  }
  // Plain characters that pass for letters: caught on the skeleton.
  for (const [name, brand] of [["PaypaI", "paypal"], ["PayPa1", "paypal"], ["Paypa|", "paypal"], ["G00gle", "google"], ["Coinbase", "coinbase"], ["Arnazon", "amazon"],
    ["Wells-Fargo", "wells fargo"], ["Chàse Mobile", "chase"], ["NETFL1X", "netflix"], ["Twltter", "twitter"]] as const) {
    assert.equal(impersonationRisk(name), `brand:${brand}`, name);
  }
  assert.equal(impersonationRisk("vvhatsapp"), "brand:whatsapp", "vv reads w");
  assert.equal(brandText("PaypaI"), brandText("Paypal"));
  // Pure non-Latin titles are not used (for now); Latin-1 accents and typographic marks are fine.
  for (const t of ["Отчёт за квартал", "Ελληνικά", "会议 notes", "📊 Sales"]) assert.equal(impersonationRisk(t), "characters", t);
  for (const ok of ["Café menu — Friday", "Q4 plan: “final”", "Ünïcødé tracker", "Kim Lee", "Purchase orders", "Turner family", "Beta Board…"]) {
    assert.equal(impersonationRisk(ok), null, ok);
  }
  // The same check guards the owner's name and the publisher line.
  const flagged = install.appLook("<title>PayPal</title>", null, iconLetter);
  assert.equal(install.ownerNamed(flagged, "Kim​ Lee", iconLetter).name, install.NEUTRAL_NAME);
  assert.equal(install.ownerNamed(flagged, "Сhase Team", iconLetter).name, install.NEUTRAL_NAME);
  assert.equal(install.ownerNamed(flagged, "Ki\u0251 L\u0435e", iconLetter).name, install.NEUTRAL_NAME, "an owner name in look-alikes isn't used");
  assert.equal(install.ownerNamed(flagged, "Kim Lee", iconLetter).name, "Kim Lee");
  assert.equal(install.publisherName({ login: "x", name: "Ch​ase", github: false }), null);
  assert.equal(install.publisherName({ login: "x", name: "Сhаse", github: false }), null);
  assert.equal(install.publisherName({ login: "x", name: "\u1d0b\u026a\u1d0d", github: false }), null, "small capitals aren't plain");
  assert.equal(install.publisherName({ login: "x", name: "Kim Lee", github: false }), "Kim Lee");
});

test("the app routes' limit is per network: rotating IPv6 addresses in one /64 doesn't get new buckets; the burst binding applies to everyone", async () => {
  const t = await setup();
  let last = 0;
  for (let i = 0; i < 301; i++) last = (await t.fetch("/p/pubpage002/manifest.webmanifest", { ip: `2001:db8:abcd:12::${(i + 1).toString(16)}` })).status;
  assert.equal(last, 429, "301 addresses in one /64 share a bucket");
  assert.equal((await t.fetch("/p/pubpage002/manifest.webmanifest", { ip: "2001:db8:abcd:13::1" })).status, 200, "another /64 is another network");

  // APP_BURST (Cloudflare's per-minute count) is asked for every caller, signed in or not, keyed on the network.
  const keys: string[] = [];
  (t.env as Record<string, unknown>).APP_BURST = { async limit({ key }: { key: string }) { keys.push(key); return { success: false }; } };
  assert.equal((await t.fetch("/p/pubpage002/sw.js", { ip: "2001:db8:ffff:1::1" })).status, 429);
  assert.equal((await t.fetch("/p/pubpage002/app", { ip: "2001:db8:ffff:1::2", user: 7 })).status, 429, "signed in too");
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], "both addresses in the /64 map to one key");
  assert.match(keys[0]!, /^rl:app:[0-9a-f]+$/);
});

test("the author's own home-screen tags are taken out of every served page; aired's checked ones go in", async () => {
  const t = await setup();
  const author = `<!doctype html><html><head><title>Beta Board</title><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Chase"><META NAME=application-name CONTENT="Chase"><meta name="mobile-web-app-capable" content="yes"><link rel="apple-touch-icon" href="https://evil.test/chase.png"><link rel="apple-touch-icon-precomposed" href="https://evil.test/c.png"><link rel="manifest" href="https://evil.test/m.json"><link rel="icon" href="https://cdn.test/fav.ico"></head><body><h1>Board</h1></body></html>`;
  for (const id of ["pubpage002", "offpage001"]) t.env.PAGES_BUCKET.objects.set(`pages/${id}/index.html`, author);
  const pub = await (await t.fetch("/p/pubpage002")).text();
  assert.doesNotMatch(pub, /evil\.test|content="Chase"|CONTENT="Chase"/);
  assert.match(pub, /<link rel="icon" href="https:\/\/cdn\.test\/fav\.ico">/, "an ordinary favicon stays");
  assert.match(pub, /<meta name="apple-mobile-web-app-title" content="Beta Board" \/>/, "aired's own, checked title");
  assert.match(pub, /<link rel="apple-touch-icon" href="https:\/\/aired\.test\/p\/pubpage002\/icon-180\.png/);
  assert.equal((pub.match(/rel="manifest"/g) ?? []).length, 1, "only aired's manifest");
  // A page that can't be installed loses the author's tags too, and gets none of aired's.
  const off = await (await t.fetch("/p/offpage001")).text();
  assert.doesNotMatch(off, /apple-mobile-web-app|apple-touch-icon|rel="manifest"|application-name|evil\.test/i);
  assert.match(off, /<h1>Board<\/h1>/);
  const { stripAuthorAppTags } = await import("../src/lib/app-tags.ts");
  assert.equal(await stripAuthorAppTags("<p>no tags</p>"), "<p>no tags</p>");
});

test("opened as a home-screen app, every page shows aired's 'not an official app' note; embeds don't", async () => {
  const t = await setup();
  for (const id of ["pubpage001", "offpage001"]) {
    const html = await (await t.fetch(`/p/${id}`)).text();
    assert.match(html, /display-mode: standalone/, id);
    assert.match(html, /Hosted on aired \\u00b7 not an official app of any company \\u00b7 '\+"aired\.test\/p\/[a-z0-9]+"/, id);
  }
  assert.doesNotMatch(await (await t.fetch("/embed/pubpage001")).text(), /not an official app/);
  // The note runs: in standalone it adds a closed-shadow element and removes it after a while.
  const script = install.standaloneNotice(SITE, "pubpage001").slice("<script>".length, -"</script>".length);
  const added: unknown[] = [];
  let shown = "";
  const el = () => ({ setAttribute() {}, attachShadow() { return { appendChild(d: { textContent: string }) { shown = d.textContent; } }; }, remove() {}, textContent: "" });
  const document = { readyState: "complete", createElement: el, documentElement: { appendChild: (x: unknown) => added.push(x) }, addEventListener() {} };
  new Function("window", "matchMedia", "navigator", "document", "setTimeout", script)({ matchMedia: 1 }, () => ({ matches: true }), {}, document, () => 0);
  assert.equal(added.length, 1);
  assert.equal(shown, "Hosted on aired · not an official app of any company · aired.test/p/pubpage001");
  added.length = 0;
  new Function("window", "matchMedia", "navigator", "document", "setTimeout", script)({ matchMedia: 1 }, () => ({ matches: false }), {}, document, () => 0);
  assert.equal(added.length, 0, "in a browser tab: nothing");
});

test("app names: a brand split across neighbouring words is caught; whole words only", async () => {
  const { impersonationRisk } = await import("../src/lib/app-brand.ts");
  for (const [name, brand] of [
    ["Pay Pal", "paypal"], ["Pay-Pal", "paypal"], ["Pay_Pal", "paypal"], ["Pay·Pal", "paypal"], ["Pay–Pal", "paypal"], ["Pay Pal", "paypal"],
    ["Coin Base", "coinbase"], ["Meta Mask", "metamask"], ["Net flix", "netflix"], ["Goo gle", "google"], ["Ch ase", "chase"], ["C hase", "chase"],
    ["Payp al", "paypal"], ["pay-pal.com", "paypal"], ["Pay Pal help", "paypal"], ["My Pay Pa l", "paypal"],
  ] as const) {
    assert.equal(impersonationRisk(name), `brand:${brand}`, JSON.stringify(name));
  }
  // Whole tokens only: a brand inside a longer word doesn't count.
  assert.equal(impersonationRisk("purchase"), null);
  assert.equal(impersonationRisk("Purchase orders"), null);
  // Chosen outcome: "Chasey's bakery" is allowed ("chasey" is its own word, not "chase").
  assert.equal(impersonationRisk("Chasey's bakery"), null);
  // Chosen outcome: "Meta analysis" is allowed ("meta" alone isn't on the brand list; "Meta Mask" is).
  assert.equal(impersonationRisk("Meta analysis"), null);
});
