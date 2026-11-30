import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";

const { viewer } = await import("../src/routes/viewer.ts");
const { openBeacon } = await import("../src/routes/opens.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { buildContent } = await import("../src/lib/page-content.ts");
const { deletePage, loadPage } = await import("../src/lib/page-write.ts");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");
const O = await import("../src/lib/opens.ts");
const { pruneOpens } = await import("../src/lib/opens-store.ts");
const { runOpenAlerts } = await import("../src/lib/open-alerts.ts");
const { OPEN_LIMITS, ALERT_QUIET_MS, ALERT_PAGE_GAP_SECONDS, VISIT_GAP_MS, OPENS_PER_NETWORK_DAY, OPENS_PER_PAGE_DAY, OPEN_UPDATES_PER_LOAD, OPENS_PER_RECIPIENT_DAY, RECIPIENT_OPENS_PER_NETWORK_DAY, ALERT_PAGES_PER_OWNER } = await import("../src/lib/open-limits.ts");
const { pageGate } = await import("../src/lib/collect-token.ts");
const { visitorNetwork } = await import("../src/lib/pin-guess.ts");
const { hashToHex } = await import("@aired/core");

// A test clock: each page served moves time on 2.5 s, as a person reading it would, so
// the open beacon that follows is past the threshold since the page was served.
// `freeze` stops real time for one test, so a check measured from when the page
// was served sees only the time the test moves on, however slow the machine is.
const realNow = Date.now.bind(Date);
let skew = 0;
let frozenAt: number | null = null;
Date.now = () => (frozenAt ?? realNow()) + skew;
const read = (ms = 2500) => { skew += ms; };
/** Stop the clock at the start of a whole second (open tokens count seconds) until the returned function is called. */
const freeze = () => { frozenAt = Math.ceil(realNow() / 1000) * 1000; return () => { skew += frozenAt! - realNow(); frozenAt = null; }; };

const OWNER = 7;
const OTHER = 8;
const SECRET = "x".repeat(32);
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const DECK = `<!doctype html><html><head><meta name="aired" content="deck"><title>Pitch</title></head><body>
<section><h1>One</h1></section><section><h2>Two</h2></section><section><h2>Three</h2></section></body></html>`;

type Json = Record<string, any>;
const json = async (r: Response) => (await r.json()) as Json;

function fakeR2() {
  const objects = new Map<string, string>();
  const etags = new Map<string, string>();
  let n = 0;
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

async function setup(opts: { pro?: number[] } = {}) {
  const api = setupApi({
    routes: (app) => {
      app.route("/", openBeacon as never);
      app.route("/", viewer as never);
    },
  });
  const env = api.env as Record<string, any>;
  env.PAGES_BUCKET = fakeR2();
  env.SITE_ORIGIN = "https://aired.test";
  env.BILLING_ENABLED = "1";
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  for (const uid of opts.pro ?? []) await env.PAGES_KV.put(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: future }));
  for (const uid of [OWNER, OTHER]) api.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(uid, `owner${uid}@example.com`, `U${uid}`, `u${uid}`, new Date().toISOString());
  const add = async (id: string, ownerId: number | null, over: Record<string, unknown> = {}, source = "<html><head><title>Proposal</title></head><body><p>Hello, this is a page.</p></body></html>") => {
    const content = buildContent({ html: source });
    const meta = {
      id, title: "Proposal", size: content.html.length, tokenHash: await hashToken("at_update_secret"), pin: null, reads: null, readCount: 0, permanent: true,
      createdAt: new Date(Date.now() - 1000).toISOString(), expiresAt: null, ownerId, project: null, ...over,
    };
    await insertPageRow(env.DB, rowFromMetadata(meta as never, null, Date.now()));
    await env.PAGES_KV.put(`page:${id}`, serializeMetadata(meta as never));
    await env.PAGES_BUCKET.put(`pages/${id}/index.html`, content.html);
    if (content.sidecar !== null) await env.PAGES_BUCKET.put(`pages/${id}/doc.json`, JSON.stringify(content.sidecar));
  };
  const as = (user?: number) => (user === undefined ? {} : { "X-Test-User": String(user) });
  /** Open a page the way a browser does; the open token, if it got the beacon. */
  const open = async (path: string, headers: Record<string, string> = {}) => {
    const res = await api.call(path, { headers: { "User-Agent": CHROME, ...headers } });
    const html = await res.text();
    read();
    const m = /"token":"(o1\.[^"]+)"/.exec(html);
    return { res, html, token: m ? m[1]! : null };
  };
  /** A beacon from the page's opaque origin. */
  const beacon = (id: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    api.call(`/c/${id}/open`, { method: "POST", headers: { "Content-Type": "text/plain", Origin: "null", "User-Agent": CHROME, ...headers }, body: JSON.stringify(body) });
  /** Open and count it: serve, then the "open" beacon after 2 s on screen. */
  const visit = async (path: string, headers: Record<string, string> = {}, ms = 2000) => {
    const page = await open(path, headers);
    assert.ok(page.token, `no beacon on ${path}`);
    const id = path.split("?")[0]!.split("/")[2]!;
    const res = await beacon(id, { token: page.token, phase: "open", ms }, headers);
    assert.equal(res.status, 204);
    return page.token!;
  };
  const rows = () => api.raw.prepare("SELECT * FROM page_opens ORDER BY opened_at").all() as Json[];
  const queue = () => api.raw.prepare("SELECT * FROM open_alert_queue").all() as Json[];
  const link = async (id: string, name: string, user = OWNER) => json(await api.post(`/api/pages/${id}/links`, { name }, as(user)));
  return { ...api, env, add, as, open, beacon, visit, rows, queue, link };
}

// --- Rules: bots, devices, names ---------------------------------------------------

test("bots, unfurlers, scanners, headless browsers and HTTP libraries never count; real browsers do", () => {
  const bots = [
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0", // iMessage
    "WhatsApp/2.23.20.0 A",
    "Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5 skype-url-preview@microsoft.com",
    "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36 Mimecast",
    "Mozilla/5.0 (compatible; proofpoint urldefense)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)",
    "curl/8.4.0",
    "python-requests/2.31",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Lighthouse",
    "",
  ];
  for (const ua of bots) assert.equal(O.isBotAgent(ua), true, ua);
  assert.equal(O.isBotAgent(null), true);
  const people = [
    CHROME,
    IPHONE,
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]",
    "Mozilla/5.0 (Linux; Android 14; CUBOT KingKong) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  ];
  for (const ua of people) assert.equal(O.isBotAgent(ua), false, ua);
  assert.equal(O.deviceOf(CHROME), "desktop");
  assert.equal(O.deviceOf(IPHONE), "mobile");
  assert.equal(O.deviceOf("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"), "tablet");
  const h = (o: Record<string, string>) => new Headers(o);
  assert.equal(O.isPrefetch(h({ "Sec-Purpose": "prefetch;prerender" })), true);
  assert.equal(O.isPrefetch(h({ Purpose: "prefetch" })), true);
  assert.equal(O.isPrefetch(h({})), false);
  assert.equal(O.privacySignal(h({ "Sec-GPC": "1" })), true);
  assert.equal(O.privacySignal(h({ DNT: "1" })), true);
  assert.equal(O.privacySignal(h({ DNT: "0" })), false);
});

