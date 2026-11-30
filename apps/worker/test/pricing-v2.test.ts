import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";

const F = await import("../src/lib/founding.ts");
const W = await import("../src/lib/team-waitlist.ts");
const E = await import("../src/lib/email-key.ts");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");
const { upgrade } = await import("../src/routes/billing.ts");

// A fixed clock inside the offer window, so these tests don't change meaning
// after 31 Jan 2027. `later` moves it forward.
const START = Date.parse("2026-12-10T12:00:00Z");
let skew = 0;
Date.now = () => START + skew;
const later = (ms: number) => { skew += ms; };
const resetClock = () => { skew = 0; };
const DAY = 86_400_000;

// Workers have crypto.subtle.timingSafeEqual (the admin token check); Node doesn't.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
if (subtle.timingSafeEqual === undefined) {
  const { timingSafeEqual } = await import("node:crypto");
  subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

/** The test D1 can't bind one value to a repeated ?1 (findUidByCustomer uses it); D1 can. */
function numberedParams(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "prepare") return Reflect.get(target, prop);
      return (q: string) => {
        if (!/\?1\b/.test(q) || /\?2\b/.test(q)) return target.prepare(q);
        const times = (q.match(/\?1\b/g) ?? []).length;
        const stmt = target.prepare(q.replace(/\?1\b/g, "?"));
        const bind = stmt.bind.bind(stmt);
        (stmt as { bind: unknown }).bind = (v: unknown) => bind(...Array(times).fill(v));
        return stmt;
      };
    },
  });
}

const ADMIN = "a".repeat(40);
/** The harness SESSION_SECRET (helpers/api-app.ts), which the founding email hash is keyed with. */
const SECRET = "x".repeat(32);
type Json = Record<string, any>;
let netCounter = 0;
/** A fresh network per call (its own IPv6 /64), so the waitlist limiter starts empty. */
const freshIp = () => `2001:db8:${(++netCounter).toString(16)}:1::1`;

