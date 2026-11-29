import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { billingEnabled, getEntitlements, upgradeUrl } from "../lib/entitlements.js";
import { pageFor } from "../lib/pages-service.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import type { LoadedPage } from "../lib/page-write.ts";
import { log } from "../lib/log.ts";
import {
  CELL_PREVIEW_CHARS,
  DESCRIPTION_MAX,
  CONFIG_MAX_BYTES,
  MANUAL_RUNS_PER_HOUR,
  SECRETS_MAX_BYTES,
  SOURCE_NAME,
  TEST_PREVIEW_ROWS,
  sourceLimits,
  type SourcePlanLimits,
} from "../lib/source-limits.ts";
import { bindingLabel, parseKind, secretBinding, SOURCE_KINDS, sourceSummary, missingSecret } from "../lib/source-kinds.ts";
import { parseTransform, type Row, type Transform } from "../lib/source-transform.ts";
import { describeSchedule, nextRunAt, parseSchedule, utcDay } from "../lib/source-schedule.ts";
import { decryptSecrets, encryptSecrets, openSecrets, redact, secretNames, sourcesKeySet, type Secrets } from "../lib/source-secrets.ts";
import {
  DATA_PANELS,
  deleteSource,
  getDataSettings,
  getSource,
  insertSource,
  listRuns,
  listSources,
  newSourceId,
  setDataSettings,
  SOURCE_ID,
  sourceCounts,
  fastSourceCount,
  updateSource,
  type DataPanel,
  type RunRow,
  type SourceRow,
} from "../lib/source-store.ts";
import { fetchRows, runError, runSource, type RunResult } from "../lib/source-runner.ts";
import { PageDataError, removePageDataset, writePageData } from "../lib/page-data-write.ts";
import { LIVE_DATA_PUSH_LIMIT } from "../lib/collect-limits.ts";

/**
 * Data sources, the owner's side (lib/source-*.ts):
 * - GET    /api/pages/:id/sources                 the page's sources, settings and plan limits
 * - POST   /api/pages/:id/sources                 add one (and run it, unless run: false)
 * - POST   /api/pages/:id/sources/test            fetch and transform without saving: a preview
 * - POST   /api/pages/:id/sources/refresh         refresh every source now
 * - GET    /api/pages/:id/sources/:sid            one source
 * - PATCH  /api/pages/:id/sources/:sid            change it (secrets: omitted kept, null removed)
 * - DELETE /api/pages/:id/sources/:sid            remove it and its dataset
 * - POST   /api/pages/:id/sources/:sid/refresh    refresh it now
 * - GET    /api/pages/:id/sources/:sid/runs       its run history, newest first
 * - PUT    /api/pages/:id/datasets/:name          { rows }: push one named dataset (what a
 *                                                 scheduled agent makes), leaving the others
 * - GET    /api/pages/:id/data-settings           the Data panel and table downloads
 * - PATCH  /api/pages/:id/data-settings           { data_panel, allow_table_download }
 *
 * Signed-in owner only (session, CLI sign-in, API key or OAuth); an update
 * token isn't enough, since sources hold the owner's tokens. Secrets go
 * in and never come out: answers name which secrets are set, not their
 * values, and run errors have them taken out.
 */
const sources = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STALE_MAX = 30 * 86_400;

type C = Context<AppBindings>;

async function ownPage(c: C, route: string): Promise<LoadedPage | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to manage a page's data sources.");
  const page = await pageFor(c, id, route);
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id) return apiError(c, 404, "not_found", "Page not found");
  return page;
}

async function ownSource(c: C, page: LoadedPage): Promise<SourceRow | Response> {
  const sid = c.req.param("sid") ?? "";
  if (!SOURCE_ID.test(sid)) return apiError(c, 404, "not_found", "Source not found");
  const s = await getSource(c.env.DB, page.row.id, sid);
  return s ?? apiError(c, 404, "not_found", "Source not found");
}

