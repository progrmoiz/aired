import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { hashToken } from "@aired/core";
import {
  ANON_MAX_MS,
  ANON_MAX_TTL_SECONDS,
  ANON_RULES_SINCE,
  RESTORE_WINDOW_MS,
  anonExpiryAllowed,
  anonTtl,
  claimClearsExpiry,
  expiryAfterUpdate,
  filesKeptUntil,
  restorable,
} from "../src/lib/free-limits.ts";
import { keptPageIds, ownedPagesExpiringBetween, ownerPlanCounts } from "../src/lib/pages-store.ts";
import { sendExpiryWarnings, expiryWarningEmail, warningRunDue, WARN_MIN_SPAN_MS } from "../src/lib/expiry-warnings.ts";
import { COUNTDOWN_SCRIPT, countdownText, renderAiredBar } from "../src/lib/aired-bar.ts";
import { LIMIT_PLACES, PROMPT_PLACES } from "../src/lib/upgrade-prompts.ts";
import { FREE_LIVE_PAGES, FREE_PROTECTED_PAGES, entitlementsFor } from "../src/lib/entitlements.ts";
import { OPEN_LIMITS } from "../src/lib/open-limits.ts";

// The Free-plan rules of the 1 Dec 2026 pricing study (lib/free-limits.ts):
// no-account pages last 30 days and take no PIN; a Free account keeps 25
// pages that never expire and 3 with a PIN. Pages from before keep what they had.

const DAY = 24 * 60 * 60 * 1000;
type Json = Record<string, any>;

const USER = 7;
const OTHER = 8;
const as = (uid: number) => ({ "X-Test-User": String(uid) });

function setup(opts: { billing?: boolean; pro?: number[] } = {}) {
  const s = setupApi();
  const env = s.env as Record<string, unknown>;
  if (opts.billing !== false) env.BILLING_ENABLED = "1";
  for (const uid of opts.pro ?? []) {
    void s.env.PAGES_KV.put(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * DAY).toISOString() }));
  }
  return s;
}

async function publish(s: ReturnType<typeof setupApi>, body: Json = {}, headers: Record<string, string> = {}) {
  const res = await s.post("/api/publish", { html: "<h1>Hello</h1>", ...body }, headers);
  return { res, body: (await res.json()) as Json };
}

const row = (s: ReturnType<typeof setupApi>, id: string) =>
  s.raw.prepare("SELECT owner_id, permanent, pin, expires_at, created_at FROM pages WHERE id = ?").get(id) as { owner_id: number | null; permanent: number; pin: string | null; expires_at: number | null; created_at: number };

