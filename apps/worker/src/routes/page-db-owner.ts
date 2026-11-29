import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements } from "../lib/entitlements.js";
import { pageFor } from "../lib/pages-service.ts";
import type { LoadedPage } from "../lib/page-write.ts";
import { canWrite, parseRules, pushAudience, readScope, ruleFor, rulesOut, validCollection, DOC_ID, type Rules } from "../lib/db-rules.ts";
import {
  OWNER_AUTHOR,
  clearRows,
  collectionSummaries,
  countRows,
  decodeRowCursor,
  deleteRow,
  encodeRowCursor,
  getDb,
  getRow,
  listRows,
  newDocId,
  setRules,
  writeRow,
  type DbRow,
} from "../lib/db-store.ts";
import { validateDocument } from "../lib/collect-validate.ts";
import { csvCell } from "../lib/collect-csv.ts";
import { DB_EXPORT_MAX, DB_LIST_MAX, DB_ROW_MAX_DEPTH } from "../lib/db-limits.ts";
import { deletePageDataset, listPageDatasets, readPageDataset } from "../lib/page-data-write.ts";
import { pushToRoom } from "../lib/room-push.ts";
import { viewerRow } from "./page-db.ts";

/**
 * The owner's side of aired.db and datasets, beside responses.ts:
 *
 *   GET    /api/pages/:id/db                 rules, usage, plan limits, collections, datasets
 *   GET    /api/pages/:id/db/rules           the rules
 *   PUT    /api/pages/:id/db/rules           { rules }: replace them ({} turns the database off)
 *   PATCH  /api/pages/:id/db/rules           { rules: { path: rule | null } }: change some
 *   GET    /api/pages/:id/db/rows            ?collection=&limit=&cursor=  rows, newest first
 *   POST   /api/pages/:id/db/rows            { collection, id?, data, merge? }: write a row as the owner
 *   DELETE /api/pages/:id/db/rows            { collection, id, author? }: delete one row
 *   GET    /api/pages/:id/db/export          ?collection=&format=csv|json
 *   DELETE /api/pages/:id/db                 { collection } or { all: true }: clear
 *   GET    /api/pages/:id/datasets           the datasets, without their data
 *   GET    /api/pages/:id/datasets/:name     one dataset with its data
 *   DELETE /api/pages/:id/datasets/:name
 *
 * Signed-in owner only (session, CLI sign-in, API key or OAuth); the
 * update token is not enough, as for responses: rows are what viewers
 * typed. Someone else's page answers like a missing one. The owner sees
 * every row, with its author's email when the author is known to the page,
 * except the contents of rows under a private rule (counts only).
 */
const pageDbOwner = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const AUTHOR = /^(?:owner|[A-Za-z0-9_-]{22})$/;

async function ownPage(c: Context<AppBindings>, route: string): Promise<LoadedPage | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to read or change a page's data.");
  const page = await pageFor(c, id, route);
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id) return apiError(c, 404, "not_found", "Page not found");
  return page;
}

async function readObject(c: Context<AppBindings>): Promise<Record<string, unknown> | Response> {
  try {
    const v: unknown = await c.req.json();
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    return apiError(c, 400, "invalid_json", "Invalid JSON body");
  }
  return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
}

/** A row as the owner sees it: who wrote it first and last, with their email when known; no contents if it's private. */
export function ownerRow(r: DbRow, hiddenByRule: boolean) {
  // A row written under a private rule stays private, whatever the rules say now.
  const hidden = hiddenByRule || r.private;
  return {
    collection: r.collection,
    id: r.id,
    data: hidden ? null : r.data,
    private: hidden,
    author: { id: r.author, kind: r.authorKind, name: r.authorName, email: r.authorEmail },
    editor: { id: r.editor.sub, kind: r.editor.kind, name: r.editor.name, email: r.editor.email },
    created_at: new Date(r.createdAt).toISOString(),
    updated_at: new Date(r.updatedAt).toISOString(),
  };
}

function limitsOut(l: Awaited<ReturnType<typeof getEntitlements>>["db"]) {
  return {
    rows: l.rows, row_bytes: l.rowBytes, stored_bytes: l.storedBytes, rules: l.rules,
    viewer_writes_per_minute: l.viewerWritesPerMinute, page_writes_per_minute: l.pageWritesPerMinute,
    connections: l.connections, datasets: l.datasets, dataset_bytes: l.datasetBytes,
  };
}

/** The page's rules as they are, or {} when it has none or changed hands. */
async function currentRules(c: Context<AppBindings>, page: LoadedPage): Promise<Rules> {
  const info = await getDb(c.env.DB, page.row.id);
  return info !== null && info.ownerId === page.row.ownerId ? info.rules : {};
}