async function readObject(c: C): Promise<Record<string, unknown> | Response> {
  try {
    const v: unknown = await c.req.json();
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    return apiError(c, 400, "invalid_json", "Invalid JSON body");
  }
  return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
}

function planRefusal(c: C, plan: string, message: string): Response {
  if (plan === "free" && billingEnabled(c.env)) return apiError(c, 402, "plan_limit", message, { limit: "data_sources", upgrade_url: upgradeUrl(siteOrigin(c.env), "sources") });
  return apiError(c, 403, "plan_limit", message, { limit: "data_sources" });
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function statusOf(s: SourceRow, now: number): "ok" | "error" | "never" | "running" | "paused" {
  if (s.leaseUntil !== null && s.leaseUntil >= now) return "running";
  if (s.paused) return "paused";
  if (s.lastStatus === null) return "never";
  return s.lastStatus;
}

/** A source as the API shows it: everything but the secrets' values. */
export async function sourceView(c: C, s: SourceRow, now = Date.now()) {
  let names: string[] = [];
  try {
    names = secretNames(await decryptSecrets(c.env, s.id, s.secrets));
  } catch {
    names = [];
  }
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    kind: s.kind,
    summary: sourceSummary(s.kind, s.config),
    config: s.config,
    secrets: names,
    transform: s.transform,
    schedule: s.schedule,
    schedule_text: describeSchedule(s.schedule),
    stale_after: s.staleAfter,
    status: statusOf(s, now),
    paused: s.paused,
    last_run_at: iso(s.lastRunAt),
    last_ok_at: iso(s.lastOkAt),
    last_error: s.lastStatus === "error" ? s.lastError : null,
    note: s.lastStatus === "ok" ? s.lastError : null,
    rows: s.lastRows,
    bytes: s.lastBytes,
    duration_ms: s.lastDurationMs,
    columns: s.columns ?? [],
    fail_count: s.failCount,
    next_run_at: iso(s.nextRunAt),
    runs_today: s.day === utcDay(now) ? s.dayRuns : 0,
    created_at: iso(s.createdAt),
    updated_at: iso(s.updatedAt),
  };
}

function runView(r: RunRow) {
  return { id: r.id, trigger: r.trigger, started_at: new Date(r.startedAt).toISOString(), duration_ms: r.durationMs, status: r.status, rows: r.rows, bytes: r.bytes, error: r.status === "error" ? r.error : null, note: r.status === "ok" ? r.error : null };
}

function resultView(r: RunResult) {
  if (r.status === "ok") return { status: "ok" as const, rows: r.rows, bytes: r.bytes, duration_ms: r.durationMs, columns: r.columns, ...(r.note ? { note: r.note } : {}) };
  if (r.status === "error") return { status: "error" as const, error: r.error, code: r.code, duration_ms: r.durationMs };
  return { status: "skipped" as const, reason: r.reason };
}

function limitsView(l: SourcePlanLimits, plan: string) {
  return {
    plan,
    sources_per_page: l.sourcesPerPage,
    sources_per_account: l.sourcesPerAccount,
    schedules: l.schedules,
    refreshes_per_day: l.refreshesPerDay,
    max_rows: l.maxRows,
    max_response_bytes: l.maxResponseBytes,
    timeout_ms: l.timeoutMs,
    min_stale_after: l.minStaleAfter,
    fast_sources_per_account: l.fastSourcesPerAccount,
    runs_per_day_per_account: l.runsPerDayPerAccount,
  };
}

function settingsView(s: { dataPanel: DataPanel; allowTables: boolean }) {
  return { data_panel: s.dataPanel, allow_table_download: s.allowTables };
}

type Parsed = {
  description?: string;
  config?: Record<string, unknown>;
  secrets?: Secrets;
  transform?: Transform | null;
  schedule?: string;
  staleAfter?: number | null;
};

