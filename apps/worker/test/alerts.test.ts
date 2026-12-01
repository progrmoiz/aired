import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { setupApi } from "./helpers/api-app.ts";
import { waitFor } from "./helpers/wait.ts";

const { viewer } = await import("../src/routes/viewer.ts");
const { openBeacon } = await import("../src/routes/opens.ts");
const { digestOff } = await import("../src/routes/alerts.ts");
const { closingViewer } = await import("../src/routes/closing-viewer.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { buildContent } = await import("../src/lib/page-content.ts");
const A = await import("../src/lib/alert-channels.ts");
const E = await import("../src/lib/alert-events.ts");
const L = await import("../src/lib/alert-limits.ts");
const H = await import("../src/lib/alert-hooks.ts");
const R = await import("../src/lib/reading-map.ts");
const D = await import("../src/lib/digest.ts");
const { pruneAlerts } = await import("../src/lib/alert-store.ts");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");

// The open beacon refuses times longer than has passed since the page was served:
// each page served moves the test clock on 2.5 s, as a person reading it would.
const realNow = Date.now.bind(Date);
let skew = 0;
Date.now = () => realNow() + skew;
const read = (ms = 2500) => { skew += ms; };

const OWNER = 7;
const FREE = 8;
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
type Json = Record<string, any>;
const json = async (r: Response) => (await r.json()) as Json;

// --- A fake internet ---------------------------------------------------------------------

type Sent = { url: string; headers: Record<string, string>; body: string };
let sent: Sent[] = [];
let answer: (url: string) => Response | Promise<Response> = () => new Response("ok", { status: 200 });
let dns: Record<string, string[]> = {};
E.alertNet.fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? {}).forEach((v, k) => { headers[k] = v; });
  sent.push({ url, headers, body: String(init?.body ?? "") });
  return answer(url);
}) as typeof fetch;
E.alertNet.resolve = async (host: string) => dns[host] ?? ["93.184.215.14"];
const reset = () => { sent = []; answer = () => new Response("ok", { status: 200 }); dns = {}; };

function fakeR2() {
  const objects = new Map<string, string>();
  let n = 0;
  return {
    async get(key: string) { const v = objects.get(key); return v === undefined ? null : { etag: `e${n}`, async text() { return v; }, body: v, customMetadata: {} }; },
    async head(key: string) { return objects.has(key) ? { key, etag: `e${n}` } : null; },
    async put(key: string, v: string) { objects.set(key, String(v)); n++; return { key, etag: `e${n}` }; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) objects.delete(k); },
    async list() { return { objects: [], truncated: false }; },
  };
}

async function setup() {
  reset();
  const api = setupApi({ routes: (app) => { app.route("/", digestOff as never); app.route("/", closingViewer as never); app.route("/", openBeacon as never); app.route("/", viewer as never); } });
  const env = api.env as Record<string, any>;
  env.PAGES_BUCKET = fakeR2();
  env.SITE_ORIGIN = "https://aired.test";
  env.BILLING_ENABLED = "1";
  env.SOURCES_KEY = "k".repeat(32);
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await env.PAGES_KV.put(`ent:${OWNER}`, JSON.stringify({ status: "active", currentPeriodEnd: future }));
  for (const uid of [OWNER, FREE]) api.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(uid, `owner${uid}@example.com`, `U${uid}`, `u${uid}`, new Date().toISOString());
  const as = (user: number) => ({ "X-Test-User": String(user) });
  const add = async (id: string, ownerId: number, source = "<html><head><title>Proposal</title></head><body><h1>Intro</h1><p>Hi</p><h2>Pricing</h2><p>$</p><h2>Next steps</h2></body></html>") => {
    const content = buildContent({ html: source });
    const meta = { id, title: "Proposal", size: content.html.length, tokenHash: await hashToken("at_update_secret"), pin: null, reads: null, readCount: 0, permanent: true, createdAt: new Date(Date.now() - 1000).toISOString(), expiresAt: null, ownerId, project: null };
    await insertPageRow(env.DB, rowFromMetadata(meta as never, null, Date.now()));
    await env.PAGES_KV.put(`page:${id}`, serializeMetadata(meta as never));
    await env.PAGES_BUCKET.put(`pages/${id}/index.html`, content.html);
  };
  const open = async (path: string, headers: Record<string, string> = {}) => {
    const res = await api.call(path, { headers: { "User-Agent": CHROME, ...headers } });
    const html = await res.text();
    read();
    const m = /"token":"(o1\.[^"]+)"/.exec(html);
    return { html, token: m ? m[1]! : null };
  };
  const beacon = (id: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    api.call(`/c/${id}/open`, { method: "POST", headers: { "Content-Type": "text/plain", Origin: "null", "User-Agent": CHROME, ...headers }, body: JSON.stringify(body) });
  const webhook = async (url = "https://hooks.example.com/aired", events?: string[]) => {
    // From the website (a signed-in browser), so it starts active.
    const res = await api.post("/api/me/alerts/channels", { kind: "webhook", url, ...(events ? { events } : {}) }, { ...as(OWNER), "X-Test-Via": "cookie" });
    assert.equal(res.status, 201, await res.clone().text());
    return json(res);
  };
  const outbox = () => api.raw.prepare("SELECT * FROM alert_outbox").all() as Json[];
  const deliveries = () => api.raw.prepare("SELECT * FROM alert_deliveries ORDER BY id").all() as Json[];
  const channel = (id: string) => api.raw.prepare("SELECT * FROM alert_channels WHERE id = ?").get(id) as Json;
  return { ...api, env, as, add, open, beacon, webhook, outbox, deliveries, channel };
}

// --- SSRF ------------------------------------------------------------------------------------

test("webhook URLs: https on a public host only; private, loopback, link-local, metadata and aired itself are refused", () => {
  const own = ["aired.sh", "aired.test"];
  const bad = [
    "http://hooks.example.com/x",
    "https://localhost/x",
    "https://127.0.0.1/x",
    "https://10.0.0.5/x",
    "https://172.16.3.4/x",
    "https://192.168.1.1/x",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/x",
    "https://0.0.0.0/x",
    "https://[::1]/x",
    "https://[fe80::1]/x",
    "https://[fd00::1]/x",
    "https://[::ffff:127.0.0.1]/x",
    "https://[::ffff:169.254.169.254]/x",
    "https://[64:ff9b::a9fe:a9fe]/x",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://printer.local/x",
    "https://intranet/x",
    "https://hooks.example.com:8443/x",
    "https://user:pass@hooks.example.com/x",
    "https://aired.sh/api/me",
    "https://api.aired.test/x",
    "https://hooks.example.com/cdn-cgi/trace",
    "ftp://hooks.example.com/x",
    "not a url",
    "",
    42,
  ];
  for (const u of bad) assert.equal(A.checkWebhookUrl(u, own).ok, false, String(u));
  for (const u of ["https://hooks.zapier.com/hooks/catch/123/abc/", "https://hook.eu1.make.com/xyz", "https://n8n.example.com/webhook/aired", "https://93.184.215.14/hook"]) {
    const r = A.checkWebhookUrl(u, own);
    assert.equal(r.ok, true, u);
  }
  const hint = A.checkWebhookUrl("https://hooks.zapier.com/hooks/catch/123/abcdef/", own);
  assert.ok(hint.ok && hint.hint === "hooks.zapier.com/…cdef", JSON.stringify(hint));
});