test("link names and email lines are one line: no CR/LF, control or direction characters", () => {
  assert.equal(O.cleanLinkName("  Acme \u202e– Sarah\r\nBcc: evil@x.co  "), "Acme – Sarah Bcc: evil@x.co");
  assert.equal(O.cleanLinkName("\r\n\t"), null);
  assert.equal(O.cleanLinkName(42), null);
  assert.equal([...O.cleanLinkName("é".repeat(200))!].length, 80);
  assert.equal(O.oneLine("Title\r\nSubject: x", 50), "Title Subject: x");
  assert.equal(O.oneLine("x".repeat(10), 5), "xxxx…");
  assert.equal(O.slideRanges([1, 2, 3, 5, 7, 8]), "1–3, 5, 7–8");
  assert.match(O.newLinkToken(), /^[A-Za-z0-9]{12}$/);
  assert.notEqual(O.newLinkToken(), O.newLinkToken());
});

test("an open token is for one page and one load; the recipient inside can't be swapped", async () => {
  const gate = await pageGate(SECRET, "pg", null);
  const exp = Math.floor(Date.now() / 1000) + 60;
  const load = O.newLoadId();
  const token = await O.mintOpenToken(SECRET, "pg", load, "l:AAAAAAAAAAAA", exp, gate);
  assert.deepEqual(await O.verifyOpenToken(SECRET, "pg", token, exp - 1), { ok: true, loadId: load, recipient: "l:AAAAAAAAAAAA", gate, exp });
  assert.equal((await O.verifyOpenToken(SECRET, "other", token, exp - 1) as Json).reason, "wrong_page");
  assert.equal((await O.verifyOpenToken(SECRET, "pg", token, exp) as Json).reason, "expired");
  const parts = token.split(".");
  parts[3] = Buffer.from("l:BBBBBBBBBBBB").toString("base64url");
  assert.equal((await O.verifyOpenToken(SECRET, "pg", parts.join("."), exp - 1) as Json).reason, "bad_signature");
  assert.equal((await O.verifyOpenToken("y".repeat(32), "pg", token, exp - 1) as Json).reason, "bad_signature");
  const anon = await O.mintOpenToken(SECRET, "pg", load, "", exp, gate);
  assert.equal((await O.verifyOpenToken(SECRET, "pg", anon, exp - 1) as Json).recipient, "");
});

// --- Recipient links -----------------------------------------------------------------

test("recipient links: Pro makes, lists, renames and turns them off; Free makes one per page, then gets a 402", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  await t.add("free", OTHER);
  const made = await t.post("/api/pages/pg/links", { name: "Acme – Sarah" }, t.as(OWNER));
  assert.equal(made.status, 201);
  const l = await json(made);
  assert.match(l.id, /^[A-Za-z0-9]{12}$/);
  assert.equal(l.url, `https://aired.test/p/pg?r=${l.id}`);
  assert.equal(l.name, "Acme – Sarah");
  assert.equal(l.revoked_at, null);

  const list = await json(await t.call("/api/pages/pg/links", { headers: t.as(OWNER) }));
  assert.equal(list.links.length, 1);
  assert.equal(list.limit, OPEN_LIMITS.pro.linksPerPage);

  const renamed = await t.post(`/api/pages/pg/links/${l.id}`, { name: "Acme – Sam" }, t.as(OWNER), "PATCH");
  assert.equal((await json(renamed)).name, "Acme – Sam");
  const off = await t.call(`/api/pages/pg/links/${l.id}`, { method: "DELETE", headers: t.as(OWNER) });
  assert.equal(off.status, 200);
  assert.ok((await json(off)).revoked_at);
  // Turning it off again keeps the first time.
  const again = await json(await t.call(`/api/pages/pg/links/${l.id}`, { method: "DELETE", headers: t.as(OWNER) }));
  assert.ok(again.revoked_at);

  assert.equal((await t.post("/api/pages/pg/links", { name: "  \r\n " }, t.as(OWNER))).status, 400);
  assert.equal((await t.post("/api/pages/pg/links", { name: "x" })).status, 401);

  // Free: one named recipient link per page (pricing study v2), then the Pro prompt.
  const first = await t.post("/api/pages/free/links", { name: "Bob" }, t.as(OTHER));
  assert.equal(first.status, 201);
  assert.equal((await json(await t.call("/api/pages/free/links", { headers: t.as(OTHER) }))).limit, 1);
  const free = await t.post("/api/pages/free/links", { name: "Carol" }, t.as(OTHER));
  assert.equal(free.status, 402);
  const err = (await json(free)).error;
  assert.equal(err.code, "plan_limit");
  assert.equal(err.limit, "recipient_links");
  assert.equal(err.max, 1);
  assert.match(err.message, /Free includes 1 recipient link per page/);
  assert.match(err.upgrade_url, /pricing\?ref=recipient-links/);
});

test("nobody sees, renames or turns off another owner's recipient links", async () => {
  const t = await setup({ pro: [OWNER, OTHER] });
  await t.add("pg", OWNER);
  const l = await t.link("pg", "Acme");
  for (const [method, path, body] of [
    ["GET", "/api/pages/pg/links", undefined],
    ["GET", "/api/pages/pg/opens", undefined],
    ["GET", "/api/pages/pg/alerts", undefined],
    ["POST", "/api/pages/pg/links", { name: "mine now" }],
    ["PATCH", `/api/pages/pg/links/${l.id}`, { name: "x" }],
    ["DELETE", `/api/pages/pg/links/${l.id}`, undefined],
    ["PUT", "/api/pages/pg/alerts", { mode: "every" }],
  ] as const) {
    const res = body === undefined
      ? await t.call(path, { method, headers: t.as(OTHER) })
      : await t.post(path, body, t.as(OTHER), method);
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  // A missing page reads the same as someone else's.
  assert.equal((await t.call("/api/pages/nope/opens", { headers: t.as(OTHER) })).status, 404);
  // Another page's link id can't be used on this one.
  await t.add("mine", OTHER);
  assert.equal((await t.post(`/api/pages/mine/links/${l.id}`, { name: "x" }, t.as(OTHER), "PATCH")).status, 404);
  assert.equal((await t.post("/api/pages/mine/alerts", { mode: "first", recipient: l.id }, t.as(OTHER), "PUT")).status, 404);
  const rows = t.raw.prepare("SELECT name, revoked_at FROM recipient_links").all() as Json[];
  assert.deepEqual(rows.map((r) => [r.name, r.revoked_at]), [["Acme", null]]);
});

test("a page holds at most linksPerPage links, turned-off ones included", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  const max = OPEN_LIMITS.pro.linksPerPage;
  for (let i = 0; i < max; i++) t.raw.prepare("INSERT INTO recipient_links (page_id, token, owner_id, name, created_at) VALUES ('pg', ?, ?, 'n', 1)").run(`tok${String(i).padStart(9, "0")}`, OWNER);
  const res = await t.post("/api/pages/pg/links", { name: "one more" }, t.as(OWNER));
  assert.equal(res.status, 409);
  assert.equal((await json(res)).error.code, "limit_reached");
});

