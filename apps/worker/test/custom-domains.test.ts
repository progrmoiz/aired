import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// Custom domains: hostname rules, the Cloudflare client, the API, serving
// pages on a custom host (and nothing else there), and the cron. D1 is real
// SQLite with the real migrations; Cloudflare and DNS are stubs.
const { setupApi, errorOf } = await import("./helpers/api-app.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { PAGE_CSP } = await import("../src/middleware/security.ts");
const cf = await import("../src/lib/cf-saas.ts");
const dom = await import("../src/lib/custom-domains.ts");
const { serveCustomHost, customHostOf, isSiteHost } = await import("../src/routes/custom-host.ts");

// Workers' crypto.subtle.timingSafeEqual (the admin gate's compare), which node lacks.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
if (subtle.timingSafeEqual === undefined) {
  const { timingSafeEqual } = await import("node:crypto");
  subtle.timingSafeEqual = (a, b) => a.byteLength === b.byteLength && timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

const NOW = Date.now();
const DAY = 86_400_000;
const ZONE = "0123456789abcdef0123456789abcdef";
const SECRET_TOKEN = "cf-token-must-never-leak";
const PRO = 8;
const FREE = 9;
const OTHER_PRO = 10;
const THIRD_PRO = 11;

// --- Hostnames ----------------------------------------------------------------

test("hostnames are normalised to lowercase ASCII, punycode for IDNs, no trailing dot", async () => {
  const ok = async (raw: string, want: string) => {
    const r = await dom.checkHostname(raw, "aired.sh");
    assert.deepEqual(r, { ok: true, hostname: want }, raw);
  };
  await ok("share.yourco.com", "share.yourco.com");
  await ok("  Share.YourCo.COM. ", "share.yourco.com");
  await ok("https://share.yourco.com/", "share.yourco.com");
  await ok("docs.bücher.de", "docs.xn--bcher-kva.de");
  await ok("ДОКИ.пример.рф", "xn--d1aifp.xn--e1afmkfd.xn--p1ai");
  await ok("share.yourco.co.uk", "share.yourco.co.uk");
  await ok("a.b.c.yourco.io", "a.b.c.yourco.io");
});

test("aired's own names, IP addresses, localhost, apex domains and anything that isn't a bare hostname are refused", async () => {
  const bad = [
    "aired.sh", "www.aired.sh", "x.y.aired.sh", "AIRED.SH", "evil.aired.sh.", "customers.aired.sh",
    "staging.aired.test", // the site's own host (SITE_ORIGIN) and its subdomains
    "127.0.0.1", "10.0.0.1", "1.2.3.4", "0x7f.0.0.1", "[::1]", "::1", "2001:db8::1", "[2001:db8::1]",
    "localhost", "foo.localhost", "a.b.local", "x.internal", "share.test", "share.example",
    "yourco.com", "yourco.co.uk", "com", "share",
    "share.yourco.com:8443", "share.yourco.com/path", "share.yourco.com?x", "user@share.yourco.com", "*.yourco.com",
    "share yourco.com", "-share.yourco.com", "share-.yourco.com", `${"a".repeat(64)}.yourco.com`, "a..yourco.com",
    "x.workers.dev", "x.pages.dev", "share.yourco.notarealtld", "", " ", 42, null,
  ];
  for (const raw of bad) {
    const r = await dom.checkHostname(raw, "aired.test");
    assert.equal(r.ok, false, String(raw));
  }
  // A self-hosted site's own host is refused too.
  assert.equal((await dom.checkHostname("pages.example.org", "pages.example.org")).ok, false);
  assert.equal((await dom.checkHostname("x.pages.example.org", "pages.example.org")).ok, false);
});

test("paths are lowercase slugs; page ids are letters, digits, dash and underscore", () => {
  assert.equal(dom.normalizePath("Q4-Report"), "q4-report");
  assert.equal(dom.normalizePath("/deck/"), "deck");
  for (const bad of ["", "-x", "x-", "a/b", "a b", "..", "%2f", "x".repeat(65), "ü"]) assert.equal(dom.normalizePath(bad), null, bad);
  assert.equal(dom.isPageId("aB3dE5gH7j"), true);
  assert.equal(dom.isPageId("../etc"), false);
});

// --- Status ---------------------------------------------------------------------

test("a domain is active only when Cloudflare says the hostname and certificate are; once live, renewals don't take it down", () => {
  assert.equal(dom.statusFrom("pending", { status: "pending", sslStatus: "pending_validation" }), "pending");
  assert.equal(dom.statusFrom("pending", { status: "active", sslStatus: "pending_validation" }), "pending");
  assert.equal(dom.statusFrom("pending", { status: "active", sslStatus: "active" }), "active");
  assert.equal(dom.statusFrom("active", { status: "active", sslStatus: "pending_deployment" }), "active");
  assert.equal(dom.statusFrom("active", { status: "moved", sslStatus: "active" }), "moved");
  assert.equal(dom.statusFrom("pending", { status: "blocked", sslStatus: null }), "failed");
  assert.equal(dom.statusFrom("pending", { status: "pending", sslStatus: "validation_timed_out" }), "failed");
  assert.equal(dom.statusFrom("active", { status: "active", sslStatus: "expired" }), "moved");
});


// --- Cloudflare client -------------------------------------------------------------

test("custom domains are off unless both secrets are set and the zone id looks like one", () => {
  assert.equal(cf.saasConfig({}), null);
  assert.equal(cf.saasConfig({ CF_SAAS_ZONE_ID: ZONE }), null);
  assert.equal(cf.saasConfig({ CF_SAAS_API_TOKEN: "t" }), null);
  assert.equal(cf.saasConfig({ CF_SAAS_ZONE_ID: "not-a-zone", CF_SAAS_API_TOKEN: "t" }), null);
  const c = cf.saasConfig({ CF_SAAS_ZONE_ID: ZONE, CF_SAAS_API_TOKEN: "t" })!;
  assert.equal(c.cnameTarget, "customers.aired.sh");
  assert.equal(c.apiBase, "https://api.cloudflare.com/client/v4");
});

/** A fake Cloudflare API (custom hostnames by id, listing included) and DNS, and every request they got. */
function fakeCloudflare() {
  const hostnames = new Map<string, Record<string, unknown>>();
  const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
  let n = 0;
  let down = false;
  let onCreate: (() => Promise<void>) | null = null;
  const txt = new Map<string, string[]>();
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("https://cloudflare-dns.com/")) {
      const name = new URL(url).searchParams.get("name")!;
      const values = txt.get(name);
      return json(200, values === undefined ? { Status: 3 } : { Status: 0, Answer: values.map((v) => ({ type: 16, data: `"${v}"` })) });
    }
    calls.push({ method, url, auth: new Headers(init?.headers).get("Authorization"), body });
    if (down) return json(500, { success: false, errors: [{ code: 1000, message: "Internal error" }] });
    const base = `https://api.cloudflare.test/zones/${ZONE}/custom_hostnames`;
    if (method === "GET" && url.startsWith(`${base}?`)) {
      const page = Number(new URL(url).searchParams.get("page"));
      const all = [...hostnames.values()];
      return json(200, { success: true, errors: [], result: all.slice((page - 1) * 50, page * 50), result_info: { page, total_pages: Math.max(1, Math.ceil(all.length / 50)) } });
    }
    if (method === "POST" && url === base) {
      for (const h of hostnames.values()) if (h.hostname === body.hostname) return json(409, { success: false, errors: [{ code: 1406, message: "Duplicate custom hostname found." }] });
      const id = `ch-${++n}`;
      const h = { id, hostname: body.hostname, status: "pending", created_at: new Date(NOW).toISOString(), ssl: { status: "initializing", method: "http", type: "dv", validation_records: [] } };
      hostnames.set(id, h);
      if (onCreate !== null) await onCreate();
      return json(200, { success: true, errors: [], messages: [], result: h });
    }
    const id = decodeURIComponent(url.slice(base.length + 1));
    const h = hostnames.get(id);
    if (h === undefined) return json(404, { success: false, errors: [{ code: 1436, message: "Custom hostname not found." }] });
    if (method === "GET") return json(200, { success: true, errors: [], result: h });
    if (method === "DELETE") {
      hostnames.delete(id);
      return json(200, { success: true, errors: [], result: { id } });
    }
    return json(405, { success: false, errors: [] });
  }) as typeof fetch;
  const byName = (hostname: string) => [...hostnames.values()].find((h) => h.hostname === hostname);
  return {
    hostnames, calls, fetcher, txt, byName,
    creates: () => calls.filter((c) => c.method === "POST").length,
    set(hostname: string, status: string, ssl: string) { Object.assign(byName(hostname)!, { status, ssl: { status: ssl } }); },
    activate(hostname: string) { this.set(hostname, "active", "active"); },
    setDown(v: boolean) { down = v; },
    onCreate(fn: (() => Promise<void>) | null) { onCreate = fn; },
  };
}

