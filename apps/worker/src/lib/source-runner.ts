/**
 * Running a data source: claim it, fetch it with the owner's secrets on the
 * server (lib/source-kinds.ts, through the SSRF checks in
 * lib/source-net.ts), shape the rows (lib/source-transform.ts), store them
 * as the page's dataset and push them to open pages
 * (lib/page-data-write.ts), then record how it went.
 *
 * A failed run keeps the last good rows on the page, counts a failure and
 * waits before the next try (5 min, 10, 20 … at most a day); after
 * PAUSE_AFTER_FAILURES in a row the schedule pauses until a run succeeds
 * (a "refresh now", or saving new settings). The error the owner sees has
 * every secret taken out (lib/source-secrets.ts redact).
 *
 * The cron (index.ts) runs due sources a few at a time (CRON_CONCURRENCY),
 * each with its own deadline, so one slow source can't hold up the rest.
 *
 * An mcp source whose tool is no longer read-only (lib/source-mcp.ts
 * readOnlyVerdict, checked on every run) is paused at once: it doesn't
 * run again until the owner changes it or refreshes it by hand. One that
 * signs in with OAuth uses its owner's connection (lib/source-connections.ts),
 * whose tokens are taken out of errors like the source's own secrets.
 */

import { getEntitlements } from "./entitlements.ts";
import { siteOrigin, PRODUCTION_ORIGIN } from "./origin.ts";
import { log } from "./log.ts";
import { openSecrets, redact, SourcesKeyMissing, type Secrets, type SecretsEnv } from "./source-secrets.ts";
import { dohResolver, plainText, SourceFetchError, type Resolver } from "./source-net.ts";
import { fetchSource, missingSecret, secretBinding, sourceHost, sourceSummary, type KindConfig } from "./source-kinds.ts";
import { applyTransform, columnsOf, getPath, type Row, type Transform } from "./source-transform.ts";
import { backoffMs, nextRunAt, utcDay } from "./source-schedule.ts";
import { claimSource, dueSources, finishRun, releaseSource, staleSources, type SourceRow } from "./source-store.ts";
import { takeDurableSlot } from "./durable-limit.ts";
import { CRON_BATCH, CRON_BUDGET_MS, CRON_CONCURRENCY, CRON_PER_OWNER, HOST_CONCURRENCY, INPUT_MAX_ROWS, MAX_COLUMNS, OPEN_REFRESH_MAX, PAUSE_AFTER_FAILURES, sourceLimits, type SourcePlanLimits } from "./source-limits.ts";
import { writePageData, type PageDataEnv } from "./page-data-write.ts";
import { connectionAuth } from "./source-connections.ts";
import type { McpAuth } from "./source-mcp.ts";

/** writePageData refused the rows (too large, too many datasets, rate limited): the run fails with its reason. */
export class DatasetWriteError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DatasetWriteError";
    this.code = code;
  }
}

/** The facts the page gets with the rows (subscribe's second argument), kept under writePageData's 2 KB. */
export function datasetMeta(source: { description: string; kind: string; config: KindConfig }, columns: string[], rows: number, at: number): Record<string, unknown> {
  const meta: Record<string, unknown> = { source: source.kind, summary: sourceSummary(source.kind, source.config), description: source.description.slice(0, 200), rows, fetched_at: new Date(at).toISOString(), columns };
  while (JSON.stringify(meta).length > 1900 && (meta.columns as string[]).length > 0) meta.columns = (meta.columns as string[]).slice(0, Math.floor((meta.columns as string[]).length / 2));
  return meta;
}

export type RunnerEnv = PageDataEnv & SecretsEnv & { SITE_ORIGIN?: string };

export type RunDeps = { fetcher?: typeof fetch; resolve?: Resolver; now?: () => number };

export type RunResult =
  | { status: "ok"; rows: number; bytes: number; durationMs: number; columns: string[]; note?: string; version: number }
  | { status: "error"; error: string; code: string; durationMs: number }
  | { status: "skipped"; reason: "busy" | "daily_limit" | "gone" | "page_gone" | "per_viewer" };

