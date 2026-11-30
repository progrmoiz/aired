import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";

const F = await import("../src/lib/founding.ts");
const W = await import("../src/lib/team-waitlist.ts");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");

// A fixed clock inside the offer window, so these tests don't change meaning
// after 31 Jan 2027. `later` moves it forward.
const START = Date.parse("2026-12-10T12:00:00Z");
let skew = 0;
Date.now = () => START + skew;
const later = (ms: number) => { skew += ms; };
const resetClock = () => { skew = 0; };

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
type Json = Record<string, any>;
let ipCounter = 0;
/** A fresh IP per test, so the in-memory waitlist limiter starts empty. */
const freshIp = () => `198.51.100.${++ipCounter}`;

function setup(opts: { founding?: boolean } = {}) {
  resetClock();
  const api = setupApi();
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
  return { ...api, env, user, web, status };
}

// --- Team waitlist ---------------------------------------------------------------

test("waitlist: joins signed out, with the email trimmed and lowercased", async () => {
  const s = setup({ founding: false });
  const res = await s.post("/api/billing/team-waitlist", { email: "  Ada@Example.COM ", editors: 6 }, { "CF-Connecting-IP": freshIp() });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { joined: true });
  const rows = s.raw.prepare("SELECT email, domain, user_id, editors FROM team_waitlist").all() as Json[];
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ email: "ada@example.com", domain: "example.com", user_id: null, editors: 6 }]);
});

test("waitlist: joining again answers the same and adds no row; a later sign-in links the account", async () => {
  const s = setup({ founding: false });
  const ip = freshIp();
  await s.post("/api/billing/team-waitlist", { email: "ada@example.com" }, { "CF-Connecting-IP": ip });
  const again = await s.post("/api/billing/team-waitlist", { email: "ADA@example.com", editors: "8" }, { "CF-Connecting-IP": ip, ...s.web(5) });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { joined: true });
  const rows = s.raw.prepare("SELECT email, user_id, editors FROM team_waitlist").all() as Json[];
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ email: "ada@example.com", user_id: 5, editors: 8 }]);
});

