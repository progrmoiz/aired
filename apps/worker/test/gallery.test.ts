import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// The public gallery and hearts (lib/gallery.ts, routes/gallery.ts) on the
// real routes and the viewer, over fake bindings (D1 is real SQLite with the
// real migrations).
const { Hono } = await import("hono");
const { viewer } = await import("../src/routes/viewer.ts");
const { galleryApi, gallerySite, heartToken } = await import("../src/routes/gallery.ts");
const { admin } = await import("../src/routes/admin.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const G = await import("../src/lib/gallery.ts");
const { galleryPage } = await import("../src/lib/gallery-page.ts");
const { injectAiredBar } = await import("../src/lib/aired-bar.ts");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");

// Workers' crypto.subtle.timingSafeEqual (the admin gate's compare), which node lacks.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
if (subtle.timingSafeEqual === undefined) {
  const { timingSafeEqual } = await import("node:crypto");
  subtle.timingSafeEqual = (a, b) => a.byteLength === b.byteLength && timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SITE = "https://aired.test";
const OWNER = 7;
const ADMIN = "a".repeat(40);
type Json = Record<string, any>;

// --- Rules -------------------------------------------------------------------

const PUBLIC = { ownerId: OWNER, pin: null, access: null, reads: null };

test("only the signed-in owner of a page with no PIN, people or view limit may list it", () => {
  assert.deepEqual(G.galleryRefusals(PUBLIC, OWNER, null), []);
  assert.deepEqual(G.galleryRefusals({ ...PUBLIC, ownerId: null }, OWNER, null), ["anonymous"]);
  assert.deepEqual(G.galleryRefusals(PUBLIC, null, null), ["sign_in_required"], "an update token alone can't");
  assert.deepEqual(G.galleryRefusals(PUBLIC, 8, null), ["not_owner"]);
  assert.deepEqual(G.galleryRefusals({ ...PUBLIC, pin: "pbkdf2$x" }, OWNER, null), ["pin"]);
  assert.deepEqual(G.galleryRefusals({ ...PUBLIC, access: "people" }, OWNER, null), ["people"]);
  assert.deepEqual(G.galleryRefusals({ ...PUBLIC, reads: 5 }, OWNER, null), ["view_limit"]);
  assert.deepEqual(G.galleryRefusals(PUBLIC, OWNER, { hiddenAt: 1 }), ["hidden"], "an operator's hide sticks");
  assert.deepEqual(G.galleryRefusals({ ownerId: OWNER, pin: "h", access: "people", reads: 1 }, 8, { hiddenAt: 1 }), ["not_owner", "pin", "people", "view_limit", "hidden"]);
  for (const r of Object.keys(G.REFUSAL_TEXT)) assert.ok(G.REFUSAL_TEXT[r as keyof typeof G.REFUSAL_TEXT].length > 20);
});

test("new entries need a day AND enough different networks, or a review that still holds", () => {
  const now = 10 * DAY;
  const updated = now - 2 * DAY;
  const fresh = { onAt: now - HOUR, offAt: null, reviewedAt: null, listedAt: null };
  const old = { ...fresh, onAt: now - G.GALLERY_WAIT_MS };
  assert.equal(G.pastWait(fresh, 0, now, updated), false);
  assert.equal(G.showsAt(fresh, 0, now, updated), now - HOUR + G.GALLERY_WAIT_MS);
  assert.equal(G.pastWait(fresh, G.GALLERY_MIN_NETWORKS * 10, now, updated), false, "visitors alone don't skip the wait");
  assert.equal(G.pastWait(old, 0, now, updated), false, "nor does the wait alone");
  assert.equal(G.pastWait(old, G.GALLERY_MIN_NETWORKS - 1, now, updated), false);
  assert.equal(G.pastWait(old, G.GALLERY_MIN_NETWORKS, now, updated), true);
  assert.equal(G.showsAt(old, 0, now, updated), null, "the time has passed; it only needs visitors now");
  assert.equal(G.pastWait({ ...fresh, listedAt: now - HOUR }, 0, now, updated), true, "once earned it stays");
  assert.equal(G.pastWait({ ...fresh, reviewedAt: now - DAY }, 0, now, updated), true);
  assert.equal(G.pastWait({ ...fresh, reviewedAt: now - DAY }, 0, now, now - HOUR / 2), false, "a review before the page changed doesn't hold");
  assert.equal(G.pastWait({ ...fresh, offAt: now, reviewedAt: now }, 999, now, updated), false, "switched off never shows");
  assert.equal(G.showsAt({ ...fresh, offAt: now }, 0, now, updated), null);
});

test("trending: different networks count, age wears scores down", () => {
  assert.ok(G.trendingScore(5, HOUR) > G.trendingScore(1, HOUR));
  assert.ok(G.trendingScore(100, HOUR) > G.trendingScore(100, 5 * DAY));
  assert.ok(G.trendingScore(0, 0) > 0);
  assert.equal(G.trendingScore(-5, -10), G.trendingScore(0, 0), "never negative");
});

test("gallery cursors round-trip and junk is ignored", () => {
  const c = { onAt: 1_733_000_000_000, id: "abc_D-9" };
  assert.deepEqual(G.decodeGalleryCursor(G.encodeGalleryCursor(c)), c);
  for (const bad of [undefined, "", "x", "zz.", ".abc", "1.a/b", "1.<script>"]) assert.equal(G.decodeGalleryCursor(bad), null, String(bad));
});

// --- Over the routes ----------------------------------------------------------

function fakeKv(m: Map<string, string>): KVNamespace {
  return {
    async get(k: string, o?: unknown) { const v = m.get(k) ?? null; return v !== null && (o === "json" || (o as { type?: string })?.type === "json") ? JSON.parse(v) : v; },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list() { return { keys: [], list_complete: true, cursor: "" }; },
  } as unknown as KVNamespace;
}
function fakeR2(): R2Bucket {
  const m = new Map<string, string>();
  return {
    async put(k: string, v: string) { m.set(k, v); return { key: k, etag: "e1" }; },
    async get(k: string) { const v = m.get(k); return v === undefined ? null : { text: async () => v, body: v, etag: "e1", customMetadata: {} }; },
    async head(k: string) { return m.has(k) ? { key: k, etag: "e1" } : null; },
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
  } as unknown as R2Bucket;
}

async function setup() {
  const { db, raw } = fakeD1();
  const kv = new Map<string, string>();
  const r2 = fakeR2();
  const tokenHash = await hashToken("at_update_secret");
  const now = Date.now();
  const add = async (id: string, ownerId: number | null, extra: Record<string, unknown> = {}) => {
    const meta = {
      id, title: `Page ${id}`, size: 100, tokenHash, pin: null, reads: null, readCount: 0, permanent: true,
      createdAt: new Date(now - 2 * DAY).toISOString(), expiresAt: null, ownerId, project: null, ...extra,
    };
    await insertPageRow(db, rowFromMetadata(meta as never, null, now));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, `<!DOCTYPE html><html><head><title>Page ${id}</title></head><body><h1>Hello ${id}</h1></body></html>`);
  };
  const env = {
    DB: db, PAGES_BUCKET: r2, PAGES_KV: fakeKv(kv), SESSION_SECRET: "test-session-secret-0123456789abcdef", SITE_ORIGIN: SITE, ADMIN_TOKEN: ADMIN,
    VIEWS: { writeDataPoint() {} },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const uid = c.req.header("X-Test-User");
    c.set("user" as never, (uid ? { id: Number(uid), login: `u${uid}`, email: null, name: null } : null) as never);
    c.set("via" as never, (uid ? "key" : null) as never);
    c.set("requestId" as never, "test" as never);
    await next();
  });
  app.route("/api/admin", admin);
  app.route("/api", galleryApi);
  app.route("/", gallerySite);
  app.route("/", viewer);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} };
  const fetch = async (path: string, init: RequestInit & { user?: number; ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", init.ip ?? "198.51.100.7");
    if (init.user !== undefined) headers.set("X-Test-User", String(init.user));
    const res = await app.fetch(new Request(`${SITE}${path}`, { ...init, headers }), env as never, ctx as never);
    while (pending.length) await pending.shift();
    return res;
  };
  const sw = (id: string, on: boolean, user: number | null = OWNER) =>
    fetch(`/api/pages/${id}/gallery`, { method: "PUT", user: user ?? undefined, body: JSON.stringify({ on }), headers: { "Content-Type": "application/json" } });
  /** The token the viewer gives a visitor on this network today (routes/gallery.ts heartToken). */
  const tokenFor = (id: string, ip: string, at = Date.now()) => heartToken(env.SESSION_SECRET, id, new Headers({ "CF-Connecting-IP": ip }), at);
  const heart = async (id: string, on: boolean, ip = "198.51.100.7", t?: string) =>
    fetch(`/c/${id}/heart`, { method: "POST", ip, body: JSON.stringify({ on, t: t ?? (await tokenFor(id, ip)) }), headers: { "Content-Type": "text/plain" } });
  /** Pretend it was switched on long enough ago and earned its place (the wait and its visitors). */
  const age = (id: string, ms = G.GALLERY_WAIT_MS + HOUR) => raw.prepare("UPDATE gallery_pages SET on_at = on_at - ?, listed_at = ? WHERE page_id = ?").run(ms, Date.now(), id);
  /** Only the time: still needs its visitors. */
  const ageOnly = (id: string, ms = G.GALLERY_WAIT_MS + HOUR) => raw.prepare("UPDATE gallery_pages SET on_at = on_at - ? WHERE page_id = ?").run(ms, id);
  /** Views of a page from n different networks (IPv4 addresses). */
  const viewsFrom = async (id: string, n: number, base = 10) => { for (let i = 0; i < n; i++) await fetch(`/p/${id}`, { ip: `100.64.${base}.${i + 1}` }); };
  return { db, raw, kv, env, fetch, add, sw, heart, age, ageOnly, tokenFor, viewsFrom };
}