const CFG = { zoneId: ZONE, token: SECRET_TOKEN, apiBase: "https://api.cloudflare.test", cnameTarget: "customers.aired.sh" };

test("the client sends the token only in the Authorization header, and Cloudflare's errors never carry it", async () => {
  const fake = fakeCloudflare();
  const h = await cf.createCustomHostname(CFG, "share.acme.com", fake.fetcher);
  assert.equal(h.hostname, "share.acme.com");
  assert.equal(h.createdAt, NOW);
  assert.equal(fake.calls[0]!.auth, `Bearer ${SECRET_TOKEN}`);
  assert.ok(!fake.calls[0]!.url.includes(SECRET_TOKEN));
  assert.deepEqual(fake.calls[0]!.body, { hostname: "share.acme.com", ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } });
  await assert.rejects(cf.createCustomHostname(CFG, "share.acme.com", fake.fetcher), (e: unknown) => e instanceof cf.CfError && e.code === 1406 && !e.message.includes(SECRET_TOKEN));
  assert.equal(await cf.getCustomHostname(CFG, "nope", fake.fetcher), null);
  await cf.deleteCustomHostname(CFG, "nope", fake.fetcher); // already gone counts as deleted
  const list = await cf.listCustomHostnames(CFG, 1, fake.fetcher);
  assert.deepEqual(list.hostnames.map((x) => x.id), ["ch-1"]);
  assert.equal(list.totalPages, 1);
  assert.equal(cf.parseHostname({ nonsense: true }), null);
});

// --- API --------------------------------------------------------------------------

const ADMIN = "a".repeat(40);

async function apiSetup(opts: { configured?: boolean } = {}) {
  const api = setupApi();
  const fake = fakeCloudflare();
  const env = api.env as Record<string, unknown>;
  env.BILLING_ENABLED = "1";
  env.ADMIN_TOKEN = ADMIN;
  if (opts.configured !== false) {
    env.CF_SAAS_ZONE_ID = ZONE;
    env.CF_SAAS_API_TOKEN = SECRET_TOKEN;
    env.CF_API_BASE = "https://api.cloudflare.test";
  }
  for (const uid of [PRO, OTHER_PRO, THIRD_PRO]) {
    await (api.env.PAGES_KV as KVNamespace).put(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(NOW + 30 * DAY).toISOString() }));
  }
  const tokenHash = await hashToken("tok");
  const addPage = async (id: string, ownerId: number) => {
    const meta = { id, title: id, size: 10, tokenHash, pin: null, reads: null, readCount: 0, permanent: true, createdAt: new Date(NOW).toISOString(), expiresAt: null, ownerId, project: null };
    await insertPageRow(api.env.DB, rowFromMetadata(meta as never, null, NOW));
  };
  await addPage("mine1", PRO);
  await addPage("theirs1", OTHER_PRO);
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetcher;
  const as = (uid: number) => ({ "X-Test-User": String(uid) });
  type D = { hostname: string; status: string; errors: string[]; records: Array<{ type: string; name: string; value: string; purpose: string }>; verified_at: string | null };
  /** Add a domain as uid; its TXT record as [name, value]. */
  const claim = async (uid: number, hostname: string) => {
    const res = await api.post("/api/domains", { hostname }, as(uid));
    assert.equal(res.status, 201, await res.clone().text());
    const d = (await res.json()) as D;
    const t = d.records.find((r) => r.purpose === "ownership")!;
    return { d, txt: [t.name, t.value] as [string, string] };
  };
  /** Ask for a domain's status now (the 10-second throttle cleared). */
  const status = async (uid: number, hostname: string) => {
    api.raw.prepare("UPDATE custom_domains SET checked_at = 0 WHERE hostname = ?").run(hostname);
    const res = await api.call(`/api/domains/${hostname}`, { headers: as(uid) });
    return { res, d: (res.status === 200 ? await res.json() : null) as D };
  };
  const row = (hostname: string, uid: number) => api.raw.prepare("SELECT * FROM custom_domains WHERE hostname = ? AND user_id IS ?").get(hostname, uid) as Record<string, any> | undefined;
  /** What the cron's daily check does to a live domain: ask Cloudflare again. */
  const refresh = async (uid: number, hostname: string) => {
    const d = (await dom.getDomain(api.env.DB, uid, hostname))!;
    return dom.refreshDomain(api.env.DB, CFG, d, Date.now(), { fetcher: fake.fetcher });
  };
  const count = (table = "custom_domains") => (api.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  /** A live domain for uid: claimed, TXT proved, Cloudflare active. */
  const live = async (uid: number, hostname: string) => {
    const c = await claim(uid, hostname);
    fake.txt.set(c.txt[0], [c.txt[1]]);
    await status(uid, hostname);
    fake.activate(hostname);
    const s = await status(uid, hostname);
    assert.equal(s.d.status, "active");
    return c;
  };
  return { ...api, fake, as, claim, status, row, count, live, refresh, restore: () => { globalThis.fetch = realFetch; } };
}

