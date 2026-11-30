/**
 * OAuth connections to remote MCP servers (migrations/0028_source_connections.sql): the owner
 * signs in once (lib/source-oauth.ts, routes/source-connect.ts) and their
 * mcp sources on that server use it (config.auth "oauth",
 * config.connection).
 *
 * - A connection is one principal's credential for one server origin:
 *   today always the owner's (principal_kind 'owner'), so sources run as
 *   their page's owner. The client registration aired used is shared per
 *   server origin and issuer (source_oauth_clients), apart from the
 *   tokens, so a later per-viewer mode only adds rows. Its tokens
 *   are encrypted (lib/source-secrets.ts, the connection id as additional
 *   data, bound to "mcp:<origin>") and only sent to that origin and to the
 *   token endpoint found when signing in.
 * - A started sign-in is a hashed, one-use state with a 15-minute life.
 *   When the browser comes back without the owner's aired session, the
 *   tokens wait (encrypted) behind a one-use finish token until the owner
 *   signs in as themselves: a sign-in link someone else opens never feeds
 *   their account into this owner's sources.
 * - Before each run the access token is refreshed if it expires within
 *   MCP_REFRESH_EARLY_MS, and once more after a 401. Two runs refreshing
 *   at once don't both spend the refresh token: one takes the connection's
 *   version, the other waits for its result. A refresh the server refuses
 *   marks the connection "reconnect".
 *
 * No runtime imports beyond source-secrets, source-net, source-oauth,
 * source-mcp and the limits, so tests run the real SQL over node:sqlite.
 */

import { encryptSecrets, openSecrets, type SecretsEnv } from "./source-secrets.ts";
import { plainText, SourceFetchError, type SafeFetchOptions } from "./source-net.ts";
import { refreshTokens, resourceCovers, sha256Hex, type OAuthClient, type OAuthServer, type Tokens } from "./source-oauth.ts";
import type { McpAuth } from "./source-mcp.ts";
import { MCP_REFRESH_EARLY_MS } from "./source-limits.ts";

export type ConnectionRow = {
  id: string;
  ownerId: number;
  principalKind: string;
  principalId: string;
  clientRef: string | null;
  server: string;
  origin: string;
  status: "pending" | "ok" | "reconnect";
  secrets: string | null;
  lastError: string | null;
  flowState: string | null;
  flow: string | null;
  flowExpiresAt: number | null;
  finishHash: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
};

export type DbRow = {
  id: string;
  owner_id: number;
  principal_kind: string;
  principal_id: string;
  client_ref: string | null;
  server: string;
  origin: string;
  status: string;
  secrets: string | null;
  last_error: string | null;
  flow_state: string | null;
  flow: string | null;
  flow_expires_at: number | null;
  finish_hash: string | null;
  version: number;
  created_at: number;
  updated_at: number;
};