test("Show in gallery: owner only, refused for PINs, people, view limits and anonymous pages", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  await t.add("pinned", OWNER, { pin: "pbkdf2$abc" });
  await t.add("people", OWNER, { access: "people" });
  await t.add("limited", OWNER, { reads: 10 });
  await t.add("anon", null);
  await t.add("theirs", 8);

  assert.equal((await t.sw("pub", true, null)).status, 401, "not signed in");
  assert.equal((await t.sw("theirs", true)).status, 404, "someone else's page looks missing");
  assert.equal((await t.sw("anon", true)).status, 404, "an anonymous page has no owner to switch it");
  for (const [id, code] of [["pinned", "pin"], ["people", "people"], ["limited", "view_limit"]] as const) {
    const r = await t.sw(id, true);
    assert.equal(r.status, 409, id);
    const body = (await r.json()) as Json;
    assert.equal(body.error.code, "not_eligible");
    assert.deepEqual(body.error.refusals.map((x: Json) => x.code), [code]);
  }
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM gallery_pages").get()!.n, 0, "nothing stored for a refusal");

  const on = (await (await t.sw("pub", true)).json()) as Json;
  assert.equal(on.gallery.on, true);
  assert.equal(on.gallery.listed, false, "new entries wait");
  assert.ok(on.gallery.shows_at, "says when it will show");
  assert.equal(on.gallery.eligible, true);
  const read = (await (await t.fetch("/api/pages/pub/gallery", { user: OWNER })).json()) as Json;
  assert.deepEqual(read.gallery.on, true);
  assert.equal((await t.sw("pub", "yes" as never)).status, 400);
});

