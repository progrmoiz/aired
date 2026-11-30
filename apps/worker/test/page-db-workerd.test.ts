import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import "./helpers/worker-stubs.ts";

// The batched page-db writes (lib/db-store.ts writeRowBatched, deleteRowBatched,
// lib/durable-limit.ts durableSlotStatements) on Cloudflare's own D1 engine
// in workerd, not node:sqlite: every guarantee leans on changes() carrying
// from one statement to the next inside db.batch(). Local only: a fresh
// D1 in a temp folder, migrations applied by wrangler --local. Opt in:
//   AIRED_WORKERD_D1=1 node --experimental-strip-types --no-warnings --test test/page-db-workerd.test.ts

const ON = process.env.AIRED_WORKERD_D1 === "1";
const SECRET = "test-session-secret-0123456789abcdef";
const NOW = Date.now();

let dir = "";
let dispose: (() => Promise<void>) | null = null;
let DB: D1Database;

before(async () => {
  if (!ON) return;
  dir = mkdtempSync(join(tmpdir(), "aired-d1-"));
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const toml = join(dir, "wrangler.toml");
  writeFileSync(toml, `name = "aired-d1-check"\ncompatibility_date = "2025-01-01"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "aired-check"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\nmigrations_dir = ${JSON.stringify(migrations)}\n`);
  const state = join(dir, "state");
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state, "-c", toml], { stdio: "pipe", env: { ...process.env, CI: "1" } });
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: toml, persist: { path: join(state, "v3") } });
  DB = proxy.env.DB;
  dispose = proxy.dispose;
});