test("Slack URLs: only https://hooks.slack.com incoming webhooks", () => {
  assert.equal(A.checkSlackUrl("https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX").ok, true);
  assert.equal(A.checkSlackUrl("https://hooks.slack.com/triggers/T000/123/abcdefabcdef").ok, true);
  for (const u of [
    "http://hooks.slack.com/services/T000/B000/XXXX",
    "https://hooks.slack.com.evil.com/services/T000/B000/XXXXXXXX",
    "https://evil.com/hooks.slack.com/services/T000/B000/XXXXXXXX",
    "https://hooks.slack.com/api/chat.postMessage",
    "https://hooks.slack.com/services/T000/B000/XXXXXXXX?redirect=https://x",
    "https://hooks.slack.com:444/services/T000/B000/XXXXXXXX",
    "https://u:p@hooks.slack.com/services/T000/B000/XXXXXXXX",
    "https://hooks.slack.com/services/../../x",
  ]) assert.equal(A.checkSlackUrl(u).ok, false, u);
});

const PAYLOAD = (type: any = "page.opened", data: Record<string, unknown> = { recipient: { kind: "link", name: "Acme – Sarah" }, country: "GB", device: "desktop" }) => ({
  id: "evt_test", type, created_at: "2026-12-01T00:00:00.000Z",
  page: { id: "pg", title: "Proposal", url: "https://aired.test/p/pg", dashboard_url: "https://aired.test/dashboard#page/pg/opens" }, data,
});
const NET = () => ({ fetcher: E.alertNet.fetcher, resolve: E.alertNet.resolve!, ownHosts: ["aired.test"] });

test("a delivery never reaches a private address: a name that resolves privately, a redirect, a timeout", async () => {
  reset();
  // DNS rebinding: a public-looking name that points inside.
  dns["rebind.example.com"] = ["169.254.169.254"];
  let r = await A.deliver({ kind: "webhook", url: "https://rebind.example.com/x", secret: "whsec_x" }, PAYLOAD(), NET());
  assert.equal(r.ok, false);
  assert.equal(r.permanent, true);
  assert.equal(sent.length, 0, "nothing is sent to a name that resolves privately");
  dns["mixed.example.com"] = ["93.184.215.14", "10.1.2.3"];
  r = await A.deliver({ kind: "webhook", url: "https://mixed.example.com/x", secret: null }, PAYLOAD(), NET());
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0, "one private address among public ones is enough to refuse");
  dns["six.example.com"] = ["::ffff:7f00:1"];
  r = await A.deliver({ kind: "webhook", url: "https://six.example.com/x", secret: null }, PAYLOAD(), NET());
  assert.equal(r.ok, false);
  assert.equal(sent.length, 0);

  // A redirect, even to a public place, isn't followed (and a redirect to metadata never could be).
  answer = () => new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/latest/meta-data/" } });
  r = await A.deliver({ kind: "webhook", url: "https://hooks.example.com/x", secret: null }, PAYLOAD(), NET());
  assert.equal(r.ok, false);
  assert.equal(r.status, 302);
  assert.equal(sent.length, 1, "only the first request was made");
  assert.match(r.error!, /redirect/);

  // A slow endpoint: the attempt gives up at the deadline.
  sent = [];
  answer = () => new Promise<Response>((_, reject) => setTimeout(() => reject(Object.assign(new Error("t"), { name: "TimeoutError" })), 10));
  r = await A.deliver({ kind: "webhook", url: "https://hooks.example.com/x", secret: null }, PAYLOAD(), NET());
  assert.equal(r.ok, false);
  assert.match(r.error!, /No answer/);
  assert.equal(r.permanent, false);

  // 410 Gone: permanent. 500: try again later.
  answer = () => new Response("gone", { status: 410 });
  assert.equal((await A.deliver({ kind: "webhook", url: "https://hooks.example.com/x", secret: null }, PAYLOAD(), NET())).permanent, true);
  answer = () => new Response("oops", { status: 500 });
  const five = await A.deliver({ kind: "webhook", url: "https://hooks.example.com/x", secret: null }, PAYLOAD(), NET());
  assert.deepEqual([five.ok, five.status, five.permanent], [false, 500, false]);
  // The endpoint's body is never kept in the error.
  assert.doesNotMatch(five.error!, /oops/);
});

// --- The signature ---------------------------------------------------------------------------

