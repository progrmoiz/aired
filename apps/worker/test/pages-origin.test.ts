import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";

// Pages on their own domain (lib/pages-origin.ts, routes/host-dispatch.ts):
// off until PAGES_ORIGIN is set; then aired.sh page links redirect there, and
// that origin serves only page routes, without aired's credentials.
const { setupApi } = await import("./helpers/api-app.ts");
const po = await import("../src/lib/pages-origin.ts");
const { dispatch } = await import("../src/routes/host-dispatch.ts");
const { checkHostname } = await import("../src/lib/custom-domains.ts");

const SITE = "https://aired.sh";
const ON = { SITE_ORIGIN: SITE, PAGES_ORIGIN: "https://aired.page" };

test("off unless PAGES_ORIGIN is a bare https origin on another host", () => {
  assert.equal(po.pagesOriginConfig({}), null);
  assert.equal(po.pagesOriginConfig({ PAGES_ORIGIN: "" }), null);
  for (const bad of ["aired.page", "http://aired.page", "https://aired.page/p", "https://aired.page?x=1", "https://u:p@aired.page", "https://aired.sh", "ftp://aired.page", "not a url"]) {
    assert.equal(po.pagesOriginConfig({ SITE_ORIGIN: SITE, PAGES_ORIGIN: bad }), null, bad);
  }
  assert.deepEqual(po.pagesOriginConfig(ON), { origin: "https://aired.page", host: "aired.page" });
  assert.deepEqual(po.pagesOriginConfig({ ...ON, PAGES_ORIGIN: "https://AIRED.page/" }), { origin: "https://aired.page", host: "aired.page" });
  assert.deepEqual(po.pagesOriginConfig({ SITE_ORIGIN: "http://localhost:8787", PAGES_ORIGIN: "http://127.0.0.1:8788" })?.host, "127.0.0.1:8788", "local dev");
  // Never the site, under it or over it, or under aired.sh: pages must not share a site with the dashboard.
  for (const [site, pages] of [
    [SITE, "https://pages.aired.sh"], [SITE, "https://x.y.aired.sh"], ["https://app.example.com", "https://example.com"],
    ["https://example.com", "https://pages.example.com"], ["http://localhost:8787", "http://pages.localhost:8787"], ["https://staging.example.org", "https://aired.sh"],
  ] as const) {
    assert.equal(po.pagesOriginConfig({ SITE_ORIGIN: site, PAGES_ORIGIN: pages }), null, `${site} / ${pages}`);
  }
  assert.equal(po.pageBase({}, SITE), SITE);
  assert.equal(po.pageBase(ON, SITE), "https://aired.page");
});

/** Dispatch a request; returns the response and the request the site's app saw, if any. */
async function send(url: string, init: RequestInit = {}, env: Record<string, unknown> = ON) {
  let seen: Request | null = null;
  const res = await dispatch(new Request(url, init), env as never, {} as never, (r) => {
    seen = r;
    return new Response("app", { status: 200 });
  });
  return { res, seen: seen as Request | null };
}

test("off: every request reaches the site's app as it is", async () => {
  for (const path of ["/p/abc123", "/embed/abc123", "/dashboard", "/api/me"]) {
    const { res, seen } = await send(`${SITE}${path}`, {}, { SITE_ORIGIN: SITE });
    assert.equal(res.status, 200, path);
    assert.equal(new URL(seen!.url).pathname, path);
  }
});

test("on: aired.sh page links redirect to the pages origin, path and query kept; everything else stays", async () => {
  for (const [path, want] of [
    ["/p/abc123", "https://aired.page/p/abc123"],
    ["/p/abc123?r=Xk3pQ9aB2cDe", "https://aired.page/p/abc123?r=Xk3pQ9aB2cDe"],
    ["/embed/abc123", "https://aired.page/embed/abc123"],
  ] as const) {
    const { res, seen } = await send(`${SITE}${path}`);
    // A 302 nothing caches while the move can still be undone, so turning it off can't loop.
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("Location"), want, path);
    assert.equal(seen, null);
  }
  // Once final: a cacheable 301.
  const final = await send(`${SITE}/p/abc123`, {}, { ...ON, PAGES_REDIRECT_PERMANENT: "1" });
  assert.equal(final.res.status, 301);
  assert.match(final.res.headers.get("Cache-Control")!, /max-age/);
  // The owner's views, downloads, gates of open tabs and the rest of the site stay on aired.sh.
  for (const path of ["/p/abc123/presenter", "/p/abc123/pdf", "/p/abc123/as-me", "/dashboard", "/api/me", "/", "/docs"]) {
    const { res } = await send(`${SITE}${path}`);
    assert.equal(res.status, 200, path);
  }
  assert.equal((await send(`${SITE}/p/abc123/verify-pin`, { method: "POST", body: "{}" })).res.status, 200, "a POST is never redirected");
});

