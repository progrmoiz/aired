/**
 * D1 for the Business features of team workspaces (migrations/0045):
 * company domains, join requests, the audit log view, SSO settings and
 * directory sync (SCIM). Only type imports plus workspace-store, so tests
 * run the real SQL over node:sqlite.
 */
import { activeRole, auditStatement, bumpGroupSharedPages, removeMember, type ChangeResult } from './workspace-store.ts';
import { INCLUDED_EDITORS } from './workspace-roles.ts';
import type { MemberRole } from './workspace-roles.ts';

// ---- Domains ---------------------------------------------------------------

export type JoinMode = 'off' | 'request' | 'auto';
export type Domain = { domain: string; token: string; verifiedAt: number | null; lastCheckedAt: number | null; joinMode: JoinMode; joinRole: 'viewer' | 'member'; createdAt: number };

type DomainRow = { domain: string; token: string; verified_at: number | null; last_checked_at: number | null; join_mode: JoinMode; join_role: 'viewer' | 'member'; created_at: number };
const fromDomain = (r: DomainRow): Domain => ({ domain: r.domain, token: r.token, verifiedAt: r.verified_at, lastCheckedAt: r.last_checked_at, joinMode: r.join_mode, joinRole: r.join_role, createdAt: r.created_at });

/** A plain domain name: lowercase letters, digits, dashes and dots, a real TLD; null for anything else. */
export function normalizeDomainName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const d = raw.trim().toLowerCase().replace(/^@/, '').replace(/\.$/, '');
  if (d.length > 253 || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) return null;
  return d;
}

/** The DNS name and value a workspace publishes to prove it owns a domain. */
export const verifyRecord = (domain: string, token: string) => ({ name: `_aired-verify.${domain}`, value: `aired-verify=${token}` });

export async function listDomains(db: D1Database, workspaceId: number): Promise<Domain[]> {
  const { results } = await db
    .prepare('SELECT domain, token, verified_at, last_checked_at, join_mode, join_role, created_at FROM workspace_domains WHERE workspace_id = ? ORDER BY domain')
    .bind(workspaceId)
    .all<DomainRow>();
  return results.map(fromDomain);
}

export async function getDomain(db: D1Database, workspaceId: number, domain: string): Promise<Domain | null> {
  const r = await db
    .prepare('SELECT domain, token, verified_at, last_checked_at, join_mode, join_role, created_at FROM workspace_domains WHERE workspace_id = ? AND domain = ?')
    .bind(workspaceId, domain)
    .first<DomainRow>();
  return r === null ? null : fromDomain(r);
}

