import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";
import { waitFor } from "./helpers/wait.ts";

// The real sources, data panel, data layer and viewer routes, on fake bindings,
// with fetch mocked (DNS over HTTPS answers a public address).
const { Hono } = await import("hono");
const { sources } = await import("../src/routes/sources.ts");
const { dataPanel } = await import("../src/routes/data-panel.ts");
const { collect } = await import("../src/routes/collect.ts");
const { viewer } = await import("../src/routes/viewer.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { pageGate } = await import("../src/lib/collect-token.ts");
const { gateMaterial } = await import("../src/lib/access-list.ts");
const { mintPanelToken } = await import("../src/lib/data-panel.ts");
const { runDueSources, runSource } = await import("../src/lib/source-runner.ts");
const { SOURCE_LIMITS, PAUSE_AFTER_FAILURES, BACKOFF_BASE_MS } = await import("../src/lib/source-limits.ts");
const { readPageDataset, writePageData } = await import("../src/lib/page-data-write.ts");
/** A dataset's value on a page, or undefined. */
const datasetOf = async (db: D1Database, page: string, name: string) => (await readPageDataset(db, page, name))?.value;
const { pruneSources, dueSources } = await import("../src/lib/source-store.ts");
const { pool } = await import("../src/lib/source-runner.ts");
const { CRON_PER_OWNER, HOST_CONCURRENCY } = await import("../src/lib/source-limits.ts");
const { setLogSink } = await import("../src/lib/log.ts");

const SECRET = "test-session-secret-0123456789abcdef";
const NOW = Date.now();
const TOKEN = "patSUPERSECRET0001.abcdefghijklmnopqrstuvwxyz";
const DASH = `<!doctype html><html><head><title>Sales board</title></head><body><b data-source="sales" data-field="amount">0</b><span data-aired-updated="sales"></span><script>aired.data.subscribe("sales", function(){})</script></body></html>`;

// Quiet logs, but keep them to check nothing secret is logged.
const logged: string[] = [];
setLogSink({ log: (...a: unknown[]) => logged.push(JSON.stringify(a)), warn: (...a: unknown[]) => logged.push(JSON.stringify(a)), error: (...a: unknown[]) => logged.push(JSON.stringify(a)) } as never);

// --- fetch: the outside world ----------------------------------------------------
let apiAnswer: (url: string, init: RequestInit) => Response = () => new Response("unset", { status: 500 });
const outbound: Array<{ url: string; init: RequestInit }> = [];
globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith("https://cloudflare-dns.com/")) {
    const host = new URL(url).searchParams.get("name") ?? "";
    const a = host === "rebind.example.com" ? "10.0.0.5" : "93.184.216.34";
    return Response.json({ Status: 0, Answer: url.includes("type=A&") || url.endsWith("type=A") ? [{ type: 1, data: a }] : [] });
  }
  outbound.push({ url, init });
  return apiAnswer(url, init);
}) as typeof fetch;

const SALES = [
  { rep: "Ana", region: "EU", amount: 120 },
  { rep: "Bo", region: "US", amount: 80 },
  { rep: "=cmd|' /C calc'!A0", region: "US", amount: 5 },
];

function fakeR2() {
  const objects = new Map<string, string>();
  return {
    objects,
    async get(key: string) {
      const v = objects.get(key);
      return v === undefined ? null : { etag: "e1", async text() { return v; }, body: new Blob([v]).stream() };
    },
    async head(key: string) { return objects.has(key) ? { key, etag: "e1" } : null; },
    async put(key: string, v: string) { objects.set(key, v); return { key, etag: "e1" }; },
    async delete(keys: string | string[]) { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k); },
    async list() { return { objects: [], truncated: false }; },
  };
}

function fakeKv(store: Map<string, string>) {
  return {
    store,
    async get(key: string, opts?: unknown) {
      const v = store.get(key) ?? null;
      return v !== null && typeof opts === "object" && opts !== null && (opts as { type?: string }).type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, v: string) { store.set(key, v); },
    async delete(key: string) { store.delete(key); },
  };
}

type PageOpts = { owner: number | null; html?: string; pin?: string | null; reads?: number | null; access?: "people" | null };

