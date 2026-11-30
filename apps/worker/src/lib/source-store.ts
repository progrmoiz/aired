/**
 * Data sources in D1 (migrations/0025_data_sources.sql): the sources, their
 * run history and each page's data settings.
 *
 * Runs claim a source with a lease (one UPDATE that also counts the day's
 * runs against the plan), so the cron, "refresh now" and a page opened
 * with stale data never run the same source twice at once, and a run that
 * dies just lets its lease run out.
 *
 * No runtime imports beyond the limits and schedule (both import-free), so
 * tests run the real SQL over node:sqlite.
 */

import { BACKOFF_BASE_MS, LEASE_MS, RUNS_KEPT } from "./source-limits.ts";
import { utcDay } from "./source-schedule.ts";
import type { KindConfig } from "./source-kinds.ts";
import type { Transform } from "./source-transform.ts";

export type SourceRow = {
  id: string;
  pageId: string;
  ownerId: number;
  name: string;
  description: string;
  kind: string;
  config: KindConfig;
  /** Ciphertext (lib/source-secrets.ts); never leaves the server. */
  secrets: string | null;
  transform: Transform | null;
  schedule: string;
  staleAfter: number | null;
  paused: boolean;
  nextRunAt: number | null;
  leaseUntil: number | null;
  lastRunAt: number | null;
  lastOkAt: number | null;
  lastStatus: "ok" | "error" | null;
  lastError: string | null;
  lastRows: number | null;
  lastBytes: number | null;
  lastDurationMs: number | null;
  columns: string[] | null;
  failCount: number;
  day: string;
  dayRuns: number;
  createdAt: number;
  updatedAt: number;
};

type DbRow = {
  id: string;
  page_id: string;
  owner_id: number;
  name: string;
  description: string;
  kind: string;
  config: string;
  secrets: string | null;
  transform: string | null;
  schedule: string;
  stale_after: number | null;
  paused: number;
  next_run_at: number | null;
  lease_until: number | null;
  last_run_at: number | null;
  last_ok_at: number | null;
  last_status: string | null;
  last_error: string | null;
  last_rows: number | null;
  last_bytes: number | null;
  last_duration_ms: number | null;
  columns: string | null;
  fail_count: number;
  day: string;
  day_runs: number;
  created_at: number;
  updated_at: number;
};