// --- Who gets the beacon -----------------------------------------------------------------

test("a person's browser gets the beacon; bots, unfurlers, prefetches, the owner and anonymous pages don't", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.add("anon", null);
  const person = await t.open("/p/pg");
  assert.equal(person.res.status, 200);
  assert.ok(person.token);
  assert.match(person.html, /\/c\/pg\/open/);
  assert.equal(person.res.headers.get("Cache-Control"), "private, no-store");

  for (const ua of ["Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0", ""]) {
    const bot = await t.open("/p/pg", { "User-Agent": ua });
    assert.equal(bot.res.status, 200, "the page still opens");
    assert.equal(bot.token, null, ua);
  }
  assert.equal((await t.open("/p/pg", { "Sec-Purpose": "prefetch" })).token, null);
  // The signed-in owner, and the owner's tools with the page's update token.
  assert.equal((await t.open("/p/pg", { ...t.as(OWNER), "X-Test-Via": "cookie" })).token, null);
  assert.equal((await t.open("/p/pg", { Authorization: "Bearer at_update_secret" })).token, null);
  // A wrong update token is just a visitor.
  assert.ok((await t.open("/p/pg", { Authorization: "Bearer at_wrong" })).token);
  // Someone else signed in is a visitor too.
  assert.ok((await t.open("/p/pg", t.as(OTHER))).token);
  assert.equal((await t.open("/p/anon")).token, null);
  assert.equal((await t.open("/embed/pg")).token, null);
});

test("?r= with a live link names the recipient; an unknown or turned-off link opens the page uncounted as anyone", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  const l = await t.link("pg", "Acme – Sarah");
  const named = await t.open(`/p/pg?r=${l.id}`);
  assert.equal((await O.verifyOpenToken(SECRET, "pg", named.token, Math.floor(Date.now() / 1000)) as Json).recipient, `l:${l.id}`);
  for (const r of ["AAAAAAAAAAAA", "short", "../../x"]) {
    const page = await t.open(`/p/pg?r=${encodeURIComponent(r)}`);
    assert.equal(page.res.status, 200);
    assert.equal((await O.verifyOpenToken(SECRET, "pg", page.token, Math.floor(Date.now() / 1000)) as Json).recipient, "", r);
  }
  await t.call(`/api/pages/pg/links/${l.id}`, { method: "DELETE", headers: t.as(OWNER) });
  const revoked = await t.open(`/p/pg?r=${l.id}`);
  assert.equal(revoked.res.status, 200, "a turned-off link still opens the page");
  assert.equal((await O.verifyOpenToken(SECRET, "pg", revoked.token, Math.floor(Date.now() / 1000)) as Json).recipient, "");
  // Served before it was turned off, counted after: it counts as nobody.
  const t2 = await setup({ pro: [OWNER] });
  await t2.add("pg", OWNER);
  const l2 = await t2.link("pg", "Bob");
  const early = await t2.open(`/p/pg?r=${l2.id}`);
  await t2.call(`/api/pages/pg/links/${l2.id}`, { method: "DELETE", headers: t2.as(OWNER) });
  assert.equal((await t2.beacon("pg", { token: early.token, phase: "open", ms: 2000 })).status, 204);
  assert.equal(t2.rows()[0]!.recipient, "");
});

// --- Counting opens --------------------------------------------------------------------

test("an open counts only after ~1.5 s on screen, once per load; pings add visible time", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  const page = await t.open("/p/pg", { "CF-IPCountry": "DE" });
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 400 })).status, 422);
  assert.equal(t.rows().length, 0);
  // A ping for a load that never counted keeps nothing.
  assert.equal((await t.beacon("pg", { token: page.token, phase: "ping", ms: 9000 })).status, 204);
  assert.equal(t.rows().length, 0);
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 1600 }, { "CF-IPCountry": "DE" })).status, 204);
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 1700 })).status, 204);
  let rows = t.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.recipient, "");
  assert.equal(rows[0]!.country, "DE");
  assert.equal(rows[0]!.device, "desktop");
  assert.equal(rows[0]!.ms, 1600);
  // Time goes up, never down, and can't run ahead of the clock.
  await t.beacon("pg", { token: page.token, phase: "ping", ms: 5000 });
  await t.beacon("pg", { token: page.token, phase: "end", ms: 3000 });
  rows = t.rows();
  assert.equal(rows[0]!.ms, 5000);
  await t.beacon("pg", { token: page.token, phase: "end", ms: 3_600_000 });
  assert.ok(t.rows()[0]!.ms < 20_000, "clamped to the time since the open");
  // Nothing about the viewer: no IP, user agent or cookie column exists.
  const cols = (t.raw.prepare("PRAGMA table_info(page_opens)").all() as Json[]).map((c) => c.name);
  assert.deepEqual(cols, ["page_id", "load_id", "owner_id", "recipient", "opened_at", "last_at", "ms", "slides", "country", "device", "limited", "updates"]);
});

test("beacons from bots, other pages, forged or stale tokens are not counted", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.add("pg2", OWNER);
  const page = await t.open("/p/pg");
  // A bot that ran the script anyway.
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 3000 }, { "User-Agent": "curl/8.0" })).status, 204);
  assert.equal(t.rows().length, 0);
  assert.equal((await t.beacon("pg2", { token: page.token, phase: "open", ms: 3000 })).status, 403);
  assert.equal((await t.beacon("pg", { token: page.token + "x", phase: "open", ms: 3000 })).status, 403);
  assert.equal((await t.beacon("pg", { token: page.token, phase: "look", ms: 3000 })).status, 422);
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 3000, slides: { "0": 5 } })).status, 422);
  // The page got a PIN after it was served: that load no longer counts.
  const meta = JSON.parse((await t.env.PAGES_KV.get("page:pg"))!);
  await t.env.PAGES_KV.put("page:pg", JSON.stringify({ ...meta, pin: "hashed-pin" }));
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 3000 })).status, 403);
  assert.equal(t.rows().length, 0);
});