async function setup(opts: { billing?: boolean; pro?: number[]; noKey?: boolean } = {}) {
  const { db, raw } = fakeD1();
  const r2 = fakeR2();
  const kv = new Map<string, string>();
  const tokenHash = await hashToken("tok_page_update_secret");
  const add = async (id: string, p: PageOpts) => {
    const html = p.html ?? DASH;
    const meta = {
      id, title: id === "board" ? "Sales board" : id, size: html.length, tokenHash, pin: p.pin ?? null, reads: p.reads ?? null, readCount: 0, permanent: true,
      createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId: p.owner, project: null, ...(p.access ? { access: p.access } : {}),
    };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    if (p.access) raw.prepare("UPDATE pages SET access = ? WHERE id = ?").run(p.access, id);
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, html);
  };
  await add("board", { owner: 7 });
  await add("board2", { owner: 7 });
  await add("other", { owner: 8 });
  await add("anon", { owner: null });
  await add("plain", { owner: 7, html: "<html><head></head><body>Nothing here</body></html>" });
  for (const uid of opts.pro ?? []) kv.set(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(NOW + 30 * 86_400_000).toISOString() }));
  const later: Promise<unknown>[] = [];
  const env = { DB: db, PAGES_BUCKET: r2, PAGES_KV: fakeKv(kv), SESSION_SECRET: SECRET, SOURCES_KEY: "test-sources-key-0123456789", SITE_ORIGIN: "https://aired.test", ...(opts.billing ? { BILLING_ENABLED: "1" } : {}), ...(opts.noKey ? { SOURCES_KEY: undefined } : {}) };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const uid = c.req.header("X-Test-User");
    c.set("user" as never, (uid ? { id: Number(uid), login: `u${uid}`, email: null, name: null } : null) as never);
    c.set("via" as never, (uid ? "key" : null) as never);
    await next();
  });
  app.route("/api", sources);
  app.route("/", dataPanel);
  app.route("/", collect);
  app.route("/", viewer);
  let ipN = 0;
  const fetch = (path: string, init: RequestInit & { user?: number } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", `198.51.100.${++ipN % 250}`);
    headers.set("X-Aired-Request", "1");
    if (init.user !== undefined) headers.set("X-Test-User", String(init.user));
    return app.fetch(new Request(`https://aired.test${path}`, { ...init, headers }), env as never, { waitUntil(p: Promise<unknown>) { later.push(p); }, passThroughOnException() {} } as never);
  };
  const owner = (method: string, path: string, user: number | undefined, body?: unknown) =>
    fetch(path, { method, user, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) });
  const panel = (id: string, op: string, body: Record<string, unknown>) =>
    fetch(`/c/${id}/${op}`, { method: "POST", headers: { "Content-Type": "text/plain", Origin: "null" }, body: JSON.stringify(body) });
  const open = async (id: string, user?: number) => {
    const res = await fetch(`/p/${id}`, user !== undefined ? { user } : {});
    const html = await res.text();
    const m = /var D=(\{[^;]*\}),F=/.exec(html);
    return { res, html, panel: m ? (JSON.parse(m[1]!) as { base: string; token: string; panel: boolean; tables: boolean; owner: boolean }) : null };
  };
  const settle = async () => {
    while (later.length > 0) await Promise.allSettled(later.splice(0));
  };
  return { db, raw, env, kv, add, fetch, owner, panel, open, settle };
}

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const salesSource = (extra: Record<string, unknown> = {}) => ({
  name: "sales",
  kind: "url",
  description: "Closed deals",
  config: { url: "https://crm.example.com/deals.json" },
  secrets: { "header:Authorization": `Bearer ${TOKEN}` },
  transform: { fields: ["rep", "region", "amount"] },
  schedule: "daily",
  at: "06:00",
  ...extra,
});

// --- Owner API ---------------------------------------------------------------------

test("add a source: it runs, the rows reach the page's data, and the secret is never sent back", async () => {
  const t = await setup();
  apiAnswer = (url, init) => {
    assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
    return Response.json(SALES.map((r) => ({ ...r, internal_note: "x" })));
  };
  const res = await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  assert.equal(res.status, 201);
  const text = await res.text();
  assert.ok(!text.includes(TOKEN), "the answer never carries the secret");
  const body = JSON.parse(text);
  assert.equal(body.run.status, "ok");
  assert.equal(body.run.rows, 3);
  assert.deepEqual(body.source.secrets, ["header:Authorization"]);
  assert.equal(body.source.summary, "URL · crm.example.com");
  assert.equal(body.source.schedule, "daily@06:00");
  assert.deepEqual(body.source.columns, ["rep", "region", "amount"]);
  // The page's data: the dataset under its name, with the facts the page gets beside it.
  const ds = await readPageDataset(t.db, "board", "sales");
  assert.deepEqual(ds?.value, SALES);
  assert.equal(ds?.version, 1);
  assert.equal(ds?.meta?.summary, "URL · crm.example.com");
  assert.deepEqual(ds?.meta?.columns, ["rep", "region", "amount"]);
  // Stored encrypted.
  const row = t.raw.prepare("SELECT secrets, config FROM page_sources WHERE page_id = 'board'").get() as { secrets: string; config: string };
  assert.ok(!row.secrets.includes(TOKEN) && !row.config.includes(TOKEN));
  // Listing, one source and its runs: no secret either.
  for (const path of ["/api/pages/board/sources", `/api/pages/board/sources/${body.source.id}`, `/api/pages/board/sources/${body.source.id}/runs`]) {
    const r = await t.owner("GET", path, 7);
    assert.equal(r.status, 200, path);
    assert.ok(!(await r.text()).includes(TOKEN), path);
  }
  assert.ok(!logged.some((l) => l.includes(TOKEN)), "never logged");
});

test("only the signed-in owner: anonymous 401, someone else's page 404, a page with no owner 404", async () => {
  const t = await setup();
  assert.equal((await t.owner("GET", "/api/pages/board/sources", undefined)).status, 401);
  assert.equal((await t.owner("GET", "/api/pages/board/sources", 8)).status, 404);
  assert.equal((await t.owner("POST", "/api/pages/other/sources", 7, salesSource())).status, 404);
  assert.equal((await t.owner("GET", "/api/pages/anon/sources", 7)).status, 404);
});

test("bad settings are refused with the field", async () => {
  const t = await setup();
  const cases: Array<[Record<string, unknown>, string]> = [
    [salesSource({ name: "Sales!" }), "name"],
    [salesSource({ kind: "ftp" }), "kind"],
    [salesSource({ config: { url: "http://crm.example.com/x" } }), "config.url"],
    [salesSource({ transform: { eval: "1" } }), "transform"],
    [salesSource({ schedule: "yearly" }), "schedule"],
    [salesSource({ kind: "airtable", config: { base: "appABCDEFGHIJKLMN", table: "Sales" }, secrets: {} }), "secrets.token"],
  ];
  for (const [body, field] of cases) {
    const res = await t.owner("POST", "/api/pages/board/sources", 7, body);
    assert.equal(res.status, 400, field);
    assert.equal((await json(res)).error.field, field);
  }
  apiAnswer = () => Response.json([]);
  assert.equal((await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ run: false }))).status, 201);
  const dup = await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ run: false }));
  assert.equal(dup.status, 409);
});