pageDbOwner.get("/pages/:id/db", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_get");
  if (page instanceof Response) return page;
  const ownerId = page.row.ownerId!;
  const [info, collections, datasets, ent] = await Promise.all([
    getDb(c.env.DB, page.row.id),
    collectionSummaries(c.env.DB, page.row.id),
    listPageDatasets(c.env.DB, page.row.id),
    getEntitlements(c.env, ownerId),
  ]);
  const rules = info !== null && info.ownerId === ownerId ? info.rules : {};
  return c.json({
    id: page.row.id,
    url: `${siteOrigin(c.env)}/p/${page.row.id}`,
    title: page.row.title,
    on: Object.keys(rules).length > 0,
    rules: rulesOut(rules),
    usage: { rows: info?.rows ?? 0, bytes: info?.bytes ?? 0, version: info?.version ?? 0 },
    limits: limitsOut(ent.db),
    collections: collections.map((s) => {
      const r = ruleFor(rules, s.collection);
      return { collection: s.collection, rule: r?.key ?? null, private: r?.rule.private ?? false, rows: s.rows, bytes: s.bytes, updated_at: new Date(s.updatedAt).toISOString() };
    }),
    datasets: datasets.map((d) => ({ name: d.name, version: d.version, size: d.size, rows: d.rows, meta: d.meta, updated_at: new Date(d.updatedAt).toISOString() })),
  });
});

pageDbOwner.get("/pages/:id/db/rules", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_rules_get");
  if (page instanceof Response) return page;
  const rules = await currentRules(c, page);
  return c.json({ id: page.row.id, on: Object.keys(rules).length > 0, rules: rulesOut(rules) });
});

async function saveRules(c: Context<AppBindings>, page: LoadedPage, raw: unknown): Promise<Response> {
  const ent = await getEntitlements(c.env, page.row.ownerId!);
  const parsed = parseRules(raw, ent.db.rules);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: "rules" });
  const info = await setRules(c.env.DB, page.row.id, page.row.ownerId!, parsed.rules, Date.now());
  // Tabs refetch what they watch: a rule may now show them more or less.
  await pushToRoom(c.env, page.row.id, { t: "resync" });
  return c.json({ id: page.row.id, on: Object.keys(info.rules).length > 0, rules: rulesOut(info.rules) });
}

pageDbOwner.put("/pages/:id/db/rules", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_rules_put");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  if (!("rules" in body)) return apiError(c, 400, "invalid_input", 'Send { "rules": { ... } }. {} turns the database off.', { field: "rules" });
  return saveRules(c, page, body.rules);
});

pageDbOwner.patch("/pages/:id/db/rules", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_rules_patch");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const change = body.rules;
  if (typeof change !== "object" || change === null || Array.isArray(change)) {
    return apiError(c, 400, "invalid_input", 'Send { "rules": { "path": { "read": ..., "write": ... } } }; null removes a path.', { field: "rules" });
  }
  const merged: Record<string, unknown> = { ...rulesOut(await currentRules(c, page)) };
  for (const [k, v] of Object.entries(change as Record<string, unknown>)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  return saveRules(c, page, merged);
});

/** The collection named in the query or body, checked, with its rule (or an answer). */
async function ownerCollection(c: Context<AppBindings>, page: LoadedPage, collection: unknown) {
  if (!validCollection(collection)) return apiError(c, 400, "invalid_input", 'collection must be a name like "tasks" or "me/checklist".', { field: "collection" });
  const rules = await currentRules(c, page);
  return { collection, resolved: ruleFor(rules, collection) };
}

pageDbOwner.get("/pages/:id/db/rows", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_rows");
  if (page instanceof Response) return page;
  const target = await ownerCollection(c, page, c.req.query("collection"));
  if (target instanceof Response) return target;
  const limitRaw = Number(c.req.query("limit") ?? "50");
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 ? Math.min(limitRaw, DB_LIST_MAX) : 50;
  const cursorRaw = c.req.query("cursor");
  const before = cursorRaw === undefined ? null : decodeRowCursor(cursorRaw);
  if (cursorRaw !== undefined && before === null) return apiError(c, 400, "invalid_input", "Invalid cursor", { field: "cursor" });
  const hidden = target.resolved !== null && readScope(target.resolved, { kind: "owner" }) === "counts";
  const rows = await listRows(c.env.DB, page.row.id, target.collection, { author: null, where: [], orderBy: null, limit: limit + 1, before });
  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : rows;
  return c.json({
    id: page.row.id,
    collection: target.collection,
    rule: target.resolved ? { key: target.resolved.key, ...rulesOut({ [target.resolved.key]: target.resolved.rule })[target.resolved.key] } : null,
    private: hidden,
    total: await countRows(c.env.DB, page.row.id, target.collection),
    rows: shown.map((r) => ownerRow(r, hidden)),
    cursor: more ? encodeRowCursor(shown[shown.length - 1]!) : null,
  });
});