test("webhooks are signed: t=<unix>,v1=HMAC-SHA256(secret, t.body), checkable with any HMAC library", async () => {
  reset();
  const secret = A.newSigningSecret();
  assert.match(secret, /^whsec_[A-Za-z0-9_-]{43}$/);
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const r = await A.deliver({ kind: "webhook", url: "https://hooks.example.com/x", secret }, PAYLOAD(), NET(), now);
  assert.equal(r.ok, true);
  const req = sent[0]!;
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["x-aired-event"], "page.opened");
  assert.equal(req.headers["x-aired-delivery"], "evt_test");
  const sig = req.headers["x-aired-signature"]!;
  const t = Math.floor(now / 1000);
  // The same as Node's own HMAC: what a Zapier/n8n code step would compute.
  assert.equal(sig, `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${req.body}`).digest("hex")}`);
  assert.equal(await A.verifySignature(secret, sig, req.body, t + 10), true);
  assert.equal(await A.verifySignature(secret, sig, req.body.replace("Sarah", "Sam"), t), false, "a changed body fails");
  assert.equal(await A.verifySignature("whsec_other", sig, req.body, t), false, "another secret fails");
  assert.equal(await A.verifySignature(secret, sig, req.body, t + 3600), false, "an old signature fails");
  assert.equal(await A.verifySignature(secret, sig.replace(/v1=(.)/, (_m, ch: string) => `v1=${ch === "0" ? "1" : "0"}`), req.body, t), false);
  assert.equal(await A.verifySignature(secret, null, req.body, t), false);
  const body = JSON.parse(req.body);
  assert.equal(body.type, "page.opened");
  assert.equal(body.page.id, "pg");
  assert.equal(body.data.recipient.name, "Acme – Sarah");
  // Slack gets a message, not the signed JSON, and nothing in it can mention @channel or make a link.
  sent = [];
  await A.deliver({ kind: "slack", url: "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX", secret: null }, PAYLOAD("comment.created", { author: "Eve <!channel>", body: "Click <https://evil.example|here> & win" }), NET());
  const slack = JSON.parse(sent[0]!.body);
  assert.equal(sent[0]!.headers["x-aired-signature"], undefined);
  assert.doesNotMatch(slack.text, /<!channel>|<https:\/\/evil/);
  assert.match(slack.text, /Eve &lt;!channel&gt;/);
  assert.match(slack.text, /<https:\/\/aired\.test\/p\/pg\|Proposal>/);
  assert.equal(slack.unfurl_links, false);
  // A bare address or domain a visitor typed doesn't become a link in Slack.
  sent = [];
  await A.deliver({ kind: "slack", url: "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX", secret: null }, PAYLOAD("comment.created", { author: "evil.com", body: "Pay here: https://evil.example/pay or www.evil.co" }), NET());
  const defanged = JSON.parse(sent[0]!.body).text as string;
  assert.doesNotMatch(defanged, /https:\/\/evil|evil\.example|evil\.com|www\.evil/);
  assert.match(defanged, /https:\u200b\/\/evil\.\u200bexample\/pay/);
  // aired's own links stay links.
  assert.match(defanged, /<https:\/\/aired\.test\/p\/pg\|Proposal>/);
});

// --- The API -------------------------------------------------------------------------------------

test("channels: Pro adds a webhook (secret shown once) and Slack; Free gets a 402; private URLs are refused", async () => {
  const t = await setup();
  const free = await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://hooks.example.com/x" }, t.as(FREE));
  assert.equal(free.status, 402);
  assert.equal((await json(free)).error.limit, "alert_channels");
  assert.equal((await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://hooks.example.com/x" })).status, 401);

  const wh = await t.webhook("https://hooks.example.com/aired/abcd1234", ["page.opened", "comment.created"]);
  assert.match(wh.id, /^ch_[A-Za-z0-9]{16}$/);
  assert.match(wh.secret, /^whsec_/);
  assert.deepEqual(wh.events, ["page.opened", "comment.created"]);
  assert.equal(wh.url_hint, "hooks.example.com/…1234");
  // Stored sealed: neither the URL nor the secret is in the row.
  const row = t.channel(wh.id);
  assert.doesNotMatch(row.sealed, /hooks\.example\.com|whsec_/);

  const slack = await t.post("/api/me/alerts/channels", { kind: "slack", url: "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX", name: "#sales" }, t.as(OWNER));
  assert.equal(slack.status, 201);
  assert.equal((await json(slack)).secret, undefined);

  // Reading them back never shows the URL or the secret.
  const list = await t.call("/api/me/alerts", { headers: t.as(OWNER) });
  const text = await list.text();
  assert.doesNotMatch(text, /whsec_|XXXXXXXX|abcd1234/);
  const body = JSON.parse(text);
  assert.equal(body.channels.length, 2);
  assert.equal(body.plan.reading_map, true);
  assert.equal(body.digest.frequency, "off");

  for (const url of ["https://169.254.169.254/x", "http://hooks.example.com/x", "https://localhost/x", "https://aired.test/api"]) {
    const res = await t.post("/api/me/alerts/channels", { kind: "webhook", url }, t.as(OWNER));
    assert.equal(res.status, 400, url);
  }
  dns["inside.example.com"] = ["10.0.0.7"];
  assert.equal((await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://inside.example.com/x" }, t.as(OWNER))).status, 400, "a name pointing inside is refused when saved");
  assert.equal((await t.post("/api/me/alerts/channels", { kind: "slack", url: "https://hooks.example.com/x" }, t.as(OWNER))).status, 400);
  assert.equal((await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://hooks.example.com/x", events: ["page.deleted"] }, t.as(OWNER))).status, 400);

  // Someone else's channel is a 404 everywhere.
  for (const [method, path] of [["PATCH", `/api/me/alerts/channels/${wh.id}`], ["DELETE", `/api/me/alerts/channels/${wh.id}`], ["POST", `/api/me/alerts/channels/${wh.id}/test`], ["GET", `/api/me/alerts/channels/${wh.id}/deliveries`], ["POST", `/api/me/alerts/channels/${wh.id}/secret`]] as const) {
    const res = method === "GET" || method === "DELETE" ? await t.call(path, { method, headers: t.as(FREE) }) : await t.post(path, { name: "x" }, t.as(FREE), method);
    assert.equal(res.status, 404, `${method} ${path}`);
  }

  // Test, rotate, pause, resume, delete.
  const tested = await json(await t.post(`/api/me/alerts/channels/${wh.id}/test`, {}, t.as(OWNER)));
  assert.equal(tested.ok, true);
  assert.equal(JSON.parse(sent.at(-1)!.body).type, "ping");
  const rotated = await json(await t.post(`/api/me/alerts/channels/${wh.id}/secret`, {}, t.as(OWNER)));
  assert.match(rotated.secret, /^whsec_/);
  assert.notEqual(rotated.secret, wh.secret);
  await t.post(`/api/me/alerts/channels/${wh.id}/test`, {}, t.as(OWNER));
  const last = sent.at(-1)!;
  const ts = Number(/t=(\d+)/.exec(last.headers["x-aired-signature"]!)![1]);
  assert.equal(await A.verifySignature(rotated.secret, last.headers["x-aired-signature"]!, last.body, ts), true, "signed with the new secret");
  assert.equal(await A.verifySignature(wh.secret, last.headers["x-aired-signature"]!, last.body, ts), false);
  const paused = await json(await t.post(`/api/me/alerts/channels/${wh.id}`, { status: "paused" }, t.as(OWNER), "PATCH"));
  assert.equal(paused.status, "paused");
  const resumed = await json(await t.post(`/api/me/alerts/channels/${wh.id}`, { status: "active", events: ["response.created"] }, t.as(OWNER), "PATCH"));
  assert.deepEqual([resumed.status, resumed.events, resumed.failures], ["active", ["response.created"], 0]);
  const log = await json(await t.call(`/api/me/alerts/channels/${wh.id}/deliveries`, { headers: t.as(OWNER) }));
  assert.equal(log.deliveries.length, 2);
  assert.equal(log.deliveries[0].event, "ping");
  assert.equal((await t.call(`/api/me/alerts/channels/${wh.id}`, { method: "DELETE", headers: t.as(OWNER) })).status, 200);
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM alert_deliveries WHERE channel_id = ?").get(wh.id)!.n, 0);
});

test("an event is delivered at once; a failing one is retried with backoff, then dropped; repeated failures pause the channel", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  const wh = await t.webhook();
  const base = Date.now();

  // Delivered right away.
  assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: { name: "Sam" } }, { now: base }), 1);
  assert.equal(sent.length, 1);
  assert.equal(JSON.parse(sent[0]!.body).data.name, "Sam");
  assert.equal(t.outbox().length, 0);
  assert.equal(t.deliveries()[0]!.ok, 1);

  // Failing: kept, with the next try a minute on, then 5 min, 30 min, 2 h, 6 h; dropped after the 6th.
  answer = () => new Response("no", { status: 503 });
  sent = [];
  await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: {} }, { now: base });
  let row = t.outbox()[0]!;
  assert.equal(row.attempts, 1);
  const gaps: number[] = [];
  let at = base;
  for (let i = 0; i < L.DELIVERY_BACKOFF_MS.length; i++) {
    gaps.push(row.next_at - at);
    at = row.next_at;
    // Not due a moment before.
    assert.equal((await E.runAlertDeliveries(t.env as never, at - 1)).due, 0);
    await E.runAlertDeliveries(t.env as never, at);
    row = t.outbox()[0]!;
    if (row === undefined) break;
  }
  assert.ok(gaps.every((g, i) => Math.abs(g - L.DELIVERY_BACKOFF_MS[i]!) < 2000), JSON.stringify(gaps));
  assert.equal(t.outbox().length, 0, "dropped after the last attempt");
  assert.equal(sent.length, L.DELIVERY_ATTEMPTS);
  assert.equal(t.channel(wh.id).failures, L.DELIVERY_ATTEMPTS);
  assert.equal(t.channel(wh.id).status, "active");

  // More failures in a row: paused at PAUSE_AFTER_FAILURES, and what it had waiting is dropped.
  for (let i = t.channel(wh.id).failures; i < L.PAUSE_AFTER_FAILURES; i++) {
    await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: {} }, { now: base });
  }
  assert.equal(t.channel(wh.id).status, "paused");
  assert.match(t.channel(wh.id).paused_reason, /in a row failed/);
  assert.equal(t.outbox().length, 0);
  // A paused channel gets nothing new.
  sent = [];
  assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: {} }, { now: base }), 0);
  assert.equal(sent.length, 0);

  // Resumed: a success clears the count.
  answer = () => new Response("ok");
  await t.post(`/api/me/alerts/channels/${wh.id}`, { status: "active" }, t.as(OWNER), "PATCH");
  await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: {} }, { now: base });
  assert.equal(t.channel(wh.id).failures, 0);

  // 410 Gone pauses at once.
  answer = () => new Response("", { status: 410 });
  await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: {} }, { now: base });
  assert.equal(t.channel(wh.id).status, "paused");

  // The log keeps the newest DELIVERIES_KEPT.
  assert.ok(t.deliveries().length <= L.DELIVERIES_KEPT);
});

test("events go only to the owner's channels that listen to them, never for another owner's page or a Free account", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.add("theirs", FREE);
  await t.webhook("https://hooks.example.com/opens", ["page.opened"]);
  assert.equal(await E.emitAlertEvent(t.env as never, { type: "comment.created", pageId: "pg", ownerId: OWNER, data: {} }), 0);
  assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "theirs", ownerId: OWNER, data: {} }), 0, "not the owner's page");
  assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "theirs", ownerId: FREE, data: {} }), 0, "Free has no channels");
  assert.equal(sent.length, 0);
  // Pro lapses: queued rows are dropped, not sent.
  answer = () => new Response("", { status: 500 });
  await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "pg", ownerId: OWNER, data: {} });
  assert.equal(t.outbox().length, 1);
  await t.env.PAGES_KV.delete(`ent:${OWNER}`);
  sent = [];
  await E.runAlertDeliveries(t.env as never, Date.now() + 120_000);
  assert.equal(sent.length, 0);
  assert.equal(t.outbox().length, 0);
});

// --- Opens, comments and responses set events off -------------------------------------------------

test("a new visit posts page.opened; the reading map rides the open beacon (Pro, not with Do Not Track)", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.add("free", FREE);
  await t.webhook("https://hooks.example.com/opens", ["page.opened"]);

  const page = await t.open("/p/pg");
  assert.ok(page.token);
  assert.match(page.html, /function rsec\(\)/, "Pro owner's page gets the section watcher");
  assert.doesNotMatch((await t.open("/p/free")).html, /function rsec\(\)/, "Free owner's page doesn't");

  const read = { k: "h", t: ["Intro", "Pricing", "Next steps"], ms: [1200, 800, -1] };
  assert.equal((await t.beacon("pg", { token: page.token, phase: "open", ms: 2000, read })).status, 204);
  await waitFor(() => sent.length === 1, "the page.opened delivery");
  const ev = JSON.parse(sent[0]!.body);
  assert.equal(ev.type, "page.opened");
  assert.equal(ev.data.recipient, null);
  assert.equal(ev.page.title, "Proposal");

  let rows = t.raw.prepare("SELECT * FROM page_reading").all() as Json[];
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0]!.ms), [1200, 800, -1]);
  // A later ping replaces the totals; a time over the visible total is capped.
  read.ms = [1200, 5000, 900000];
  await t.beacon("pg", { token: page.token, phase: "ping", ms: 2000, read });
  rows = t.raw.prepare("SELECT * FROM page_reading").all() as Json[];
  assert.deepEqual(JSON.parse(rows[0]!.ms), [1200, 2000, 2000]);

  // Do Not Track: the open counts, the reading map isn't kept.
  const dnt = await t.open("/p/pg");
  await t.beacon("pg", { token: dnt.token, phase: "open", ms: 2000, gpc: true, read }, { DNT: "1" });
  await t.beacon("pg", { token: dnt.token, phase: "end", ms: 2000, read }, { DNT: "1" });
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM page_reading").get()!.n, 1);
  // A load that was never counted keeps nothing either.
  const ghost = await t.open("/p/pg");
  await t.beacon("pg", { token: ghost.token, phase: "ping", ms: 2000, read });
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM page_reading").get()!.n, 1);

  // A Free owner's page records no reading map even if a beacon sends one.
  const fp = await t.open("/p/free");
  await t.beacon("free", { token: fp.token, phase: "open", ms: 2000, read });
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM page_reading WHERE page_id = 'free'").get()!.n, 0);

  const report = await json(await t.call("/api/pages/pg/reading?days=7", { headers: t.as(OWNER) }));
  assert.equal(report.kind, "h");
  assert.deepEqual(report.outline.map((o: Json) => o.title), ["Intro", "Pricing", "Next steps"]);
  assert.equal(report.titles_from, "page", "the page's own headings match what the browser saw");
  assert.equal(report.visits, 1);
  assert.deepEqual(report.all.map((s: Json) => s.reached), [1, 1, 1]);
  assert.equal((await t.call("/api/pages/free/reading", { headers: t.as(FREE) })).status, 402);
  assert.equal((await t.call("/api/pages/pg/reading", { headers: t.as(FREE) })).status, 404);
  assert.equal((await t.call("/api/pages/pg/reading?days=3", { headers: t.as(OWNER) })).status, 400);

  // Housekeeping drops reading rows whose open is gone.
  t.raw.prepare("DELETE FROM page_opens").run();
  await pruneAlerts(t.env.DB, Date.now());
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM page_reading").get()!.n, 0);
});

test("hooks for comments and responses: the right event, the viewer's words capped", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook();
  await H.onComment(t.env as never, { pageId: "pg", ownerId: OWNER, threadId: "th_1", author: "Sam", body: "x".repeat(5000), quote: "Pricing", reply: false });
  await H.onResponse(t.env as never, { pageId: "pg", ownerId: OWNER, key: null, json: JSON.stringify({ name: "Sam", email: "sam@acme.com", budget: 5000 }) });
  const [c, r] = sent.map((s) => JSON.parse(s.body));
  assert.equal(c.type, "comment.created");
  assert.equal(c.data.body.length, 2000);
  assert.equal(r.type, "response.created");
  assert.equal(r.data.record.email, "sam@acme.com");
  assert.equal(r.data.summary, "name: Sam · email: sam@acme.com · budget: 5000");
});

// --- The reading map's rules ------------------------------------------------------------------------

test("reading beacons are parsed in one capped pass; junk is skipped, not stored", () => {
  assert.equal(R.parseReading(null, 1000), null);
  assert.equal(R.parseReading({ k: "x", ms: [1] }, 1000), null);
  assert.equal(R.parseReading({ k: "h", t: ["a"], ms: [1, 2] }, 1000), null, "titles and times must match");
  assert.equal(R.parseReading({ k: "h", t: Array(41).fill("a"), ms: Array(41).fill(1) }, 1000), null);
  assert.equal(R.parseReading({ k: "b", t: [], ms: Array(21).fill(1) }, 1000), null);
  assert.equal(R.parseReading({ k: "b", t: ["x"], ms: [1] }, 1000), null);
  assert.equal(R.parseReading({ k: "h", t: ["a"], ms: ["1"] }, 1000), null);
  assert.equal(R.parseReading({ k: "h", t: ["a"], ms: [-5] }, 1000), null);
  // A huge title is cut before it's cleaned: fast, and one short line.
  const started = performance.now();
  const r = R.parseReading({ k: "h", t: ["\u202eA\r\nB " + "y".repeat(2_000_000), ""], ms: [500, 99_999] }, 1000)!;
  assert.ok(performance.now() - started < 200);
  assert.equal([...r.titles[0]!].length, L.READING_TITLE_MAX);
  assert.ok(r.titles[0]!.startsWith("A B y"));
  assert.equal(r.titles[1], "Section 2");
  assert.deepEqual(r.ms, [500, 1000]);
});

test("the report uses the outline recipient visits agree on; made-up titles from anonymous loads don't take over", async () => {
  const mk = async (recipient: string, titles: string[], ms: number[], at: number) => ({ loadId: `l${at}`, recipient, openedAt: at, kind: "h" as const, titles, key: await R.outlineKey("h", titles), ms });
  const real = ["Intro", "Pricing", "Next steps"];
  const rows = [
    await mk("l:AAAAAAAAAAAA", real, [3000, 9000, -1], 10),
    await mk("e:sam@acme.com", real, [1000, 2000, 4000], 20),
    ...(await Promise.all([1, 2, 3, 4].map((i) => mk("", ["Buy pills", "Click here"], [1, 1], 100 + i)))),
    await mk("", real, [500, -1, -1], 30),
  ];
  const rep = R.buildReadingReport({ id: "pg", days: 30, rows, links: [{ token: "AAAAAAAAAAAA", name: "Acme – Sarah", createdAt: 1, revokedAt: null }] });
  assert.deepEqual(rep.outline.map((o) => o.title), real);
  assert.equal(rep.titles_from, "recipients");
  assert.equal(rep.visits, 3);
  assert.equal(rep.other_layouts, 4);
  assert.deepEqual(rep.all.map((s) => [s.reached, s.seconds]), [[3, 5], [2, 11], [1, 4]]);
  assert.equal(rep.all[0]!.reached_pct, 100);
  const sarah = rep.people.find((p) => p.name === "Acme – Sarah")!;
  assert.deepEqual(sarah.sections.map((s) => s.reached), [true, true, false]);
  assert.equal(sarah.furthest, 1);
  assert.equal(rep.people.length, 2);
  assert.deepEqual(R.buildReadingReport({ id: "pg", days: 30, rows: [], links: [] }).outline, []);
});

// --- The digest ------------------------------------------------------------------------------------------

test("digest schedule: the owner's hour in their time zone, weekly on their weekday", () => {
  const t0 = Date.UTC(2026, 11, 1, 10, 17); // Tue 1 Dec 2026, 10:17 UTC
  assert.equal(new Date(D.nextDigestAt(t0, "daily", 8, 1, "UTC")).toISOString(), "2026-12-02T08:00:00.000Z");
  assert.equal(new Date(D.nextDigestAt(t0, "daily", 11, 1, "UTC")).toISOString(), "2026-12-01T11:00:00.000Z");
  assert.equal(new Date(D.nextDigestAt(t0, "daily", 8, 1, "America/New_York")).toISOString(), "2026-12-01T13:00:00.000Z");
  assert.equal(new Date(D.nextDigestAt(t0, "daily", 9, 1, "Asia/Kolkata")).toISOString(), "2026-12-02T03:30:00.000Z");
  assert.equal(new Date(D.nextDigestAt(t0, "weekly", 8, 1, "UTC")).toISOString(), "2026-12-07T08:00:00.000Z");
  assert.equal(D.validTimezone("Europe/London"), true);
  assert.equal(D.validTimezone("Mars/Base"), false);
  assert.equal(D.validTimezone("../../etc"), false);
});

test("digest: turned on, sent when due with who opened what, skipped when quiet; the email's link turns it off", async () => {
  const t = await setup();
  t.env.EMAIL_MODE = "log";
  await t.add("pg", OWNER);
  await t.add("fp", FREE);
  const set = await t.post("/api/me/digest", { frequency: "daily", hour: 9, timezone: "Europe/London" }, t.as(OWNER), "PUT");
  assert.equal(set.status, 200);
  const d = await json(set);
  assert.equal(d.frequency, "daily");
  assert.ok(d.next_at);
  assert.equal((await t.post("/api/me/digest", { frequency: "hourly" }, t.as(OWNER), "PUT")).status, 400);
  assert.equal((await t.post("/api/me/digest", { frequency: "daily", timezone: "Nowhere/City" }, t.as(OWNER), "PUT")).status, 400);
  // Free accounts get it too.
  assert.equal((await t.post("/api/me/digest", { frequency: "weekly" }, t.as(FREE), "PUT")).status, 200);

  const due = Date.parse(d.next_at);
  const mails: Json[] = [];
  const sender = { kind: "log" as const, async send(m: Json) { mails.push(m); } };
  // Nothing happened: no email, but the schedule moves on.
  await D.runDigests(t.env as never, due, sender as never);
  assert.equal(mails.length, 0);
  const next = (t.raw.prepare("SELECT next_at FROM digest_settings WHERE owner_id = ?").get(OWNER) as Json).next_at;
  assert.equal(next - due, 86_400_000);

  t.raw.prepare("INSERT INTO recipient_links (page_id, token, owner_id, name, created_at) VALUES ('pg', 'AAAAAAAAAAAA', ?, 'Acme <b>Sarah</b>', 1)").run(OWNER);
  t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at, ms) VALUES ('pg', 'l1', ?, 'l:AAAAAAAAAAAA', ?, ?, 95000)").run(OWNER, next - 3_600_000, next - 3_600_000);
  t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at, ms) VALUES ('pg', 'l2', ?, '', ?, ?, 1000)").run(OWNER, next - 3_600_000, next - 3_600_000);
  await D.runDigests(t.env as never, next, sender as never);
  assert.equal(mails.length, 1);
  const m = mails[0]!;
  assert.equal(m.to, `owner${OWNER}@example.com`);
  assert.match(m.subject, /2 opens across 1 page today/);
  assert.match(m.text, /Proposal: 2 opens/);
  assert.match(m.text, /Acme <b>Sarah<\/b> \(1×, 1 min 35 s\), plus 1 other open/);
  assert.match(m.html, /Acme &lt;b&gt;Sarah&lt;\/b&gt;/);
  // Run again at the same moment: already moved on, not sent twice.
  await D.runDigests(t.env as never, next, sender as never);
  assert.equal(mails.length, 1);

  // Free: counts, no names.
  t.raw.prepare("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at, ms) VALUES ('fp', 'l3', ?, 'e:bob@x.com', ?, ?, 1000)").run(FREE, Date.now(), Date.now());
  const fnext = (t.raw.prepare("SELECT next_at FROM digest_settings WHERE owner_id = ?").get(FREE) as Json).next_at;
  await D.runDigests(t.env as never, fnext, sender as never);
  const fm = mails.at(-1)!;
  assert.equal(fm.to, `owner${FREE}@example.com`);
  assert.doesNotMatch(fm.text, /bob@x\.com/);
  assert.match(fm.text, /Pro shows who opened/);

  // The turn-off link: GET asks, POST turns it off; a forged link does nothing.
  const off = /Turn this digest off: (\S+)/.exec(m.text)![1]!;
  const path = new URL(off).pathname + new URL(off).search;
  const ask = await t.call(path);
  assert.equal(ask.status, 200);
  assert.match(await ask.text(), /<form method="post"/);
  assert.equal((t.raw.prepare("SELECT frequency FROM digest_settings WHERE owner_id = ?").get(OWNER) as Json).frequency, "daily", "a GET (a mail scanner) changes nothing");
  assert.equal((await t.call(path.replace(/s=[0-9a-f]+/, "s=" + "0".repeat(32)), { method: "POST" })).status, 404);
  assert.equal((await t.call(path.replace(`u=${OWNER}`, `u=${FREE}`), { method: "POST" })).status, 404, "another account's id with this signature");
  assert.equal((await t.call(path, { method: "POST" })).status, 200);
  assert.equal((t.raw.prepare("SELECT frequency FROM digest_settings WHERE owner_id = ?").get(OWNER) as Json).frequency, "off");
});

test("account deletion removes channels, outbox, deliveries, digest and reading rows", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook();
  answer = () => new Response("", { status: 500 });
  await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "pg", ownerId: OWNER, data: {} });
  await t.post("/api/me/digest", { frequency: "daily" }, t.as(OWNER), "PUT");
  t.raw.prepare("INSERT INTO page_reading (page_id, load_id, owner_id, kind, outline, outline_key, ms, updated_at) VALUES ('pg', 'l1', ?, 'b', '[]', 'b', '[1]', 1)").run(OWNER);
  await deleteAccountRows(t.env.DB, OWNER);
  for (const table of ["alert_channels", "alert_outbox", "alert_deliveries", "digest_settings", "page_reading"]) {
    assert.equal(t.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0, table);
  }
});

// --- Review follow-ups -------------------------------------------------------------------------

test("a channel added outside the website starts paused, only a website session turns it on, and the owner is emailed every time", async () => {
  const t = await setup();
  t.env.EMAIL_MODE = "log";
  await t.add("pg", OWNER);
  const logged: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    for (const via of ["key", "oauth", "cli"]) {
      const res = await t.post("/api/me/alerts/channels", { kind: "webhook", url: `https://hooks.example.com/${via}` }, { ...t.as(OWNER), "X-Test-Via": via });
      assert.equal(res.status, 201);
      const ch = await json(res);
      assert.deepEqual([ch.status, ch.awaiting_confirmation], ["paused", true], via);
      assert.equal(ch.paused_reason, L.AWAITING_CONFIRMATION);
    }
    await waitFor(() => logged.filter((l) => l.includes("subject=\"A webhook was added to your aired account (paused)\"")).length === 3, "three confirm emails");
    assert.ok(logged.some((l) => l.includes("Someone using a connected app")), "says where it came from");
    assert.ok(logged.some((l) => l.includes("Nothing is sent unless you turn it on yourself")));
    // Nothing goes to an unconfirmed channel.
    assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "pg", ownerId: OWNER, data: {} }), 0);
    assert.equal(sent.length, 0);

    const id = (await json(await t.call("/api/me/alerts", { headers: t.as(OWNER) }))).channels[0].id as string;
    const viaKey = { ...t.as(OWNER), "X-Test-Via": "key" };
    // A key (or a misled agent) can't turn it on, and pausing it doesn't clear the wait.
    const refused = await t.post(`/api/me/alerts/channels/${id}`, { status: "active" }, viaKey, "PATCH");
    assert.equal(refused.status, 403);
    assert.equal((await json(refused)).error.code, "confirm_on_website");
    await t.post(`/api/me/alerts/channels/${id}`, { status: "paused" }, viaKey, "PATCH");
    assert.equal(t.channel(id).paused_reason, L.AWAITING_CONFIRMATION);
    assert.equal((await t.post(`/api/me/alerts/channels/${id}`, { status: "active" }, viaKey, "PATCH")).status, 403);
    // The owner, signed in on the website, confirms it.
    const ok = await json(await t.post(`/api/me/alerts/channels/${id}`, { status: "active" }, { ...t.as(OWNER), "X-Test-Via": "cookie" }, "PATCH"));
    assert.deepEqual([ok.status, ok.awaiting_confirmation], ["active", false]);
    assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "pg", ownerId: OWNER, data: {} }), 1);

    // Added on the website: active at once, and still an email.
    logged.length = 0;
    await t.webhook("https://hooks.example.com/web");
    await waitFor(() => logged.some((l) => l.includes("subject=\"A webhook was added to your aired account\"")), "the added email");
  } finally {
    console.log = log;
  }
});

