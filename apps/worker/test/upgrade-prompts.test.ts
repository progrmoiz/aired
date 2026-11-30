import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";

const { goPro } = await import("../src/routes/upgrade-prompts.ts");
const { viewer } = await import("../src/routes/viewer.ts");
const P = await import("../src/lib/upgrade-prompts.ts");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");

// A test clock, so "tomorrow" and "a week later" are real days.
const realNow = Date.now.bind(Date);
let skew = 0;
Date.now = () => realNow() + skew;
const DAY = 86_400_000;
const later = (days: number) => { skew += days * DAY; };

// Workers have crypto.subtle.timingSafeEqual (the admin token check); Node doesn't.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
if (subtle.timingSafeEqual === undefined) {
  const { timingSafeEqual } = await import("node:crypto");
  subtle.timingSafeEqual = (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

/** The R2 stand-in the viewer needs: objects with an etag. */
function fakeR2() {
  const objects = new Map<string, string>();
  let n = 0;
  const etags = new Map<string, string>();
  return {
    async get(key: string) {
      const v = objects.get(key);
      return v === undefined ? null : { etag: etags.get(key)!, async text() { return v; }, body: v, customMetadata: {} };
    },
    async head(key: string) { return objects.has(key) ? { key, etag: etags.get(key)! } : null; },
    async put(key: string, v: string) { objects.set(key, String(v)); etags.set(key, `e${++n}`); return { key, etag: etags.get(key) }; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) objects.delete(k); },
    async list() { return { objects: [], truncated: false }; },
  };
}

/**
 * The test D1 (node:sqlite) can't bind one value to a repeated ?1, which
 * findUidByCustomer uses; D1 can. Rewrite those to plain ? with the value repeated.
 */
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

const FREE = 7;
const PRO = 8;
const ADMIN = "a".repeat(40);
type Json = Record<string, any>;

function setup(opts: { billing?: boolean } = {}) {
  const api = setupApi({ routes: (app) => { app.route("/", goPro as never); app.route("/", viewer as never); } });
  const env = api.env as Record<string, any>;
  env.SITE_ORIGIN = "https://aired.test";
  env.PAGES_BUCKET = fakeR2();
  env.DB = numberedParams(env.DB);
  if (opts.billing !== false) env.BILLING_ENABLED = "1";
  env.ADMIN_TOKEN = ADMIN;
  const future = new Date(realNow() + 365 * DAY).toISOString();
  void env.PAGES_KV.put(`ent:${PRO}`, JSON.stringify({ status: "active", currentPeriodEnd: future }));
  for (const uid of [FREE, PRO]) api.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(uid, `u${uid}@example.com`, `U${uid}`, `u${uid}`, new Date().toISOString());
  /** Signed in on the website, the way the dashboard calls. */
  const web = (uid: number) => ({ "X-Test-User": String(uid), "X-Test-Via": "cookie", "X-Aired-Request": "1" });
  const state = async (uid: number) => (await (await api.call("/api/upgrade-prompts", { headers: web(uid) })).json()) as Json;
  const event = (uid: number, place: string, ev: string, headers: Record<string, string> = web(uid)) => api.post("/api/upgrade-prompts/events", { place, event: ev }, headers);
  const counts = () => (api.raw.prepare("SELECT day, place, event, n FROM upgrade_prompt_counts ORDER BY place, event").all() as Json[]).map((r) => ({ ...r }));
  const marks = () => (api.raw.prepare("SELECT user_id, place, event FROM upgrade_prompt_marks ORDER BY place, event").all() as Json[]).map((r) => ({ ...r }));
  const funnel = async (days?: number) => (await (await api.call(`/api/admin/upgrade-funnel${days ? `?days=${days}` : ""}`, { headers: { "X-Admin-Token": ADMIN } })).json()) as Json;
  return { ...api, env, web, state, event, counts, marks, funnel };
}

// --- Who sees prompts --------------------------------------------------------------

test("only a signed-in Free account with billing on is eligible; Pro, signed-out and billing-off never are", async () => {
  const s = setup();
  const free = await s.state(FREE);
  assert.equal(free.eligible, true);
  for (const place of P.PROMPT_PLACES) assert.equal(free.places[place].show, true, place);
  assert.equal(free.price, "$9 a month billed yearly, or $12 monthly");
  assert.equal(free.offer, null, "the founding offer is off by default");

  const pro = await s.state(PRO);
  assert.equal(pro.eligible, false);
  for (const place of P.PROMPT_PLACES) assert.equal(pro.places[place].show, false, place);

  assert.equal((await s.call("/api/upgrade-prompts")).status, 401);

  const off = setup({ billing: false });
  assert.equal((await off.state(FREE)).eligible, false);
});

test("events from Pro or with billing off record nothing; signed out, API keys and bad bodies are refused", async () => {
  const s = setup();
  assert.equal((await s.event(PRO, "publish", "shown")).status, 204);
  assert.equal((await s.event(PRO, "opens", "clicked")).status, 204);
  assert.deepEqual(s.marks(), []);
  assert.deepEqual(s.counts(), []);

  const off = setup({ billing: false });
  assert.equal((await off.event(FREE, "publish", "shown")).status, 204);
  assert.deepEqual(off.marks(), []);

  assert.equal((await s.event(FREE, "publish", "shown", {})).status, 401);
  assert.equal((await s.event(FREE, "publish", "shown", { "X-Test-User": String(FREE) })).status, 403, "an API key can't send prompt events");
  assert.equal((await s.event(FREE, "pricing", "shown")).status, 400);
  assert.equal((await s.event(FREE, "publish", "paid")).status, 400, "paid only comes from the Stripe webhook");
  assert.equal((await s.event(FREE, "publish", "checkout")).status, 400);
  assert.deepEqual(s.marks(), []);
});

test("the founding offer shows only when FOUNDING_OFFER is set, and only to eligible accounts", async () => {
  const s = setup();
  s.env.FOUNDING_OFFER = "  Founding Pro: first 50 people\n";
  assert.equal((await s.state(FREE)).offer, "Founding Pro: first 50 people");
  assert.equal((await s.state(PRO)).offer, null);
});

// --- Frequency caps and dismiss ----------------------------------------------------

test("a place shows its prompt at most once a UTC day, and each account counts once a day", async () => {
  skew = 0;
  const s = setup();
  assert.equal((await s.event(FREE, "publish", "shown")).status, 204);
  assert.equal((await s.event(FREE, "publish", "shown")).status, 204);
  const after = await s.state(FREE);
  assert.equal(after.places.publish.show, false, "shown today");
  assert.equal(after.places.opens.show, true, "other places are capped apart");
  assert.deepEqual(s.counts().map((r) => [r.place, r.event, r.n]), [["publish", "shown", 1]]);

  later(1);
  assert.equal((await s.state(FREE)).places.publish.show, true, "back the next day");
  skew = 0;
});

test("dismiss keeps a place quiet for a week, then it can show again", async () => {
  skew = 0;
  const s = setup();
  await s.event(FREE, "opens", "shown");
  await s.event(FREE, "opens", "dismissed");
  for (const d of [1, 3, 6]) {
    skew = d * DAY;
    assert.equal((await s.state(FREE)).places.opens.show, false, `day ${d}`);
  }
  skew = 7 * DAY;
  assert.equal((await s.state(FREE)).places.opens.show, true, "a week later");
  skew = 0;
});

// --- /go/pro ----------------------------------------------------------------------

/** What a browser sends for a person's click: from the terminal (none) or a link on aired (same-origin). */
const CLICK = { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-User": "?1" };

test("/go/pro counts real clicks and goes to the pricing page; anonymous clicks are their own event", async () => {
  const s = setup();
  const anon = await s.call("/go/pro?from=cli", { headers: CLICK });
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get("Location"), "/pricing?ref=prompt-cli");
  const signedIn = await s.call("/go/pro?from=cli", { headers: { ...s.web(FREE), ...CLICK } });
  assert.equal(signedIn.status, 302);
  await s.call("/go/pro?from=cli", { headers: { ...s.web(FREE), ...CLICK, "Sec-Fetch-Site": "same-origin" } }); // once a day per account
  const odd = await s.call("/go/pro?from=<script>", { headers: CLICK });
  assert.equal(odd.headers.get("Location"), "/pricing");
  assert.deepEqual(s.counts().map((r) => [r.place, r.event, r.n]), [["cli", "clicked", 1], ["cli", "clicked_anon", 1]], "the Free account's click apart from the anonymous one");
  assert.deepEqual(s.marks(), [{ user_id: FREE, place: "cli", event: "clicked" }]);
});

test("/go/pro never counts prefetches, scanners, scripts, or another site clicking for a signed-in account", async () => {
  const s = setup();
  const tries: Array<[string, Record<string, string>]> = [
    ["no Fetch Metadata at all (curl, a link scanner, an unfurler)", {}],
    ["anonymous without a user activation", { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate" }],
    ["Chrome prefetch", { ...CLICK, "Sec-Purpose": "prefetch" }],
    ["Chrome prerender", { ...CLICK, "Sec-Purpose": "prefetch;prerender" }],
    ["older prefetch header", { ...CLICK, Purpose: "prefetch" }],
    ["signed in, linked from another site", { ...s.web(FREE), ...CLICK, "Sec-Fetch-Site": "cross-site" }],
    ["signed in, from a sibling subdomain", { ...s.web(FREE), ...CLICK, "Sec-Fetch-Site": "same-site" }],
    ["signed in, no Fetch Metadata", { ...s.web(FREE) }],
    ["signed in, prefetch", { ...s.web(FREE), ...CLICK, "Sec-Purpose": "prefetch" }],
  ];
  for (const [why, headers] of tries) {
    const res = await s.call("/go/pro?from=publish", { headers });
    assert.equal(res.status, 302, why);
    assert.equal(res.headers.get("Location"), "/pricing?ref=prompt-publish", `${why}: still redirects`);
  }
  assert.deepEqual(s.counts(), [], "nothing counted");
  assert.deepEqual(s.marks(), []);
});

test("a Pro account's /go/pro clicks and prompt events write nothing", async () => {
  const s = setup();
  for (const site of ["none", "same-origin"]) await s.call("/go/pro?from=opens", { headers: { ...s.web(PRO), ...CLICK, "Sec-Fetch-Site": site } });
  for (const ev of ["shown", "dismissed", "clicked", "alert_on"]) assert.equal((await s.event(PRO, "recipient_link", ev)).status, 204);
  assert.deepEqual(s.counts(), []);
  assert.deepEqual(s.marks(), []);
});

// --- Attribution: checkout and paid ------------------------------------------------

test("a checkout or payment is credited to the last prompt clicked within 14 days, else to direct", async () => {
  skew = 0;
  const s = setup();
  const db = s.env.DB;
  await P.noteCheckout(db, FREE, Date.now());
  assert.deepEqual(s.marks(), [{ user_id: FREE, place: "direct", event: "checkout" }]);

  await s.event(FREE, "publish", "clicked");
  later(1);
  await s.event(FREE, "opens", "clicked");
  later(1);
  await P.noteCheckout(db, FREE, Date.now());
  await P.notePaid(db, FREE, Date.now());
  const opens = s.marks().filter((m) => m.place === "opens").map((m) => m.event).sort();
  assert.deepEqual(opens, ["checkout", "clicked", "paid"], "the most recent click wins");

  later(15);
  await P.notePaid(db, FREE, Date.now());
  assert.ok(s.marks().some((m) => m.place === "direct" && m.event === "paid"), "a click over 14 days old doesn't count");
  skew = 0;
});

test("marks keep the day only; clicks on the same day credit the place closest to the paid feature", async () => {
  skew = 0;
  const s = setup();
  await s.event(FREE, "cli", "clicked");
  await s.event(FREE, "recipient_link", "clicked");
  await s.event(FREE, "publish", "clicked");
  assert.equal(await P.attributedPlace(s.env.DB, FREE, Date.now()), "recipient_link");
  const cols = (s.raw.prepare("SELECT name FROM pragma_table_info('upgrade_prompt_marks')").all() as Json[]).map((r) => r.name);
  assert.deepEqual(cols, ["user_id", "place", "event", "day"], "no time of day stored");
});

test("the Stripe webhook counts a new Pro subscription once, credited to the prompt clicked", async () => {
  skew = 0;
  const s = setup();
  Object.assign(s.env, {
    STRIPE_SECRET_KEY: "rk_test_x",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    STRIPE_PRICE_YEARLY: "price_year",
    STRIPE_PRICE_MONTHLY: "price_month",
  });
  await s.event(FREE, "recipient_link", "clicked");
  const end = Math.floor((realNow() + 365 * DAY) / 1000);
  const sub = { id: "sub_1", object: "subscription", customer: "cus_1", status: "active", metadata: { uid: String(FREE) }, items: { data: [{ price: { id: "price_year", recurring: { interval: "year" } }, current_period_end: end }] } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("/v1/subscriptions/sub_1")) return new Response(JSON.stringify(sub), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    const send = async (id: string, type: string) => {
      const body = JSON.stringify({ id, type, data: { object: { id: "sub_1", object: "subscription", customer: "cus_1" } } });
      const t = Math.floor(Date.now() / 1000);
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("whsec_test"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`))).toString("hex");
      return s.call("/api/billing/webhook", { method: "POST", body, headers: { "Stripe-Signature": `t=${t},v1=${sig}`, "Content-Type": "application/json" } });
    };
    assert.equal((await send("evt_1", "customer.subscription.created")).status, 200);
    assert.equal((await send("evt_2", "customer.subscription.updated")).status, 200, "a later update isn't a new payment");
  } finally {
    globalThis.fetch = realFetch;
  }
  const paid = s.counts().filter((r) => r.event === "paid");
  assert.deepEqual(paid.map((r) => [r.place, r.n]), [["recipient_link", 1]]);
});

// --- The admin report --------------------------------------------------------------

test("the funnel report needs ADMIN_TOKEN and sums each place: shown, clicked, checkout, paid", async () => {
  skew = 0;
  const s = setup();
  assert.equal((await s.call("/api/admin/upgrade-funnel")).status, 404, "no token: same as an unknown path");
  assert.equal((await s.call("/api/admin/upgrade-funnel", { headers: { "X-Admin-Token": "b".repeat(40) } })).status, 404);
  assert.equal((await s.call("/api/admin/upgrade-funnel", { headers: { "X-Test-User": String(FREE), "X-Test-Via": "cookie" } })).status, 404, "a signed-in account isn't the operator");
  assert.equal((await s.call("/api/admin/upgrade-funnel?days=999", { headers: { "X-Admin-Token": ADMIN } })).status, 400);

  await s.event(FREE, "publish", "shown");
  await s.event(FREE, "publish", "alert_on");
  await s.event(FREE, "publish", "clicked");
  await P.noteCheckout(s.env.DB, FREE, Date.now());
  await P.notePaid(s.env.DB, FREE, Date.now());
  await s.event(FREE, "opens", "shown");
  await s.event(FREE, "opens", "dismissed");
  await s.call("/go/pro?from=cli", { headers: CLICK });

  const f = await s.funnel();
  assert.equal(f.days, 14);
  const row = (p: string) => f.places.find((r: Json) => r.place === p);
  assert.deepEqual(row("publish"), { place: "publish", shown: 1, dismissed: 0, clicked: 1, clicked_anon: 0, alert_on: 1, checkout: 1, paid: 1, click_rate: 1 });
  assert.deepEqual([row("opens").shown, row("opens").dismissed, row("opens").clicked, row("opens").click_rate], [1, 1, 0, 0]);
  assert.deepEqual([row("cli").clicked, row("cli").clicked_anon, row("cli").click_rate], [0, 1, null], "anonymous clicks stay out of the signed-in rate");
  assert.equal(row("direct").paid, 0);
  assert.deepEqual([f.totals.shown, f.totals.clicked, f.totals.clicked_anon, f.totals.checkout, f.totals.paid], [2, 1, 1, 1, 1]);
  assert.ok(f.by_day.every((d: Json) => d.day === f.to));
  assert.equal(typeof f.signed_in_publishes, "number");
  // Nothing in the report names an account.
  assert.doesNotMatch(JSON.stringify(f), /user|email|"7"/);
});

test("the funnel report is a 404 when ADMIN_TOKEN is unset, too short, or doesn't match", async () => {
  const s = setup();
  const get = (token?: string) => s.call("/api/admin/upgrade-funnel", { headers: token === undefined ? {} : { "X-Admin-Token": token } });
  delete s.env.ADMIN_TOKEN;
  for (const token of [undefined, "", ADMIN]) assert.equal((await get(token)).status, 404, `unset, sent ${JSON.stringify(token)}`);
  s.env.ADMIN_TOKEN = "short-secret";
  assert.equal((await get("short-secret")).status, 404, "a secret under 32 characters turns the route off, even when it matches");
  s.env.ADMIN_TOKEN = ADMIN;
  for (const token of [undefined, "", ADMIN.slice(0, -1), ADMIN + "a", ADMIN.toUpperCase()]) assert.equal((await get(token)).status, 404, `wrong: ${JSON.stringify(token)}`);
  assert.equal((await get(ADMIN)).status, 200);
});

test("prompt events are refused with only an API key, and from a signed-in browser without X-Aired-Request", async () => {
  const s = setup();
  const key = { "X-Test-User": String(FREE), Authorization: "Bearer aired_sk_test_0123456789" };
  assert.equal((await s.event(FREE, "publish", "shown", key)).status, 403, "API key");
  const noCsrf = { "X-Test-User": String(FREE), "X-Test-Via": "cookie", Cookie: "aired_session=x" };
  assert.equal((await s.event(FREE, "publish", "shown", noCsrf)).status, 403, "cookie session without X-Aired-Request");
  assert.equal((await s.event(FREE, "publish", "shown", { ...noCsrf, "X-Aired-Request": "1" })).status, 204, "with the header it's accepted");
  assert.deepEqual(s.marks(), [{ user_id: FREE, place: "publish", event: "shown" }], "only the accepted one wrote");
});

// --- The CLI line ------------------------------------------------------------------

test("publish answers the CLI's line only when asked, for signed-in Free, once a day", async () => {
  skew = 0;
  const s = setup();
  const pub = (headers: Record<string, string>) => s.post("/api/publish", { html: "<h1>Hi</h1>" }, headers).then((r) => r.json() as Promise<Json>);
  const ask = { "X-Aired-Prompt": "cli" };

  assert.equal((await pub({ "X-Test-User": String(FREE) })).prompt, undefined, "not asked (--json, opted out, no terminal)");
  assert.equal((await pub({ ...ask })).prompt, undefined, "signed out");
  assert.equal((await pub({ ...ask, "X-Test-User": String(PRO) })).prompt, undefined, "Pro");

  const first = await pub({ ...ask, "X-Test-User": String(FREE) });
  assert.deepEqual(first.prompt, { place: "cli", text: "Pro shows who opened it, for how long and which slides ($9 a month billed yearly, or $12 monthly).", url: "https://aired.test/go/pro?from=cli" });
  assert.equal((await pub({ ...ask, "X-Test-User": String(FREE) })).prompt, undefined, "once a day");
  assert.deepEqual(s.counts().map((r) => [r.place, r.event, r.n]), [["cli", "shown", 1]]);

  later(1);
  assert.ok((await pub({ ...ask, "X-Test-User": String(FREE) })).prompt, "the next day");
  skew = 0;

  const off = setup({ billing: false });
  assert.equal(((await off.post("/api/publish", { html: "<h1>Hi</h1>" }, { ...ask, "X-Test-User": String(FREE) }).then((r) => r.json())) as Json).prompt, undefined, "billing off");
});

// --- Never on pages people visit ---------------------------------------------------

test("a Free owner's published page shows viewers no prompt and records nothing", async () => {
  const s = setup();
  const made = (await (await s.post("/api/publish", { html: "<html><head><title>Proposal</title></head><body><p>Hello</p></body></html>" }, { "X-Test-User": String(FREE), "X-Aired-Prompt": "cli" })).json()) as Json;
  const before = s.counts();
  for (const headers of [{}, s.web(FREE), s.web(PRO)]) {
    const res = await s.call(`/p/${made.id}`, { headers: { "User-Agent": "Mozilla/5.0 Chrome/131", ...headers } });
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /Hello/);
    assert.doesNotMatch(html, /go\/pro|upgrade-prompts|who opened it/i);
  }
  assert.deepEqual(s.counts(), before, "viewing records no prompt event");
});

// --- Privacy: deletion and retention -----------------------------------------------

test("account deletion removes the account's marks; the anonymous totals stay", async () => {
  const s = setup();
  await s.event(FREE, "publish", "shown");
  await deleteAccountRows(s.env.DB, FREE);
  assert.deepEqual(s.marks(), []);
  assert.equal(s.counts().length, 1);
});

test("housekeeping drops marks after 30 days and totals after 400", async () => {
  skew = 0;
  const s = setup();
  const now = Date.now();
  const day = (n: number) => P.utcDay(now - n * DAY);
  s.raw.prepare("INSERT INTO upgrade_prompt_marks (user_id, place, event, day) VALUES (?, 'publish', 'shown', ?)").run(FREE, day(31));
  s.raw.prepare("INSERT INTO upgrade_prompt_marks (user_id, place, event, day) VALUES (?, 'publish', 'shown', ?)").run(FREE, day(29));
  s.raw.prepare("INSERT INTO upgrade_prompt_counts (day, place, event, n) VALUES (?, 'publish', 'shown', 3)").run(day(401));
  s.raw.prepare("INSERT INTO upgrade_prompt_counts (day, place, event, n) VALUES (?, 'publish', 'shown', 3)").run(day(399));
  assert.equal(await P.prunePromptData(s.env.DB, now), 2);
  assert.equal(s.marks().length, 1);
  assert.equal(s.counts().length, 1);
});

test("parseFunnelDays: 14 by default, 1 to 90 only", () => {
  assert.equal(P.parseFunnelDays(undefined), 14);
  assert.equal(P.parseFunnelDays("30"), 30);
  for (const bad of ["0", "91", "-1", "1.5", "x", "100"]) assert.equal(P.parseFunnelDays(bad), null, bad);
});
