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
 */

import { getEntitlements } from "./entitlements.ts";
import { siteOrigin, PRODUCTION_ORIGIN } from "./origin.ts";
import { log } from "./log.ts";
import { openSecrets, redact, SourcesKeyMissing, type Secrets, type SecretsEnv } from "./source-secrets.ts";
import { dohResolver, SourceFetchError, type Resolver } from "./source-net.ts";
import { fetchSource, missingSecret, secretBinding, sourceSummary, type KindConfig } from "./source-kinds.ts";
import { applyTransform, columnsOf, type Row, type Transform } from "./source-transform.ts";
import { backoffMs, nextRunAt } from "./source-schedule.ts";
import { claimSource, dueSources, finishRun, releaseSource, staleSources, type SourceRow } from "./source-store.ts";
import { CRON_BATCH, CRON_BUDGET_MS, CRON_CONCURRENCY, INPUT_MAX_ROWS, MAX_COLUMNS, OPEN_REFRESH_MAX, PAUSE_AFTER_FAILURES, sourceLimits, type SourcePlanLimits } from "./source-limits.ts";
import { PageDataError, writePageData, type PageDataEnv } from "./page-data-write.ts";

export type RunnerEnv = PageDataEnv & SecretsEnv & { SITE_ORIGIN?: string };

export type RunDeps = { fetcher?: typeof fetch; resolve?: Resolver; now?: () => number };

export type RunResult =
  | { status: "ok"; rows: number; bytes: number; durationMs: number; columns: string[]; note?: string; version: number }
  | { status: "error"; error: string; code: string; durationMs: number }
  | { status: "skipped"; reason: "busy" | "daily_limit" | "gone" | "page_gone" };

function ownHosts(env: { SITE_ORIGIN?: string }): string[] {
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

/** Fetch and transform, without storing anything: a run's work, and a test before saving. */
export async function fetchRows(
  env: { SITE_ORIGIN?: string },
  input: { kind: string; config: KindConfig; secrets: Secrets; transform: Transform | null },
  limits: SourcePlanLimits,
  deps: RunDeps = {},
): Promise<FetchedRows> {
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetcher ?? fetch;
  // A transform that filters or groups needs the whole answer for its counts and sums.
  const reduces = input.transform !== null && (input.transform.filter !== undefined || input.transform.group !== undefined);
  const fetched = await fetchSource(input.kind, input.config, input.secrets, {
    deadline: now() + limits.timeoutMs,
    maxBytes: limits.maxResponseBytes,
    bytesLeft: { n: limits.maxResponseBytes },
    ownHosts: ownHosts(env),
    resolve: deps.resolve ?? dohResolver(fetcher),
    fetcher,
    maxRows: reduces ? INPUT_MAX_ROWS : limits.maxRows,
  });
  const shaped = shape(applyTransform(fetched.data, input.transform), limits);
  const note = [fetched.note, shaped.note].filter(Boolean).join(" ");
  return { rows: shaped.rows, columns: shaped.columns, bytes: fetched.bytes, ...(note ? { note } : {}) };
}

function errorCode(err: unknown): string {
  if (err instanceof SourceFetchError) return err.code;
  if (err instanceof PageDataError) return err.code;
  return "failed";
}

/** A thrown error as the sentence the owner reads, with secrets taken out. */
export function runError(err: unknown, secrets: Secrets): string {
  let msg: string;
  if (err instanceof SourceFetchError || err instanceof PageDataError) msg = err.message;
  else if (err instanceof SyntaxError) msg = "The source's answer couldn't be read.";
  else msg = "The run failed.";
  if (err instanceof SourceFetchError && err.status === 401) msg += " Check the token: it may have expired or lack access.";
  if (err instanceof SourceFetchError && err.status === 403) msg += " The token doesn't have access to this, or the API's rate limit was reached.";
  if (err instanceof SourceFetchError && err.status === 404) msg += " Check the id, name or URL, and that the token can see it.";
  return redact(msg, secrets);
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
  const ent = await getEntitlements(env, owner.owner);
  const limits = sourceLimits(ent.plan);
  const claim = await claimSource(env.DB, sourceId, limits.refreshesPerDay, started);
  if (!claim.ok) return { status: "skipped", reason: claim.reason };
  const source = claim.source;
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
  try {
    const got = await fetchRows(env, { kind: source.kind, config: source.config, secrets, transform: source.transform }, limits, deps);
    const written = await writePageData(env, source.pageId, {
      dataset: source.name,
      rows: got.rows,
      meta: { description: source.description, kind: source.kind, summary: sourceSummary(source.kind, source.config), columns: got.columns, rowCount: got.rows.length, updatedAt: now() },
    });
    return finish(env, source, trigger, started, now, { rows: got.rows.length, bytes: got.bytes, columns: got.columns, version: written.version, ...(got.note ? { note: got.note } : {}) }, secrets);
  } catch (err) {
    return finish(env, source, trigger, started, now, { error: runError(err, secrets), code: errorCode(err) }, secrets);
  }
}

type Done = { rows: number; bytes: number; columns: string[]; version: number; note?: string } | { error: string; code: string };

async function finish(env: RunnerEnv, source: SourceRow, trigger: string, started: number, now: () => number, done: Done, secrets: Secrets): Promise<RunResult> {
  const durationMs = Math.max(0, now() - started);
  const ok = !("error" in done);
  const failCount = ok ? 0 : source.failCount + 1;
  const paused = !ok && failCount >= PAUSE_AFTER_FAILURES ? true : ok ? false : source.paused;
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

/** Run these at most `concurrency` at a time, starting none after `budgetMs`. */
async function pool<T>(items: T[], concurrency: number, budgetMs: number, now: () => number, work: (item: T) => Promise<void>): Promise<number> {
  const deadline = now() + budgetMs;
  let next = 0;
  let started = 0;
  const lane = async () => {
    while (next < items.length && now() < deadline) {
      const item = items[next++]!;
      started++;
      await work(item).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
  return started;
}

/** The cron's job: every due source, a few at a time. */
export async function runDueSources(env: RunnerEnv, deps: RunDeps = {}): Promise<{ due: number; ran: number; ok: number; failed: number; skipped: number }> {
  const now = deps.now ?? Date.now;
  const due = await dueSources(env.DB, now(), CRON_BATCH);
  const tally = { due: due.length, ran: 0, ok: 0, failed: 0, skipped: 0 };
  await pool(due, CRON_CONCURRENCY, CRON_BUDGET_MS, now, async (s) => {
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
      if (r.reason === "page_gone" || r.reason === "daily_limit") {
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
