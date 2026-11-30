/**
 * Revoking MCP sign-ins at the provider (RFC 7009) when aired deletes them:
 * a viewer disconnecting, the owner removing a sign-in, a page deleted, an
 * account deleted. Deleting aired's copy already makes the tokens useless to
 * aired; revoking tells the provider too, so a copy that leaked from a backup
 * or a log stops working there as well.
 *
 * In two steps, so deleting stays fast and never waits on a provider:
 *   1. pending*: read and decrypt what revoking needs, before the rows go.
 *      No network.
 *   2. sendRevokes: after the rows are gone, in waitUntil. Best effort, a
 *      short deadline each, a few at a time, and capped: past the cap the
 *      tokens die with aired's copy, as before.
 *
 * Only access tokens. Revoking a refresh token can end the person's whole
 * grant to aired's shared client at that server: every page they connected
 * and their own owner-mode sign-in. aired deletes its copy of the refresh
 * token instead, which is what makes it unusable to aired.
 */

import { fromDb, openConnection, type ConnectionEnv, type ConnectionRow, type DbRow } from "./source-connections.ts";
import { revokeToken, type OAuthClient } from "./source-oauth.ts";
import { dohResolver } from "./source-net.ts";
import { ownHosts } from "./source-runner.ts";
import { log } from "./log.ts";

/** How long one revocation may take. */
export const REVOKE_TIMEOUT_MS = 3000;
/** At most this many revocations for one deleted page, or one deleted account. */
export const REVOKE_MAX_PAGE = 20;
export const REVOKE_MAX_ACCOUNT = 50;
const REVOKE_CONCURRENCY = 10;

export type RevokeEnv = ConnectionEnv & { SITE_ORIGIN?: string };
export type PendingRevoke = { endpoint: string; client: OAuthClient; token: string };

/** What revoking one sign-in needs, or null (no tokens, can't be read, or no revocation endpoint). */
export async function pendingRevoke(env: RevokeEnv, row: ConnectionRow): Promise<PendingRevoke | null> {
  const s = await openConnection(env, row).catch(() => null);
  if (s === null || !s.revocation_endpoint || !s.tokens.access_token) return null;
  return { endpoint: s.revocation_endpoint, client: s.client, token: s.tokens.access_token };
}

async function pendingWhere(env: RevokeEnv, where: string, binds: unknown[], max: number): Promise<PendingRevoke[]> {
  const { results } = await env.DB
    .prepare(`SELECT * FROM source_connections WHERE status = 'ok' AND ${where} ORDER BY updated_at DESC LIMIT ?`)
    .bind(...binds, max)
    .all<DbRow>();
  const out: PendingRevoke[] = [];
  for (const r of results) {
    const p = await pendingRevoke(env, fromDb(r));
    if (p !== null) out.push(p);
  }
  return out;
}

/** Viewers' sign-ins on one page (principal ids are "<page>/<source>/<viewer>"). */
export function pendingPageRevokes(env: RevokeEnv, pageId: string, max = REVOKE_MAX_PAGE): Promise<PendingRevoke[]> {
  const like = `${pageId.replace(/[\\%_]/g, (ch) => `\\${ch}`)}/%`;
  return pendingWhere(env, "principal_kind = 'viewer' AND principal_id LIKE ? ESCAPE '\\'", [like], max);
}

/** Every sign-in an account holds: its own, and viewers' on its pages. */
export function pendingAccountRevokes(env: RevokeEnv, ownerId: number, max = REVOKE_MAX_ACCOUNT): Promise<PendingRevoke[]> {
  return pendingWhere(env, "owner_id = ?", [ownerId], max);
}

/** How many orphaned viewer sign-ins one cleanup run revokes. */
export const REVOKE_MAX_ORPHANS = 10;

/**
 * Viewers' sign-ins whose row is gone (lib/viewer-sources.ts pruneViewerSources
 * deletes them): the same condition as that delete, working ones only.
 */
export function pendingOrphanViewerRevokes(env: RevokeEnv, now: number, max = REVOKE_MAX_ORPHANS): Promise<PendingRevoke[]> {
  return pendingWhere(
    env,
    `principal_kind = 'viewer' AND (flow_expires_at IS NULL OR flow_expires_at < ?)
       AND NOT EXISTS (SELECT 1 FROM viewer_sources v WHERE v.connection_id = source_connections.id)`,
    [now],
    max,
  );
}

/** Send the revocations. Never throws; answers how many the providers took. */
export async function sendRevokes(env: RevokeEnv, pending: readonly PendingRevoke[], fetcher?: typeof fetch): Promise<number> {
  let ok = 0;
  try {
    const hosts = ownHosts(env);
    const resolve = dohResolver(fetcher ?? fetch);
    for (let i = 0; i < pending.length; i += REVOKE_CONCURRENCY) {
      const batch = pending.slice(i, i + REVOKE_CONCURRENCY);
      const done = await Promise.all(
        batch.map((p) =>
          revokeToken(p.endpoint, p.client, p.token, "access_token", {
            deadline: Date.now() + REVOKE_TIMEOUT_MS,
            maxBytes: 64 * 1024,
            ownHosts: hosts,
            resolve,
            ...(fetcher ? { fetcher } : {}),
          }).catch(() => false),
        ),
      );
      ok += done.filter(Boolean).length;
    }
  } catch (err) {
    log("error", "source_revoke_failed", { err: String(err) });
  }
  if (pending.length > 0) log("info", "source_tokens_revoked", { sent: pending.length, ok });
  return ok;
}