function setup(opts: { founding?: boolean } = {}) {
  resetClock();
  const api = setupApi({ routes: (app) => { app.route("/", upgrade as never); } });
  const env = api.env as Record<string, any>;
  env.DB = numberedParams(env.DB);
  env.ADMIN_TOKEN = ADMIN;
  env.SITE_ORIGIN = "https://aired.test";
  if (opts.founding !== false) {
    env.BILLING_ENABLED = "1";
    env.STRIPE_SECRET_KEY = "rk_test_x";
    env.STRIPE_PRICE_MONTHLY = "price_m";
    env.STRIPE_PRICE_YEARLY = "price_y";
    env.STRIPE_FOUNDING_COUPON = "founding-pro";
    env.STRIPE_API_BASE = "https://stripe.test";
  }
  const user = (uid: number, email: string | null = `u${uid}@example.com`) =>
    api.raw.prepare("INSERT OR IGNORE INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(uid, email, `U${uid}`, `u${uid}`, new Date(START).toISOString());
  const web = (uid: number) => ({ "X-Test-User": String(uid), "X-Test-Via": "cookie", "X-Aired-Request": "1" });
  const status = async (uid?: number) => (await (await api.call("/api/billing/status", { headers: uid ? web(uid) : {} })).json()) as Json;
  const join = (body: Json, headers: Record<string, string> = {}) => api.post("/api/billing/team-waitlist", body, { "CF-Connecting-IP": freshIp(), ...headers });
  const rows = () => (api.raw.prepare("SELECT email_key, email, domain, user_id, added_by, editors FROM team_waitlist ORDER BY email_key").all() as Json[]).map((r) => ({ ...r }));
  const count = (sql: string) => Number((api.raw.prepare(sql).get() as Json).n);
  return { ...api, env, user, web, status, join, rows, count };
}

// --- Email keys -------------------------------------------------------------------

test("email key: one key per inbox (case, +tag, Gmail dots, googlemail, invisible characters)", () => {
  assert.equal(E.normaliseEmail("  Ada@Example.COM "), "ada@example.com");
  assert.equal(E.normaliseEmail("a​da@exa‍mple.com"), "ada@example.com");
  assert.equal(E.emailKey("J.Doe+aired@GoogleMail.com"), "jdoe@gmail.com");
  assert.equal(E.emailKey("jdoe@gmail.com"), "jdoe@gmail.com");
  assert.equal(E.emailKey("first.last+team@agency.io"), "first.last@agency.io");
  assert.equal(E.emailKey("+tag@agency.io"), "+tag@agency.io", "a leading + isn't a tag");
  for (const bad of ["", "not-an-email", "a@b", "a b@example.com", `${"x".repeat(250)}@example.com`, null, 7]) {
    assert.equal(E.emailKey(bad), null, String(bad));
  }
});

// --- Team waitlist ---------------------------------------------------------------

test("waitlist: joins signed out, stored under its key with the address as typed", async () => {
  const s = setup({ founding: false });
  const res = await s.join({ email: "  Ada.Lee+team@Example.COM ", editors: 6 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { joined: true });
  assert.deepEqual(s.rows(), [{ email_key: "ada.lee@example.com", email: "ada.lee+team@example.com", domain: "example.com", user_id: null, added_by: null, editors: 6 }]);
});

test("waitlist: Gmail variants of one inbox are one row", async () => {
  const s = setup({ founding: false });
  for (const email of ["jane.doe@gmail.com", "JaneDoe+1@googlemail.com", "j.a.n.e.d.o.e+x@gmail.com", "jane​doe@gmail.com"]) {
    assert.equal((await s.join({ email })).status, 200);
  }
  assert.deepEqual(s.rows().map((r) => r.email_key), ["janedoe@gmail.com"]);
});

test("waitlist: only the signed-in owner of an address can link it or change it", async () => {
  const s = setup({ founding: false });
  s.user(5, "Ada@Example.com");
  s.user(6, "mallory@evil.io");
  await s.join({ email: "ada@example.com", editors: 3 });
  // Someone else, signed in, re-submits Ada's address: nothing changes.
  const other = await s.join({ email: "ada@example.com", editors: 999 }, s.web(6));
  assert.equal(other.status, 200);
  assert.deepEqual(await other.json(), { joined: true });
  assert.deepEqual(s.rows()[0], { email_key: "ada@example.com", email: "ada@example.com", domain: "example.com", user_id: null, added_by: null, editors: 3 });
  // Ada herself, signed in: linked (confirmed) and the size updated.
  await s.join({ email: "ADA@example.com", editors: "8" }, s.web(5));
  assert.deepEqual(s.rows()[0], { email_key: "ada@example.com", email: "ada@example.com", domain: "example.com", user_id: 5, added_by: null, editors: 8 });
  // Signed in with no email in the body uses the account's own, confirmed.
  s.user(7, "Seven@Studio.co");
  await s.join({}, s.web(7));
  assert.deepEqual(s.rows().find((r) => r.email_key === "seven@studio.co"), { email_key: "seven@studio.co", email: "seven@studio.co", domain: "studio.co", user_id: 7, added_by: null, editors: null });
  // A different address added while signed in records who added it, unconfirmed.
  await s.join({ email: "boss@studio.co" }, s.web(7));
  assert.deepEqual(s.rows().find((r) => r.email_key === "boss@studio.co"), { email_key: "boss@studio.co", email: "boss@studio.co", domain: "studio.co", user_id: null, added_by: 7, editors: null });
  // The boss confirms it: it's theirs now, and no longer tied to who added it.
  s.user(10, "Boss@Studio.co");
  await s.join({}, s.web(10));
  assert.deepEqual(s.rows().find((r) => r.email_key === "boss@studio.co"), { email_key: "boss@studio.co", email: "boss@studio.co", domain: "studio.co", user_id: 10, added_by: null, editors: null });
  await deleteAccountRows(s.env.DB, 7);
  assert.ok(s.rows().some((r) => r.email_key === "boss@studio.co"), "deleting the account that added it leaves the confirmed row");
  assert.ok(!s.rows().some((r) => r.email_key === "seven@studio.co"), "the deleted account's own row goes");
});

test("waitlist: account deletion by added_by skips rows someone else has confirmed", async () => {
  const s = setup({ founding: false });
  s.raw.prepare("INSERT INTO team_waitlist (email_key, email, domain, user_id, added_by, created_at) VALUES ('a@co.io', 'a@co.io', 'co.io', 20, 7, 1), ('b@co.io', 'b@co.io', 'co.io', NULL, 7, 1)").run();
  await deleteAccountRows(s.env.DB, 7);
  assert.deepEqual(s.rows().map((r) => r.email_key), ["a@co.io"]);
});

test("waitlist: refuses a malformed email and a bad team size; a filled hidden field stores nothing", async () => {
  const s = setup({ founding: false });
  for (const body of [{}, { email: "" }, { email: "not-an-email" }, { email: "a@b" }, { email: "ok@example.com", editors: 0 }, { email: "ok@example.com", editors: 1001 }]) {
    assert.equal((await s.join(body)).status, 400, JSON.stringify(body));
  }
  const trap = await s.join({ email: "bot@example.com", website: "http://spam" });
  assert.equal(trap.status, 200);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM team_waitlist"), 0);
});

test("waitlist: 5 an hour per network; rotating addresses inside one IPv6 /64 doesn't help", async () => {
  const s = setup({ founding: false });
  for (let i = 1; i <= 5; i++) {
    const res = await s.post("/api/billing/team-waitlist", { email: `p${i}@example.com` }, { "CF-Connecting-IP": `2001:db8:ffff:1::${i}` });
    assert.equal(res.status, 200, `request ${i}`);
  }
  const sixth = await s.post("/api/billing/team-waitlist", { email: "p6@example.com" }, { "CF-Connecting-IP": "2001:db8:ffff:1:abcd::9" });
  assert.equal(sixth.status, 429);
  const elsewhere = await s.post("/api/billing/team-waitlist", { email: "p7@example.com" }, { "CF-Connecting-IP": "2001:db8:ffff:2::1" });
  assert.equal(elsewhere.status, 200, "another /64 has its own bucket");
});

test("waitlist: 20 new a day per company domain (more for free mail), then the same 503 for new and known addresses", async () => {
  const s = setup({ founding: false });
  for (let i = 0; i < W.WAITLIST_PER_DOMAIN_DAY; i++) assert.equal((await s.join({ email: `x${i}@fake-co.io` })).status, 200);
  assert.equal((await s.join({ email: "new@fake-co.io" })).status, 503);
  assert.equal((await s.join({ email: "x1@fake-co.io" })).status, 503, "a known address answers the same as a new one");
  assert.equal((await s.join({ email: "someone@other-co.io" })).status, 200, "other domains aren't affected");
  for (let i = 0; i < W.WAITLIST_PER_DOMAIN_DAY + 5; i++) assert.equal((await s.join({ email: `g${i}@gmail.com` })).status, 200);
  // The cap counts unconfirmed rows only, and the owner of an address, signed in with it, always gets through.
  s.user(8, "Real.Person@fake-co.io");
  assert.equal((await s.join({}, s.web(8))).status, 200, "the owner joins on a full domain");
  assert.deepEqual(s.rows().find((r) => r.email_key === "real.person@fake-co.io"), { email_key: "real.person@fake-co.io", email: "real.person@fake-co.io", domain: "fake-co.io", user_id: 8, added_by: null, editors: null });
  s.user(9, "x1@fake-co.io");
  assert.equal((await s.join({ editors: 4 }, s.web(9))).status, 200, "an owner confirming a listed address on a full domain");
  assert.equal(s.rows().find((r) => r.email_key === "x1@fake-co.io")!.user_id, 9);
  // Confirming x1 took it out of the unconfirmed count: one more unconfirmed address fits, then the cap holds again.
  assert.equal((await s.join({ email: "one-more@fake-co.io" })).status, 200);
  assert.equal((await s.join({ email: "still-new@fake-co.io" })).status, 503);
  later(DAY);
  assert.equal((await s.join({ email: "new@fake-co.io" })).status, 200, "the next day it opens again");
});

test("waitlist: new rows stop at the daily cap for everyone, and known addresses get the same answer", async () => {
  const s = setup({ founding: false });
  const insert = s.raw.prepare("INSERT INTO team_waitlist (email_key, email, domain, created_at) VALUES (?, ?, ?, ?)");
  for (let i = 0; i < W.WAITLIST_PER_DAY; i++) insert.run(`f${i}@d${i % 50}.com`, `f${i}@d${i % 50}.com`, `d${i % 50}.com`, START - 1000);
  assert.equal((await s.join({ email: "late@example.com" })).status, 503);
  assert.equal((await s.join({ email: "f1@d1.com" })).status, 503);
  later(DAY);
  assert.equal((await s.join({ email: "late@example.com" })).status, 200);
});

test("waitlist: deleted with the account, by who added it, who owns it, and the account's email keys", async () => {
  const s = setup({ founding: false });
  s.user(9, "Jane.Doe@GMAIL.com");
  s.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, created_at) VALUES ('github', 'gh9', 9, 'Nine@Example.com', '2026-12-01')").run();
  await s.join({ email: "work9@agency.io" }, s.web(9));       // added by 9
  await s.join({ email: "janedoe+team@gmail.com" });            // the account email's key, signed out
  await s.join({ email: "nine@example.com" });                  // an identity email, signed out
  await s.join({ email: "someone@else.io" });
  s.raw.prepare("INSERT INTO founding_pro (email_hash, user_id, held_at, claimed_at, checkout_id) VALUES ('claimed', 9, 1, 1, 'cs_9')").run();
  await deleteAccountRows(s.env.DB, 9);
  assert.deepEqual(s.rows().map((r) => r.email_key), ["someone@else.io"]);
  // A claimed founding place keeps only the hash and dates.
  assert.deepEqual({ ...(s.raw.prepare("SELECT email_hash, user_id, checkout_id, claimed_at FROM founding_pro").get() as Json) }, { email_hash: "claimed", user_id: null, checkout_id: null, claimed_at: 1 });
});

test("waitlist: entries older than 12 months are pruned", async () => {
  const s = setup({ founding: false });
  await s.join({ email: "old@agency.io" });
  later(W.WAITLIST_KEEP_MS - 1000);
  await s.join({ email: "new@agency.io" });
  later(2000);
  assert.equal(await W.pruneWaitlist(s.env.DB, Date.now()), 1);
  assert.deepEqual(s.rows().map((r) => r.email_key), ["new@agency.io"]);
});

test("waitlist admin view: counts only, confirmed companies apart, needs the token", async () => {
  const s = setup({ founding: false });
  s.user(3, "a@agency.io");
  await s.join({ email: "a@agency.io" }, s.web(3));
  await s.join({ email: "b@agency.io" });
  await s.join({ email: "c@gmail.com" });
  await s.join({ email: "d@studio.co" });
  assert.equal((await s.call("/api/admin/team-waitlist")).status, 404);
  const res = await s.call("/api/admin/team-waitlist", { headers: { "X-Admin-Token": ADMIN } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Json;
  assert.deepEqual(body, { total: 4, confirmed: 1, companies: 2, companies_confirmed: 1, last_7_days: 4, by_day: [{ day: "2026-12-10", n: 4 }] });
});

// --- Founding Pro: config, cap, end date, holds -------------------------------------

test("founding: off and absent from status unless the coupon is set (billing on, yearly price set)", async () => {
  const s = setup();
  delete s.env.STRIPE_FOUNDING_COUPON;
  assert.equal((await s.status()).founding, null);
  s.env.STRIPE_FOUNDING_COUPON = "founding-pro";
  delete s.env.STRIPE_PRICE_YEARLY;
  assert.equal((await s.status()).founding, null);
  s.env.STRIPE_PRICE_YEARLY = "price_y";
  s.env.BILLING_ENABLED = "0";
  assert.equal((await s.status()).founding, null);
  s.env.STRIPE_FOUNDING_COUPON = "not a coupon id!";
  s.env.BILLING_ENABLED = "1";
  assert.equal((await s.status()).founding, null);
});

test("founding: status shows the offer; eligible only signed in with an email", async () => {
  const s = setup();
  assert.deepEqual((await s.status()).founding, { price: 79, renews: 108, cap: 50, left: 50, endsAt: "2027-02-01T00:00:00.000Z", eligible: false });
  s.user(4);
  assert.equal((await s.status(4)).founding.eligible, true);
  s.user(5, null);
  assert.equal((await s.status(5)).founding.eligible, false, "no email, no place");
});

test("founding: ends at the end of 31 Jan 2027, whatever the places left", async () => {
  const s = setup();
  later(F.FOUNDING_ENDS_AT - START - 1);
  assert.notEqual((await s.status()).founding, null, "still on in the last millisecond of 31 Jan");
  later(1);
  assert.equal((await s.status()).founding, null);
  assert.equal(F.foundingOn(s.env, Date.now()), false);
});

test("founding: claimed places and live holds count toward the cap of 50; holds lapse after 31 minutes", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  for (let uid = 100; uid < 148; uid++) await F.claimFoundingPlace(db, uid, `h${uid}`, `cs_${uid}`, START);
  assert.equal((await F.holdFoundingPlace(db, 200, "h200", START))?.heldAt, START);
  assert.equal((await s.status()).founding.left, 1);
  assert.equal((await F.holdFoundingPlace(db, 201, "h201", START))?.heldAt, START, "the 50th place");
  assert.equal(await F.holdFoundingPlace(db, 202, "h202", START), null, "past the cap");
  assert.equal((await s.status()).founding, null, "no places left: the offer disappears");
  assert.notEqual(await F.holdFoundingPlace(db, 201, "h201", START + 1000), null, "your own hold refreshes at the cap");
  later(F.FOUNDING_HOLD_MS + 1001);
  assert.equal(await F.foundingTaken(db, Date.now()), 48);
  assert.notEqual(await F.holdFoundingPlace(db, 202, "h202", Date.now()), null);
});

test("founding: one account gets 3 founding checkouts, then no more holds", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  s.user(4);
  for (let i = 0; i < F.FOUNDING_MAX_HOLDS; i++) assert.notEqual(await F.holdFoundingPlace(db, 4, "h4", START + i), null, `try ${i + 1}`);
  assert.equal(await F.holdFoundingPlace(db, 4, "h4", START + 10), null);
  later(F.FOUNDING_HOLD_MS + 100);
  assert.equal(await F.holdFoundingPlace(db, 4, "h4", Date.now()), null, "still refused once the hold lapses");
  assert.equal(await F.foundingTaken(db, Date.now()), 0, "and it no longer takes a place");
  s.raw.prepare("UPDATE founding_pro SET email_hash = ? WHERE user_id = 4").run(await F.foundingEmailHash("u4@example.com", SECRET));
  assert.equal((await s.status(4)).founding.eligible, false);
});

test("founding: one place per inbox, across accounts and after deleting the account", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  const hash = await F.foundingEmailHash("Jane.Doe@gmail.com", SECRET);
  assert.equal(hash, await F.foundingEmailHash("janedoe+aired@googlemail.com", SECRET));
  assert.notEqual(await F.holdFoundingPlace(db, 4, hash, START), null);
  assert.equal(await F.holdFoundingPlace(db, 5, hash, START), null, "a second account with the same inbox");
  await F.claimFoundingPlace(db, 4, hash, "cs_4", START);
  s.user(4, "Jane.Doe@gmail.com");
  await deleteAccountRows(db, 4);
  assert.equal(await F.holdFoundingPlace(db, 6, hash, START + 10), null, "a new account after deleting the first");
  assert.equal(await F.foundingTaken(db, START + 10), 1, "the claimed place still counts");
  assert.equal(await F.holdFoundingPlace(db, 7, null, START), null, "no email, no hold");
});