test("listing: only after the wait (or enough views), never once a PIN, people, limit, transfer or hide appears", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  await t.add("busy", OWNER);
  await t.sw("pub", true);
  await t.sw("busy", true);
  const listedIds = async () => (await G.listNewest(t.db, Date.now(), null)).items.map((i) => i.id).sort();

  assert.deepEqual(await listedIds(), [], "nothing shows in its first day");
  // Visitors alone don't skip the wait.
  await t.viewsFrom("busy", G.GALLERY_MIN_NETWORKS + 5);
  assert.deepEqual(await listedIds(), [], "plenty of visitors, but not a day yet");
  // The wait alone isn't enough either, and repeat views or one IPv6 /48 count once.
  t.ageOnly("pub");
  for (let i = 0; i < 40; i++) await t.fetch("/p/pub", { ip: "203.0.113.200" });
  for (let i = 0; i < 30; i++) await t.fetch("/p/pub", { ip: `2001:db8:5:${(i + 1).toString(16)}::1` });
  await t.viewsFrom("pub", G.GALLERY_MIN_NETWORKS - 3, 30);
  assert.deepEqual(await listedIds(), [], "a day and 9 networks: one short (40 views from one address and 30 /64s in one /48 are 2)");
  t.ageOnly("busy");
  assert.deepEqual(await listedIds(), ["busy"], "a day and enough networks");
  await t.viewsFrom("pub", 1, 99);
  assert.deepEqual(await listedIds(), ["busy", "pub"]);
  await t.fetch("/p/pub", { ip: "198.18.0.1" });
  assert.ok((await G.getEntry(t.db, "pub"))!.listedAt !== null, "the next view records that it earned its place");
  // Once earned it stays for the run, even after its visitor rows are pruned.
  t.raw.prepare("DELETE FROM gallery_seen WHERE page_id = 'pub'").run();
  assert.deepEqual(await listedIds(), ["busy", "pub"]);
  assert.deepEqual(await listedIds(), ["busy", "pub"]);

  // Switching on again doesn't restart the wait, and off then on within a week resumes the original start.
  await t.sw("pub", true);
  assert.deepEqual(await listedIds(), ["busy", "pub"]);
  const startedAt = (await G.getEntry(t.db, "pub"))!.onAt;
  await t.sw("pub", false);
  assert.deepEqual(await listedIds(), ["busy"]);
  await t.sw("pub", true);
  assert.deepEqual(await listedIds(), ["busy", "pub"], "resumed, not sent back to wait");
  assert.equal((await G.getEntry(t.db, "pub"))!.onAt, startedAt, "and not moved to the top of /gallery");
  // Off for more than a week: a fresh start that waits again.
  await t.sw("pub", false);
  t.raw.prepare("UPDATE gallery_pages SET off_at = off_at - ? WHERE page_id = 'pub'").run(G.GALLERY_RESUME_MS + HOUR);
  await t.sw("pub", true);
  assert.deepEqual(await listedIds(), ["busy"]);
  assert.ok((await G.getEntry(t.db, "pub"))!.onAt > startedAt);
  assert.equal((await G.getEntry(t.db, "pub"))!.listedAt, null, "a fresh start earns its place again");
  t.age("pub");

  // A PIN, a list of people or a view limit added later takes it out at once.
  for (const [col, val] of [["pin", "pbkdf2$x"], ["access", "people"], ["reads", 100]] as const) {
    t.raw.prepare(`UPDATE pages SET ${col} = ? WHERE id = 'pub'`).run(val);
    assert.deepEqual(await listedIds(), ["busy"], col);
    t.raw.prepare(`UPDATE pages SET ${col} = NULL WHERE id = 'pub'`).run();
  }
  // Moving to another owner (a transfer) or losing the owner drops it.
  t.raw.prepare("UPDATE pages SET owner_id = 8 WHERE id = 'pub'").run();
  assert.deepEqual(await listedIds(), ["busy"]);
  // The new owner switching it on starts over: no inherited start time or review.
  t.raw.prepare("UPDATE gallery_pages SET reviewed_at = ? WHERE page_id = 'pub'").run(Date.now());
  await G.setGallery(t.db, "pub", 8, true, Date.now());
  const fresh = (await G.getEntry(t.db, "pub"))!;
  assert.equal(fresh.ownerId, 8);
  assert.equal(fresh.reviewedAt, null);
  assert.deepEqual(await listedIds(), ["busy"], "a new owner waits again");
  t.raw.prepare("UPDATE gallery_pages SET owner_id = ?, reviewed_at = NULL WHERE page_id = 'pub'").run(OWNER);
  t.age("pub");
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'pub'").run(OWNER);
  // Deleted or expired pages go.
  t.raw.prepare("UPDATE pages SET expires_at = ? WHERE id = 'pub'").run(Date.now() - 1);
  assert.deepEqual(await listedIds(), ["busy"]);
  t.raw.prepare("UPDATE pages SET expires_at = NULL, deleted_at = ? WHERE id = 'pub'").run(Date.now());
  assert.deepEqual(await listedIds(), ["busy"]);
  t.raw.prepare("UPDATE pages SET deleted_at = NULL WHERE id = 'pub'").run();
  assert.deepEqual(await listedIds(), ["busy", "pub"]);

  // An operator's hide: gone, and the owner can't switch it back.
  const hide = await t.fetch("/api/admin/gallery/pub", { method: "POST", headers: { "X-Admin-Token": ADMIN, "Content-Type": "application/json" }, body: JSON.stringify({ hide: true }) });
  assert.equal(hide.status, 200);
  assert.deepEqual(await listedIds(), ["busy"]);
  const back = await t.sw("pub", true);
  assert.equal(back.status, 409);
  assert.equal(((await back.json()) as Json).error.refusals[0].code, "hidden");
  assert.equal((await t.fetch("/api/admin/gallery/pub", { method: "POST", headers: { "X-Admin-Token": "wrong".repeat(10) }, body: "{}" })).status, 404, "no token, no admin");
});