test("Do Not Track and Global Privacy Control: the open counts, nothing else is kept", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  const a = await t.open("/p/pg");
  await t.beacon("pg", { token: a.token, phase: "open", ms: 2000, slides: { "1": 2000 } }, { "Sec-GPC": "1", "CF-IPCountry": "FR" });
  const b = await t.open("/p/pg");
  await t.beacon("pg", { token: b.token, phase: "open", ms: 2000, gpc: true }, { "CF-IPCountry": "FR" });
  await t.beacon("pg", { token: b.token, phase: "ping", ms: 60_000 }, { "CF-IPCountry": "FR" });
  const rows = t.rows();
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.limited, 1);
    assert.equal(r.ms, 0);
    assert.equal(r.country, "");
    assert.equal(r.device, "");
    assert.equal(r.slides, null);
  }
});

test("an 'only these people' visitor is recorded under their confirmed email", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER, { access: "people" });
  t.raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES ('pg', 'sam@client.com', ?, 1)").run(OWNER);
  t.raw.prepare("UPDATE pages SET access = 'people' WHERE id = 'pg'").run();
  const { accessCookieName, accessCookieValue } = await import("../src/lib/access-code.ts");
  const cookie = `${accessCookieName("pg")}=${await accessCookieValue(SECRET, "pg", "sam@client.com", Math.floor(Date.now() / 1000) + 600)}`;
  await t.visit("/p/pg", { Cookie: cookie });
  assert.equal(t.rows()[0]!.recipient, "e:sam@client.com");
  const report = await json(await t.call("/api/pages/pg/opens", { headers: t.as(OWNER) }));
  assert.equal(report.recipients[0].kind, "email");
  assert.equal(report.recipients[0].name, "sam@client.com");
});

// --- The report and gating ----------------------------------------------------------------

test("Pro sees each recipient's visits, time, slides, country and device; Free sees who opened it and when, not for how long", async () => {
  for (const pro of [true, false]) {
    const t = await setup({ pro: pro ? [OWNER] : [] });
    await t.add("deck", OWNER, {}, DECK);
    let token: string;
    if (pro) {
      token = (await t.link("deck", "Acme – Sarah")).id;
    } else {
      // Made while on Pro, before a downgrade.
      token = "SarahSarah12";
      t.raw.prepare("INSERT INTO recipient_links (page_id, token, owner_id, name, created_at) VALUES ('deck', ?, ?, 'Acme – Sarah', 1)").run(token, OWNER);
    }
    const page = await t.open(`/p/deck?r=${token}`, { "User-Agent": IPHONE, "CF-IPCountry": "GB" });
    await t.beacon("deck", { token: page.token, phase: "open", ms: 2000, slides: { "1": 2000 } }, { "User-Agent": IPHONE, "CF-IPCountry": "GB" });
    await t.beacon("deck", { token: page.token, phase: "end", ms: 9000, slides: { "1": 4000, "2": 5000 } }, { "User-Agent": IPHONE });
    // Someone with the plain link.
    await t.visit("/p/deck");
    const res = await t.call("/api/pages/deck/opens", { headers: t.as(OWNER) });
    assert.equal(res.status, 200);
    const r = await json(res);
    assert.equal(r.totals.opens, 2);
    assert.equal(r.totals.visits, 2);
    assert.equal(r.totals.recipients, 1);
    assert.ok(r.totals.first_opened_at);
    assert.equal(r.totals.others.opens, 1);
    if (pro) {
      assert.equal(r.plan.per_recipient, true);
      assert.equal(r.totals.total_seconds, 11);
      assert.deepEqual(r.totals.devices.map((d: Json) => d.device).sort(), ["desktop", "mobile"]);
      const sarah = r.recipients.find((x: Json) => x.link_id === token);
      assert.equal(sarah.name, "Acme – Sarah");
      assert.equal(sarah.opens, 1);
      assert.equal(sarah.total_seconds, 9);
      assert.deepEqual(sarah.slides, [{ slide: 1, seconds: 4 }, { slide: 2, seconds: 5 }]);
      assert.equal(sarah.visit_list[0].country, "GB");
      assert.equal(sarah.visit_list[0].device, "mobile");
      assert.equal(r.links[0].opens, 1);
      assert.equal(r.upgrade_url, null);
    } else {
      // Free (since 1 Dec 2026): the name, when and how often; never time, slides, country or device.
      assert.equal(r.plan.per_recipient, true);
      assert.equal(r.plan.time_on_page, false);
      const sarah = r.recipients.find((x: Json) => x.link_id === token);
      assert.equal(sarah.name, "Acme – Sarah");
      assert.equal(sarah.opens, 1);
      assert.ok(sarah.last_opened_at);
      assert.equal(sarah.total_seconds, null);
      assert.equal(sarah.slides, null);
      assert.equal(sarah.visit_list[0].seconds, null);
      assert.equal(sarah.visit_list[0].country, null);
      assert.equal(sarah.visit_list[0].device, null);
      assert.equal(r.totals.total_seconds, null);
      assert.equal(r.totals.countries, null);
      assert.equal(r.links[0].opens, 1);
      assert.ok(!JSON.stringify(r).includes("GB"), "no country leaks into a Free report");
      assert.match(r.upgrade_url, /pricing\?ref=opens/);
    }
  }
});

test("opens of one recipient within 30 minutes are one visit", () => {
  const base = 1_700_000_000_000;
  const row = (at: number, ms = 1000) => ({ loadId: String(at), recipient: "l:x", openedAt: at, lastAt: at + ms, ms, slides: null, country: "", device: "", limited: false });
  const visits = O.visitsOf([row(base), row(base + 10 * 60_000), row(base + 10 * 60_000 + VISIT_GAP_MS + 5000)], false);
  assert.equal(visits.length, 2);
  assert.equal(visits[1]!.opens, 2, "oldest visit last");
  assert.equal(visits[1]!.ms, 2000);
  assert.equal(O.visitsOf([row(base), row(base + 1000)], true).length, 2, "anonymous opens are each a visit");
});

// --- Alerts ----------------------------------------------------------------------------------

