import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// Embeds: /embed/:id, GET /api/oembed and the allow_embed setting, on the
// real viewer and API routes over fake bindings (D1 is real SQLite).
const { Hono } = await import("hono");
const { viewer } = await import("../src/routes/viewer.ts");
const { api } = await import("../src/routes/api.ts");
const { oembed } = await import("../src/routes/oembed.ts");
const { insertPageRow, rowFromMetadata, getPageRow } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, parseMetadata, hashToken } = await import("@aired/core");
const { buildContent, sidecarKey } = await import("../src/lib/page-content.ts");
const { parseOptions, settingsChange, changedSettings, pageDetails } = await import("../src/lib/page-options.ts");
const {
  embedRefusal, embedSize, embedUrlFor, iframeSnippet, markdownSnippet, oembedResponse, oembedTarget, sizeParam,
} = await import("../src/lib/embed.ts");

const NOW = Date.now();
const DAY = 86_400_000;
const TOKEN = "tok_page_update_secret";
const SITE = "https://aired.test";

// --- Rules ------------------------------------------------------------------

const PUBLIC = { pin: null, access: null, reads: null, permanent: true, expiresAt: null } as const;

test("only a page anyone may open, for as long as it lives, can be embedded", () => {
  assert.equal(embedRefusal(PUBLIC, NOW), null);
  assert.equal(embedRefusal({ ...PUBLIC, allowEmbed: true }, NOW), null);
  assert.equal(embedRefusal({ ...PUBLIC, permanent: false, expiresAt: new Date(NOW + DAY).toISOString() }, NOW), null, "a live page with an expiry");
  assert.equal(embedRefusal({ ...PUBLIC, pin: "pbkdf2$x" }, NOW), "pin");
  assert.equal(embedRefusal({ ...PUBLIC, access: "people" }, NOW), "people");
  assert.equal(embedRefusal({ ...PUBLIC, reads: 5 }, NOW), "view_limit");
  assert.equal(embedRefusal({ ...PUBLIC, allowEmbed: false }, NOW), "off");
  assert.equal(embedRefusal({ ...PUBLIC, permanent: false, expiresAt: new Date(NOW - 1).toISOString() }, NOW), "expired");
  assert.equal(embedRefusal({ ...PUBLIC, permanent: false, expiresAt: "not a date" }, NOW), "expired", "unreadable expiry fails closed");
  assert.equal(embedUrlFor(SITE, "abc", PUBLIC, NOW), `${SITE}/embed/abc`);
  assert.equal(embedUrlFor(SITE, "abc", { ...PUBLIC, pin: "x" }, NOW), null);
});

test("oEmbed only answers for this site's page links", () => {
  for (const ok of [`${SITE}/p/abc123`, `${SITE}/p/abc123/`, `${SITE}/p/abc123?x=1#/3`, `${SITE}/embed/abc123`, "https://www.aired.test/p/abc123", "http://aired.test/p/abc123", " https://AIRED.test/p/abc123 "]) {
    assert.equal(oembedTarget(ok, SITE), "abc123", ok);
  }
  for (const bad of [
    "https://evil.test/p/abc123", "https://aired.test.evil.com/p/abc123", "https://evil.com/?u=https://aired.test/p/abc123",
    "https://aired.test/abc123", "https://aired.test/p/", "https://aired.test/p/abc/def", "https://aired.test/dashboard",
    "https://aired.test/p/a%2Fb", "https://aired.test/p/<x>", "javascript:alert(1)//aired.test/p/abc", "ftp://aired.test/p/abc",
    "https://user:pw@aired.test/p/abc", "https://aired.test:8443/p/abc", "not a url", "", `${SITE}/p/${"a".repeat(65)}`,
  ]) {
    assert.equal(oembedTarget(bad, SITE), null, bad);
  }
  assert.equal(oembedTarget("http://localhost:8787/p/abc", "http://localhost:8787"), "abc", "a dev server's own links");
  assert.equal(sizeParam("640"), 640);
  for (const bad of [undefined, "", "0", "-5", "12.5", "abc", "999999"]) assert.equal(sizeParam(bad), undefined, String(bad));
});