test("plan limits: Free can't refresh every 5 minutes or add a third source to a page; Pro can", async () => {
  const t = await setup({ billing: true, pro: [8] });
  apiAnswer = () => Response.json(SALES);
  const fast = await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ schedule: "5m", run: false }));
  assert.equal(fast.status, 402);
  const fb = await json(fast);
  assert.equal(fb.error.code, "plan_limit");
  assert.match(fb.error.upgrade_url, /pricing\?ref=sources/);
  const staleFast = await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ stale_after: 300, run: false }));
  assert.equal(staleFast.status, 402);
  for (const name of ["a", "b"]) assert.equal((await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ name, run: false }))).status, 201);
  assert.equal((await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ name: "c", run: false }))).status, 402, `Free: ${SOURCE_LIMITS.free.sourcesPerPage} a page`);
  // Pro (user 8 on their page).
  const pro = await t.owner("POST", "/api/pages/other/sources", 8, salesSource({ schedule: "5m", stale_after: 300 }));
  assert.equal(pro.status, 201);
  const pb = await json(pro);
  assert.equal(pb.source.schedule, "5m");
  const list = await json(await t.owner("GET", "/api/pages/other/sources", 8));
  assert.equal(list.limits.plan, "pro");
  assert.ok(list.limits.schedules.includes("5m"));
});

test("Free refreshes per day: the next one past the limit is refused", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  const id = add.source.id as string;
  t.raw.prepare("UPDATE page_sources SET day_runs = ? WHERE id = ?").run(SOURCE_LIMITS.free.refreshesPerDay, id);
  const res = await t.owner("POST", `/api/pages/board/sources/${id}/refresh`, 7);
  assert.equal(res.status, 429);
});

test("change a source: secrets merge (kept, replaced, removed), kind and name can't change", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ secrets: { "header:Authorization": `Bearer ${TOKEN}`, "header:X-Team": "t1" } })));
  const id = add.source.id as string;
  let res = await t.owner("PATCH", `/api/pages/board/sources/${id}`, 7, { description: "Won deals", secrets: { "header:X-Team": null, "query:key": "k2" } });
  assert.equal(res.status, 200);
  const changed = await json(res);
  assert.deepEqual(changed.source.secrets, ["header:Authorization", "query:key"]);
  assert.equal(changed.source.description, "Won deals");
  // The kept one is still sent.
  res = await t.owner("POST", `/api/pages/board/sources/${id}/refresh`, 7);
  assert.equal(res.status, 200);
  const last = outbound.at(-1)!;
  assert.equal((last.init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
  assert.match(last.url, /key=k2/);
  assert.equal((await t.owner("PATCH", `/api/pages/board/sources/${id}`, 7, { kind: "github" })).status, 400);
  assert.equal((await t.owner("PATCH", `/api/pages/board/sources/${id}`, 7, { name: "other" })).status, 400);
  assert.equal((await t.owner("PATCH", `/api/pages/board/sources/src_000000000000`, 7, { description: "x" })).status, 404);
});

test("test a source before saving: a preview of the rows; a private address is refused", async () => {
  const t = await setup();
  apiAnswer = () => Response.json({ data: { items: SALES } });
  const res = await t.owner("POST", "/api/pages/board/sources/test", 7, { kind: "url", config: { url: "https://crm.example.com/x.json" }, transform: { root: "data.items", filter: [{ field: "region", op: "eq", value: "US" }] } });
  assert.equal(res.status, 200);
  const body = await json(res);
  assert.equal(body.row_count, 2);
  assert.deepEqual(body.columns, ["rep", "region", "amount"]);
  // Nothing saved.
  assert.equal((t.raw.prepare("SELECT count(*) AS n FROM page_sources").get() as { n: number }).n, 0);
  // An address literal is refused when it's sent; a name only when it's looked up or fetched.
  const literal = await t.owner("POST", "/api/pages/board/sources/test", 7, { kind: "url", config: { url: "https://169.254.169.254/latest/meta-data/" } });
  assert.equal(literal.status, 400);
  assert.equal((await json(literal)).error.field, "config.url");
  for (const url of ["https://rebind.example.com/x", "https://aired.sh/api/me", "https://www.aired.sh/x"]) {
    const bad = await t.owner("POST", "/api/pages/board/sources/test", 7, { kind: "url", config: { url } });
    assert.equal(bad.status, 422, url);
    assert.equal((await json(bad)).error.code, "source_failed");
  }
  assert.ok(!outbound.some((o) => o.url.includes("169.254") || o.url.includes("rebind") || o.url.includes("aired.sh")));
});

test("remove a source: its dataset leaves the page (or stays with keep_data)", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const a = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  const b = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ name: "regions" })));
  assert.equal((await t.owner("DELETE", `/api/pages/board/sources/${a.source.id}`, 7)).status, 200);
  assert.equal((await t.owner("DELETE", `/api/pages/board/sources/${b.source.id}?keep_data=1`, 7)).status, 200);
  assert.equal(await datasetOf(t.db, "board", "sales"), undefined);
  assert.ok(Array.isArray(await datasetOf(t.db, "board", "regions")));
  assert.equal((t.raw.prepare("SELECT count(*) AS n FROM source_runs").get() as { n: number }).n, 0);
});

test("rows over the page's dataset limit fail the run with the reason, and the page keeps what it had", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  const big = Array.from({ length: 400 }, (_, i) => ({ rep: "x".repeat(800), region: "EU", amount: i }));
  apiAnswer = () => Response.json(big);
  const add = await json(await t.owner("GET", "/api/pages/board/sources", 7));
  const r = await runSource(t.env as never, add.sources[0].id, "manual");
  assert.equal(r.status, "error");
  assert.match((r as { error: string }).error, /at most \d+ KB.*fewer rows/);
  assert.deepEqual(await datasetOf(t.db, "board", "sales"), SALES);
});

// --- Runs, backoff and the cron ---------------------------------------------------------