test("founding: an account that claimed can't hold or claim again", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  s.user(4);
  await F.claimFoundingPlace(db, 4, "h4", "cs_first", START);
  assert.equal(await F.holdFoundingPlace(db, 4, "h4", START + 10), null);
  await F.claimFoundingPlace(db, 4, "h4", "cs_second", START + 20);
  assert.deepEqual({ ...(s.raw.prepare("SELECT checkout_id, claimed_at FROM founding_pro WHERE user_id = 4").get() as Json) }, { checkout_id: "cs_first", claimed_at: START });
});

test("founding: a failed attempt puts back the hold it replaced, leaves newer ones alone, and still counts as a try", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  const first = (await F.holdFoundingPlace(db, 4, "h4", START))!;
  assert.deepEqual(first, { heldAt: START, previous: null });
  const second = (await F.holdFoundingPlace(db, 4, "h4", START + 500))!;
  assert.deepEqual(second, { heldAt: START + 500, previous: START });
  // The second attempt fails: the first session (still payable) keeps its place, with its own expiry.
  await F.releaseFoundingHold(db, 4, second);
  assert.equal(Number((s.raw.prepare("SELECT held_at AS n FROM founding_pro WHERE user_id = 4").get() as Json).n), START);
  assert.equal(await F.foundingTaken(db, START + 600), 1);
  assert.equal(await F.foundingTaken(db, START + F.FOUNDING_HOLD_MS + 1), 0, "and it lapses when the first session does");
  // A stale release (the first attempt's) doesn't touch a newer hold.
  const third = (await F.holdFoundingPlace(db, 4, "h4", START + 700))!;
  await F.releaseFoundingHold(db, 4, first);
  assert.equal(Number((s.raw.prepare("SELECT held_at AS n FROM founding_pro WHERE user_id = 4").get() as Json).n), START + 700);
  // Releasing the only hold an account ever had frees the place.
  const other = (await F.holdFoundingPlace(db, 5, "h5", START))!;
  await F.releaseFoundingHold(db, 5, other);
  assert.equal(Number((s.raw.prepare("SELECT held_at AS n FROM founding_pro WHERE user_id = 5").get() as Json).n), 0);
  assert.equal(Number((s.raw.prepare("SELECT holds AS n FROM founding_pro WHERE user_id = 4").get() as Json).n), 3, "every attempt counted");
  void third;
});