test("API: Free gets 402, signed out 401, and the feature answers 503 until the secrets are set", async () => {
  const t = await apiSetup({ configured: false });
  try {
    assert.equal((await t.call("/api/domains")).status, 401);
    const free = await t.post("/api/domains", { hostname: "share.acme.com" }, t.as(FREE));
    assert.equal(free.status, 402);
    assert.equal((await errorOf(free)).limit, "custom_domains");
    const off = await t.post("/api/domains", { hostname: "share.acme.com" }, t.as(PRO));
    assert.equal(off.status, 503);
    assert.equal((await errorOf(off)).code, "custom_domains_unavailable");
    const list = (await (await t.call("/api/domains", { headers: t.as(PRO) })).json()) as { enabled: boolean; limit: number };
    assert.equal(list.enabled, false);
    assert.equal(list.limit, 1);
    assert.equal(t.fake.calls.length, 0, "nothing reaches Cloudflare while off");
  } finally {
    t.restore();
  }
});

test("API: add answers the CNAME and this claim's own TXT; nothing reaches Cloudflare until the TXT proves it; Pro connects one", async () => {
  const t = await apiSetup();
  try {
    const bad = await t.post("/api/domains", { hostname: "www.aired.sh" }, t.as(PRO));
    assert.equal(bad.status, 400);
    assert.equal((await errorOf(bad)).code, "invalid_hostname");

    const { d, txt } = await t.claim(PRO, "Share.Acme.com");
    assert.equal(d.hostname, "share.acme.com");
    assert.equal(d.status, "pending");
    assert.equal(d.records[0]!.type, "CNAME");
    assert.deepEqual(d.records[0], { type: "CNAME", name: "share.acme.com", value: "customers.aired.sh", purpose: "routing" });
    assert.equal(txt[0], "_aired.share.acme.com");
    assert.match(txt[1], /^aired-domain-verification=[0-9a-f]{32}$/);
    assert.ok(!JSON.stringify(d).includes(SECRET_TOKEN));
    assert.equal(t.fake.calls.length, 0, "a claim is D1 only");
    // Same account again; and Pro connects one.
    assert.equal((await errorOf(await t.post("/api/domains", { hostname: "share.acme.com" }, t.as(PRO)))).code, "domain_exists");
    assert.equal((await errorOf(await t.post("/api/domains", { hostname: "docs.acme.com" }, t.as(PRO)))).code, "limit_reached");
    // Someone else's claim isn't visible.
    assert.equal((await t.call("/api/domains/share.acme.com", { headers: t.as(OTHER_PRO) })).status, 404);
    // No TXT yet: still pending, and Cloudflare never asked.
    const s = await t.status(PRO, "share.acme.com");
    assert.equal(s.d.status, "pending");
    assert.match(s.d.errors[0]!, /TXT record/);
    assert.equal(t.fake.calls.length, 0);
  } finally {
    t.restore();
  }
});