test("frame sizes: a deck keeps 16:9 within maxwidth and maxheight; a page just shrinks", () => {
  assert.deepEqual(embedSize("deck"), { width: 960, height: 540 });
  assert.deepEqual(embedSize("page"), { width: 800, height: 600 });
  assert.deepEqual(embedSize("doc"), { width: 800, height: 600 });
  assert.deepEqual(embedSize("deck", { width: 640 }), { width: 640, height: 360 });
  assert.deepEqual(embedSize("deck", { height: 270 }), { width: 480, height: 270 });
  assert.deepEqual(embedSize("page", { width: 500, height: 400 }), { width: 500, height: 400 });
  assert.deepEqual(embedSize("page", { width: 2000 }), { width: 800, height: 600 }, "never bigger than the default");
  assert.deepEqual(embedSize("page", { width: 10 }), { width: 200, height: 600 }, "a floor, so it stays usable");
});

test("the oEmbed answer is a rich iframe of /embed/<id> with the preview image", () => {
  const o = oembedResponse({ origin: SITE, id: "abc", title: `Q4 "plan" <b>`, kind: "deck", maxwidth: 640, imageVersion: "v1" });
  assert.equal(o.version, "1.0");
  assert.equal(o.type, "rich");
  assert.equal(o.provider_name, "aired");
  assert.equal(o.provider_url, SITE);
  assert.equal(o.width, 640);
  assert.equal(o.height, 360);
  assert.equal(o.title, `Q4 "plan" <b>`);
  assert.equal(o.thumbnail_url, `${SITE}/og/abc?v=v1`);
  assert.equal(o.thumbnail_width, 1200);
  assert.equal(o.thumbnail_height, 630);
  assert.ok(o.cache_age > 0);
  assert.match(o.html, /^<iframe src="https:\/\/aired\.test\/embed\/abc" /);
  assert.match(o.html, /width="640" height="360"/);
  assert.match(o.html, /title="Q4 &quot;plan&quot; &lt;b&gt;"/, "the title is escaped in the html");
  assert.match(o.html, /allowfullscreen/);
  assert.match(o.html, /referrerpolicy="strict-origin-when-cross-origin"/);
  assert.equal(oembedResponse({ origin: SITE, id: "abc", title: null, kind: "page" }).title, "aired page");
});

test("snippets: an iframe that fits a phone, and a linked image for READMEs", () => {
  const deck = iframeSnippet(SITE, "abc", "Deck", "deck");
  assert.match(deck, /width:100%;max-width:960px;height:auto;aspect-ratio:16\/9/);
  assert.match(iframeSnippet(SITE, "abc", "Doc", "doc"), /width:100%;max-width:800px;height:600px/);
  assert.equal(markdownSnippet(SITE, "abc", "Q4 [draft]"), `[![Q4 draft](${SITE}/og/abc)](${SITE}/p/abc)`);
  assert.equal(markdownSnippet(SITE, "abc", "  "), `[![aired page](${SITE}/og/abc)](${SITE}/p/abc)`);
});

test("allow_embed: a page option like allow_pdf, true or false only", () => {
  const on = parseOptions({ allow_embed: false });
  assert.ok(on.ok);
  assert.deepEqual(on.ok && on.change, { allowEmbed: false });
  assert.deepEqual(on.ok && settingsChange(on.change, null, NOW), { allowEmbed: false });
  assert.deepEqual(on.ok && changedSettings(on.change), ["allow_embed"]);
  assert.equal(parseOptions({ allow_embed: "no" }).ok, false);
  assert.match((parseOptions({ allow_embed: 1 }) as { error: string }).error, /allow_embed must be true or false/);
  assert.match((parseOptions({ nope: 1 }) as { error: string }).error, /allow_embed/);
});

test("pages from before the setting can be embedded; the row and KV record carry it", async () => {
  // A KV record written before allow_embed existed has no field: on.
  const old = parseMetadata(JSON.stringify({ id: "a", size: 1, tokenHash: "h", readCount: 0, permanent: true, createdAt: new Date(NOW).toISOString() }))!;
  assert.equal(old.allowEmbed, true);
  assert.equal(parseMetadata(JSON.stringify({ ...old, allowEmbed: false }))!.allowEmbed, false);
  const { db, raw } = fakeD1();
  await insertPageRow(db, rowFromMetadata(old, null, NOW));
  assert.equal((await getPageRow(db, "a"))!.allowEmbed, true);
  raw.exec("UPDATE pages SET allow_embed = 0 WHERE id = 'a'");
  assert.equal((await getPageRow(db, "a"))!.allowEmbed, false);
  // The column defaults to on for rows the migration finds.
  raw.exec("INSERT INTO pages (id, size, token_hash, permanent, created_at, updated_at) VALUES ('b', 1, 'h', 1, 0, 0)");
  assert.equal((await getPageRow(db, "b"))!.allowEmbed, true);
});

