/**
 * Per-viewer mcp data sources (migrations/0031_viewer_sources.sql).
 *
 * On a page shared with named people, the owner can make an mcp source
 * "each viewer connects their own account" (config.per_viewer). The owner
 * fixes the server, the tool and its arguments; a viewer can only connect,
 * refresh and disconnect. Each viewer signs in to the server themselves
 * (routes/viewer-sources.ts, routes/source-connect.ts), and aired calls the
 * tool with that viewer's token when they look at the page: on open, cached
 * for the source's stale_after (VIEWER_DEFAULT_CACHE_SECONDS when unset), and
 * when they refresh. There is no cron for viewers: a viewer's data is only
 * useful while they look, and a schedule would call every viewer's account
 * all day for nobody.
 *
 * Isolation:
 * - A viewer's rows live in viewer_sources, keyed (page, source, viewer),
 *   never in page_datasets. Nothing that reads page datasets (the Data
 *   panel, downloads, exports, the owner's API, MCP query_page_data, public
 *   datasets) can see them. They're returned only to requests that prove to
 *   be that viewer: the page's db token (signed, naming the viewer and the
 *   page's gate) or the gate's HttpOnly cookie on aired's own pages.
 * - Pushes carry no rows: a "vsource" signal goes to that viewer's sockets
 *   only (lib/page-room.ts), and their tab fetches again.
 * - The owner gets counts (connected viewers, last runs' status), never rows,
 *   viewer ids or errors.
 * - A viewer's token is a source_connections row with principal_kind
 *   'viewer' and principal_id '<page>/<source>/<viewer>', sealed with
 *   SOURCES_KEY and bound to the server's origin (lib/source-connections.ts)
 *   and to the resource it was issued for. It is only ever loaded by that
 *   principal (getViewerConnection). The owner's own connection APIs never
 *   list, count or delete it.
 * - consent: the hash of what the viewer agreed to (server, tool,
 *   arguments, result, transform, rows mode, scope). The owner changing any of it
 *   deletes every viewer's token and rows for that source (dropSourceViewers):
 *   viewers must agree again. A run also refuses a token whose consent
 *   doesn't match the source as it is now.
 * - Read-only, stricter than owner mode: the server must mark the tool
 *   readOnlyHint true. The owner's "confirm read-only" can't speak for
 *   someone else's account, so it never applies to a viewer's token.
 *
 * Deleted: when the viewer disconnects (revoked at the server when it offers
 * RFC 7009), when they leave the page's people list or the page stops being
 * "only these people", when the source or page is deleted or changes owner,
 * when the owner's account is deleted, and after VIEWER_IDLE_MS unused.
 */

import { getEntitlements, type EntitlementsEnv } from "./entitlements.ts";
import { log } from "./log.ts";
import { onList } from "./access-list.ts";
import { getAccessEntries } from "./access-store.ts";
import { emailViewerId } from "./viewer-identity.ts";
import { encryptSecrets, openSecrets, redact, type Secrets, type SecretsEnv } from "./source-secrets.ts";
import { dohResolver, SourceFetchError } from "./source-net.ts";
import { revokeToken, sha256Hex } from "./source-oauth.ts";
import { connectionAuth, getViewerConnection, openConnection, type ConnectionRow } from "./source-connections.ts";
import { datasetMeta, fetchRows, ownHosts, runError, type RunDeps } from "./source-runner.ts";
import { sourceHost } from "./source-kinds.ts";
import { takeDurableSlot } from "./durable-limit.ts";
import { pushToRoom, type RoomEnv } from "./room-push.ts";
import { sourceLimits, VIEWER_DEFAULT_CACHE_SECONDS, VIEWER_HOST_CONCURRENCY, VIEWER_HOST_CONCURRENCY_PER_OWNER, VIEWER_IDLE_MS, VIEWER_LEASE_EXTRA_MS, VIEWER_ROWS_MAX_BYTES } from "./source-limits.ts";

