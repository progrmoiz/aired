import "./helpers/worker-loader.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi, errorOf } from "./helpers/api-app.ts";
import { fakeD1 } from "./helpers/d1.ts";

// The "Show the aired badge" choice and tagged visits, through the real
// account route and page viewer over fake bindings (D1 is real SQLite).
const { Hono } = await import("hono");
const { viewer } = await import("../src/routes/viewer.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { saveShowBadge } = await import("../src/lib/badge-pref.ts");

const PRO = JSON.stringify({ status: "active", currentPeriodEnd: "2099-12-31T00:00:00.000Z" });
const web = { "X-Test-User": "42", "X-Test-Via": "cookie", "X-Aired-Request": "1" };
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
type Json = Record<string, unknown>;

async function setupViewer() {
  const { db, raw } = fakeD1();
  const kv = new Map<string, string>([["ent:7", PRO]]);
  const r2 = new Map<string, string>();
  const tokenHash = await hashToken("at_update_secret");
  const add = async (id: string, ownerId: number | null, extra: Json = {}) => {
    const meta = { id, title: id, size: 100, tokenHash, pin: null, reads: null, readCount: 0, permanent: true, createdAt: "2026-12-01T00:00:00.000Z", expiresAt: null, ownerId, project: null, ...extra };
    await insertPageRow(db, rowFromMetadata(meta as never, null, Date.now()));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    r2.set(`pages/${id}/index.html`, `<!DOCTYPE html><html><head><title>${id}</title></head><body><h1>Hi</h1></body></html>`);
  };
  const env = {
    DB: db, BILLING_ENABLED: "1", SESSION_SECRET: "test-session-secret-0123456789abcdef", SITE_ORIGIN: "https://aired.test", VIEWS: { writeDataPoint() {} },
    PAGES_KV: { async get(k: string, o?: unknown) { const v = kv.get(k) ?? null; return v !== null && (o as { type?: string })?.type === "json" ? JSON.parse(v) : v; }, async put() {}, async delete() {} },
    PAGES_BUCKET: { async get(k: string) { const v = r2.get(k); return v === undefined ? null : { text: async () => v, body: v, etag: "e1", customMetadata: {} }; } },
  };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user" as never, null as never); c.set("via" as never, null as never); c.set("requestId" as never, "test" as never); await next(); });
  app.route("/", viewer);
  const open = async (path: string, ua = CHROME, extra: Record<string, string> = {}) => {
    const pending: Promise<unknown>[] = [];
    const res = await app.request(`https://aired.test${path}`, { headers: { "User-Agent": ua, "CF-Connecting-IP": "198.51.100.7", ...extra } }, env as never, { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as never);
    const html = await res.text();
    await Promise.all(pending);
    return { status: res.status, html };
  };
  const badgeLink = (html: string) => /href="https:\/\/aired\.test\/\?ref=([^"]*)"/.exec(html)?.[1] ?? null;
  return { db, raw, env, add, open, badgeLink, kv };
}

test("a Pro page has no badge until its owner turns it on, and loses it again when they turn it off", async () => {
  const t = await setupViewer();
  await t.add("propage", 7);
  const me = { id: 7, login: "u7", email: null, name: null };
  assert.equal(t.badgeLink((await t.open("/p/propage")).html), null);
  await saveShowBadge(t.db, me, true, Date.now());
  assert.equal(t.badgeLink((await t.open("/p/propage")).html), "badge");
  await saveShowBadge(t.db, me, false, Date.now());
  assert.equal(t.badgeLink((await t.open("/p/propage")).html), null);
});

test("one account's choice doesn't reach another's pages, and Free pages keep the badge", async () => {
  const t = await setupViewer();
  t.kv.set("ent:8", PRO);
  await t.add("other", 8);
  await t.add("free", 9);
  await saveShowBadge(t.db, { id: 7, login: "u7", email: null, name: null }, true, Date.now());
  assert.equal(t.badgeLink((await t.open("/p/other")).html), null);
  assert.equal(t.badgeLink((await t.open("/p/free")).html), "badge");
});