test("details tell the owner whether a page can be embedded, and its embed link", () => {
  const row = { id: "abc", title: "T", size: 1, pin: null, reads: null, permanent: true, createdAt: NOW, expiresAt: null, project: null, access: null, allowPdf: false, allowEmbed: true };
  const d = pageDetails(row, 0, SITE);
  assert.equal(d.allowEmbed, true);
  assert.equal(d.embedUrl, `${SITE}/embed/abc`);
  assert.equal(d.embedBlocked, null);
  const pinned = pageDetails({ ...row, pin: "x" }, 0, SITE);
  assert.equal(pinned.embedUrl, null);
  assert.equal(pinned.embedBlocked, "it needs a PIN");
  const off = pageDetails({ ...row, allowEmbed: false }, 0, SITE);
  assert.equal(off.allowEmbed, false);
  assert.equal(off.embedUrl, null);
  assert.equal(off.embedBlocked, "embedding is turned off for it");
});

// --- Routes ---------------------------------------------------------------------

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

const PAGE_HTML = `<!doctype html><html><head><title>Launch plan</title></head><body><h1>Secret numbers</h1></body></html>`;
const DECK_MD = `---\ntype: deck\ntitle: Pitch\n---\n# Slide one\n\n---\n\n# Slide two\n`;

async function setup() {
  const { db, raw } = fakeD1();
  const r2 = fakeR2();
  const kv = new Map<string, string>();
  const tokenHash = await hashToken(TOKEN);
  const add = async (id: string, ownerId: number | null, extra: Record<string, unknown> = {}, html = PAGE_HTML) => {
    const meta = {
      id, title: "Launch plan", size: html.length, tokenHash, pin: null, reads: null, readCount: 0, permanent: true,
      createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId, project: null, ...extra,
    };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, html);
  };
  await add("pub", 7);
  await add("anon", null);
  await add("pro", 8);
  await add("pinned", 7, { pin: "1234" });
  await add("people", 7, { access: "people" });
  await add("limited", 7, { reads: 3 });
  await add("off", 7, { allowEmbed: false });
  await add("soon", 7, { permanent: false, expiresAt: new Date(NOW + DAY).toISOString() });
  const deck = buildContent({ markdown: DECK_MD });
  await add("deck", 7, { title: "Pitch" }, deck.html);
  await r2.put(sidecarKey("deck"), JSON.stringify(deck.sidecar));
  // Expired a moment ago: KV still has it, the viewer treats it as gone.
  await add("expired", 7, { permanent: false, expiresAt: new Date(NOW - 1000).toISOString() });
  // Owner 8 is on Pro (lib/entitlements.ts reads this projection).
  kv.set("ent:8", JSON.stringify({ status: "active", currentPeriodEnd: new Date(NOW + 30 * DAY).toISOString() }));

  const points: Array<{ blobs: string[] }> = [];
  const env = {
    DB: db, PAGES_BUCKET: r2, PAGES_KV: fakeKv(kv), SESSION_SECRET: "test-session-secret-0123456789abcdef", SITE_ORIGIN: SITE, BILLING_ENABLED: "1",
    VIEWS: { writeDataPoint(p: { blobs: string[] }) { points.push(p); } },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const uid = c.req.header("X-Test-User");
    c.set("user" as never, (uid ? { id: Number(uid), login: `u${uid}`, email: null, name: null } : null) as never);
    c.set("via" as never, (uid ? "key" : null) as never);
    await next();
  });
  app.route("/api", oembed);
  app.route("/api", api);
  app.route("/", viewer);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} };
  let ipN = 0;
  const fetch = async (path: string, init: RequestInit & { user?: number } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", `198.51.100.${++ipN % 250}`);
    headers.set("X-Aired-Request", "1");
    if (init.user !== undefined) headers.set("X-Test-User", String(init.user));
    const res = await app.fetch(new Request(`${SITE}${path}`, { ...init, headers }), env as never, ctx as never);
    while (pending.length) await pending.shift();
    return res;
  };
  const views = (id: string) => (raw.prepare("SELECT count FROM page_views WHERE page_id = ?").get(id) as { count: number } | undefined)?.count ?? 0;
  return { db, raw, kv, env, fetch, views, points };
}