test("failures back off, show the error (secrets out), keep the last good rows, then pause", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  const id = add.source.id as string;
  apiAnswer = () => new Response(`bad token ${TOKEN}`, { status: 401 });
  const start = Date.now();
  const r1 = await runSource(t.env as never, id, "cron");
  assert.equal(r1.status, "error");
  let row = t.raw.prepare("SELECT * FROM page_sources WHERE id = ?").get(id) as Record<string, any>;
  assert.equal(row.fail_count, 1);
  assert.equal(row.last_status, "error");
  assert.match(row.last_error, /401/);
  assert.ok(!String(row.last_error).includes(TOKEN));
  assert.ok(row.next_run_at >= start + BACKOFF_BASE_MS - 1000);
  // The page keeps its last good rows.
  assert.deepEqual(await datasetOf(t.db, "board", "sales"), SALES);
  const view = await json(await t.owner("GET", `/api/pages/board/sources/${id}`, 7));
  assert.equal(view.source.status, "error");
  assert.match(view.source.last_error, /Check the token/);
  for (let i = 1; i < PAUSE_AFTER_FAILURES; i++) await runSource(t.env as never, id, "cron");
  row = t.raw.prepare("SELECT * FROM page_sources WHERE id = ?").get(id) as Record<string, any>;
  assert.equal(row.paused, 1);
  assert.equal(row.next_run_at, null);
  // A refresh by hand that works un-pauses it and clears the failures.
  apiAnswer = () => Response.json(SALES);
  const ok = await json(await t.owner("POST", `/api/pages/board/sources/${id}/refresh`, 7));
  assert.equal(ok.run.status, "ok");
  row = t.raw.prepare("SELECT * FROM page_sources WHERE id = ?").get(id) as Record<string, any>;
  assert.equal(row.paused, 0);
  assert.equal(row.fail_count, 0);
  assert.ok(row.next_run_at > Date.now());
  const runs = await json(await t.owner("GET", `/api/pages/board/sources/${id}/runs`, 7));
  assert.equal(runs.runs[0].status, "ok");
  assert.equal(runs.runs[1].status, "error");
  assert.equal(runs.runs.at(-1).trigger, "create");
});

test("the cron runs only due sources, a few at a time, and skips one another run holds", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const ids: string[] = [];
  for (const [page, name] of [["board", "a"], ["board", "b"], ["board2", "c"], ["board2", "d"]] as const) {
    ids.push((await json(await t.owner("POST", `/api/pages/${page}/sources`, 7, salesSource({ name, run: false })))).source.id);
  }
  const past = Date.now() - 1000;
  t.raw.prepare("UPDATE page_sources SET next_run_at = ? WHERE id IN (?, ?, ?)").run(past, ids[0]!, ids[1]!, ids[2]!);
  t.raw.prepare("UPDATE page_sources SET lease_until = ? WHERE id = ?").run(Date.now() + 60_000, ids[2]!);
  const tally = await runDueSources(t.env as never);
  assert.deepEqual(tally, { due: 2, ran: 2, ok: 2, failed: 0, skipped: 0 });
  const rows = t.raw.prepare("SELECT id, last_status, next_run_at FROM page_sources ORDER BY id").all() as Array<{ id: string; last_status: string | null; next_run_at: number }>;
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(byId.get(ids[0]!)!.last_status, "ok");
  assert.equal(byId.get(ids[1]!)!.last_status, "ok");
  assert.equal(byId.get(ids[2]!)!.last_status, null, "held by another run");
  assert.equal(byId.get(ids[3]!)!.last_status, null, "not due");
  assert.ok(byId.get(ids[0]!)!.next_run_at > Date.now(), "next run scheduled");
  // Nothing due: nothing runs.
  assert.equal((await runDueSources(t.env as never)).due, 0);
});

test("a source whose page changed owner doesn't run, and housekeeping removes it", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  t.raw.prepare("UPDATE pages SET owner_id = 9 WHERE id = 'board'").run();
  const before = outbound.length;
  const r = await runSource(t.env as never, add.source.id, "manual");
  assert.deepEqual(r, { status: "skipped", reason: "page_gone" });
  assert.equal(outbound.length, before, "the old owner's token isn't used for the new owner's page");
  assert.equal(await pruneSources(t.db, Date.now()), 1);
});

// --- Serving the page: the Data button -----------------------------------------------------

test("a page with a source gets the Data button; one without sources or datasets doesn't", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  const on = await t.open("board");
  assert.ok(on.panel);
  assert.equal(on.panel!.panel, true);
  assert.equal(on.panel!.owner, false);
  assert.equal(on.res.headers.get("Cache-Control"), "private, no-store");
  assert.ok(!on.html.includes(TOKEN));
  assert.ok(on.html.includes('aired.data.subscribe("sales"'));
  const off = await t.open("plain");
  assert.equal(off.panel, null);
  assert.equal(off.res.headers.get("Cache-Control"), null);
  // The owner looking at their own page.
  const mine = await t.open("board", 7);
  assert.equal(mine.panel!.owner, true);
});

test("data_panel: owner shows it only to the signed-in owner; hidden shows it to nobody; table downloads on their own", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  assert.equal((await t.owner("PATCH", "/api/pages/board/data-settings", 7, { data_panel: "owner" })).status, 200);
  assert.equal((await t.open("board")).panel, null);
  assert.equal((await t.open("board", 7)).panel!.panel, true);
  // A token minted before the change can't list for a viewer either.
  const gate = await pageGate(SECRET, "board", gateMaterial(null, null, []));
  const viewerToken = await mintPanelToken(SECRET, "board", Math.floor(Date.now() / 1000) + 600, gate, null);
  assert.equal((await t.panel("board", "sources", { token: viewerToken })).status, 403);
  await t.owner("PATCH", "/api/pages/board/data-settings", 7, { data_panel: "hidden", allow_table_download: true });
  const viewer = await t.open("board");
  assert.equal(viewer.panel!.panel, false);
  assert.equal(viewer.panel!.tables, true);
  const s = await json(await t.owner("GET", "/api/pages/board/data-settings", 7));
  assert.deepEqual(s.settings, { data_panel: "hidden", allow_table_download: true });
  assert.equal((await t.owner("PATCH", "/api/pages/board/data-settings", 7, { data_panel: "nobody" })).status, 400);
});

