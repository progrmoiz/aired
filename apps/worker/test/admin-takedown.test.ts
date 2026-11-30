import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setupApi } from "./helpers/api-app.ts";

/**
 * POST /api/admin/pages/:id/takedown: the operator removes a page they hold
 * no token for (an anonymous test page left from a deploy check, abuse),
 * behind the ADMIN_TOKEN gate, the way the owner's delete removes it.
 */
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { setLogSink } = await import("../src/lib/log.ts");

// Workers' crypto.subtle.timingSafeEqual (the admin gate's compare), which node lacks.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
if (subtle.timingSafeEqual === undefined) {
  const { timingSafeEqual } = await import("node:crypto");
  subtle.timingSafeEqual = (a, b) => a.byteLength === b.byteLength && timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

const ADMIN = "a".repeat(40);
type Json = Record<string, any>;

function setup() {
  const api = setupApi();
  const env = api.env as Record<string, any>;
  env.ADMIN_TOKEN = ADMIN;
  // A KV that can list (abuse reports are found by prefix).
  const kv = new Map<string, string>();
  env.PAGES_KV = {
    async get(k: string) { return kv.get(k) ?? null; },
    async put(k: string, v: string) { kv.set(k, v); },
    async delete(k: string) { kv.delete(k); },
    async list({ prefix = "" }: { prefix?: string } = {}) { return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" }; },
  };
  const r2 = new Map<string, string>();
  env.PAGES_BUCKET = {
    async put(k: string, v: string) { r2.set(k, String(v)); return { key: k, etag: "e1" }; },
    async get(k: string) { const v = r2.get(k); return v === undefined ? null : { text: async () => v, body: v, customMetadata: {} }; },
    async head(k: string) { return r2.has(k) ? { key: k, etag: "e1" } : null; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) r2.delete(k); },
    async list() { return { objects: [], truncated: false }; },
  };
  const add = async (id: string, ownerId: number | null, title = "x") => {
    const meta = {
      id, title, size: 10, tokenHash: await hashToken("at_update_secret_0123456789"), pin: null, reads: null, readCount: 0, permanent: false,
      createdAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), ownerId, project: null,
    };
    await insertPageRow(env.DB, rowFromMetadata(meta as never, null, Date.now()));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    r2.set(`pages/${id}/index.html`, "<title>x</title><p>left from a deploy check</p>");
  };
  const takedown = (id: string, body: unknown, token: string | null = ADMIN) =>
    api.call(`/api/admin/pages/${id}/takedown`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token === null ? {} : { "X-Admin-Token": token }) },
      body: JSON.stringify(body),
    });
  const row = (id: string) => api.raw.prepare("SELECT deleted_at FROM pages WHERE id = ?").get(id) as { deleted_at: number | null } | undefined;
  return { ...api, env, kv, r2, add, takedown, row };
}

/** Log lines written while `fn` runs. */
async function logged<T>(fn: () => Promise<T>): Promise<{ out: T; lines: Json[] }> {
  const lines: Json[] = [];
  const keep = (e: unknown) => { if (typeof e === "object" && e !== null) lines.push(e as Json); };
  const prev = setLogSink({ log: keep, warn: keep, error: keep });
  try {
    return { out: await fn(), lines };
  } finally {
    setLogSink(prev);
  }
}

test("takedown removes an anonymous page everywhere its owner's delete would, with the reason logged and kept", async () => {
  const s = setup();
  await s.add("MvfzRLwMqG", null);
  await s.add("keepThis01", null, "another page");
  s.kv.set("report:MvfzRLwMqG:2026-11-30T10:00:00.000Z", "{}");
  const { out: res, lines } = await logged(() => s.takedown("MvfzRLwMqG", { reason: "Leftover test page from a deploy check" }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as Json;
  assert.deepEqual([body.ok, body.id, body.owner_id, body.title, body.reports_cleared], [true, "MvfzRLwMqG", null, "x", 1]);

  // KV record, R2 file and reports gone; the D1 row marked deleted (so no token or owner can bring it back).
  assert.equal(s.kv.has("page:MvfzRLwMqG"), false);
  assert.equal(s.r2.has("pages/MvfzRLwMqG/index.html"), false);
  assert.equal(s.kv.has("report:MvfzRLwMqG:2026-11-30T10:00:00.000Z"), false);
  assert.ok(typeof s.row("MvfzRLwMqG")?.deleted_at === "number");
  // Another page is untouched.
  assert.ok(s.kv.has("page:keepThis01") && s.r2.has("pages/keepThis01/index.html") && s.row("keepThis01")?.deleted_at === null);

  // One audit log line, and a record kept under takedown:<id>.
  const line = lines.find((l) => l.event === "admin_page_takedown");
  assert.ok(line, JSON.stringify(lines));
  assert.deepEqual([line.id, line.reason, line.ownerId, line.title, line.reports], ["MvfzRLwMqG", "Leftover test page from a deploy check", null, "x", 1]);
  const record = JSON.parse(s.kv.get("takedown:MvfzRLwMqG")!) as Json;
  assert.equal(record.reason, "Leftover test page from a deploy check");

  // Done once: a second call finds no live page.
  assert.equal((await s.takedown("MvfzRLwMqG", { reason: "again" })).status, 404);
});

test("takedown works on an owned page too, and the page's public API answers that it's gone", async () => {
  const s = setup();
  await s.add("ownedPage1", 7, "Owned");
  const res = await s.takedown("ownedPage1", { reason: "abuse report: phishing" });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Json).owner_id, 7);
  const info = await s.call("/api/pages/ownedPage1");
  assert.equal(info.status, 404);
});

test("takedown is behind the admin token: without it, or with a wrong one, it's the same 404 as an unknown path and nothing changes", async () => {
  const s = setup();
  await s.add("MvfzRLwMqG", null);
  for (const token of [null, "b".repeat(40), ADMIN.slice(1)]) {
    const res = await s.takedown("MvfzRLwMqG", { reason: "test" }, token);
    assert.equal(res.status, 404, String(token));
  }
  // Turned off when the secret isn't set (or is too short to be one).
  for (const secret of [undefined, "short"]) {
    s.env.ADMIN_TOKEN = secret;
    assert.equal((await s.takedown("MvfzRLwMqG", { reason: "test" }, secret ?? ADMIN)).status, 404);
  }
  assert.ok(s.kv.has("page:MvfzRLwMqG") && s.r2.has("pages/MvfzRLwMqG/index.html") && s.row("MvfzRLwMqG")?.deleted_at === null);
});

test("takedown needs a reason and a page id, and says 404 for a page that isn't there", async () => {
  const s = setup();
  await s.add("MvfzRLwMqG", null);
  for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: 5 }, { reason: "x".repeat(501) }]) {
    assert.equal((await s.takedown("MvfzRLwMqG", body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await s.takedown("bad!id", { reason: "x" })).status, 400);
  assert.equal((await s.takedown("noSuchPage", { reason: "x" })).status, 404);
  assert.ok(s.kv.has("page:MvfzRLwMqG"), "nothing removed by the refused calls");
});

test("the takedown route runs after the admin gate and uses the owner's delete", () => {
  const src = readFileSync(new URL("../src/routes/admin.ts", import.meta.url), "utf8");
  assert.ok(src.indexOf('admin.use("*"') < src.indexOf('admin.post("/pages/:id/takedown"'));
  assert.match(src, /await deletePage\(c\.env, page,/);
});
