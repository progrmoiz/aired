/**
 * The kinds of data source: what settings and secrets each takes, how it's
 * fetched, how its answer becomes rows, and the one-line summary the page's
 * Data panel shows (never anything secret).
 *
 *   url            GET a JSON or CSV URL; secret headers (Authorization, X-Api-Key…).
 *   google_sheet   A sheet's "Publish to web" CSV link, or the sheet's own URL
 *                  (turned into its CSV export; the sheet must be shared so
 *                  anyone with the link can view).
 *   airtable       base, table, view; a personal access token (read scope).
 *   notion         a database id, an optional filter; an integration token.
 *   github         a repo's stats, issues or releases; an optional token.
 *   postgres_http  read-only SQL over HTTP: Neon's /sql endpoint (in a
 *                  read-only transaction) with a connection string, or
 *                  Supabase's REST endpoint (GET only) with a read-only key.
 *   mcp            one read-only tool on a remote MCP server (Streamable
 *                  HTTP), called as the owner: no auth, a token or custom
 *                  header (bound to the server's origin), or an OAuth
 *                  connection (lib/source-connections.ts). lib/source-mcp.ts.
 *
 * Every request goes through safeFetch (lib/source-net.ts).
 */

import { checkSourceUrl, safeFetch, SourceFetchError, type SafeFetchOptions } from "./source-net.ts";
import { csvToRows } from "./table-file.ts";
import { getPath, type Row } from "./source-transform.ts";
import { MAX_API_PAGES, SQL_MAX } from "./source-limits.ts";
import type { Secrets } from "./source-secrets.ts";
import { MCP_ARGS_MAX_BYTES } from "./source-limits.ts";
import { noAuth, RESULT_MODES, runMcpTool, staticAuth, type McpAuth, type ResultMode } from "./source-mcp.ts";
import { maskSecretPath } from "./source-mask.ts";
import { readScopes } from "./source-oauth.ts";
export { looksSecretPath, maskSecretPath, secretSegment } from "./source-mask.ts";

export const SOURCE_KINDS = ["url", "google_sheet", "airtable", "notion", "github", "postgres_http", "mcp"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export type KindConfig = Record<string, unknown>;

export type ParsedKind = { ok: true; config: KindConfig; secrets: Secrets } | { ok: false; error: string; field?: string };

/** What a fetch gives back: the answer as rows or JSON (the transform's input) and bytes read. */
export type Fetched = { data: unknown; bytes: number; note?: string };

export type FetchContext = SafeFetchOptions & {
  /** Rows to read: CSV parsing and pagination stop once there are this many. */
  maxRows: number;
  /** Bytes left for the run; each request takes from it. */
  bytesLeft: { n: number };
  /** An mcp source's OAuth sign-in (lib/source-connections.ts); the other auth modes need none. */
  mcpAuth?: McpAuth;
  /** Whether the transform picks the rows itself (transform.root), so an mcp answer isn't unwrapped. */
  rootSet?: boolean;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 500): string | null => (typeof v === "string" && v.trim() !== "" && v.length <= max ? v.trim() : null);

const SECRET_PARTS = new Set(["key", "apikey", "token", "secret", "sig", "signature", "credential", "credentials", "password", "passwd", "pass", "pwd", "session", "sessionid", "auth", "authorization", "jwt", "bearer", "otp"]);

/** A query parameter whose value is likely a credential: any name part like key, token, secret, sig, or an X-Amz-/X-Goog- signing parameter. */
export function secretParam(name: string): boolean {
  if (/^x-(amz|goog)-/i.test(name)) return true;
  return name
    .split(/[-_.\s]|(?<=[a-z])(?=[A-Z])/)
    .some((part) => SECRET_PARTS.has(part.toLowerCase()));
}
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "cookie", "upgrade", "te", "trailer", "keep-alive", "proxy-authorization", "cf-connecting-ip", "x-forwarded-for", "x-real-ip"]);

function secretsFrom(v: unknown, allowed: readonly string[]): Secrets | string {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) return "secrets must be an object";
  const out: Secrets = {};
  for (const [k, val] of Object.entries(v)) {
    if (!allowed.includes(k) && !(allowed.includes("header:*") && k.startsWith("header:")) && !(allowed.includes("query:*") && k.startsWith("query:"))) return `unknown secret "${k}"`;
    if (val === null || val === "") continue;
    if (typeof val !== "string" || val.length > 4000 || /[\r\n\u0000]/.test(val)) return `secret "${k}" must be a single-line string`;
    if (k.startsWith("header:")) {
      const name = k.slice(7);
      if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) return `"${name}" can't be sent as a header`;
    }
    if (k.startsWith("query:") && !/^[A-Za-z0-9_.-]{1,64}$/.test(k.slice(6))) return `"${k.slice(6)}" isn't a query parameter name`;
    out[k] = val;
  }
  return out;
}

// --- Per kind: settings ------------------------------------------------------------

const SHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