test("founding: the email hash is an HMAC with the server secret, not a plain hash", async () => {
  const { keyedHash } = await import("../src/lib/visitor-key.ts");
  const a = await F.foundingEmailHash("Jane.Doe+x@gmail.com", SECRET);
  assert.equal(a, await keyedHash(SECRET, "founding-email", "janedoe@gmail.com"));
  assert.notEqual(a, await F.foundingEmailHash("janedoe@gmail.com", "y".repeat(32)), "another secret, another id");
  assert.equal(await F.foundingEmailHash("janedoe@gmail.com", undefined), null, "no secret, no id");
  assert.equal(await F.foundingEmailHash("janedoe@gmail.com", "short"), null);
});

test("founding: housekeeping drops holds after the offer, and deleted accounts' hashes a year later", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  s.user(1);
  await F.claimFoundingPlace(db, 1, "live", "cs_1", START);
  await F.claimFoundingPlace(db, 2, "gone", "cs_2", START);
  s.raw.exec("UPDATE founding_pro SET user_id = NULL WHERE email_hash = 'gone'");
  await F.holdFoundingPlace(db, 3, "held", START);
  assert.equal(await F.pruneFounding(db, START), 0, "nothing before the offer ends");
  assert.equal(await F.pruneFounding(db, F.FOUNDING_ENDS_AT), 1, "the unpaid hold");
  assert.equal(await F.pruneFounding(db, F.FOUNDING_ENDS_AT + 365 * DAY), 1, "the deleted account's hash");
  assert.deepEqual((s.raw.prepare("SELECT email_hash FROM founding_pro").all() as Json[]).map((r) => r.email_hash), ["live"]);
});