/** A page row (and its KV record and HTML) as if published earlier, under whatever rules applied then. */
async function seedPage(s: ReturnType<typeof setupApi>, id: string, p: { owner?: number | null; permanent?: boolean; pin?: string | null; createdAt?: number; expiresAt?: number | null; token?: string }) {
  const token = p.token ?? `at_${id}_token_000000000000000000`;
  const tokenHash = await hashToken(token);
  const createdAt = p.createdAt ?? Date.now();
  const expiresAt = p.expiresAt === undefined ? null : p.expiresAt;
  const permanent = p.permanent ?? expiresAt === null;
  s.raw.prepare(
    `INSERT INTO pages (id, owner_id, title, size, token_hash, pin, permanent, created_at, expires_at, updated_at, installable)
     VALUES (?, ?, ?, 10, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(id, p.owner ?? null, id, tokenHash, p.pin ?? null, permanent ? 1 : 0, createdAt, expiresAt, createdAt);
  await s.env.PAGES_BUCKET.put(`pages/${id}/index.html`, "<h1>old</h1>");
  if (expiresAt === null || expiresAt > Date.now()) {
    await s.env.PAGES_KV.put(`page:${id}`, JSON.stringify({
      id, title: id, size: 10, tokenHash, pin: p.pin ?? null, reads: null, readCount: 0, permanent,
      createdAt: new Date(createdAt).toISOString(), expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(), ownerId: p.owner ?? null, project: null,
    }));
  }
  return token;
}

// --- 1. No-account pages last 30 days at most ------------------------------------

test("no account: a page lasts 30 days by default, permanent or a longer ttl is capped to 30 days, a shorter ttl is kept", async () => {
  const s = setup();
  const before = Date.now();
  const plain = await publish(s);
  assert.equal(plain.res.status, 200);
  const exp = Date.parse(plain.body.expiresAt);
  assert.ok(Math.abs(exp - (before + ANON_MAX_MS)) < 5000, "30 days from now");
  assert.match(plain.body.expiry_note, /^Lasts 30 days at most\. Sign in free to keep it/);
  assert.match(plain.body.claim_url, /claim/);

  for (const ask of [{ permanent: true }, { ttl: 365 * 24 * 3600 }]) {
    const capped = await publish(s, ask);
    assert.equal(capped.res.status, 200);
    assert.ok(Math.abs(Date.parse(capped.body.expiresAt) - (Date.now() + ANON_MAX_MS)) < 5000, JSON.stringify(ask));
    assert.match(capped.body.expiry_note, /at most 30 days, so this one expires in 30/);
    assert.equal(row(s, capped.body.id).permanent, 0);
  }

  const hour = await publish(s, { ttl: 3600 });
  assert.ok(Math.abs(Date.parse(hour.body.expiresAt) - (Date.now() + 3600_000)) < 5000);
});

test("no account: an update never moves the page past 30 days from its publish, and never shortens it", async () => {
  const s = setup();
  const { body } = await publish(s);
  const first = Date.parse(body.expiresAt);
  const upd = await s.post("/api/publish", { html: "<h1>v2</h1>", id: body.id, update_token: body.update_token });
  assert.equal(upd.status, 200);
  assert.equal(Date.parse(((await upd.json()) as Json).expiresAt), first, "30-day page keeps its expiry");

  // A one-hour page gets the usual fresh week on update.
  const hour = await publish(s, { ttl: 3600 });
  const u2 = (await (await s.post("/api/publish", { html: "<h1>v2</h1>", id: hour.body.id, update_token: hour.body.update_token })).json()) as Json;
  assert.ok(Math.abs(Date.parse(u2.expiresAt) - (Date.now() + 7 * DAY)) < 5000);
});

test("no account: set_options can't make it permanent or longer than 30 days (sign_in_required), but can shorten it", async () => {
  const s = setup();
  const { body } = await publish(s, { ttl: 3600 });
  const patch = (b: Json) => s.post(`/api/pages/${body.id}`, { ...b, update_token: body.update_token }, {}, "PATCH");
  for (const b of [{ permanent: true }, { ttl: 60 * 24 * 3600 }]) {
    const res = await patch(b);
    assert.equal(res.status, 403, JSON.stringify(b));
    const err = await errorOf(res);
    assert.equal(err.code, "sign_in_required");
    assert.match(err.message, /at most 30 days/);
  }
  assert.equal((await patch({ ttl: 7 * 24 * 3600 })).status, 200);
  assert.equal((await patch({ ttl: 25 * 24 * 3600 })).status, 200);
});

// --- 2. No password without an account ---------------------------------------------

test("no account: a PIN is refused with sign_in_required, on publish and on set_options, and nothing is made", async () => {
  const s = setup();
  const res = await s.post("/api/publish", { html: "<h1>x</h1>", pin: "4821" });
  assert.equal(res.status, 403);
  const err = await errorOf(res);
  assert.equal(err.code, "sign_in_required");
  assert.equal(err.field, "pin");
  assert.match(err.message, /Sign in first/);
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM pages").get() as { n: number }).n, 0);

  const { body } = await publish(s);
  const patch = await s.post(`/api/pages/${body.id}`, { pin: "4821", update_token: body.update_token }, {}, "PATCH");
  assert.equal(patch.status, 403);
  assert.equal((await errorOf(patch)).code, "sign_in_required");
  const mode = await s.post(`/api/pages/${body.id}`, { access: { mode: "pin" }, pin: "4821", update_token: body.update_token }, {}, "PATCH");
  assert.equal(mode.status, 403);
  assert.equal(row(s, body.id).pin, null);

  // Signed in, the same publish works.
  assert.equal((await publish(s, { pin: "4821" }, as(USER))).res.status, 200);
});

// --- Pages from before keep what they had --------------------------------------------

test("pages from before: a no-account page keeps its forever link and its PIN, and its PIN can still change", async () => {
  const s = setup();
  const old = ANON_RULES_SINCE - 40 * DAY;
  const token = await seedPage(s, "oldpin", { owner: null, permanent: true, pin: "pbkdf2$x", createdAt: old });
  // An update keeps it permanent.
  const upd = await s.post("/api/publish", { html: "<h1>v2</h1>", id: "oldpin", update_token: token });
  assert.equal(upd.status, 200);
  assert.equal(((await upd.json()) as Json).expiresAt, null);
  assert.equal(row(s, "oldpin").permanent, 1);
  // A new PIN on a page that has one: allowed. permanent: true on a permanent page: allowed.
  assert.equal((await s.post("/api/pages/oldpin", { pin: "9999", update_token: token }, {}, "PATCH")).status, 200);
  assert.ok(row(s, "oldpin").pin !== null);
  assert.equal((await s.post("/api/pages/oldpin", { permanent: true, update_token: token }, {}, "PATCH")).status, 200);
  assert.equal((await s.post("/api/pages/oldpin", { title: "Still mine", update_token: token }, {}, "PATCH")).status, 200);

  // An old 7-day page still gets a fresh 7 days on update, as before.
  const t2 = await seedPage(s, "oldweek", { owner: null, createdAt: old, expiresAt: Date.now() + 2 * DAY });
  const u2 = (await (await s.post("/api/publish", { html: "<h1>v2</h1>", id: "oldweek", update_token: t2 })).json()) as Json;
  assert.ok(Math.abs(Date.parse(u2.expiresAt) - (Date.now() + 7 * DAY)) < 5000);
});

test("pages from before: an account already past 25 pages that never expire or 3 PIN pages keeps every one", async () => {
  const s = setup();
  for (let i = 0; i < 30; i++) await seedPage(s, `keep${i}`, { owner: USER, permanent: true, pin: i < 5 ? "pbkdf2$x" : null, createdAt: ANON_RULES_SINCE - DAY });
  const list = await s.call("/api/me/pages?limit=100", { headers: as(USER) });
  assert.equal(list.status, 200);
  const pages = ((await list.json()) as Json).pages as Json[];
  assert.equal(pages.length, 30);
  assert.ok(pages.every((p) => p.expiresAt === null));
  // They can still be updated and renamed; a PIN that's there can change.
  assert.equal((await s.post("/api/pages/keep0", { pin: "1234" }, as(USER), "PATCH")).status, 200);
  assert.equal((await s.post("/api/pages/keep9", { title: "Renamed" }, as(USER), "PATCH")).status, 200);
  assert.equal((await s.post("/api/pages/keep9", { html: "<p>new</p>" }, as(USER), "PUT")).status, 200);
  // Only a new one is held to the limit.
  const more = await publish(s, {}, as(USER));
  assert.equal(more.res.status, 402);
});

// --- 3. Free accounts: 25 pages that never expire, 3 with a PIN ---------------------

test("Free: the 26th page that never expires is a 402 live_pages that says to publish with an expiry and offers Pro; with a ttl it goes through", async () => {
  const s = setup();
  for (let i = 0; i < FREE_LIVE_PAGES; i++) assert.equal((await publish(s, {}, as(USER))).res.status, 200);
  const over = await s.post("/api/publish", { html: "<h1>26</h1>" }, as(USER));
  assert.equal(over.status, 402);
  const err = await errorOf(over);
  assert.equal(err.code, "plan_limit");
  assert.equal(err.limit, "live_pages");
  assert.equal(err.max, 25);
  assert.match(err.message, /keeps 25 pages that never expire/);
  assert.match(err.message, /with an expiry instead/);
  assert.match(err.message, /Pro for unlimited/);
  assert.equal(err.upgrade_url, "https://aired.sh/go/pro?from=live_pages");
  // Counted in the funnel as the place's prompt, once a day.
  const marks = s.raw.prepare("SELECT place, event FROM upgrade_prompt_marks WHERE user_id = ?").all(USER) as Json[];
  assert.deepEqual(marks.map((m) => `${m.place}:${m.event}`), ["live_pages:shown"]);
  await s.post("/api/publish", { html: "<h1>26</h1>" }, as(USER));
  assert.equal((s.raw.prepare("SELECT n FROM upgrade_prompt_counts WHERE place = 'live_pages' AND event = 'shown'").get() as { n: number }).n, 1);

  const ttl = await publish(s, { ttl: 90 * 24 * 3600 }, as(USER));
  assert.equal(ttl.res.status, 200);
  assert.ok(ttl.body.expiresAt);
  assert.equal((await publish(s, { permanent: false }, as(USER))).res.status, 200);

  // Making an expiring page permanent is the same limit; deleting one makes room.
  const patch = await s.post(`/api/pages/${ttl.body.id}`, { permanent: true }, as(USER), "PATCH");
  assert.equal(patch.status, 402);
  assert.equal((await errorOf(patch)).limit, "live_pages");
  const victim = (s.raw.prepare("SELECT id FROM pages WHERE owner_id = ? AND permanent = 1 LIMIT 1").get(USER) as { id: string }).id;
  assert.equal((await s.call(`/api/pages/${victim}`, { method: "DELETE", headers: as(USER) })).status, 200);
  assert.equal((await s.post(`/api/pages/${ttl.body.id}`, { permanent: true }, as(USER), "PATCH")).status, 200);
  // Another account isn't affected.
  assert.equal((await publish(s, {}, as(OTHER))).res.status, 200);
});

test("Free: the 4th PIN page is a 402 protected_pages; changing a PIN that's there is fine; Pro has no limit", async () => {
  const s = setup({ pro: [OTHER] });
  for (let i = 0; i < FREE_PROTECTED_PAGES; i++) assert.equal((await publish(s, { pin: `48${i}1` }, as(USER))).res.status, 200);
  const over = await s.post("/api/publish", { html: "<h1>4</h1>", pin: "1111" }, as(USER));
  assert.equal(over.status, 402);
  const err = await errorOf(over);
  assert.equal(err.limit, "protected_pages");
  assert.equal(err.max, 3);
  assert.match(err.message, /keeps 3 password-protected pages/);
  assert.equal(err.upgrade_url, "https://aired.sh/go/pro?from=protected_pages");

  const open = await publish(s, {}, as(USER));
  const patch = await s.post(`/api/pages/${open.body.id}`, { pin: "1111" }, as(USER), "PATCH");
  assert.equal(patch.status, 402);
  assert.equal((await errorOf(patch)).limit, "protected_pages");
  const pinned = (s.raw.prepare("SELECT id FROM pages WHERE owner_id = ? AND pin IS NOT NULL LIMIT 1").get(USER) as { id: string }).id;
  assert.equal((await s.post(`/api/pages/${pinned}`, { pin: "2222" }, as(USER), "PATCH")).status, 200);
  // Taking a PIN off makes room.
  assert.equal((await s.post(`/api/pages/${pinned}`, { pin: null }, as(USER), "PATCH")).status, 200);
  assert.equal((await s.post(`/api/pages/${open.body.id}`, { pin: "1111" }, as(USER), "PATCH")).status, 200);

  // Pro: past both limits.
  for (let i = 0; i < FREE_LIVE_PAGES + 2; i++) assert.equal((await publish(s, i < 5 ? { pin: "4821" } : {}, as(OTHER))).res.status, 200);
  assert.deepEqual(await ownerPlanCounts(s.env.DB, OTHER, Date.now()), { permanent: 27, protected: 5 });
});

test("Free limits wait for billing: with billing off nobody could buy past them, so they don't apply", async () => {
  const s = setup({ billing: false });
  for (let i = 0; i < FREE_LIVE_PAGES + 1; i++) assert.equal((await publish(s, i < 4 ? { pin: "4821" } : {}, as(USER))).res.status, 200);
  // The no-account rules hold whatever billing says.
  assert.equal((await s.post("/api/publish", { html: "<p>x</p>", pin: "4821" })).status, 403);
});

test("Free entitlements: livePages 25, protectedPages 3; Pro unlimited; the funnel knows both places", () => {
  const free = entitlementsFor(null, new Date());
  assert.equal(free.livePages, 25);
  assert.equal(free.protectedPages, 3);
  const pro = entitlementsFor({ status: "active", currentPeriodEnd: new Date(Date.now() + DAY).toISOString() }, new Date());
  assert.equal(pro.livePages, null);
  assert.equal(pro.protectedPages, null);
  for (const p of LIMIT_PLACES) assert.ok((PROMPT_PLACES as readonly string[]).includes(p));
});

// --- 4. Who opened it on Free --------------------------------------------------------

test("Who opened it on Free: names on 1 recipient link per page; time, slides and alerts each visit stay Pro", () => {
  const f = OPEN_LIMITS.free;
  assert.equal(f.linksPerPage, 1);
  assert.equal(f.perRecipient, true);
  assert.equal(f.timeOnPage, false);
  assert.equal(f.slides, false);
  assert.equal(f.everyVisitAlerts, false);
  assert.equal(f.recipientAlerts, false);
});

// --- Claiming clears the 30-day expiry ------------------------------------------------

test("claim: keeping a no-account page clears its 30-day expiry; a shorter expiry its publisher chose stays", async () => {
  const s = setup();
  const thirty = await publish(s);
  const res = await s.post("/api/me/claim", { id: thirty.body.id, update_token: thirty.body.update_token }, as(USER));
  assert.equal(res.status, 200);
  const out = (await res.json()) as Json;
  assert.equal(out.expiry, "cleared");
  assert.equal(out.page.expiresAt, null);
  assert.equal(row(s, thirty.body.id).permanent, 1);
  assert.equal(row(s, thirty.body.id).expires_at, null);
  const kv = JSON.parse((await s.env.PAGES_KV.get(`page:${thirty.body.id}`)) as string);
  assert.equal(kv.permanent, true);
  assert.equal(kv.ownerId, USER);

  const hour = await publish(s, { ttl: 3600 });
  const r2 = (await (await s.post("/api/me/claim", { id: hour.body.id, update_token: hour.body.update_token }, as(USER))).json()) as Json;
  assert.equal(r2.ok, true);
  assert.equal(r2.expiry, undefined);
  assert.ok(r2.page.expiresAt);
  assert.equal(row(s, hour.body.id).permanent, 0);
});

test("claim: a Free account with 25 pages that never expire keeps the page with an expiry, and is told why", async () => {
  const s = setup();
  for (let i = 0; i < FREE_LIVE_PAGES; i++) await seedPage(s, `p${i}`, { owner: USER, permanent: true });
  const anon = await publish(s);
  const res = await s.post("/api/me/claim", { id: anon.body.id, update_token: anon.body.update_token }, as(USER));
  const out = (await res.json()) as Json;
  assert.equal(out.ok, true);
  assert.equal(out.expiry, "kept");
  assert.match(out.note, /keeps 25 pages that never expire/);
  assert.equal(row(s, anon.body.id).owner_id, USER);
  assert.equal(row(s, anon.body.id).permanent, 0);
});

test("claim: an expired 30-day page can still be kept in the restore window, and comes back; after it, it can't", async (t) => {
  // A 30-day page made under these rules, looked at 10 days after it expired.
  const made = ANON_RULES_SINCE + 3600_000;
  t.mock.timers.enable({ apis: ["Date"], now: made + ANON_MAX_MS + 10 * DAY });
  const s = setup();
  const now = Date.now();
  const token = await seedPage(s, "lapsed", { owner: null, createdAt: made, expiresAt: made + ANON_MAX_MS });
  const res = await s.post("/api/me/claim", { id: "lapsed", update_token: token }, as(USER));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Json).expiry, "cleared");
  assert.equal(row(s, "lapsed").permanent, 1);
  assert.ok(await s.env.PAGES_KV.get("page:lapsed"), "live again: its cache record is back");

  const gone = await seedPage(s, "gone", { owner: null, createdAt: now - 70 * DAY, expiresAt: now - 40 * DAY });
  assert.equal((await s.post("/api/me/claim", { id: "gone", update_token: gone }, as(USER))).status, 403);
});

// --- Restore with the update token -----------------------------------------------------

test("restore: an expired no-account page comes back for 30 days with its token; the wrong token, a live page, an owned page and the end of the window are refused", async () => {
  const s = setup();
  const now = Date.now();
  const token = await seedPage(s, "expired", { owner: null, createdAt: now - 35 * DAY, expiresAt: now - 5 * DAY });
  assert.equal((await s.call("/p/expired")).status === 200, false);

  assert.equal((await s.post("/api/pages/expired/restore", {})).status, 401);
  assert.equal((await errorOf(await s.post("/api/pages/expired/restore", { update_token: "at_wrong" }))).code, "invalid_token");

  const res = await s.post("/api/pages/expired/restore", { update_token: token });
  assert.equal(res.status, 200);
  const out = (await res.json()) as Json;
  assert.equal(out.restored, true);
  assert.ok(Math.abs(Date.parse(out.expiresAt) - (Date.now() + ANON_MAX_MS)) < 5000);
  assert.match(out.claim_url, /claim/);
  assert.match(out.expiry_note, /Restored for 30 days/);
  assert.ok(await s.env.PAGES_KV.get("page:expired"));
  assert.equal(row(s, "expired").permanent, 0);
  // Now live: nothing to restore.
  assert.equal((await errorOf(await s.post("/api/pages/expired/restore", { update_token: token }))).code, "not_expired");

  const owned = await seedPage(s, "owned", { owner: USER, createdAt: now - 35 * DAY, expiresAt: now - 5 * DAY });
  assert.equal((await errorOf(await s.post("/api/pages/owned/restore", { update_token: owned }))).code, "not_restorable");
  const late = await seedPage(s, "late", { owner: null, createdAt: now - 80 * DAY, expiresAt: now - 31 * DAY });
  const lateRes = await s.post("/api/pages/late/restore", { update_token: late });
  assert.equal(lateRes.status, 410);
  assert.equal((await errorOf(lateRes)).code, "restore_window_over");
  assert.equal((await s.post("/api/pages/nope/restore", { update_token: late })).status, 404);
});

test("the expired sweep keeps a no-account page's files for 30 days after it expires; an owned page's go as before", async () => {
  const s = setup();
  const now = Date.now();
  await seedPage(s, "anon5", { owner: null, createdAt: now - 35 * DAY, expiresAt: now - 5 * DAY });
  await seedPage(s, "anon40", { owner: null, createdAt: now - 70 * DAY, expiresAt: now - 40 * DAY });
  await seedPage(s, "own5", { owner: USER, createdAt: now - 35 * DAY, expiresAt: now - 5 * DAY });
  await seedPage(s, "live", { owner: null, createdAt: now, expiresAt: now + 5 * DAY });
  await seedPage(s, "forever", { owner: null, permanent: true, createdAt: ANON_RULES_SINCE - 100 * DAY });
  const kept = await keptPageIds(s.env.DB, ["anon5", "anon40", "own5", "live", "forever", "missing"], now, now - RESTORE_WINDOW_MS);
  assert.deepEqual([...kept].sort(), ["anon5", "forever", "live"]);
});

// --- The 7-day warnings -----------------------------------------------------------------

test("expiry warning email: owned pages entering their last week, set to run two weeks or more, once per page, one email per owner", async () => {
  const s = setup();
  const now = Date.now();
  await seedPage(s, "w1", { owner: USER, createdAt: now - 30 * DAY, expiresAt: now + 7 * DAY - 3600_000 });
  await seedPage(s, "w2", { owner: USER, createdAt: now - 60 * DAY, expiresAt: now + 6.5 * DAY });
  await seedPage(s, "short", { owner: USER, createdAt: now - 1 * DAY, expiresAt: now + 6.5 * DAY });
  await seedPage(s, "later", { owner: USER, createdAt: now - 30 * DAY, expiresAt: now + 9 * DAY });
  await seedPage(s, "anon", { owner: null, createdAt: now - 24 * DAY, expiresAt: now + 6.5 * DAY });
  await seedPage(s, "other", { owner: OTHER, createdAt: now - 30 * DAY, expiresAt: now + 6.5 * DAY });
  const found = await ownedPagesExpiringBetween(s.env.DB, now + 6 * DAY, now + 7 * DAY, WARN_MIN_SPAN_MS, 100);
  assert.deepEqual(found.map((p) => p.id).sort(), ["other", "w1", "w2"]);

  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const warned = new Set<string>();
  const deps = {
    expiring: (from: number, to: number, span: number, limit: number) => ownedPagesExpiringBetween(s.env.DB, from, to, span, limit),
    firstWarning: async (id: string) => (warned.has(id) ? false : (warned.add(id), true)),
    ownerEmail: async (uid: number) => (uid === USER ? "me@example.com" : null),
    send: async (m: { to: string; subject: string; text: string; html: string }) => { sent.push(m); },
    origin: "https://aired.sh",
  };
  const r = await sendExpiryWarnings(deps, now);
  assert.deepEqual(r, { looked: 3, emailed: 1, pages: 2 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "me@example.com");
  assert.equal(sent[0]!.subject, "2 of your aired pages expire in a week");
  assert.match(sent[0]!.text, /w1: expires/);
  assert.match(sent[0]!.text, /Free keeps 25 pages that never expire/);
  // The next hourly run doesn't send again.
  assert.deepEqual(await sendExpiryWarnings(deps, now + 3600_000), { looked: 3, emailed: 0, pages: 0 });
  // Mail not set up: nothing is looked at, nothing is marked.
  assert.deepEqual(await sendExpiryWarnings({ ...deps, send: null }, now), { looked: 0, emailed: 0, pages: 0 });
  assert.equal(warningRunDue(Date.parse("2026-12-01T10:03:00Z")), true);
  assert.equal(warningRunDue(Date.parse("2026-12-01T10:05:00Z")), false);
  const one = expiryWarningEmail("a@b.co", [{ id: "x", ownerId: 1, title: "Q3 <report>", expiresAt: now + 7 * DAY }], "https://aired.sh", now);
  assert.equal(one.subject, "“Q3 <report>” expires in 7 days");
  assert.ok(!one.html.includes("<report>"), "titles are escaped in the HTML");
});

test("badge countdown: any page with an expiry shows the time left as words; a no-account page adds Sign in to keep it", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const at = (ms: number) => new Date(now + ms).toISOString();
  assert.equal(countdownText(6 * DAY + 14 * 3600_000 + 5000), "Expires in 6d 14h");
  assert.equal(countdownText(5 * 3600_000 + 20 * 60_000), "Expires in 5h 20m");
  assert.equal(countdownText(12 * 60_000 + 30_000), "Expires in 12m");
  assert.equal(countdownText(40_000), "Expires in 40s");
  assert.equal(countdownText(0), "Expired");

  const anon = renderAiredBar({ origin: "https://aired.sh", id: "x", title: "t", readCount: 1, expiresAt: at(20 * DAY + 3 * 3600_000), anonymous: true, nowMs: now });
  assert.match(anon, /<span class="__aired-exp"><span class="__aired-cd" role="timer" data-expires="\d+" title="Expires 2026-12-21 03:00 UTC"><span class="__aired-cdt">Expires in 20d 3h<\/span><span class="__aired-sr"> \(on 2026-12-21 03:00 UTC\)<\/span><\/span>/);
  assert.match(anon, /<a href="https:\/\/aired\.sh\/auth\/login\?return=%2Fdashboard"[^>]*class="__aired-keep"[^>]*>Sign in to keep it<\/a>/);
  assert.doesNotMatch(anon, /aria-live/, "not a live region: screen readers aren't interrupted every minute");

  // An owned page with an expiry: the countdown, no sign-in link. The last week is marked (amber) as well as worded.
  const owned = renderAiredBar({ origin: "https://aired.sh", id: "x", title: "t", readCount: 1, expiresAt: at(3 * DAY), anonymous: false, nowMs: now });
  assert.match(owned, /class="__aired-exp is-soon"/);
  assert.match(owned, /Expires in 3d 0h/);
  assert.doesNotMatch(owned, /Sign in to keep it/);

  // No expiry: no countdown and no script.
  const forever = renderAiredBar({ origin: "https://aired.sh", id: "x", title: "t", readCount: 1, expiresAt: null, nowMs: now });
  assert.doesNotMatch(forever, /role="timer"|data-expires/);
  assert.ok(!forever.includes(COUNTDOWN_SCRIPT));
  assert.ok(anon.includes(COUNTDOWN_SCRIPT));
});

test("badge countdown script: one timeout until the words change, none while the tab is hidden, catching up when shown", async () => {
  const at = 2 * DAY + 5 * 3600_000 + 30 * 60_000;
  let clock = 0;
  const timers: Array<{ id: number; fn: () => void; ms: number }> = [];
  let nextId = 1;
  const listeners: Record<string, () => void> = {};
  const words = { textContent: "" };
  const classes = new Set<string>();
  const box = { classList: { toggle: (c: string, on: boolean) => (on ? classes.add(c) : classes.delete(c)) } };
  const cd = { getAttribute: () => String(at), querySelector: () => words, parentNode: box };
  const document = { hidden: false, querySelector: () => cd, addEventListener: (ev: string, fn: () => void) => { listeners[ev] = fn; } };
  const sandbox = {
    document,
    Date: { now: () => clock },
    setTimeout: (fn: () => void, ms: number) => { const id = nextId++; timers.push({ id, fn, ms }); return id; },
    clearTimeout: (id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Number,
    Math,
  };
  const code = /<script>([\s\S]*)<\/script>/.exec(COUNTDOWN_SCRIPT)![1]!;
  new Function(...Object.keys(sandbox), code)(...Object.values(sandbox));

  assert.equal(words.textContent, "Expires in 2d 5h");
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 30 * 60_000 + 20, "wakes when the hour changes, not every second");
  assert.equal(classes.has("is-soon"), true);

  // Hidden: the timer goes and nothing runs.
  document.hidden = true;
  listeners.visibilitychange!();
  assert.equal(timers.length, 0);
  // Shown again a day later: it catches up at once and sets one new timer.
  clock = DAY + 5 * 3600_000 + 30 * 60_000 + 10_000;
  document.hidden = false;
  listeners.visibilitychange!();
  assert.equal(words.textContent, "Expires in 23h 59m");
  assert.equal(timers.length, 1);
  assert.ok(timers[0]!.ms <= 60_000 + 20, "each minute in the last day");

  // The last minute ticks each second (running its timer), then it says Expired and stops.
  clock = at - 30_000;
  timers.shift()!.fn();
  assert.equal(words.textContent, "Expires in 30s");
  assert.equal(timers.length, 1);
  assert.ok(timers[0]!.ms <= 1020);
  clock = at + 1;
  timers.shift()!.fn();
  assert.equal(words.textContent, "Expired");
  assert.equal(timers.length, 0);
});

// --- The rules themselves ---------------------------------------------------------------

test("free-limits: ttl caps, update ceilings, set_options bounds, which claims clear and what can be restored", () => {
  assert.deepEqual(anonTtl({}), { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: false });
  assert.deepEqual(anonTtl({ permanent: true }), { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: true });
  assert.deepEqual(anonTtl({ ttl: 3600 }), { ttlSeconds: 3600, capped: false });
  assert.deepEqual(anonTtl({ ttl: 31 * 86400 }), { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: true });
  assert.deepEqual(anonTtl({ permanent: false, ttl: 0 }), { ttlSeconds: ANON_MAX_TTL_SECONDS, capped: false });

  const now = ANON_RULES_SINCE + 100 * DAY;
  const fresh = { ownerId: null, permanent: false, createdAt: now - 2 * DAY, expiresAt: now + 28 * DAY };
  assert.equal(expiryAfterUpdate(fresh, now), now + 28 * DAY);
  assert.equal(expiryAfterUpdate({ ...fresh, createdAt: now - 26 * DAY, expiresAt: now + DAY }, now), now + 4 * DAY);
  assert.equal(expiryAfterUpdate({ ...fresh, ownerId: USER, expiresAt: now + DAY }, now), now + 7 * DAY);
  assert.equal(expiryAfterUpdate({ ...fresh, permanent: true, expiresAt: null }, now), null);
  assert.equal(expiryAfterUpdate({ ...fresh, createdAt: ANON_RULES_SINCE - DAY, expiresAt: now + DAY }, now), now + 7 * DAY);

  assert.equal(anonExpiryAllowed(fresh, { permanent: true }, now), false);
  assert.equal(anonExpiryAllowed({ ...fresh, permanent: true, expiresAt: null }, { permanent: true }, now), true);
  assert.equal(anonExpiryAllowed(fresh, { ttlSeconds: 28 * 86400 }, now), true);
  assert.equal(anonExpiryAllowed(fresh, { ttlSeconds: 29 * 86400 }, now), false);
  assert.equal(anonExpiryAllowed({ ...fresh, ownerId: USER }, { permanent: true }, now), true);

  assert.equal(claimClearsExpiry({ ownerId: null, permanent: false, createdAt: now, expiresAt: now + ANON_MAX_MS }), true);
  assert.equal(claimClearsExpiry({ ownerId: null, permanent: false, createdAt: now, expiresAt: now + 3600_000 }), false);
  assert.equal(claimClearsExpiry({ ownerId: null, permanent: false, createdAt: ANON_RULES_SINCE - DAY, expiresAt: ANON_RULES_SINCE + 29 * DAY }), false);

  const expired = { ownerId: null, permanent: false, createdAt: now - 40 * DAY, expiresAt: now - 10 * DAY, deletedAt: null };
  assert.equal(restorable(expired, now), true);
  assert.equal(restorable({ ...expired, expiresAt: now - 31 * DAY }, now), false);
  assert.equal(restorable({ ...expired, deletedAt: now }, now), false);
  assert.equal(restorable({ ...expired, ownerId: USER }, now), false);
  assert.equal(filesKeptUntil({ ownerId: null, expiresAt: now }), now + RESTORE_WINDOW_MS);
  assert.equal(filesKeptUntil({ ownerId: USER, expiresAt: now }), now);
});