pageDbOwner.post("/pages/:id/db/rows", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_write");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const target = await ownerCollection(c, page, body.collection);
  if (target instanceof Response) return target;
  if (target.resolved === null) return apiError(c, 409, "no_rule", `No rule names "${target.collection}". Add one with PUT /api/pages/:id/db/rules first.`, { field: "collection" });
  const resolved = target.resolved;
  if (body.id !== undefined && (typeof body.id !== "string" || !DOC_ID.test(body.id))) return apiError(c, 400, "invalid_input", "id must be 1 to 64 letters, digits or _ . : -", { field: "id" });
  if (body.author !== undefined && (typeof body.author !== "string" || !AUTHOR.test(body.author))) return apiError(c, 400, "invalid_input", "author must be a viewer id from a row", { field: "author" });
  const merge = body.merge === true;
  if (merge && body.id === undefined) return apiError(c, 400, "invalid_input", "merge needs the id of the row to change", { field: "id" });
  const id = (body.id as string | undefined) ?? newDocId();
  const ent = await getEntitlements(c.env, page.row.ownerId!);
  const data = body.data;
  if (merge && (typeof data !== "object" || data === null || Array.isArray(data))) return apiError(c, 400, "invalid_input", "merge takes an object of fields", { field: "data" });
  // A private rule, or a row written under one, keeps contents from the
  // owner: a merge would hand them back. (A replace answers only what the owner sent.)
  if (merge) {
    const existing = await getRow(c.env.DB, page.row.id, target.collection, id, resolved.mine && typeof body.author === "string" ? body.author : "owner");
    if (readScope(resolved, { kind: "owner" }) === "counts" || existing?.private === true) {
      return apiError(c, 403, "forbidden", "That row is private: you can replace or delete it, not merge into it.", { field: "merge" });
    }
  }
  // Under me/, the owner writes into one viewer's rows (author), or their own.
  const author = resolved.mine && typeof body.author === "string" ? { ...OWNER_AUTHOR, sub: body.author } : OWNER_AUTHOR;
  const res = await writeRow(c.env.DB, {
    pageId: page.row.id, ownerId: page.row.ownerId!, collection: target.collection, id, author,
    mode: merge ? "merge" : "replace",
    prepare: (existing) => {
      const v = validateDocument(merge ? { ...((existing as Record<string, unknown>) ?? {}), ...(data as Record<string, unknown>) } : data, { maxBytes: ent.db.rowBytes, maxDepth: DB_ROW_MAX_DEPTH, fromViewer: false });
      return v.ok ? v : { ok: false, code: v.code, error: v.error };
    },
    check: () => canWrite(resolved, { kind: "owner" }, id, null),
    limits: { rows: ent.db.rows, storedBytes: ent.db.storedBytes },
    private: resolved.rule.private,
    now: Date.now(),
  });
  if (!res.ok) {
    const status = res.code === "limit" ? 409 : res.code === "not_found" ? 404 : res.code === "too_large" ? 413 : res.code === "forbidden" ? 403 : 400;
    return apiError(c, status, res.code === "invalid_record" ? "invalid_input" : res.code, res.error, { field: "data" });
  }
  const audience = pushAudience(resolved);
  if (audience !== "nobody") {
    await pushToRoom(c.env, page.row.id, { t: "db", c: target.collection, op: "put", id: res.row.id, row: viewerRow(res.row), v: res.version, audience: audience === "author" ? "author" : "all", author: res.row.author });
  }
  return c.json({ id: page.row.id, collection: target.collection, row: ownerRow(res.row, false), created: res.created });
});

pageDbOwner.delete("/pages/:id/db/rows", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_row_delete");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const target = await ownerCollection(c, page, body.collection);
  if (target instanceof Response) return target;
  if (typeof body.id !== "string" || !DOC_ID.test(body.id)) return apiError(c, 400, "invalid_input", "id is the row's id", { field: "id" });
  const author = typeof body.author === "string" && AUTHOR.test(body.author) ? body.author : "owner";
  const res = await deleteRow(c.env.DB, { pageId: page.row.id, collection: target.collection, id: body.id, author, check: () => ({ ok: true }), now: Date.now() });
  if (!res.ok) return apiError(c, 403, "forbidden", res.error);
  if (res.deleted && target.resolved !== null) {
    const audience = pushAudience(target.resolved);
    if (audience !== "nobody") await pushToRoom(c.env, page.row.id, { t: "db", c: target.collection, op: "del", id: body.id, v: res.version ?? 0, audience: audience === "author" ? "author" : "all", author });
  }
  return c.json({ id: page.row.id, collection: target.collection, deleted: res.deleted });
});