test("founding: foundingCheckoutOf reads the marker or the coupon, nothing else", () => {
  const evt = (object: Json, type = "checkout.session.completed") => ({ type, data: { object } });
  assert.deepEqual(F.foundingCheckoutOf(evt({ id: "cs_1", mode: "subscription", customer: "cus_1", client_reference_id: "4", metadata: { founding: "1" } }), "founding-pro"), { checkoutId: "cs_1", customerId: "cus_1", clientReferenceId: "4" });
  assert.equal(F.foundingCheckoutOf(evt({ id: "cs_2", discounts: [{ coupon: "founding-pro" }] }), "founding-pro")?.checkoutId, "cs_2");
  assert.equal(F.foundingCheckoutOf(evt({ id: "cs_3", discounts: [{ coupon: { id: "founding-pro" } }] }), "founding-pro")?.checkoutId, "cs_3");
  assert.equal(F.foundingCheckoutOf(evt({ id: "cs_4", discounts: [{ coupon: "other" }] }), "founding-pro"), null);
  assert.equal(F.foundingCheckoutOf(evt({ id: "cs_5" }), "founding-pro"), null);
  assert.equal(F.foundingCheckoutOf(evt({ id: "cs_6", metadata: { founding: "1" } }, "invoice.paid"), "founding-pro"), null);
  assert.equal(F.foundingCheckoutOf(evt({ id: "cs_7", mode: "payment", metadata: { founding: "1" } }), "founding-pro"), null);
});