test("/gallery and /trending list only listed pages, escape titles, and later pages aren't indexed", async () => {
  const t = await setup();
  await t.add("pub", OWNER, { title: `<img src=x onerror=alert(1)> Launch` });
  await t.add("quiet", OWNER);
  await t.add("private", OWNER);
  await t.sw("pub", true);
  await t.sw("quiet", true);
  t.age("pub");
  const page = await t.fetch("/gallery");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("X-Robots-Tag"), null, "the first page is indexable");
  const html = await page.text();
  assert.match(html, /href="\/p\/pub"/);
  assert.doesNotMatch(html, /href="\/p\/quiet"/, "still waiting");
  assert.doesNotMatch(html, /href="\/p\/private"/, "never switched on");
  assert.doesNotMatch(html, /<img src=x/, "titles are escaped");
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; Launch/);
  assert.match(html, /<link rel="canonical" href="https:\/\/aired\.test\/gallery" \/>/);
  const trending = await t.fetch("/trending");
  assert.match(await trending.text(), /href="\/p\/pub"/);
  const later = await t.fetch(`/gallery?after=${G.encodeGalleryCursor({ onAt: Date.now() + DAY, id: "zzz" })}`);
  assert.match(later.headers.get("X-Robots-Tag") ?? "", /noindex/);
  // The empty state reads well.
  assert.match(galleryPage({ origin: SITE, view: "new", items: [], next: null, paged: false, now: Date.now() }), /Nothing here yet/);
});

