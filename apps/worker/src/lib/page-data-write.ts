/**
 * The one way server-side code puts a named dataset into a page: the seam
 * between the page data API (this branch) and data sources (server-side
 * fetching and scheduled refresh, another branch). Data sources fetch,
 * shape and schedule; this file stores and pushes.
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
 * fetched, column names); the page gets it as the second argument.
 *
 * Rules the caller can rely on:
 * - Only pages with an owner take datasets ("not_found" otherwise, and for
 *   a page that is deleted or expired).
 * - `dataset` is 1-64 letters, digits, _ . - (DATASET_NAME). Writing the
 *   same name again replaces it and bumps its version.
 * - Size and count limits are the page owner's plan's (lib/db-limits.ts):
 *   "too_large" for one dataset, "limit" for too many datasets.
 * - It never throws for a bad input or a full page; it throws only when D1
 *   itself fails, so the caller's retry logic sees real outages.
 * - The push is best effort: a Durable Object error is logged, not thrown,
 *   and the write still counts.
 */

import type { Env } from "../types.js";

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
  | { ok: false; code: "invalid" | "too_large" | "limit" | "not_found"; error: string };

/** What writePageData needs from the Worker's env. */
export type PageDataEnv = Pick<Env, "DB" | "PAGES_KV" | "BILLING_ENABLED"> & { PAGE_ROOM?: DurableObjectNamespace };

/** Bytes of meta JSON one dataset may carry. */
export const META_MAX_BYTES = 2048;

/**
 * Store a dataset on a page and tell its open tabs. See the file comment.
 * Stub: the real body lands with the page data API.
 */
export async function writePageData(
  _env: PageDataEnv,
  _pageId: string,
  _input: PageDataWrite,
  _opts: { now?: number } = {},
): Promise<PageDataWriteResult> {
  return { ok: false, code: "not_found", error: "Datasets aren't built yet." };
}

export type DatasetSummary = { name: string; version: number; size: number; rows: number | null; meta: Record<string, unknown> | null; updatedAt: number };

/** The page's datasets, newest first, without their data. */
export async function listPageDatasets(_db: D1Database, _pageId: string): Promise<DatasetSummary[]> {
  return [];
}

/** One dataset with its data, or null. */
export async function readPageDataset(_db: D1Database, _pageId: string, _name: string): Promise<(DatasetSummary & { value: unknown }) | null> {
  return null;
}

/** Remove one dataset. True if it was there. Open tabs get null. */
export async function deletePageDataset(_env: PageDataEnv, _pageId: string, _name: string): Promise<boolean> {
  return false;
}