// --- Founding Pro: checkout and webhook, against a stand-in Stripe -----------------

type StripeCall = { method: string; path: string; body: URLSearchParams };

function fakeStripe(opts: { refuseCoupon?: boolean } = {}) {
  const calls: StripeCall[] = [];
  let refuse = opts.refuseCoupon === true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host !== "stripe.test") return realFetch(input, init);
    const body = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : typeof init?.body === "string" ? init.body : "");
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (method === "GET" && url.pathname === "/v1/subscriptions") return json(200, { data: [] });
    if (method === "POST" && url.pathname === "/v1/customers") return json(200, { id: "cus_1" });
    if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
      if (refuse && body.has("discounts[0][coupon]")) {
        refuse = false;
        return json(400, { error: { type: "invalid_request_error", code: "resource_missing", param: "discounts[0][coupon]" } });
      }
      return json(200, { id: `cs_${calls.length}`, url: `https://checkout.stripe.test/${calls.length}` });
    }
    return json(404, { error: { type: "invalid_request_error", code: "resource_missing" } });
  }) as typeof fetch;
  const sessions = () => calls.filter((c) => c.path === "/v1/checkout/sessions");
  return { calls, sessions, restore: () => { globalThis.fetch = realFetch; } };
}

test("founding checkout: only an explicit founding: true on POST gets it; plain yearly is the normal price", async () => {
  const s = setup();
  const stripe = fakeStripe();
  try {
    s.user(4);
    assert.equal((await s.post("/api/billing/checkout", { interval: "year" }, s.web(4))).status, 200);
    assert.equal(stripe.sessions()[0]!.body.has("discounts[0][coupon]"), false, "no flag, no founding");
    assert.equal(s.count("SELECT COUNT(*) AS n FROM founding_pro"), 0, "and no hold");

    const res = await s.post("/api/billing/checkout", { interval: "year", founding: true }, s.web(4));
    assert.equal(res.status, 200);
    const y = stripe.sessions()[1]!.body;
    assert.equal(y.get("line_items[0][price]"), "price_y");
    assert.equal(y.get("discounts[0][coupon]"), "founding-pro");
    assert.equal(y.get("expires_at"), String(Math.floor((START + F.FOUNDING_HOLD_MS) / 1000)));
    assert.ok(F.FOUNDING_HOLD_MS >= 30 * 60 * 1000, "at least Stripe's 30-minute minimum");
    assert.equal(y.get("metadata[founding]"), "1");
    assert.equal(y.get("subscription_data[metadata][founding]"), "1");
    assert.equal((await s.status()).founding.left, 49, "the place is held");
  } finally {
    stripe.restore();
  }
});