test("alert settings: Free gets first-open for the page; every-visit and per-recipient need Pro", async () => {
  const t = await setup({ pro: [OTHER] });
  await t.add("pg", OWNER);
  const first = await t.post("/api/pages/pg/alerts", { mode: "first" }, t.as(OWNER), "PUT");
  assert.equal(first.status, 200);
  const body = await json(first);
  assert.deepEqual(body.alerts, [{ recipient: null, mode: "first", digest: false, fired_at: null }]);
  assert.equal(body.alert_email, "owner7@example.com");
  for (const b of [{ mode: "every" }, { mode: "first", recipient: "sam@client.com" }]) {
    const res = await t.post("/api/pages/pg/alerts", b, t.as(OWNER), "PUT");
    assert.equal(res.status, 402, JSON.stringify(b));
    assert.equal((await json(res)).error.limit, "open_alerts");
  }
  assert.equal((await t.post("/api/pages/pg/alerts", { mode: "loud" }, t.as(OWNER), "PUT")).status, 400);
  assert.equal((await t.post("/api/pages/pg/alerts", { mode: "off" }, t.as(OWNER), "PUT")).status, 200);
  // No email on the account: nothing to send alerts to.
  t.raw.prepare("UPDATE users SET email = NULL WHERE id = ?").run(OWNER);
  const none = await t.post("/api/pages/pg/alerts", { mode: "first" }, t.as(OWNER), "PUT");
  assert.equal(none.status, 422);
  assert.equal((await json(none)).error.code, "no_email");
  // Pro: every visit, per recipient, digest.
  await t.add("pro", OTHER);
  const l = await t.link("pro", "Acme", OTHER);
  assert.equal((await t.post("/api/pages/pro/alerts", { mode: "every", digest: true }, t.as(OTHER), "PUT")).status, 200);
  const per = await json(await t.post("/api/pages/pro/alerts", { mode: "first", recipient: l.id }, t.as(OTHER), "PUT"));
  assert.deepEqual(per.alerts.map((a: Json) => [a.recipient, a.mode, a.digest]), [[null, "every", true], [`l:${l.id}`, "first", true]]);
});

test("a first-open alert fires once; every-visit fires per visit, not per reload; the owner never fires one", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  await t.post("/api/pages/pg/alerts", { mode: "first" }, t.as(OWNER), "PUT");
  // The owner looking: no beacon, no alert.
  assert.equal((await t.open("/p/pg", t.as(OWNER))).token, null);
  await t.visit("/p/pg");
  await t.visit("/p/pg");
  assert.equal(t.queue().length, 1);

  const l = await t.link("pg", "Acme – Sarah");
  await t.post("/api/pages/pg/alerts", { mode: "every", recipient: l.id }, t.as(OWNER), "PUT");
  await t.visit(`/p/pg?r=${l.id}`);
  await t.visit(`/p/pg?r=${l.id}`); // a reload within the visit
  assert.equal(t.queue().length, 2, "one more: the recipient's first visit");
  // 31 minutes later it's a new visit.
  t.raw.prepare("UPDATE page_opens SET opened_at = opened_at - ?, last_at = last_at - ?").run(31 * 60_000, 31 * 60_000);
  await t.visit(`/p/pg?r=${l.id}`);
  assert.equal(t.queue().length, 3);
});

/** A sender that keeps what it sends. */
function sink() {
  const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
  return { sent, sender: { kind: "log" as const, async send(m: { to: string; subject: string; text: string; html: string }) { sent.push(m); } } };
}

test("an alert waits for the visit to go quiet, then one email says who, which page, when, how long and which slides", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("deck", OWNER, {}, DECK.replace("<title>Pitch</title>", "<title>Pitch</title>"));
  t.raw.prepare("UPDATE pages SET title = ? WHERE id = 'deck'").run("Seed round\r\nBcc: victim@x.co");
  const l = await t.link("deck", "Acme – Sarah\r\nBcc: victim@x.co");
  await t.post("/api/pages/deck/alerts", { mode: "every" }, t.as(OWNER), "PUT");
  const page = await t.open(`/p/deck?r=${l.id}`, { "CF-IPCountry": "US" });
  await t.beacon("deck", { token: page.token, phase: "open", ms: 2000, slides: { "1": 2000 } }, { "CF-IPCountry": "US" });
  await t.beacon("deck", { token: page.token, phase: "end", ms: 125_000, slides: { "1": 60_000, "2": 40_000, "3": 25_000 } });
  // Make the clock-cap not clip the test's long visit.
  t.raw.prepare("UPDATE page_opens SET ms = 125000, opened_at = opened_at - 130000").run();
  const { sent, sender } = sink();
  const now = Date.now();
  // Still active: it waits.
  let r = await runOpenAlerts(t.env as never, now + 1000, sender);
  assert.equal(sent.length, 0);
  assert.equal(t.queue().length, 1);
  r = await runOpenAlerts(t.env as never, now + ALERT_QUIET_MS + 5000, sender);
  assert.equal(r.sent, 1);
  assert.equal(sent.length, 1);
  assert.equal(t.queue().length, 0);
  const m = sent[0]!;
  assert.equal(m.to, "owner7@example.com");
  assert.ok(!/[\r\n]/.test(m.subject), "no header injection through the name or title");
  assert.match(m.subject, /^Acme – Sarah Bcc: victim@x\.co opened “Seed round Bcc: victim@x\.co”$/);
  assert.match(m.text, /Acme – Sarah Bcc: victim@x\.co opened it .* UTC for 2 min 5 s \(United States, desktop\)\. Slides seen: 1–3/);
  assert.match(m.text, /https:\/\/aired\.test\/dashboard#page\/deck\/opens/);
  assert.ok(!/<img|<script|\?r=/i.test(m.html), "no images, scripts or tracked links in the email");
  assert.ok(!m.html.includes("\r\nBcc"), "names are one line in the HTML too");
});