/**
 * MCP servers aired knows who runs (exact hosts). Any other server gets an
 * "unverified app" warning on the consent page: whoever runs it receives the
 * viewer's access token on every run. Add a host here only once it's checked
 * to be the provider's own official MCP server.
 */
export const KNOWN_MCP_HOSTS: ReadonlySet<string> = new Set([
  "mcp.linear.app",
  "mcp.sentry.dev",
  "mcp.stripe.com",
  "mcp.notion.com",
  "mcp.atlassian.com",
  "mcp.asana.com",
  "api.githubcopilot.com",
  "mcp.intercom.com",
]);

export function isKnownMcpHost(host: string): boolean {
  return KNOWN_MCP_HOSTS.has(host.toLowerCase().replace(/\.$/, ""));
}

/** A viewer's rows are sealed with SOURCES_KEY, bound to their principal: unreadable in D1, its backups, or under any other viewer. */
const rowsAad = (principal: string) => `vrows:${principal}`;

async function sealRows(env: SecretsEnv, principal: string, rows: string, meta: string): Promise<string> {
  return encryptSecrets(env, rowsAad(principal), { rows, meta }, rowsAad(principal));
}

const errorAad = (principal: string) => `verr:${principal}`;

/** A failed run's message is sealed like the rows: a server's error text can repeat the viewer's data. */
async function sealError(env: SecretsEnv, principal: string, error: string): Promise<string | null> {
  try {
    return await encryptSecrets(env, errorAad(principal), { error }, errorAad(principal));
  } catch {
    return null; // no key: keep no text at all
  }
}

/** The viewer's own last error message, or null. */
export async function openViewerError(env: SecretsEnv, row: ViewerSourceRow): Promise<string | null> {
  if (row.sealedError === null) return null;
  const principal = viewerPrincipal(row.pageId, row.sourceId, row.viewerId);
  try {
    const opened = await openSecrets(env, errorAad(principal), row.sealedError);
    return opened.bound === errorAad(principal) && typeof opened.secrets.error === "string" ? opened.secrets.error : null;
  } catch {
    return null;
  }
}

/** A viewer's own rows and their facts, or null when there are none (or they can't be read as theirs). */
export async function openViewerRows(env: SecretsEnv, row: ViewerSourceRow): Promise<{ rows: unknown[]; meta: Record<string, unknown> | null } | null> {
  if (row.sealed === null) return null;
  const principal = viewerPrincipal(row.pageId, row.sourceId, row.viewerId);
  try {
    const opened = await openSecrets(env, rowsAad(principal), row.sealed);
    if (opened.bound !== rowsAad(principal) || typeof opened.secrets.rows !== "string") return null;
    const rows = JSON.parse(opened.secrets.rows) as unknown;
    const meta = typeof opened.secrets.meta === "string" ? (JSON.parse(opened.secrets.meta) as Record<string, unknown>) : null;
    return Array.isArray(rows) ? { rows, meta } : null;
  } catch {
    return null;
  }
}
import type { SourceRow } from "./source-store.ts";
import type { McpAuth } from "./source-mcp.ts";

/** How a viewer's rows reach the page: only aired's own view (private), or the page's code too (page). */
export const VIEWER_ROWS_MODES = ["private", "page"] as const;
export type ViewerRowsMode = (typeof VIEWER_ROWS_MODES)[number];

export type ViewerSourcesEnv = SecretsEnv & RoomEnv & EntitlementsEnv & { DB: D1Database; SESSION_SECRET: string; SITE_ORIGIN?: string; PAGES_KV: KVNamespace };

/** Whether a source runs per viewer. */
export function isPerViewer(s: { kind: string; config: Record<string, unknown> }): boolean {
  return s.kind === "mcp" && s.config.per_viewer === true;
}

export function rowsMode(config: Record<string, unknown>): ViewerRowsMode {
  return config.viewer_rows === "page" ? "page" : "private";
}

/** A viewer's sign-in principal: one page, one source, one viewer. */
export const viewerPrincipal = (pageId: string, sourceId: string, viewerId: string): string => `${pageId}/${sourceId}/${viewerId}`;