// JSON or CSV of one collection (or every collection, as JSON), a chunk at a time.
pageDbOwner.get("/pages/:id/db/export", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_export");
  if (page instanceof Response) return page;
  const format = c.req.query("format") === "csv" ? "csv" : "json";
  const collectionRaw = c.req.query("collection");
  if (collectionRaw === undefined && format === "csv") return apiError(c, 400, "invalid_input", "CSV is one collection at a time: add ?collection=", { field: "collection" });
  const rules = await currentRules(c, page);
  const collections = collectionRaw !== undefined
    ? (validCollection(collectionRaw) ? [collectionRaw] : null)
    : (await collectionSummaries(c.env.DB, page.row.id)).map((s) => s.collection);
  if (collections === null) return apiError(c, 400, "invalid_input", 'collection must be a name like "tasks" or "me/checklist".', { field: "collection" });
  const id = page.row.id;
  const all: DbRow[] = [];
  const hiddenOf = (col: string) => {
    const r = ruleFor(rules, col);
    return r !== null && readScope(r, { kind: "owner" }) === "counts";
  };
  for (const col of collections) {
    let before: { createdAt: number; storedId: string } | null = null;
    for (;;) {
      const rows = await listRows(c.env.DB, id, col, { author: null, where: [], orderBy: null, limit: 1000, before });
      all.push(...rows);
      if (rows.length < 1000 || all.length >= DB_EXPORT_MAX) break;
      before = decodeRowCursor(encodeRowCursor(rows[rows.length - 1]!));
    }
    if (all.length >= DB_EXPORT_MAX) break;
  }
  const rows = all.slice(0, DB_EXPORT_MAX).map((r) => ownerRow(r, hiddenOf(r.collection)));
  const day = new Date().toISOString().slice(0, 10);
  const name = `aired-${id}-${(collectionRaw ?? "data").replace(/[^A-Za-z0-9_-]/g, "-")}-${day}`;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (format === "json") {
    return new Response(JSON.stringify({ id, exported_at: new Date().toISOString(), rows }, null, 2), {
      headers: { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.json"` },
    });
  }
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.data && typeof r.data === "object" && !Array.isArray(r.data)) for (const k of Object.keys(r.data as object)) if (!seen.has(k)) { seen.add(k); fields.push(k); }
  }
  const fixed = ["id", "author", "author_kind", "author_name", "author_email", "editor", "editor_kind", "editor_name", "editor_email", "created_at", "updated_at"];
  const head = [...fixed, ...fields.map((f) => (fixed.includes(f) ? `data.${f}` : f))];
  const cell = (v: unknown) => csvCell(v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v));
  const lines = [head.map(cell).join(",")];
  for (const r of rows) {
    const d = (r.data && typeof r.data === "object" && !Array.isArray(r.data) ? r.data : {}) as Record<string, unknown>;
    lines.push([r.id, r.author.id, r.author.kind, r.author.name, r.author.email, r.editor.id, r.editor.kind, r.editor.name, r.editor.email, r.created_at, r.updated_at, ...fields.map((f) => d[f])].map(cell).join(","));
  }
  return new Response(lines.join("\r\n") + "\r\n", {
    headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.csv"` },
  });
});

pageDbOwner.delete("/pages/:id/db", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "db_clear");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  let collection: string | null;
  if (body.all === true) collection = null;
  else if (validCollection(body.collection)) collection = body.collection;
  else return apiError(c, 400, "invalid_input", 'Send { "collection": "tasks" } or { "all": true }', { field: "collection" });
  const deleted = await clearRows(c.env.DB, page.row.id, collection, Date.now());
  // Open tabs refetch what they watch.
  await pushToRoom(c.env, page.row.id, { t: "resync" });
  return c.json({ id: page.row.id, collection, deleted });
});

pageDbOwner.get("/pages/:id/datasets", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "datasets");
  if (page instanceof Response) return page;
  const list = await listPageDatasets(c.env.DB, page.row.id);
  return c.json({ id: page.row.id, datasets: list.map((d) => ({ name: d.name, version: d.version, size: d.size, rows: d.rows, meta: d.meta, updated_at: new Date(d.updatedAt).toISOString() })) });
});

pageDbOwner.get("/pages/:id/datasets/:name", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "dataset_get");
  if (page instanceof Response) return page;
  const ds = await readPageDataset(c.env.DB, page.row.id, c.req.param("name") ?? "");
  if (ds === null) return apiError(c, 404, "not_found", "No dataset with that name");
  return c.json({ id: page.row.id, name: ds.name, version: ds.version, size: ds.size, rows: ds.rows, meta: ds.meta, updated_at: new Date(ds.updatedAt).toISOString(), value: ds.value });
});

pageDbOwner.delete("/pages/:id/datasets/:name", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "dataset_delete");
  if (page instanceof Response) return page;
  const deleted = await deletePageDataset(c.env, page.row.id, c.req.param("name") ?? "");
  return c.json({ id: page.row.id, deleted });
});

export { pageDbOwner };