test("/embed/<id> may be framed by any site; /p/<id> still may not", async () => {
  const t = await setup();
  const embed = await t.fetch("/embed/pub");
  assert.equal(embed.status, 200);
  const csp = embed.headers.get("Content-Security-Policy") ?? "";
  assert.match(csp, /frame-ancestors \*/);
  assert.doesNotMatch(csp, /frame-ancestors 'none'/);
  assert.match(csp, /sandbox allow-scripts/, "the page runs in the same sandbox");
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(embed.headers.get("X-Frame-Options"), null);
  assert.match(embed.headers.get("X-Robots-Tag") ?? "", /noindex/, "search engines index the page, not its frame");
  const html = await embed.text();
  assert.match(html, /Secret numbers/);
  assert.match(html, /<link rel="canonical" href="https:\/\/aired\.test\/p\/pub" \/>/);

  const page = await t.fetch("/p/pub");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");
});

test("an embed shows a small Made with aired link on Free and nothing on Pro; never the page badge or PDF button", async () => {
  const t = await setup();
  for (const id of ["pub", "anon"]) {
    const html = await (await t.fetch(`/embed/${id}`)).text();
    assert.match(html, /id="__aired-embed"/, id);
    assert.match(html, /Made with <b>aired<\/b>/, id);
    assert.match(html, /href="https:\/\/aired\.test\/\?ref=embed" target="_blank"/, id);
    assert.doesNotMatch(html, /id="__aired-bar"/, id);
    assert.doesNotMatch(html, /__aired-pdf/, id);
  }
  const pro = await (await t.fetch("/embed/pro")).text();
  assert.match(pro, /Secret numbers/);
  assert.doesNotMatch(pro, /id="__aired-embed"|id="__aired-bar"|Made with/);
  // The page itself still has its badge.
  assert.match(await (await t.fetch("/p/pub")).text(), /id="__aired-bar"/);
});

test("PIN, named-people, view-limited, switched-off and expired pages are never shown in a frame", async () => {
  const t = await setup();
  for (const id of ["pinned", "people", "limited", "off"]) {
    const res = await t.fetch(`/embed/${id}`);
    assert.equal(res.status, 403, id);
    const html = await res.text();
    assert.match(html, /This page can.t be shown here/, id);
    assert.match(html, new RegExp(`href="https://aired\\.test/p/${id}" target="_blank"`), id);
    assert.doesNotMatch(html, /Secret numbers|Launch plan|PIN Required|Enter PIN|private/i, `${id}: nothing about the page, no gate`);
    assert.match(res.headers.get("Content-Security-Policy") ?? "", /frame-ancestors \*/, `${id}: the card itself can be framed`);
    assert.match(res.headers.get("Content-Security-Policy") ?? "", /default-src 'none'/);
    assert.equal(res.headers.get("X-Frame-Options"), null);
    assert.equal(t.views(id), 0, `${id}: no view counted`);
  }
  for (const id of ["expired", "missing"]) {
    const res = await t.fetch(`/embed/${id}`);
    assert.equal(res.status, 404, id);
    assert.match(await res.text(), /This page isn.t available/, id);
    assert.match(res.headers.get("Content-Security-Policy") ?? "", /frame-ancestors \*/);
  }
  // A page that expires later is fine until then.
  assert.equal((await t.fetch("/embed/soon")).status, 200);
});

test("an embed counts as a view, and the owner sees which site it's on", async () => {
  const t = await setup();
  const before = t.points.length;
  await t.fetch("/embed/pub", { headers: { Referer: "https://www.notion.so/team/Roadmap-123" } });
  assert.equal(t.views("pub"), 1);
  const point = t.points.slice(before).at(-1)!;
  assert.equal(point.blobs[0], "pub");
  assert.equal(point.blobs[3], "notion.so", "the referrer's host, nothing else of the URL");
  await t.fetch("/p/pub");
  assert.equal(t.views("pub"), 2, "embeds and the page count the same views");
});