test("squatting: an unproven claim blocks nobody; the first claim whose TXT is found wins, the others fail, and later adds are refused", async () => {
  const t = await apiSetup();
  try {
    const squatter = await t.claim(OTHER_PRO, "share.acme.com");
    const owner = await t.claim(PRO, "share.acme.com");
    assert.notEqual(squatter.txt[1], owner.txt[1], "each claim has its own token");
    // The real owner adds their TXT: they win, and only then is Cloudflare asked.
    t.fake.txt.set(owner.txt[0], [owner.txt[1]]);
    const won = await t.status(PRO, "share.acme.com");
    assert.equal(won.d.status, "pending");
    assert.ok(won.d.verified_at !== null);
    assert.equal(t.fake.creates(), 1);
    assert.ok(t.fake.byName("share.acme.com"));
    // The squatter's claim lost, even if they copy a TXT in now.
    t.fake.txt.set(owner.txt[0], [owner.txt[1], squatter.txt[1]]);
    const lost = await t.status(OTHER_PRO, "share.acme.com");
    assert.equal(lost.d.status, "failed");
    assert.match(lost.d.errors[0]!, /Another aired account/);
    assert.equal(t.fake.creates(), 1);
    // A third account can't claim a held name, and isn't told whose it is.
    const taken = await t.post("/api/domains", { hostname: "share.acme.com" }, t.as(THIRD_PRO));
    const err = await errorOf(taken);
    assert.equal(err.code, "domain_taken");
    assert.ok(!JSON.stringify(err).includes(String(PRO)));
    // Unproven claims expire after PENDING_DAYS; the winner (live by then) doesn't.
    t.fake.activate("share.acme.com");
    assert.equal((await t.status(PRO, "share.acme.com")).d.status, "active");
    await t.claim(THIRD_PRO, "docs.acme.com");
    await dom.runDomainChecks(t.env.DB, CFG, NOW + (dom.PENDING_DAYS + 1) * DAY, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(t.row("docs.acme.com", THIRD_PRO), undefined);
    assert.equal(t.row("share.acme.com", OTHER_PRO), undefined, "the lost claim is gone too");
    assert.ok(t.row("share.acme.com", PRO));
  } finally {
    t.restore();
  }
});

test("active needs the TXT and then Cloudflare's own checks; a wrong token (an earlier owner's) never counts", async () => {
  const t = await apiSetup();
  try {
    const c = await t.claim(PRO, "share.acme.com");
    t.fake.txt.set(c.txt[0], ["aired-domain-verification=someone-elses-old-token"]);
    assert.equal((await t.status(PRO, "share.acme.com")).d.status, "pending");
    assert.equal(t.fake.creates(), 0);
    t.fake.txt.set(c.txt[0], ["aired-domain-verification=someone-elses-old-token", c.txt[1]]);
    assert.equal((await t.status(PRO, "share.acme.com")).d.status, "pending", "added at Cloudflare, waiting for the CNAME and certificate");
    assert.equal(t.fake.creates(), 1);
    t.fake.activate("share.acme.com");
    assert.equal((await t.status(PRO, "share.acme.com")).d.status, "active");
  } finally {
    t.restore();
  }
});

test("stale proof: a domain that goes moved loses its proof; coming back needs the TXT again; moved too long is removed", async () => {
  const t = await apiSetup();
  try {
    const c = await t.live(PRO, "share.acme.com");
    // The CNAME goes away.
    t.fake.set("share.acme.com", "moved", "active");
    const moved = await t.refresh(PRO, "share.acme.com");
    assert.equal(moved.status, "moved");
    assert.equal(moved.verifiedAt, null);
    assert.equal(await dom.activeDomainForHost(t.env.DB, "share.acme.com"), null, "it stops serving");
    let s = await t.status(PRO, "share.acme.com");
    // It comes back without the TXT: not live.
    t.fake.txt.delete(c.txt[0]);
    t.fake.activate("share.acme.com");
    s = await t.status(PRO, "share.acme.com");
    assert.notEqual(s.d.status, "active");
    assert.match(s.d.errors[0]!, /TXT record/);
    // The TXT back: live again.
    t.fake.txt.set(c.txt[0], [c.txt[1]]);
    assert.equal((await t.status(PRO, "share.acme.com")).d.status, "active");
    // Moved for longer than GONE_DAYS: removed, at Cloudflare too.
    t.fake.set("share.acme.com", "moved", "active");
    await t.refresh(PRO, "share.acme.com");
    await dom.runDomainChecks(t.env.DB, CFG, NOW + (dom.GONE_DAYS + 1) * DAY, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(t.row("share.acme.com", PRO), undefined);
    assert.equal(t.fake.hostnames.size, 0);
  } finally {
    t.restore();
  }
});

test("lapsed: the cron marks a domain whose owner's plan no longer has it, clears it if the plan comes back, and removes it after 30 days", async () => {
  const t = await apiSetup();
  try {
    await t.live(PRO, "share.acme.com");
    let allows = false;
    const deps = { fetcher: t.fake.fetcher, reconcile: false, planAllows: async () => allows };
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 2 * DAY, deps);
    assert.equal(t.row("share.acme.com", PRO)!.lapsed_at, NOW + 2 * DAY);
    allows = true;
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 4 * DAY, deps);
    assert.equal(t.row("share.acme.com", PRO)!.lapsed_at, null);
    allows = false;
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 6 * DAY, deps);
    await dom.runDomainChecks(t.env.DB, CFG, NOW + (6 + dom.LAPSED_DAYS + 1) * DAY, deps);
    assert.equal(t.row("share.acme.com", PRO), undefined);
    assert.equal(t.fake.hostnames.size, 0);
  } finally {
    t.restore();
  }
});