test("anonymous events have their own daily budget: a flood can't starve acceptances or recipient opens", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook();
  const keep = L.ALERT_LIMITS.pro.eventsPerDay;
  L.ALERT_LIMITS.pro.eventsPerDay = 2;
  try {
    for (let i = 0; i < 2; i++) assert.equal(await E.emitAlertEvent(t.env as never, { type: "response.created", pageId: "pg", ownerId: OWNER, data: {} }), 1);
    // Spent: more anonymous events are dropped…
    assert.equal(await E.emitAlertEvent(t.env as never, { type: "comment.created", pageId: "pg", ownerId: OWNER, data: {} }), 0);
    await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "", country: "", device: "", limited: false });
    assert.equal(sent.length, 2);
    // …but an acceptance and an open through a recipient link still go.
    assert.equal(await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: { name: "Sam" } }), 1);
    await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "e:sam@acme.com", country: "", device: "", limited: false });
    assert.equal(sent.length, 4);
    assert.deepEqual(sent.slice(2).map((x) => JSON.parse(x.body).type), ["page.accepted", "page.opened"]);
  } finally {
    L.ALERT_LIMITS.pro.eventsPerDay = keep;
  }
});

test("a delivery run shares time between accounts: one account's slow endpoints can't hold up another's", async () => {
  const t = await setup();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await t.env.PAGES_KV.put(`ent:${FREE}`, JSON.stringify({ status: "active", currentPeriodEnd: future }));
  await t.add("slow", OWNER);
  await t.add("fast", FREE);
  await t.webhook("https://slow.example.com/hook");
  assert.equal((await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://fast.example.com/hook" }, { ...t.as(FREE), "X-Test-Via": "cookie" })).status, 201);
  const base = Date.now();
  for (let i = 0; i < 10; i++) await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "slow", ownerId: OWNER, data: {} }, { now: base, deliverNow: false });
  await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "fast", ownerId: FREE, data: {} }, { now: base, deliverNow: false });
  let inFlight = 0;
  let most = 0;
  answer = async (url) => {
    if (!url.includes("slow.")) return new Response("ok");
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    skew += 4000; // each slow attempt "takes" 4 s
    inFlight--;
    return new Response("ok");
  };
  await E.runAlertDeliveries(t.env as never, base + 1000);
  assert.ok(most <= L.DELIVERY_OWNER_CONCURRENCY, `at most ${L.DELIVERY_OWNER_CONCURRENCY} at once for one account, saw ${most}`);
  assert.equal(sent.filter((x) => x.url.includes("fast.")).length, 1, "the other account's event went in the same run");
  const slowSent = sent.filter((x) => x.url.includes("slow.")).length;
  assert.ok(slowSent >= 1 && slowSent <= 3, `the slow account stopped at its share of the run (${slowSent})`);
  assert.equal(t.outbox().length, 10 - slowSent, "the rest wait for the next run");
});