test("a deck embeds with its slide controls", async () => {
  const t = await setup();
  const html = await (await t.fetch("/embed/deck")).text();
  assert.match(html, /aired-deck/);
  assert.match(html, /Slide one/);
});

test("/p/<id> advertises oEmbed only when the page can be embedded", async () => {
  const t = await setup();
  const html = await (await t.fetch("/p/pub")).text();
  assert.match(html, /<link rel="alternate" type="application\/json\+oembed" href="https:\/\/aired\.test\/api\/oembed\?url=https%3A%2F%2Faired\.test%2Fp%2Fpub&amp;format=json"/);
  assert.doesNotMatch(await (await t.fetch("/p/off")).text(), /json\+oembed/);
  assert.doesNotMatch(await (await t.fetch("/p/limited")).text(), /json\+oembed/);
});

test("GET /api/oembed: JSON for an embeddable page, the API's error shape for everything else", async () => {
  const t = await setup();
  const q = (url: string, extra = "") => t.fetch(`/api/oembed?url=${encodeURIComponent(url)}${extra}`);
  const ok = await q(`${SITE}/p/pub`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("Content-Type") ?? "", /application\/json/);
  assert.match(ok.headers.get("Cache-Control") ?? "", /max-age=\d+/);
  const body = (await ok.json()) as Record<string, any>;
  assert.equal(body.type, "rich");
  assert.equal(body.version, "1.0");
  assert.equal(body.title, "Launch plan");
  assert.equal(body.width, 800);
  assert.equal(body.height, 600);
  assert.match(body.html, /src="https:\/\/aired\.test\/embed\/pub"/);
  assert.match(body.thumbnail_url, /^https:\/\/aired\.test\/og\/pub/);
  assert.equal(t.views("pub"), 0, "asking about a page isn't a view");

  const deck = (await (await q(`${SITE}/p/deck`, "&maxwidth=480&format=json")).json()) as Record<string, any>;
  assert.deepEqual([deck.width, deck.height], [480, 270]);
  assert.equal(deck.title, "Pitch");

  const err = async (res: Response, status: number, code: string) => {
    assert.equal(res.status, status, code);
    const b = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(b.error.code, code);
    assert.equal(typeof b.error.message, "string");
  };
  await err(await t.fetch("/api/oembed"), 400, "invalid_input");
  await err(await q("https://evil.test/p/pub"), 404, "not_found");
  await err(await q(`${SITE}/p/missing`), 404, "not_found");
  await err(await q(`${SITE}/p/expired`), 404, "not_found");
  await err(await q(`${SITE}/p/pub`, "&format=xml"), 501, "format_not_supported");
  for (const id of ["pinned", "people", "limited", "off"]) {
    const res = await q(`${SITE}/p/${id}`);
    assert.equal(res.status, 401, id);
    const b = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(b.error.code, "not_embeddable");
    assert.doesNotMatch(JSON.stringify(b), /Launch plan/, "no title for a page that isn't public");
  }
});

test("/oembed is a short alias for /api/oembed", async () => {
  const t = await setup();
  const res = await t.fetch(`/oembed?url=${encodeURIComponent(`${SITE}/p/pub`)}&format=json`);
  assert.equal(res.status, 308);
  assert.equal(res.headers.get("Location"), `/api/oembed?url=${encodeURIComponent(`${SITE}/p/pub`)}&format=json`);
});