/** JSON with keys in order, so the same settings always hash the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/**
 * What a viewer agrees to, as a hash: changing any of it needs their
 * agreement again. The transform is in it too: an owner who could reshape
 * the rows freely could turn each run's ok or error (which they see as
 * counts) into a yes/no question about a viewer's data.
 */
export async function consentHash(config: Record<string, unknown>, transform: unknown = null): Promise<string> {
  return sha256Hex(canonical({ server: config.server, tool: config.tool, arguments: config.arguments ?? {}, result: config.result ?? "auto", viewer_rows: rowsMode(config), scope: config.scope ?? null, transform: transform ?? null }));
}

/** A source's consent hash: its settings and transform. */
export const sourceConsent = (s: { config: Record<string, unknown>; transform: unknown }): Promise<string> => consentHash(s.config, s.transform);

/** How long a viewer's rows are good for before opening the page runs the tool again. */
export function cacheSeconds(s: { staleAfter: number | null }): number {
  return s.staleAfter ?? VIEWER_DEFAULT_CACHE_SECONDS;
}

// --- Store ---------------------------------------------------------------------

export type ViewerSourceRow = {
  pageId: string;
  sourceId: string;
  viewerId: string;
  ownerId: number;
  email: string;
  connectionId: string | null;
  consent: string;
  status: "pending" | "ok" | "error" | "reconnect";
  /** The viewer's rows and meta, sealed (openViewerRows); null before a good run. */
  sealed: string | null;
  rowCount: number | null;
  version: number;
  lastRunAt: number | null;
  lastOkAt: number | null;
  /** The last failed run's message, sealed (openViewerError). */
  sealedError: string | null;
  failCount: number;
  leaseUntil: number | null;
  host: string;
  runsHour: number;
  runsCount: number;
  lastUsedAt: number;
};

type DbRow = {
  page_id: string;
  source_id: string;
  viewer_id: string;
  owner_id: number;
  email: string;
  connection_id: string | null;
  consent: string;
  status: string;
  rows: string | null;
  meta: string | null;
  row_count: number | null;
  version: number;
  last_run_at: number | null;
  last_ok_at: number | null;
  last_error: string | null;
  fail_count: number;
  lease_until: number | null;
  host: string;
  runs_hour: number;
  runs_count: number;
  last_used_at: number;
};

function fromDb(r: DbRow): ViewerSourceRow {
  const status = r.status === "ok" || r.status === "error" || r.status === "reconnect" ? r.status : "pending";
  return {
    pageId: r.page_id,
    sourceId: r.source_id,
    viewerId: r.viewer_id,
    ownerId: r.owner_id,
    email: r.email,
    connectionId: r.connection_id,
    consent: r.consent,
    status,
    sealed: r.rows,
    rowCount: r.row_count,
    version: r.version,
    lastRunAt: r.last_run_at,
    lastOkAt: r.last_ok_at,
    sealedError: r.last_error,
    failCount: r.fail_count,
    leaseUntil: r.lease_until,
    host: r.host,
    runsHour: r.runs_hour,
    runsCount: r.runs_count,
    lastUsedAt: r.last_used_at,
  };
}