/** The fields a create or a change sends, checked; secrets merged onto `current` (a change). */
function parseFields(
  c: C,
  body: Record<string, unknown>,
  kind: string,
  limits: SourcePlanLimits,
  plan: string,
  current: { config: Record<string, unknown>; secrets: Secrets; bound: string | null } | null,
): Parsed | Response {
  const out: Parsed = {};
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > DESCRIPTION_MAX) return apiError(c, 400, "invalid_input", `description is up to ${DESCRIPTION_MAX} characters`, { field: "description" });
    out.description = body.description.trim();
  }
  if (body.config !== undefined && JSON.stringify(body.config).length > CONFIG_MAX_BYTES) return apiError(c, 400, "invalid_input", "config is too large", { field: "config" });
  if (body.secrets !== undefined && body.secrets !== null && JSON.stringify(body.secrets).length > SECRETS_MAX_BYTES) return apiError(c, 400, "invalid_input", "secrets are too large", { field: "secrets" });
  if (body.config !== undefined || body.secrets !== undefined || current === null) {
    // Secrets: what's sent replaces, a null or "" removes, the rest is kept.
    let mergedSecrets: unknown = body.secrets;
    if (current !== null) {
      const next: Record<string, unknown> = { ...current.secrets };
      if (body.secrets !== undefined && body.secrets !== null) {
        if (typeof body.secrets !== "object" || Array.isArray(body.secrets)) return apiError(c, 400, "invalid_input", "secrets must be an object", { field: "secrets" });
        for (const [k, v] of Object.entries(body.secrets as Record<string, unknown>)) {
          if (v === null || v === "") delete next[k];
          else next[k] = v;
        }
      }
      mergedSecrets = next;
    }
    // Saved secrets go only where they were saved for: pointing the source
    // somewhere else (another host, base, database or repo) needs them sent again.
    if (current !== null && Object.keys(current.secrets).length > 0 && body.config !== undefined) {
      const configOnly = parseKind(kind, body.config, {}, { requireSecrets: false });
      const wasFor = current.bound ?? secretBinding(kind, current.config);
      if (configOnly.ok && secretBinding(kind, configOnly.config) !== wasFor) {
        const resent = body.secrets !== undefined && body.secrets !== null && typeof body.secrets === "object" ? Object.fromEntries(Object.entries(body.secrets as Record<string, unknown>).filter(([, v]) => v !== null && v !== "")) : {};
        if (Object.keys(resent).length === 0) {
          return apiError(c, 400, "secrets_required", `This source now points at ${bindingLabel(secretBinding(kind, configOnly.config))}. Its saved secrets only go to ${bindingLabel(wasFor)}: send them again for the new address.`, { field: "secrets" });
        }
        mergedSecrets = resent;
      }
    }
    const parsed = parseKind(kind, body.config ?? current?.config, mergedSecrets, { requireSecrets: true });
    if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: parsed.field ?? "config" });
    out.config = parsed.config;
    out.secrets = parsed.secrets;
  }
  if (body.transform !== undefined) {
    const t = parseTransform(body.transform);
    if (!t.ok) return apiError(c, 400, "invalid_input", t.error, { field: "transform" });
    out.transform = t.transform;
  }
  if (body.schedule !== undefined || body.at !== undefined || body.day !== undefined || current === null) {
    const s = parseSchedule({ schedule: body.schedule, at: body.at, day: body.day });
    if (!s.ok) return apiError(c, 400, "invalid_input", s.error, { field: "schedule" });
    if (!limits.schedules.includes(s.kind)) {
      return planRefusal(c, plan, `Refreshing ${describeSchedule(s.schedule).toLowerCase()} needs Pro. Free sources refresh daily, weekly or when you refresh them.`);
    }
    out.schedule = s.schedule;
  }
  if (body.stale_after !== undefined) {
    if (body.stale_after === null || body.stale_after === 0) out.staleAfter = null;
    else if (typeof body.stale_after !== "number" || !Number.isInteger(body.stale_after) || body.stale_after > STALE_MAX || body.stale_after < 60) {
      return apiError(c, 400, "invalid_input", "stale_after is seconds, 60 to 2592000 (30 days), or null for never", { field: "stale_after" });
    } else if (body.stale_after < limits.minStaleAfter) {
      return planRefusal(c, plan, `Refreshing on open when data is older than ${Math.round(limits.minStaleAfter / 60)} minutes is the shortest your plan allows.`);
    } else out.staleAfter = body.stale_after;
  }
  return out;
}