test("account deletion also drops events about that person still waiting for other owners' channels", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook();
  answer = () => new Response("", { status: 500 });
  // owner8@example.com is FREE's account email; they opened OWNER's page as a confirmed email.
  await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "e:Owner8@example.com", country: "GB", device: "desktop", limited: false });
  await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "e:someone@else.com", country: "GB", device: "desktop", limited: false });
  assert.equal(t.outbox().length, 2);
  await deleteAccountRows(t.env.DB, FREE);
  const left = t.outbox();
  assert.equal(left.length, 1);
  assert.match(left[0]!.payload, /someone@else\.com/);
  assert.doesNotMatch(left.map((r) => r.payload).join(""), /owner8@example\.com/i);
});

test("the page's own outline is parsed from its HTML in one capped pass, the way the beacon reads the page", () => {
  const html = `<html><head><title>T</title><style>h2{}</style></head><body>
    <script>document.write("<h2>From script</h2>")</script><!-- <h2>Commented</h2> -->
    <h1 class="x">Acme &amp; Co <span>proposal</span></h1><p>hi</p>
    <h2 aria-label="Pricing (2026)">Pricing <em>now</em></h2>
    <H3>Next&nbsp;steps &#8212; soon</H3><h4>Not a section</h4></body></html>`;
  assert.deepEqual(R.parseOutline(html), { kind: "h", titles: ["Acme & Co proposal", "Pricing (2026)", "Next steps — soon"] });
  const sections = `<section aria-label="One"><p>a</p></section><section><h4>Two</h4></section><section><p>no title</p></section><h1>Only one heading</h1>`;
  assert.deepEqual(R.parseOutline(sections), { kind: "s", titles: ["One", "Two", "Section 3"] });
  assert.equal(R.parseOutline("<p>no headings</p><h1>one</h1>"), null);
  const long = `<h1>${"x".repeat(500)}</h1><h2>b</h2>`;
  assert.equal([...R.parseOutline(long)!.titles[0]!].length, L.READING_TITLE_MAX);
  // Hostile shapes stay fast: unclosed headings, a sea of "<", a huge script, past the scan cap.
  for (const bad of ["<h2>".repeat(500_000), "<".repeat(2_000_000), `<script>${"<h2>x".repeat(300_000)}`, "<section>".repeat(300_000) + "<h4>t"]) {
    const started = performance.now();
    R.parseOutline(bad);
    assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)} ms on a ${bad.length}-character page`);
  }
  // A run of "<" with no ">" after it: one pass, not one search per "<".
  for (const run of ["<a".repeat(500_000), "<".repeat(1_000_000), "<h2>ok</h2><h3>also</h3>" + "<a b".repeat(250_000)]) {
    const started = performance.now();
    R.parseOutline(run);
    assert.ok(performance.now() - started < 100, `took ${Math.round(performance.now() - started)} ms on ${run.length} characters of unclosed tags`);
  }
  assert.deepEqual(R.parseOutline("<h2>ok</h2><h3>also</h3>" + "<a b".repeat(10)), { kind: "h", titles: ["ok", "also"] });
  // At most READING_SECTIONS_MAX headings, as the beacon.
  assert.equal(R.parseOutline("<h2>a</h2>".repeat(100))!.titles.length, L.READING_SECTIONS_MAX);
});

test("the report prefers the page's own titles; anonymous-only visits never set titles", async () => {
  const titles = ["Intro", "Pricing", "Next steps"];
  const page = { kind: "h" as const, titles, key: await R.outlineKey("h", titles) };
  const mk = async (recipient: string, t: string[], at: number) => ({ loadId: `l${at}`, recipient, openedAt: at, kind: "h" as const, titles: t, key: await R.outlineKey("h", t), ms: t.map(() => 1000) });
  // Anonymous visits that saw the page as it is, outnumbered by a recipient visit with other titles.
  const rows = [await mk("", titles, 1), await mk("", titles, 2), await mk("l:AAAAAAAAAAAA", ["Old", "Older"], 3)];
  let rep = R.buildReadingReport({ id: "pg", days: 30, rows, links: [], page });
  assert.deepEqual([rep.titles_from, rep.visits, rep.outline.map((o) => o.title).join("|")], ["page", 2, titles.join("|")]);
  // No page outline match and only anonymous visits: the numbers, not their titles.
  const spam = [await mk("", ["Buy pills", "Click here"], 1), await mk("", ["Buy pills", "Click here"], 2)];
  rep = R.buildReadingReport({ id: "pg", days: 30, rows: spam, links: [], page });
  assert.deepEqual([rep.titles_from, rep.outline.map((o) => o.title).join("|")], ["generic", "Section 1|Section 2"]);
  rep = R.buildReadingReport({ id: "pg", days: 30, rows: spam, links: [], page: null });
  assert.equal(rep.titles_from, "generic");
  assert.doesNotMatch(JSON.stringify(rep), /pills/);
});

test("small hardening: Unicode domains are defanged for Slack, channel names lose addresses in emails, adds are rate-limited", async () => {
  assert.match(A.slackVisitor("see пример.рф and 例え.テスト"), /пример\.​рф and 例え\.​テスト/);
  assert.equal(E.channelNameForEmail("Confirm at https://evil.example now"), "Confirm at now");
  assert.equal(E.channelNameForEmail("evil.com support@evil.com"), "");
  assert.equal(E.channelNameForEmail("#sales\r\nBcc: x"), "#sales x", "one line, and the header-looking word goes");

  const t = await setup();
  t.env.EMAIL_MODE = "log";
  const log = console.log;
  const logged: string[] = [];
  console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    const res = await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://hooks.example.com/x", name: "Confirm at evil.example/ok" }, { ...t.as(OWNER), "X-Test-Via": "key" });
    assert.equal(res.status, 201);
    await waitFor(() => logged.some((l) => l.includes("[email:log]")), "the added email");
    const mail = logged.find((l) => l.includes("[email:log]"))!;
    assert.doesNotMatch(mail, /evil\.example/);
    assert.match(mail, /called “Confirm at”/);
    await t.call(`/api/me/alerts/channels/${(await json(res)).id}`, { method: "DELETE", headers: t.as(OWNER) });
  } finally {
    console.log = log;
  }
  // 20 adds an hour, then 429, even with deletes in between.
  for (let i = 1; i < L.CHANNEL_ADDS_PER_HOUR; i++) {
    const r = await t.post("/api/me/alerts/channels", { kind: "webhook", url: `https://hooks.example.com/${i}` }, { ...t.as(OWNER), "X-Test-Via": "cookie" });
    assert.equal(r.status, 201, `add ${i}`);
    await t.call(`/api/me/alerts/channels/${(await json(r)).id}`, { method: "DELETE", headers: t.as(OWNER) });
  }
  const over = await t.post("/api/me/alerts/channels", { kind: "webhook", url: "https://hooks.example.com/over" }, { ...t.as(OWNER), "X-Test-Via": "cookie" });
  assert.equal(over.status, 429);
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM alert_channels").get()!.n, 0);
});