test("founding checkout: GET /upgrade never holds a place, even signed in and yearly", async () => {
  const s = setup();
  const stripe = fakeStripe();
  try {
    s.user(4);
    const res = await s.call("/upgrade?interval=year&founding=1", { headers: { "X-Test-User": "4", "X-Test-Via": "cookie" } });
    assert.equal(res.status, 303);
    assert.equal(stripe.sessions()[0]!.body.has("discounts[0][coupon]"), false);
    assert.equal(s.count("SELECT COUNT(*) AS n FROM founding_pro"), 0);
  } finally {
    stripe.restore();
  }
});

test("founding checkout: monthly, past the cap, after the end, without an email or with no coupon → 409 founding_unavailable, nothing charged", async () => {
  const s = setup();
  const stripe = fakeStripe();
  try {
    const ask = async (uid: number, interval = "year") => {
      const res = await s.post("/api/billing/checkout", { interval, founding: true }, s.web(uid));
      const body = (await res.json()) as Json;
      return { status: res.status, code: body.error?.code ?? body.code };
    };
    s.user(4);
    assert.deepEqual(await ask(4, "month"), { status: 409, code: "founding_unavailable" });
    const db = s.env.DB as D1Database;
    for (let uid = 100; uid < 150; uid++) await F.claimFoundingPlace(db, uid, `h${uid}`, `cs_${uid}`, START);
    assert.deepEqual(await ask(4), { status: 409, code: "founding_unavailable" }, "cap reached");
    s.raw.exec("DELETE FROM founding_pro");
    s.user(5, null);
    assert.deepEqual(await ask(5), { status: 409, code: "founding_unavailable" }, "no email");
    later(F.FOUNDING_ENDS_AT - START);
    assert.deepEqual(await ask(4), { status: 409, code: "founding_unavailable" }, "offer ended");
    resetClock();
    delete s.env.STRIPE_FOUNDING_COUPON;
    assert.deepEqual(await ask(4), { status: 409, code: "founding_unavailable" }, "no coupon set");
    assert.equal(stripe.sessions().length, 0);
    assert.equal(s.count("SELECT COUNT(*) AS n FROM founding_pro"), 0, "nothing held");
  } finally {
    stripe.restore();
  }
});