after(async () => {
  await dispose?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const { Hono } = await import("hono");
const { pageDb } = await import("../src/routes/page-db.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { parseRules } = await import("../src/lib/db-rules.ts");
const { setRules } = await import("../src/lib/db-store.ts");
const { mintDbToken } = await import("../src/lib/viewer-identity.ts");
const { pageGate } = await import("../src/lib/collect-token.ts");
const { DB_LIMITS } = await import("../src/lib/db-limits.ts");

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

/** Hold the first `n` batches until all have come: every racer has read before anyone writes. */
function raceBatches(inner: D1Database, n: number) {
  const waiting: Array<() => void> = [];
  return {
    prepare: (q: string) => inner.prepare(q),
    async batch(stmts: D1PreparedStatement[]) {
      if (waiting.length < n) await new Promise<void>((go) => { waiting.push(go); if (waiting.length === n) for (const w of waiting) w(); });
      return inner.batch(stmts);
    },
  } as unknown as D1Database;
}

let pages = 0;

/** A fresh owned page with these rules on the workerd D1, and a way to call its database as a viewer. */
async function page(rules: Record<string, unknown>) {
  const id = `wd${++pages}`;
  const kv = new Map<string, string>();
  const meta = {
    id, title: id, size: 10, tokenHash: await hashToken("tok_page_update_secret"), pin: null, reads: null, readCount: 0, permanent: true,
    createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId: 7, project: null,
  };
  await insertPageRow(DB, rowFromMetadata(meta as never, null, NOW));
  kv.set(`page:${id}`, serializeMetadata(meta as never));
  const parsed = parseRules(rules, 20);
  assert.ok(parsed.ok);
  await setRules(DB, id, 7, parsed.ok ? parsed.rules : {}, NOW);
  const env = { DB, PAGES_KV: fakeKv(kv), SESSION_SECRET: SECRET, SITE_ORIGIN: "https://aired.test" };
  const app = new Hono();
  app.route("/", pageDb);
  const gate = await pageGate(SECRET, id, null);
  const token = (v: string) => mintDbToken(SECRET, id, { id: v.repeat(22), kind: "anonymous", email: null, name: null }, Math.floor(NOW / 1000) + 3600, gate);
  const call = async (op: string, who: string, body: Record<string, unknown>, ip = "198.51.100.7") => {
    const res = await app.fetch(new Request(`https://aired.test/c/${id}/db/${op}`, {
      method: "POST", headers: { "Content-Type": "text/plain", Origin: "null", "CF-Connecting-IP": ip }, body: JSON.stringify({ token: await token(who), ...body }),
    }), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const counters = async () => {
    const info = (await DB.prepare("SELECT rows, bytes, version FROM page_db WHERE page_id = ?").bind(id).first<{ rows: number; bytes: number; version: number }>())!;
    const real = (await DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM page_db_rows WHERE page_id = ?").bind(id).first<{ n: number; b: number }>())!;
    return { rows: info.rows, bytes: info.bytes, version: info.version, realRows: real.n, realBytes: real.b };
  };
  const slots = async () => {
    const { results } = await DB.prepare("SELECT bucket, count FROM rate_limits WHERE bucket LIKE ?").bind(`db:%:${id}%`).all<{ bucket: string; count: number }>();
    return Object.fromEntries(results.map((r) => [r.bucket.split(":")[1]!, r.count]));
  };
  return { id, env, call, counters, slots };
}

test("workerd D1: add, set, update, get, list and delete, with the counters true", { skip: !ON && "set AIRED_WORKERD_D1=1" }, async () => {
  const p = await page({ tasks: { read: "viewer", write: "self" } });
  const added = await p.call("add", "A", { c: "tasks", data: { t: 1 } });
  assert.equal(added.status, 200);
  assert.equal(added.body.created, true);
  const id = added.body.row.id;
  assert.equal((await p.call("set", "A", { c: "tasks", id: "fixed", data: { t: 2 } })).body.created, true);
  assert.deepEqual((await p.call("set", "A", { c: "tasks", id, data: { t: 3 } })).body.row.data, { t: 3 });
  assert.deepEqual((await p.call("update", "A", { c: "tasks", id, data: { u: 1 } })).body.row.data, { t: 3, u: 1 });
  assert.deepEqual((await p.call("get", "A", { c: "tasks", id })).body.row.data, { t: 3, u: 1 });
  assert.equal((await p.call("list", "A", { c: "tasks" })).body.rows.length, 2);
  assert.equal((await p.call("delete", "A", { c: "tasks", id })).body.deleted, true);
  assert.equal((await p.call("delete", "A", { c: "tasks", id })).body.deleted, false);
  const c = await p.counters();
  assert.deepEqual([c.rows, c.bytes], [c.realRows, c.realBytes]);
  assert.deepEqual([c.rows, c.version], [1, 5], "one row left; the add, two sets, the update and the delete each bumped the version once");
  assert.deepEqual(await p.slots(), { v: 6, n: 6, p: 6 }, "six writes (the empty delete too), each took all three slots");
});

test("workerd D1: past the row quota, or a refused slot, writes no row and takes no later slot", { skip: !ON && "set AIRED_WORKERD_D1=1" }, async () => {
  const saved = { ...DB_LIMITS.free };
  try {
    DB_LIMITS.free.rowsPerViewer = 1;
    const p = await page({ tasks: { read: "viewer", write: "viewer" } });
    assert.equal((await p.call("add", "A", { c: "tasks", data: { n: 1 } })).status, 200);
    const over = await p.call("add", "A", { c: "tasks", data: { n: 2 } });
    assert.deepEqual([over.status, over.body.code], [409, "limit"]);
    let c = await p.counters();
    assert.deepEqual([c.rows, c.realRows, c.bytes], [1, 1, c.realBytes]);

    DB_LIMITS.free.rowsPerViewer = 100;
    DB_LIMITS.free.viewerWritesPerMinute = 3;
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await p.call("add", "A", { c: "tasks", data: { i } })).status);
    assert.deepEqual(codes, [200, 429, 429], "two slots were used above; the third write fills the minute");
    c = await p.counters();
    assert.deepEqual([c.rows, c.realRows], [2, 2], "no row from a refused slot");
    assert.deepEqual(await p.slots(), { v: 3, n: 3, p: 3 }, "a refused viewer slot takes no network or page slot");
  } finally {
    Object.assign(DB_LIMITS.free, saved);
  }
});

test("workerd D1: races fall back and give the right answers", { skip: !ON && "set AIRED_WORKERD_D1=1" }, async () => {
  const p = await page({ tasks: { read: "viewer", write: "self" } });
  // Two viewers create the same id at once.
  p.env.DB = raceBatches(DB, 2);
  const race = await Promise.all(["A", "B"].map((v) => p.call("set", v, { c: "tasks", id: "spot", data: { v } })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 403]);
  assert.equal(race.find((r) => r.status === 403)!.body.code, "not_yours");
  const winner = race.find((r) => r.status === 200)!.body.row.author.id as string;
  // The winner updates it twice at once: both land, the second merged onto the first.
  p.env.DB = raceBatches(DB, 2);
  const w = winner[0]!;
  const ups = await Promise.all([{ x: 1 }, { y: 2 }].map((data) => p.call("update", w, { c: "tasks", id: "spot", data })));
  assert.deepEqual(ups.map((r) => r.status), [200, 200]);
  p.env.DB = DB;
  assert.deepEqual((await p.call("get", w, { c: "tasks", id: "spot" })).body.row.data, { v: w, x: 1, y: 2 });
  // Quota race: one row left for A, two adds at once.
  const saved = { ...DB_LIMITS.free };
  try {
    DB_LIMITS.free.rowsPerViewer = 2;
    const q = await page({ tasks: { read: "viewer", write: "viewer" } });
    assert.equal((await q.call("add", "A", { c: "tasks", data: { n: 0 } })).status, 200);
    q.env.DB = raceBatches(DB, 2);
    const two = await Promise.all([1, 2].map((n) => q.call("add", "A", { c: "tasks", data: { n } })));
    assert.deepEqual(two.map((r) => r.status).sort(), [200, 409]);
    q.env.DB = DB;
    const c = await q.counters();
    assert.deepEqual([c.rows, c.realRows, c.bytes], [2, 2, c.realBytes]);
  } finally {
    Object.assign(DB_LIMITS.free, saved);
  }
  const c = await p.counters();
  assert.deepEqual([c.rows, c.bytes], [c.realRows, c.realBytes]);
});