// --- With the closing tools, transfers and account deletion ----------------------------------

test("an acceptance from the accept window posts page.accepted to the owner's channels", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook("https://hooks.example.com/accepts", ["page.accepted"]);
  assert.equal((await t.post("/api/pages/pg/closing", { accept: { signers: 1 } }, t.as(OWNER), "PUT")).status, 200);
  const page = await t.open("/p/pg");
  const href = /"href":"https:\/\/aired\.test(\/p\/pg\/accept\?[^"]+)"/.exec(page.html)?.[1];
  assert.ok(href, "the page links the accept window");
  const win = await (await t.call(href!, { headers: { "User-Agent": CHROME } })).text();
  const tok = /"token":"(a1\.[^"]+)"/.exec(win)?.[1];
  assert.ok(tok);
  const res = await t.call("/p/pg/accept", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "null", "Sec-Fetch-Site": "same-origin", "User-Agent": CHROME, "CF-Connecting-IP": "203.0.113.9" },
    body: JSON.stringify({ t: tok, name: "Dana Client", email: "dana@acme.com", signature: "Dana Client", agree: true }),
  });
  assert.equal(res.status, 201);
  await waitFor(() => sent.some((x) => JSON.parse(x.body).type === "page.accepted"), "the page.accepted delivery");
  const ev = JSON.parse(sent.find((x) => JSON.parse(x.body).type === "page.accepted")!.body);
  assert.equal(ev.page.id, "pg");
  assert.equal(ev.data.name, "Dana Client");
  assert.equal(ev.data.email, "dana@acme.com");
});