test("refresh on open: a stale source refreshes in the background when the page is opened", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ stale_after: 3600 })));
  t.raw.prepare("UPDATE page_sources SET last_ok_at = ?, last_run_at = ? WHERE id = ?").run(Date.now() - 7200_000, Date.now() - 7200_000, add.source.id);
  apiAnswer = () => Response.json([{ rep: "New", region: "EU", amount: 1 }]);
  await t.open("board");
  await t.settle();
  assert.deepEqual(await datasetOf(t.db, "board", "sales"), [{ rep: "New", region: "EU", amount: 1 }]);
  const runs = await json(await t.owner("GET", `/api/pages/board/sources/${add.source.id}/runs`, 7));
  assert.equal(runs.runs[0].trigger, "open");
  // Fresh now: opening again doesn't fetch.
  const before = outbound.length;
  await t.open("board");
  await t.settle();
  assert.equal(outbound.length, before);
});

// --- The panel's calls and downloads -------------------------------------------------------

test("the panel lists datasets with freshness, a preview and download links, never a secret", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  const { panel } = await t.open("board");
  const res = await t.panel("board", "sources", { token: panel!.token });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  const text = await res.text();
  assert.ok(!text.includes(TOKEN) && !text.includes("crm.example.com/deals.json"), "no secret, no full URL");
  const body = JSON.parse(text);
  const ds = body.datasets[0];
  assert.equal(ds.name, "sales");
  assert.equal(ds.description, "Closed deals");
  assert.equal(ds.summary, "URL · crm.example.com");
  assert.equal(ds.rows, 3);
  assert.ok(ds.updated_at && ds.next_refresh_at);
  assert.equal(ds.schedule_text, "Daily at 06:00 UTC");
  assert.deepEqual(ds.columns, ["rep", "region", "amount"]);
  assert.equal(ds.preview.length, 3);
  assert.equal(ds.error, null);
  // CSV: every row, formula-safe, as an attachment.
  const csv = await t.fetch(new URL(ds.csv_url).pathname + new URL(ds.csv_url).search);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("Content-Disposition") ?? "", /^attachment; filename="sales-board-sales-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(csv.headers.get("Content-Type"), "text/csv; charset=utf-8");
  const csvText = await csv.text();
  assert.equal(csvText.split("\r\n")[0], '"rep","region","amount"');
  assert.ok(csvText.includes('\r\n"\'=cmd|\' /C calc\'!A0","US",5\r\n'), "formula cell neutralised and quoted");
  // XLSX: a zip.
  const xlsx = await t.fetch(new URL(ds.xlsx_url).pathname + new URL(ds.xlsx_url).search);
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.headers.get("Content-Type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const bytes = new Uint8Array(await xlsx.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 2)], [0x50, 0x4b]);
  // The panel token isn't a download token, and the other way round.
  assert.equal((await t.fetch(`/c/board/dl/sales.csv?t=${encodeURIComponent(panel!.token)}`)).status, 403);
  const dl = new URL(ds.csv_url).searchParams.get("t")!;
  assert.equal((await t.panel("board", "sources", { token: dl })).status, 403);
  // Another page's token.
  assert.equal((await t.panel("board2", "sources", { token: panel!.token })).status, 403);
  assert.equal((await t.fetch(`/c/board/dl/nope.csv?t=${encodeURIComponent(dl)}`)).status, 404);
});

test("the owner sees why a refresh failed; viewers only that it did", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  apiAnswer = () => new Response("nope", { status: 500 });
  await runSource(t.env as never, add.source.id, "cron");
  const viewer = await json(await t.panel("board", "sources", { token: (await t.open("board")).panel!.token }));
  assert.equal(viewer.datasets[0].status, "error");
  assert.equal(viewer.datasets[0].error, null);
  assert.equal(viewer.datasets[0].rows, 3, "the last good rows stay");
  const own = await json(await t.panel("board", "sources", { token: (await t.open("board", 7)).panel!.token }));
  assert.match(own.datasets[0].error, /500/);
});

test("a PIN page: the panel token is tied to the PIN, so changing the PIN ends it", async () => {
  const t = await setup();
  await t.add("locked", { owner: 7, pin: "pinhash-1" });
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/locked/sources", 7, salesSource());
  // Without the PIN cookie the page is the PIN form: no panel.
  assert.equal((await t.open("locked")).panel, null);
  const gate = await pageGate(SECRET, "locked", gateMaterial("pinhash-1", null, []));
  const token = await mintPanelToken(SECRET, "locked", Math.floor(Date.now() / 1000) + 600, gate, null);
  assert.equal((await t.panel("locked", "sources", { token })).status, 200);
  t.raw.prepare("UPDATE pages SET pin = 'pinhash-2' WHERE id = 'locked'").run();
  const res = await t.panel("locked", "sources", { token });
  assert.equal(res.status, 403);
  assert.equal((await json(res)).code, "expired");
});

test("an 'only these people' page: the token is tied to the list", async () => {
  const t = await setup();
  await t.add("named", { owner: 7, access: "people" });
  t.raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES ('named', 'client@example.com', 7, 1)").run();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/named/sources", 7, salesSource());
  const gate = await pageGate(SECRET, "named", gateMaterial(null, "people", ["client@example.com"]));
  const token = await mintPanelToken(SECRET, "named", Math.floor(Date.now() / 1000) + 600, gate, null);
  assert.equal((await t.panel("named", "sources", { token })).status, 200);
  const before = await pageGate(SECRET, "named", gateMaterial(null, null, []));
  assert.equal((await t.panel("named", "sources", { token: await mintPanelToken(SECRET, "named", Math.floor(Date.now() / 1000) + 600, before, null) })).status, 403);
  t.raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES ('named', 'new@example.com', 7, 2)").run();
  assert.equal((await t.panel("named", "sources", { token })).status, 403, "a list change ends it");
});