test("trending ranks by different networks this week; hearts and raw views don't move it", async () => {
  const t = await setup();
  for (const id of ["a", "b", "c"]) { await t.add(id, OWNER); await t.sw(id, true); t.age(id); }
  t.raw.prepare("UPDATE gallery_pages SET hearts = 500 WHERE page_id = 'b'").run();
  t.raw.prepare("INSERT INTO page_views (page_id, count) VALUES ('b', 100000)").run();
  for (let i = 0; i < 20; i++) await t.fetch("/p/b", { ip: "203.0.113.9" });
  await t.viewsFrom("c", 3);
  await t.viewsFrom("a", 2, 40);
  assert.deepEqual((await G.listTrending(t.db, Date.now())).map((i) => i.id), ["c", "a", "b"]);
  // Visitors older than a week stop counting.
  t.raw.prepare("UPDATE gallery_seen SET seen_day = seen_day - 8 WHERE page_id = 'c'").run();
  assert.equal((await G.listTrending(t.db, Date.now()))[0]!.id, "a");
});

test("hearts: listed pages only, one per network per page, take-back works, counts stay exact", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  await t.add("other", OWNER);
  // Not listed yet: no hearts.
  assert.equal((await t.heart("pub", true)).status, 404);
  await t.sw("pub", true);
  assert.equal((await t.heart("pub", true)).status, 404, "still waiting");
  t.age("pub");

  const first = await t.heart("pub", true);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("Access-Control-Allow-Origin"), "*", "the page's opaque origin can read it");
  assert.equal(first.headers.get("Access-Control-Allow-Credentials"), null);
  assert.equal(first.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await first.json(), { listed: true, hearts: 1, mine: true });
  // The same network again: still one.
  assert.deepEqual(await (await t.heart("pub", true)).json(), { listed: true, hearts: 1, mine: true });
  // Another address in the same IPv6 /64 is the same network.
  await t.heart("pub", true, "2001:db8:1:2::5");
  assert.deepEqual(await (await t.heart("pub", true, "2001:db8:1:2:ffff::9")).json(), { listed: true, hearts: 2, mine: true });
  assert.deepEqual(await (await t.heart("pub", true, "203.0.113.50")).json(), { listed: true, hearts: 3, mine: true });
  // Take one back.
  assert.deepEqual(await (await t.heart("pub", false)).json(), { listed: true, hearts: 2, mine: false });
  assert.deepEqual(await (await t.heart("pub", false)).json(), { listed: true, hearts: 2, mine: false }, "taking back twice changes nothing");
  // GET says what this viewer did.
  assert.deepEqual(await (await t.fetch("/c/pub/heart", { ip: "203.0.113.50" })).json(), { listed: true, hearts: 2, mine: true });
  assert.deepEqual(await (await t.fetch("/c/pub/heart", { ip: "203.0.113.51" })).json(), { listed: true, hearts: 2, mine: false });
  assert.deepEqual(await (await t.fetch("/c/other/heart")).json(), { listed: false, hearts: 0, mine: false });
  // No address is stored, and the same network's key differs per page.
  const whos = t.raw.prepare("SELECT who FROM page_reactions").all() as Array<{ who: string }>;
  for (const w of whos) assert.match(w.who, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(t.raw.prepare("SELECT * FROM page_reactions").all()).includes("203.0.113"));
  await t.sw("other", true); t.age("other");
  await t.heart("other", true, "203.0.113.50");
  const keys = t.raw.prepare("SELECT page_id, who FROM page_reactions WHERE page_id IN ('pub','other')").all() as Array<{ page_id: string; who: string }>;
  const forNet = keys.filter((k) => k.page_id === "other")[0]!.who;
  assert.ok(!keys.filter((k) => k.page_id === "pub").some((k) => k.who === forNet), "rows can't be joined across pages");
  // Without this viewer's token: refused. A token for another network, or an old one, too.
  const bare = await t.fetch("/c/pub/heart", { method: "POST", ip: "203.0.113.77", body: JSON.stringify({ on: true }) });
  assert.equal(bare.status, 403);
  assert.equal(bare.headers.get("Access-Control-Allow-Origin"), "*", "the page can read why");
  assert.equal((await t.heart("pub", true, "203.0.113.77", await t.tokenFor("pub", "198.51.100.200"))).status, 403, "a token fetched elsewhere is for the wrong network");
  assert.equal((await t.heart("pub", true, "203.0.113.77", await t.tokenFor("other", "203.0.113.77"))).status, 403, "and for the wrong page");
  assert.equal((await t.heart("pub", true, "203.0.113.77", await t.tokenFor("pub", "203.0.113.77", Date.now() - 2 * DAY))).status, 403, "two days old");
  assert.equal((await t.heart("pub", true, "203.0.113.77", await t.tokenFor("pub", "203.0.113.77", Date.now() - DAY))).status, 200, "yesterday's still works");
  // Bad bodies.
  assert.equal((await t.fetch("/c/pub/heart", { method: "POST", body: "nope" })).status, 400);
  assert.equal((await t.fetch("/c/pub/heart", { method: "POST", body: JSON.stringify({ on: true, pad: "x".repeat(300) }) })).status, 413);
  // A PIN added later: the heart stops at once.
  t.raw.prepare("UPDATE pages SET pin = 'pbkdf2$x' WHERE id = 'pub'").run();
  assert.equal((await t.heart("pub", true, "203.0.113.99")).status, 404);
});