export function ownHosts(env: { SITE_ORIGIN?: string }): string[] {
  const hosts = new Set<string>();
  for (const o of [siteOrigin(env), PRODUCTION_ORIGIN]) {
    try {
      hosts.add(new URL(o).hostname);
    } catch {
      // not a URL; nothing to add
    }
  }
  return [...hosts];
}

/** Rows cut to the plan's count and MAX_COLUMNS, with nested values kept as they are. */
function shape(rows: Row[], limits: SourcePlanLimits): { rows: Row[]; columns: string[]; note?: string } {
  const notes: string[] = [];
  let out = rows;
  if (out.length > limits.maxRows) {
    notes.push(`Kept the first ${limits.maxRows} of ${out.length} rows (the plan's limit).`);
    out = out.slice(0, limits.maxRows);
  }
  const columns = columnsOf(out);
  if (out.some((r) => Object.keys(r).length > MAX_COLUMNS)) {
    notes.push(`Kept the first ${MAX_COLUMNS} columns.`);
    const keep = new Set(columns);
    out = out.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k))));
  }
  return { rows: out, columns, ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
}

export type FetchedRows = { rows: Row[]; columns: string[]; bytes: number; note?: string };

/**
 * An mcp source's OAuth sign-in for a run or a test, or undefined for every
 * other source (and mcp ones with no auth or a saved token). Throws
 * SourceFetchError "reconnect" when the connection can't be used.
 */
export async function mcpAuthFor(
  env: { SITE_ORIGIN?: string; DB: D1Database } & SecretsEnv,
  ownerId: number,
  kind: string,
  config: KindConfig,
  limits: SourcePlanLimits,
  deps: RunDeps = {},
): Promise<(McpAuth & { values: () => string[] }) | undefined> {
  if (kind !== "mcp" || config.auth !== "oauth") return undefined;
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetcher ?? fetch;
  return connectionAuth(env, ownerId, config, { deadline: now() + limits.timeoutMs, maxBytes: 1024 * 1024, ownHosts: ownHosts(env), resolve: deps.resolve ?? dohResolver(fetcher), fetcher }, { now });
}

/** Fetch and transform, without storing anything: a run's work, and a test before saving. */
export async function fetchRows(
  env: { SITE_ORIGIN?: string },
  input: { kind: string; config: KindConfig; secrets: Secrets; transform: Transform | null; mcpAuth?: McpAuth },
  limits: SourcePlanLimits,
  deps: RunDeps = {},
): Promise<FetchedRows> {
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetcher ?? fetch;
  // A transform that filters or groups needs the whole answer for its counts and sums.
  const reduces = input.transform !== null && (input.transform.filter !== undefined || input.transform.group !== undefined);
  const readRows = reduces ? INPUT_MAX_ROWS : limits.maxRows;
  const fetched = await fetchSource(input.kind, input.config, input.secrets, {
    deadline: now() + limits.timeoutMs,
    maxBytes: limits.maxResponseBytes,
    bytesLeft: { n: limits.maxResponseBytes },
    ownHosts: ownHosts(env),
    resolve: deps.resolve ?? dohResolver(fetcher),
    fetcher,
    maxRows: readRows,
    ...(input.mcpAuth ? { mcpAuth: input.mcpAuth } : {}),
    rootSet: Boolean(input.transform?.root),
  });
  // A JSON answer's list is cut right after its root, before any row is
  // built, so a huge array can't fill the isolate's memory.
  let rows: unknown = input.transform?.root ? getPath(fetched.data, input.transform.root) : fetched.data;
  let cut: string | undefined;
  if (Array.isArray(rows) && rows.length > readRows) {
    cut = `Read the first ${readRows} of ${rows.length} rows.`;
    rows = rows.slice(0, readRows);
  }
  const rest = input.transform === null ? null : { ...input.transform, root: undefined };
  const shaped = shape(applyTransform(rows, rest), limits);
  const note = [fetched.note, cut, shaped.note].filter(Boolean).join(" ");
  return { rows: shaped.rows, columns: shaped.columns, bytes: fetched.bytes, ...(note ? { note } : {}) };
}