test("alerts are throttled per page (5 min, or an hour with the digest) and capped per account per day", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  await t.post("/api/pages/pg/alerts", { mode: "every" }, t.as(OWNER), "PUT");
  const { sent, sender } = sink();
  // Well past the quiet time, so a slow machine can't make a visit look active.
  const quiet = () => t.raw.prepare("UPDATE page_opens SET last_at = last_at - ?, opened_at = opened_at - ?").run(ALERT_QUIET_MS * 3, ALERT_QUIET_MS * 3);
  const age = () => t.raw.prepare("UPDATE open_alert_queue SET queued_at = queued_at - ?").run(ALERT_QUIET_MS * 3);
  // Three people, each through their own link.
  const links = [];
  for (const n of ["Ann", "Bo", "Cy", "Di", "Ed"]) links.push(await t.link("pg", n));
  for (const l of links.slice(0, 3)) await t.visit(`/p/pg?r=${l.id}`);
  quiet(); age();
  let now = Date.now();
  await runOpenAlerts(t.env as never, now, sender);
  assert.equal(sent.length, 1, "three visits, one email");
  assert.match(sent[0]!.subject, /^3 visits to “Proposal”$/);
  // More visits right after: they wait for the page's gap.
  for (const l of links.slice(3)) await t.visit(`/p/pg?r=${l.id}`);
  quiet(); age();
  await runOpenAlerts(t.env as never, now + 1000, sender);
  assert.equal(sent.length, 1);
  assert.equal(t.queue().length, 2);
  await runOpenAlerts(t.env as never, now + ALERT_PAGE_GAP_SECONDS * 1000 + 2000, sender);
  assert.equal(sent.length, 2);

  // The digest: one an hour.
  await t.post("/api/pages/pg/alerts", { mode: "every", digest: true }, t.as(OWNER), "PUT");
  t.raw.prepare("DELETE FROM rate_limits").run();
  const more = [await t.link("pg", "Fay"), await t.link("pg", "Gus")];
  await t.visit(`/p/pg?r=${more[0]!.id}`);
  quiet(); age();
  now = Date.now();
  await runOpenAlerts(t.env as never, now, sender);
  assert.equal(sent.length, 3);
  await t.visit(`/p/pg?r=${more[1]!.id}`);
  quiet(); age();
  await runOpenAlerts(t.env as never, now + 10 * 60_000, sender);
  assert.equal(sent.length, 3, "within the hour: waits");
  assert.ok((t.queue()[0]!.not_before as number) >= now + 59 * 60_000, "and the page is put off until its window ends");
  await runOpenAlerts(t.env as never, now + 61 * 60_000, sender);
  assert.equal(sent.length, 4);

  // The account's ceiling for anonymous opens: past it, those visits are dropped, not sent.
  t.raw.prepare("DELETE FROM rate_limits").run();
  t.raw.prepare("UPDATE page_opens SET opened_at = opened_at - ?, last_at = last_at - ?").run(VISIT_GAP_MS * 2, VISIT_GAP_MS * 2);
  t.raw.prepare("INSERT INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, ?, ?)").run(`alert:o:${OWNER}`, Date.now(), OPEN_LIMITS.pro.alertsPerDay, Date.now() + 86_400_000);
  await t.visit("/p/pg");
  quiet(); age();
  const r = await runOpenAlerts(t.env as never, Date.now() + 2 * 3_600_000, sender);
  assert.equal(sent.length, 4);
  assert.equal(r.dropped, 1);
  assert.equal(t.queue().length, 0);
});

test("a Free alert names who opened it, not for how long; a page that changed hands alerts nobody", async () => {
  const t = await setup();
  await t.add("pg", OWNER, { access: "people" });
  t.raw.prepare("UPDATE pages SET access = 'people' WHERE id = 'pg'").run();
  t.raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES ('pg', 'sam@client.com', ?, 1)").run(OWNER);
  await t.post("/api/pages/pg/alerts", { mode: "first" }, t.as(OWNER), "PUT");
  const { accessCookieName, accessCookieValue } = await import("../src/lib/access-code.ts");
  const cookie = `${accessCookieName("pg")}=${await accessCookieValue(SECRET, "pg", "sam@client.com", Math.floor(Date.now() / 1000) + 600)}`;
  await t.visit("/p/pg", { Cookie: cookie });
  t.raw.prepare("UPDATE page_opens SET last_at = last_at - ?").run(ALERT_QUIET_MS + 1000);
  const { sent, sender } = sink();
  await runOpenAlerts(t.env as never, Date.now() + ALERT_QUIET_MS + 1000, sender);
  assert.equal(sent.length, 1);
  // Free names the recipient since 1 Dec 2026 (lib/open-limits.ts perRecipient).
  assert.match(sent[0]!.subject, /^sam@client\.com opened “Proposal”$/);
  assert.ok(!/ for \d/.test(sent[0]!.text), "no time on page on Free");

  // Queued, then the page moves to another account: the old owner's alert is dropped.
  const t2 = await setup();
  await t2.add("pg", OWNER);
  await t2.post("/api/pages/pg/alerts", { mode: "first" }, t2.as(OWNER), "PUT");
  await t2.visit("/p/pg");
  t2.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'pg'").run(OTHER);
  const s2 = sink();
  const r = await runOpenAlerts(t2.env as never, Date.now() + ALERT_MAX_WAIT_MS_PLUS(), s2.sender);
  assert.equal(s2.sent.length, 0);
  assert.equal(r.dropped, 1);
});

function ALERT_MAX_WAIT_MS_PLUS() {
  return 31 * 60_000;
}

// --- Abuse limits (security review) -------------------------------------------------------------

test("a flood of anonymous opens from one network stops at its share, and never uses up recipients' budget", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  const l = await t.link("pg", "Acme – Sarah");
  const flood = { "CF-Connecting-IP": "198.51.100.7" };
  for (let i = 0; i < OPENS_PER_NETWORK_DAY; i++) await t.visit("/p/pg", flood);
  await t.visit("/p/pg", flood);
  assert.equal(t.rows().length, OPENS_PER_NETWORK_DAY, "one network's share is used up");
  // Another network still counts.
  await t.visit("/p/pg", { "CF-Connecting-IP": "203.0.113.50" });
  assert.equal(t.rows().length, OPENS_PER_NETWORK_DAY + 1);
  // The page's whole anonymous budget used up (many networks): a recipient's open still counts.
  t.raw.prepare("INSERT OR REPLACE INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, ?, ?)").run("opens:p:pg", Date.now(), OPENS_PER_PAGE_DAY, Date.now() + 86_400_000);
  await t.visit("/p/pg", { "CF-Connecting-IP": "192.0.2.1" });
  assert.equal(t.rows().filter((r) => r.recipient === "").length, OPENS_PER_NETWORK_DAY + 1, "anonymous opens stopped");
  await t.visit(`/p/pg?r=${l.id}`, flood);
  assert.equal(t.rows().filter((r) => r.recipient === `l:${l.id}`).length, 1, "Sarah's open still counted");
});

test("one page load can't write forever: pings stop after OPEN_UPDATES_PER_LOAD", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  const token = await t.visit("/p/pg");
  await t.beacon("pg", { token, phase: "ping", ms: 4000 });
  assert.equal(t.rows()[0]!.updates, 1);
  t.raw.prepare("UPDATE page_opens SET updates = ?, opened_at = opened_at - 600000").run(OPEN_UPDATES_PER_LOAD);
  assert.equal((await t.beacon("pg", { token, phase: "ping", ms: 90_000 })).status, 204);
  assert.equal(t.rows()[0]!.ms, 4000, "nothing written past the cap");
});