test("hearts are rate-limited per network across pages", async () => {
  const t = await setup();
  const n = 62;
  // Switched on in SQL: 62 PUTs would run into the owner's settings limit.
  for (let i = 0; i < n; i++) { await t.add(`p${i}`, OWNER); await G.setGallery(t.db, `p${i}`, OWNER, true, Date.now()); }
  t.raw.prepare("UPDATE gallery_pages SET on_at = on_at - ?, listed_at = ?").run(G.GALLERY_WAIT_MS + HOUR, Date.now());
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await t.heart(`p${i}`, true, "192.0.2.1")).status);
  assert.equal(statuses.filter((s) => s === 200).length, 60);
  const limited = statuses.filter((s) => s === 429).length;
  assert.equal(limited, 2);
  // A different network isn't affected.
  assert.equal((await t.heart("p0", true, "192.0.2.2")).status, 200);
});

test("reports: one per network, three hide the page until a review, and only new reports count after it", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  await t.add("never", OWNER);
  await t.sw("pub", true);
  t.age("pub");
  const report = (id: string, ip: string, reason = "spam") =>
    t.fetch(`/api/gallery/${id}/report`, { method: "POST", ip, body: JSON.stringify({ reason }), headers: { "Content-Type": "application/json" } });
  assert.equal((await report("never", "192.0.2.1")).status, 404, "only gallery pages");
  await t.add("waiting", OWNER);
  await t.sw("waiting", true);
  assert.equal((await report("waiting", "192.0.2.1")).status, 404, "only pages listed now");
  assert.equal((await report("pub", "192.0.2.1", "because")).status, 400);
  assert.equal((await report("pub", "192.0.2.1")).status, 200);
  await report("pub", "192.0.2.1");
  await report("pub", "192.0.2.1", "scam");
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, true, "one network reporting three times is one report");
  await report("pub", "192.0.2.2", "scam");
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, true);
  await report("pub", "192.0.2.3", "adult");
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, false, "three networks hide it");
  assert.equal((await G.getEntry(t.db, "pub"))!.hiddenBy, "reports");

  const queue = (await (await t.fetch("/api/admin/gallery", { headers: { "X-Admin-Token": ADMIN } })).json()) as Json;
  assert.equal(queue.pages[0].pageId, "pub");
  assert.equal(queue.pages[0].reports, 3);
  assert.deepEqual([...queue.pages[0].reasons].sort(), ["adult", "scam", "spam"]);

  // An operator keeps it: listed again, reviewed, and old reports stop counting.
  await new Promise((r) => setTimeout(r, 5));
  await t.fetch("/api/admin/gallery/pub", { method: "POST", headers: { "X-Admin-Token": ADMIN, "Content-Type": "application/json" }, body: JSON.stringify({ hide: false }) });
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, true);
  assert.equal(((await (await t.fetch("/api/admin/gallery", { headers: { "X-Admin-Token": ADMIN } })).json()) as Json).pages.length, 0);
  await new Promise((r) => setTimeout(r, 5));
  for (const ip of ["192.0.2.4", "192.0.2.5", "192.0.2.6"]) await report("pub", ip);
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, true, "after a review, three new reports aren't enough");
  for (const ip of ["2001:db8:9:1::1", "2001:db8:9:2::1", "2001:db8:9:ffff::3"]) await report("pub", ip);
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, true, "different /64s in one IPv6 /48 are one reporter");
  for (const ip of ["192.0.2.7", "192.0.2.8"]) await report("pub", ip);
  assert.equal((await G.listedState(t.db, "pub", Date.now())).listed, false, "six since the review hide it again");

  // A review only holds while the page is unchanged: new content sends it back to waiting.
  await t.add("rev", OWNER);
  await t.sw("rev", true);
  await t.fetch("/api/admin/gallery/rev", { method: "POST", headers: { "X-Admin-Token": ADMIN, "Content-Type": "application/json" }, body: JSON.stringify({ hide: false }) });
  assert.equal((await G.listedState(t.db, "rev", Date.now())).listed, true, "reviewed: skips the wait");
  t.raw.prepare("UPDATE pages SET updated_at = ? WHERE id = 'rev'").run(Date.now() + 10);
  assert.equal((await G.listedState(t.db, "rev", Date.now() + 20)).listed, false, "changed since the review: waits again");
  // Switching off and on clears the review too.
  t.raw.prepare("UPDATE pages SET updated_at = 0 WHERE id = 'rev'").run();
  await t.sw("rev", false);
  await t.sw("rev", true);
  assert.equal((await G.getEntry(t.db, "rev"))!.reviewedAt, null);
});