/** Claim a domain for verification. False when the workspace already has it. */
export async function addDomain(db: D1Database, workspaceId: number, domain: string, token: string, actorId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare('INSERT OR IGNORE INTO workspace_domains (workspace_id, domain, token, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(workspaceId, domain, token, actorId, now)
    .run();
  if (res.meta.changes !== 1) return false;
  await auditStatement(db, { workspaceId, at: now, actorId, action: 'domain.added', targetType: 'domain', targetId: domain }).run();
  return true;
}

export type VerifyOutcome = 'verified' | 'taken' | 'not_found';

/**
 * Record a TXT lookup: verified when the record was there and no other
 * workspace holds the domain verified (the unique index decides a race);
 * a record that has gone unverifies it and turns joining off.
 */
export async function recordDomainCheck(db: D1Database, workspaceId: number, domain: string, found: boolean, actorId: number | null, now: number): Promise<VerifyOutcome> {
  if (!found) {
    const res = await db
      .prepare(`UPDATE workspace_domains SET last_checked_at = ?, verified_at = NULL, join_mode = 'off' WHERE workspace_id = ? AND domain = ? RETURNING verified_at`)
      .bind(now, workspaceId, domain)
      .first();
    if (res !== null) await auditStatement(db, { workspaceId, at: now, actorId, action: 'domain.check_failed', targetType: 'domain', targetId: domain }).run();
    return 'not_found';
  }
  try {
    await db
      .prepare('UPDATE workspace_domains SET last_checked_at = ?, verified_at = COALESCE(verified_at, ?) WHERE workspace_id = ? AND domain = ?')
      .bind(now, now, workspaceId, domain)
      .run();
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return 'taken';
    throw err;
  }
  await auditStatement(db, { workspaceId, at: now, actorId, action: 'domain.verified', targetType: 'domain', targetId: domain }).run();
  return 'verified';
}

export async function setJoinMode(db: D1Database, workspaceId: number, domain: string, mode: JoinMode, role: 'viewer' | 'member', actorId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare('UPDATE workspace_domains SET join_mode = ?, join_role = ? WHERE workspace_id = ? AND domain = ? AND (verified_at IS NOT NULL OR ? = \'off\')')
    .bind(mode, role, workspaceId, domain, mode)
    .run();
  if (res.meta.changes !== 1) return false;
  await auditStatement(db, { workspaceId, at: now, actorId, action: 'domain.join_mode_changed', targetType: 'domain', targetId: domain, detail: { mode, role } }).run();
  return true;
}

export async function removeDomain(db: D1Database, workspaceId: number, domain: string, actorId: number, now: number): Promise<boolean> {
  const res = await db.prepare('DELETE FROM workspace_domains WHERE workspace_id = ? AND domain = ?').bind(workspaceId, domain).run();
  if (res.meta.changes !== 1) return false;
  await auditStatement(db, { workspaceId, at: now, actorId, action: 'domain.removed', targetType: 'domain', targetId: domain }).run();
  return true;
}

/** How recently a sign-in must have vouched for an address for it to join a team by domain. */
export const FRESH_EMAIL_MS = 30 * 24 * 3600 * 1000;

/**
 * Email addresses a sign-in vouched for (lowercase) within FRESH_EMAIL_MS: an
 * address someone left a company with years ago doesn't let them join it.
 */
export async function verifiedEmails(db: D1Database, userId: number, now = Date.now()): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT DISTINCT lower(email) AS email FROM identities WHERE user_id = ? AND email_verified = 1 AND email IS NOT NULL AND email_verified_at > ?')
    .bind(userId, now - FRESH_EMAIL_MS)
    .all<{ email: string }>();
  return results.map((r) => r.email);
}

/** Whether an address is at one of the workspace's verified domains. */
export async function atVerifiedDomain(db: D1Database, workspaceId: number, email: string): Promise<boolean> {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  const r = await db.prepare('SELECT 1 AS x FROM workspace_domains WHERE workspace_id = ? AND domain = ? AND verified_at IS NOT NULL').bind(workspaceId, domain).first();
  return r !== null;
}

/**
 * Whether the company's directory currently manages this workspace's synced
 * members and groups: SSO on, Business, the "scim" add-on, a directory
 * connected. When any of that stops, they're editable in aired again.
 */
export async function directoryActive(env: { DB: D1Database; SSO_ENABLED?: string; WORKOS_CLIENT_ID?: string; WORKOS_API_KEY?: string }, workspaceId: number): Promise<boolean> {
  if (env.SSO_ENABLED !== '1' || !env.WORKOS_CLIENT_ID?.trim() || !env.WORKOS_API_KEY?.trim()) return false;
  const r = await env.DB
    .prepare(`SELECT 1 AS x FROM workspace_sso s JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.workspace_id = ? AND s.directory_id IS NOT NULL AND w.plan = 'business' AND w.deleted_at IS NULL AND w.addons LIKE '%"scim"%'`)
    .bind(workspaceId)
    .first();
  return r !== null;
}

export type Joinable = { workspaceId: number; slug: string; name: string; domain: string; email: string; mode: 'request' | 'auto'; role: 'viewer' | 'member'; requested: boolean };

/**
 * Team workspaces this person may join or ask to join because a verified
 * address of theirs is at a domain the workspace verified, with joining on.
 * Live workspaces they aren't an active member of only.
 */