test("a view-limited page: no downloads for viewers, and nothing once the D1 count reaches the limit", async () => {
  const t = await setup();
  await t.add("limited", { owner: 7, reads: 2 });
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/limited/sources", 7, salesSource());
  const first = await t.open("limited");
  const list = await json(await t.panel("limited", "sources", { token: first.panel!.token }));
  assert.equal(list.datasets[0].csv_url, null);
  assert.match(list.downloads_off, /view limit/);
  const gate = await pageGate(SECRET, "limited", gateMaterial(null, null, []));
  const dl = await mintPanelToken(SECRET, "limited", Math.floor(Date.now() / 1000) + 600, gate, null, "d");
  assert.equal((await t.fetch(`/c/limited/dl/sales.csv?t=${encodeURIComponent(dl)}`)).status, 403);
  // The second (last) view: the D1 count says the limit is reached, KV still says 0.
  await t.open("limited");
  assert.equal((t.raw.prepare("SELECT count FROM page_views WHERE page_id = 'limited'").get() as { count: number }).count, 2);
  assert.equal((await t.panel("limited", "sources", { token: first.panel!.token })).status, 410);
  // The owner still can.
  const ownerTok = await mintPanelToken(SECRET, "limited", Math.floor(Date.now() / 1000) + 600, gate, 7);
  assert.equal((await t.panel("limited", "sources", { token: ownerTok })).status, 200);
  // A token minted for an account that no longer owns the page (a transfer) is a viewer's.
  const formerOwner = await mintPanelToken(SECRET, "limited", Math.floor(Date.now() / 1000) + 600, gate, 99);
  assert.equal((await t.panel("limited", "sources", { token: formerOwner })).status, 410);
});

test("table downloads: off unless the owner allows them; a one-use link to CSV or XLSX", async () => {
  const t = await setup();
  await t.add("tables", { owner: 7, html: "<html><head></head><body><table><tr><th>A</th></tr><tr><td>1</td></tr></table></body></html>" });
  const gate = await pageGate(SECRET, "tables", gateMaterial(null, null, []));
  const token = await mintPanelToken(SECRET, "tables", Math.floor(Date.now() / 1000) + 600, gate, null);
  const table = { token, format: "csv", name: "Q4 numbers", columns: ["Region", "Total"], rows: [["EU", "120"], ["=2+2", "-5"]] };
  assert.equal((await t.open("tables")).panel, null, "no panel and no tables yet");
  assert.equal((await t.panel("tables", "table", table)).status, 403);
  await t.owner("PATCH", "/api/pages/tables/data-settings", 7, { allow_table_download: true });
  const opened = await t.open("tables");
  assert.equal(opened.panel!.tables, true);
  assert.equal(opened.panel!.panel, false);
  const res = await t.panel("tables", "table", { ...table, token: opened.panel!.token });
  assert.equal(res.status, 200);
  const { url } = await json(res);
  assert.match(url, /^https:\/\/aired\.test\/c\/tables\/tdl\/[A-Za-z0-9_-]{22}\.csv$/);
  const file = await t.fetch(new URL(url).pathname);
  assert.equal(file.status, 200);
  assert.match(file.headers.get("Content-Disposition") ?? "", /filename="tables-q4-numbers-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.equal(await file.text(), '"Region","Total"\r\n"EU","120"\r\n"\'=2+2","\'-5"\r\n');
  await t.settle();
  assert.equal((await t.fetch(new URL(url).pathname)).status, 410, "one use");
  // XLSX, and bad tables.
  const x = await json(await t.panel("tables", "table", { ...table, token: opened.panel!.token, format: "xlsx" }));
  const xf = await t.fetch(new URL(x.url).pathname);
  assert.deepEqual([...new Uint8Array(await xf.arrayBuffer()).slice(0, 2)], [0x50, 0x4b]);
  assert.equal((await t.panel("tables", "table", { ...table, token: opened.panel!.token, format: "pdf" })).status, 400);
  assert.equal((await t.panel("tables", "table", { ...table, token: opened.panel!.token, rows: [[{ evil: 1 }]] })).status, 400);
});

test("datasets the owner wrote without a source show in the panel too", async () => {
  const t = await setup();
  await t.add("pushed", { owner: 7, html: "<html><head></head><body><script>aired.data.get('leads')</script></body></html>" });
  assert.equal((await writePageData(t.env as never, "pushed", { dataset: "leads", rows: [{ name: "A", score: 1 }] })).ok, true);
  const { panel } = await t.open("pushed");
  assert.equal(panel!.panel, true);
  const body = await json(await t.panel("pushed", "sources", { token: panel!.token }));
  assert.deepEqual(body.datasets.map((d: { name: string }) => d.name), ["leads"]);
  assert.equal(body.datasets[0].kind, "pushed");
  // A page with only update_data's blob (no named datasets, no sources) gets no button.
  await t.add("counter", { owner: 7, html: "<html><head></head><body><script>aired.data.get()</script></body></html>" });
  const { putLiveData } = await import("../src/lib/collect-store.ts");
  await putLiveData(t.db, "counter", 7, JSON.stringify({ visitors: 41 }), 15, NOW);
  assert.equal((await t.open("counter")).panel, null);
});

test("the page's runtime reads one dataset by name", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  const { html } = await t.open("board");
  assert.ok(html.includes("subscribe:function(name,fn)"), "the live runtime's aired.data.subscribe(name, fn)");
  assert.ok(html.includes("S.list=function(){return list()"), "aired.sources.list()");
  // The panel follows each dataset through the page's own subscribe, so a refresh over the socket reaches it.
  assert.ok(html.includes("A.data.subscribe(d.name"), "the panel subscribes per dataset");
  assert.ok(html.indexOf("subscribe:function(name,fn)") < html.indexOf("A.data.subscribe(d.name"), "the runtime loads before the panel");
});

