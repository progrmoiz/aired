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
  const open = async (path: string, ua = CHROME) => {
    const pending: Promise<unknown>[] = [];
    const res = await app.request(`https://aired.test${path}`, { headers: { "User-Agent": ua, "CF-Connecting-IP": "198.51.100.7" } }, env as never, { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as never);
    const html = await res.text();
    await Promise.all(pending);
    return { status: res.status, html };
  };
  const badgeLink = (html: string) => /href="https:\/\/aired\.test\/\?ref=([^"]*)"/.exec(html)?.[1] ?? null;
  return { db, raw, add, open, badgeLink, kv };
}

test("a Pro page has no badge until its owner turns it on, and loses it again when they turn it off", async () => {
  const t = await setupViewer();
  await t.add("propage", 7);
  const me = { id: 7, login: "u7", email: null, name: null };
  assert.equal(t.badgeLink((await t.open("/p/propage")).html), null);
  await saveShowBadge(t.db, me, true, Date.now());
  assert.equal(t.badgeLink((await t.open("/p/propage")).html), "badge-propage");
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
  assert.equal(t.badgeLink((await t.open("/p/free")).html), "badge-free");
});

test("if the choice can't be read, the Pro page opens without a badge", async () => {
  const t = await setupViewer();
  await t.add("propage", 7);
  t.raw.exec("ALTER TABLE users DROP COLUMN show_badge");
  const r = await t.open("/p/propage");
  assert.equal(r.status, 200);
  assert.equal(t.badgeLink(r.html), null);
});

test("a tagged visit counts once, hands its tag to the badge, and skips link previews and unknown tags", async () => {
  const t = await setupViewer();
  await t.add("free", 9);
  const visits = () => t.raw.prepare("SELECT tag, page_id, visits FROM ref_visits").all().map((r) => ({ ...(r as object) }));
  assert.equal(t.badgeLink((await t.open("/p/free?ref=x-launch")).html), "x-launch");
  await t.open("/p/free?ref=x-launch", "Twitterbot/1.0");
  assert.equal(t.badgeLink((await t.open("/p/free?ref=%22%3E%3Cscript%3E")).html), "badge-free");
  assert.deepEqual(visits(), [{ tag: "x-launch", page_id: "free", visits: 1 }]);
});

test("the badge never names a page with a view limit", async () => {
  const t = await setupViewer();
  await t.add("limited", 9, { reads: 50 });
  assert.equal(t.badgeLink((await t.open("/p/limited")).html), "badge");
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