test("an email typed at the lead gate is anonymous to alerts: no name in the event, and the anonymous budget", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook("https://hooks.example.com/opens", ["page.opened"]);
  const keep = L.ALERT_LIMITS.pro.eventsPerDay;
  L.ALERT_LIMITS.pro.eventsPerDay = 1;
  try {
    await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "d:sam@acme.io", country: "", device: "", limited: false });
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0]!.body).data.recipient, null, "a typed email isn't named");
    // That took the one anonymous slot: another typed open is dropped, a confirmed one still goes.
    await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "d:lee@acme.io", country: "", device: "", limited: false });
    assert.equal(sent.length, 1);
    await H.onOpened(t.env as never, { pageId: "pg", ownerId: OWNER, recipient: "e:sam@acme.com", country: "", device: "", limited: false });
    assert.equal(sent.length, 2);
  } finally {
    L.ALERT_LIMITS.pro.eventsPerDay = keep;
  }
});

test("after a page changes owner, events still queued for the previous owner's channels are dropped, not delivered", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook();
  answer = () => new Response("", { status: 500 });
  await E.emitAlertEvent(t.env as never, { type: "page.opened", pageId: "pg", ownerId: OWNER, data: {} });
  assert.equal(t.outbox().length, 1, "waiting for a retry");
  const before = sent.length;
  answer = () => new Response("ok", { status: 200 });
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'pg'").run(FREE);
  t.raw.prepare("UPDATE alert_outbox SET next_at = 0").run();
  await E.runAlertDeliveries(t.env as never, Date.now());
  assert.equal(sent.length, before, "nothing about the page reaches the old owner's webhook");
  assert.equal(t.outbox().length, 0);
});

test("account deletion also drops acceptances that person made, still waiting for other owners' channels", async () => {
  const t = await setup();
  await t.add("pg", OWNER);
  await t.webhook();
  answer = () => new Response("", { status: 500 });
  await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: { name: "U8", email: "owner8@example.com" } });
  await E.emitAlertEvent(t.env as never, { type: "page.accepted", pageId: "pg", ownerId: OWNER, data: { name: "Dana", email: "dana@acme.com" } });
  assert.equal(t.outbox().length, 2);
  await deleteAccountRows(t.env.DB, FREE);
  assert.deepEqual(t.outbox().map((r) => JSON.parse(r.payload).data.email), ["dana@acme.com"]);
});