export function fromDb(r: DbRow): ConnectionRow {
  return {
    id: r.id,
    ownerId: r.owner_id,
    principalKind: r.principal_kind,
    principalId: r.principal_id,
    clientRef: r.client_ref,
    server: r.server,
    origin: r.origin,
    status: r.status === "ok" || r.status === "reconnect" ? r.status : "pending",
    secrets: r.secrets,
    lastError: r.last_error,
    flowState: r.flow_state,
    flow: r.flow,
    flowExpiresAt: r.flow_expires_at,
    finishHash: r.finish_hash,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** A connection's tokens and how to refresh them; `client` comes from the shared registration when there is one. */
export type ConnectionSecrets = { tokens: Tokens; client: OAuthClient; token_endpoint: string; resource: string; issuer: string; revocation_endpoint?: string | null };

/** A started sign-in: what the callback needs, and (parked) the tokens waiting for the owner. */
export type Flow = { verifier: string; client: OAuthClient; client_ref: string | null; as: OAuthServer; redirect_uri: string; tokens?: Tokens; viewer?: ViewerFlow };

/**
 * A viewer's sign-in (lib/viewer-sources.ts): whose it is, for which page and
 * source, what they agreed to, and the hash of the one-use cookie the browser
 * that started it holds. The callback finishes it only in that browser.
 */
export type ViewerFlow = { page: string; source: string; viewer: string; email: string; consent: string; binding: string };

/** The principal whose account at the server a connection is: the page owner's, or one viewer's (lib/viewer-sources.ts). */
export const OWNER_PRINCIPAL = "owner";
export const VIEWER_PRINCIPAL = "viewer";
export type ConnectionEnv = SecretsEnv & { DB: D1Database };

export const connectionBinding = (origin: string) => `mcp:${origin}`;

export function newConnectionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return `con_${btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/** Seal a connection's tokens; a shared client (clientRef) isn't copied in, only a client the owner brought. */
export async function sealConnection(env: SecretsEnv, id: string, origin: string, s: ConnectionSecrets, clientRef: string | null): Promise<string> {
  const stored = clientRef === null ? s : { ...s, client: null };
  return encryptSecrets(env, id, { oauth: JSON.stringify(stored) }, connectionBinding(origin));
}

/** A connection's tokens (with its client), or null when they can't be read or were saved for another origin. */
export async function openConnection(env: ConnectionEnv, row: ConnectionRow): Promise<ConnectionSecrets | null> {
  if (row.secrets === null) return null;
  const opened = await openSecrets(env, row.id, row.secrets);
  if (opened.bound !== connectionBinding(row.origin) || !opened.secrets.oauth) return null;
  const s = JSON.parse(opened.secrets.oauth) as Omit<ConnectionSecrets, "client"> & { client: OAuthClient | null };
  const client = row.clientRef !== null ? await clientById(env, row.clientRef) : s.client;
  return client === null ? null : { ...s, client };
}

// --- Shared client registrations (source_oauth_clients) -------------------------------

const clientBinding = (issuer: string) => `mcp-client:${issuer}`;

async function openClient(env: SecretsEnv, r: { id: string; issuer: string; registration: string }): Promise<OAuthClient | null> {
  const opened = await openSecrets(env, r.id, r.registration).catch(() => null);
  if (opened === null || opened.bound !== clientBinding(r.issuer) || !opened.secrets.client) return null;
  return JSON.parse(opened.secrets.client) as OAuthClient;
}

async function clientById(env: ConnectionEnv, id: string): Promise<OAuthClient | null> {
  const r = await env.DB.prepare("SELECT id, issuer, registration FROM source_oauth_clients WHERE id = ?").bind(id).first<{ id: string; issuer: string; registration: string }>();
  return r === null ? null : openClient(env, r);
}

export type SharedClient = { id: string; client: OAuthClient; redirect_uri: string };

/** aired's registration with this server's authorization server, when it has one. */
export async function sharedClient(env: ConnectionEnv, origin: string, issuer: string): Promise<SharedClient | null> {
  const r = await env.DB.prepare("SELECT id, issuer, redirect_uri, registration FROM source_oauth_clients WHERE origin = ? AND issuer = ?")
    .bind(origin, issuer)
    .first<{ id: string; issuer: string; redirect_uri: string; registration: string }>();
  if (r === null) return null;
  const client = await openClient(env, r);
  return client === null ? null : { id: r.id, client, redirect_uri: r.redirect_uri };
}

/** A shared registration's own redirect URI. */
export const clientRedirect = (site: string, id: string) => `${site}/connect/mcp/callback/${id}`;

/**
 * Register aired with this authorization server (`register` gets the new
 * registration's own redirect URI) and keep it for everyone. A client id
 * aired already holds for another issuer is refused: a server answering
 * with an honest provider's client id is staging a mix-up. When two
 * sign-ins registered at once, the first one kept wins.
 */
export async function registerSharedClient(
  env: ConnectionEnv,
  p: { origin: string; issuer: string; site: string },
  register: (redirectUri: string) => Promise<OAuthClient>,
  now: number,
): Promise<SharedClient> {
  const id = `ocl_${newConnectionId().slice(4)}`;
  const redirectUri = clientRedirect(p.site, id);
  const client = await register(redirectUri);
  const hash = await sha256Hex(client.client_id);
  const taken = await env.DB.prepare("SELECT issuer FROM source_oauth_clients WHERE client_id_hash = ? AND issuer != ? LIMIT 1").bind(hash, p.issuer).first<{ issuer: string }>();
  if (taken !== null) throw new SourceFetchError("http_error", "The authorization server answered with a client id aired already holds for another server, so aired won't use it.");
  const sealed = await encryptSecrets(env, id, { client: JSON.stringify(client) }, clientBinding(p.issuer));
  await env.DB.prepare("INSERT OR IGNORE INTO source_oauth_clients (id, origin, issuer, redirect_uri, client_id_hash, registration, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, p.origin, p.issuer, redirectUri, hash, sealed, now)
    .run();
  return (await sharedClient(env, p.origin, p.issuer)) ?? { id, client, redirect_uri: redirectUri };
}

// The flow is sealed under its own additional data, so it can't stand in for the tokens.
export async function sealFlow(env: SecretsEnv, id: string, origin: string, f: Flow): Promise<string> {
  return encryptSecrets(env, `${id}#flow`, { flow: JSON.stringify(f) }, connectionBinding(origin));
}

export async function openFlow(env: SecretsEnv, row: ConnectionRow): Promise<Flow | null> {
  if (row.flow === null) return null;
  const opened = await openSecrets(env, `${row.id}#flow`, row.flow);
  if (opened.bound !== connectionBinding(row.origin) || !opened.secrets.flow) return null;
  return JSON.parse(opened.secrets.flow) as Flow;
}

// --- Store ---------------------------------------------------------------------

export async function getConnection(db: D1Database, id: string, ownerId: number): Promise<ConnectionRow | null> {
  const r = await db.prepare("SELECT * FROM source_connections WHERE id = ? AND owner_id = ? AND principal_kind = 'owner'").bind(id, ownerId).first<DbRow>();
  return r === null ? null : fromDb(r);
}

export async function listConnections(db: D1Database, ownerId: number): Promise<ConnectionRow[]> {
  const { results } = await db.prepare("SELECT * FROM source_connections WHERE owner_id = ? AND principal_kind = 'owner' ORDER BY created_at, id").bind(ownerId).all<DbRow>();
  return results.map(fromDb);
}

/** The owner's working connection to a server origin, newest first. */
export async function connectionFor(db: D1Database, ownerId: number, origin: string): Promise<ConnectionRow | null> {
  const r = await db.prepare("SELECT * FROM source_connections WHERE owner_id = ? AND principal_kind = 'owner' AND origin = ? AND status = 'ok' ORDER BY updated_at DESC LIMIT 1").bind(ownerId, origin).first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The owner's own sign-ins; viewers' sign-ins on the owner's pages never count against (or show in) the owner's. */
export async function countConnections(db: D1Database, ownerId: number): Promise<number> {
  const r = await db.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE owner_id = ? AND principal_kind = 'owner'").bind(ownerId).first<{ n: number }>();
  return r?.n ?? 0;
}

/** A new connection (pending) with its sign-in started, or a sign-in started again on an existing one. */
export async function putFlow(
  db: D1Database,
  c: { id: string; ownerId: number; server: string; origin: string; isNew: boolean },
  flow: { stateHash: string; sealed: string; expiresAt: number },
  now: number,
): Promise<void> {
  if (c.isNew) {
    await db
      .prepare(
        `INSERT INTO source_connections (id, owner_id, principal_kind, principal_id, server, origin, status, flow_state, flow, flow_expires_at, created_at, updated_at)
         VALUES (?, ?, 'owner', ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      )
      .bind(c.id, c.ownerId, String(c.ownerId), c.server, c.origin, flow.stateHash, flow.sealed, flow.expiresAt, now, now)
      .run();
    return;
  }
  // Reconnecting keeps the old tokens (and status) until the new sign-in finishes.
  await db
    .prepare("UPDATE source_connections SET flow_state = ?, flow = ?, flow_expires_at = ?, finish_hash = NULL, updated_at = ? WHERE id = ? AND owner_id = ?")
    .bind(flow.stateHash, flow.sealed, flow.expiresAt, now, c.id, c.ownerId)
    .run();
}

/** A viewer's sign-in, only by its own principal: never the owner's, never another viewer's. */
export async function getViewerConnection(db: D1Database, id: string, principalId: string): Promise<ConnectionRow | null> {
  const r = await db.prepare("SELECT * FROM source_connections WHERE id = ? AND principal_kind = 'viewer' AND principal_id = ?").bind(id, principalId).first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** A viewer's sign-in started: a new pending connection for that viewer's principal, the page's owner managing it. */
export async function putViewerFlow(
  db: D1Database,
  c: { id: string; ownerId: number; principalId: string; server: string; origin: string },
  flow: { stateHash: string; sealed: string; expiresAt: number },
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO source_connections (id, owner_id, principal_kind, principal_id, server, origin, status, flow_state, flow, flow_expires_at, created_at, updated_at)
       VALUES (?, ?, 'viewer', ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    )
    .bind(c.id, c.ownerId, c.principalId, c.server, c.origin, flow.stateHash, flow.sealed, flow.expiresAt, now, now)
    .run();
}

/** The callback: take a started sign-in by its state, once, before it expires. */
export async function takeFlow(db: D1Database, stateHash: string, now: number): Promise<ConnectionRow | null> {
  const r = await db
    .prepare("UPDATE source_connections SET flow_state = NULL, updated_at = ? WHERE flow_state = ? AND flow_expires_at > ? RETURNING *")
    .bind(now, stateHash, now)
    .first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The browser came back without the owner signed in: the tokens wait for them behind a one-use finish token. */
export async function parkFlow(db: D1Database, id: string, sealed: string, finishHash: string, expiresAt: number, now: number): Promise<void> {
  await db.prepare("UPDATE source_connections SET flow = ?, finish_hash = ?, flow_expires_at = ?, updated_at = ? WHERE id = ?").bind(sealed, finishHash, expiresAt, now, id).run();
}

/** The owner signed in: take the parked tokens, once, only for the account that started the sign-in. */
export async function takeFinish(db: D1Database, finishHash: string, ownerId: number, now: number): Promise<ConnectionRow | null> {
  const r = await db
    .prepare("UPDATE source_connections SET finish_hash = NULL, updated_at = ? WHERE finish_hash = ? AND owner_id = ? AND flow_expires_at > ? RETURNING *")
    .bind(now, finishHash, ownerId, now)
    .first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The sign-in finished: the tokens become the connection's, and it works. */
export async function completeConnection(db: D1Database, id: string, sealed: string, clientRef: string | null, now: number): Promise<void> {
  await db
    .prepare(
      `UPDATE source_connections SET status = 'ok', secrets = ?, client_ref = ?, last_error = NULL, flow = NULL, flow_state = NULL, finish_hash = NULL,
         flow_expires_at = NULL, version = version + 1, updated_at = ? WHERE id = ?`,
    )
    .bind(sealed, clientRef, now, id)
    .run();
  // The owner's mcp sources on it run at their next cron instead of waiting out a backoff.
  await db
    .prepare(
      `UPDATE page_sources SET next_run_at = ? WHERE kind = 'mcp' AND json_extract(config, '$.connection') = ? AND owner_id = (SELECT owner_id FROM source_connections WHERE id = ?)
         AND paused = 0 AND next_run_at IS NOT NULL AND next_run_at > ?`,
    )
    .bind(now, id, id, now)
    .run();
}

export async function failFlow(db: D1Database, id: string, error: string, now: number): Promise<void> {
  await db.prepare("UPDATE source_connections SET flow = NULL, flow_state = NULL, finish_hash = NULL, flow_expires_at = NULL, last_error = ?, updated_at = ? WHERE id = ?").bind(plainText(error).slice(0, 300), now, id).run();
}

export async function markReconnect(db: D1Database, id: string, error: string, now: number): Promise<void> {
  await db.prepare("UPDATE source_connections SET status = 'reconnect', refreshing_until = NULL, last_error = ?, updated_at = ? WHERE id = ? AND status = 'ok'").bind(plainText(error).slice(0, 300), now, id).run();
}

export async function deleteConnection(db: D1Database, id: string, ownerId: number): Promise<boolean> {
  const r = await db.prepare("DELETE FROM source_connections WHERE id = ? AND owner_id = ? AND principal_kind = 'owner'").bind(id, ownerId).run();
  return r.meta.changes > 0;
}

/** Hourly: sign-ins that were started and never finished. */
export async function pruneConnections(db: D1Database, now: number): Promise<number> {
  const r = await db.prepare("DELETE FROM source_connections WHERE status = 'pending' AND (flow_expires_at IS NULL OR flow_expires_at < ?)").bind(now).run();
  await db.prepare("UPDATE source_connections SET flow = NULL, flow_state = NULL, finish_hash = NULL, flow_expires_at = NULL WHERE status != 'pending' AND flow_expires_at IS NOT NULL AND flow_expires_at < ?").bind(now).run();
  return r.meta.changes;
}

// --- A run's sign-in ---------------------------------------------------------------

/** How long one run holds a token refresh. */
export const REFRESH_LEASE_MS = 15_000;

/** A refresh's deadline: the run's, but always ending well inside the lease, so no other run can take the refresh while this one's request is still out. */
export function refreshDeadline(runDeadline: number, at: number): number {
  return Math.min(runDeadline, at + REFRESH_LEASE_MS - 3000);
}

/**
 * The owner's working connection whose sign-in covers this server: its
 * origin, and the resource the tokens were issued for (lib/source-oauth.ts
 * resourceCovers). `id` picks one; otherwise the newest that covers it.
 */
export async function connectionCovering(env: ConnectionEnv, ownerId: number, server: string, id: string | null): Promise<ConnectionRow | null> {
  const origin = new URL(server).origin;
  const rows = id !== null ? [await getConnection(env.DB, id, ownerId)].filter((r): r is ConnectionRow => r !== null) : (await listConnections(env.DB, ownerId)).filter((r) => r.status === "ok").sort((a, b) => b.updatedAt - a.updatedAt);
  for (const r of rows) {
    if (r.origin !== origin) continue;
    if (r.status !== "ok") return id !== null ? r : null;
    const s = await openConnection(env, r).catch(() => null);
    if (s !== null && resourceCovers(s.resource, server)) return r;
  }
  return null;
}

const reconnect = (host: string) => new SourceFetchError("reconnect", `Reconnect ${host}: its sign-in expired or was revoked.`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The McpAuth for an mcp source that signs in with OAuth: its owner's
 * connection, for the server's origin only, refreshed when about to expire
 * and once after a 401. `values` lists the tokens in use, for redaction.
 */
export async function connectionAuth(
  env: ConnectionEnv,
  ownerId: number,
  config: { server?: unknown; connection?: unknown },
  fetchOpts: SafeFetchOptions,
  deps: { now?: () => number; waitMs?: number; load?: (id: string) => Promise<ConnectionRow | null> } = {},
): Promise<McpAuth & { values: () => string[] }> {
  // Whose sign-in: the owner's by default; a viewer run passes a loader that only finds that viewer's.
  const load = deps.load ?? ((cid: string) => getConnection(env.DB, cid, ownerId));
  const now = deps.now ?? Date.now;
  let origin: string;
  let host: string;
  try {
    const u = new URL(String(config.server));
    origin = u.origin;
    host = u.hostname;
  } catch {
    throw new SourceFetchError("blocked_url", "The MCP server's address isn't a URL.");
  }
  const id = typeof config.connection === "string" ? config.connection : "";
  let row = id === "" ? null : await load(id);
  if (row === null) throw new SourceFetchError("reconnect", `Connect ${host} first: this source's sign-in is gone.`);
  if (row.origin !== origin) throw new SourceFetchError("reconnect", `This source's sign-in is for another server. Connect ${host}.`);
  if (row.status !== "ok") throw reconnect(host);
  let s: ConnectionSecrets | null;
  try {
    s = await openConnection(env, row);
  } catch {
    s = null;
  }
  if (s === null) throw reconnect(host);
  // The tokens were issued for one resource: never sent to another address on the same host.
  if (!resourceCovers(s.resource, String(config.server))) throw new SourceFetchError("reconnect", `This source's sign-in is for another address on ${host}. Connect ${String(config.server)}.`);
  let secrets: ConnectionSecrets = s;
  const seen = new Set<string>([secrets.tokens.access_token, ...(secrets.tokens.refresh_token ? [secrets.tokens.refresh_token] : []), ...(secrets.client.client_secret ? [secrets.client.client_secret] : [])]);
  let refreshed = false;

  const refresh = async (): Promise<void> => {
    refreshed = true;
    const cur = row!;
    if (secrets.tokens.refresh_token === null) {
      await markReconnect(env.DB, cur.id, "The access token expired and there's no refresh token.", now());
      throw reconnect(host);
    }
    // Take the refresh: a lease and the version we read. Another run that read the
    // same tokens (even after we took it) waits for the new ones, so a refresh
    // token is never sent twice.
    const claim = await env.DB.prepare(
      `UPDATE source_connections SET version = version + 1, refreshing_until = ?, updated_at = ?
       WHERE id = ? AND version = ? AND status = 'ok' AND (refreshing_until IS NULL OR refreshing_until < ?) RETURNING version`,
    )
      .bind(now() + REFRESH_LEASE_MS, now(), cur.id, cur.version, now())
      .first<{ version: number }>();
    if (claim === null) {
      for (let i = 0; i < 8; i++) {
        if (Date.now() + (deps.waitMs ?? 400) > fetchOpts.deadline) break;
        await sleep(deps.waitMs ?? 400);
        const fresh = await load(cur.id);
        if (fresh === null || fresh.status !== "ok") throw reconnect(host);
        const t = await openConnection(env, fresh).catch(() => null);
        if (t !== null && t.tokens.access_token !== secrets.tokens.access_token) {
          row = fresh;
          secrets = t;
          seen.add(t.tokens.access_token);
          return;
        }
      }
      throw new SourceFetchError("timeout", "Another refresh of this sign-in took too long.");
    }
    let tokens: Tokens;
    try {
      tokens = await refreshTokens(secrets.token_endpoint, secrets.resource, secrets.client, secrets.tokens.refresh_token, { ...fetchOpts, deadline: refreshDeadline(fetchOpts.deadline, Date.now()) }, now());
    } catch (err) {
      // Refused (400 invalid_grant, 401): only signing in again helps. Anything else may pass.
      if (err instanceof SourceFetchError && err.code === "http_error" && (err.status === undefined || err.status === 400 || err.status === 401 || err.status === 403)) {
        await markReconnect(env.DB, cur.id, "The server refused to refresh the sign-in.", now());
        throw reconnect(host);
      }
      // Let the next run try again.
      await env.DB.prepare("UPDATE source_connections SET refreshing_until = NULL, updated_at = ? WHERE id = ?").bind(now(), cur.id).run();
      throw err;
    }
    seen.add(tokens.access_token);
    if (tokens.refresh_token) seen.add(tokens.refresh_token);
    secrets = { ...secrets, tokens };
    const sealed = await sealConnection(env, cur.id, cur.origin, secrets, cur.clientRef);
    const saved = await env.DB.prepare("UPDATE source_connections SET secrets = ?, version = version + 1, refreshing_until = NULL, updated_at = ? WHERE id = ? AND version = ? RETURNING *")
      .bind(sealed, now(), cur.id, claim.version)
      .first<DbRow>();
    if (saved !== null) row = fromDb(saved);
  };

  if (secrets.tokens.expires_at !== null && secrets.tokens.expires_at - now() < MCP_REFRESH_EARLY_MS) await refresh();

  return {
    oauth: true,
    headers: async () => ({ Authorization: `Bearer ${secrets.tokens.access_token}` }),
    refresh: async () => {
      if (refreshed) return false;
      await refresh();
      return true;
    },
    values: () => [...seen],
  };
}
