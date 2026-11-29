/**
 * STUB, until the "live page data" branch lands (claude/live-page-data-*).
 * That branch owns this file: collections with access rules, viewer
 * identity and Durable Object push. On merge, take its version and keep
 * the three functions this branch calls with these signatures:
 *
 *   writePageData(env, pageId, { dataset, rows | json, meta })   data sources' runs
 *   readPageDatasets(env, pageId)                                the Data panel and downloads
 *   removePageDataset(env, pageId, dataset)                      a source is removed
 *
 * Here they sit on the update_data storage (lib/collect-store.ts
 * page_data.data): the page's live data is a JSON object, and each named
 * dataset is one key of it holding its rows. Writing bumps data_version,
 * so open pages pick it up on their next poll (every
 * LIVE_DATA_POLL_SECONDS), and aired.data.get(name) / subscribe(name, fn)
 * (lib/collect-runtime.ts) read that key. The write is one statement
 * (json_set), so two sources finishing at once can't lose each other's
 * rows. The page's live-data size limit (the owner's plan) holds for the
 * whole object. Writing to a page whose update_data is not an object (a
 * list, a number) is refused rather than overwriting it. `meta` is kept by
 * the caller (page_sources) in this stub.
 */

import { getEntitlements, type EntitlementsEnv } from "./entitlements.ts";

export type PageDataEnv = EntitlementsEnv & { DB: D1Database };

export type DatasetMeta = {
  description?: string;
  kind?: string;
  summary?: string;
  columns?: string[];
  rowCount?: number;
  updatedAt?: number;
};

export type WritePageDataInput = { dataset: string; rows?: unknown[]; json?: unknown; meta?: DatasetMeta };

export class PageDataError extends Error {
  code: "too_large" | "not_object" | "no_page" | "invalid_name";
  constructor(code: PageDataError["code"], message: string) {
    super(message);
    this.name = "PageDataError";
    this.code = code;
  }
}

const DATASET = /^[a-z][a-z0-9_]{0,39}$/;

/** Store a named dataset on a page and push it to open pages. Returns the data's new version. */
export async function writePageData(env: PageDataEnv, pageId: string, input: WritePageDataInput): Promise<{ version: number; size: number }> {
  if (!DATASET.test(input.dataset)) throw new PageDataError("invalid_name", "A dataset name is a-z, 0-9 and _, starting with a letter.");
  const owner = await env.DB.prepare("SELECT owner_id FROM pages WHERE id = ? AND deleted_at IS NULL").bind(pageId).first<{ owner_id: number | null }>();
  if (owner === null || owner.owner_id === null) throw new PageDataError("no_page", "The page is gone or has no owner.");
  const limit = (await getEntitlements(env, owner.owner_id)).collect.liveDataBytes;
  const value = JSON.stringify(input.rows ?? input.json ?? null);
  const path = `$."${input.dataset}"`;
  const now = Date.now();
  const [, updated] = await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO page_data (page_id, owner_id, updated_at) VALUES (?, ?, ?)").bind(pageId, owner.owner_id, now),
    env.DB
      .prepare(
        `UPDATE page_data SET data = json_set(COALESCE(data, '{}'), ?, json(?)), data_size = length(json_set(COALESCE(data, '{}'), ?, json(?))),
           data_version = data_version + 1, updated_at = ?
         WHERE page_id = ? AND (data IS NULL OR json_type(data) = 'object') AND length(json_set(COALESCE(data, '{}'), ?, json(?))) <= ?
         RETURNING data_version, data_size`,
      )
      .bind(path, value, path, value, now, pageId, path, value, limit),
  ]);
  const row = ((updated as D1Result<{ data_version: number; data_size: number }> | undefined)?.results ?? [])[0];
  if (row) return { version: row.data_version, size: row.data_size };
  const cur = await env.DB.prepare("SELECT json_type(data) AS t FROM page_data WHERE page_id = ?").bind(pageId).first<{ t: string | null }>();
  if (cur !== null && cur.t !== null && cur.t !== "object") {
    throw new PageDataError("not_object", "This page's live data (update_data) isn't an object, so a named dataset can't be added to it.");
  }
  throw new PageDataError("too_large", `The page's data would be over its ${Math.round(limit / 1024)} KB limit. Keep fewer rows or columns (a transform's fields and limit).`);
}

/** Every dataset on a page: the keys of its live data that hold a list. */
export async function readPageDatasets(env: { DB: D1Database }, pageId: string): Promise<{ datasets: Map<string, unknown[]>; updatedAt: number | null; version: number }> {
  const row = await env.DB.prepare("SELECT data, data_version, updated_at FROM page_data WHERE page_id = ?").bind(pageId).first<{ data: string | null; data_version: number; updated_at: number }>();
  const datasets = new Map<string, unknown[]>();
  if (row === null || row.data === null) return { datasets, updatedAt: null, version: row?.data_version ?? 0 };
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.data);
  } catch {
    return { datasets, updatedAt: row.updated_at, version: row.data_version };
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    for (const [k, v] of Object.entries(parsed)) if (Array.isArray(v) && DATASET.test(k)) datasets.set(k, v);
  }
  return { datasets, updatedAt: row.updated_at, version: row.data_version };
}

/** Take a dataset off a page (its source was removed). Open pages see it go. */
export async function removePageDataset(env: { DB: D1Database }, pageId: string, dataset: string): Promise<void> {
  if (!DATASET.test(dataset)) return;
  await env.DB
    .prepare(
      `UPDATE page_data SET data = json_remove(data, ?), data_size = length(json_remove(data, ?)), data_version = data_version + 1, updated_at = ?
       WHERE page_id = ? AND json_type(data) = 'object' AND json_type(data, ?) IS NOT NULL`,
    )
    .bind(`$."${dataset}"`, `$."${dataset}"`, Date.now(), pageId, `$."${dataset}"`)
    .run();
}
