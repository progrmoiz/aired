/**
 * The one way server-side code puts a named dataset into a page: the seam
 * between the page data API and data sources (server-side fetching and
 * scheduled refresh, another branch). Data sources fetch, shape and
 * schedule; this file stores and pushes.
 *
 *   writePageData(env, pageId, { dataset, rows | json, meta })
 *
 * stores the dataset (D1 `page_datasets`, migration 0024) and pushes a
 * change signal to every open tab of the page through the page's Durable
 * Object (lib/page-room.ts), so `aired.data.subscribe(name, fn)` fires
 * within a second; tabs without a socket pick it up on their next poll.
 *
 * In the page:
 *   aired.data.get("sales")            → Promise<value | null>
 *   aired.data.subscribe("sales", fn)  → unsubscribe; fn(value, meta) now and on every write
 *   aired.data.get() / subscribe(fn)   the single blob from update_data, unchanged
 *
 * `value` is `rows` (an array) or `json` (any JSON value), whichever was
 * written. `meta` is small and free-form (where it came from, when it was
 * fetched, column names); the page gets it as the second argument. Every
 * viewer who can open the page can read its datasets.
 *
 * Rules the caller can rely on:
 * - Only pages with an owner take datasets ("not_found" otherwise, and for
 *   a page that is deleted or expired).
 * - `dataset` is 1-64 letters, digits, _ . - (DATASET_NAME). Writing the
 *   same name again replaces it and bumps its version.
 * - Size and count limits are the page owner's plan's (lib/db-limits.ts):
 *   "too_large" for one dataset, "limit" for too many datasets.
 * - A page takes DATASET_WRITES writes an hour (all its datasets together,
 *   durable in D1 rate_limits): "rate_limited" past it, so a data source in
 *   a loop can't hammer every open tab. Refused calls don't count.
 * - It never throws for a bad input or a full page; it throws only when D1
 *   itself fails, so the caller's retry logic sees real outages.
 * - The push is best effort: a Durable Object error is logged, not thrown,
 *   and the write still counts.
 */

import type { Env } from "../types.js";
import { getEntitlements } from "./entitlements.ts";
import { getPageRow, isLive } from "./pages-store.ts";
import { pushToRoom } from "./room-push.ts";
import { validateLiveData } from "./collect-validate.ts";
import { takeDurableSlot } from "./durable-limit.ts";
import { DATASET_WRITES } from "./db-limits.ts";

/** A dataset's name: what the page passes to aired.data.get(name). */
export const DATASET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

export type PageDataWrite = {
  /** The dataset's name (DATASET_NAME). */
  dataset: string;
  /** Table-shaped data: an array of rows (objects or arrays). Give this or `json`. */
  rows?: unknown[];
  /** Any JSON value. Give this or `rows`. */
  json?: unknown;
  /** Small free-form facts about the data (source, fetched_at, columns), at most META_MAX_BYTES of JSON. */
  meta?: Record<string, unknown>;
};

export type PageDataWriteResult =
  | { ok: true; dataset: string; version: number; size: number; updatedAt: number }
  | { ok: false; code: "invalid" | "too_large" | "limit" | "not_found" | "rate_limited"; error: string };

/** What writePageData needs from the Worker's env. */
export type PageDataEnv = Pick<Env, "DB" | "PAGES_KV" | "BILLING_ENABLED"> & { PAGE_ROOM?: DurableObjectNamespace };

/** Bytes of meta JSON one dataset may carry. */
export const META_MAX_BYTES = 2048;

const enc = new TextEncoder();