function errorCode(err: unknown): string {
  if (err instanceof SourceFetchError) return err.code;
  if (err instanceof DatasetWriteError) return err.code;
  return "failed";
}

/** A thrown error as the sentence the owner reads, with secrets taken out. */
export function runError(err: unknown, secrets: Secrets): string {
  let msg: string;
  if (err instanceof SourceFetchError || err instanceof DatasetWriteError) msg = err.message;
  else if (err instanceof SyntaxError) msg = "The source's answer couldn't be read.";
  else msg = "The run failed.";
  if (err instanceof SourceFetchError && err.status === 401 && err.code === "http_error") msg += " Check the token: it may have expired or lack access.";
  if (err instanceof SourceFetchError && err.status === 403) msg += " The token doesn't have access to this, or the API's rate limit was reached.";
  if (err instanceof SourceFetchError && err.status === 404) msg += " Check the id, name or URL, and that the token can see it.";
  // Errors can carry a remote server's words: no control characters reach a terminal or a page.
  return redact(plainText(msg), secrets);
}

/**
 * Run one source now. `trigger` says why: cron, manual, open or create.
 * Skipped (nothing recorded) when another run holds it, the day's runs are
 * used up, or its page is gone or changed owner.
 */
export async function runSource(env: RunnerEnv, sourceId: string, trigger: "cron" | "manual" | "open" | "create", deps: RunDeps = {}): Promise<RunResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const owner = await env.DB.prepare("SELECT s.owner_id AS owner, p.owner_id AS page_owner, p.deleted_at, p.expires_at FROM page_sources s LEFT JOIN pages p ON p.id = s.page_id WHERE s.id = ?")
    .bind(sourceId)
    .first<{ owner: number; page_owner: number | null; deleted_at: number | null; expires_at: number | null }>();
  if (owner === null) return { status: "skipped", reason: "gone" };
  if (owner.page_owner !== owner.owner || owner.deleted_at !== null || (owner.expires_at !== null && owner.expires_at <= started)) {
    return { status: "skipped", reason: "page_gone" };
  }
  // A per-viewer source never runs as its owner, on any trigger: each viewer's run uses their own token (lib/viewer-sources.ts).
  const perViewer = await env.DB.prepare("SELECT 1 AS y FROM page_sources WHERE id = ? AND kind = 'mcp' AND json_extract(config, '$.per_viewer') = 1").bind(sourceId).first<{ y: number }>();
  if (perViewer !== null) return { status: "skipped", reason: "per_viewer" };
  const ent = await getEntitlements(env, owner.owner);
  const limits = sourceLimits(ent.plan);
  const claim = await claimSource(env.DB, sourceId, limits.refreshesPerDay, started);
  if (!claim.ok) return { status: "skipped", reason: claim.reason };
  const source = claim.source;
  // The account's runs today, all sources together: removing and re-adding a source doesn't reset this.
  let underDaily = true;
  try {
    underDaily = await takeDurableSlot(env.DB, `sources:day:${owner.owner}:${utcDay(started)}`, { limit: limits.runsPerDayPerAccount, windowSeconds: 86_400 }, started);
  } catch {
    underDaily = true; // a D1 hiccup here shouldn't stop refreshes; the per-source count still holds
  }
  if (!underDaily) {
    await releaseSource(env.DB, source.id).catch(() => {});
    return { status: "skipped", reason: "daily_limit" };
  }
  let secrets: Secrets = {};
  try {
    const opened = await openSecrets(env, source.id, source.secrets);
    // Secrets saved for another address are never sent here.
    if (opened.bound !== null && opened.bound !== secretBinding(source.kind, source.config)) {
      return finish(env, source, trigger, started, now, { error: "The source's secrets were saved for another address. Save them again.", code: "secrets" }, {});
    }
    secrets = opened.secrets;
  } catch (err) {
    if (err instanceof SourcesKeyMissing) log("error", "sources_key_missing", { source: source.id });
    return finish(env, source, trigger, started, now, { error: err instanceof SourcesKeyMissing ? "This server can't read source secrets right now (its SOURCES_KEY isn't set)." : "The source's secrets couldn't be read. Save them again.", code: "secrets" }, {});
  }
  const missing = missingSecret(source.kind, source.config, secrets);
  if (missing !== null) return finish(env, source, trigger, started, now, { error: `The source needs its ${missing}.`, code: "secrets" }, secrets);
  let mcpAuth: (McpAuth & { values: () => string[] }) | undefined;
  // An OAuth connection's tokens are redacted like the source's own secrets.
  const hidden = (): Secrets => {
    if (mcpAuth === undefined) return secrets;
    const out: Secrets = { ...secrets };
    mcpAuth.values().forEach((v, i) => (out[`oauth:${i}`] = v));
    return out;
  };
  try {
    mcpAuth = await mcpAuthFor(env, source.ownerId, source.kind, source.config, limits, deps);
    const got = await fetchRows(env, { kind: source.kind, config: source.config, secrets, transform: source.transform, ...(mcpAuth ? { mcpAuth } : {}) }, limits, deps);
    // Stored and pushed to the page's open tabs over their socket (lib/page-data-write.ts).
    const written = await writePageData(env, source.pageId, { dataset: source.name, rows: got.rows, meta: datasetMeta(source, got.columns, got.rows.length, now()) });
    if (!written.ok) {
      const why = written.code === "too_large" ? `${written.error} Keep fewer rows or columns (a transform's fields and limit).` : written.error;
      throw new DatasetWriteError(written.code, why);
    }
    return finish(env, source, trigger, started, now, { rows: got.rows.length, bytes: got.bytes, columns: got.columns, version: written.version, ...(got.note ? { note: got.note } : {}) }, hidden());
  } catch (err) {
    const code = errorCode(err);
    // A tool that writes (or isn't there) is never tried again on its own.
    return finish(env, source, trigger, started, now, { error: runError(err, hidden()), code, ...(code === "not_read_only" ? { pause: true } : {}) }, hidden());
  }
}