test("an alert queued after a page changed hands goes to its new owner, never the previous one", async () => {
  const t = await setup({ pro: [OWNER, OTHER] });
  await t.add("pg", OWNER);
  await t.post("/api/pages/pg/alerts", { mode: "every" }, t.as(OWNER), "PUT");
  await t.visit("/p/pg"); // queued under the first owner
  // The page moves to OTHER, who turns on alerts; a visit is queued under them.
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'pg'").run(OTHER);
  const meta = JSON.parse((await t.env.PAGES_KV.get("page:pg"))!);
  await t.env.PAGES_KV.put("page:pg", JSON.stringify({ ...meta, ownerId: OTHER }));
  await t.post("/api/pages/pg/alerts", { mode: "every" }, t.as(OTHER), "PUT");
  await t.visit("/p/pg");
  // The old owner's queued entry comes first.
  t.raw.prepare("UPDATE open_alert_queue SET queued_at = queued_at - 100000 WHERE owner_id = ?").run(OWNER);
  t.raw.prepare("UPDATE page_opens SET last_at = last_at - ?").run(ALERT_QUIET_MS * 3);
  const { sent, sender } = sink();
  await runOpenAlerts(t.env as never, Date.now() + ALERT_QUIET_MS * 2, sender);
  assert.deepEqual(sent.map((m) => m.to), [`owner${OTHER}@example.com`]);
  assert.equal(t.queue().length, 0);
});

// --- Second security review ---------------------------------------------------------------------

test("a replayed open never touches a budget; one recipient and one network each have their own cap", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  const [sarah, sam] = [await t.link("pg", "Sarah"), await t.link("pg", "Sam")];
  const page = await t.open(`/p/pg?r=${sarah.id}`);
  for (let i = 0; i < 40; i++) assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 2000 })).status, 204);
  assert.equal(t.rows().length, 1);
  const used = (b: string) => ((t.raw.prepare("SELECT count FROM rate_limits WHERE bucket = ?").get(b) as Json | undefined)?.count ?? 0);
  assert.equal(used("opens:r:pg"), 1, "40 replays, one slot");
  // One recipient's cap: someone holding Sarah's link can only crowd out Sarah's opens.
  const recipientBucket = (t.raw.prepare("SELECT bucket FROM rate_limits WHERE bucket LIKE 'opens:rr:pg:%'").get() as Json).bucket as string;
  t.raw.prepare("UPDATE rate_limits SET count = ? WHERE bucket = ?").run(OPENS_PER_RECIPIENT_DAY, recipientBucket);
  await t.visit(`/p/pg?r=${sarah.id}`);
  assert.equal(t.rows().length, 1, "Sarah's cap reached");
  await t.visit(`/p/pg?r=${sam.id}`);
  assert.equal(t.rows().length, 2, "Sam still counts");
  // One network's cap for recipient opens.
  const net = await O.keyedHash(SECRET, "net", visitorNetwork("203.0.113.9"));
  t.raw.prepare("INSERT OR REPLACE INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, ?, ?)").run(`opens:rn:pg:${net}`, Date.now(), RECIPIENT_OPENS_PER_NETWORK_DAY, Date.now() + 86_400_000);
  t.raw.prepare("DELETE FROM page_opens").run();
  await t.visit(`/p/pg?r=${sam.id}`);
  assert.equal(t.rows().length, 0, "that network's recipient opens are capped");
  await t.visit(`/p/pg?r=${sam.id}`, { "CF-Connecting-IP": "192.0.2.77" });
  assert.equal(t.rows().length, 1, "another network still counts");
});

test("parallel copies of one open take one slot from each budget", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  const l = await t.link("pg", "Sarah");
  const page = await t.open(`/p/pg?r=${l.id}`);
  const codes = await Promise.all(Array.from({ length: 20 }, () => t.beacon("pg", { token: page.token, phase: "open", ms: 2000 }).then((r) => r.status)));
  assert.ok(codes.every((c) => c === 204));
  assert.equal(t.rows().length, 1);
  const counts = t.raw.prepare("SELECT bucket, count FROM rate_limits WHERE bucket LIKE 'opens:%'").all() as Json[];
  assert.equal(counts.length, 3, "the network, recipient and page budgets");
  for (const c of counts) assert.equal(c.count, 1, String(c.bucket));
});

test("an owner with more due pages than one run reads can't crowd out another owner", async () => {
  const t = await setup({ pro: [OWNER, OTHER] });
  const queueRow = (page: string, owner: number, age: number) => {
    const load = `L${page}`.padEnd(22, "x");
    t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at, ms) VALUES (?, ?, ?, '', ?, ?, 2000)").run(page, load, owner, Date.now() - 3_600_000, Date.now() - 3_600_000);
    t.raw.prepare("INSERT INTO open_alert_queue (page_id, load_id, owner_id, queued_at) VALUES (?, ?, ?, ?)").run(page, load, owner, Date.now() - age);
  };
  // OWNER's 8 pages are all older than OTHER's one; a run reads only 6 candidates.
  for (let i = 0; i < 8; i++) {
    await t.add(`a${i}`, OWNER);
    queueRow(`a${i}`, OWNER, 3_600_000 - i);
  }
  await t.add("b1", OTHER);
  queueRow("b1", OTHER, 1_800_000);
  const { sent, sender } = sink();
  await runOpenAlerts(t.env as never, Date.now(), sender, undefined, 6);
  assert.ok(sent.some((m) => m.to === `owner${OTHER}@example.com`), "OTHER's page is in the run");
  assert.equal(sent.filter((m) => m.to === `owner${OWNER}@example.com`).length, ALERT_PAGES_PER_OWNER);
});

test("a beacon can't claim more time than has passed since the page was served", async () => {
  const t = await setup();
  await t.add("deck", OWNER, {}, DECK);
  // The clock only moves when the test says: on a busy machine real time between
  // serving and the beacon (or the token's whole-second rounding) used to let
  // "sent at once" count as more than a second later.
  const thaw = freeze();
  try {
    // An open sent at once, before the threshold could have passed.
    const res = await t.call("/p/deck", { headers: { "User-Agent": CHROME } });
    const token = /"token":"(o1\.[^"]+)"/.exec(await res.text())![1]!;
    assert.equal((await t.beacon("deck", { token, phase: "open", ms: 2000 })).status, 422);
    // Just under the threshold (less the half second of leeway) is still too early.
    read(900);
    assert.equal((await t.beacon("deck", { token, phase: "open", ms: 2000 })).status, 422);
    // 2.5 s after serving it may open, but claiming 4 hours and every slide is cut to what's possible.
    read(1600);
    assert.equal((await t.beacon("deck", { token, phase: "open", ms: 4 * 3_600_000, slides: { "1": 4 * 3_600_000, "2": 3_000_000 } })).status, 204);
    const row = t.rows()[0]!;
    assert.equal(row.ms, 2500 + 10_000, "the time since serving, plus the clock slack");
    for (const v of Object.values(JSON.parse(row.slides as string) as Record<string, number>)) assert.ok(v <= (row.ms as number));
  } finally {
    thaw();
  }
});