test("on: the pages origin serves page routes only, without aired's session, CLI header, API key or admin token", async () => {
  const headers = {
    Cookie: "aired_session=eyJ.forged; pin_abc123=grant; aired_workos_sid=x; aired_v=viewer; aired_oauth_state=s",
    Authorization: "Bearer aired_sk_x",
    "aired-Session": "jwt",
    "X-Admin-Token": "a".repeat(40),
  };
  const { res, seen } = await send("https://aired.page/p/abc123", { headers });
  assert.equal(res.status, 200);
  assert.equal(seen!.headers.get("Cookie"), "pin_abc123=grant; aired_v=viewer", "the page's own cookies stay");
  for (const h of ["Authorization", "aired-Session", "X-Admin-Token"]) assert.equal(seen!.headers.get(h), null, h);

  for (const path of ["/p/abc123/", "/embed/abc123", "/p/abc123/app", "/p/abc123/manifest.webmanifest", "/p/abc123/sw.js", "/p/abc123/icon-192.png", "/p/abc123/pdf", "/p/abc123/source/data.csv"]) {
    assert.equal((await send(`https://aired.page${path}`)).res.status, 200, path);
  }
  // The gates' POSTs, with their body.
  const pin = await send("https://aired.page/p/abc123/verify-pin", { method: "POST", body: '{"pin":"1234"}', headers: { "Content-Type": "application/json" } });
  assert.equal(pin.res.status, 200);
  assert.equal(await pin.seen!.text(), '{"pin":"1234"}');
  assert.equal((await send("https://aired.page/p/abc123/access/send", { method: "POST", body: "{}" })).res.status, 200);
});

test("on: anything else on the pages origin goes to the same path on aired.sh, never another host", async () => {
  for (const [path, want] of [
    ["/", `${SITE}/`],
    ["/dashboard", `${SITE}/dashboard`],
    ["/api/me", `${SITE}/api/me`],
    ["/auth/login?return=/dashboard", `${SITE}/auth/login?return=/dashboard`],
    ["/p/abc123/presenter", `${SITE}/p/abc123/presenter`],
    ["/p/abc123/as-me", `${SITE}/p/abc123/as-me`],
    ["//evil.com/x", `${SITE}/evil.com/x`],
  ] as const) {
    const { res, seen } = await send(`https://aired.page${path}`);
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("Location"), want, path);
    assert.ok(res.headers.get("Location")!.startsWith(`${SITE}/`), path);
    assert.equal(seen, null, path);
  }
  for (const [method, path] of [["POST", "/api/publish"], ["DELETE", "/api/pages/abc123"], ["POST", "/auth/logout"], ["PUT", "/p/abc123"]] as const) {
    const { res, seen } = await send(`https://aired.page${path}`, { method, body: "{}" });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(seen, null);
  }
});

test("the pages origin and aired.page are never anyone's custom domain", async () => {
  assert.equal((await checkHostname("share.aired.page", "aired.sh")).ok, false);
  assert.equal((await checkHostname("x.pages.example.org", "aired.sh", ["pages.example.org"])).ok, false);
  assert.equal((await checkHostname("share.yourco.com", "aired.sh", ["pages.example.org"])).ok, true);
});