/** A Google Sheets URL as its CSV export URL, or null when it isn't one. */
export function sheetCsvUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "docs.google.com") return null;
  // Published to the web: /spreadsheets/d/e/<pub id>/pub?output=csv (or pubhtml).
  const pub = /^\/spreadsheets\/d\/e\/([A-Za-z0-9_-]{20,200})\/pub(?:html)?$/.exec(u.pathname);
  if (pub) {
    const out = new URL(`https://docs.google.com/spreadsheets/d/e/${pub[1]}/pub`);
    out.searchParams.set("output", "csv");
    const gid = u.searchParams.get("gid");
    if (gid && /^\d{1,12}$/.test(gid)) out.searchParams.set("gid", gid);
    const single = u.searchParams.get("single");
    if (single === "true") out.searchParams.set("single", "true");
    return out.toString();
  }
  // The sheet itself: /spreadsheets/d/<id>/edit#gid=123 → /export?format=csv&gid=123.
  const own = /^\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(u.pathname);
  if (own && SHEET_ID.test(own[1]!)) {
    const gid = /(?:^|[#&?])gid=(\d{1,12})/.exec(u.hash + "&" + u.search)?.[1];
    return `https://docs.google.com/spreadsheets/d/${own[1]}/export?format=csv${gid ? `&gid=${gid}` : ""}`;
  }
  return null;
}

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const AIRTABLE_BASE = /^app[A-Za-z0-9]{14}$/;
const NOTION_ID = /^[0-9a-f]{32}$/;

/** A Notion database id from an id with or without dashes, or a notion.so URL. */
export function notionId(raw: string): string | null {
  const m = /([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})(?:[?#]|$)/i.exec(raw.trim());
  if (!m) return null;
  const id = m[1]!.replace(/-/g, "").toLowerCase();
  return NOTION_ID.test(id) ? id : null;
}

// Statements that only start a statement (VACUUM, SET, COPY…) are already
// ruled out by the one-statement, must-start-with-SELECT rule; these are
// the words that write from inside one (a data-modifying WITH, SELECT INTO).
const SQL_DENY = /\b(insert|update|delete|merge|into|drop|alter|create|truncate|grant|revoke|execute)\b/i;
const SQL_DENY_FUNCS = /\b(pg_sleep\w*|dblink\w*|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|lo_\w+|pg_terminate_backend|pg_cancel_backend|set_config|pg_advisory\w*|pg_reload_conf|pg_rotate_logfile|nextval|setval|txid_current|pg_logical\w*|pg_switch_wal|query_to_xml\w*|xpath\w*)\s*\(/i;

/** SQL with its strings, quoted names and comments blanked out, for the keyword checks. */
function sqlSkeleton(sql: string): string | null {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
    } else if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 1;
      out += " ";
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) j++;
          else break;
        }
      }
      if (j >= sql.length) return null;
      out += ch === "'" ? "''" : '""';
      i = j;
    } else if (ch === "$") {
      // Dollar quoting ($$ … $$, $tag$ … $tag$) hides statements: not allowed.
      if (/^\$[A-Za-z_]*\$/.test(sql.slice(i))) return null;
      out += ch;
    } else if ((ch === "E" || ch === "e") && next === "'") {
      out += ch;
    } else out += ch;
  }
  return out;
}

/**
 * Read-only SQL: one SELECT (or WITH … SELECT, VALUES, TABLE, EXPLAIN
 * without ANALYZE, SHOW), no statement that writes or changes the session,
 * no SELECT INTO, no row locks, no functions that touch files, the server
 * or sequences. The database is asked for a read-only transaction too
 * (Neon), so a check this misses still can't write.
 */
export function readOnlySql(sql: string): { ok: true; sql: string } | { ok: false; error: string } {
  const trimmed = sql.trim().replace(/;\s*$/, "");
  if (trimmed === "" || trimmed.length > SQL_MAX) return { ok: false, error: `sql must be 1 to ${SQL_MAX} characters` };
  const skel = sqlSkeleton(trimmed);
  if (skel === null) return { ok: false, error: "The SQL has an unclosed quote or comment, or dollar quoting." };
  if (skel.includes(";")) return { ok: false, error: "Send one statement (no ;)." };
  // "pg_sleep"(1): a quoted name hides a function from the checks below.
  if (/""\s*\(/.test(skel)) return { ok: false, error: "Call functions by their plain name, not a quoted one." };
  if (!/^\s*(select|with|values|table|explain|show)\b/i.test(skel)) return { ok: false, error: "Only read-only SQL: start with SELECT, WITH, VALUES, TABLE, EXPLAIN or SHOW." };
  if (/^\s*explain\b[^]*\banalyze\b/i.test(skel)) return { ok: false, error: "EXPLAIN ANALYZE runs the statement; use EXPLAIN." };
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(skel)) return { ok: false, error: "Row locks (FOR UPDATE / FOR SHARE) aren't read-only." };
  const deny = SQL_DENY.exec(skel);
  if (deny) return { ok: false, error: `Only read-only SQL: "${deny[1]!.toUpperCase()}" isn't allowed.` };
  const fn = SQL_DENY_FUNCS.exec(skel);
  if (fn) return { ok: false, error: `${fn[1]} isn't allowed in a source's SQL.` };
  return { ok: true, sql: trimmed };
}

/** A Neon connection string's host, or null. */
function neonHost(conn: string): string | null {
  try {
    const u = new URL(conn.replace(/^postgres(ql)?:/, "https:"));
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.neon\.tech$/i.test(u.hostname) ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** A Supabase key that bypasses row level security: a service_role JWT or an sb_secret_ key. */
export function supabaseServiceKey(key: string): boolean {
  if (key.startsWith("sb_secret_")) return true;
  const parts = key.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(atob(parts[1]!.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (parts[1]!.length % 4)) % 4))) as { role?: unknown };
    return payload.role === "service_role";
  } catch {
    return false;
  }
}