/** The 503 when secrets can't be stored or read here (no SOURCES_KEY). */
function keyMissing(c: C): Response {
  log("error", "sources_key_missing", {});
  return apiError(c, 503, "unavailable", "Data sources with secrets aren't set up on this server (SOURCES_KEY is missing).");
}

/** A saved source's secrets and binding; null when they can't be read. */
async function savedSecrets(c: C, s: SourceRow): Promise<{ secrets: Secrets; bound: string | null } | null> {
  if (s.secrets === null) return { secrets: {}, bound: null };
  try {
    return await openSecrets(c.env, s.id, s.secrets);
  } catch {
    return null;
  }
}

async function manualSlot(c: C, userId: number): Promise<Response | null> {
  try {
    if (await takeDurableSlot(c.env.DB, `sources:manual:${userId}`, MANUAL_RUNS_PER_HOUR, Date.now())) return null;
  } catch {
    return apiError(c, 503, "unavailable", "Couldn't check the refresh limit. Try again.");
  }
  c.header("Retry-After", "60");
  return apiError(c, 429, "rate_limited", `Up to ${MANUAL_RUNS_PER_HOUR.limit} refreshes and tests an hour, across all your sources.`);
}

function skippedRefusal(c: C, r: RunResult, limits: SourcePlanLimits, plan: string): Response | null {
  if (r.status !== "skipped") return null;
  if (r.reason === "busy") return apiError(c, 409, "busy", "This source is refreshing right now. Try again in a moment.");
  if (r.reason === "daily_limit") {
    c.header("Retry-After", "3600");
    return plan === "free" && billingEnabled(c.env)
      ? apiError(c, 402, "plan_limit", `This source has refreshed ${limits.refreshesPerDay} times today, the most Free allows.`, { limit: "data_sources", upgrade_url: upgradeUrl(siteOrigin(c.env), "sources") })
      : apiError(c, 429, "rate_limited", `This source has refreshed ${limits.refreshesPerDay} times today, the most your plan allows. It runs again tomorrow (UTC).`);
  }
  return apiError(c, 404, "not_found", "Source not found");
}

sources.get("/pages/:id/sources", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_list");
  if (page instanceof Response) return page;
  const ent = await getEntitlements(c.env, c.get("user")!.id);
  const [list, settings] = await Promise.all([listSources(c.env.DB, page.row.id), getDataSettings(c.env.DB, page.row.id)]);
  const now = Date.now();
  return c.json({
    id: page.row.id,
    url: `${siteOrigin(c.env)}/p/${page.row.id}`,
    sources: await Promise.all(list.map((s) => sourceView(c, s, now))),
    settings: settingsView(settings),
    limits: limitsView(sourceLimits(ent.plan), ent.plan),
    // Both plans, so a Free owner sees what Pro adds.
    plans: { free: limitsView(sourceLimits("free"), "free"), pro: limitsView(sourceLimits("pro"), "pro") },
    kinds: SOURCE_KINDS,
  });
});