type Done = { rows: number; bytes: number; columns: string[]; version: number; note?: string } | { error: string; code: string; pause?: boolean };

async function finish(env: RunnerEnv, source: SourceRow, trigger: string, started: number, now: () => number, done: Done, secrets: Secrets): Promise<RunResult> {
  const durationMs = Math.max(0, now() - started);
  const ok = !("error" in done);
  const failCount = ok ? 0 : source.failCount + 1;
  const paused = !ok && ((done as { pause?: boolean }).pause === true || failCount >= PAUSE_AFTER_FAILURES) ? true : ok ? false : source.paused;
  const scheduled = nextRunAt(source.schedule, now());
  const next = paused || scheduled === null ? null : ok ? scheduled : Math.max(scheduled, now() + backoffMs(failCount));
  try {
    await finishRun(env.DB, source, {
      trigger,
      startedAt: started,
      durationMs,
      status: ok ? "ok" : "error",
      rows: ok ? done.rows : null,
      bytes: ok ? done.bytes : null,
      error: ok ? (done.note ?? null) : done.error,
      columns: ok ? done.columns : null,
      nextRunAt: next,
      failCount,
      paused,
    });
  } catch (err) {
    await releaseSource(env.DB, source.id).catch(() => {});
    log("error", "source_run_record_failed", { source: source.id, err: redact(String(err), secrets) });
  }
  if (!ok) {
    log("warn", "source_run_failed", { source: source.id, page: source.pageId, kind: source.kind, trigger, code: done.code, error: done.error, failures: failCount, paused });
    return { status: "error", error: done.error, code: done.code, durationMs };
  }
  log("info", "source_run", { source: source.id, page: source.pageId, kind: source.kind, trigger, rows: done.rows, bytes: done.bytes, ms: durationMs });
  return { status: "ok", rows: done.rows, bytes: done.bytes, durationMs, columns: done.columns, version: done.version, ...(done.note ? { note: done.note } : {}) };
}