const SUPABASE_URL = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/;
/** An MCP tool's name (the spec's characters, plus /). */
export const MCP_TOOL_NAME = /^[A-Za-z0-9_.\/-]{1,128}$/;
export const CONNECTION_ID = /^con_[A-Za-z0-9_-]{12}$/;
export const MCP_AUTH = ["none", "token", "oauth"] as const;
/** Headers an mcp source's own secrets can't set: the protocol's. */
const MCP_RESERVED_HEADERS = new Set(["mcp-session-id", "mcp-protocol-version", "accept", "content-type", "last-event-id"]);
/** aired's own hosts, always refused for an MCP server (its own MCP included). */
const AIRED_HOSTS = ["aired.sh"];
const PG_IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Check a kind's settings and secrets as sent; the secrets come back separately. */
export function parseKind(kind: string, configRaw: unknown, secretsRaw: unknown, opts: { requireSecrets: boolean; ownHosts?: readonly string[] }): ParsedKind {
  const c = isObj(configRaw) ? configRaw : configRaw === undefined || configRaw === null ? {} : null;
  if (c === null) return { ok: false, error: "config must be an object", field: "config" };
  const sec = (allowed: readonly string[]) => secretsFrom(secretsRaw, allowed);
  switch (kind) {
    case "url": {
      const url = str(c.url, 2000);
      if (url === null) return { ok: false, error: "url needs config.url", field: "config.url" };
      const format = c.format ?? "auto";
      if (format !== "auto" && format !== "json" && format !== "csv") return { ok: false, error: "config.format is auto, json or csv", field: "config.format" };
      const checked = checkSourceUrl(url);
      if (!checked.ok) return { ok: false, error: checked.error, field: "config.url" };
      const parsed = checked.url;
      // A key in the URL would be shown back to the owner and kept in plain text: it goes in secrets.
      for (const name of parsed.searchParams.keys()) {
        if (secretParam(name)) return { ok: false, error: `Put the ${name} parameter in secrets as "query:${name}", not in the URL, so it's stored encrypted.`, field: "config.url" };
      }
      const s = sec(["header:*", "query:*"]);
      if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
      if (Object.keys(s).length > 10) return { ok: false, error: "up to 10 secret headers and query parameters", field: "secrets" };
      return { ok: true, config: { url, format }, secrets: s };
    }
    case "google_sheet": {
      const url = str(c.url, 2000);
      if (url === null || sheetCsvUrl(url) === null) return { ok: false, error: "google_sheet needs config.url: a docs.google.com/spreadsheets link (shared so anyone with the link can view, or published to the web)", field: "config.url" };
      return { ok: true, config: { url }, secrets: {} };
    }
    case "airtable": {
      const base = str(c.base, 40);
      const table = str(c.table, 200);
      const view = c.view === undefined || c.view === null || c.view === "" ? null : str(c.view, 200);
      if (base === null || !AIRTABLE_BASE.test(base)) return { ok: false, error: "airtable needs config.base: the base id (app…)", field: "config.base" };
      if (table === null) return { ok: false, error: "airtable needs config.table: a table name or id", field: "config.table" };
      if (c.view !== undefined && c.view !== null && c.view !== "" && view === null) return { ok: false, error: "config.view must be a view name or id", field: "config.view" };
      const s = sec(["token"]);
      if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
      if (opts.requireSecrets && !s.token) return { ok: false, error: "airtable needs secrets.token: a personal access token with data.records:read", field: "secrets.token" };
      return { ok: true, config: { base, table, ...(view ? { view } : {}) }, secrets: s };
    }
    case "notion": {
      const id = typeof c.database_id === "string" ? notionId(c.database_id) : null;
      if (id === null) return { ok: false, error: "notion needs config.database_id: the database's id or URL", field: "config.database_id" };
      if (c.filter !== undefined && c.filter !== null && (!isObj(c.filter) || JSON.stringify(c.filter).length > 4000)) return { ok: false, error: "config.filter must be a Notion filter object", field: "config.filter" };
      const s = sec(["token"]);
      if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
      if (opts.requireSecrets && !s.token) return { ok: false, error: "notion needs secrets.token: an internal integration token shared with the database", field: "secrets.token" };
      return { ok: true, config: { database_id: id, ...(isObj(c.filter) ? { filter: c.filter } : {}) }, secrets: s };
    }
    case "github": {
      const repo = str(c.repo, 201);
      if (repo === null || !REPO.test(repo) || repo.split("/").some((part) => part.startsWith("."))) return { ok: false, error: "github needs config.repo: owner/name", field: "config.repo" };
      const resource = c.resource ?? "stats";
      if (resource !== "stats" && resource !== "issues" && resource !== "releases") return { ok: false, error: "config.resource is stats, issues or releases", field: "config.resource" };
      const state = c.state ?? "open";
      if (state !== "open" && state !== "closed" && state !== "all") return { ok: false, error: "config.state is open, closed or all", field: "config.state" };
      const s = sec(["token"]);
      if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
      return { ok: true, config: { repo, resource, ...(resource === "issues" ? { state } : {}) }, secrets: s };
    }
    case "postgres_http": {
      const provider = c.provider;
      if (provider === "neon") {
        const sql = typeof c.sql === "string" ? readOnlySql(c.sql) : { ok: false as const, error: "postgres_http needs config.sql" };
        if (!sql.ok) return { ok: false, error: sql.error, field: "config.sql" };
        const s = sec(["connection_string"]);
        if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
        if (opts.requireSecrets && !s.connection_string) return { ok: false, error: "neon needs secrets.connection_string (use a read-only role)", field: "secrets.connection_string" };
        const host = s.connection_string ? neonHost(s.connection_string) : null;
        if (s.connection_string && host === null) return { ok: false, error: "secrets.connection_string must be a Neon connection string (…neon.tech)", field: "secrets.connection_string" };
        return { ok: true, config: { provider, sql: sql.sql, ...(host ? { host } : typeof c.host === "string" ? { host: c.host } : {}) }, secrets: s };
      }
      if (provider === "supabase") {
        const url = str(c.url, 200);
        if (url === null || !SUPABASE_URL.test(url)) return { ok: false, error: "supabase needs config.url: https://<project>.supabase.co", field: "config.url" };
        const table = str(c.table, 63);
        if (table === null || !PG_IDENT.test(table)) return { ok: false, error: "supabase needs config.table: a table or view name", field: "config.table" };
        const select = c.select === undefined || c.select === null || c.select === "" ? "*" : str(c.select, 1000);
        if (select === null || /[\r\n&?#]/.test(select)) return { ok: false, error: "config.select is a PostgREST select list, like id,name,total", field: "config.select" };
        const query = c.query === undefined || c.query === null || c.query === "" ? "" : str(c.query, 1000);
        if (query === null || /[\r\n#]/.test(query) || /(^|&)(select)=/.test(query)) return { ok: false, error: "config.query is PostgREST filters, like status=eq.open&order=created_at.desc", field: "config.query" };
        const s = sec(["key"]);
        if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
        if (opts.requireSecrets && !s.key) return { ok: false, error: "supabase needs secrets.key: the anon key or a read-only role's key (row level security applies)", field: "secrets.key" };
        if (s.key && supabaseServiceKey(s.key)) return { ok: false, error: "That's a Supabase service_role (secret) key: it skips row level security and can read everything. Use the anon (publishable) key or a read-only role's key.", field: "secrets.key" };
        return { ok: true, config: { provider, url: url.replace(/\/$/, ""), table, select, ...(query ? { query } : {}) }, secrets: s };
      }
      return { ok: false, error: "postgres_http needs config.provider: neon or supabase", field: "config.provider" };
    }
    case "mcp": {
      const server = str(c.server, 2000);
      if (server === null) return { ok: false, error: "mcp needs config.server: the MCP server's https address (Streamable HTTP, often ending in /mcp)", field: "config.server" };
      const checked = checkSourceUrl(server, [...AIRED_HOSTS, ...(opts.ownHosts ?? [])]);
      if (!checked.ok) return { ok: false, error: checked.error, field: "config.server" };
      if (checked.url.hash !== "") return { ok: false, error: "config.server can't have a #fragment", field: "config.server" };
      for (const name of checked.url.searchParams.keys()) {
        if (secretParam(name)) return { ok: false, error: `Put the ${name} parameter in a secret header, not in the server address, so it's stored encrypted.`, field: "config.server" };
      }
      const tool = str(c.tool, 128);
      if (tool === null || !MCP_TOOL_NAME.test(tool)) return { ok: false, error: "mcp needs config.tool: the tool's name (list them first: aired source tools <server>)", field: "config.tool" };
      const args = c.arguments === undefined || c.arguments === null ? {} : c.arguments;
      if (!isObj(args)) return { ok: false, error: "config.arguments must be an object: the tool's arguments", field: "config.arguments" };
      if (JSON.stringify(args).length > MCP_ARGS_MAX_BYTES) return { ok: false, error: `config.arguments is up to ${MCP_ARGS_MAX_BYTES / 1024} KB of JSON`, field: "config.arguments" };
      const result = c.result ?? "auto";
      if (!(RESULT_MODES as readonly unknown[]).includes(result)) return { ok: false, error: "config.result is auto, structured, json or csv", field: "config.result" };
      if (c.confirm_read_only !== undefined && typeof c.confirm_read_only !== "boolean") return { ok: false, error: "config.confirm_read_only is true or false", field: "config.confirm_read_only" };
      const s = sec(["token", "header:*"]);
      if (typeof s === "string") return { ok: false, error: s, field: "secrets" };
      for (const k of Object.keys(s)) {
        if (k.startsWith("header:") && MCP_RESERVED_HEADERS.has(k.slice(7).toLowerCase())) return { ok: false, error: `"${k.slice(7)}" is set by aired itself`, field: "secrets" };
      }
      if (Object.keys(s).length > 5) return { ok: false, error: "up to 5 secret headers", field: "secrets" };
      const connection = c.connection === undefined || c.connection === null || c.connection === "" ? null : c.connection;
      if (connection !== null && (typeof connection !== "string" || !CONNECTION_ID.test(connection))) return { ok: false, error: "config.connection is a connection id (con_…), from aired source connect", field: "config.connection" };
      const auth = c.auth ?? (connection !== null || c.per_viewer === true ? "oauth" : Object.keys(s).length > 0 ? "token" : "none");
      if (!(MCP_AUTH as readonly unknown[]).includes(auth)) return { ok: false, error: "config.auth is none, token or oauth", field: "config.auth" };
      if (auth !== "token" && Object.keys(s).length > 0) return { ok: false, error: "secrets are for config.auth token (a token or custom header); an OAuth connection keeps its own", field: "secrets" };
      if (auth !== "oauth" && connection !== null) return { ok: false, error: "config.connection is for config.auth oauth", field: "config.connection" };
      if (auth === "token" && opts.requireSecrets && Object.keys(s).length === 0) return { ok: false, error: "mcp with auth token needs secrets.token (sent as Authorization: Bearer) or a secret header (\"header:<Name>\")", field: "secrets.token" };
      const confirmedAt = typeof c.confirmed_at === "string" && c.confirmed_at.length <= 40 && !Number.isNaN(Date.parse(c.confirmed_at)) ? c.confirmed_at : null;
      // Each viewer connects their own account (lib/viewer-sources.ts): OAuth only, with no
      // connection of the owner's, and only a tool the server itself marks read-only.
      if (c.per_viewer !== undefined && typeof c.per_viewer !== "boolean") return { ok: false, error: "config.per_viewer is true or false", field: "config.per_viewer" };
      const perViewer = c.per_viewer === true;
      if (c.viewer_rows !== undefined && c.viewer_rows !== "private" && c.viewer_rows !== "page") return { ok: false, error: "config.viewer_rows is private (only aired's own view shows a viewer's rows) or page (the page's code gets them too)", field: "config.viewer_rows" };
      if (!perViewer && c.viewer_rows !== undefined) return { ok: false, error: "config.viewer_rows is for config.per_viewer true", field: "config.viewer_rows" };
      if (c.scope !== undefined && c.scope !== null && (typeof c.scope !== "string" || c.scope.length > 500 || !/^[\x21\x23-\x5b\x5d-\x7e]{1,100}( [\x21\x23-\x5b\x5d-\x7e]{1,100})*$/.test(c.scope))) return { ok: false, error: "config.scope is space-separated OAuth scopes", field: "config.scope" };
      if (!perViewer && c.scope !== undefined && c.scope !== null) return { ok: false, error: "config.scope is for config.per_viewer true (the owner's own sign-in takes its scope when connecting)", field: "config.scope" };
      if (perViewer) {
        if (auth !== "oauth" || Object.keys(s).length > 0) return { ok: false, error: "config.per_viewer needs config.auth oauth: each viewer signs in with their own account", field: "config.auth" };
        if (connection !== null) return { ok: false, error: "config.per_viewer uses each viewer's own sign-in, never config.connection", field: "config.connection" };
        if (c.confirm_read_only === true) return { ok: false, error: "config.per_viewer only runs tools the server marks read-only: your confirmation can't speak for a viewer's account", field: "config.confirm_read_only" };
        // Only read scopes on someone else's account: each one must say it reads (issues:read, read, org.read…).
        // A broad scope that doesn't (repo, a Google API URL, mcp) isn't asked of viewers.
        if (typeof c.scope === "string" && readScopes(c.scope) !== c.scope.split(" ").join(" ")) return { ok: false, error: "config.scope can only ask viewers for read scopes, each naming read (like issues:read)", field: "config.scope" };
      }
      return {
        ok: true,
        config: {
          server,
          tool,
          arguments: args,
          result,
          auth,
          ...(connection !== null ? { connection } : {}),
          ...(c.confirm_read_only === true ? { confirm_read_only: true, ...(confirmedAt ? { confirmed_at: confirmedAt } : {}) } : {}),
          ...(perViewer ? { per_viewer: true, viewer_rows: c.viewer_rows === "page" ? "page" : "private", ...(typeof c.scope === "string" ? { scope: c.scope } : {}) } : {}),
        },
        secrets: s,
      };
    }
    default:
      return { ok: false, error: `kind must be one of ${SOURCE_KINDS.join(", ")}`, field: "kind" };
  }
}

/**
 * Where a source's secrets may go: the origin of a url (or Supabase)
 * source, the Airtable base, Notion database or GitHub repo. A change of
 * binding means the saved secrets don't follow (lib/source-secrets.ts).
 * Neon's host is part of the secret itself.
 */
export function secretBinding(kind: string, config: KindConfig): string {
  const origin = (raw: unknown) => {
    try {
      return new URL(String(raw)).origin;
    } catch {
      return String(raw);
    }
  };
  switch (kind) {
    case "url":
      return origin(config.url);
    case "airtable":
      return `airtable:${config.base}`;
    case "notion":
      return `notion:${config.database_id}`;
    case "github":
      return `github:${String(config.repo).toLowerCase()}`;
    case "postgres_http":
      return config.provider === "supabase" ? `supabase:${origin(config.url)}` : "neon";
    case "mcp": {
      // A token goes to this server's address only: another path on the same host asks for it again.
      try {
        const u = new URL(String(config.server));
        return `mcp:${u.origin}${u.pathname.replace(/\/+$/, "") || "/"}`;
      } catch {
        return `mcp:${String(config.server)}`;
      }
    }
    default:
      return kind;
  }
}

/** The host a source's requests go to, for the cron's per-host limit. */
export function sourceHost(kind: string, config: KindConfig): string {
  const host = (raw: unknown) => {
    try {
      return new URL(String(raw)).hostname;
    } catch {
      return "";
    }
  };
  switch (kind) {
    case "url":
      return host(config.url);
    case "google_sheet":
      return "docs.google.com";
    case "airtable":
      return "api.airtable.com";
    case "notion":
      return "api.notion.com";
    case "github":
      return "api.github.com";
    case "postgres_http":
      return config.provider === "supabase" ? host(config.url) : String(config.host ?? "neon");
    case "mcp":
      return host(config.server);
    default:
      return kind;
  }
}

/** A binding in words, for "send its secrets again for …". */
export function bindingLabel(binding: string): string {
  if (binding.startsWith("mcp:")) return maskSecretPath(binding.slice(4));
  const m = /^(?:https?:\/\/)(.+)$/.exec(binding);
  if (m) return m[1]!;
  return binding.replace(/^(\w+):/, "$1 ");
}

/** Which secrets a kind can't run without (beyond what's optional). */
export function missingSecret(kind: string, config: KindConfig, secrets: Secrets): string | null {
  if ((kind === "airtable" || kind === "notion") && !secrets.token) return "token";
  if (kind === "postgres_http" && config.provider === "neon" && !secrets.connection_string) return "connection_string";
  if (kind === "postgres_http" && config.provider === "supabase" && !secrets.key) return "key";
  if (kind === "mcp" && config.auth === "token" && !secrets.token && !Object.keys(secrets).some((k) => k.startsWith("header:"))) return "token";
  return null;
}

/** The non-secret line the Data panel shows, like "Airtable · Sales · Grid view". */
export function sourceSummary(kind: string, config: KindConfig): string {
  const host = (raw: unknown) => {
    try {
      return new URL(String(raw)).hostname;
    } catch {
      return "";
    }
  };
  switch (kind) {
    case "url":
      return `URL · ${host(config.url)}`;
    case "google_sheet":
      return "Google Sheets";
    case "airtable":
      return ["Airtable", String(config.table ?? ""), config.view ? String(config.view) : null].filter(Boolean).join(" · ");
    case "notion":
      return "Notion database";
    case "github":
      return `GitHub · ${config.repo} · ${config.resource === "issues" ? `${config.state ?? "open"} issues` : config.resource}`;
    case "postgres_http":
      return config.provider === "supabase" ? `Supabase · ${config.table}` : "Neon · SQL query";
    case "mcp":
      return [`MCP`, host(config.server), String(config.tool ?? ""), config.confirm_read_only === true ? "owner confirmed read-only" : null, config.per_viewer === true ? "each viewer's own account" : null].filter(Boolean).join(" · ");
    default:
      return kind;
  }
}

// --- Per kind: fetching ------------------------------------------------------------

async function get(ctx: FetchContext, url: string, headers: Record<string, string>, init: RequestInit = {}) {
  const res = await safeFetch(url, { ...init, headers }, { ...ctx, maxBytes: ctx.bytesLeft.n });
  ctx.bytesLeft.n -= res.bytes;
  return res;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceFetchError("http_error", `${what} didn't answer with JSON.`);
  }
}

/**
 * Whether an answer is CSV. A JSON content type, or a body that parses as
 * a JSON object or list, is JSON even when served as text/plain (GitHub's
 * raw files are); a CSV type or a .csv/.tsv URL is CSV; otherwise JSON-looking
 * text is JSON and the rest CSV.
 */
function looksCsv(contentType: string | null, url: string, text: string): boolean {
  if (contentType && /json/i.test(contentType)) return false;
  const t = text.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      JSON.parse(text);
      return false;
    } catch {
      // not JSON after all: a CSV whose first cell starts with a bracket
    }
  }
  if (contentType && /csv|tab-separated/i.test(contentType)) return true;
  if (/\.(csv|tsv)(\?|$)/i.test(url)) return true;
  return !(t.startsWith("{") || t.startsWith("["));
}

/** Notion property values as plain values: text, numbers, dates, names. */
export function notionValue(p: unknown): unknown {
  if (!isObj(p)) return null;
  const v = p[p.type as string];
  const text = (list: unknown) => (Array.isArray(list) ? list.map((t) => (isObj(t) ? String(t.plain_text ?? "") : "")).join("") : "");
  switch (p.type) {
    case "title":
    case "rich_text":
      return text(v);
    case "number":
    case "checkbox":
    case "url":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return v ?? null;
    case "select":
    case "status":
      return isObj(v) ? String(v.name ?? "") : null;
    case "multi_select":
      return Array.isArray(v) ? v.map((o) => (isObj(o) ? String(o.name ?? "") : "")).join(", ") : null;
    case "date":
      return isObj(v) ? (v.end ? `${v.start} → ${v.end}` : (v.start ?? null)) : null;
    case "people":
      return Array.isArray(v) ? v.map((u) => (isObj(u) ? String(u.name ?? "") : "")).filter(Boolean).join(", ") : null;
    case "created_by":
    case "last_edited_by":
      return isObj(v) ? (v.name ?? null) : null;
    case "relation":
      return Array.isArray(v) ? v.length : 0;
    case "files":
      return Array.isArray(v) ? v.length : 0;
    case "formula":
      return isObj(v) ? (v[v.type as string] ?? null) : null;
    case "rollup":
      if (!isObj(v)) return null;
      if (v.type === "array") return Array.isArray(v.array) ? v.array.length : 0;
      return v[v.type as string] ?? null;
    case "unique_id":
      return isObj(v) ? `${v.prefix ? `${v.prefix}-` : ""}${v.number}` : null;
    default:
      return null;
  }
}

const GITHUB_HEADERS = (secrets: Secrets): Record<string, string> => ({
  Accept: "application/vnd.github+json",
  "User-Agent": "aired-data-sources",
  "X-GitHub-Api-Version": "2022-11-28",
  ...(secrets.token ? { Authorization: `Bearer ${secrets.token}` } : {}),
});

function nextLink(link: string | null): string | null {
  if (!link) return null;
  const m = /<([^>]+)>;\s*rel="next"/.exec(link);
  return m ? m[1]! : null;
}

/** CSV rows, at most `max`, saying so when the file had more. */
function csvRows(text: string, max: number, bytes: number): Fetched {
  const rows = csvToRows(text, max + 1);
  if (rows.length <= max) return { data: rows, bytes };
  return { data: rows.slice(0, max), bytes, note: `Read the first ${max} rows; the file has more.` };
}

const MORE = (n: number) => `Read the first ${n} records; the source has more.`;

/** Fetch a source and give its answer back as the transform's input. */
export async function fetchSource(kind: string, config: KindConfig, secrets: Secrets, ctx: FetchContext): Promise<Fetched> {
  const start = ctx.bytesLeft.n;
  const used = () => start - ctx.bytesLeft.n;
  switch (kind) {
    case "url": {
      const headers: Record<string, string> = { Accept: "application/json, text/csv;q=0.9, */*;q=0.5", "User-Agent": "aired-data-sources" };
      for (const [k, v] of Object.entries(secrets)) if (k.startsWith("header:")) headers[k.slice(7)] = v;
      const target = new URL(String(config.url));
      for (const [k, v] of Object.entries(secrets)) if (k.startsWith("query:")) target.searchParams.set(k.slice(6), v);
      const res = await get(ctx, target.toString(), headers);
      const csv = config.format === "csv" || (config.format !== "json" && looksCsv(res.headers.get("Content-Type"), res.url, res.text));
      return csv ? csvRows(res.text, ctx.maxRows, used()) : { data: parseJson(res.text, "The URL"), bytes: used() };
    }
    case "google_sheet": {
      const res = await get(ctx, sheetCsvUrl(String(config.url))!, { Accept: "text/csv", "User-Agent": "aired-data-sources" });
      if (/text\/html/i.test(res.headers.get("Content-Type") ?? "")) {
        throw new SourceFetchError("http_error", "Google answered with a sign-in page: share the sheet so anyone with the link can view, or publish it to the web as CSV.");
      }
      return csvRows(res.text, ctx.maxRows, used());
    }
    case "airtable": {
      const rows: Row[] = [];
      let offset: string | null = null;
      for (let page = 0; page < MAX_API_PAGES; page++) {
        const u = new URL(`https://api.airtable.com/v0/${encodeURIComponent(String(config.base))}/${encodeURIComponent(String(config.table))}`);
        u.searchParams.set("pageSize", "100");
        if (config.view) u.searchParams.set("view", String(config.view));
        if (offset) u.searchParams.set("offset", offset);
        const res = await get(ctx, u.toString(), { Authorization: `Bearer ${secrets.token ?? ""}`, Accept: "application/json" });
        const j = parseJson(res.text, "Airtable") as { records?: Array<{ id?: string; createdTime?: string; fields?: Record<string, unknown> }>; offset?: string };
        for (const r of j.records ?? []) rows.push({ id: r.id ?? null, ...(isObj(r.fields) ? r.fields : {}) });
        offset = typeof j.offset === "string" ? j.offset : null;
        if (offset === null || rows.length >= ctx.maxRows) break;
      }
      return { data: rows, bytes: used(), ...(offset ? { note: MORE(rows.length) } : {}) };
    }
    case "notion": {
      const rows: Row[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < MAX_API_PAGES; page++) {
        const body: Record<string, unknown> = { page_size: 100 };
        if (config.filter) body.filter = config.filter;
        if (cursor) body.start_cursor = cursor;
        const res = await get(
          ctx,
          `https://api.notion.com/v1/databases/${config.database_id}/query`,
          { Authorization: `Bearer ${secrets.token ?? ""}`, "Notion-Version": "2022-06-28", "Content-Type": "application/json", Accept: "application/json" },
          { method: "POST", body: JSON.stringify(body) },
        );
        const j = parseJson(res.text, "Notion") as { results?: Array<{ id?: string; url?: string; properties?: Record<string, unknown> }>; has_more?: boolean; next_cursor?: string | null };
        for (const r of j.results ?? []) {
          const out: Row = { id: r.id ?? null };
          for (const [k, p] of Object.entries(r.properties ?? {})) out[k] = notionValue(p);
          rows.push(out);
        }
        cursor = j.has_more && typeof j.next_cursor === "string" ? j.next_cursor : null;
        if (cursor === null || rows.length >= ctx.maxRows) break;
      }
      return { data: rows, bytes: used(), ...(cursor ? { note: MORE(rows.length) } : {}) };
    }
    case "github": {
      const repo = String(config.repo);
      const headers = GITHUB_HEADERS(secrets);
      if (config.resource === "stats") {
        const res = await get(ctx, `https://api.github.com/repos/${repo}`, headers);
        const r = parseJson(res.text, "GitHub") as Record<string, unknown>;
        return {
          data: [
            {
              repo: r.full_name ?? repo,
              stars: r.stargazers_count ?? null,
              forks: r.forks_count ?? null,
              open_issues: r.open_issues_count ?? null,
              watchers: r.subscribers_count ?? null,
              language: r.language ?? null,
              license: isObj(r.license) ? (r.license.spdx_id ?? null) : null,
              default_branch: r.default_branch ?? null,
              pushed_at: r.pushed_at ?? null,
              created_at: r.created_at ?? null,
              description: r.description ?? null,
            },
          ],
          bytes: used(),
        };
      }
      const rows: Row[] = [];
      let url: string | null =
        config.resource === "issues"
          ? `https://api.github.com/repos/${repo}/issues?state=${config.state ?? "open"}&per_page=100`
          : `https://api.github.com/repos/${repo}/releases?per_page=100`;
      for (let page = 0; page < MAX_API_PAGES && url !== null; page++) {
        const res = await get(ctx, url, headers);
        const list = parseJson(res.text, "GitHub");
        if (!Array.isArray(list)) break;
        for (const it of list as Array<Record<string, unknown>>) {
          if (config.resource === "issues") {
            if (it.pull_request) continue; // the issues API lists pull requests too
            rows.push({
              number: it.number ?? null,
              title: it.title ?? null,
              state: it.state ?? null,
              author: isObj(it.user) ? (it.user.login ?? null) : null,
              labels: Array.isArray(it.labels) ? it.labels.map((l) => (isObj(l) ? String(l.name ?? "") : String(l))).join(", ") : "",
              comments: it.comments ?? 0,
              created_at: it.created_at ?? null,
              closed_at: it.closed_at ?? null,
              url: it.html_url ?? null,
            });
          } else {
            const assets = Array.isArray(it.assets) ? (it.assets as Array<Record<string, unknown>>) : [];
            rows.push({
              tag: it.tag_name ?? null,
              name: it.name ?? null,
              published_at: it.published_at ?? null,
              prerelease: it.prerelease ?? false,
              downloads: assets.reduce((s, a) => s + (typeof a.download_count === "number" ? a.download_count : 0), 0),
              author: isObj(it.author) ? (it.author.login ?? null) : null,
              url: it.html_url ?? null,
            });
          }
        }
        url = nextLink(res.headers.get("Link"));
        if (rows.length >= ctx.maxRows) break;
      }
      return { data: rows, bytes: used(), ...(url ? { note: MORE(rows.length) } : {}) };
    }
    case "postgres_http": {
      if (config.provider === "neon") {
        const conn = secrets.connection_string ?? "";
        const host = neonHost(conn);
        if (host === null) throw new SourceFetchError("blocked_url", "The connection string isn't a Neon one.");
        // Batch mode, so the query runs in a read-only transaction.
        const res = await get(
          ctx,
          `https://${host}/sql`,
          { "Neon-Connection-String": conn, "Neon-Batch-Read-Only": "true", "Neon-Batch-Isolation-Level": "ReadCommitted", "Neon-Array-Mode": "false", "Content-Type": "application/json", Accept: "application/json" },
          { method: "POST", body: JSON.stringify({ queries: [{ query: String(config.sql), params: [] }] }) },
        );
        const j = parseJson(res.text, "Neon") as { results?: Array<{ rows?: Row[] }>; rows?: Row[] };
        const rows = j.results?.[0]?.rows ?? j.rows ?? [];
        return { data: rows, bytes: used() };
      }
      const u = `${config.url}/rest/v1/${encodeURIComponent(String(config.table))}?select=${encodeURIComponent(String(config.select ?? "*"))}${config.query ? `&${config.query}` : ""}`;
      const res = await get(ctx, u, { apikey: secrets.key ?? "", Authorization: `Bearer ${secrets.key ?? ""}`, Accept: "application/json", Range: `0-${ctx.maxRows - 1}`, "Range-Unit": "items" });
      return { data: parseJson(res.text, "Supabase"), bytes: used() };
    }
    case "mcp": {
      const auth = config.auth === "oauth" ? ctx.mcpAuth : config.auth === "token" ? staticAuth(secrets) : noAuth;
      if (auth === undefined) throw new SourceFetchError("reconnect", "Connect the MCP server first: it signs in with OAuth.");
      const got = await runMcpTool(
        { server: String(config.server), tool: String(config.tool), arguments: isObj(config.arguments) ? config.arguments : {}, result: (config.result as ResultMode) ?? "auto", confirmReadOnly: config.confirm_read_only === true },
        auth,
        { ...ctx, rootSet: ctx.rootSet ?? false },
      );
      const said = got.basis === "confirmed" ? `Read-only on the owner's word: the server doesn't mark ${String(config.tool)}.` : undefined;
      const note = [got.note, said].filter(Boolean).join(" ");
      return { data: got.data, bytes: used(), ...(note ? { note } : {}) };
    }
  }
  throw new SourceFetchError("http_error", `Unknown source kind ${kind}.`);
}

/** A run's rows read back as they'd be shown: the value at a column, with getPath for dotted ones. */
export function valueAt(row: Row, column: string): unknown {
  return getPath(row, column);
}