test("founding checkout: a coupon Stripe refuses gives the place back and checks out at the normal price", async () => {
  const s = setup();
  const stripe = fakeStripe({ refuseCoupon: true });
  try {
    s.user(4);
    const res = await s.post("/api/billing/checkout", { interval: "year", founding: true }, s.web(4));
    assert.equal(res.status, 200);
    const [first, second] = stripe.sessions();
    assert.equal(first!.body.get("discounts[0][coupon]"), "founding-pro");
    assert.equal(second!.body.has("discounts[0][coupon]"), false);
    assert.equal(await F.foundingTaken(s.env.DB, Date.now()), 0);
  } finally {
    stripe.restore();
  }
});

async function signedWebhook(s: ReturnType<typeof setup>, event: Json) {
  const secret = "whsec_test";
  s.env.STRIPE_WEBHOOK_SECRET = secret;
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)));
  const sig = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return s.call("/api/billing/webhook", { method: "POST", body, headers: { "Stripe-Signature": `t=${t},v1=${sig}`, "Content-Type": "application/json" } });
}

test("founding webhook: a completed founding checkout claims its place, once; a normal one doesn't", async () => {
  const s = setup();
  s.user(4);
  s.raw.prepare("INSERT INTO billing_customers (user_id, customer_id, created_at) VALUES (4, 'cus_4', '2026-12-10T00:00:00Z')").run();
  const hash = await F.foundingEmailHash("u4@example.com", SECRET);
  await F.holdFoundingPlace(s.env.DB, 4, hash, START);
  const founding = { id: "evt_f1", type: "checkout.session.completed", data: { object: { id: "cs_f", object: "checkout.session", mode: "subscription", customer: "cus_4", client_reference_id: "4", subscription: null, metadata: { uid: "4", founding: "1" } } } };
  assert.equal((await signedWebhook(s, founding)).status, 200);
  assert.deepEqual({ ...(s.raw.prepare("SELECT email_hash, claimed_at, checkout_id FROM founding_pro WHERE user_id = 4").get() as Json) }, { email_hash: hash, claimed_at: START, checkout_id: "cs_f" });
  later(2 * F.FOUNDING_HOLD_MS);
  assert.equal(await F.foundingTaken(s.env.DB, Date.now()), 1, "a claimed place outlives its hold");

  s.user(5);
  const normal = { id: "evt_n1", type: "checkout.session.completed", data: { object: { id: "cs_n", object: "checkout.session", mode: "subscription", customer: "cus_5", client_reference_id: "5", subscription: null, metadata: { uid: "5" } } } };
  assert.equal((await signedWebhook(s, normal)).status, 200);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM founding_pro WHERE user_id = 5"), 0);

  // A founding claim with no hold on record (it lapsed and was given back) is still recorded.
  s.user(6);
  const noHold = { id: "evt_f2", type: "checkout.session.completed", data: { object: { id: "cs_f6", mode: "subscription", customer: "cus_6", client_reference_id: "6", subscription: null, metadata: { founding: "1" } } } };
  assert.equal((await signedWebhook(s, noHold)).status, 200);
  assert.equal(s.count("SELECT COUNT(*) AS n FROM founding_pro WHERE user_id = 6 AND claimed_at IS NOT NULL"), 1);
});

test("founding admin view: on, claimed, held and left", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  await F.claimFoundingPlace(db, 1, "h1", "cs_1", START);
  await F.holdFoundingPlace(db, 2, "h2", START);
  const body = (await (await s.call("/api/admin/founding", { headers: { "X-Admin-Token": ADMIN } })).json()) as Json;
  assert.deepEqual(body, { on: true, coupon_set: true, cap: 50, claimed: 1, held: 1, left: 48 });
});