export async function joinableFor(db: D1Database, userId: number): Promise<Joinable[]> {
  const emails = await verifiedEmails(db, userId);
  if (emails.length === 0) return [];
  const byDomain = new Map<string, string>();
  for (const e of emails) byDomain.set(e.slice(e.lastIndexOf('@') + 1), e);
  const { results } = await db
    .prepare(`SELECT d.workspace_id, w.slug, w.name, d.domain, d.join_mode, d.join_role,
        EXISTS (SELECT 1 FROM workspace_join_requests r WHERE r.workspace_id = d.workspace_id AND r.user_id = ? AND r.decision IS NULL) AS requested
      FROM workspace_domains d JOIN workspaces w ON w.id = d.workspace_id
      WHERE d.domain IN (SELECT value FROM json_each(?)) AND d.verified_at IS NOT NULL AND d.join_mode != 'off' AND w.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = d.workspace_id AND m.user_id = ? AND m.status = 'active')`)
    .bind(userId, JSON.stringify([...byDomain.keys()]), userId)
    .all<{ workspace_id: number; slug: string; name: string; domain: string; join_mode: 'request' | 'auto'; join_role: 'viewer' | 'member'; requested: number }>();
  return results.map((r) => ({ workspaceId: r.workspace_id, slug: r.slug, name: r.name, domain: r.domain, email: byDomain.get(r.domain)!, mode: r.join_mode, role: r.join_role, requested: r.requested === 1 }));
}

/** Seats used and the limit, as SQL, for a join that needs an editor seat. Binds (ws, ws, now, ws). */
const SEAT_ROOM_SQL = `((SELECT count(*) FROM workspace_members WHERE workspace_id = ? AND status = 'active' AND role IN ('owner', 'admin', 'member'))
  + (SELECT count(*) FROM workspace_invites WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND role IN ('admin', 'member')))
  < (${INCLUDED_EDITORS} + (SELECT extra_seats FROM workspaces WHERE id = ?))`;

/**
 * Add someone as a member (domain auto-join, an approved request, SSO JIT or
 * SCIM). A removed member comes back; an active one keeps their role. An
 * editor role needs a free seat ('seats' when there isn't one).
 */