function parse<T>(s: string | null, fallback: T): T {
  if (s === null) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

function fromDb(r: DbRow): SourceRow {
  return {
    id: r.id,
    pageId: r.page_id,
    ownerId: r.owner_id,
    name: r.name,
    description: r.description,
    kind: r.kind,
    config: parse<KindConfig>(r.config, {}),
    secrets: r.secrets,
    transform: parse<Transform | null>(r.transform, null),
    schedule: r.schedule,
    staleAfter: r.stale_after,
    paused: r.paused === 1,
    nextRunAt: r.next_run_at,
    leaseUntil: r.lease_until,
    lastRunAt: r.last_run_at,
    lastOkAt: r.last_ok_at,
    lastStatus: r.last_status === "ok" || r.last_status === "error" ? r.last_status : null,
    lastError: r.last_error,
    lastRows: r.last_rows,
    lastBytes: r.last_bytes,
    lastDurationMs: r.last_duration_ms,
    columns: parse<string[] | null>(r.columns, null),
    failCount: r.fail_count,
    day: r.day,
    dayRuns: r.day_runs,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function newSourceId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return `src_${btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

export const SOURCE_ID = /^src_[A-Za-z0-9_-]{12}$/;

export async function listSources(db: D1Database, pageId: string): Promise<SourceRow[]> {
  const { results } = await db.prepare("SELECT * FROM page_sources WHERE page_id = ? ORDER BY created_at, id").bind(pageId).all<DbRow>();
  return results.map(fromDb);
}

export async function getSource(db: D1Database, pageId: string, id: string): Promise<SourceRow | null> {
  const r = await db.prepare("SELECT * FROM page_sources WHERE id = ? AND page_id = ?").bind(id, pageId).first<DbRow>();
  return r === null ? null : fromDb(r);
}

export async function getSourceById(db: D1Database, id: string): Promise<SourceRow | null> {
  const r = await db.prepare("SELECT * FROM page_sources WHERE id = ?").bind(id).first<DbRow>();
  return r === null ? null : fromDb(r);
}

export async function sourceCounts(db: D1Database, pageId: string, ownerId: number): Promise<{ page: number; account: number }> {
  const r = await db
    .prepare("SELECT (SELECT COUNT(*) FROM page_sources WHERE page_id = ?) AS page, (SELECT COUNT(*) FROM page_sources WHERE owner_id = ?) AS account")
    .bind(pageId, ownerId)
    .first<{ page: number; account: number }>();
  return { page: r?.page ?? 0, account: r?.account ?? 0 };
}

export type NewSource = {
  id: string;
  pageId: string;
  ownerId: number;
  name: string;
  description: string;
  kind: string;
  config: KindConfig;
  secrets: string | null;
  transform: Transform | null;
  schedule: string;
  staleAfter: number | null;
  nextRunAt: number | null;
};

/** Insert a source. False when the page already has one by that name. */
export async function insertSource(db: D1Database, s: NewSource, now: number): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO page_sources (id, page_id, owner_id, name, description, kind, config, secrets, transform, schedule, stale_after, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(s.id, s.pageId, s.ownerId, s.name, s.description, s.kind, JSON.stringify(s.config), s.secrets, s.transform === null ? null : JSON.stringify(s.transform), s.schedule, s.staleAfter, s.nextRunAt, now, now)
    .run();
  return r.meta.changes === 1;
}

export type SourceChange = Partial<Pick<NewSource, "description" | "config" | "secrets" | "transform" | "schedule" | "staleAfter" | "nextRunAt">> & { paused?: boolean; resetFailures?: boolean };

/** Change a source's settings. A new schedule or settings un-pause it. */
export async function updateSource(db: D1Database, pageId: string, id: string, change: SourceChange, now: number): Promise<SourceRow | null> {
  const sets: string[] = [];
  const args: unknown[] = [];
  const put = (col: string, v: unknown) => {
    sets.push(`${col} = ?`);
    args.push(v);
  };
  if (change.description !== undefined) put("description", change.description);
  if (change.config !== undefined) put("config", JSON.stringify(change.config));
  if (change.secrets !== undefined) put("secrets", change.secrets);
  if (change.transform !== undefined) put("transform", change.transform === null ? null : JSON.stringify(change.transform));
  if (change.schedule !== undefined) put("schedule", change.schedule);
  if (change.staleAfter !== undefined) put("stale_after", change.staleAfter);
  if (change.nextRunAt !== undefined) put("next_run_at", change.nextRunAt);
  if (change.paused !== undefined) put("paused", change.paused ? 1 : 0);
  if (change.resetFailures) put("fail_count", 0);
  put("updated_at", now);
  const r = await db
    .prepare(`UPDATE page_sources SET ${sets.join(", ")} WHERE id = ? AND page_id = ? RETURNING *`)
    .bind(...args, id, pageId)
    .first<DbRow>();
  return r === null ? null : fromDb(r);
}

export async function deleteSource(db: D1Database, pageId: string, id: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM page_sources WHERE id = ? AND page_id = ?").bind(id, pageId).run();
  await db.prepare("DELETE FROM source_runs WHERE source_id = ? AND page_id = ?").bind(id, pageId).run();
  return r.meta.changes > 0;
}

export type Claim = { ok: true; source: SourceRow } | { ok: false; reason: "busy" | "daily_limit" | "gone" };

/**
 * Take a source for a run: only when no other run holds it and the day's
 * runs are under `perDay`. Counts this run, and moves a scheduled source's
 * next run BACKOFF_BASE_MS ahead, so a run that never finishes (the isolate
 * died) backs off instead of heading every cron batch; finishing sets the
 * real next run. One statement, so two callers can't both win.
 */
export async function claimSource(db: D1Database, id: string, perDay: number, now: number): Promise<Claim> {
  const day = utcDay(now);
  const r = await db
    .prepare(
      `UPDATE page_sources SET lease_until = ?, day_runs = CASE WHEN day = ? THEN day_runs + 1 ELSE 1 END, day = ?,
         next_run_at = CASE WHEN next_run_at IS NULL THEN NULL ELSE ? END
       WHERE id = ? AND (lease_until IS NULL OR lease_until < ?) AND (day != ? OR day_runs < ?)
       RETURNING *`,
    )
    .bind(now + LEASE_MS, day, day, now + BACKOFF_BASE_MS, id, now, day, perDay)
    .first<DbRow>();
  if (r !== null) return { ok: true, source: fromDb(r) };
  const cur = await db.prepare("SELECT lease_until, day, day_runs FROM page_sources WHERE id = ?").bind(id).first<{ lease_until: number | null; day: string; day_runs: number }>();
  if (cur === null) return { ok: false, reason: "gone" };
  if (cur.lease_until !== null && cur.lease_until >= now) return { ok: false, reason: "busy" };
  return { ok: false, reason: "daily_limit" };
}

export type RunOutcome = {
  trigger: string;
  startedAt: number;
  durationMs: number;
  status: "ok" | "error";
  rows: number | null;
  bytes: number | null;
  error: string | null;
  columns: string[] | null;
  /** When the cron runs it next (null: not on its own). */
  nextRunAt: number | null;
  failCount: number;
  paused: boolean;
};

/** Record a finished run on its source (and let go of the lease) and in the history. */
export async function finishRun(db: D1Database, s: SourceRow, out: RunOutcome): Promise<void> {
  const ok = out.status === "ok";
  await db.batch([
    db
      .prepare(
        `UPDATE page_sources SET lease_until = NULL, last_run_at = ?, last_status = ?, last_error = ?, last_duration_ms = ?,
           last_ok_at = CASE WHEN ? THEN ? ELSE last_ok_at END,
           last_rows = CASE WHEN ? THEN ? ELSE last_rows END,
           last_bytes = CASE WHEN ? THEN ? ELSE last_bytes END,
           columns = CASE WHEN ? THEN ? ELSE columns END,
           fail_count = ?, paused = ?, next_run_at = ?
         WHERE id = ?`,
      )
      .bind(
        out.startedAt,
        out.status,
        out.error,
        out.durationMs,
        ok ? 1 : 0,
        out.startedAt + out.durationMs,
        ok ? 1 : 0,
        out.rows,
        ok ? 1 : 0,
        out.bytes,
        ok ? 1 : 0,
        out.columns === null ? null : JSON.stringify(out.columns),
        out.failCount,
        out.paused ? 1 : 0,
        out.nextRunAt,
        s.id,
      ),
    db
      .prepare("INSERT INTO source_runs (source_id, page_id, owner_id, trigger, started_at, duration_ms, status, rows, bytes, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(s.id, s.pageId, s.ownerId, out.trigger, out.startedAt, out.durationMs, out.status, out.rows, out.bytes, out.error),
    db
      .prepare(
        `DELETE FROM source_runs WHERE source_id = ? AND id <= (SELECT id FROM source_runs WHERE source_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
      )
      .bind(s.id, s.id, RUNS_KEPT),
  ]);
}

