import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

const { refreshShot, SHOT_MIN_GAP_MS } = await import("../src/lib/og-render.ts");
const { runDueShots } = await import("../src/lib/og-due.ts");

const page = { pin: null, reads: null, size: 100, permanent: true, expiresAt: null };

function fakeBucket(objects: Record<string, string> = {}) {
  return {
    async delete() {},
    async list() { return { objects: [], truncated: false }; },
    async get(key: string) { return key in objects ? { etag: "e-" + key, text: async () => objects[key] } : null; },
    async head(key: string) { return key in objects ? { etag: "e-" + key } : null; },
    async put() {},
  } as unknown as R2Bucket;
}

const row = (d: ReturnType<typeof fakeD1>, id: string) =>
  d.raw.prepare("SELECT html_etag, lqip, tried_at, due_at FROM page_shots WHERE id = ?").get(id) as
    { html_etag: string; lqip: string | null; tried_at: number; due_at: number | null } | undefined;

test("an update within a minute of the last render is put off, keeping the last try", async () => {
  const d = fakeD1();
  const now = 1_000_000_000;
  d.raw.prepare("INSERT INTO page_shots (id, html_etag, lqip, tried_at) VALUES ('p1', 'old', 'data:x', ?)").run(now - 10_000);
  await refreshShot({ DB: d.db, PAGES_BUCKET: fakeBucket() }, "p1", page, "<p>new</p>", "new", { replacing: true }, now);
  const r = row(d, "p1");
  assert.ok(r);
  assert.equal(r.html_etag, "new");
  assert.equal(r.lqip, null);
  assert.equal(r.tried_at, now - 10_000);
  assert.equal(r.due_at, now - 10_000 + SHOT_MIN_GAP_MS);

  // A second update in the same minute stays put off, same due time.
  await refreshShot({ DB: d.db, PAGES_BUCKET: fakeBucket() }, "p1", page, "<p>newer</p>", "newer", { replacing: true }, now + 5_000);
  assert.equal(row(d, "p1")?.due_at, now - 10_000 + SHOT_MIN_GAP_MS);
  assert.equal(row(d, "p1")?.html_etag, "newer");
});

test("an update a minute or more after the last render draws now", async () => {
  const d = fakeD1();
  const now = 1_000_000_000;
  d.raw.prepare("INSERT INTO page_shots (id, html_etag, lqip, tried_at) VALUES ('p2', 'old', 'data:x', ?)").run(now - SHOT_MIN_GAP_MS);
  await refreshShot({ DB: d.db, PAGES_BUCKET: fakeBucket() }, "p2", page, "<p>new</p>", "new", { replacing: true }, now);
  // No browser in tests, so nothing is drawn; the old row is gone and nothing waits.
  assert.equal(row(d, "p2"), undefined);
});

test("a first publish is never put off", async () => {
  const d = fakeD1();
  await refreshShot({ DB: d.db, PAGES_BUCKET: fakeBucket() }, "p3", page, "<p>x</p>", "e", { replacing: false });
  assert.equal(row(d, "p3"), undefined);
});

test("the cron takes due renders, clears due_at, and skips gone pages", async () => {
  const d = fakeD1();
  const now = 2_000_000_000;
  d.raw.prepare("INSERT INTO page_shots (id, html_etag, lqip, tried_at, due_at) VALUES ('due', 'e', NULL, ?, ?)").run(now - 70_000, now - 10_000);
  d.raw.prepare("INSERT INTO page_shots (id, html_etag, lqip, tried_at, due_at) VALUES ('gone', 'e', NULL, ?, ?)").run(now - 70_000, now - 10_000);
  d.raw.prepare("INSERT INTO page_shots (id, html_etag, lqip, tried_at, due_at) VALUES ('later', 'e', NULL, ?, ?)").run(now - 30_000, now + 30_000);
  const kv = { async get(k: string) { return k === "page:due" ? "{}" : null; } } as unknown as KVNamespace;
  const done = await runDueShots(
    { DB: d.db, PAGES_BUCKET: fakeBucket({ "pages/due/index.html": "<p>hi</p>" }), PAGES_KV: kv },
    () => page,
    now,
  );
  assert.deepEqual(done, []); // no browser in tests
  assert.equal(row(d, "due")?.due_at, null);
  assert.equal(row(d, "gone")?.due_at, null);
  assert.equal(row(d, "later")?.due_at, now + 30_000);
});

test("the card's expiry line says hours or minutes under a day, Expired only after", async () => {
  const { expiresInText } = await import("../src/routes/og.ts");
  assert.equal(expiresInText(6 * 86_400_000 + 5), "Expires in 6d");
  assert.equal(expiresInText(86_400_000), "Expires in 1d");
  assert.equal(expiresInText(23.5 * 3_600_000), "Expires in 23h");
  assert.equal(expiresInText(59 * 60_000), "Expires in 59m");
  assert.equal(expiresInText(10_000), "Expires in 1m");
  assert.equal(expiresInText(0), "Expired");
  assert.equal(expiresInText(-5), "Expired");
  assert.equal(expiresInText(NaN), "Expired");
});