sources.post("/pages/:id/sources", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_add");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const user = c.get("user")!;
  const ent = await getEntitlements(c.env, user.id);
  const limits = sourceLimits(ent.plan);
  if (typeof body.name !== "string" || !SOURCE_NAME.test(body.name)) {
    return apiError(c, 400, "invalid_input", "name is the dataset's name: a-z, 0-9 and _, starting with a letter, up to 40 (like sales or open_issues)", { field: "name" });
  }
  if (typeof body.kind !== "string" || !(SOURCE_KINDS as readonly string[]).includes(body.kind)) {
    return apiError(c, 400, "invalid_input", `kind is one of ${SOURCE_KINDS.join(", ")}`, { field: "kind" });
  }
  const fields = parseFields(c, body, body.kind, limits, ent.plan, null);
  if (fields instanceof Response) return fields;
  const counts = await sourceCounts(c.env.DB, page.row.id, user.id);
  if (counts.page >= limits.sourcesPerPage) return planRefusal(c, ent.plan, `A page can have ${limits.sourcesPerPage} sources on your plan.`);
  if (counts.account >= limits.sourcesPerAccount) return planRefusal(c, ent.plan, `Your plan has room for ${limits.sourcesPerAccount} sources across all pages.`);
  // The first run counts like a refresh by hand, so adding and removing sources can't fetch without limit.
  if (body.run !== false) {
    const limited = await manualSlot(c, user.id);
    if (limited !== null) return limited;
  }
  if (fields.schedule === "5m" && (await fastSourceCount(c.env.DB, user.id, null)) >= limits.fastSourcesPerAccount) {
    return planRefusal(c, ent.plan, `Your plan has room for ${limits.fastSourcesPerAccount} sources refreshing every 5 minutes. Use 15m or hourly for the rest.`);
  }
  const id = newSourceId();
  const now = Date.now();
  const secrets = fields.secrets ?? {};
  if (Object.keys(secrets).length > 0 && !sourcesKeySet(c.env)) return keyMissing(c);
  const stored = Object.keys(secrets).length > 0 ? await encryptSecrets(c.env, id, secrets, secretBinding(body.kind, fields.config ?? {})) : null;
  const added = await insertSource(
    c.env.DB,
    {
      id,
      pageId: page.row.id,
      ownerId: user.id,
      name: body.name,
      description: fields.description ?? "",
      kind: body.kind,
      config: fields.config ?? {},
      secrets: stored,
      transform: fields.transform ?? null,
      schedule: fields.schedule ?? "manual",
      staleAfter: fields.staleAfter ?? null,
      nextRunAt: nextRunAt(fields.schedule ?? "manual", now),
    },
    now,
  );
  if (!added) return apiError(c, 409, "name_taken", `This page already has a source named ${body.name}.`, { field: "name" });
  let run: RunResult | null = null;
  if (body.run !== false) {
    run = await runSource(c.env, id, "create").catch((err): RunResult => ({ status: "error", error: runError(err, secrets), code: "failed", durationMs: 0 }));
  }
  const s = await getSource(c.env.DB, page.row.id, id);
  return c.json({ source: s ? await sourceView(c, s) : null, run: run === null ? null : resultView(run) }, 201);
});