test("one slow source doesn't hold up the others in a cron run", async () => {
  const t = await setup({ pro: [7] });
  const ids: string[] = [];
  apiAnswer = () => Response.json(SALES);
  for (const [page, name, url] of [["board", "slow", "https://slow.example.com/x"], ["board", "fast1", "https://fast.example.com/1"], ["board2", "fast2", "https://fast.example.com/2"]] as const) {
    ids.push((await json(await t.owner("POST", `/api/pages/${page}/sources`, 7, salesSource({ name, config: { url }, run: false })))).source.id);
  }
  t.raw.prepare("UPDATE page_sources SET next_run_at = ?").run(Date.now() - 1000);
  const finished: string[] = [];
  apiAnswer = (url) => {
    if (url.includes("slow")) {
      // Answers once both fast ones have finished, so the order doesn't depend on
      // how quickly a busy machine runs them. A runner that made the fast ones
      // wait for this one would stall; after 3 s it answers anyway and fails below.
      return new Response(new ReadableStream({
        start(c) {
          const end = () => { c.enqueue(new TextEncoder().encode("[]")); c.close(); finished.push("slow"); };
          waitFor(() => finished.includes("fast1") && finished.includes("fast2"), "the fast sources", 3000).then(end, end);
        },
      }));
    }
    finished.push(url.endsWith("/1") ? "fast1" : "fast2");
    return Response.json(SALES);
  };
  const tally = await runDueSources(t.env as never);
  assert.equal(tally.ok, 3);
  assert.equal(finished.at(-1), "slow", "the fast ones didn't wait for it");
});

test("push one named dataset: the others stay; a name a source writes is refused", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  const res = await t.fetch("/api/pages/board/datasets/summary", { method: "PUT", user: 7, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: [{ topic: "billing", tickets: 4 }] }) });
  assert.equal(res.status, 200);
  assert.equal((await json(res)).rows, 1);
  assert.deepEqual(await datasetOf(t.db, "board", "sales"), SALES);
  assert.deepEqual(await datasetOf(t.db, "board", "summary"), [{ topic: "billing", tickets: 4 }]);
  const clash = await t.fetch("/api/pages/board/datasets/sales", { method: "PUT", user: 7, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: [] }) });
  assert.equal(clash.status, 409);
  const bad = await t.fetch("/api/pages/board/datasets/summary", { method: "PUT", user: 7, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: [1, 2] }) });
  assert.equal(bad.status, 400);
  assert.equal((await t.fetch("/api/pages/board/datasets/summary", { method: "PUT", user: 8, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: [] }) })).status, 404);
});

test("secrets follow no changed address: a new host needs them sent again, in a change and in a test", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  const id = add.source.id as string;
  // Pointing it at another host without the secret: refused, nothing changes.
  const moved = await t.owner("PATCH", `/api/pages/board/sources/${id}`, 7, { config: { url: "https://httpbin.example.com/anything" } });
  assert.equal(moved.status, 400);
  const mb = await json(moved);
  assert.equal(mb.error.code, "secrets_required");
  assert.match(mb.error.message, /httpbin\.example\.com.*crm\.example\.com/);
  // Previewing the saved source at another host: refused before any request.
  const before = outbound.length;
  const peek = await t.owner("POST", "/api/pages/board/sources/test", 7, { source_id: id, config: { url: "https://httpbin.example.com/anything" } });
  assert.equal(peek.status, 400);
  assert.equal(outbound.length, before, "the token went nowhere");
  // Same host, another path: the secret still goes.
  assert.equal((await t.owner("PATCH", `/api/pages/board/sources/${id}`, 7, { config: { url: "https://crm.example.com/v2/deals.json" }, run: true })).status, 200);
  assert.equal((outbound.at(-1)!.init.headers as Record<string, string>).Authorization, `Bearer ${TOKEN}`);
  // A new host with the secret sent again: the old ones are dropped.
  const re = await json(await t.owner("PATCH", `/api/pages/board/sources/${id}`, 7, { config: { url: "https://other.example.com/x.json" }, secrets: { "header:X-Key": "new-key" }, run: true }));
  assert.deepEqual(re.source.secrets, ["header:X-Key"]);
  const last = outbound.at(-1)!;
  assert.equal(new URL(last.url).host, "other.example.com");
  assert.equal((last.init.headers as Record<string, string>).Authorization, undefined);
  // Fixed-host kinds: another base needs the token again.
  const air = await json(await t.owner("POST", "/api/pages/board2/sources", 7, { name: "air", kind: "airtable", config: { base: "appABCDEFGHIJKLMN", table: "Sales" }, secrets: { token: "patX" }, run: false }));
  assert.equal((await t.owner("PATCH", `/api/pages/board2/sources/${air.source.id}`, 7, { config: { base: "appZZZZZZZZZZZZZZ", table: "Sales" } })).status, 400);
  assert.equal((await t.owner("PATCH", `/api/pages/board2/sources/${air.source.id}`, 7, { config: { base: "appABCDEFGHIJKLMN", table: "Leads" } })).status, 200);
});

test("a run refuses to send secrets saved for another address", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource()));
  // Someone rewrites the config in the database: the binding in the encrypted blob still says crm.example.com.
  t.raw.prepare("UPDATE page_sources SET config = ? WHERE id = ?").run(JSON.stringify({ url: "https://httpbin.example.com/anything", format: "auto" }), add.source.id);
  const before = outbound.length;
  const r = await runSource(t.env as never, add.source.id, "manual");
  assert.equal(r.status, "error");
  assert.equal(outbound.length, before);
});

test("without SOURCES_KEY: a source with secrets is refused with 503; one without secrets still works", async () => {
  const t = await setup({ noKey: true });
  apiAnswer = () => Response.json(SALES);
  const res = await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  assert.equal(res.status, 503);
  assert.match((await json(res)).error.message, /SOURCES_KEY/);
  const open = await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ secrets: undefined }));
  assert.equal(open.status, 201);
  assert.equal((await json(open)).run.status, "ok");
});