test("race: a remove or account deletion during the Cloudflare create leaves no Cloudflare hostname behind", async () => {
  const t = await apiSetup();
  try {
    // A remove (here the operator's, which doesn't wait) lands while Cloudflare is adding it.
    const a = await t.claim(PRO, "share.acme.com");
    t.fake.txt.set(a.txt[0], [a.txt[1]]);
    t.fake.onCreate(async () => {
      const r = t.row("share.acme.com", PRO)!;
      await dom.removeDomain(t.env.DB, CFG, { id: r.id, cfId: r.cf_id }, t.fake.fetcher);
    });
    await t.call("/api/domains/share.acme.com", { headers: t.as(PRO) });
    assert.equal(t.fake.creates(), 1);
    assert.equal(t.fake.hostnames.size, 0, "the hostname Cloudflare made was deleted");
    assert.equal(t.row("share.acme.com", PRO), undefined);

    // The account is deleted while Cloudflare is adding its domain.
    const b = await t.claim(OTHER_PRO, "docs.acme.com");
    t.fake.txt.set(b.txt[0], [b.txt[1]]);
    t.fake.onCreate(async () => {
      t.raw.prepare("UPDATE custom_domains SET status = 'removing', user_id = NULL WHERE user_id = ?").run(OTHER_PRO);
    });
    await t.call("/api/domains/docs.acme.com", { headers: t.as(OTHER_PRO) });
    t.fake.onCreate(null);
    assert.equal(t.fake.hostnames.size, 0);
    await dom.runDomainChecks(t.env.DB, CFG, NOW, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(t.count(), 0);

    // The owner's own DELETE waits while a just-proved domain is being added.
    const c = await t.claim(THIRD_PRO, "www.acme.com");
    t.raw.prepare("UPDATE custom_domains SET verified_at = ? WHERE hostname = 'www.acme.com'").run(Date.now());
    const busy = await t.call("/api/domains/www.acme.com", { method: "DELETE", headers: t.as(THIRD_PRO) });
    assert.equal(busy.status, 409);
    assert.equal((await errorOf(busy)).code, "domain_busy");
    void c;
  } finally {
    t.fake.onCreate(null);
    t.restore();
  }
});

test("orphans: a Cloudflare create that fails as a duplicate lets go of the name; the hourly reconcile deletes hostnames no row knows", async () => {
  const t = await apiSetup();
  try {
    const old = new Date(NOW - DAY).toISOString();
    t.fake.hostnames.set("orphan", { id: "orphan", hostname: "share.acme.com", status: "active", created_at: old, ssl: { status: "active" } });
    t.fake.hostnames.set("fresh", { id: "fresh", hostname: "new.acme.com", status: "pending", created_at: new Date(NOW).toISOString(), ssl: { status: "initializing" } });
    const c = await t.claim(PRO, "share.acme.com");
    t.fake.txt.set(c.txt[0], [c.txt[1]]);
    const s = await t.status(PRO, "share.acme.com");
    assert.equal(s.d.status, "pending");
    assert.match(s.d.errors[0]!, /Cloudflare didn't accept/);
    assert.equal(t.row("share.acme.com", PRO)!.verified_at, null, "the claim let go of the name");
    // Never adopted: the orphan isn't this claim's.
    assert.equal(t.row("share.acme.com", PRO)!.cf_id, null);
    const n = await dom.reconcileOrphans(t.env.DB, CFG, NOW, t.fake.fetcher);
    assert.equal(n, 1);
    assert.deepEqual([...t.fake.hostnames.keys()], ["fresh"], "one made in the last 30 minutes is left alone");
    // Now the claim can win and add its own.
    assert.equal((await t.status(PRO, "share.acme.com")).d.verified_at !== null, true);
    assert.ok(t.fake.byName("share.acme.com"));
    // A known hostname is never deleted.
    await dom.reconcileOrphans(t.env.DB, CFG, NOW + DAY, t.fake.fetcher);
    assert.ok(t.fake.byName("share.acme.com"));
  } finally {
    t.restore();
  }
});

test("API: paths and the root page take only the caller's own live pages; remove deletes it at Cloudflare", async () => {
  const t = await apiSetup();
  try {
    await t.live(PRO, "share.acme.com");
    const mine = await t.post("/api/domains/share.acme.com/paths/Q4-Deck", { page_id: "mine1" }, t.as(PRO), "PUT");
    assert.equal(mine.status, 200);
    assert.equal(((await mine.json()) as { url: string }).url, "https://share.acme.com/q4-deck");
    assert.equal((await t.post("/api/domains/share.acme.com/paths/x", { page_id: "theirs1" }, t.as(PRO), "PUT")).status, 400);
    assert.equal((await t.post("/api/domains/share.acme.com/paths/x", { page_id: "nope" }, t.as(PRO), "PUT")).status, 400);
    assert.equal((await t.post("/api/domains/share.acme.com/paths/a%2Fb", { page_id: "mine1" }, t.as(PRO), "PUT")).status, 400);
    assert.equal((await t.post("/api/domains/share.acme.com/paths/x", { page_id: "theirs1" }, t.as(OTHER_PRO), "PUT")).status, 404);
    assert.equal((await t.post("/api/domains/share.acme.com", { default_page_id: "theirs1" }, t.as(PRO), "PATCH")).status, 400);
    const root = await t.post("/api/domains/share.acme.com", { default_page_id: "mine1" }, t.as(PRO), "PATCH");
    assert.equal(((await root.json()) as { default_page_id: string }).default_page_id, "mine1");
    const list = (await (await t.call("/api/domains", { headers: t.as(PRO) })).json()) as { domains: Array<{ paths: Array<{ path: string }> }> };
    assert.deepEqual(list.domains[0]!.paths.map((p) => p.path), ["q4-deck"]);

    assert.equal((await t.call("/api/domains/share.acme.com", { method: "DELETE", headers: t.as(OTHER_PRO) })).status, 404);
    const del = await t.call("/api/domains/share.acme.com", { method: "DELETE", headers: t.as(PRO) });
    assert.deepEqual(await del.json(), { hostname: "share.acme.com", removed: true, finished: true });
    assert.equal(t.fake.hostnames.size, 0);
    assert.equal(t.count(), 0);
    assert.equal(t.count("custom_domain_paths"), 0);
  } finally {
    t.restore();
  }
});

test("API: when Cloudflare is down, remove stops serving at once and the cron finishes it", async () => {
  const t = await apiSetup();
  try {
    await t.live(PRO, "share.acme.com");
    t.fake.setDown(true);
    const del = (await (await t.call("/api/domains/share.acme.com", { method: "DELETE", headers: t.as(PRO) })).json()) as { finished: boolean };
    assert.equal(del.finished, false);
    assert.equal(t.row("share.acme.com", PRO)!.status, "removing");
    assert.equal((await t.call("/api/domains/share.acme.com", { headers: t.as(PRO) })).status, 404);
    t.fake.setDown(false);
    assert.equal((await errorOf(await t.post("/api/domains", { hostname: "share.acme.com" }, t.as(OTHER_PRO)))).code, "domain_busy");
    const r = await dom.runDomainChecks(t.env.DB, CFG, NOW, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(r.removed, 1);
    assert.equal(t.fake.hostnames.size, 0);
    assert.equal(t.count(), 0);
  } finally {
    t.restore();
  }
});

test("admin: suspending a domain stops it and takes it off Cloudflare; its account can't remove or re-add it; the operator's delete frees it", async () => {
  const t = await apiSetup();
  try {
    await t.live(PRO, "share.acme.com");
    const hdr = { "X-Admin-Token": ADMIN };
    assert.equal((await t.post("/api/admin/domains/share.acme.com/suspend", { reason: "phishing" })).status, 404, "no token, no admin");
    assert.equal((await t.post("/api/admin/domains/share.acme.com/suspend", {}, hdr)).status, 400, "a reason is required");
    const res = await t.post("/api/admin/domains/share.acme.com/suspend", { reason: "phishing" }, hdr);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(((await res.json()) as { cloudflare_removed: boolean }).cloudflare_removed, true);
    assert.equal(t.fake.hostnames.size, 0);
    const d = (await (await t.call("/api/domains/share.acme.com", { headers: t.as(PRO) })).json()) as { status: string; suspended_reason: string };
    assert.equal(d.status, "suspended");
    assert.equal(d.suspended_reason, "phishing");
    assert.equal((await errorOf(await t.call("/api/domains/share.acme.com", { method: "DELETE", headers: t.as(PRO) }))).code, "domain_suspended");
    assert.equal((await errorOf(await t.post("/api/domains", { hostname: "share.acme.com" }, t.as(OTHER_PRO)))).code, "domain_taken");
    // The cron leaves it alone, and it never serves.
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 60 * DAY, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(t.row("share.acme.com", PRO)!.status, "suspended");
    assert.equal(await dom.activeDomainForHost(t.env.DB, "share.acme.com"), null);
    const del = await t.call("/api/admin/domains/share.acme.com", { method: "DELETE", headers: hdr });
    assert.equal(del.status, 200);
    assert.equal(t.row("share.acme.com", PRO), undefined);
    await t.claim(OTHER_PRO, "share.acme.com");
  } finally {
    t.restore();
  }
});

// --- Cron --------------------------------------------------------------------------

test("cron: claims get their TXT checked and go live; stale paths and default pages are dropped", async () => {
  const t = await apiSetup();
  try {
    const c = await t.claim(PRO, "share.acme.com");
    t.fake.txt.set(c.txt[0], [c.txt[1]]);
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 5 * 60_000, { fetcher: t.fake.fetcher, reconcile: false });
    assert.ok(t.fake.byName("share.acme.com"), "the cron's check won it and added it at Cloudflare");
    t.fake.activate("share.acme.com");
    const r = await dom.runDomainChecks(t.env.DB, CFG, NOW + 10 * 60_000, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(r.activated, 1);
    assert.equal(t.row("share.acme.com", PRO)!.status, "active");
    const id = t.row("share.acme.com", PRO)!.id;
    t.raw.prepare("INSERT INTO custom_domain_paths (domain_id, path, page_id, created_at) VALUES (?, 'deck', 'mine1', 1)").run(id);
    t.raw.prepare("UPDATE custom_domains SET default_page_id = 'mine1' WHERE id = ?").run(id);
    t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'mine1'").run(OTHER_PRO);
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 20 * 60_000, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(t.count("custom_domain_paths"), 0);
    assert.equal(t.row("share.acme.com", PRO)!.default_page_id, null);
  } finally {
    t.restore();
  }
});

const SITE = "https://aired.test";

function fakeR2() {
  const objects = new Map<string, string>();
  return {
    async get(key: string) {
      const v = objects.get(key);
      return v === undefined ? null : { etag: "e1", async text() { return v; }, body: new Blob([v]).stream(), customMetadata: {} };
    },
    async put(key: string, v: string) { objects.set(key, v); return { etag: "e1" }; },
    async head(key: string) { return objects.has(key) ? { key, etag: "e1" } : null; },
    async delete() {},
  };
}

function fakeKv(store: Map<string, string>) {
  return {
    async get(key: string, opts?: unknown) {
      const v = store.get(key) ?? null;
      return v !== null && typeof opts === "object" && opts !== null && (opts as { type?: string }).type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, v: string) { store.set(key, v); },
    async delete(key: string) { store.delete(key); },
  };
}

const PAGE = `<!doctype html><html><head><title>Q4</title></head><body><h1>Numbers</h1></body></html>`;
// Uses the data layer, which on aired.sh hands the visitor an anonymous-id cookie.
const DATA_PAGE = `<!doctype html><html><head><title>Form</title></head><body><script>aired.collect({a:1})</script></body></html>`;

async function hostSetup() {
  const { db, raw } = fakeD1();
  const kv = new Map<string, string>();
  const r2 = fakeR2();
  const tokenHash = await hashToken("tok");
  const add = async (id: string, ownerId: number | null, extra: Record<string, unknown> = {}, html = PAGE) => {
    const meta = { id, title: id, size: html.length, tokenHash, pin: null, reads: null, readCount: 0, permanent: true, createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId, project: null, ...extra };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, html);
  };
  await add("deckPage01", PRO);
  await add("rootPage01", PRO);
  await add("dataPage01", PRO, {}, DATA_PAGE);
  await add("pinPage001", PRO, { pin: "pbkdf2$x" });
  await add("peoplePg01", PRO, { access: "people" });
  await add("leadPage01", PRO, { closing: { cta: null, accept: { signers: 1, show: true, label: "Accept" }, lead: { company: false } } });
  await add("expired001", PRO, { permanent: false, expiresAt: new Date(NOW - 1000).toISOString() });
  await add("theirPage1", OTHER_PRO);
  await add("anonPage01", null);
  for (const uid of [PRO, OTHER_PRO]) kv.set(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(NOW + 30 * DAY).toISOString() }));
  raw.prepare("INSERT INTO custom_domains (id, user_id, hostname, verify_token, cf_id, status, status_at, default_page_id, created_at, verified_at) VALUES ('dom_a', ?, 'share.acme.com', 't1', 'ch-1', 'active', 1, 'rootPage01', 1, 1)").run(PRO);
  raw.prepare("INSERT INTO custom_domains (id, user_id, hostname, verify_token, cf_id, status, status_at, created_at, verified_at) VALUES ('dom_p', ?, 'pending.acme.com', 't2', 'ch-2', 'pending', 1, 1, 1)").run(PRO);
  raw.prepare("INSERT INTO custom_domain_paths (domain_id, path, page_id, created_at) VALUES ('dom_a', 'q4', 'deckPage01', 1), ('dom_a', 'stolen', 'theirPage1', 1)").run();
  const env = { DB: db, PAGES_KV: fakeKv(kv), PAGES_BUCKET: r2, SESSION_SECRET: "test-session-secret-0123456789abcdef", SITE_ORIGIN: SITE, BILLING_ENABLED: "1" };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {}, props: {} };
  const get = async (url: string, init: RequestInit = {}) => {
    const res = await serveCustomHost(new Request(url, init), env as never, ctx as never);
    while (pending.length) await pending.shift();
    return res;
  };
  return { raw, kv, env, get };
}