test("rate-limit buckets name the network by a keyed hash, never a plain hash of the address", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.visit("/p/pg", { "CF-Connecting-IP": "198.51.100.23" });
  const buckets = (t.raw.prepare("SELECT bucket FROM rate_limits").all() as Json[]).map((r) => r.bucket as string).join(" ");
  assert.ok(buckets.includes(await O.keyedHash(SECRET, "net", visitorNetwork("198.51.100.23"))));
  assert.ok(!buckets.includes(await hashToHex(visitorNetwork("198.51.100.23"), 16)), "the unsalted hash isn't there");
});

test("strangers opening a page over and over set off one whole-page alert, and can't use up named alerts", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  await t.post("/api/pages/pg/alerts", { mode: "every" }, t.as(OWNER), "PUT");
  for (let i = 0; i < 5; i++) await t.visit("/p/pg", { "CF-Connecting-IP": `198.51.100.${i + 1}` });
  assert.equal(t.queue().length, 1, "five anonymous opens within 30 minutes: one alert");
  // The anonymous allowance is used up; a recipient's visit still emails.
  t.raw.prepare("INSERT INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, ?, ?)").run(`alert:o:${OWNER}`, Date.now(), OPEN_LIMITS.pro.alertsPerDay, Date.now() + 86_400_000);
  const l = await t.link("pg", "Acme – Sarah");
  await t.visit(`/p/pg?r=${l.id}`);
  t.raw.prepare("UPDATE page_opens SET opened_at = opened_at - ?, last_at = last_at - ?").run(ALERT_QUIET_MS * 3, ALERT_QUIET_MS * 3);
  t.raw.prepare("UPDATE open_alert_queue SET queued_at = queued_at - ?").run(ALERT_QUIET_MS * 3);
  const { sent, sender } = sink();
  const r = await runOpenAlerts(t.env as never, Date.now() + 1000, sender);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.subject, /^Acme – Sarah opened/);
  assert.equal(r.dropped, 1, "the anonymous one is dropped");
});

test("the alert cron takes due pages only, a few per account, within its time budget", async () => {
  const t = await setup({ pro: [OWNER, OTHER] });
  const queueRow = (page: string, owner: number, notBefore = 0) => {
    t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at, ms) VALUES (?, ?, ?, '', ?, ?, 2000)").run(page, `L${page}`.padEnd(22, "x"), owner, Date.now() - 3_600_000, Date.now() - 3_600_000);
    t.raw.prepare("INSERT INTO open_alert_queue (page_id, load_id, owner_id, queued_at, not_before) VALUES (?, ?, ?, ?, ?)").run(page, `L${page}`.padEnd(22, "x"), owner, Date.now() - 3_600_000 + Number(page.slice(1)), notBefore);
  };
  // 30 of OWNER's pages are put off (a closed digest window); 8 more are due; OTHER has one due.
  for (let i = 0; i < 38; i++) {
    await t.add(`a${i}`, OWNER);
    queueRow(`a${i}`, OWNER, i < 30 ? Date.now() + 3_600_000 : 0);
  }
  await t.add("b1", OTHER);
  queueRow("b1", OTHER);
  const { sent, sender } = sink();
  const r = await runOpenAlerts(t.env as never, Date.now(), sender);
  assert.equal(r.pages, ALERT_PAGES_PER_OWNER + 1, "OWNER gets a few turns, OTHER gets one");
  assert.ok(sent.some((m) => m.to === `owner${OTHER}@example.com`), "the other account isn't held up");
  assert.equal(sent.filter((m) => m.to === `owner${OWNER}@example.com`).length, ALERT_PAGES_PER_OWNER);
  // No time left: nothing is taken.
  assert.equal((await runOpenAlerts(t.env as never, Date.now(), sender, 0)).pages, 0);
});

test("housekeeping keeps a new owner's opens when it removes the previous owner's", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.visit("/p/pg");
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'pg'").run(OTHER);
  const meta = JSON.parse((await t.env.PAGES_KV.get("page:pg"))!);
  await t.env.PAGES_KV.put("page:pg", JSON.stringify({ ...meta, ownerId: OTHER }));
  await t.visit("/p/pg");
  assert.equal(t.rows().length, 2);
  await pruneOpens(t.env.DB, Date.now());
  assert.deepEqual(t.rows().map((r) => r.owner_id), [OTHER]);
});

test("a visitor who deletes their aired account is taken out of other owners' open records", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("pg", OWNER);
  const VISITOR = 9;
  t.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, 'Sam@Client.com', 'Sam', 'sam', ?)").run(VISITOR, new Date().toISOString());
  t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at) VALUES ('pg', ?, ?, 'e:sam@client.com', 1, 1)").run("S".repeat(22), OWNER);
  t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at) VALUES ('pg', ?, ?, 'e:kim@client.com', 1, 1)").run("K".repeat(22), OWNER);
  t.raw.prepare("INSERT INTO open_alerts (page_id, scope, owner_id, mode, created_at) VALUES ('pg', 'e:sam@client.com', ?, 'every', 1)").run(OWNER);
  await deleteAccountRows(t.env.DB, VISITOR);
  assert.deepEqual(t.rows().map((r) => r.recipient).sort(), ["", "e:kim@client.com"], "the open stays in the totals, without the address");
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM open_alerts").get() as Json).n, 0);
});

// --- Cleanup -------------------------------------------------------------------------------------

test("deleting the page, deleting the account, a new owner and 90 days each remove the opens", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.add("a", OWNER);
  await t.add("b", OWNER);
  await t.add("c", OWNER);
  for (const id of ["a", "b", "c"]) {
    await t.link(id, "Acme");
    await t.post(`/api/pages/${id}/alerts`, { mode: "first" }, t.as(OWNER), "PUT");
    await t.visit(`/p/${id}`);
  }
  const count = (id: string) => ["recipient_links", "page_opens", "open_alerts", "open_alert_queue"].map((tb) => (t.raw.prepare(`SELECT COUNT(*) AS n FROM ${tb} WHERE page_id = ?`).get(id) as Json).n);
  assert.deepEqual(count("a"), [1, 1, 1, 1]);
  const loaded = await loadPage(t.env as never, "a");
  await deletePage(t.env as never, loaded!, () => {});
  assert.deepEqual(count("a"), [0, 0, 0, 0]);
  // b changes hands: housekeeping removes the old owner's rows.
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'b'").run(OTHER);
  // c's open is 91 days old.
  t.raw.prepare("UPDATE page_opens SET opened_at = ? WHERE page_id = 'c'").run(Date.now() - 91 * 86_400_000);
  await pruneOpens(t.env.DB, Date.now());
  assert.deepEqual(count("b"), [0, 0, 0, 0]);
  assert.deepEqual(count("c"), [1, 0, 1, 1]);
  await deleteAccountRows(t.env.DB, OWNER);
  assert.deepEqual(count("c"), [0, 0, 0, 0]);
});