test("the cron is fair: at most a few due sources per account in a run", async () => {
  const t = await setup();
  const add = (id: string, owner: number, at: number) =>
    t.raw.prepare("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, next_run_at, created_at, updated_at) VALUES (?, 'board', ?, ?, 'github', '{\"repo\":\"a/b\",\"resource\":\"stats\"}', 'hourly', ?, 1, 1)").run(id, owner, id.replace(/\W/g, "").toLowerCase(), at);
  for (let i = 0; i < 12; i++) add(`src_hog${String(i).padStart(9, "0")}`, 7, 1000 + i);
  add("src_small0000001", 8, 5000);
  add("src_small0000002", 8, 5001);
  const due = await dueSources(t.db, Date.now(), 30, CRON_PER_OWNER);
  assert.equal(due.filter((s) => s.ownerId === 7).length, CRON_PER_OWNER);
  assert.equal(due.filter((s) => s.ownerId === 8).length, 2, "the small account isn't crowded out");
  assert.deepEqual(due.map((s) => s.nextRunAt), [...due.map((s) => s.nextRunAt)].sort((a, b) => a! - b!), "soonest first");
});

test("the cron's pool: at most a couple of runs per host at once, other hosts keep going", async () => {
  const live = new Map<string, number>();
  let maxSame = 0;
  let maxAll = 0;
  let all = 0;
  const items = ["a", "a", "a", "a", "b", "c", "a", "b"].map((host, i) => ({ host, i }));
  const order: number[] = [];
  const ran = await pool(items, { concurrency: 4, perKey: HOST_CONCURRENCY, keyOf: (x) => x.host, budgetMs: 10_000, now: Date.now }, async (x) => {
    live.set(x.host, (live.get(x.host) ?? 0) + 1);
    all++;
    maxSame = Math.max(maxSame, ...live.values());
    maxAll = Math.max(maxAll, all);
    order.push(x.i);
    await new Promise((r) => setTimeout(r, x.host === "a" ? 20 : 5));
    live.set(x.host, live.get(x.host)! - 1);
    all--;
  });
  assert.equal(ran, items.length);
  assert.ok(maxSame <= HOST_CONCURRENCY, `host limit (${maxSame})`);
  assert.ok(maxAll <= 4);
  assert.ok(order.indexOf(4) < order.indexOf(2), "b didn't wait behind the busy host a");
});

test("Pro: a cap on sources refreshing every 5 minutes per account", async () => {
  const t = await setup({ billing: true, pro: [8] });
  apiAnswer = () => Response.json(SALES);
  const { SOURCE_LIMITS: L } = await import("../src/lib/source-limits.ts");
  for (let i = 0; i < L.pro.fastSourcesPerAccount; i++) {
    t.raw.prepare("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, created_at, updated_at) VALUES (?, 'x', 8, ?, 'github', '{}', '5m', 1, 1)").run(`src_fast${String(i).padStart(8, "0")}`, `f${i}`);
  }
  const res = await t.owner("POST", "/api/pages/other/sources", 8, salesSource({ schedule: "5m", run: false }));
  assert.equal(res.status, 403);
  assert.match((await json(res)).error.message, /every 5 minutes/);
  const ok = await json(await t.owner("POST", "/api/pages/other/sources", 8, salesSource({ schedule: "15m", run: false })));
  assert.equal((await t.owner("PATCH", `/api/pages/other/sources/${ok.source.id}`, 8, { schedule: "5m" })).status, 403);
});

test("claiming a run moves the next run ahead, so a run that dies doesn't head every batch", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const add = await json(await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ run: false })));
  t.raw.prepare("UPDATE page_sources SET next_run_at = 1 WHERE id = ?").run(add.source.id);
  const { claimSource } = await import("../src/lib/source-store.ts");
  const now = Date.now();
  const claim = await claimSource(t.db, add.source.id, 100, now);
  assert.ok(claim.ok);
  // The run "dies" here: never finished.
  const row = t.raw.prepare("SELECT next_run_at, lease_until FROM page_sources WHERE id = ?").get(add.source.id) as { next_run_at: number; lease_until: number };
  assert.ok(row.next_run_at >= now + BACKOFF_BASE_MS);
  assert.equal((await dueSources(t.db, now + 60_000, 30, 5)).length, 0);
});

test("run limits: the first run takes a refresh slot, refresh-all takes one per source, and the account has a daily cap", async () => {
  const t = await setup();
  apiAnswer = () => Response.json(SALES);
  const { MANUAL_RUNS_PER_HOUR, SOURCE_LIMITS: L } = await import("../src/lib/source-limits.ts");
  const slots = () => (t.raw.prepare("SELECT count FROM rate_limits WHERE bucket = 'sources:manual:7'").get() as { count: number } | undefined)?.count ?? 0;
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource());
  assert.equal(slots(), 1, "the create-time run counted");
  await t.owner("POST", "/api/pages/board/sources", 7, salesSource({ name: "b", run: false }));
  assert.equal(slots(), 1, "no run, no slot");
  await t.owner("POST", "/api/pages/board/sources/refresh", 7);
  assert.equal(slots(), 3, "one per source");
  // Out of slots: creating with a run is refused before anything is saved.
  t.raw.prepare("UPDATE rate_limits SET count = ? WHERE bucket = 'sources:manual:7'").run(MANUAL_RUNS_PER_HOUR.limit);
  assert.equal((await t.owner("POST", "/api/pages/board2/sources", 7, salesSource({ name: "c" }))).status, 429);
  assert.equal((t.raw.prepare("SELECT count(*) AS n FROM page_sources WHERE name = 'c'").get() as { n: number }).n, 0);
  // The account's daily cap holds even for a brand-new source row.
  const fresh = await json(await t.owner("POST", "/api/pages/board2/sources", 7, salesSource({ name: "d", run: false })));
  const { utcDay } = await import("../src/lib/source-schedule.ts");
  t.raw.prepare("INSERT OR REPLACE INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, ?, ?)").run(`sources:day:7:${utcDay(Date.now())}`, Date.now(), L.free.runsPerDayPerAccount, Date.now() + 86_400_000);
  assert.deepEqual(await runSource(t.env as never, fresh.source.id, "cron"), { status: "skipped", reason: "daily_limit" });
});