test("host routing: aired's own host, dev hosts and workers.dev go to the site; every other host to the custom-domain router", () => {
  const env = { SITE_ORIGIN: SITE };
  assert.equal(customHostOf(new Request(`${SITE}/dashboard`), env), null);
  assert.equal(customHostOf(new Request("https://AIRED.test./p/x"), env), null);
  assert.equal(customHostOf(new Request("http://localhost:8787/"), env), null);
  assert.equal(customHostOf(new Request("https://aired.someone.workers.dev/"), env), null);
  assert.equal(customHostOf(new Request("https://share.acme.com/q4"), env), "share.acme.com");
  assert.equal(customHostOf(new Request("https://www.aired.test/"), env), "www.aired.test", "subdomains of the site are not the site");
  assert.equal(isSiteHost("aired.sh", {}), true, "production default");
  // index.ts dispatches on it before the site's app (and its cookies) ever runs.
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(index, /return dispatch\(req, env, ctx, \(r, e, x\) => app\.fetch\(r, e, x\)\);/);
  const dispatcher = readFileSync(new URL("../src/routes/host-dispatch.ts", import.meta.url), "utf8");
  assert.match(dispatcher, /if \(customHostOf\(req, env\) !== null\) return serveCustomHost\(req, env, ctx\);/);
});

test("serving: an active domain shows its owner's pages by path, by id and at the root, with aired.sh's sandbox and CSP", async () => {
  const t = await hostSetup();
  for (const url of ["https://share.acme.com/q4", "https://share.acme.com/Q4/", "https://share.acme.com/deckPage01", "https://share.acme.com/"]) {
    const res = await t.get(url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get("Content-Security-Policy"), PAGE_CSP, url);
    assert.match(res.headers.get("Content-Security-Policy")!, /sandbox allow-scripts/);
    assert.ok(!/allow-same-origin/.test(res.headers.get("Content-Security-Policy")!));
    assert.equal(res.headers.get("X-Frame-Options"), "DENY");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("Set-Cookie"), null);
  }
  assert.match(await (await t.get("https://share.acme.com/q4")).text(), /Numbers/);
  // Views count as on aired.sh.
  const views = (t.raw.prepare("SELECT count FROM page_views WHERE page_id = 'deckPage01'").get() as { count: number }).count;
  assert.ok(views >= 3);
});