test("on: the publish answer and page details link to the pages origin; the speaker view stays on aired.sh", async () => {
  const t = setupApi();
  (t.env as Record<string, unknown>).PAGES_ORIGIN = "https://aired.page";
  const res = await t.post("/api/publish", { html: "<h1>Hello</h1>" });
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as { id: string; url: string; update_token: string };
  assert.equal(body.url, `https://aired.page/p/${body.id}`);
  const deck = (await (await t.post("/api/publish", { markdown: "---\ntype: deck\n---\n# One\n\n---\n\n# Two\n" })).json()) as { presenter_url?: string; url: string };
  assert.match(deck.url, /^https:\/\/aired\.page\/p\//);
  assert.match(deck.presenter_url ?? "", /^https:\/\/aired\.sh\/p\/.+\/presenter$/);
  const details = (await (await t.call(`/api/pages/${body.id}/details`, { headers: { "X-Update-Token": body.update_token } })).json()) as { url: string };
  assert.equal(details.url, `https://aired.page/p/${body.id}`);
  // Off: aired.sh as before.
  delete (t.env as Record<string, unknown>).PAGES_ORIGIN;
  const off = (await (await t.post("/api/publish", { html: "<h1>Hi</h1>" })).json()) as { id: string; url: string };
  assert.equal(off.url, `https://aired.sh/p/${off.id}`);
});

test("on: oEmbed knows a pages-origin link is the same page", async () => {
  const t = setupApi();
  (t.env as Record<string, unknown>).PAGES_ORIGIN = "https://aired.page";
  const p = (await (await t.post("/api/publish", { html: "<h1>Hello</h1>", permanent: true })).json()) as { id: string };
  for (const link of [`https://aired.page/p/${p.id}`, `https://aired.sh/p/${p.id}`]) {
    const res = await t.call(`/api/oembed?url=${encodeURIComponent(link)}`);
    assert.equal(res.status, 200, link);
  }
  assert.notEqual((await t.call(`/api/oembed?url=${encodeURIComponent(`https://evil.page/p/${p.id}`)}`)).status, 200);
});

test("off again: aired.page links go back to the same path on aired.sh, so turning it off never breaks a shared link", async () => {
  const { res, seen } = await send("https://aired.page/p/abc123?r=x", {}, { SITE_ORIGIN: SITE });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), `${SITE}/p/abc123?r=x`);
  assert.equal(seen, null);
  assert.equal((await send("https://aired.page//evil.com", {}, { SITE_ORIGIN: SITE })).res.headers.get("Location"), `${SITE}/evil.com`);
});

test("on: each person's own data source page takes its form from the pages origin, and their sign-in callback is sent on there", async () => {
  const { Hono } = await import("hono");
  const { fakeD1 } = await import("./helpers/d1.ts");
  const { fakeKv } = await import("./helpers/api-app.ts");
  const { viewerSources, VIEWER_STATE_PREFIX } = await import("../src/routes/viewer-sources.ts");
  const { sourceConnect } = await import("../src/routes/source-connect.ts");
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user" as never, null as never); c.set("requestId" as never, "t" as never); await next(); });
  app.route("/", sourceConnect);
  app.route("/", viewerSources);
  const env = { ...ON, DB: fakeD1().db, PAGES_KV: fakeKv(), SESSION_SECRET: "s".repeat(40) };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const go = (url: string, init: RequestInit = {}, e: Record<string, unknown> = env) =>
    app.fetch(new Request(url, { ...init, headers: { "CF-Connecting-IP": "203.0.113.9", ...(init.headers ?? {}) } }), e as never, ctx as never);

  // The form: aired's own origins pass the Origin check (then the page lookup decides); anything else, never.
  const form = { method: "POST", body: "nonce=x&action=refresh", headers: { "Content-Type": "application/x-www-form-urlencoded" } };
  for (const origin of ["https://aired.page", SITE]) {
    assert.notEqual((await go("https://aired.page/p/abc123/source/tickets", { ...form, headers: { ...form.headers, Origin: origin } })).status, 403, origin);
  }
  for (const origin of ["null", "https://evil.example", "https://pages.aired.page"]) {
    assert.equal((await go("https://aired.page/p/abc123/source/tickets", { ...form, headers: { ...form.headers, Origin: origin } })).status, 403, origin);
  }

  // A person's sign-in coming back to aired.sh goes on to the pages origin, path and query kept, before its state is used.
  const state = `${VIEWER_STATE_PREFIX}${"a".repeat(43)}`;
  const back = await go(`${SITE}/connect/mcp/callback/ocl_abcdefghijkl?state=${state}&code=xyz`);
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("Location"), `https://aired.page/connect/mcp/callback/ocl_abcdefghijkl?state=${state}&code=xyz`);
  // Arriving on the pages origin it's handled there (no flow in this test: expired), never sent round again.
  assert.notEqual((await go(`https://aired.page/connect/mcp/callback/ocl_abcdefghijkl?state=${state}&code=xyz`)).status, 302);
  // An owner's sign-in, or with the pages origin off: handled on aired.sh as before.
  assert.notEqual((await go(`${SITE}/connect/mcp/callback/ocl_abcdefghijkl?state=${"b".repeat(43)}&code=xyz`)).status, 302);
  assert.notEqual((await go(`${SITE}/connect/mcp/callback/ocl_abcdefghijkl?state=${state}&code=xyz`, {}, { ...env, PAGES_ORIGIN: undefined })).status, 302);
  // And the pages origin lets these through.
  for (const [method, path] of [["GET", "/p/abc123/source/tickets"], ["POST", "/p/abc123/source/tickets"], ["GET", "/connect/mcp/callback/ocl_abcdefghijkl"], ["GET", "/p/abc123/as-me/accept"]] as const) {
    assert.equal(po.pagesHostDecision(new Request(`https://aired.page${path}`, { method, ...(method === "POST" ? { body: "x" } : {}) }), ON).kind, "serve", `${method} ${path}`);
  }
  assert.equal(po.pagesHostDecision(new Request("https://aired.page/connect/mcp/own"), ON).kind, "redirect", "an owner's own-client callback stays on aired.sh");
});

test("the code keeps the credential list in step: lib/cookies.ts's sign-in cookies are all in SITE_COOKIES", async () => {
  const { readFileSync } = await import("node:fs");
  const cookies = readFileSync(new URL("../src/lib/cookies.ts", import.meta.url), "utf8");
  const names = [...cookies.matchAll(/_COOKIE_NAME = '([a-z_]+)'/g)].map((m) => m[1]!);
  assert.ok(names.length >= 3);
  for (const n of names) assert.ok(po.SITE_COOKIES.has(n), `${n} must be stripped on the pages origin`);
  assert.match(readFileSync(new URL("../src/lib/pages-origin.ts", import.meta.url), "utf8"), /KEEP THIS IN STEP/);
});

test("on: a multi-file site's pages and files, its signed grant paths and the gallery heart are served on the pages origin", async () => {
  for (const path of [
    "/p/abc123/assets/app.css", "/p/abc123/about.html", "/p/abc123/docs/", "/p/abc123/~1767225600.r0123456789abv.AAAAAAAAAAAAAAAAAAAAAAAA/about.html",
    "/p/abc123/~1767225600.AAAAAAAAAAAAAAAAAAAAAAAA/assets/app.css", "/embed/abc123/", "/embed/abc123/assets/app.js", "/c/abc123/heart",
  ]) {
    const { res, seen } = await send(`https://aired.page${path}`, { headers: { Cookie: "aired_session=x" } });
    assert.equal(res.status, 200, path);
    assert.equal(seen!.headers.get("Cookie"), null, `${path}: no session`);
  }
  assert.equal((await send("https://aired.page/c/abc123/heart", { method: "POST", body: '{"on":true}' })).res.status, 200);
  // What needs an aired session stays on aired.sh, at any depth.
  for (const path of ["/p/abc123/presenter", "/p/abc123/as-me", "/p/abc123/as-me/other", "/c/abc123/collect"]) {
    const { res, seen } = await send(`https://aired.page${path}`);
    assert.equal(res.status, 302, path);
    assert.equal(seen, null, path);
  }
  assert.equal(po.pagesOriginServes("GET", "/p/abc123/as-me/accept"), true);
  assert.equal(po.pagesOriginServes("DELETE", "/p/abc123/assets/app.css"), false);
  assert.equal(po.pagesOriginServes("POST", "/p/abc123/assets/app.css"), false);
  // The closing tools' lead form and accept window post where the page's cookies are.
  assert.equal(po.pagesOriginServes("POST", "/p/abc123/lead"), true);
  assert.equal(po.pagesOriginServes("POST", "/p/abc123/accept"), true);
});