sources.post("/pages/:id/sources/test", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_test");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const user = c.get("user")!;
  const ent = await getEntitlements(c.env, user.id);
  const limits = sourceLimits(ent.plan);
  // Testing a saved source: its kind and secrets fill in what isn't sent.
  let current: SourceRow | null = null;
  if (body.source_id !== undefined) {
    if (typeof body.source_id !== "string" || !SOURCE_ID.test(body.source_id)) return apiError(c, 400, "invalid_input", "source_id isn't a source id", { field: "source_id" });
    current = await getSource(c.env.DB, page.row.id, body.source_id);
    if (current === null) return apiError(c, 404, "not_found", "Source not found");
  }
  const kind = current?.kind ?? body.kind;
  if (typeof kind !== "string" || !(SOURCE_KINDS as readonly string[]).includes(kind)) return apiError(c, 400, "invalid_input", `kind is one of ${SOURCE_KINDS.join(", ")}`, { field: "kind" });
  let saved: { secrets: Secrets; bound: string | null } = { secrets: {}, bound: null };
  if (current !== null) {
    const opened = await savedSecrets(c, current);
    if (opened === null) return sourcesKeySet(c.env) ? apiError(c, 409, "secrets_unreadable", "This source's secrets can't be read. Send them again.", { field: "secrets" }) : keyMissing(c);
    saved = opened;
  }
  const currentSecrets = saved.secrets;
  const fields = parseFields(c, { ...body, schedule: undefined, at: undefined, day: undefined, stale_after: undefined }, kind, limits, ent.plan, current ? { config: current.config, secrets: currentSecrets, bound: saved.bound } : null);
  if (fields instanceof Response) return fields;
  const limited = await manualSlot(c, user.id);
  if (limited !== null) return limited;
  const config = fields.config ?? current?.config ?? {};
  const secrets = fields.secrets ?? currentSecrets;
  const missing = missingSecret(kind, config, secrets);
  if (missing !== null) return apiError(c, 400, "invalid_input", `This source needs secrets.${missing}`, { field: `secrets.${missing}` });
  const transform = fields.transform !== undefined ? fields.transform : (current?.transform ?? null);
  const started = Date.now();
  try {
    const got = await fetchRows(c.env, { kind, config, secrets, transform }, limits);
    return c.json({
      ok: true,
      summary: sourceSummary(kind, config),
      columns: got.columns,
      row_count: got.rows.length,
      rows: got.rows.slice(0, TEST_PREVIEW_ROWS).map((r) => previewRow(r)),
      bytes: got.bytes,
      duration_ms: Date.now() - started,
      ...(got.note ? { note: got.note } : {}),
    });
  } catch (err) {
    const error = runError(err, secrets);
    log("info", "source_test_failed", { page: page.row.id, kind, error });
    return apiError(c, 422, "source_failed", error, { duration_ms: Date.now() - started });
  }
});

/** A row for a preview: long cells cut, nested values as JSON text. */
export function previewRow(r: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) {
    if (v !== null && typeof v === "object") {
      const s = JSON.stringify(v);
      out[k] = s.length > CELL_PREVIEW_CHARS ? `${s.slice(0, CELL_PREVIEW_CHARS - 1)}…` : s;
    } else if (typeof v === "string" && v.length > CELL_PREVIEW_CHARS) out[k] = `${v.slice(0, CELL_PREVIEW_CHARS - 1)}…`;
    else out[k] = v;
  }
  return out;
}

sources.post("/pages/:id/sources/refresh", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_refresh_all");
  if (page instanceof Response) return page;
  const user = c.get("user")!;
  const list = await listSources(c.env.DB, page.row.id);
  if (list.length === 0) return c.json({ id: page.row.id, results: [], sources: [] });
  // One slot per source: refreshing a page of ten sources is ten refreshes.
  const allowed: SourceRow[] = [];
  for (const s of list) {
    if ((await manualSlot(c, user.id)) !== null) break;
    allowed.push(s);
  }
  if (allowed.length === 0) {
    c.header("Retry-After", "60");
    return apiError(c, 429, "rate_limited", `Up to ${MANUAL_RUNS_PER_HOUR.limit} refreshes and tests an hour, across all your sources.`);
  }
  const results = await Promise.all(
    list.map(async (s) => ({
      id: s.id,
      name: s.name,
      run: allowed.includes(s)
        ? resultView(await runSource(c.env, s.id, "manual").catch((): RunResult => ({ status: "error", error: "The run failed.", code: "failed", durationMs: 0 })))
        : { status: "skipped" as const, reason: "rate_limited" },
    })),
  );
  const fresh = await listSources(c.env.DB, page.row.id);
  return c.json({ id: page.row.id, results, sources: await Promise.all(fresh.map((s) => sourceView(c, s))) });
});

sources.get("/pages/:id/sources/:sid", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_get");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  return c.json({ source: await sourceView(c, s) });
});