test("serving: no cookie is ever set on a custom domain, even by a page whose data layer sets one on aired.sh", async () => {
  const t = await hostSetup();
  const res = await t.get("https://share.acme.com/dataPage01", { headers: { Cookie: "aired_session=eyJhbGciOi.forged.jwt; aired_v=abc" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.deepEqual([...res.headers.keys()].filter((k) => k.toLowerCase() === "set-cookie"), []);
});

test("serving: a PIN or 'only these people' page sends the visitor to its gate on aired.sh; only a safe ?r= goes along", async () => {
  const t = await hostSetup();
  const pin = await t.get("https://share.acme.com/pinPage001", { headers: { Cookie: "pin_pinPage001=whatever" } });
  assert.equal(pin.status, 302);
  assert.equal(pin.headers.get("Location"), `${SITE}/p/pinPage001`);
  assert.equal(pin.headers.get("Set-Cookie"), null);
  const people = await t.get("https://share.acme.com/peoplePg01?r=Xk3pQ9aB2cDe");
  assert.equal(people.headers.get("Location"), `${SITE}/p/peoplePg01?r=Xk3pQ9aB2cDe`);
  for (const r of ["https://evil.com", "//evil.com", "a b", "x\r\nSet-Cookie: a=b"]) {
    const res = await t.get(`https://share.acme.com/peoplePg01?r=${encodeURIComponent(r)}`);
    assert.equal(res.headers.get("Location"), `${SITE}/p/peoplePg01`, r);
  }
});

test("serving: another account's page, an anonymous page, an expired page, a pending or unknown host all get a plain 404", async () => {
  const t = await hostSetup();
  for (const url of [
    "https://share.acme.com/theirPage1", // by id: not the domain owner's
    "https://share.acme.com/stolen", // a stale path pointing at someone else's page
    "https://share.acme.com/anonPage01",
    "https://share.acme.com/expired001",
    "https://share.acme.com/nothing-here",
    "https://pending.acme.com/deckPage01",
    "https://pending.acme.com/",
    "https://unknown.example.com/deckPage01",
    "https://www.aired.test/deckPage01",
  ]) {
    const res = await t.get(url);
    assert.equal(res.status, 404, url);
    assert.equal(res.headers.get("Content-Type"), "text/plain; charset=utf-8", url);
    assert.equal(await res.text(), "Not found", url);
  }
});

test("serving: nothing but pages on a custom domain: no API, dashboard, sign-in or assets; only GET and HEAD", async () => {
  const t = await hostSetup();
  for (const path of ["/api/me", "/api/domains", "/dashboard", "/auth/login", "/auth/workos/callback", "/mcp", "/p/deckPage01", "/p/deckPage01/verify-pin", "/c/deckPage01/collect", "/style.css", "/q4/extra"]) {
    const res = await t.get(`https://share.acme.com${path}`, { headers: { Authorization: "Bearer aired_sk_x", Cookie: "aired_session=x" } });
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get("Set-Cookie"), null, path);
  }
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await t.get("https://share.acme.com/q4", { method, body: "x" });
    assert.equal(res.status, 405, method);
  }
  assert.equal((await t.get("https://share.acme.com/q4", { method: "HEAD" })).status, 200);
});

test("serving: a domain stops when its owner's Pro lapses, and when it isn't verified", async () => {
  const t = await hostSetup();
  t.kv.delete(`ent:${PRO}`);
  assert.equal((await t.get("https://share.acme.com/q4")).status, 404);
  t.kv.set(`ent:${PRO}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(NOW + 30 * DAY).toISOString() }));
  t.raw.prepare("UPDATE custom_domains SET verified_at = NULL WHERE id = 'dom_a'").run();
  assert.equal((await t.get("https://share.acme.com/q4")).status, 404, "active at Cloudflare but the TXT was never confirmed");
  t.raw.prepare("UPDATE custom_domains SET verified_at = 1, status = 'moved' WHERE id = 'dom_a'").run();
  assert.equal((await t.get("https://share.acme.com/q4")).status, 404);
});

// --- MCP tools ------------------------------------------------------------------------

test("MCP: add_domain, list_domains, domain_status, set_domain_page and remove_domain go through the API as the signed-in account", async () => {
  const { registerDomainTools } = await import("../src/lib/mcp-domains.ts");
  const t = await apiSetup();
  try {
    type Json = Record<string, any>;
    const tools = new Map<string, { config: Json; run: (args: Json) => Promise<Json> }>();
    const server = { registerTool: (name: string, config: Json, run: (args: Json) => Promise<Json>) => void tools.set(name, { config, run }) };
    let uid: number | null = null;
    registerDomainTools(server as never, {
      call: async (method, path, body) => {
        const res = await t.call(path, { method, headers: { ...(uid === null ? {} : t.as(uid)), ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: res.status, body: await res.json() };
      },
      signedIn: () => uid !== null,
      signInText: "Sign in",
    });
    assert.deepEqual([...tools.keys()], ["add_domain", "list_domains", "domain_status", "set_domain_page", "remove_domain"]);
    assert.equal(tools.get("remove_domain")!.config.annotations.destructiveHint, true);
    assert.match(tools.get("remove_domain")!.config.description, /Ask the user first/);
    assert.equal((await tools.get("add_domain")!.run({ hostname: "share.acme.com" })).isError, true, "signed out");

    uid = FREE;
    const free = await tools.get("add_domain")!.run({ hostname: "share.acme.com" });
    assert.equal(free.isError, true);
    assert.match(free.content[0].text, /upgrade/i);

    uid = PRO;
    const added = await tools.get("add_domain")!.run({ hostname: "https://share.acme.com/" });
    assert.equal(added.isError, undefined, JSON.stringify(added));
    assert.equal(added.structuredContent.status, "pending");
    assert.match(added.content[0].text, /CNAME "share\.acme\.com" -> "customers\.aired\.sh"/);
    assert.match(added.content[0].text, /TXT "_aired\.share\.acme\.com" -> "aired-domain-verification=[0-9a-f]{32}"/);
    const mapped = await tools.get("set_domain_page")!.run({ hostname: "share.acme.com", path: "Q4", page_id: "mine1" });
    assert.equal(mapped.structuredContent.url, "https://share.acme.com/q4");
    assert.equal((await tools.get("set_domain_page")!.run({ hostname: "share.acme.com", page_id: "mine1" })).structuredContent.path, null, "the root");
    const status = await tools.get("domain_status")!.run({ hostname: "share.acme.com" });
    assert.deepEqual(status.structuredContent.paths.map((p: Json) => p.path), ["q4"]);
    assert.equal(status.structuredContent.default_page_id, "mine1");
    assert.equal((await tools.get("set_domain_page")!.run({ hostname: "share.acme.com", path: "q4", page_id: null })).isError, undefined);
    const list = await tools.get("list_domains")!.run({});
    assert.equal(list.structuredContent.limit, 1);
    assert.deepEqual(list.structuredContent.domains[0].paths, []);
    // Another account sees none of it.
    uid = OTHER_PRO;
    assert.equal((await tools.get("domain_status")!.run({ hostname: "share.acme.com" })).isError, true);
    assert.equal((await tools.get("remove_domain")!.run({ hostname: "share.acme.com" })).isError, true);
    uid = PRO;
    assert.equal((await tools.get("remove_domain")!.run({ hostname: "share.acme.com" })).structuredContent.removed, true);
    assert.equal(t.fake.hostnames.size, 0);
  } finally {
    t.restore();
  }
  // Both servers register them.
  for (const f of ["../src/routes/mcp.ts", "../../mcp/src/index.ts"]) assert.match(readFileSync(new URL(f, import.meta.url), "utf8"), /registerDomainTools\(server, \{ call: /, f);
});


test("spoofed hosts: the custom-domain router never reaches the API or dashboard, even for aired.sh, workers.dev or a site subdomain with cookies attached", async () => {
  const t = await hostSetup();
  for (const host of ["aired.sh", "aired.test", "www.aired.test", "aired.someone.workers.dev", "share.acme.com"]) {
    for (const path of ["/api/me", "/api/domains", "/dashboard", "/auth/login", "/api/admin/feedback"]) {
      const res = await t.get(`https://${host}${path}`, { headers: { Cookie: "aired_session=forged; aired_workos_sid=x", Authorization: "Bearer aired_sk_x", "X-Admin-Token": "a".repeat(40) } });
      assert.equal(res.status, 404, `${host}${path}`);
      assert.equal(await res.text(), "Not found", `${host}${path}`);
      assert.equal(res.headers.get("Set-Cookie"), null, `${host}${path}`);
    }
  }
  // And with a Host of aired's own, index.ts never sends it here in the first place.
  for (const h of ["aired.test", "x.workers.dev", "localhost"]) assert.equal(customHostOf(new Request(`https://${h}/api/me`), { SITE_ORIGIN: SITE }), null, h);
});