export async function addMember(db: D1Database, workspaceId: number, userId: number, role: MemberRole, source: 'domain' | 'request' | 'sso_jit' | 'scim', actorId: number | null, now: number): Promise<'ok' | 'already' | 'seats'> {
  if ((await activeRole(db, workspaceId, userId)) !== null) return 'already';
  const editor = role !== 'viewer';
  const res = await db
    .prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, status, source, invited_by, joined_at)
      SELECT ?, ?, ?, 'active', ?, ?, ? WHERE ? = 0 OR ${SEAT_ROOM_SQL}
      ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, status = 'active', source = excluded.source,
        invited_by = excluded.invited_by, joined_at = excluded.joined_at, removed_at = NULL
      WHERE workspace_members.status = 'removed'`)
    .bind(workspaceId, userId, role, source, actorId, now, editor ? 1 : 0, workspaceId, workspaceId, now, workspaceId)
    .run();
  if (res.meta.changes !== 1) return (await activeRole(db, workspaceId, userId)) !== null ? 'already' : 'seats';
  await auditStatement(db, { workspaceId, at: now, actorId, action: 'member.joined', targetType: 'user', targetId: String(userId), detail: { via: source, role } }).run();
  return 'ok';
}

export type JoinRequest = { userId: number; email: string; name: string | null; createdAt: number };

export async function requestToJoin(db: D1Database, workspaceId: number, userId: number, email: string, now: number): Promise<boolean> {
  const res = await db
    .prepare(`INSERT INTO workspace_join_requests (workspace_id, user_id, email, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (workspace_id, user_id) DO UPDATE SET email = excluded.email, created_at = excluded.created_at, decision = NULL, decided_by = NULL, decided_at = NULL
      WHERE workspace_join_requests.decision IS NOT NULL AND workspace_join_requests.decided_at < ?`)
    .bind(workspaceId, userId, email, now, now - 7 * 24 * 3600 * 1000)
    .run();
  if (res.meta.changes === 1) await auditStatement(db, { workspaceId, at: now, actorId: userId, action: 'member.join_requested', targetType: 'user', targetId: String(userId) }).run();
  return res.meta.changes === 1;
}

export async function listJoinRequests(db: D1Database, workspaceId: number): Promise<JoinRequest[]> {
  const { results } = await db
    .prepare(`SELECT r.user_id, r.email, u.name, r.created_at FROM workspace_join_requests r LEFT JOIN users u ON u.id = r.user_id
      WHERE r.workspace_id = ? AND r.decision IS NULL ORDER BY r.created_at`)
    .bind(workspaceId)
    .all<{ user_id: number; email: string; name: string | null; created_at: number }>();
  return results.map((r) => ({ userId: r.user_id, email: r.email, name: r.name, createdAt: r.created_at }));
}

/** Decide an open request. Approving adds them at the domain's join role (a seat permitting). */
export async function decideJoinRequest(db: D1Database, workspaceId: number, userId: number, approve: boolean, role: MemberRole, actorId: number, now: number): Promise<'ok' | 'not_found' | 'seats'> {
  const open = await db
    .prepare('SELECT email FROM workspace_join_requests WHERE workspace_id = ? AND user_id = ? AND decision IS NULL')
    .bind(workspaceId, userId)
    .first<{ email: string }>();
  if (open === null) return 'not_found';
  if (approve) {
    const added = await addMember(db, workspaceId, userId, role, 'request', actorId, now);
    if (added === 'seats') return 'seats';
  }
  await db
    .prepare('UPDATE workspace_join_requests SET decision = ?, decided_by = ?, decided_at = ? WHERE workspace_id = ? AND user_id = ? AND decision IS NULL')
    .bind(approve ? 'approved' : 'declined', actorId, now, workspaceId, userId)
    .run();
  if (!approve) await auditStatement(db, { workspaceId, at: now, actorId, action: 'member.join_declined', targetType: 'user', targetId: String(userId) }).run();
  return 'ok';
}

// ---- Audit log -------------------------------------------------------------

export type AuditEvent = { id: number; at: number; actorId: number | null; actorName: string | null; action: string; targetType: string | null; targetId: string | null; detail: Record<string, unknown> | null };

/** A page of the workspace's audit log, newest first. `before` is the id to continue below. */
export async function listAudit(
  db: D1Database,
  workspaceId: number,
  opts: { before?: number; limit: number; action?: string; since?: number; until?: number },
): Promise<{ events: AuditEvent[]; next: number | null }> {
  const where = ['a.workspace_id = ?'];
  const args: unknown[] = [workspaceId];
  if (opts.before !== undefined) { where.push('a.id < ?'); args.push(opts.before); }
  if (opts.action !== undefined) { where.push("(a.action = ? OR a.action LIKE ? ESCAPE '\\')"); args.push(opts.action, `${opts.action.replace(/[%_\\]/g, '\\$&')}.%`); }
  if (opts.since !== undefined) { where.push('a.at >= ?'); args.push(opts.since); }
  if (opts.until !== undefined) { where.push('a.at < ?'); args.push(opts.until); }
  const { results } = await db
    .prepare(`SELECT a.id, a.at, a.actor_id, COALESCE(u.name, u.email, u.login) AS actor_name, a.action, a.target_type, a.target_id, a.detail
      FROM workspace_audit a LEFT JOIN users u ON u.id = a.actor_id WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ?`)
    .bind(...args, opts.limit + 1)
    .all<{ id: number; at: number; actor_id: number | null; actor_name: string | null; action: string; target_type: string | null; target_id: string | null; detail: string | null }>();
  const rows = results.slice(0, opts.limit);
  return {
    events: rows.map((r) => ({ id: r.id, at: r.at, actorId: r.actor_id, actorName: r.actor_name, action: r.action, targetType: r.target_type, targetId: r.target_id, detail: parseDetail(r.detail) })),
    next: results.length > opts.limit ? rows[rows.length - 1]!.id : null,
  };
}

function parseDetail(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * One CSV cell. Quoted always; a cell a spreadsheet would read as a formula
 * (starting =, +, -, @, tab or carriage return) gets a leading apostrophe,
 * so an exported name like "=HYPERLINK(...)" stays text.
 */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function auditCsv(events: AuditEvent[]): string {
  const head = ['time', 'actor_id', 'actor', 'action', 'target_type', 'target_id', 'detail'].map(csvCell).join(',');
  return [head, ...events.map((e) => [new Date(e.at).toISOString(), e.actorId, e.actorName, e.action, e.targetType, e.targetId, e.detail].map(csvCell).join(','))].join('\r\n') + '\r\n';
}

// ---- SSO and SCIM ----------------------------------------------------------

export type SsoSettings = { workspaceId: number; organizationId: string; enforce: boolean; defaultRole: 'viewer' | 'member'; jit: boolean; directoryId: string | null };
type SsoRow = { workspace_id: number; organization_id: string; enforce: number; default_role: 'viewer' | 'member'; jit: number; directory_id: string | null };
const fromSso = (r: SsoRow): SsoSettings => ({ workspaceId: r.workspace_id, organizationId: r.organization_id, enforce: r.enforce === 1, defaultRole: r.default_role, jit: r.jit === 1, directoryId: r.directory_id });
const SSO_COLUMNS = 'workspace_id, organization_id, enforce, default_role, jit, directory_id';

export async function getSso(db: D1Database, workspaceId: number): Promise<SsoSettings | null> {
  const r = await db.prepare(`SELECT ${SSO_COLUMNS} FROM workspace_sso WHERE workspace_id = ?`).bind(workspaceId).first<SsoRow>();
  return r === null ? null : fromSso(r);
}

export async function ssoByOrganization(db: D1Database, organizationId: string): Promise<SsoSettings | null> {
  const r = await db.prepare(`SELECT ${SSO_COLUMNS} FROM workspace_sso WHERE organization_id = ?`).bind(organizationId).first<SsoRow>();
  return r === null ? null : fromSso(r);
}

export async function ssoByDirectory(db: D1Database, directoryId: string): Promise<SsoSettings | null> {
  const r = await db.prepare(`SELECT ${SSO_COLUMNS} FROM workspace_sso WHERE directory_id = ?`).bind(directoryId).first<SsoRow>();
  return r === null ? null : fromSso(r);
}

export async function createSso(db: D1Database, workspaceId: number, organizationId: string, actorId: number, now: number): Promise<void> {
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO workspace_sso (workspace_id, organization_id, created_at) VALUES (?, ?, ?)').bind(workspaceId, organizationId, now),
    auditStatement(db, { workspaceId, at: now, actorId, action: 'sso.configured', detail: { organization: organizationId } }),
  ]);
}

export async function updateSso(db: D1Database, workspaceId: number, change: { enforce?: boolean; defaultRole?: 'viewer' | 'member'; jit?: boolean }, actorId: number, now: number): Promise<void> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (change.enforce !== undefined) { sets.push('enforce = ?'); args.push(change.enforce ? 1 : 0); }
  if (change.defaultRole !== undefined) { sets.push('default_role = ?'); args.push(change.defaultRole); }
  if (change.jit !== undefined) { sets.push('jit = ?'); args.push(change.jit ? 1 : 0); }
  if (sets.length === 0) return;
  await db.batch([
    db.prepare(`UPDATE workspace_sso SET ${sets.join(', ')} WHERE workspace_id = ?`).bind(...args, workspaceId),
    auditStatement(db, { workspaceId, at: now, actorId, action: 'sso.settings_changed', detail: change }),
  ]);
}

export async function setDirectory(db: D1Database, workspaceId: number, directoryId: string | null, now: number): Promise<void> {
  // Disconnected: what the directory managed becomes editable in aired again.
  const release = directoryId === null
    ? [
        db.prepare(`UPDATE workspace_members SET source = 'invite' WHERE workspace_id = ? AND source = 'scim'`).bind(workspaceId),
        db.prepare(`UPDATE workspace_groups SET source = 'manual', external_id = NULL WHERE workspace_id = ? AND source = 'scim'`).bind(workspaceId),
      ]
    : [];
  await db.batch([
    ...release,
    db.prepare('UPDATE workspace_sso SET directory_id = ? WHERE workspace_id = ?').bind(directoryId, workspaceId),
    auditStatement(db, { workspaceId, at: now, actorId: null, action: directoryId === null ? 'scim.disconnected' : 'scim.connected', detail: directoryId === null ? undefined : { directory: directoryId } }),
  ]);
}

/** Members the directory manages: aired won't change or remove them by hand. */
export async function memberSource(db: D1Database, workspaceId: number, userId: number): Promise<string | null> {
  const r = await db.prepare(`SELECT source FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND status = 'active'`).bind(workspaceId, userId).first<{ source: string }>();
  return r?.source ?? null;
}

/** The aired account a verified email belongs to (one only), or null. */
async function accountForEmail(db: D1Database, email: string): Promise<number | null> {
  const { results } = await db
    .prepare('SELECT DISTINCT user_id FROM identities WHERE lower(email) = ? AND email_verified = 1 LIMIT 2')
    .bind(email.toLowerCase())
    .all<{ user_id: number }>();
  return results.length === 1 ? results[0]!.user_id : null;
}

/**
 * A directory user created or changed. Active: they're provisioned (linked
 * to their aired account when one exists with that verified email, else the
 * row waits for their first SSO sign-in) and get the SSO default role.
 * Inactive or deleted: their membership ends at once (removeMember: keys,
 * groups, shares and invites go too).
 */
export async function syncDirectoryUser(
  db: D1Database,
  sso: SsoSettings,
  user: { directoryUserId: string; email: string; active: boolean },
  now: number,
): Promise<'provisioned' | 'waiting' | 'deprovisioned' | 'seats'> {
  const email = user.email.toLowerCase();
  // Only an address at a domain this workspace verified links to an existing
  // aired account; any other waits for that person's own SSO sign-in.
  const linked = user.active && (await atVerifiedDomain(db, sso.workspaceId, email)) ? await accountForEmail(db, email) : null;
  const existing = await db
    .prepare('SELECT user_id FROM workspace_scim_users WHERE workspace_id = ? AND directory_user_id = ?')
    .bind(sso.workspaceId, user.directoryUserId)
    .first<{ user_id: number | null }>();
  const userId = existing?.user_id ?? linked;
  await db
    .prepare(`INSERT INTO workspace_scim_users (workspace_id, directory_user_id, email, active, user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, directory_user_id) DO UPDATE SET email = excluded.email, active = excluded.active, user_id = COALESCE(workspace_scim_users.user_id, excluded.user_id), updated_at = excluded.updated_at`)
    .bind(sso.workspaceId, user.directoryUserId, email, user.active ? 1 : 0, userId, now)
    .run();
  if (!user.active) {
    if (userId !== null) await deprovision(db, sso.workspaceId, userId, now);
    return 'deprovisioned';
  }
  if (userId === null) return 'waiting';
  const added = await addMember(db, sso.workspaceId, userId, sso.defaultRole, 'scim', null, now);
  if (added === 'seats') return 'seats';
  await db.prepare(`UPDATE workspace_members SET source = 'scim' WHERE workspace_id = ? AND user_id = ? AND status = 'active'`).bind(sso.workspaceId, userId).run();
  await applyPendingGroups(db, sso.workspaceId, user.directoryUserId, userId, now);
  return 'provisioned';
}

/** The directory removed someone: end their membership, even if they were an Owner (the primary owner excepted). */
async function deprovision(db: D1Database, workspaceId: number, userId: number, now: number): Promise<ChangeResult> {
  const primary = await db.prepare('SELECT primary_owner_id FROM workspaces WHERE id = ?').bind(workspaceId).first<{ primary_owner_id: number }>();
  if (primary?.primary_owner_id === userId) return 'last_owner';
  return removeMember(db, workspaceId, userId, 0, now);
}

/** On someone's first SSO sign-in: link any directory rows waiting for their email, and apply them. */
export async function linkWaitingDirectoryUser(db: D1Database, workspaceId: number, email: string, userId: number, now: number): Promise<boolean> {
  const { results } = await db
    .prepare('UPDATE workspace_scim_users SET user_id = ?, updated_at = ? WHERE workspace_id = ? AND email = ? AND user_id IS NULL AND active = 1 RETURNING directory_user_id')
    .bind(userId, now, workspaceId, email.toLowerCase())
    .all<{ directory_user_id: string }>();
  for (const r of results) await applyPendingGroups(db, workspaceId, r.directory_user_id, userId, now);
  return results.length > 0;
}

async function applyPendingGroups(db: D1Database, workspaceId: number, directoryUserId: string, userId: number, now: number): Promise<void> {
  await db
    .prepare(`INSERT OR IGNORE INTO workspace_group_members (group_id, user_id, added_at)
      SELECT p.group_id, ?, ? FROM workspace_scim_group_members p JOIN workspace_groups g ON g.id = p.group_id
      WHERE p.directory_user_id = ? AND g.workspace_id = ?`)
    .bind(userId, now, directoryUserId, workspaceId)
    .run();
}

/** A directory group created, renamed or deleted: a read-only group in aired. */
export async function syncDirectoryGroup(db: D1Database, workspaceId: number, group: { id: string; name: string; deleted: boolean }, now: number): Promise<void> {
  if (group.deleted) {
    const g = await db.prepare('SELECT id FROM workspace_groups WHERE workspace_id = ? AND external_id = ?').bind(workspaceId, group.id).first<{ id: number }>();
    if (g === null) return;
    await db.batch([
      bumpGroupSharedPages(db, g.id),
      db.prepare('DELETE FROM workspace_group_members WHERE group_id = ?').bind(g.id),
      db.prepare('DELETE FROM workspace_scim_group_members WHERE group_id = ?').bind(g.id),
      db.prepare(`DELETE FROM page_shares WHERE grantee_type = 'group' AND grantee = ?`).bind(String(g.id)),
      db.prepare('DELETE FROM workspace_groups WHERE id = ?').bind(g.id),
      auditStatement(db, { workspaceId, at: now, actorId: null, action: 'group.deleted', targetType: 'group', targetId: String(g.id), detail: { by: 'scim' } }),
    ]);
    return;
  }
  // A clashing hand-made name gets " (directory)" so neither is lost.
  const name = group.name.slice(0, 60) || 'Directory group';
  const clash = await db.prepare(`SELECT 1 AS x FROM workspace_groups WHERE workspace_id = ? AND name = ? AND (external_id IS NULL OR external_id != ?)`).bind(workspaceId, name, group.id).first();
  const finalName = clash === null ? name : `${name.slice(0, 48)} (directory)`;
  await db
    .prepare(`INSERT INTO workspace_groups (workspace_id, name, created_by, created_at, source, external_id) VALUES (?, ?, 0, ?, 'scim', ?)
      ON CONFLICT (workspace_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET name = excluded.name`)
    .bind(workspaceId, finalName, now, group.id)
    .run();
}

/** A directory user added to or removed from a directory group. */
export async function syncDirectoryGroupMember(db: D1Database, workspaceId: number, groupExternalId: string, directoryUserId: string, added: boolean, now: number): Promise<void> {
  const g = await db.prepare('SELECT id FROM workspace_groups WHERE workspace_id = ? AND external_id = ?').bind(workspaceId, groupExternalId).first<{ id: number }>();
  if (g === null) return;
  const u = await db
    .prepare('SELECT user_id FROM workspace_scim_users WHERE workspace_id = ? AND directory_user_id = ? AND active = 1')
    .bind(workspaceId, directoryUserId)
    .first<{ user_id: number | null }>();
  if (added) {
    await db.prepare('INSERT OR IGNORE INTO workspace_scim_group_members (group_id, directory_user_id) VALUES (?, ?)').bind(g.id, directoryUserId).run();
    if (u?.user_id != null && (await activeRole(db, workspaceId, u.user_id)) !== null) {
      await db.prepare('INSERT OR IGNORE INTO workspace_group_members (group_id, user_id, added_at) VALUES (?, ?, ?)').bind(g.id, u.user_id, now).run();
    }
  } else {
    await db.prepare('DELETE FROM workspace_scim_group_members WHERE group_id = ? AND directory_user_id = ?').bind(g.id, directoryUserId).run();
    if (u?.user_id != null) {
      const res = await db.prepare('DELETE FROM workspace_group_members WHERE group_id = ? AND user_id = ?').bind(g.id, u.user_id).run();
      if (res.meta.changes === 1) await bumpGroupSharedPages(db, g.id).run();
    }
  }
}

/** Whether a group is synced from the directory (read-only in aired). */
export async function groupIsSynced(db: D1Database, groupId: number): Promise<boolean> {
  const r = await db.prepare(`SELECT source FROM workspace_groups WHERE id = ?`).bind(groupId).first<{ source: string }>();
  return r?.source === 'scim';
}

/**
 * The WorkOS organization a workspace requires sessions to come through, or
 * null: only while it enforces SSO, is on Business and still has the "sso"
 * add-on (dropping the add-on can never lock a team out).
 */
export async function enforcedSsoOrg(db: D1Database, workspaceId: number): Promise<string | null> {
  const r = await db
    .prepare(`SELECT s.organization_id FROM workspace_sso s JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.workspace_id = ? AND s.enforce = 1 AND w.plan = 'business' AND w.deleted_at IS NULL AND w.addons LIKE '%"sso"%'`)
    .bind(workspaceId)
    .first<{ organization_id: string }>();
  return r?.organization_id ?? null;
}

/**
 * Record a Directory Sync event before applying it. Null when it should be
 * skipped: the same event id was applied already (a replay), or a newer event
 * about the same object was applied (this one arrived late). Otherwise a
 * release function: if applying the event fails, call it, and the claim is
 * taken back (the id forgotten, the object's newest time put back), so
 * WorkOS's retry applies it.
 */
export async function claimDirectoryEvent(db: D1Database, e: { id: string; at: number; directoryId: string; objectKey: string }, now: number): Promise<(() => Promise<void>) | null> {
  const prior = await db
    .prepare('SELECT event_at FROM workspace_directory_objects WHERE directory_id = ? AND object_key = ?')
    .bind(e.directoryId, e.objectKey)
    .first<{ event_at: number }>();
  if (prior !== null && prior.event_at > e.at) return null;
  const [, fresh] = await db.batch([
    db.prepare('DELETE FROM workspace_directory_events WHERE received_at < ?').bind(now - 30 * 24 * 3600 * 1000),
    db.prepare('INSERT OR IGNORE INTO workspace_directory_events (event_id, received_at) VALUES (?, ?) RETURNING 1 AS ok').bind(e.id, now),
  ]);
  const got = ((fresh as { results?: unknown[] } | undefined)?.results ?? []).length === 1 || (fresh as { meta?: { changes?: number } } | undefined)?.meta?.changes === 1;
  if (!got) return null;
  const res = await db
    .prepare(`INSERT INTO workspace_directory_objects (directory_id, object_key, event_at) VALUES (?, ?, ?)
      ON CONFLICT (directory_id, object_key) DO UPDATE SET event_at = excluded.event_at WHERE excluded.event_at >= workspace_directory_objects.event_at
      RETURNING 1 AS ok`)
    .bind(e.directoryId, e.objectKey, e.at)
    .first();
  if (res === null) {
    // A newer event got there in between: this one is late after all.
    await db.prepare('DELETE FROM workspace_directory_events WHERE event_id = ?').bind(e.id).run();
    return null;
  }
  return async () => {
    // Put the object's time back only if nothing newer has moved it since.
    await db.batch([
      db.prepare('DELETE FROM workspace_directory_events WHERE event_id = ?').bind(e.id),
      prior === null
        ? db.prepare('DELETE FROM workspace_directory_objects WHERE directory_id = ? AND object_key = ? AND event_at = ?').bind(e.directoryId, e.objectKey, e.at)
        : db.prepare('UPDATE workspace_directory_objects SET event_at = ? WHERE directory_id = ? AND object_key = ? AND event_at = ?').bind(prior.event_at, e.directoryId, e.objectKey, e.at),
    ]);
  };
}