test("the viewer: only listed pages are indexed and get the heart; everything else stays noindex", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  await t.add("waiting", OWNER);
  await t.add("plain", OWNER);
  await t.add("anon", null);
  await t.sw("pub", true);
  await t.sw("waiting", true);
  t.age("pub");

  const listed = await t.fetch("/p/pub");
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get("X-Robots-Tag"), null, "a listed page may be indexed");
  assert.equal(listed.headers.get("Cache-Control"), "private, no-store", "the heart's token is this viewer's, so no shared cache");
  const html = await listed.text();
  assert.match(html, /id="__aired-heart"/);
  assert.match(html, /https:\/\/aired\.test\/c\/pub\/heart/);
  const token = /token = "([0-9a-f]{16})"/.exec(html)?.[1];
  assert.equal(token, await t.tokenFor("pub", "198.51.100.7"), "the page carries this visitor's token");
  assert.equal((await t.heart("pub", true, "198.51.100.7", token)).status, 200);

  // A waiting page's views count its networks, once each; other pages write nothing.
  const seen = (id: string) => (t.raw.prepare("SELECT COUNT(*) AS n FROM gallery_seen WHERE page_id = ?").get(id) as { n: number }).n;
  assert.equal(seen("pub"), 1, "a listed page counts its networks too, for trending");
  for (const id of ["waiting", "plain", "anon"]) {
    const res = await t.fetch(`/p/${id}`);
    assert.equal(res.status, 200, id);
    assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow", `${id} isn't opted in, so it isn't indexed`);
    assert.doesNotMatch(await res.text(), /__aired-heart/, id);
  }
  assert.equal(seen("waiting"), 1);
  await t.fetch("/p/waiting");
  assert.equal(seen("waiting"), 1, "the same network again counts once");
  assert.equal(seen("plain"), 0);
  // Never in an embed.
  const embed = await t.fetch("/embed/pub");
  assert.match(embed.headers.get("X-Robots-Tag") ?? "", /noindex/);
  assert.doesNotMatch(await embed.text(), /__aired-heart/);
});