test("orphans: the reconcile never deletes a hostname aired didn't create, however old", async () => {
  const t = await apiSetup();
  try {
    const old = new Date(NOW - 30 * DAY).toISOString();
    t.fake.hostnames.set("manual", { id: "manual", hostname: "status.partner.com", status: "active", created_at: old, ssl: { status: "active" } });
    assert.equal(await dom.reconcileOrphans(t.env.DB, CFG, NOW, t.fake.fetcher), 0);
    assert.ok(t.fake.hostnames.has("manual"));
    // One aired created (on the ledger) and no row holds: removed, and off the ledger.
    t.raw.prepare("INSERT INTO custom_hostname_ledger (hostname, created_at) VALUES ('lost.acme.com', 1)").run();
    t.fake.hostnames.set("lost", { id: "lost", hostname: "lost.acme.com", status: "pending", created_at: old, ssl: { status: "initializing" } });
    assert.equal(await dom.reconcileOrphans(t.env.DB, CFG, NOW, t.fake.fetcher), 1);
    assert.deepEqual([...t.fake.hostnames.keys()], ["manual"]);
    assert.equal(t.count("custom_hostname_ledger"), 0);
    // A live domain is on the ledger while it lives, and off it once removed.
    await t.live(PRO, "share.acme.com");
    assert.equal(t.count("custom_hostname_ledger"), 1);
    await t.call("/api/domains/share.acme.com", { method: "DELETE", headers: t.as(PRO) });
    assert.equal(t.count("custom_hostname_ledger"), 0);
  } finally {
    t.restore();
  }
});

test("suspended: if Cloudflare's delete failed, the cron retries it until the hostname is gone", async () => {
  const t = await apiSetup();
  try {
    await t.live(PRO, "share.acme.com");
    t.fake.setDown(true);
    const res = await t.post("/api/admin/domains/share.acme.com/suspend", { reason: "phishing" }, { "X-Admin-Token": ADMIN });
    assert.equal(((await res.json()) as { cloudflare_removed: boolean }).cloudflare_removed, false);
    assert.ok(t.row("share.acme.com", PRO)!.cf_id, "still at Cloudflare");
    await dom.runDomainChecks(t.env.DB, CFG, NOW, { fetcher: t.fake.fetcher, reconcile: false });
    assert.ok(t.row("share.acme.com", PRO)!.cf_id, "Cloudflare still down");
    t.fake.setDown(false);
    await dom.runDomainChecks(t.env.DB, CFG, NOW + 60_000, { fetcher: t.fake.fetcher, reconcile: false });
    assert.equal(t.row("share.acme.com", PRO)!.cf_id, null);
    assert.equal(t.row("share.acme.com", PRO)!.status, "suspended");
    assert.equal(t.fake.hostnames.size, 0);
  } finally {
    t.restore();
  }
});

test("serving: a page behind the lead gate sends the visitor to its form on aired.sh; no accept window or lead post on a custom domain", async () => {
  const t = await hostSetup();
  const res = await t.get("https://share.acme.com/leadPage01", { headers: { Cookie: "lead_leadPage01=whatever" } });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), `${SITE}/p/leadPage01`);
  assert.equal(res.headers.get("Set-Cookie"), null);
  assert.ok(!(await (await t.get("https://share.acme.com/p/leadPage01/accept?v=x")).text()).includes("I agree"));
  assert.notEqual((await t.get("https://share.acme.com/p/leadPage01/accept?v=x")).status, 200);
  assert.equal((await t.get("https://share.acme.com/p/leadPage01/lead", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 405);
});
