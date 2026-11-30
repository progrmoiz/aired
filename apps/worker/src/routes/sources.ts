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
import { fetchRows, mcpAuthFor, ownHosts, runError, runSource, type RunResult } from "../lib/source-runner.ts";
import { MCP_CONNECTIONS_PER_ACCOUNT, MCP_META_MAX_BYTES, MCP_OAUTH_FLOW_SECONDS } from "../lib/source-limits.ts";
import { CONNECTION_ID, looksSecretPath } from "../lib/source-kinds.ts";
import { dohResolver, plainText, safeFetch, SourceFetchError, checkSourceUrl } from "../lib/source-net.ts";
import { listMcpTools, noAuth, staticAuth, MCP_PROTOCOL_VERSION, type McpAuth } from "../lib/source-mcp.ts";
import { authorizeUrl, bearerParams, discoverOAuth, pkceChallenge, randomToken, registerClient, sha256Hex, type OAuthClient } from "../lib/source-oauth.ts";
import {
  connectionCovering,
  countConnections,
  deleteConnection,
  getConnection,
  listConnections,
  newConnectionId,
  putFlow,
  registerSharedClient,
  sharedClient,
  sealFlow,
  type ConnectionRow,
} from "../lib/source-connections.ts";
import { pendingRevoke, sendRevokes } from "../lib/source-revoke.ts";
import { CALLBACK_PATH, OWN_CALLBACK_PATH } from "./source-connect.ts";
import { deletePageDataset, writePageData } from "../lib/page-data-write.ts";
import { consentHash, dropSourceViewers, isPerViewer, sourceConsent, viewerCounts } from "../lib/viewer-sources.ts";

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
 * - POST   /api/sources/mcp/tools                 a remote MCP server's tools, each with its
 *                                                 read-only status, to choose one for an mcp source
 * - POST   /api/sources/connections               start signing in to an MCP server (OAuth):
 *                                                 answers the link the owner opens
 * - GET    /api/sources/connections               the account's MCP sign-ins
 * - GET    /api/sources/connections/:cid          one (poll it until status is ok)
 * - DELETE /api/sources/connections/:cid          forget one and its tokens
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