sources.patch("/pages/:id/sources/:sid", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_change");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  if (body.name !== undefined && body.name !== s.name) return apiError(c, 400, "invalid_input", "A source's name can't change (the page reads it by name). Remove it and add it again.", { field: "name" });
  if (body.kind !== undefined && body.kind !== s.kind) return apiError(c, 400, "invalid_input", "A source's kind can't change. Remove it and add a new one.", { field: "kind" });
  const ent = await getEntitlements(c.env, c.get("user")!.id);
  const limits = sourceLimits(ent.plan);
  const saved = await savedSecrets(c, s);
  if (saved === null && !sourcesKeySet(c.env)) return keyMissing(c);
  const fields = parseFields(c, body, s.kind, limits, ent.plan, { config: s.config, secrets: saved?.secrets ?? {}, bound: saved?.bound ?? null });
  if (fields instanceof Response) return fields;
  if (fields.secrets !== undefined && Object.keys(fields.secrets).length > 0 && !sourcesKeySet(c.env)) return keyMissing(c);
  if (fields.schedule === "5m" && s.schedule !== "5m" && (await fastSourceCount(c.env.DB, s.ownerId, s.id)) >= limits.fastSourcesPerAccount) {
    return planRefusal(c, ent.plan, `Your plan has room for ${limits.fastSourcesPerAccount} sources refreshing every 5 minutes. Use 15m or hourly for the rest.`);
  }
  const now = Date.now();
  const settingsChanged = fields.config !== undefined || fields.transform !== undefined || fields.schedule !== undefined;
  const schedule = fields.schedule ?? s.schedule;
  const updated = await updateSource(
    c.env.DB,
    page.row.id,
    s.id,
    {
      ...(fields.description !== undefined ? { description: fields.description } : {}),
      ...(fields.config !== undefined ? { config: fields.config } : {}),
      ...(fields.secrets !== undefined ? { secrets: Object.keys(fields.secrets).length > 0 ? await encryptSecrets(c.env, s.id, fields.secrets, secretBinding(s.kind, fields.config ?? s.config)) : null } : {}),
      ...(fields.transform !== undefined ? { transform: fields.transform } : {}),
      ...(fields.schedule !== undefined ? { schedule } : {}),
      ...(fields.staleAfter !== undefined ? { staleAfter: fields.staleAfter } : {}),
      // New settings or a new schedule: a fresh start, on the new schedule.
      ...(settingsChanged || body.paused === false ? { paused: false, resetFailures: true, nextRunAt: nextRunAt(schedule, now) } : {}),
      ...(body.paused === true ? { paused: true, nextRunAt: null } : {}),
    },
    now,
  );
  if (updated === null) return apiError(c, 404, "not_found", "Source not found");
  let run: RunResult | null = null;
  if (body.run === true) run = await runSource(c.env, s.id, "manual").catch(() => null);
  const fresh = run === null ? updated : ((await getSource(c.env.DB, page.row.id, s.id)) ?? updated);
  return c.json({ source: await sourceView(c, fresh), run: run === null ? null : resultView(run) });
});

sources.delete("/pages/:id/sources/:sid", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_remove");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  await deleteSource(c.env.DB, page.row.id, s.id);
  const keep = c.req.query("keep_data") === "1" || c.req.query("keep_data") === "true";
  if (!keep) await removePageDataset(c.env, page.row.id, s.name).catch((err) => log("warn", "source_dataset_remove_failed", { page: page.row.id, err: redact(String(err)) }));
  return c.json({ id: s.id, name: s.name, removed: true, data_removed: !keep });
});

sources.post("/pages/:id/sources/:sid/refresh", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_refresh");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  const user = c.get("user")!;
  const limited = await manualSlot(c, user.id);
  if (limited !== null) return limited;
  const ent = await getEntitlements(c.env, user.id);
  // A refresh by hand is a fresh start for a paused source.
  if (s.paused) await updateSource(c.env.DB, page.row.id, s.id, { paused: false }, Date.now());
  const run = await runSource(c.env, s.id, "manual");
  const refused = skippedRefusal(c, run, sourceLimits(ent.plan), ent.plan);
  if (refused !== null) return refused;
  const fresh = (await getSource(c.env.DB, page.row.id, s.id)) ?? s;
  return c.json({ source: await sourceView(c, fresh), run: resultView(run) });
});