/**
 * Run these at most `concurrency` at a time and at most `perKey` with the
 * same key (a host) at a time, in order otherwise, starting none after
 * `budgetMs`. A host that's busy doesn't hold up items for other hosts.
 */
export async function pool<T>(
  items: T[],
  opts: { concurrency: number; perKey: number; keyOf: (item: T) => string; budgetMs: number; now: () => number },
  work: (item: T) => Promise<void>,
): Promise<number> {
  const deadline = opts.now() + opts.budgetMs;
  const waiting = [...items];
  const busy = new Map<string, number>();
  const running = new Set<Promise<void>>();
  let started = 0;
  for (;;) {
    while (running.size < opts.concurrency && opts.now() < deadline) {
      const i = waiting.findIndex((it) => (busy.get(opts.keyOf(it)) ?? 0) < opts.perKey);
      if (i < 0) break;
      const item = waiting.splice(i, 1)[0]!;
      const key = opts.keyOf(item);
      busy.set(key, (busy.get(key) ?? 0) + 1);
      started++;
      const p: Promise<void> = work(item)
        .catch(() => {})
        .finally(() => {
          busy.set(key, (busy.get(key) ?? 1) - 1);
          running.delete(p);
        });
      running.add(p);
    }
    if (running.size === 0) break;
    await Promise.race(running);
  }
  return started;
}

/** The cron's job: every due source, a few at a time. */
export async function runDueSources(env: RunnerEnv, deps: RunDeps = {}): Promise<{ due: number; ran: number; ok: number; failed: number; skipped: number }> {
  const now = deps.now ?? Date.now;
  const due = await dueSources(env.DB, now(), CRON_BATCH, CRON_PER_OWNER);
  const tally = { due: due.length, ran: 0, ok: 0, failed: 0, skipped: 0 };
  const poolOpts = { concurrency: CRON_CONCURRENCY, perKey: HOST_CONCURRENCY, keyOf: (s: SourceRow) => sourceHost(s.kind, s.config), budgetMs: CRON_BUDGET_MS, now };
  await pool(due, poolOpts, async (s) => {
    const r = await runSource(env, s.id, "cron", deps).catch((err): RunResult => {
      log("error", "source_run_crashed", { source: s.id, err: redact(String(err)) });
      return { status: "error", error: "crashed", code: "failed", durationMs: 0 };
    });
    tally.ran++;
    if (r.status === "ok") tally.ok++;
    else if (r.status === "error") tally.failed++;
    else {
      tally.skipped++;
      // A page that's gone or changed hands: stop scheduling it (housekeeping deletes it).
      if (r.reason === "page_gone" || r.reason === "daily_limit" || r.reason === "per_viewer") {
        const later = r.reason === "daily_limit" ? nextRunAt(s.schedule, Math.max(now(), Date.parse(new Date(now()).toISOString().slice(0, 10)) + 86_400_000)) : null;
        await env.DB.prepare("UPDATE page_sources SET next_run_at = ? WHERE id = ?").bind(later, s.id).run().catch(() => {});
      }
    }
  });
  return tally;
}

/** A page was opened: refresh its sources whose data is older than they allow (in the background). */
export async function refreshStaleOnOpen(env: RunnerEnv, pageId: string, deps: RunDeps = {}): Promise<number> {
  const now = deps.now ?? Date.now;
  const stale = await staleSources(env.DB, pageId, now(), OPEN_REFRESH_MAX);
  await Promise.all(stale.map((s) => runSource(env, s.id, "open", deps).catch(() => null)));
  return stale.length;
}