test("the owner turns embedding off and on with PATCH; details and the embed follow", async () => {
  const t = await setup();
  const patch = (body: unknown) => t.fetch("/api/pages/pub", { method: "PATCH", user: 7, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  const off = await patch({ allow_embed: false });
  assert.equal(off.status, 200);
  const b = (await off.json()) as Record<string, any>;
  assert.equal(b.allowEmbed, false);
  assert.equal(b.embedUrl, null);
  assert.deepEqual(b.changed, ["allow_embed"]);
  assert.equal((await getPageRow(t.db, "pub"))!.allowEmbed, false);
  assert.equal(parseMetadata(t.kv.get("page:pub")!)!.allowEmbed, false);
  assert.equal((await t.fetch("/embed/pub")).status, 403);

  assert.equal((await patch({ allow_embed: true })).status, 200);
  assert.equal((await t.fetch("/embed/pub")).status, 200);
  const details = (await (await t.fetch("/api/pages/pub/details", { user: 7 })).json()) as Record<string, any>;
  assert.equal(details.allowEmbed, true);
  assert.equal(details.embedUrl, `${SITE}/embed/pub`);
  // Someone else can't change it.
  assert.equal((await t.fetch("/api/pages/pub", { method: "PATCH", user: 9, body: JSON.stringify({ allow_embed: false }), headers: { "Content-Type": "application/json" } })).status, 403);
});

// --- Publish answers and the MCP shapes ----------------------------------------

test("a publish answers embed_url for a public page, and none behind a PIN or view limit", async () => {
  const { setupApi } = await import("./helpers/api-app.ts");
  const s = setupApi();
  const pub = (await (await s.post("/api/publish", { html: "<h1>Hi</h1>" })).json()) as Record<string, any>;
  assert.equal(pub.embed_url, `https://aired.sh/embed/${pub.id}`);
  const pinned = (await (await s.post("/api/publish", { html: "<h1>Hi</h1>", pin: "4821" })).json()) as Record<string, any>;
  assert.equal(pinned.embed_url, undefined);
  const limited = (await (await s.post("/api/publish", { html: "<h1>Hi</h1>", reads: 5 })).json()) as Record<string, any>;
  assert.equal(limited.embed_url, undefined);
});

test("MCP: get_page and publish carry embed_url; set_options takes allow_embed", async () => {
  const { pageOut, publishOut, patchBody, changesPageSettings, pageText } = await import("../src/lib/mcp-shapes.ts");
  const p = pageOut({ id: "abc", url: `${SITE}/p/abc`, allowEmbed: true, embedUrl: `${SITE}/embed/abc` }, SITE);
  assert.equal(p.allow_embed, true);
  assert.equal(p.embed_url, `${SITE}/embed/abc`);
  assert.match(pageText(p, "Page:"), /Embed: <iframe src="https:\/\/aired\.test\/embed\/abc">/);
  const off = pageOut({ id: "abc", allowEmbed: false, embedUrl: null }, SITE);
  assert.equal(off.embed_url, null);
  assert.match(pageText(off, "Page:"), /Embed: not now \(allow_embed is off\)/);
  assert.equal("embed_url" in pageOut({ id: "abc" }, SITE), false, "older answers without the field");
  assert.equal(publishOut({ id: "abc", url: "u", embed_url: `${SITE}/embed/abc` }, { updated: false, owner: null }).embed_url, `${SITE}/embed/abc`);
  assert.equal("embed_url" in publishOut({ id: "abc", url: "u" }, { updated: false, owner: null }), false);
  assert.deepEqual(patchBody({ allow_embed: false }), { allow_embed: false });
  assert.equal(changesPageSettings({ allow_embed: false }), true);
});

test("the docs and skill references cover embeds", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
  const docs = read("../../web/docs.html");
  for (const want of ['id="embed"', "/embed/:id", "/api/oembed", "allow_embed", "aired embed", "not_embeddable", "Made with aired"]) assert.ok(docs.includes(want), `docs.html misses ${want}`);
  const cli = read("../../cli/skills/aired/references/cli.md");
  for (const want of ["aired embed", "--no-allow-embed", "--markdown"]) assert.ok(cli.includes(want), `cli.md misses ${want}`);
  const mcp = read("../../cli/skills/aired/references/mcp.md");
  for (const want of ["embed_url", "allow_embed"]) assert.ok(mcp.includes(want), `mcp.md misses ${want}`);
});

test("in a short frame a deck's controls sit at the bottom and the badge moves to the top", async () => {
  const t = await setup();
  const html = await (await t.fetch("/embed/deck")).text();
  assert.match(html, /@media \(max-width:640px\)\{html\.aired-deck \.aired-deck-ui\{bottom:8px\}/);
  assert.match(html, /html\.aired-deck #__aired-embed\{top:8px;bottom:auto\}/);
});
