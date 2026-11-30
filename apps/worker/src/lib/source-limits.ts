/**
 * Every limit on data sources, in one place (lib/source-*.ts,
 * routes/sources.ts, routes/data-panel.ts). Docs, llms.txt and the skill
 * state these numbers; test/sources.test.ts ties them to this file.
 *
 * No imports, so tests load it directly.
 */

export type SourcePlan = "free" | "pro";

/** How often a source refreshes on its own. daily and weekly take a UTC time. */
export const SCHEDULE_KINDS = ["manual", "5m", "15m", "hourly", "daily", "weekly"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export type SourcePlanLimits = {
  /** Sources on one page. */
  sourcesPerPage: number;
  /** Sources across all of an account's pages. */
  sourcesPerAccount: number;
  /** The schedules this plan may pick. */
  schedules: readonly ScheduleKind[];
  /** Runs of one source in a UTC day, scheduled and "refresh now" together. */
  refreshesPerDay: number;
  /** Rows a source keeps after its transform (more are cut, with a note in the run). */
  maxRows: number;
  /** Bytes aired reads from a source's answer (all pages of it); more fails the run. */
  maxResponseBytes: number;
  /** How long one run may take, every request in it together. */
  timeoutMs: number;
  /** The shortest "refresh on open if older than", in seconds. */
  minStaleAfter: number;
  /** Sources refreshing every 5 minutes, across all of an account's pages. */
  fastSourcesPerAccount: number;
  /** Runs of all an account's sources in a UTC day, so removing and re-adding a source doesn't reset its count. */
  runsPerDayPerAccount: number;
  /** Per-viewer sources (lib/viewer-sources.ts): viewers connected to one page, all its sources together. */
  viewersPerPage: number;
  /** Runs of one viewer's copy of one source in an hour: on open and refreshes together. */
  viewerRunsPerHour: number;
  /** Runs for all viewers of one page in an hour. */
  pageViewerRunsPerHour: number;
};

export const SOURCE_LIMITS: Record<SourcePlan, SourcePlanLimits> = {
  free: {
    sourcesPerPage: 2,
    sourcesPerAccount: 5,
    schedules: ["manual", "daily", "weekly"],
    refreshesPerDay: 24,
    maxRows: 500,
    maxResponseBytes: 2 * 1024 * 1024,
    timeoutMs: 10_000,
    minStaleAfter: 3600,
    fastSourcesPerAccount: 0,
    runsPerDayPerAccount: 150,
    viewersPerPage: 5,
    viewerRunsPerHour: 6,
    pageViewerRunsPerHour: 60,
  },
  pro: {
    sourcesPerPage: 10,
    sourcesPerAccount: 100,
    schedules: SCHEDULE_KINDS,
    refreshesPerDay: 400,
    maxRows: 10_000,
    maxResponseBytes: 10 * 1024 * 1024,
    timeoutMs: 20_000,
    minStaleAfter: 300,
    fastSourcesPerAccount: 10,
    runsPerDayPerAccount: 5000,
    viewersPerPage: 200,
    viewerRunsPerHour: 30,
    pageViewerRunsPerHour: 1000,
  },
};

/** A viewer's rows are kept for them up to this many bytes of JSON. */
export const VIEWER_ROWS_MAX_BYTES = 512 * 1024;
/** A viewer's sign-in they haven't used (opened the page with it) for this long is deleted, with its rows. */
export const VIEWER_IDLE_MS = 30 * 86_400_000;
/** A per-viewer source with no "refresh on open" setting caches a viewer's rows this long. */
export const VIEWER_DEFAULT_CACHE_SECONDS = 15 * 60;
/** Runs for viewers of one server host at once, across every page and owner: a backstop, well above what a few owners can hold. */
export const VIEWER_HOST_CONCURRENCY = 64;
/** Of those, the most one owner's pages may hold, so one owner can't keep a host busy for everyone else. */
export const VIEWER_HOST_CONCURRENCY_PER_OWNER = 2;
/** How long one viewer run holds its lease beyond the plan's time per run. */
export const VIEWER_LEASE_EXTRA_MS = 5_000;

/** A source's name: what the page reads it by (aired.data.get(name)). */
export const SOURCE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
export const DESCRIPTION_MAX = 200;
/** The kind's settings and its secrets, each as JSON. */
export const CONFIG_MAX_BYTES = 8 * 1024;
export const SECRETS_MAX_BYTES = 8 * 1024;
/** SQL for postgres_http. */
export const SQL_MAX = 4000;
/** Steps in a transform (filters + aggregates + sorts + fields). */
export const TRANSFORM_MAX_STEPS = 50;
/** Columns kept per row; a wider answer keeps the first ones. */
export const MAX_COLUMNS = 100;
/** A cell's text in previews and on the page panel. */
export const CELL_PREVIEW_CHARS = 200;

/** Redirects followed per request, each one checked again (lib/source-net.ts). */
export const MAX_REDIRECTS = 3;
/** Pages of a paginated API (Airtable, Notion, GitHub) read per run. */
export const MAX_API_PAGES = 20;
/**
 * Rows read from a source before a transform that filters or groups them,
 * so a count or a sum covers the whole answer, not just the rows the plan
 * keeps (the answer's byte cap still applies). Without one, a run reads
 * only the rows it keeps.
 */
export const INPUT_MAX_ROWS = 50_000;

// --- MCP sources (lib/source-mcp.ts, lib/source-oauth.ts) --------------------
/**
 * Requests one MCP run (or tool listing) makes to the MCP server: initialize,
 * its notification, tools/list pages, tools/call, a retry after a 401, and
 * closing the session. An OAuth sign-in adds at most two requests to its
 * token endpoint (before the run, and after a 401), inside the run's deadline.
 */
export const MCP_MAX_REQUESTS = 10;
/** Pages of tools/list read while looking for the tool (100 tools a page is typical). */
export const MCP_TOOL_PAGES = 5;
/** An MCP session lives at most this long, inside the run's own deadline. */
export const MCP_SESSION_MS = 20_000;
/** A tool's arguments, as JSON. */
export const MCP_ARGS_MAX_BYTES = 4 * 1024;
/** Tools a listing answers with. */
export const MCP_TOOLS_LISTED = 200;
/** Bytes a listing (or a sign-in step: metadata, registration, tokens) may read. */
export const MCP_META_MAX_BYTES = 1024 * 1024;
/** How long a started sign-in (OAuth) waits for the owner's consent. */
export const MCP_OAUTH_FLOW_SECONDS = 15 * 60;
/** Refresh an OAuth access token this long before it expires. */
export const MCP_REFRESH_EARLY_MS = 5 * 60_000;
/** Connections (signed-in MCP servers) per account. */
export const MCP_CONNECTIONS_PER_ACCOUNT = 20;

// --- The cron (index.ts runDataSources, lib/source-runner.ts) ---------------
/** Due sources a cron run takes. */
export const CRON_BATCH = 30;
/** Sources a cron run fetches at once, so one slow source doesn't hold up the rest. */
export const CRON_CONCURRENCY = 6;
/** Due sources one account gets in a cron run, so one account can't fill the batch. */
export const CRON_PER_OWNER = 5;
/** Sources a cron run fetches from one host at once. */
export const HOST_CONCURRENCY = 2;
/** A cron run starts no new source after this long. */
export const CRON_BUDGET_MS = 90_000;
/** A run holds its source this long; a crashed run's lease simply runs out. */
export const LEASE_MS = 2 * 60_000;
/** After a failed run: wait BACKOFF_BASE_MS × 2^(failures − 1), at most BACKOFF_MAX_MS. */
export const BACKOFF_BASE_MS = 5 * 60_000;
export const BACKOFF_MAX_MS = 24 * 3600_000;
/** Consecutive failures that pause a source's schedule until a run succeeds. */
export const PAUSE_AFTER_FAILURES = 10;
/** Runs kept per source in its history. */
export const RUNS_KEPT = 50;
/** Sources refreshed because a page was opened with stale data, per open. */
export const OPEN_REFRESH_MAX = 3;

// --- Owner API ---------------------------------------------------------------
/** "Refresh now" and "test" calls per account an hour, over every source. */
export const MANUAL_RUNS_PER_HOUR = { limit: 120, windowSeconds: 3600 } as const;
/** Rows a test (preview before saving) answers with. */
export const TEST_PREVIEW_ROWS = 20;

// --- The page's Data panel and downloads (routes/data-panel.ts) ---------------
/** Rows of each dataset in the panel's preview. */
export const PANEL_PREVIEW_ROWS = 20;
/** Dataset and table downloads per network per page an hour. */
export const DOWNLOADS_PER_HOUR = { limit: 60, windowSeconds: 3600 } as const;
/** A table the page sends to be turned into a file. */
export const TABLE_MAX_ROWS = 20_000;
export const TABLE_MAX_COLUMNS = 100;
export const TABLE_MAX_BYTES = 2 * 1024 * 1024;
/** How long a table's download link works (one use). */
export const TABLE_LINK_SECONDS = 120;

/** The limits a plan gets; Pro and Team get Pro's, anything else is Free. */
export function sourceLimits(plan: string): SourcePlanLimits {
  return plan === "pro" || plan === "team" ? SOURCE_LIMITS.pro : SOURCE_LIMITS.free;
}