/** Store a dataset on a page and tell its open tabs. See the file comment. */
export async function writePageData(
  env: PageDataEnv,
  pageId: string,
  input: PageDataWrite,
  opts: { now?: number } = {},
): Promise<PageDataWriteResult> {
  const now = opts.now ?? Date.now();
  if (typeof input !== "object" || input === null) return { ok: false, code: "invalid", error: "Pass { dataset, rows | json, meta }." };
  if (typeof input.dataset !== "string" || !DATASET_NAME.test(input.dataset)) {
    return { ok: false, code: "invalid", error: "dataset must be 1 to 64 letters, digits or _ . -" };
  }
  const hasRows = input.rows !== undefined;
  const hasJson = input.json !== undefined;
  if (hasRows === hasJson) return { ok: false, code: "invalid", error: "Give rows or json, not both." };
  if (hasRows && !Array.isArray(input.rows)) return { ok: false, code: "invalid", error: "rows must be an array." };
  let metaJson: string | null = null;
  if (input.meta !== undefined && input.meta !== null) {
    if (typeof input.meta !== "object" || Array.isArray(input.meta)) return { ok: false, code: "invalid", error: "meta must be an object." };
    try {
      metaJson = JSON.stringify(input.meta);
    } catch {
      return { ok: false, code: "invalid", error: "meta can't be turned into JSON." };
    }
    if (enc.encode(metaJson).byteLength > META_MAX_BYTES) return { ok: false, code: "too_large", error: `meta can be at most ${META_MAX_BYTES} bytes of JSON.` };
  }

  const page = await getPageRow(env.DB, pageId);
  if (page === null || !isLive(page, now) || page.ownerId === null) return { ok: false, code: "not_found", error: "No live page with an owner has that id." };
  const limits = (await getEntitlements(env, page.ownerId)).db;
  const value = hasRows ? input.rows : input.json;
  const valid = validateLiveData(value, limits.datasetBytes);
  if (!valid.ok) {
    return valid.code === "too_large"
      ? { ok: false, code: "too_large", error: `One dataset can be at most ${Math.round(limits.datasetBytes / 1024)} KB of JSON on this page's plan.` }
      : { ok: false, code: "invalid", error: valid.error };
  }
  if (!(await takeDurableSlot(env.DB, `dataset:p:${pageId}`, DATASET_WRITES, now))) {
    return { ok: false, code: "rate_limited", error: `A page's datasets can change ${DATASET_WRITES.limit} times an hour. Try again later.` };
  }
  const rows = hasRows ? (input.rows as unknown[]).length : null;
  const row = await env.DB
    .prepare(
      `INSERT INTO page_datasets (page_id, name, owner_id, data, size, rows, meta, version, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?
       WHERE EXISTS (SELECT 1 FROM page_datasets WHERE page_id = ? AND name = ?)
          OR (SELECT COUNT(*) FROM page_datasets WHERE page_id = ?) < ?
       ON CONFLICT (page_id, name) DO UPDATE SET
         data = excluded.data, size = excluded.size, rows = excluded.rows, meta = excluded.meta,
         owner_id = excluded.owner_id, version = page_datasets.version + 1, updated_at = excluded.updated_at
       RETURNING version`,
    )
    .bind(pageId, input.dataset, page.ownerId, valid.json, valid.size, rows, metaJson, now, pageId, input.dataset, pageId, limits.datasets)
    .first<{ version: number }>();
  if (row === null) return { ok: false, code: "limit", error: `A page can hold ${limits.datasets} datasets on this plan. Delete one first.` };
  await pushToRoom(env, pageId, { t: "dataset", name: input.dataset, v: row.version });
  return { ok: true, dataset: input.dataset, version: row.version, size: valid.size, updatedAt: now };
}

export type DatasetSummary = { name: string; version: number; size: number; rows: number | null; meta: Record<string, unknown> | null; updatedAt: number };

type RawSummary = { name: string; version: number; size: number; rows: number | null; meta: string | null; updated_at: number };

function parseMeta(s: string | null): Record<string, unknown> | null {
  if (s === null) return null;
  try {
    const v: unknown = JSON.parse(s);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const toSummary = (r: RawSummary): DatasetSummary => ({ name: r.name, version: r.version, size: r.size, rows: r.rows, meta: parseMeta(r.meta), updatedAt: r.updated_at });

/** The page's datasets, newest first, without their data. */
export async function listPageDatasets(db: D1Database, pageId: string): Promise<DatasetSummary[]> {
  const { results } = await db
    .prepare("SELECT name, version, size, rows, meta, updated_at FROM page_datasets WHERE page_id = ? ORDER BY updated_at DESC, name")
    .bind(pageId)
    .all<RawSummary>();
  return (results ?? []).map(toSummary);
}

/** One dataset with its data, or null. */
export async function readPageDataset(db: D1Database, pageId: string, name: string): Promise<(DatasetSummary & { value: unknown }) | null> {
  if (!DATASET_NAME.test(name)) return null;
  const r = await db
    .prepare("SELECT name, version, size, rows, meta, updated_at, data FROM page_datasets WHERE page_id = ? AND name = ?")
    .bind(pageId, name)
    .first<RawSummary & { data: string }>();
  if (r === null) return null;
  let value: unknown = null;
  try {
    value = JSON.parse(r.data);
  } catch {
    value = null;
  }
  return { ...toSummary(r), value };
}

/** Just a dataset's version, for a polling tab: 0 when there's none. */
export async function datasetVersion(db: D1Database, pageId: string, name: string): Promise<number> {
  const r = await db.prepare("SELECT version FROM page_datasets WHERE page_id = ? AND name = ?").bind(pageId, name).first<{ version: number }>();
  return r?.version ?? 0;
}

/** Remove one dataset. True if it was there. Open tabs get null. */
export async function deletePageDataset(env: PageDataEnv, pageId: string, name: string): Promise<boolean> {
  if (!DATASET_NAME.test(name)) return false;
  const res = await env.DB.prepare("DELETE FROM page_datasets WHERE page_id = ? AND name = ? RETURNING version").bind(pageId, name).first<{ version: number }>();
  if (res === null) return false;
  // A version no dataset has: tabs refetch and get null.
  await pushToRoom(env, pageId, { t: "dataset", name, v: -(res.version + 1) });
  return true;
}