/** Let go of a lease without recording a run (the run was refused before it started). */
export async function releaseSource(db: D1Database, id: string): Promise<void> {
  await db.prepare("UPDATE page_sources SET lease_until = NULL WHERE id = ?").bind(id).run();
}

export type RunRow = { id: number; trigger: string; startedAt: number; durationMs: number; status: string; rows: number | null; bytes: number | null; error: string | null };

export async function listRuns(db: D1Database, sourceId: string, limit: number): Promise<RunRow[]> {
  const { results } = await db
    .prepare("SELECT id, trigger, started_at, duration_ms, status, rows, bytes, error FROM source_runs WHERE source_id = ? ORDER BY id DESC LIMIT ?")
    .bind(sourceId, limit)
    .all<{ id: number; trigger: string; started_at: number; duration_ms: number; status: string; rows: number | null; bytes: number | null; error: string | null }>();
  return results.map((r) => ({ id: r.id, trigger: r.trigger, startedAt: r.started_at, durationMs: r.duration_ms, status: r.status, rows: r.rows, bytes: r.bytes, error: r.error }));
}

/**
 * Sources the cron should run now, soonest first: not paused, not held by
 * a run, and at most `perOwner` of any one account, so a busy account
 * can't crowd out everyone else.
 */
/** Sources the cron runs now. Never a per-viewer one: those run only when their viewer looks (lib/viewer-sources.ts). */
export async function dueSources(db: D1Database, now: number, limit: number, perOwner: number): Promise<SourceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY owner_id ORDER BY next_run_at) AS owner_rank FROM page_sources
         WHERE next_run_at IS NOT NULL AND next_run_at <= ? AND paused = 0 AND (lease_until IS NULL OR lease_until < ?)
           AND COALESCE(json_extract(config, '$.per_viewer'), 0) != 1
       ) WHERE owner_rank <= ? ORDER BY next_run_at LIMIT ?`,
    )
    .bind(now, now, perOwner, limit)
    .all<DbRow>();
  return results.map(fromDb);
}

/** How many of an account's sources refresh every 5 minutes, leaving one out (the one being changed). */
export async function fastSourceCount(db: D1Database, ownerId: number, except: string | null): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM page_sources WHERE owner_id = ? AND schedule = '5m' AND id != ?").bind(ownerId, except ?? "").first<{ n: number }>();
  return r?.n ?? 0;
}

/** A page's sources whose last good run is older than their "refresh on open" setting. Per-viewer sources run for each viewer instead (lib/viewer-sources.ts). */
export async function staleSources(db: D1Database, pageId: string, now: number, limit: number): Promise<SourceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM page_sources WHERE page_id = ? AND stale_after IS NOT NULL AND paused = 0 AND (lease_until IS NULL OR lease_until < ?)
         AND COALESCE(json_extract(config, '$.per_viewer'), 0) != 1
         AND (last_ok_at IS NULL OR last_ok_at < ? - stale_after * 1000)
         AND (last_run_at IS NULL OR last_run_at < ? - 60000)
       ORDER BY last_ok_at LIMIT ?`,
    )
    .bind(pageId, now, now, now, limit)
    .all<DbRow>();
  return results.map(fromDb);
}