test("waitlist: refuses a missing or malformed email and a bad team size", async () => {
  const s = setup({ founding: false });
  const ip = freshIp();
  for (const body of [{}, { email: "" }, { email: "not-an-email" }, { email: "a@b" }, { email: "a b@example.com" }, { email: `${"x".repeat(250)}@example.com` }]) {
    const res = await s.post("/api/billing/team-waitlist", body, { "CF-Connecting-IP": freshIp() });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const bad = await s.post("/api/billing/team-waitlist", { email: "ok@example.com", editors: 0 }, { "CF-Connecting-IP": ip });
  assert.equal(bad.status, 400);
  assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM team_waitlist").get() as Json).n, 0);
});

test("waitlist: a filled-in hidden field looks joined but stores nothing", async () => {
  const s = setup({ founding: false });
  const res = await s.post("/api/billing/team-waitlist", { email: "bot@example.com", website: "http://spam" }, { "CF-Connecting-IP": freshIp() });
  assert.equal(res.status, 200);
  assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM team_waitlist").get() as Json).n, 0);
});

test("waitlist: 5 an hour per IP, then 429", async () => {
  const s = setup({ founding: false });
  const ip = freshIp();
  for (let i = 0; i < 5; i++) {
    const res = await s.post("/api/billing/team-waitlist", { email: `p${i}@example.com` }, { "CF-Connecting-IP": ip });
    assert.equal(res.status, 200, `request ${i + 1}`);
  }
  const sixth = await s.post("/api/billing/team-waitlist", { email: "p6@example.com" }, { "CF-Connecting-IP": ip });
  assert.equal(sixth.status, 429);
});

test("waitlist: new rows stop at the daily cap, inside the insert", async () => {
  const s = setup({ founding: false });
  const insert = s.raw.prepare("INSERT INTO team_waitlist (email, domain, created_at) VALUES (?, 'x.com', ?)");
  for (let i = 0; i < W.WAITLIST_PER_DAY; i++) insert.run(`f${i}@x.com`, START - 1000);
  const res = await s.post("/api/billing/team-waitlist", { email: "late@example.com" }, { "CF-Connecting-IP": freshIp() });
  assert.equal(res.status, 503);
  // An address already on the list still gets its normal answer.
  const known = await s.post("/api/billing/team-waitlist", { email: "f1@x.com" }, { "CF-Connecting-IP": freshIp() });
  assert.equal(known.status, 200);
  later(86_400_000);
  const tomorrow = await s.post("/api/billing/team-waitlist", { email: "late@example.com" }, { "CF-Connecting-IP": freshIp() });
  assert.equal(tomorrow.status, 200);
});

test("waitlist: signed in with no email in the body uses the account's", async () => {
  const s = setup({ founding: false });
  const r = W.parseWaitlist({}, "Me@Work.io");
  assert.deepEqual(r, { ok: true, input: { email: "me@work.io", editors: null } });
  assert.deepEqual(W.parseWaitlist({}, null), { ok: false, error: "Enter a valid email address" });
  void s;
});

test("waitlist: deleted with the account, by account id and by the account's email", async () => {
  const s = setup({ founding: false });
  s.user(9, "Nine@Example.com");
  await s.post("/api/billing/team-waitlist", { email: "work9@agency.io" }, { "CF-Connecting-IP": freshIp(), ...s.web(9) });
  await s.post("/api/billing/team-waitlist", { email: "nine@example.com" }, { "CF-Connecting-IP": freshIp() });
  await s.post("/api/billing/team-waitlist", { email: "someone@else.io" }, { "CF-Connecting-IP": freshIp() });
  await W.joinWaitlist(s.env.DB, { email: "x@y.io", editors: null }, null, START);
  s.raw.prepare("INSERT INTO founding_pro (user_id, held_at, claimed_at) VALUES (9, 1, 1)").run();
  await deleteAccountRows(s.env.DB, 9);
  const left = (s.raw.prepare("SELECT email FROM team_waitlist ORDER BY email").all() as Json[]).map((r) => r.email);
  assert.deepEqual(left, ["someone@else.io", "x@y.io"]);
  assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM founding_pro").get() as Json).n, 0);
});

test("waitlist admin view: counts only, companies exclude free mail, needs the token", async () => {
  const s = setup({ founding: false });
  for (const [email, uid] of [["a@agency.io", 3], ["b@agency.io", null], ["c@gmail.com", null], ["d@studio.co", null]] as const) {
    await W.joinWaitlist(s.env.DB, { email, editors: null }, uid, START);
  }
  assert.equal((await s.call("/api/admin/team-waitlist")).status, 404);
  const res = await s.call("/api/admin/team-waitlist", { headers: { "X-Admin-Token": ADMIN } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Json;
  assert.equal(body.total, 4);
  assert.equal(body.companies, 2);
  assert.equal(body.signed_in, 1);
  assert.equal(body.last_7_days, 4);
  assert.deepEqual(body.by_day, [{ day: "2026-12-10", n: 4 }]);
  assert.ok(!JSON.stringify(body).includes("@"), "no addresses in the admin view");
});

// --- Founding Pro: config, cap and end date -------------------------------------------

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

test("founding: status shows the price, places left and the end date while on", async () => {
  const s = setup();
  const signedOut = (await s.status()).founding;
  assert.deepEqual(signedOut, { price: 79, renews: 108, cap: 50, left: 50, endsAt: "2027-02-01T00:00:00.000Z", eligible: false });
  s.user(4);
  assert.equal((await s.status(4)).founding.eligible, true);
});

test("founding: ends at the end of 31 Jan 2027, whatever the places left", async () => {
  const s = setup();
  later(F.FOUNDING_ENDS_AT - START - 1);
  assert.notEqual((await s.status()).founding, null, "still on in the last millisecond of 31 Jan");
  later(1);
  assert.equal((await s.status()).founding, null);
  assert.equal(F.foundingOn(s.env, Date.now()), false);
});

test("founding: claimed places and live holds count toward the cap of 50; holds lapse after an hour", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  for (let uid = 100; uid < 148; uid++) await F.claimFoundingPlace(db, uid, `cs_${uid}`, START);
  assert.equal(await F.holdFoundingPlace(db, 200, START), true);
  assert.equal((await s.status()).founding.left, 1);
  assert.equal(await F.holdFoundingPlace(db, 201, START), true, "the 50th place");
  assert.equal(await F.holdFoundingPlace(db, 202, START), false, "past the cap");
  assert.equal((await s.status()).founding, null, "no places left: the offer disappears");
  // Holding again refreshes your own hold even at the cap.
  assert.equal(await F.holdFoundingPlace(db, 201, START + 1000), true);
  // An hour later the unpaid holds lapse and their places come back.
  later(F.FOUNDING_HOLD_MS + 1001);
  assert.equal(await F.foundingTaken(db, Date.now()), 48);
  assert.equal(await F.holdFoundingPlace(db, 202, Date.now()), true);
});

test("founding: an account that already claimed can't hold or claim again", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  s.user(4);
  await F.claimFoundingPlace(db, 4, "cs_first", START);
  assert.equal(await F.holdFoundingPlace(db, 4, START + 10), false);
  await F.claimFoundingPlace(db, 4, "cs_second", START + 20);
  const row = s.raw.prepare("SELECT checkout_id, claimed_at FROM founding_pro WHERE user_id = 4").get() as Json;
  assert.deepEqual({ ...row }, { checkout_id: "cs_first", claimed_at: START });
  assert.equal((await s.status(4)).founding.eligible, false);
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

test("founding checkout: yearly gets the coupon, an hour's expiry and the marker; monthly doesn't", async () => {
  const s = setup();
  const stripe = fakeStripe();
  try {
    s.user(4);
    const year = await s.post("/api/billing/checkout", { interval: "year" }, s.web(4));
    assert.equal(year.status, 200);
    const y = stripe.sessions()[0]!.body;
    assert.equal(y.get("line_items[0][price]"), "price_y");
    assert.equal(y.get("discounts[0][coupon]"), "founding-pro");
    assert.equal(y.get("expires_at"), String(Math.floor((START + F.FOUNDING_HOLD_MS) / 1000)));
    assert.equal(y.get("metadata[founding]"), "1");
    assert.equal(y.get("subscription_data[metadata][founding]"), "1");
    assert.equal((await s.status()).founding.left, 49, "the place is held");

    s.user(5);
    const month = await s.post("/api/billing/checkout", { interval: "month" }, s.web(5));
    assert.equal(month.status, 200);
    const m = stripe.sessions()[1]!.body;
    assert.equal(m.get("line_items[0][price]"), "price_m");
    assert.equal(m.has("discounts[0][coupon]"), false);
    assert.equal(m.has("expires_at"), false);
    assert.equal(m.has("metadata[founding]"), false);
  } finally {
    stripe.restore();
  }
});

test("founding checkout: past the cap, after the end date or with no coupon, yearly is the normal price", async () => {
  const s = setup();
  const stripe = fakeStripe();
  try {
    const db = s.env.DB as D1Database;
    for (let uid = 100; uid < 150; uid++) await F.claimFoundingPlace(db, uid, `cs_${uid}`, START);
    s.user(4);
    assert.equal((await s.post("/api/billing/checkout", { interval: "year" }, s.web(4))).status, 200);
    assert.equal(stripe.sessions()[0]!.body.has("discounts[0][coupon]"), false, "cap reached");

    s.raw.exec("DELETE FROM founding_pro");
    later(F.FOUNDING_ENDS_AT - START);
    s.user(5);
    assert.equal((await s.post("/api/billing/checkout", { interval: "year" }, s.web(5))).status, 200);
    assert.equal(stripe.sessions()[1]!.body.has("discounts[0][coupon]"), false, "offer ended");

    resetClock();
    delete s.env.STRIPE_FOUNDING_COUPON;
    s.user(6);
    assert.equal((await s.post("/api/billing/checkout", { interval: "year" }, s.web(6))).status, 200);
    assert.equal(stripe.sessions()[2]!.body.has("discounts[0][coupon]"), false, "no coupon set");
    assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM founding_pro").get() as Json).n, 0, "nothing held");
  } finally {
    stripe.restore();
  }
});

test("founding checkout: a coupon Stripe refuses gives the place back and checks out at the normal price", async () => {
  const s = setup();
  const stripe = fakeStripe({ refuseCoupon: true });
  try {
    s.user(4);
    const res = await s.post("/api/billing/checkout", { interval: "year" }, s.web(4));
    assert.equal(res.status, 200);
    const [first, second] = stripe.sessions();
    assert.equal(first!.body.get("discounts[0][coupon]"), "founding-pro");
    assert.equal(second!.body.has("discounts[0][coupon]"), false);
    assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM founding_pro").get() as Json).n, 0);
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
  await F.holdFoundingPlace(s.env.DB, 4, START);
  const founding = { id: "evt_f1", type: "checkout.session.completed", data: { object: { id: "cs_f", object: "checkout.session", mode: "subscription", customer: "cus_4", client_reference_id: "4", subscription: null, metadata: { uid: "4", founding: "1" } } } };
  assert.equal((await signedWebhook(s, founding)).status, 200);
  const row = s.raw.prepare("SELECT claimed_at, checkout_id FROM founding_pro WHERE user_id = 4").get() as Json;
  assert.deepEqual({ ...row }, { claimed_at: START, checkout_id: "cs_f" });
  // Long after the hold would have lapsed, the claimed place still counts.
  later(2 * F.FOUNDING_HOLD_MS);
  assert.equal(await F.foundingTaken(s.env.DB, Date.now()), 1);

  s.user(5);
  const normal = { id: "evt_n1", type: "checkout.session.completed", data: { object: { id: "cs_n", object: "checkout.session", mode: "subscription", customer: "cus_5", client_reference_id: "5", subscription: null, metadata: { uid: "5" } } } };
  assert.equal((await signedWebhook(s, normal)).status, 200);
  assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM founding_pro WHERE user_id = 5").get() as Json).n, 0);
});

test("founding admin view: on, claimed, held and left", async () => {
  const s = setup();
  const db = s.env.DB as D1Database;
  await F.claimFoundingPlace(db, 1, "cs_1", START);
  await F.holdFoundingPlace(db, 2, START);
  const body = (await (await s.call("/api/admin/founding", { headers: { "X-Admin-Token": ADMIN } })).json()) as Json;
  assert.deepEqual(body, { on: true, coupon_set: true, cap: 50, claimed: 1, held: 1, left: 48 });
});