function statusOf(s: SourceRow, now: number, connection: ConnectionRow | null | undefined): "ok" | "error" | "never" | "running" | "paused" | "reconnect" {
  if (s.leaseUntil !== null && s.leaseUntil >= now) return "running";
  // An mcp source whose OAuth sign-in is gone or refused: the owner signs in again.
  if (connection === null || (connection !== undefined && connection.status !== "ok")) return "reconnect";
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
  const perViewer = isPerViewer(s);
  const oauth = s.kind === "mcp" && s.config.auth === "oauth" && !perViewer;
  const connection = oauth ? (typeof s.config.connection === "string" ? await getConnection(c.env.DB, s.config.connection, s.ownerId) : null) : undefined;
  // Per viewer: the owner sees how many connected and how their last runs went, never their rows.
  const viewers = perViewer ? await viewerCounts(c.env.DB, s.id) : null;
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
    status: viewers !== null ? (viewers.last_run_at === null ? "never" : viewers.error + viewers.reconnect > 0 && viewers.ok === 0 ? "error" : "ok") : statusOf(s, now, connection),
    paused: s.paused,
    ...(s.kind === "mcp" ? { mcp: mcpInfo(s.config, connection) } : {}),
    ...(viewers !== null ? { per_viewer: { rows_mode: s.config.viewer_rows === "page" ? "page" : "private", viewers, connect_path: `/p/${s.pageId}/source/${s.name}` } } : {}),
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

/** Bytes of a tool's input schema a listing carries; a bigger one keeps only its property names. */
const SCHEMA_MAX_BYTES = 8 * 1024;
const HINTS = ["title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

/** A tool's input schema as a listing shows it: capped. */
export function capSchema(schema: unknown): unknown {
  if (schema === undefined || schema === null) return null;
  let text: string;
  try {
    text = JSON.stringify(schema);
  } catch {
    return null;
  }
  if (text.length <= SCHEMA_MAX_BYTES) return schema;
  const props = typeof schema === "object" && schema !== null && typeof (schema as { properties?: unknown }).properties === "object" ? Object.keys((schema as { properties: object }).properties).slice(0, 50) : [];
  return { type: "object", properties: Object.fromEntries(props.map((p) => [plainText(p).slice(0, 64), {}])), aired_note: `The schema is over ${SCHEMA_MAX_BYTES / 1024} KB; only its property names are shown.` };
}

/** A tool's annotations as a listing shows them: only the spec's hints, as the server sent them. */
function hintsOf(a: unknown): Record<string, unknown> | null {
  if (typeof a !== "object" || a === null || Array.isArray(a)) return null;
  const out: Record<string, unknown> = {};
  for (const k of HINTS) {
    const v = (a as Record<string, unknown>)[k];
    if (typeof v === "boolean") out[k] = v;
    else if (k === "title" && typeof v === "string") out[k] = plainText(v).slice(0, 200);
    else if (v !== undefined) out[k] = "not a boolean";
  }
  return out;
}

const SECRET_PATH_WARNING = "The server address looks like it holds a key in its path. Anyone who can see this source's settings can read it, and it's stored as plain settings, not encrypted. If the server takes the key in a header, use auth token instead.";

/** An mcp source's sign-in and read-only basis, as the API shows them. */
function mcpInfo(config: Record<string, unknown>, connection: ConnectionRow | null | undefined) {
  return {
    server: config.server,
    tool: config.tool,
    auth: config.auth,
    read_only: config.confirm_read_only === true ? { basis: "owner_confirmed", confirmed_at: config.confirmed_at ?? null } : { basis: "server_annotation" },
    ...(config.per_viewer === true ? { per_viewer: true, viewer_rows: config.viewer_rows === "page" ? "page" : "private", ...(typeof config.scope === "string" ? { scope: config.scope } : {}) } : {}),
    ...(looksSecretPath(String(config.server)) ? { warnings: [SECRET_PATH_WARNING] } : {}),
    ...(connection !== undefined ? { connection: connection === null ? { id: config.connection ?? null, status: "missing" } : { id: connection.id, status: connection.status, last_error: connection.lastError } } : {}),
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
      const configOnly = parseKind(kind, body.config, {}, { requireSecrets: false, ownHosts: ownHosts(c.env) });
      const wasFor = current.bound ?? secretBinding(kind, current.config);
      if (configOnly.ok && secretBinding(kind, configOnly.config) !== wasFor) {
        const resent = body.secrets !== undefined && body.secrets !== null && typeof body.secrets === "object" ? Object.fromEntries(Object.entries(body.secrets as Record<string, unknown>).filter(([, v]) => v !== null && v !== "")) : {};
        if (Object.keys(resent).length === 0) {
          return apiError(c, 400, "secrets_required", `This source now points at ${bindingLabel(secretBinding(kind, configOnly.config))}. Its saved secrets only go to ${bindingLabel(wasFor)}: send them again for the new address.`, { field: "secrets" });
        }
        mergedSecrets = resent;
      }
    }
    const parsed = parseKind(kind, body.config ?? current?.config, mergedSecrets, { requireSecrets: true, ownHosts: ownHosts(c.env) });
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

/**
 * An mcp source's config as saved: its OAuth connection checked (the
 * owner's, for this server's origin) or picked (the owner's working one for
 * it), and the owner's read-only confirmation dated.
 */
async function mcpConfig(c: C, ownerId: number, kind: string, config: Record<string, unknown> | undefined, current: Record<string, unknown> | null): Promise<Record<string, unknown> | undefined | Response> {
  if (kind !== "mcp" || config === undefined) return config;
  const out = { ...config };
  // Per viewer: each viewer's own sign-in, made when they connect; nothing of the owner's is picked here.
  if (out.auth === "oauth" && out.per_viewer !== true) {
    // The owner's sign-in whose tokens were issued for this server (origin and resource).
    const con = await connectionCovering(c.env, ownerId, String(out.server), typeof out.connection === "string" ? out.connection : null);
    if (con === null) {
      const host = new URL(String(out.server)).hostname;
      return apiError(c, 400, "connect_required", `Connect ${host} first (aired source connect ${String(out.server)}, or the dashboard), then add the source.`, { field: "config.connection" });
    }
    out.connection = con.id;
  }
  if (out.confirm_read_only === true) {
    // The confirmation is for this server, tool and arguments: any change asks for it again.
    const same =
      current !== null && current.confirm_read_only === true && current.server === out.server && current.tool === out.tool &&
      JSON.stringify(current.arguments ?? {}) === JSON.stringify(out.arguments ?? {}) && typeof current.confirmed_at === "string";
    // A person confirms a tool only reads, never an agent acting on what a server's tool description says:
    // not through aired's hosted MCP (OAuth connectors). aired's MCP tools refuse it too (lib/mcp-sources.ts).
    if (!same && c.get("via") === "oauth") {
      return apiError(c, 403, "confirm_by_person", "Only a person can confirm that a tool only reads: tick the box in the dashboard, or run aired source add … --confirm-read-only.", { field: "config.confirm_read_only" });
    }
    out.confirmed_at = same ? current!.confirmed_at : new Date().toISOString();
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
  if (r.reason === "per_viewer") return apiError(c, 409, "per_viewer", "Each viewer's copy of this source runs with their own account when they open the page. It never runs as you.");
  if (r.reason === "daily_limit") {
    c.header("Retry-After", "3600");
    return plan === "free" && billingEnabled(c.env)
      ? apiError(c, 402, "plan_limit", `This source has refreshed ${limits.refreshesPerDay} times today, the most Free allows.`, { limit: "data_sources", upgrade_url: upgradeUrl(siteOrigin(c.env), "sources") })
      : apiError(c, 429, "rate_limited", `This source has refreshed ${limits.refreshesPerDay} times today, the most your plan allows. It runs again tomorrow (UTC).`);
  }
  return apiError(c, 404, "not_found", "Source not found");
}

/**
 * The setup rules for "each viewer connects their own account": a page
 * shared with named people (each viewer is an email confirmed with a code),
 * and no schedule (viewers' copies run when they look, never on a cron).
 */
function perViewerRules(c: C, page: LoadedPage, fields: Parsed, body: Record<string, unknown>): Response | null {
  if (page.row.access !== "people") {
    return apiError(c, 400, "named_people_only", "Each viewer can connect their own account only on a page shared with named people. Share the page with people (by email) first.", { field: "config.per_viewer" });
  }
  if (fields.schedule !== undefined && fields.schedule !== "manual" && body.schedule !== undefined) {
    return apiError(c, 400, "invalid_input", "A per-viewer source has no schedule: each viewer's copy runs when they open the page (cached for stale_after) or refresh it.", { field: "schedule" });
  }
  fields.schedule = "manual";
  return null;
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
  const perViewer = body.kind === "mcp" && fields.config?.per_viewer === true;
  if (perViewer) {
    const refused = perViewerRules(c, page, fields, body);
    if (refused !== null) return refused;
  }
  const mcp = await mcpConfig(c, user.id, body.kind, fields.config, null);
  if (mcp instanceof Response) return mcp;
  fields.config = mcp;
  const counts = await sourceCounts(c.env.DB, page.row.id, user.id);
  if (counts.page >= limits.sourcesPerPage) return planRefusal(c, ent.plan, `A page can have ${limits.sourcesPerPage} sources on your plan.`);
  if (counts.account >= limits.sourcesPerAccount) return planRefusal(c, ent.plan, `Your plan has room for ${limits.sourcesPerAccount} sources across all pages.`);
  // A per-viewer source never runs as its owner: it runs when each viewer connects and looks.
  if (perViewer) body.run = false;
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
  const mcp = await mcpConfig(c, user.id, kind, fields.config, current?.config ?? null);
  if (mcp instanceof Response) return mcp;
  fields.config = mcp;
  let config = fields.config ?? current?.config ?? {};
  // A per-viewer source is tested with the owner's own account, never a viewer's, and under the viewers' rule: only a tool the server marks read-only.
  if (kind === "mcp" && config.per_viewer === true) {
    const own = await connectionCovering(c.env, user.id, String(config.server), null);
    if (own === null) return apiError(c, 400, "connect_required", `To test it, connect ${new URL(String(config.server)).hostname} with your own account (aired source connect ${String(config.server)}). Viewers' accounts are never used for tests.`, { field: "config.connection" });
    config = { ...config, connection: own.id, confirm_read_only: false };
  }
  const limited = await manualSlot(c, user.id);
  if (limited !== null) return limited;
  const secrets = fields.secrets ?? currentSecrets;
  const missing = missingSecret(kind, config, secrets);
  if (missing !== null) return apiError(c, 400, "invalid_input", `This source needs secrets.${missing}`, { field: `secrets.${missing}` });
  const transform = fields.transform !== undefined ? fields.transform : (current?.transform ?? null);
  const started = Date.now();
  let mcpAuth: Awaited<ReturnType<typeof mcpAuthFor>>;
  const hidden = (): Secrets => ({ ...secrets, ...Object.fromEntries((mcpAuth?.values() ?? []).map((v, i) => [`oauth:${i}`, v])) });
  try {
    mcpAuth = await mcpAuthFor(c.env, user.id, kind, config, limits);
    const got = await fetchRows(c.env, { kind, config, secrets, transform, ...(mcpAuth ? { mcpAuth } : {}) }, limits);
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
    const error = runError(err, hidden());
    log("info", "source_test_failed", { page: page.row.id, kind, error });
    const code = err instanceof SourceFetchError && (err.code === "not_read_only" || err.code === "reconnect" || err.code === "auth_required") ? err.code : "source_failed";
    return apiError(c, 422, code, error, { duration_ms: Date.now() - started });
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
  // Per-viewer sources run for each viewer when they look, never as the owner.
  const list = (await listSources(c.env.DB, page.row.id)).filter((s) => !isPerViewer(s));
  if (list.length === 0) return c.json({ id: page.row.id, results: [], sources: await Promise.all((await listSources(c.env.DB, page.row.id)).map((s) => sourceView(c, s))) });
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
  const wasPerViewer = isPerViewer(s);
  const nowPerViewer = s.kind === "mcp" && (fields.config ?? s.config).per_viewer === true;
  if (nowPerViewer) {
    // Turning it on (or keeping it on) keeps the rules: a named-people page, no schedule.
    const refused = perViewerRules(c, page, fields, body.schedule !== undefined || !wasPerViewer ? body : {});
    if (refused !== null) return refused;
    if (wasPerViewer && body.schedule === undefined) delete fields.schedule;
  }
  const mcp = await mcpConfig(c, s.ownerId, s.kind, fields.config, s.config);
  if (mcp instanceof Response) return mcp;
  fields.config = mcp;
  if (fields.secrets !== undefined && Object.keys(fields.secrets).length > 0 && !sourcesKeySet(c.env)) return keyMissing(c);
  if (fields.schedule === "5m" && s.schedule !== "5m" && (await fastSourceCount(c.env.DB, s.ownerId, s.id)) >= limits.fastSourcesPerAccount) {
    return planRefusal(c, ent.plan, `Your plan has room for ${limits.fastSourcesPerAccount} sources refreshing every 5 minutes. Use 15m or hourly for the rest.`);
  }
  // Viewers agreed to a server, tool, arguments, result, transform, rows mode and scope. Any
  // change to those (or leaving per-viewer mode) deletes every viewer's token (revoked) and
  // rows first, so they agree again and an owner can't point their tokens at something else.
  // If that fails, nothing is saved.
  let viewersDropped = 0;
  if (wasPerViewer) {
    const next = { config: fields.config ?? s.config, transform: fields.transform !== undefined ? fields.transform : s.transform };
    const stays = s.kind === "mcp" && next.config.per_viewer === true && (await consentHash(next.config, next.transform)) === (await sourceConsent(s));
    if (!stays) {
      try {
        viewersDropped = await dropSourceViewers(c.env, s.id);
      } catch (err) {
        log("error", "viewer_source_drop_failed", { source: s.id, err: redact(String(err)) });
        return apiError(c, 503, "unavailable", "Couldn't disconnect this source's viewers, so nothing was changed. Try again.");
      }
    }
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
  if (body.run === true && !isPerViewer(updated)) run = await runSource(c.env, s.id, "manual").catch(() => null);
  const fresh = run === null ? updated : ((await getSource(c.env.DB, page.row.id, s.id)) ?? updated);
  return c.json({ source: await sourceView(c, fresh), run: run === null ? null : resultView(run), ...(wasPerViewer ? { viewers_disconnected: viewersDropped } : {}) });
});

sources.delete("/pages/:id/sources/:sid", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_remove");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  await deleteSource(c.env.DB, page.row.id, s.id);
  // Every viewer's token (revoked at the server) and rows for it go with it.
  if (isPerViewer(s)) await dropSourceViewers(c.env, s.id).catch((err) => log("warn", "viewer_source_drop_failed", { source: s.id, err: redact(String(err)) }));
  const keep = c.req.query("keep_data") === "1" || c.req.query("keep_data") === "true";
  if (!keep) await deletePageDataset(c.env, page.row.id, s.name).catch((err) => log("warn", "source_dataset_remove_failed", { page: page.row.id, err: redact(String(err)) }));
  return c.json({ id: s.id, name: s.name, removed: true, data_removed: !keep });
});

sources.post("/pages/:id/sources/:sid/refresh", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const page = await ownPage(c, "sources_refresh");
  if (page instanceof Response) return page;
  const s = await ownSource(c, page);
  if (s instanceof Response) return s;
  const user = c.get("user")!;
  if (isPerViewer(s)) return apiError(c, 409, "per_viewer", "Each viewer's copy of this source runs with their own account when they open the page. It never runs as you.");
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

// One named dataset, pushed by its owner or their agent (aired push --dataset).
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
  const out = await writePageData(c.env, page.row.id, { dataset: name, rows: body.rows as unknown[], meta: { source: "pushed", rows: (body.rows as unknown[]).length } });
  if (!out.ok) {
    const status = out.code === "too_large" ? 413 : out.code === "rate_limited" ? 429 : out.code === "not_found" ? 404 : out.code === "limit" ? 409 : 400;
    const code = out.code === "too_large" ? "payload_too_large" : out.code === "invalid" ? "invalid_input" : out.code;
    return apiError(c, status, code, out.error, { field: "rows" });
  }
  return c.json({ id: page.row.id, url: `${siteOrigin(c.env)}/p/${page.row.id}`, dataset: name, rows: (body.rows as unknown[]).length, version: out.version, size: out.size, updated_at: new Date(out.updatedAt).toISOString() });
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

// --- MCP servers: their tools, and signing in to them -------------------------

/** The outbound requests' limits for a listing or a sign-in step. */
function metaFetch(c: C, limits: SourcePlanLimits) {
  return { deadline: Date.now() + limits.timeoutMs, maxBytes: MCP_META_MAX_BYTES, ownHosts: ownHosts(c.env), resolve: dohResolver() };
}

function hostOf(server: string): string {
  try {
    return new URL(server).hostname;
  } catch {
    return server;
  }
}

/** A connection as the API shows it: never its tokens. */
function connectionView(r: ConnectionRow, now = Date.now()) {
  return {
    id: r.id,
    server: r.server,
    host: hostOf(r.server),
    status: r.status,
    // A sign-in was started and hasn't come back yet.
    waiting: (r.flowState !== null || r.finishHash !== null) && r.flowExpiresAt !== null && r.flowExpiresAt > now,
    last_error: r.lastError,
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

/** The server address, checked like an mcp source's (https, public, never aired). */
function mcpServer(c: C, raw: unknown): string | Response {
  const parsed = parseKind("mcp", { server: raw, tool: "list" }, {}, { requireSecrets: false, ownHosts: ownHosts(c.env) });
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: parsed.field === "config.server" ? "server" : (parsed.field ?? "server") });
  return String(parsed.config.server);
}

sources.post("/sources/mcp/tools", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to list an MCP server's tools.");
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const ent = await getEntitlements(c.env, user.id);
  const limits = sourceLimits(ent.plan);
  // A saved mcp source: its server and saved token fill in what isn't sent.
  let saved: SourceRow | null = null;
  if (body.source_id !== undefined) {
    if (typeof body.page_id !== "string" || !PAGE_ID.test(body.page_id) || typeof body.source_id !== "string" || !SOURCE_ID.test(body.source_id)) return apiError(c, 400, "invalid_input", "source_id needs page_id", { field: "source_id" });
    saved = await getSource(c.env.DB, body.page_id, body.source_id);
    if (saved === null || saved.ownerId !== user.id || saved.kind !== "mcp") return apiError(c, 404, "not_found", "Source not found");
  }
  const server = mcpServer(c, body.server ?? saved?.config.server);
  if (server instanceof Response) return server;
  let secrets: Secrets = {};
  if (saved !== null && body.secrets === undefined && saved.config.server !== undefined && new URL(String(saved.config.server)).origin === new URL(server).origin) {
    const opened = await savedSecrets(c, saved);
    if (opened !== null && opened.bound === secretBinding("mcp", { server })) secrets = opened.secrets;
  }
  const auth = body.auth ?? (saved !== null && new URL(String(saved.config.server)).origin === new URL(server).origin ? saved.config.auth : undefined);
  const connection = body.connection ?? (auth === "oauth" && saved !== null ? saved.config.connection : undefined);
  const parsed = parseKind("mcp", { server, tool: "list", ...(auth !== undefined ? { auth } : {}), ...(connection !== undefined ? { connection } : {}) }, body.secrets ?? secrets, { requireSecrets: true, ownHosts: ownHosts(c.env) });
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: parsed.field ?? "server" });
  const cfg = (await mcpConfig(c, user.id, "mcp", parsed.config, null)) as Record<string, unknown> | Response;
  if (cfg instanceof Response) return cfg;
  const limited = await manualSlot(c, user.id);
  if (limited !== null) return limited;
  const started = Date.now();
  let oauth: Awaited<ReturnType<typeof mcpAuthFor>>;
  const hidden = (): Secrets => ({ ...parsed.secrets, ...Object.fromEntries((oauth?.values() ?? []).map((v, i) => [`oauth:${i}`, v])) });
  try {
    oauth = await mcpAuthFor(c.env, user.id, "mcp", cfg, limits);
    const how: McpAuth = oauth ?? (cfg.auth === "token" ? staticAuth(parsed.secrets) : noAuth);
    const list = await listMcpTools(server, how, { ...metaFetch(c, limits), bytesLeft: { n: MCP_META_MAX_BYTES } });
    return c.json({
      server: { url: server, host: hostOf(server), name: list.server === null ? null : plainText(list.server) },
      auth: cfg.auth,
      ...(cfg.connection ? { connection: cfg.connection } : {}),
      // Everything here is the server's own text: control characters out, sizes capped.
      tools: list.tools.map((t) => ({
        name: plainText(t.name).slice(0, 200),
        title: typeof t.title === "string" ? plainText(t.title).slice(0, 200) : typeof t.annotations?.title === "string" ? plainText(t.annotations.title).slice(0, 200) : null,
        description: typeof t.description === "string" ? plainText(t.description).slice(0, 1000) : "",
        input_schema: capSchema(t.inputSchema),
        read_only: t.read_only,
        annotations: hintsOf(t.annotations),
      })),
      ...(looksSecretPath(server) ? { warnings: [SECRET_PATH_WARNING] } : {}),
      more: list.more,
      duration_ms: Date.now() - started,
    });
  } catch (err) {
    const error = runError(err, hidden());
    if (err instanceof SourceFetchError && err.code === "auth_required") {
      const p = bearerParams(err.challenge);
      return apiError(c, 422, "auth_required", `${hostOf(server)} needs sign-in. Connect it with OAuth (aired source connect ${server}, or the dashboard), or send a token.`, { oauth: err.challenge !== undefined && /bearer/i.test(err.challenge), ...(p.resource_metadata ? { resource_metadata: true } : {}) });
    }
    const code = err instanceof SourceFetchError && err.code === "reconnect" ? "reconnect" : "source_failed";
    log("info", "source_tools_failed", { host: hostOf(server), error });
    return apiError(c, 422, code, error, { duration_ms: Date.now() - started });
  }
});

sources.get("/sources/connections", rateLimit(TIERS.responses), async (c) => {
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in to see your MCP sign-ins.");
  const list = await listConnections(c.env.DB, user.id);
  const now = Date.now();
  return c.json({ connections: list.map((r) => connectionView(r, now)), limit: MCP_CONNECTIONS_PER_ACCOUNT });
});

sources.get("/sources/connections/:cid", rateLimit(TIERS.responses), async (c) => {
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in to see your MCP sign-ins.");
  const cid = c.req.param("cid") ?? "";
  const r = CONNECTION_ID.test(cid) ? await getConnection(c.env.DB, cid, user.id) : null;
  if (r === null) return apiError(c, 404, "not_found", "Connection not found");
  return c.json({ connection: connectionView(r) });
});

sources.delete("/sources/connections/:cid", requireCsrfHeader, rateLimit(TIERS.responses), async (c) => {
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in to manage your MCP sign-ins.");
  const cid = c.req.param("cid") ?? "";
  if (!CONNECTION_ID.test(cid)) return apiError(c, 404, "not_found", "Connection not found");
  // Read what revoking needs before the row goes; revoke the access token after (lib/source-revoke.ts).
  const row = await getConnection(c.env.DB, cid, user.id);
  const pending = row === null ? null : await pendingRevoke(c.env, row).catch(() => null);
  if (!(await deleteConnection(c.env.DB, cid, user.id))) return apiError(c, 404, "not_found", "Connection not found");
  if (pending !== null) c.executionCtx.waitUntil(sendRevokes(c.env, [pending]));
  return c.json({ id: cid, removed: true });
});

/**
 * Start signing in to an MCP server: discover its authorization server,
 * register aired (or use the client id sent), and answer the link the
 * owner opens. Their browser comes back to /connect/mcp/callback.
 */
sources.post("/sources/connections", requireCsrfHeader, rateLimit(TIERS.oauth_init), async (c) => {
  const user = c.get("user");
  if (user === null) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to connect an MCP server.");
  if (!sourcesKeySet(c.env)) return keyMissing(c);
  const body = await readObject(c);
  if (body instanceof Response) return body;
  const server = mcpServer(c, body.server);
  if (server instanceof Response) return server;
  const origin = new URL(server).origin;
  if (body.client_id !== undefined && (typeof body.client_id !== "string" || body.client_id === "" || body.client_id.length > 500)) return apiError(c, 400, "invalid_input", "client_id is the client id you registered with the server's authorization server", { field: "client_id" });
  if (body.client_secret !== undefined && body.client_secret !== null && (typeof body.client_secret !== "string" || body.client_secret.length > 1000 || /[\r\n]/.test(body.client_secret))) return apiError(c, 400, "invalid_input", "client_secret is a single-line string", { field: "client_secret" });
  // aired asks only for the read scopes the server offers; the owner can ask for others.
  if (body.scope !== undefined && (typeof body.scope !== "string" || body.scope.length > 500 || !/^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(body.scope))) return apiError(c, 400, "invalid_input", "scope is space-separated OAuth scopes", { field: "scope" });
  // Signing in again reuses the connection (and its registered client).
  let existing: ConnectionRow | null = null;
  if (body.connection !== undefined) {
    existing = typeof body.connection === "string" && CONNECTION_ID.test(body.connection) ? await getConnection(c.env.DB, body.connection, user.id) : null;
    if (existing === null) return apiError(c, 404, "not_found", "Connection not found", { field: "connection" });
    if (existing.origin !== origin) return apiError(c, 400, "invalid_input", "That connection is for another server", { field: "connection" });
  } else {
    // Signing in again to the same address reuses its connection; another path on the host gets its own.
    existing = (await listConnections(c.env.DB, user.id)).filter((r) => r.server === server).sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
  }
  if (existing === null && (await countConnections(c.env.DB, user.id)) >= MCP_CONNECTIONS_PER_ACCOUNT) {
    return apiError(c, 409, "limit", `Up to ${MCP_CONNECTIONS_PER_ACCOUNT} MCP sign-ins per account. Remove one first.`);
  }
  const ent = await getEntitlements(c.env, user.id);
  const limited = await manualSlot(c, user.id);
  if (limited !== null) return limited;
  const opts = metaFetch(c, sourceLimits(ent.plan));
  const site = siteOrigin(c.env);
  const clientSecret = typeof body.client_secret === "string" && body.client_secret !== "" ? body.client_secret : null;
  try {
    // Ask without sign-in: a 401 carries where its sign-in is described.
    let challenge: string | undefined;
    try {
      await safeFetch(server, {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", "User-Agent": "aired-data-sources" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aired", version: "1.0.0" } } }),
      }, { ...opts, maxBytes: 64 * 1024, stopWhen: (t) => t.length > 0 });
      return apiError(c, 409, "no_auth_needed", `${hostOf(server)} answers without sign-in: add the source with auth none.`);
    } catch (err) {
      if (!(err instanceof SourceFetchError) || err.status !== 401) throw err;
      challenge = err.challenge;
    }
    const ownClient = typeof body.client_id === "string";
    const as = await discoverOAuth(server, challenge, opts, typeof body.scope === "string" ? body.scope : undefined, ownClient);
    // Never quietly sign in with whatever the server gives by default when it offers scopes and none of them only reads.
    if (as.scope === null && as.scopes_offered !== null && typeof body.scope !== "string") {
      return apiError(c, 400, "scope_required", `${hostOf(server)} offers these scopes, and none of them is a read scope: ${as.scopes_offered}. Choose the ones aired may have (scope, or aired source connect --scope "…").`, { field: "scope", scopes_offered: as.scopes_offered });
    }
    const authCheck = checkSourceUrl(as.authorization_endpoint, ownHosts(c.env));
    if (!authCheck.ok) return apiError(c, 422, "source_failed", `The server's sign-in page can't be used: ${authCheck.error}`);
    // A client id the owner brought stays theirs; otherwise aired's one registration with this server, shared by every sign-in.
    // Each shared registration has its own redirect URI (…/callback/<id>), and the callback checks a code came back
    // to the registration its flow was for. A client the owner brings comes back to /connect/mcp/own.
    let client: OAuthClient;
    let clientRef: string | null = null;
    let redirectUri = `${site}${OWN_CALLBACK_PATH}`;
    if (typeof body.client_id === "string") {
      const post = as.token_auth_methods.includes("client_secret_post") && !as.token_auth_methods.includes("client_secret_basic");
      client = { client_id: body.client_id, client_secret: clientSecret, token_auth: clientSecret === null ? "none" : post ? "client_secret_post" : "client_secret_basic" };
    } else {
      const shared = (await sharedClient(c.env, origin, as.issuer)) ?? (await registerSharedClient(c.env, { origin, issuer: as.issuer, site }, (uri) => registerClient(as, uri, opts), Date.now()));
      if (shared.redirect_uri !== `${site}${CALLBACK_PATH}/${shared.id}`) return apiError(c, 409, "source_failed", "aired's registration with this server was made for another address. Pass a client id you registered.");
      client = shared.client;
      clientRef = shared.id;
      redirectUri = shared.redirect_uri;
    }
    const id = existing?.id ?? newConnectionId();
    const verifier = randomToken();
    const state = randomToken();
    const now = Date.now();
    const expiresAt = now + MCP_OAUTH_FLOW_SECONDS * 1000;
    const sealed = await sealFlow(c.env, id, origin, { verifier, client, client_ref: clientRef, as, redirect_uri: redirectUri });
    await putFlow(c.env.DB, { id, ownerId: user.id, server, origin, isNew: existing === null }, { stateHash: await sha256Hex(state), sealed, expiresAt }, now);
    const row = await getConnection(c.env.DB, id, user.id);
    log("info", "source_connection_started", { connection: id, owner: user.id, host: hostOf(server) });
    return c.json(
      {
        connection: row ? connectionView(row) : null,
        authorize_url: authorizeUrl(as, client, { redirectUri, state, challenge: await pkceChallenge(verifier) }),
        expires_at: new Date(expiresAt).toISOString(),
        scope: as.scope,
        scopes_offered: as.scopes_offered,
        next: "Open authorize_url in a browser signed in to aired as you, and approve. Then poll GET /api/sources/connections/:id until waiting is false.",
      },
      201,
    );
  } catch (err) {
    const error = runError(err, clientSecret ? { client_secret: clientSecret } : {});
    log("info", "source_connection_start_failed", { host: hostOf(server), error });
    return apiError(c, 422, "source_failed", error);
  }
});

export { sources };