test("if the choice can't be read, the Pro page opens without a badge", async () => {
  const t = await setupViewer();
  await t.add("propage", 7);
  t.raw.exec("ALTER TABLE users DROP COLUMN show_badge");
  const r = await t.open("/p/propage");
  assert.equal(r.status, 200);
  assert.equal(t.badgeLink(r.html), null);
});

test("a tagged visit counts once and hands its tag to the badge; bots, prefetches, embeds and other tags don't", async () => {
  const t = await setupViewer();
  await t.add("free", 9);
  t.raw.exec("INSERT INTO ref_tags (tag, created_at) VALUES ('x-launch', '2026-12-03')");
  assert.equal(t.badgeLink((await t.open("/p/free?ref=x-launch")).html), "x-launch");
  await t.open("/p/free?ref=x-launch", "Twitterbot/1.0");
  await t.open("/p/free?ref=x-launch", CHROME, { "Sec-Purpose": "prefetch" });
  await t.open("/embed/free?ref=x-launch");
  for (const other of ["x-notmade", "email-jane-doe", "%22%3E%3Cscript%3E"]) assert.equal(t.badgeLink((await t.open(`/p/free?ref=${other}`)).html), "badge");
  assert.deepEqual(t.raw.prepare("SELECT tag, visits FROM ref_visits").all().map((r) => ({ ...(r as object) })), [{ tag: "x-launch", visits: 1 }]);
});

test("a team's pages never follow a person's choice", async () => {
  const t = await setupViewer();
  t.raw.exec("INSERT INTO users (id, login, created_at, show_badge) VALUES (-5, 'x', '2026-12-03', 1)");
  await t.add("teampage", -5);
  (t.env as Record<string, unknown>).TEAM_PLAN_ENABLED = "1";
  t.raw.exec("PRAGMA foreign_keys = OFF; INSERT INTO workspaces (id, slug, name, plan, primary_owner_id, created_at) VALUES (5, 'acme', 'Acme', 'team', 7, 0)");
  assert.equal(t.badgeLink((await t.open("/p/teampage")).html), null);
});

test("PUT /api/me/badge saves a paid account's choice and /api/me shows it", async () => {
  const s = setupApi();
  Object.assign(s.env, { BILLING_ENABLED: "1" });
  await s.env.PAGES_KV.put("ent:42", PRO);
  const me = async () => (await (await s.call("/api/me", { headers: web })).json()) as Json;
  assert.equal((await me()).showBadge, false);
  const res = await s.post("/api/me/badge", { show: true }, web, "PUT");
  assert.equal(res.status, 200);
  assert.equal((await me()).showBadge, true);
  const bad = await s.post("/api/me/badge", { show: "yes" }, web, "PUT");
  assert.equal(bad.status, 400);
  assert.equal((await errorOf(bad)).field, "show");
  assert.equal((await s.post("/api/me/badge", { show: true }, { "X-Test-User": "42" }, "PUT")).status, 403, "website only");
});

test("a Free account has no choice to make", async () => {
  const s = setupApi();
  Object.assign(s.env, { BILLING_ENABLED: "1" });
  assert.equal("showBadge" in ((await (await s.call("/api/me", { headers: web })).json()) as Json), false);
  assert.equal((await s.post("/api/me/badge", { show: false }, web, "PUT")).status, 402);
});

test("Get Pro keeps the link tag through sign-in", async () => {
  const { upgrade } = await import("../src/routes/billing.ts");
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user" as never, null as never); c.set("requestId" as never, "test" as never); await next(); });
  app.route("/", upgrade as never);
  const go = async (path: string, env: Json) =>
    (await app.request(`https://aired.test${path}`, { headers: { "CF-Connecting-IP": "203.0.113.77" } }, { PAGES_KV: { async get() { return null; }, async put() {} }, ...env } as never, { waitUntil() {}, passThroughOnException() {} } as never)).headers.get("Location");
  const login = "/auth/login?return=%2Fupgrade%3Finterval%3Dyear";
  assert.equal(await go("/upgrade?interval=year&ref=x-launch", { BILLING_ENABLED: "1" }), `${login}&ref=x-launch`);
  assert.equal(await go("/upgrade?interval=year&ref=a%26b", { BILLING_ENABLED: "1" }), login);
  assert.equal(await go("/upgrade?ref=x-launch", {}), "/pricing?ref=x-launch");
});