sources.get("/pages/:id/sources/:sid/runs", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_runs");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  const raw = Number(c.req.query("limit") ?? "20");
  const limit = Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 50) : 20;
  const runs = await listRuns(c.env.DB, s.id, limit);
  return c.json({ id: s.id, name: s.name, runs: runs.map(runView) });
});

// One named dataset, pushed by its owner or their agent (aired data --dataset).
// Unlike PUT /data, it replaces only this name, so the datasets sources write stay.
sources.put("/pages/:id/datasets/:name", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "dataset_put");
  if (page instanceof Response) return page;
  const name = c.req.param("name") ?? "";
  if (!SOURCE_NAME.test(name)) return apiError(c, 400, "invalid_input", "A dataset name is a-z, 0-9 and _, starting with a letter, up to 40", { field: "name" });
  const body = await readObject(c);
  if (body instanceof Response) return body;
  if (!Array.isArray(body.rows) || !body.rows.every((r) => typeof r === "object" && r !== null && !Array.isArray(r))) {
    return apiError(c, 400, "invalid_input", "rows is a list of objects, one per row", { field: "rows" });
  }
  const taken = (await listSources(c.env.DB, page.row.id)).some((s) => s.name === name);
  if (taken) return apiError(c, 409, "name_taken", `A data source writes ${name}; its next refresh would replace these rows. Use another name.`, { field: "name" });
  if (!(await takeDurableSlot(c.env.DB, `data:push:${page.row.id}`, LIVE_DATA_PUSH_LIMIT, Date.now()))) {
    c.header("Retry-After", "60");
    return apiError(c, 429, "rate_limited", `A page's data can change ${LIVE_DATA_PUSH_LIMIT.limit} times an hour.`);
  }
  try {
    const out = await writePageData(c.env, page.row.id, { dataset: name, rows: body.rows as unknown[] });
    return c.json({ id: page.row.id, url: `${siteOrigin(c.env)}/p/${page.row.id}`, dataset: name, rows: (body.rows as unknown[]).length, version: out.version, size: out.size, updated_at: new Date().toISOString() });
  } catch (err) {
    if (err instanceof PageDataError) return apiError(c, err.code === "too_large" ? 413 : 409, err.code === "too_large" ? "payload_too_large" : err.code, err.message, { field: "rows" });
    throw err;
  }
});

sources.get("/pages/:id/data-settings", rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "data_settings_get");
  if (page instanceof Response) return page;
  return c.json({ id: page.row.id, settings: settingsView(await getDataSettings(c.env.DB, page.row.id)) });
});

sources.patch("/pages/:id/data-settings", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "data_settings_change");
  if (page instanceof Response) return page;
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const change: { dataPanel?: DataPanel; allowTables?: boolean } = {};
  if (body.data_panel !== undefined) {
    if (typeof body.data_panel !== "string" || !(DATA_PANELS as readonly string[]).includes(body.data_panel)) {
      return apiError(c, 400, "invalid_input", "data_panel is everyone, owner or hidden", { field: "data_panel" });
    }
    change.dataPanel = body.data_panel as DataPanel;
  }
  if (body.allow_table_download !== undefined) {
    if (typeof body.allow_table_download !== "boolean") return apiError(c, 400, "invalid_input", "allow_table_download must be true or false", { field: "allow_table_download" });
    change.allowTables = body.allow_table_download;
  }
  if (Object.keys(change).length === 0) return apiError(c, 400, "invalid_input", "Send data_panel or allow_table_download");
  const settings = await setDataSettings(c.env.DB, page.row.id, page.row.ownerId!, change, Date.now());
  return c.json({ id: page.row.id, settings: settingsView(settings) });
});

export { sources };