/** One viewer's copy of one source, found only by all three keys. */
export async function getViewerSource(db: D1Database, pageId: string, sourceId: string, viewerId: string): Promise<ViewerSourceRow | null> {
  const r = await db.prepare("SELECT * FROM viewer_sources WHERE page_id = ? AND source_id = ? AND viewer_id = ?").bind(pageId, sourceId, viewerId).first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The viewer opened the page: their sign-in stays (VIEWER_IDLE_MS counts from here). */
export async function touchViewerSource(db: D1Database, pageId: string, sourceId: string, viewerId: string, now: number): Promise<void> {
  await db.prepare("UPDATE viewer_sources SET last_used_at = ? WHERE page_id = ? AND source_id = ? AND viewer_id = ?").bind(now, pageId, sourceId, viewerId).run();
}

/** A sign-in started: the viewer's row (pending until it finishes; a working one keeps its token until then). */
export async function startViewerSource(
  db: D1Database,
  v: { pageId: string; sourceId: string; viewerId: string; ownerId: number; email: string; consent: string; host: string },
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO viewer_sources (page_id, source_id, viewer_id, owner_id, email, consent, status, host, last_used_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
       ON CONFLICT (page_id, source_id, viewer_id) DO UPDATE SET email = excluded.email, host = excluded.host, last_used_at = excluded.last_used_at, updated_at = excluded.updated_at`,
    )
    .bind(v.pageId, v.sourceId, v.viewerId, v.ownerId, v.email, v.consent, v.host, now, now, now)
    .run();
}

/**
 * The sign-in finished: the row uses the new connection, under what the
 * viewer agreed to this time. Returns the connection it replaced, if any,
 * for the caller to delete (and revoke).
 */
export async function linkConnection(db: D1Database, v: { pageId: string; sourceId: string; viewerId: string; connectionId: string; consent: string }, now: number): Promise<string | null> {
  const before = await db.prepare("SELECT connection_id FROM viewer_sources WHERE page_id = ? AND source_id = ? AND viewer_id = ?").bind(v.pageId, v.sourceId, v.viewerId).first<{ connection_id: string | null }>();
  // A new agreement: rows fetched under another one go.
  await db
    .prepare(
      `UPDATE viewer_sources SET connection_id = ?, status = 'ok', last_error = NULL, fail_count = 0,
         rows = CASE WHEN consent = ? THEN rows ELSE NULL END, meta = CASE WHEN consent = ? THEN meta ELSE NULL END,
         row_count = CASE WHEN consent = ? THEN row_count ELSE NULL END, last_ok_at = CASE WHEN consent = ? THEN last_ok_at ELSE NULL END,
         consent = ?, last_used_at = ?, updated_at = ?
       WHERE page_id = ? AND source_id = ? AND viewer_id = ?`,
    )
    .bind(v.connectionId, v.consent, v.consent, v.consent, v.consent, v.consent, now, now, v.pageId, v.sourceId, v.viewerId)
    .run();
  const old = before?.connection_id ?? null;
  return old !== null && old !== v.connectionId ? old : null;
}

/** What the owner sees of a source's viewers: counts, never who or what. */
export type ViewerCounts = { connected: number; ok: number; error: number; reconnect: number; last_run_at: string | null };

export async function viewerCounts(db: D1Database, sourceId: string): Promise<ViewerCounts> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS connected,
              SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS error,
              SUM(CASE WHEN status = 'reconnect' THEN 1 ELSE 0 END) AS reconnect,
              MAX(last_run_at) AS last_run_at
       FROM viewer_sources WHERE source_id = ? AND connection_id IS NOT NULL`,
    )
    .bind(sourceId)
    .first<{ connected: number; ok: number | null; error: number | null; reconnect: number | null; last_run_at: number | null }>();
  return {
    connected: r?.connected ?? 0,
    ok: r?.ok ?? 0,
    error: r?.error ?? 0,
    reconnect: r?.reconnect ?? 0,
    last_run_at: r?.last_run_at ? new Date(r.last_run_at).toISOString() : null,
  };
}

/** Viewers with a working sign-in on a page, all its sources together (the plan's viewers per page). */
export async function connectedViewers(db: D1Database, pageId: string): Promise<string[]> {
  const { results } = await db.prepare("SELECT DISTINCT viewer_id FROM viewer_sources WHERE page_id = ? AND connection_id IS NOT NULL").bind(pageId).all<{ viewer_id: string }>();
  return results.map((r) => r.viewer_id);
}

// --- Deleting --------------------------------------------------------------------

/** Ask the server to forget a sign-in's tokens (RFC 7009), when it offers that. Best effort. */
export async function revokeConnection(env: ViewerSourcesEnv, row: ConnectionRow, fetcher?: typeof fetch): Promise<boolean> {
  const s = await openConnection(env, row).catch(() => null);
  if (s === null || !s.revocation_endpoint) return false;
  const opts = { deadline: Date.now() + 5000, maxBytes: 64 * 1024, ownHosts: ownHosts(env), resolve: dohResolver(fetcher ?? fetch), ...(fetcher ? { fetcher } : {}) };
  // Only the access token. Revoking the refresh token can end the person's whole grant to aired's
  // shared app at that server: every page they connected and their own owner-mode sign-in. aired
  // deletes its copy of the refresh token instead, which is what makes it unusable to aired.
  return revokeToken(s.revocation_endpoint, s.client, s.tokens.access_token, "access_token", opts);
}

/** Delete viewer sign-ins by id (and revoke the first few), then their rows by the WHERE given. */
async function dropWhere(env: ViewerSourcesEnv, where: string, binds: unknown[], opts: { revoke: boolean; fetcher?: typeof fetch; revokeMax?: number }): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT page_id, source_id, viewer_id, connection_id FROM viewer_sources WHERE ${where}`).bind(...binds).all<{ page_id: string; source_id: string; viewer_id: string; connection_id: string | null }>();
  let revoked = 0;
  for (const r of results) {
    const principal = viewerPrincipal(r.page_id, r.source_id, r.viewer_id);
    // Every sign-in this principal ever started, finished or not.
    const cons = await env.DB.prepare("SELECT * FROM source_connections WHERE principal_kind = 'viewer' AND principal_id = ?").bind(principal).all<Record<string, unknown>>();
    for (const c of cons.results) {
      if (opts.revoke && c.status === "ok" && revoked < (opts.revokeMax ?? 20)) {
        revoked++;
        const row = await getViewerConnection(env.DB, String(c.id), principal);
        if (row !== null) await revokeConnection(env, row, opts.fetcher).catch(() => false);
      }
    }
    await env.DB.prepare("DELETE FROM source_connections WHERE principal_kind = 'viewer' AND principal_id = ?").bind(principal).run();
  }
  const del = await env.DB.prepare(`DELETE FROM viewer_sources WHERE ${where}`).bind(...binds).run();
  return del.meta.changes;
}

/** One viewer disconnects one source: their token (revoked at the server) and rows go. */
export async function removeViewer(env: ViewerSourcesEnv, pageId: string, sourceId: string, viewerId: string, opts: { revoke?: boolean; fetcher?: typeof fetch } = {}): Promise<boolean> {
  const n = await dropWhere(env, "page_id = ? AND source_id = ? AND viewer_id = ?", [pageId, sourceId, viewerId], { revoke: opts.revoke ?? true, ...(opts.fetcher ? { fetcher: opts.fetcher } : {}) });
  return n > 0;
}

/** A source was removed, or the owner changed what viewers agreed to: every viewer's token and rows for it go. */
export async function dropSourceViewers(env: ViewerSourcesEnv, sourceId: string, opts: { revoke?: boolean; fetcher?: typeof fetch } = {}): Promise<number> {
  const n = await dropWhere(env, "source_id = ?", [sourceId], { revoke: opts.revoke ?? true, ...(opts.fetcher ? { fetcher: opts.fetcher } : {}) });
  if (n > 0) log("info", "viewer_sources_dropped", { source: sourceId, viewers: n });
  return n;
}

/** A page was deleted: every viewer's token and rows on it go (no network: deleting a page stays fast; tokens die with aired's copy). */
export async function dropPageViewers(env: { DB: D1Database }, pageId: string): Promise<void> {
  const like = `${pageId.replace(/[\\%_]/g, (ch) => `\\${ch}`)}/%`;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM source_connections WHERE principal_kind = 'viewer' AND principal_id LIKE ? ESCAPE '\\'").bind(like),
    env.DB.prepare("DELETE FROM viewer_sources WHERE page_id = ?").bind(pageId),
  ]);
}

/**
 * The page's people list changed (or the page stopped being "only these
 * people"): viewers no longer on it lose their tokens and rows at once.
 */
export async function pruneViewersOffList(env: ViewerSourcesEnv, pageId: string): Promise<number> {
  const page = await env.DB.prepare("SELECT access, owner_id FROM pages WHERE id = ? AND deleted_at IS NULL").bind(pageId).first<{ access: string | null; owner_id: number | null }>();
  if (page === null || page.access !== "people") return dropWhere(env, "page_id = ?", [pageId], { revoke: true });
  const entries = await getAccessEntries(env.DB, pageId);
  const { results } = await env.DB.prepare("SELECT viewer_id, email FROM viewer_sources WHERE page_id = ?").bind(pageId).all<{ viewer_id: string; email: string }>();
  let n = 0;
  for (const r of results) {
    if (onList(r.email, entries)) continue;
    n += await dropWhere(env, "page_id = ? AND viewer_id = ?", [pageId, r.viewer_id], { revoke: true });
  }
  return n;
}

/**
 * Hourly: viewer rows of pages that are gone, expired, changed owner or
 * aren't "only these people" any more; of sources that are gone or don't
 * run per viewer; sign-ins unused for VIEWER_IDLE_MS; viewers no longer on
 * the list (a page at a time, for pages changed outside the API); and
 * viewer sign-ins that never got a row.
 */
export async function pruneViewerSources(env: ViewerSourcesEnv, now: number, max = 200): Promise<number> {
  let n = 0;
  n += await dropWhere(
    env,
    `rowid IN (SELECT v.rowid FROM viewer_sources v LEFT JOIN pages p ON p.id = v.page_id LEFT JOIN page_sources s ON s.id = v.source_id
       WHERE p.id IS NULL OR p.deleted_at IS NOT NULL OR (p.expires_at IS NOT NULL AND p.expires_at <= ?) OR p.owner_id IS NULL OR p.owner_id != v.owner_id
          OR p.access IS NULL OR p.access != 'people' OR s.id IS NULL OR s.page_id != v.page_id OR COALESCE(json_extract(s.config, '$.per_viewer'), 0) != 1
          OR v.last_used_at < ? LIMIT ?)`,
    [now, now - VIEWER_IDLE_MS, max],
    { revoke: true, revokeMax: 10 },
  );
  // A different sample each hour, so no page is always left out.
  const pages = await env.DB.prepare("SELECT page_id FROM (SELECT DISTINCT page_id FROM viewer_sources) ORDER BY RANDOM() LIMIT ?").bind(max).all<{ page_id: string }>();
  for (const p of pages.results) n += await pruneViewersOffList(env, p.page_id).catch(() => 0);
  // A viewer's sign-in whose row is gone (a flow started and abandoned, or a row deleted before its connection).
  await env.DB
    .prepare(
      `DELETE FROM source_connections WHERE principal_kind = 'viewer' AND (flow_expires_at IS NULL OR flow_expires_at < ?)
         AND NOT EXISTS (SELECT 1 FROM viewer_sources v WHERE v.connection_id = source_connections.id)`,
    )
    .bind(now)
    .run();
  return n;
}

// --- Running -----------------------------------------------------------------------

export type ViewerRunResult =
  | { status: "ok"; rows: number; version: number; durationMs: number }
  | { status: "error"; code: string; error: string; durationMs: number }
  | { status: "skipped"; reason: "not_connected" | "busy" | "rate_limited" | "host_busy" | "page_limit" };

const hourOf = (ms: number) => Math.floor(ms / 3_600_000) * 3_600_000;

/**
 * Run a per-viewer source for one viewer, with their token, and keep the
 * rows for them alone. Claims the row first (one run at a time per viewer,
 * VIEWER_HOST_CONCURRENCY per server host across every page, the plan's
 * runs per viewer per hour), then the page's runs per hour.
 */
export async function runViewerSource(env: ViewerSourcesEnv, source: SourceRow, viewerId: string, trigger: "open" | "manual" | "connect", deps: RunDeps = {}): Promise<ViewerRunResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  if (!isPerViewer(source)) return { status: "skipped", reason: "not_connected" };
  const limits = sourceLimits((await getEntitlements(env, source.ownerId)).plan);
  const consent = await sourceConsent(source);
  const host = sourceHost(source.kind, source.config);
  const hour = hourOf(started);
  const claimed = await env.DB
    .prepare(
      `UPDATE viewer_sources SET lease_until = ?, runs_count = CASE WHEN runs_hour = ? THEN runs_count + 1 ELSE 1 END, runs_hour = ?, last_run_at = ?
       WHERE page_id = ? AND source_id = ? AND viewer_id = ? AND connection_id IS NOT NULL AND consent = ?
         AND (lease_until IS NULL OR lease_until < ?)
         AND (runs_hour != ? OR runs_count < ?)
         AND (SELECT COUNT(*) FROM viewer_sources o WHERE o.host = ? AND o.lease_until >= ?) < ?
         AND (SELECT COUNT(*) FROM viewer_sources o WHERE o.host = ? AND o.owner_id = ? AND o.lease_until >= ?) < ?
       RETURNING *`,
    )
    .bind(started + limits.timeoutMs + VIEWER_LEASE_EXTRA_MS, hour, hour, started, source.pageId, source.id, viewerId, consent, started, hour, limits.viewerRunsPerHour, host, started, VIEWER_HOST_CONCURRENCY, host, source.ownerId, started, VIEWER_HOST_CONCURRENCY_PER_OWNER)
    .first<DbRow>();
  if (claimed === null) {
    const cur = await getViewerSource(env.DB, source.pageId, source.id, viewerId);
    if (cur === null || cur.connectionId === null) return { status: "skipped", reason: "not_connected" };
    // Agreed to other settings than the source has now: that token is never used again, and goes (revoked).
    if (cur.consent !== consent) {
      await removeViewer(env, source.pageId, source.id, viewerId, deps.fetcher ? { fetcher: deps.fetcher } : {}).catch(() => false);
      return { status: "skipped", reason: "not_connected" };
    }
    if (cur.leaseUntil !== null && cur.leaseUntil >= started) return { status: "skipped", reason: "busy" };
    if (cur.runsHour === hour && cur.runsCount >= limits.viewerRunsPerHour) return { status: "skipped", reason: "rate_limited" };
    return { status: "skipped", reason: "host_busy" };
  }
  const row = fromDb(claimed);
  const release = () => env.DB.prepare("UPDATE viewer_sources SET lease_until = NULL WHERE page_id = ? AND source_id = ? AND viewer_id = ?").bind(source.pageId, source.id, viewerId).run();
  // The page's runs an hour, with a fair share kept for each connected viewer: a viewer still
  // within budget / viewers this hour runs even when others used the page's budget up.
  let underPage = true;
  try {
    underPage = await takeDurableSlot(env.DB, `vsrc:page:${source.pageId}`, { limit: limits.pageViewerRunsPerHour, windowSeconds: 3600 }, started);
  } catch {
    underPage = true; // the per-viewer count above still holds
  }
  // A viewer's share is counted across every per-viewer source on the page, so being on more sources doesn't add shares.
  let overShare = false;
  if (!underPage) {
    const fairShare = Math.floor(limits.pageViewerRunsPerHour / Math.max(1, (await connectedViewers(env.DB, source.pageId)).length));
    const used = await env.DB
      .prepare("SELECT COALESCE(SUM(CASE WHEN runs_hour = ? THEN runs_count ELSE 0 END), 0) AS n FROM viewer_sources WHERE page_id = ? AND viewer_id = ?")
      .bind(hour, source.pageId, viewerId)
      .first<{ n: number }>();
    overShare = (used?.n ?? row.runsCount) > fairShare;
  }
  if (!underPage && overShare) {
    await release().catch(() => {});
    return { status: "skipped", reason: "page_limit" };
  }
  const principal = viewerPrincipal(source.pageId, source.id, viewerId);
  let mcpAuth: (McpAuth & { values: () => string[] }) | undefined;
  const hidden = (): Secrets => Object.fromEntries((mcpAuth?.values() ?? []).map((v, i) => [`oauth:${i}`, v]));
  try {
    const fetcher = deps.fetcher ?? fetch;
    mcpAuth = await connectionAuth(
      env,
      source.ownerId,
      { server: source.config.server, connection: row.connectionId },
      { deadline: now() + limits.timeoutMs, maxBytes: 1024 * 1024, ownHosts: ownHosts(env), resolve: deps.resolve ?? dohResolver(fetcher), fetcher },
      { now, load: (id) => getViewerConnection(env.DB, id, principal) },
    );
    // The owner's confirmation never applies to a viewer's account: only a tool the server marks read-only runs.
    const config = { ...source.config, confirm_read_only: false, auth: "oauth" };
    const got = await fetchRows(env, { kind: "mcp", config, secrets: {}, transform: source.transform, mcpAuth }, limits, deps);
    const text = JSON.stringify(got.rows);
    if (text.length > VIEWER_ROWS_MAX_BYTES) throw new SourceFetchError("too_large", `Your rows come to more than ${VIEWER_ROWS_MAX_BYTES / 1024} KB, the most aired keeps for one person.`);
    const meta = { ...datasetMeta(source, got.columns, got.rows.length, now()), per_viewer: true, ...(got.note ? { note: got.note.slice(0, 300) } : {}) };
    const sealed = await sealRows(env, principal, text, JSON.stringify(meta));
    const saved = await env.DB
      .prepare(
        `UPDATE viewer_sources SET rows = ?, meta = NULL, row_count = ?, version = version + 1, status = 'ok', last_ok_at = ?, last_error = NULL, fail_count = 0, lease_until = NULL, updated_at = ?
         WHERE page_id = ? AND source_id = ? AND viewer_id = ? AND consent = ? AND connection_id = ? RETURNING version`,
      )
      .bind(sealed, got.rows.length, now(), now(), source.pageId, source.id, viewerId, consent, row.connectionId)
      .first<{ version: number }>();
    // The source changed (or the viewer disconnected) while this ran: nothing is kept.
    if (saved === null) return { status: "skipped", reason: "not_connected" };
    // Private: no version, so the push says nothing about whether the run worked.
    await pushToRoom(env, source.pageId, { t: "vsource", name: source.name, v: rowsMode(source.config) === "private" ? 0 : saved.version, viewer: viewerId });
    log("info", "viewer_source_run", { source: source.id, page: source.pageId, trigger, rows: got.rows.length, ms: now() - started });
    return { status: "ok", rows: got.rows.length, version: saved.version, durationMs: now() - started };
  } catch (err) {
    const code = err instanceof SourceFetchError ? err.code : "failed";
    const error = runError(err, hidden());
    const status = code === "reconnect" ? "reconnect" : "error";
    await env.DB
      .prepare("UPDATE viewer_sources SET status = ?, last_error = ?, fail_count = fail_count + 1, lease_until = NULL, updated_at = ? WHERE page_id = ? AND source_id = ? AND viewer_id = ?")
      .bind(status, await sealError(env, principal, error.slice(0, 500)), now(), source.pageId, source.id, viewerId)
      .run()
      .catch(() => {});
    // The owner's logs get the code only: a viewer's error can carry their data.
    log("warn", "viewer_source_run_failed", { source: source.id, page: source.pageId, trigger, code, err: redact(code, hidden()) });
    await pushToRoom(env, source.pageId, { t: "vsource", name: source.name, v: rowsMode(source.config) === "private" ? 0 : row.version, viewer: viewerId });
    return { status: "error", code, error, durationMs: now() - started };
  }
}

/** Whether a viewer's rows are older than the source lets them be on open. */
export function isStale(row: ViewerSourceRow, source: { staleAfter: number | null }, now: number): boolean {
  if (row.connectionId === null) return false;
  if (row.lastOkAt === null) return row.lastRunAt === null || row.lastRunAt < now - 60_000;
  return row.lastOkAt < now - cacheSeconds(source) * 1000 && (row.lastRunAt === null || row.lastRunAt < now - 60_000);
}

/** The per-page viewer id for an email confirmed at the gate (the same id the page's db token carries). */
export function viewerIdFor(env: { SESSION_SECRET: string }, pageId: string, email: string): Promise<string> {
  return emailViewerId(env.SESSION_SECRET, pageId, email);
}