// --- Page settings -------------------------------------------------------------

export type DataPanel = "everyone" | "owner" | "hidden";
export const DATA_PANELS: readonly DataPanel[] = ["everyone", "owner", "hidden"];
export type DataSettings = { dataPanel: DataPanel; allowTables: boolean };
export const DEFAULT_DATA_SETTINGS: DataSettings = { dataPanel: "everyone", allowTables: false };

export async function getDataSettings(db: D1Database, pageId: string): Promise<DataSettings> {
  const r = await db.prepare("SELECT data_panel, allow_tables FROM page_data_settings WHERE page_id = ?").bind(pageId).first<{ data_panel: string; allow_tables: number }>();
  if (r === null) return { ...DEFAULT_DATA_SETTINGS };
  return { dataPanel: (DATA_PANELS as readonly string[]).includes(r.data_panel) ? (r.data_panel as DataPanel) : "everyone", allowTables: r.allow_tables === 1 };
}

export async function setDataSettings(db: D1Database, pageId: string, ownerId: number, change: Partial<DataSettings>, now: number): Promise<DataSettings> {
  const cur = await getDataSettings(db, pageId);
  const next = { ...cur, ...change };
  await db
    .prepare(
      `INSERT INTO page_data_settings (page_id, owner_id, data_panel, allow_tables, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (page_id) DO UPDATE SET owner_id = excluded.owner_id, data_panel = excluded.data_panel, allow_tables = excluded.allow_tables, updated_at = excluded.updated_at`,
    )
    .bind(pageId, ownerId, next.dataPanel, next.allowTables ? 1 : 0, now)
    .run();
  return next;
}

/**
 * What GET /p/:id needs, in one read: the settings, how many sources the
 * page has, and whether it holds any named datasets (lib/page-data-write.ts).
 */
export async function pageDataFlags(db: D1Database, pageId: string): Promise<DataSettings & { sources: number; hasData: boolean }> {
  const r = await db
    .prepare(
      `SELECT (SELECT data_panel FROM page_data_settings WHERE page_id = ?) AS data_panel,
              (SELECT allow_tables FROM page_data_settings WHERE page_id = ?) AS allow_tables,
              (SELECT COUNT(*) FROM page_sources WHERE page_id = ?) AS sources,
              EXISTS (SELECT 1 FROM page_datasets WHERE page_id = ?) AS has_data`,
    )
    .bind(pageId, pageId, pageId, pageId)
    .first<{ data_panel: string | null; allow_tables: number | null; sources: number; has_data: number | null }>();
  const panel = r?.data_panel && (DATA_PANELS as readonly string[]).includes(r.data_panel) ? (r.data_panel as DataPanel) : "everyone";
  return { dataPanel: panel, allowTables: r?.allow_tables === 1, sources: r?.sources ?? 0, hasData: r?.has_data === 1 };
}

// --- Cleanup ---------------------------------------------------------------------

/** A page is deleted: its sources, their history and its settings go. */
export async function deletePageSources(db: D1Database, pageId: string): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM page_sources WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM source_runs WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM page_data_settings WHERE page_id = ?").bind(pageId),
  ]);
}

/**
 * Hourly: sources (and settings) of pages that are gone, expired or now
 * have another owner (the old owner's secrets must not feed someone else's
 * page), and run history of sources that are gone.
 */
export async function pruneSources(db: D1Database, now: number, max = 500): Promise<number> {
  const stale = (table: string) => `SELECT x.${table === "page_sources" ? "id" : "page_id"} FROM ${table} x LEFT JOIN pages p ON p.id = x.page_id
     WHERE p.id IS NULL OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at <= ?) OR p.owner_id IS NULL OR p.owner_id != x.owner_id LIMIT ?`;
  const sources = await db.prepare(`DELETE FROM page_sources WHERE id IN (${stale("page_sources")})`).bind(now, max).run();
  await db.prepare(`DELETE FROM page_data_settings WHERE page_id IN (${stale("page_data_settings")})`).bind(now, max).run();
  await db.prepare("DELETE FROM source_runs WHERE source_id NOT IN (SELECT id FROM page_sources)").run();
  return sources.meta.changes;
}

/** The lease a run should give back by, for tests and the runner's own deadline. */
export const SOURCE_LEASE_MS = LEASE_MS;