test("the heart button: in the badge, or alone on a page with no badge, and escaped", () => {
  const base = { origin: SITE, id: "abc", title: "T", readCount: 3 };
  const withBadge = injectAiredBar("<html><head></head><body>x</body></html>", { ...base, heart: { count: 12 } });
  assert.match(withBadge, /id="__aired-heart" class=""/);
  assert.match(withBadge, /12 hearts/);
  assert.match(withBadge, /"https:\/\/aired\.test\/c\/abc\/heart"/);
  const pro = injectAiredBar("<html><head></head><body>x</body></html>", { ...base, badge: false, heart: { count: 1 } });
  assert.match(pro, /class="__aired-solo"/);
  assert.doesNotMatch(pro, /id="__aired-bar"/);
  assert.match(pro, /1 heart\)/);
  const none = injectAiredBar("<html><head></head><body>x</body></html>", base);
  assert.doesNotMatch(none, /__aired-heart/);
});

test("account deletion takes the account's gallery rows, hearts and reports with it", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  await t.add("keep", 8);
  await t.sw("pub", true);
  await t.sw("keep", true, 8);
  t.age("pub");
  await t.heart("pub", true);
  await t.fetch("/api/gallery/pub/report", { method: "POST", body: JSON.stringify({ reason: "spam" }), headers: { "Content-Type": "application/json" } });
  await deleteAccountRows(t.db, OWNER);
  const count = (table: string) => (t.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  assert.equal(count("page_reactions"), 0);
  assert.equal(count("gallery_reports"), 0);
  assert.equal(count("gallery_pages"), 1, "other accounts keep theirs");
});

test("switching the gallery on and off is rate-limited per account", async () => {
  const t = await setup();
  await t.add("pub", OWNER);
  const statuses: number[] = [];
  for (let i = 0; i < 22; i++) statuses.push((await t.sw("pub", i % 2 === 0)).status);
  assert.equal(statuses.filter((s) => s === 200).length, 20);
  assert.deepEqual(statuses.slice(20), [429, 429]);
});

test("deleting a page, and hourly housekeeping, take its gallery rows, hearts, reports and networks seen", async () => {
  const t = await setup();
  for (const id of ["a", "b", "c"]) { await t.add(id, OWNER); await t.sw(id, true); }
  t.raw.prepare("UPDATE gallery_pages SET on_at = on_at - ?, listed_at = ?").run(G.GALLERY_WAIT_MS + HOUR, Date.now());
  for (const id of ["a", "b", "c"]) {
    await t.heart(id, true);
    await t.fetch(`/api/gallery/${id}/report`, { method: "POST", body: JSON.stringify({ reason: "spam" }), headers: { "Content-Type": "application/json" } });
    t.raw.prepare("INSERT INTO gallery_seen (page_id, who, created_at, seen_day) VALUES (?, 'x', ?, ?)").run(id, Date.now(), G.dayOf(Date.now()));
  }
  const rows = (id: string) => ["gallery_pages", "page_reactions", "gallery_reports", "gallery_seen"].map((tb) => (t.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb} WHERE page_id = ?`).get(id) as { n: number }).n);
  assert.deepEqual(rows("a"), [1, 1, 1, 1]);
  await G.deletePageGallery(t.db, "a");
  assert.deepEqual(rows("a"), [0, 0, 0, 0]);
  // Deleted (by a path that left its rows) or expired: housekeeping clears them; live pages keep theirs.
  t.raw.prepare("UPDATE pages SET deleted_at = ? WHERE id = 'b'").run(Date.now());
  await G.pruneGallery(t.db, Date.now());
  assert.deepEqual(rows("b"), [0, 0, 0, 0]);
  assert.deepEqual(rows("c"), [1, 1, 1, 1]);
  // Old reports on a page nobody hid, and old networks seen, go too.
  t.raw.prepare("UPDATE gallery_reports SET created_at = ? WHERE page_id = 'c'").run(Date.now() - G.REPORT_KEEP_MS - DAY);
  t.raw.prepare("UPDATE gallery_seen SET created_at = 0, seen_day = 0 WHERE page_id = 'c'").run();
  await G.pruneGallery(t.db, Date.now());
  assert.deepEqual(rows("c"), [1, 1, 0, 0]);
  // The real delete path calls it.
  const { loadPage, deletePage } = await import("../src/lib/page-write.ts");
  const page = await loadPage(t.env as never, "c");
  await deletePage(t.env as never, page!, () => {});
  assert.deepEqual(rows("c"), [0, 0, 0, 0]);
});
