/**
 * D1 for team workspaces (migrations/0042_team_workspaces.sql): workspaces,
 * members, invites, groups, page shares and the audit trail. Only type
 * imports, so tests run the real SQL over node:sqlite.
 *
 * Every guardrail that could race is in the SQL itself: "at least one
 * active Owner", seats, single-use invites. Each change writes its audit row
 * in the same batch.
 */
import type { Grant, Level, MemberRole } from './workspace-roles.ts';
import { INCLUDED_EDITORS, canInvite } from './workspace-roles.ts';

export type Workspace = {
  id: number;
  slug: string;
  name: string;
  plan: string;
  extraSeats: number;
  primaryOwnerId: number;
  createdAt: number;
  /** Paid add-ons ('sso', 'scim'), set by billing or the operator. */
  addons: Addon[];
};

type WsRow = { id: number; slug: string; name: string; plan: string; extra_seats: number; primary_owner_id: number; created_at: number; addons: string | null };
function parseAddons(raw: string | null): Addon[] {
  try {
    const v: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(v) ? v.filter((a): a is Addon => a === 'sso' || a === 'scim') : [];
  } catch {
    return [];
  }
}
const fromWs = (r: WsRow): Workspace => ({
  id: r.id, slug: r.slug, name: r.name, plan: r.plan, extraSeats: r.extra_seats, primaryOwnerId: r.primary_owner_id, createdAt: r.created_at, addons: parseAddons(r.addons),
});
const WS_COLUMNS = 'id, slug, name, plan, extra_seats, primary_owner_id, created_at, addons';

/** Seats a workspace can fill, as SQL: 5 plus extra_seats. */
const SEAT_LIMIT_SQL = `(${INCLUDED_EDITORS} + (SELECT extra_seats FROM workspaces WHERE id = ?))`;
/** Editor seats used, as SQL: active editors plus pending editor invites. Binds (wsId, wsId, now). */
const SEATS_USED_SQL = `((SELECT count(*) FROM workspace_members WHERE workspace_id = ? AND status = 'active' AND role IN ('owner', 'admin', 'member'))
  + (SELECT count(*) FROM workspace_invites WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND role IN ('admin', 'member')))`;

const isEditor = (role: string) => role === 'owner' || role === 'admin' || role === 'member';

export function auditStatement(
  db: D1Database,
  e: { workspaceId: number; at: number; actorId: number | null; action: string; targetType?: string; targetId?: string; detail?: Record<string, unknown> },
): D1PreparedStatement {
  return db
    .prepare('INSERT INTO workspace_audit (workspace_id, at, actor_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(e.workspaceId, e.at, e.actorId, e.action, e.targetType ?? null, e.targetId ?? null, e.detail === undefined ? null : JSON.stringify(e.detail));
}

// ---- Workspaces ------------------------------------------------------------

/** Slug for a name: lowercase letters, digits and single dashes, 2–40 long. */
export function slugify(name: string): string {
  const s = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return s.length >= 2 ? s : `team-${s}`.replace(/-+$/, '');
}

export const RESERVED_SLUGS = new Set(['personal', 'me', 'new', 'all', 'api', 'admin', 'settings']);

/**
 * Make a team workspace with its creator as Owner. Null when the slug is
 * taken. It starts 'pending': Free limits until billing marks it 'team'
 * (setWorkspacePlan), so making a workspace never unlocks paid features.
 */
export type CreateResult = { ok: true; workspace: Workspace } | { ok: false; reason: 'slug_taken' | 'pending_exists' | 'per_day' | 'live_limit' };

/**
 * Make a team workspace for its creator. The caps are in the insert itself,
 * so parallel requests can't get round them: one 'pending' (unpaid)
 * workspace per person at a time, so free workspaces can't multiply Free
 * quotas; WORKSPACES_PER_DAY a day, deleted ones counted; 10 live.
 */
export async function createWorkspace(db: D1Database, ws: { name: string; slug: string; ownerId: number; now: number }): Promise<CreateResult> {
  const day = ws.now - 24 * 3600 * 1000;
  const row = await db
    .prepare(`INSERT OR IGNORE INTO workspaces (slug, name, plan, primary_owner_id, created_at)
      SELECT ?, ?, 'pending', ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM workspaces WHERE primary_owner_id = ? AND plan = 'pending' AND deleted_at IS NULL)
        AND (SELECT count(*) FROM workspaces WHERE primary_owner_id = ? AND created_at > ?) < ?
        AND (SELECT count(*) FROM workspaces WHERE primary_owner_id = ? AND deleted_at IS NULL) < ?
      RETURNING ${WS_COLUMNS}`)
    .bind(ws.slug, ws.name, ws.ownerId, ws.now, ws.ownerId, ws.ownerId, day, WORKSPACES_PER_DAY, ws.ownerId, LIVE_WORKSPACES)
    .first<WsRow>();
  if (row === null) {
    // Why not, for the answer.
    const r = await db
      .prepare(`SELECT (SELECT count(*) FROM workspaces WHERE slug = ?) AS taken,
        (SELECT count(*) FROM workspaces WHERE primary_owner_id = ? AND plan = 'pending' AND deleted_at IS NULL) AS pending,
        (SELECT count(*) FROM workspaces WHERE primary_owner_id = ? AND created_at > ?) AS today`)
      .bind(ws.slug, ws.ownerId, ws.ownerId, day)
      .first<{ taken: number; pending: number; today: number }>();
    return { ok: false, reason: (r?.pending ?? 0) > 0 ? 'pending_exists' : (r?.today ?? 0) >= WORKSPACES_PER_DAY ? 'per_day' : (r?.taken ?? 0) > 0 ? 'slug_taken' : 'live_limit' };
  }
  await db.batch([
    db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, status, source, joined_at) VALUES (?, ?, 'owner', 'active', 'owner', ?)`).bind(row.id, ws.ownerId, ws.now),
    auditStatement(db, { workspaceId: row.id, at: ws.now, actorId: ws.ownerId, action: 'workspace.created', detail: { name: ws.name, slug: ws.slug } }),
  ]);
  return { ok: true, workspace: fromWs(row) };
}

export async function getWorkspace(db: D1Database, id: number): Promise<Workspace | null> {
  const r = await db.prepare(`SELECT ${WS_COLUMNS} FROM workspaces WHERE id = ? AND deleted_at IS NULL`).bind(id).first<WsRow>();
  return r === null ? null : fromWs(r);
}

export async function getWorkspaceBySlug(db: D1Database, slug: string): Promise<Workspace | null> {
  const r = await db.prepare(`SELECT ${WS_COLUMNS} FROM workspaces WHERE slug = ? AND deleted_at IS NULL`).bind(slug).first<WsRow>();
  return r === null ? null : fromWs(r);
}

export async function renameWorkspace(db: D1Database, id: number, name: string, actorId: number, now: number): Promise<void> {
  await db.batch([
    db.prepare('UPDATE workspaces SET name = ? WHERE id = ? AND deleted_at IS NULL').bind(name, id),
    auditStatement(db, { workspaceId: id, at: now, actorId, action: 'workspace.renamed', detail: { name } }),
  ]);
}

/** Soft-delete a workspace with no live pages. False when it still has some. */
export async function deleteWorkspace(db: D1Database, id: number, actorId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare(`UPDATE workspaces SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM pages WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?))`)
    .bind(now, id, -id, now)
    .run();
  if (res.meta.changes !== 1) return false;
  await db.batch([
    db.prepare(`UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE workspace_id = ? AND status = 'active'`).bind(now, id),
    db.prepare(`UPDATE workspace_invites SET revoked_at = ? WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL`).bind(now, id),
    db.prepare(`UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND revoked_at IS NULL`).bind(now, String(id)),
    // Its domains are free for another workspace to verify, and its company sign-in ends.
    db.prepare('DELETE FROM workspace_domains WHERE workspace_id = ?').bind(id),
    db.prepare('DELETE FROM projects WHERE owner_id = ?').bind(-id),
    db.prepare('DELETE FROM workspace_join_requests WHERE workspace_id = ?').bind(id),
    db.prepare('DELETE FROM workspace_sso WHERE workspace_id = ?').bind(id),
    auditStatement(db, { workspaceId: id, at: now, actorId, action: 'workspace.deleted' }),
  ]);
  return true;
}

export type WorkspacePlan = 'pending' | 'team' | 'business' | 'lapsed';
export type Addon = 'sso' | 'scim';

/**
 * The workspace's plan and bought seats. Called only by billing (the signed
 * Stripe webhook) and the operator's ADMIN_TOKEN route: nothing a member can
 * reach. False when there's no such live workspace.
 */
export async function setWorkspacePlan(
  db: D1Database,
  id: number,
  change: { plan: WorkspacePlan; interval?: 'month' | 'year' | null; extraSeats?: number; addons?: Addon[] },
  actor: string,
  now: number,
  /**
   * From billing: the subscription the event is about. It applies only when
   * it's the workspace's own subscription, or none is recorded yet, or the
   * workspace isn't paid now and this one is paid (a new subscription after
   * the old one ended). Anything else (a late event from an old
   * subscription) changes nothing.
   */
  subscription?: { id: string; paid: boolean },
): Promise<boolean> {
  const sets = ['plan = ?'];
  const args: unknown[] = [change.plan];
  if (subscription !== undefined) { sets.push('subscription_id = ?'); args.push(subscription.id); }
  if (change.interval !== undefined) { sets.push('billing_interval = ?'); args.push(change.interval); }
  if (change.extraSeats !== undefined) { sets.push('extra_seats = ?'); args.push(Math.max(0, Math.floor(change.extraSeats))); }
  if (change.addons !== undefined) { sets.push('addons = ?'); args.push(JSON.stringify([...new Set(change.addons)].sort())); }
  const guard = subscription === undefined
    ? ''
    : ` AND (subscription_id IS NULL OR subscription_id = ? OR (? = 1 AND plan NOT IN ('team', 'business')))`;
  const guardArgs = subscription === undefined ? [] : [subscription.id, subscription.paid ? 1 : 0];
  const res = await db.prepare(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL${guard}`).bind(...args, id, ...guardArgs).run();
  if (res.meta.changes !== 1) return false;
  await auditStatement(db, { workspaceId: id, at: now, actorId: null, action: 'workspace.plan_changed', detail: { ...change, by: actor } }).run();
  return true;
}

// ---- Members ---------------------------------------------------------------

/** The person's active role in a workspace, or null (not a member, removed, or the workspace is gone). */
export async function activeRole(db: D1Database, workspaceId: number, userId: number): Promise<MemberRole | null> {
  const r = await db
    .prepare(`SELECT m.role FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.workspace_id = ? AND m.user_id = ? AND m.status = 'active' AND w.deleted_at IS NULL`)
    .bind(workspaceId, userId)
    .first<{ role: MemberRole }>();
  return r?.role ?? null;
}

export type MyWorkspace = Workspace & { role: MemberRole };

/** Every live team workspace the person is an active member of, by name. */
export async function listMyWorkspaces(db: D1Database, userId: number): Promise<MyWorkspace[]> {
  const { results } = await db
    .prepare(`SELECT w.id, w.slug, w.name, w.plan, w.extra_seats, w.primary_owner_id, w.created_at, w.addons, m.role
      FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = ? AND m.status = 'active' AND w.deleted_at IS NULL ORDER BY w.name COLLATE NOCASE, w.id`)
    .bind(userId)
    .all<WsRow & { role: MemberRole }>();
  return results.map((r) => ({ ...fromWs(r), role: r.role }));
}

export type Member = { userId: number; role: MemberRole; email: string | null; name: string | null; login: string | null; joinedAt: number };

export async function listMembers(db: D1Database, workspaceId: number): Promise<Member[]> {
  const { results } = await db
    .prepare(`SELECT m.user_id, m.role, m.joined_at, u.email, u.name, u.login FROM workspace_members m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = ? AND m.status = 'active'
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, m.joined_at`)
    .bind(workspaceId)
    .all<{ user_id: number; role: MemberRole; joined_at: number; email: string | null; name: string | null; login: string | null }>();
  return results.map((r) => ({ userId: r.user_id, role: r.role, email: r.email, name: r.name, login: r.login, joinedAt: r.joined_at }));
}

export type SeatUse = { used: number; limit: number; viewers: number };

export async function seatUse(db: D1Database, workspaceId: number, now: number): Promise<SeatUse> {
  const r = await db
    .prepare(`SELECT ${SEATS_USED_SQL} AS used, ${SEAT_LIMIT_SQL} AS lim,
      (SELECT count(*) FROM workspace_members WHERE workspace_id = ? AND status = 'active' AND role = 'viewer') AS viewers`)
    .bind(workspaceId, workspaceId, now, workspaceId, workspaceId)
    .first<{ used: number; lim: number | null; viewers: number }>();
  return { used: r?.used ?? 0, limit: r?.lim ?? INCLUDED_EDITORS, viewers: r?.viewers ?? 0 };
}

export type ChangeResult = 'ok' | 'not_found' | 'last_owner' | 'seats';

/**
 * Change an active member's role. Refused when it would leave no active
 * Owner, or would need an editor seat the workspace hasn't got.
 */
export async function changeRole(db: D1Database, workspaceId: number, userId: number, to: MemberRole, actorId: number, now: number): Promise<ChangeResult> {
  const current = await db
    .prepare(`SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND status = 'active'`)
    .bind(workspaceId, userId)
    .first<{ role: MemberRole }>();
  if (current === null) return 'not_found';
  if (current.role === to) return 'ok';
  const needsSeat = isEditor(to) && !isEditor(current.role);
  const [res] = await db.batch([
    db
      .prepare(`UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND role = ?
        AND (role != 'owner' OR (SELECT count(*) FROM workspace_members WHERE workspace_id = ? AND role = 'owner' AND status = 'active') > 1)
        AND (? = 0 OR ${SEATS_USED_SQL} < ${SEAT_LIMIT_SQL}) RETURNING 1 AS ok`)
      .bind(to, workspaceId, userId, current.role, workspaceId, needsSeat ? 1 : 0, workspaceId, workspaceId, now, workspaceId),
    db
      .prepare(`INSERT INTO workspace_audit (workspace_id, at, actor_id, action, target_type, target_id, detail)
        SELECT ?, ?, ?, 'member.role_changed', 'user', ?, ? WHERE changes() = 1`)
      .bind(workspaceId, now, actorId, String(userId), JSON.stringify({ from: current.role, to })),
    // Demoted: invites they made above what they may now invite are revoked (a
    // Viewer can't invite at all), so they can't leave and come back higher.
    db
      .prepare(`UPDATE workspace_invites SET revoked_at = ? WHERE workspace_id = ? AND invited_by = ? AND accepted_at IS NULL AND revoked_at IS NULL
        AND role IN (SELECT value FROM json_each(?))
        AND EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ? AND status = 'active' AND role = ?)`)
      .bind(now, workspaceId, userId, JSON.stringify((['admin', 'member', 'viewer'] as const).filter((r) => !canInvite(to, r))), workspaceId, userId, to),
  ]);
  if (changesOf(res) === 1) return 'ok';
  if (current.role === 'owner') return 'last_owner';
  return needsSeat ? 'seats' : 'not_found';
}

const changesOf = (r: unknown): number => {
  const meta = (r as { meta?: { changes?: number } } | undefined)?.meta;
  if (typeof meta?.changes === 'number') return meta.changes;
  // node:sqlite stand-in: RETURNING rows instead of meta.
  return ((r as { results?: unknown[] } | undefined)?.results ?? []).length;
};

/**
 * Remove a member (or let them leave), and at once: their membership ends,
 * their API keys scoped to this workspace are revoked, they leave its
 * groups, and shares made to them by name on its pages go. Their pages stay
 * with the workspace. Refused when it would leave no active Owner.
 */
export async function removeMember(db: D1Database, workspaceId: number, userId: number, actorId: number, now: number): Promise<ChangeResult> {
  const res = await db
    .prepare(`UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE workspace_id = ? AND user_id = ? AND status = 'active'
      AND (role != 'owner' OR (SELECT count(*) FROM workspace_members WHERE workspace_id = ? AND role = 'owner' AND status = 'active') > 1)
      RETURNING role`)
    .bind(now, workspaceId, userId, workspaceId)
    .first<{ role: string }>();
  if (res === null) {
    const r = await activeRole(db, workspaceId, userId);
    return r === 'owner' ? 'last_owner' : 'not_found';
  }
  await db.batch(revokeMemberAccess(db, workspaceId, userId, now, actorId === userId ? 'member.left' : 'member.removed', actorId));
  return 'ok';
}

/** Everything that goes with a membership when it ends. */
function revokeMemberAccess(db: D1Database, workspaceId: number, userId: number, now: number, action: string, actorId: number): D1PreparedStatement[] {
  return [
    db.prepare(`UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND workspace_id = ? AND revoked_at IS NULL`).bind(now, userId, String(workspaceId)),
    db.prepare(`DELETE FROM workspace_group_members WHERE user_id = ? AND group_id IN (SELECT id FROM workspace_groups WHERE workspace_id = ?)`).bind(userId, workspaceId),
    db.prepare(`DELETE FROM page_shares WHERE grantee_type = 'user' AND grantee = ? AND page_id IN (SELECT id FROM pages WHERE owner_id = ?)`).bind(String(userId), -workspaceId),
    // Shares to their email on this workspace's pages go too: they'd make them a guest of pages they just lost.
    db.prepare(`DELETE FROM page_shares WHERE grantee_type = 'email' AND grantee = (SELECT lower(email) FROM users WHERE id = ?) AND page_id IN (SELECT id FROM pages WHERE owner_id = ?)`).bind(userId, -workspaceId),
    // Their open invites (a link they made could let them straight back in).
    db.prepare(`UPDATE workspace_invites SET revoked_at = ? WHERE workspace_id = ? AND invited_by = ? AND accepted_at IS NULL AND revoked_at IS NULL`).bind(now, workspaceId, userId),
    // Viewer tokens issued on the workspace's "only these people" pages end (lib/access-store.ts).
    bumpAccessVersions(db, workspaceId),
    auditStatement(db, { workspaceId, at: now, actorId, action, targetType: 'user', targetId: String(userId) }),
  ];
}

/** A new access version for every "only these people" page of a workspace: viewer tokens issued before stop working. */
function bumpAccessVersions(db: D1Database, workspaceId: number): D1PreparedStatement {
  return db.prepare(`UPDATE pages SET access_version = access_version + 1 WHERE owner_id = ? AND access = 'people' AND deleted_at IS NULL`).bind(-workspaceId);
}

/** A new access version for one page (a share went or got smaller). */
export function bumpPageAccessVersion(db: D1Database, pageId: string): D1PreparedStatement {
  return db.prepare(`UPDATE pages SET access_version = access_version + 1 WHERE id = ?`).bind(pageId);
}

/** Every team membership of an account that's being deleted ends, with its keys and shares. */
export async function removeAllMemberships(db: D1Database, userId: number, now: number): Promise<void> {
  const { results } = await db
    .prepare(`UPDATE workspace_members SET status = 'removed', removed_at = ? WHERE user_id = ? AND status = 'active' RETURNING workspace_id`)
    .bind(now, userId)
    .all<{ workspace_id: number }>();
  const stmts = results.flatMap((r) => revokeMemberAccess(db, r.workspace_id, userId, now, 'member.account_deleted', userId));
  stmts.push(db.prepare(`DELETE FROM page_shares WHERE grantee_type = 'user' AND grantee = ?`).bind(String(userId)));
  await db.batch(stmts);
}

// ---- Invites ---------------------------------------------------------------

export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;

export type Invite = { id: string; kind: 'email' | 'link'; email: string | null; role: MemberRole; invitedBy: number; createdAt: number; expiresAt: number };

export type InviteResult = { ok: true } | { ok: false; reason: 'seats' | 'already_member' | 'inviter_daily' | 'workspace_daily' };

/**
 * Store an invite (only the token's hash). An editor invite holds a seat
 * until it's accepted, revoked or expires, so the seat count and the insert
 * are one statement. A new email invite for an address replaces an open one.
 */
export async function createInvite(
  db: D1Database,
  inv: { id: string; workspaceId: number; kind: 'email' | 'link'; email: string | null; role: Exclude<MemberRole, 'owner'>; tokenHash: string; invitedBy: number; now: number; ttlMs?: number; workspaceDailyCap?: number },
): Promise<InviteResult> {
  if (inv.email !== null) {
    const member = await db
      .prepare(`SELECT 1 AS x FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.status = 'active' AND lower(u.email) = ?`)
      .bind(inv.workspaceId, inv.email)
      .first<{ x: number }>();
    if (member !== null) return { ok: false, reason: 'already_member' };
    await db
      .prepare(`UPDATE workspace_invites SET revoked_at = ? WHERE workspace_id = ? AND kind = 'email' AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL`)
      .bind(inv.now, inv.workspaceId, inv.email)
      .run();
  }
  const needsSeat = isEditor(inv.role);
  const expiresAt = inv.now + (inv.ttlMs ?? INVITE_TTL_MS);
  const [res] = await db.batch([
    db
      .prepare(`INSERT INTO workspace_invites (id, workspace_id, kind, email, role, token_hash, invited_by, created_at, expires_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (? = 0 OR ${SEATS_USED_SQL} < ${SEAT_LIMIT_SQL})
          AND (SELECT count(*) FROM workspace_invites WHERE invited_by = ? AND created_at > ?) < ?
          AND (SELECT count(*) FROM workspace_invites WHERE workspace_id = ? AND created_at > ?) < ?
        RETURNING 1 AS ok`)
      .bind(inv.id, inv.workspaceId, inv.kind, inv.email, inv.role, inv.tokenHash, inv.invitedBy, inv.now, expiresAt, needsSeat ? 1 : 0, inv.workspaceId, inv.workspaceId, inv.now, inv.workspaceId,
        inv.invitedBy, inv.now - 24 * 3600 * 1000, INVITES_PER_INVITER_PER_DAY, inv.workspaceId, inv.now - 24 * 3600 * 1000, inv.workspaceDailyCap ?? INVITES_PER_WORKSPACE_PER_DAY),
    db
      .prepare(`INSERT INTO workspace_audit (workspace_id, at, actor_id, action, target_type, target_id, detail)
        SELECT ?, ?, ?, 'member.invited', 'invite', ?, ? WHERE changes() = 1`)
      .bind(inv.workspaceId, inv.now, inv.invitedBy, inv.id, JSON.stringify({ kind: inv.kind, role: inv.role, ...(inv.email !== null ? { email: inv.email } : {}) })),
  ]);
  if (changesOf(res) === 1) return { ok: true };
  // Why not, for the answer: the caps are in the insert, this only names one.
  const day = inv.now - 24 * 3600 * 1000;
  const r = await db
    .prepare('SELECT (SELECT count(*) FROM workspace_invites WHERE invited_by = ? AND created_at > ?) AS mine, (SELECT count(*) FROM workspace_invites WHERE workspace_id = ? AND created_at > ?) AS ws')
    .bind(inv.invitedBy, day, inv.workspaceId, day)
    .first<{ mine: number; ws: number }>();
  if ((r?.mine ?? 0) >= INVITES_PER_INVITER_PER_DAY) return { ok: false, reason: 'inviter_daily' };
  if ((r?.ws ?? 0) >= (inv.workspaceDailyCap ?? INVITES_PER_WORKSPACE_PER_DAY)) return { ok: false, reason: 'workspace_daily' };
  return { ok: false, reason: 'seats' };
}

export async function listInvites(db: D1Database, workspaceId: number, now: number): Promise<Invite[]> {
  const { results } = await db
    .prepare(`SELECT id, kind, email, role, invited_by, created_at, expires_at FROM workspace_invites
      WHERE workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`)
    .bind(workspaceId, now)
    .all<{ id: string; kind: 'email' | 'link'; email: string | null; role: MemberRole; invited_by: number; created_at: number; expires_at: number }>();
  return results.map((r) => ({ id: r.id, kind: r.kind, email: r.email, role: r.role, invitedBy: r.invited_by, createdAt: r.created_at, expiresAt: r.expires_at }));
}

export async function revokeInvite(db: D1Database, workspaceId: number, id: string, actorId: number, now: number): Promise<boolean> {
  const [res] = await db.batch([
    db.prepare(`UPDATE workspace_invites SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND accepted_at IS NULL AND revoked_at IS NULL RETURNING 1 AS ok`).bind(now, id, workspaceId),
    db
      .prepare(`INSERT INTO workspace_audit (workspace_id, at, actor_id, action, target_type, target_id) SELECT ?, ?, ?, 'invite.revoked', 'invite', ? WHERE changes() = 1`)
      .bind(workspaceId, now, actorId, id),
  ]);
  return changesOf(res) === 1;
}

/** An open invite by its token's hash, with its workspace: for the accept page. */
export async function findInvite(db: D1Database, tokenHash: string, now: number): Promise<(Invite & { workspaceId: number; workspaceName: string }) | null> {
  const r = await db
    .prepare(`SELECT i.id, i.kind, i.email, i.role, i.invited_by, i.created_at, i.expires_at, i.workspace_id, w.name FROM workspace_invites i
      JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.token_hash = ? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? AND w.deleted_at IS NULL`)
    .bind(tokenHash, now)
    .first<{ id: string; kind: 'email' | 'link'; email: string | null; role: MemberRole; invited_by: number; created_at: number; expires_at: number; workspace_id: number; name: string }>();
  return r === null
    ? null
    : { id: r.id, kind: r.kind, email: r.email, role: r.role, invitedBy: r.invited_by, createdAt: r.created_at, expiresAt: r.expires_at, workspaceId: r.workspace_id, workspaceName: r.name };
}

export type AcceptResult = { ok: true; workspaceId: number; role: MemberRole } | { ok: false; reason: 'invalid' | 'wrong_email' };

/**
 * Accept an invite: once. An email invite needs the signed-in person's
 * verified email to match. Marking it used and adding the member are one
 * batch, and the member row is only written if this call marked it, so two
 * parallel accepts can't both join. Someone already active keeps their role.
 */
export async function acceptInvite(db: D1Database, tokenHash: string, user: { id: number; email: string | null }, now: number): Promise<AcceptResult> {
  const inv = await findInvite(db, tokenHash, now);
  if (inv === null) return { ok: false, reason: 'invalid' };
  if (inv.kind === 'email' && (user.email === null || user.email.toLowerCase() !== inv.email)) return { ok: false, reason: 'wrong_email' };
  // Nobody accepts their own invite, and the inviter must still be allowed to
  // invite at that role (still a member, not demoted below it).
  if (inv.invitedBy === user.id) return { ok: false, reason: 'invalid' };
  if (!canInvite(await activeRole(db, inv.workspaceId, inv.invitedBy), inv.role)) return { ok: false, reason: 'invalid' };
  const [marked] = await db.batch([
    db
      .prepare(`UPDATE workspace_invites SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND invited_by != ? RETURNING 1 AS ok`)
      .bind(now, user.id, inv.id, now, user.id),
    db
      .prepare(`INSERT INTO workspace_members (workspace_id, user_id, role, status, source, invited_by, joined_at)
        SELECT workspace_id, ?, role, 'active', CASE kind WHEN 'email' THEN 'invite' ELSE 'link' END, invited_by, ? FROM workspace_invites
        WHERE id = ? AND accepted_by = ? AND accepted_at = ?
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, status = 'active', source = excluded.source,
          invited_by = excluded.invited_by, joined_at = excluded.joined_at, removed_at = NULL
        WHERE workspace_members.status = 'removed'`)
      .bind(user.id, now, inv.id, user.id, now),
    db
      .prepare(`INSERT INTO workspace_audit (workspace_id, at, actor_id, action, target_type, target_id)
        SELECT ?, ?, ?, 'invite.accepted', 'invite', ? WHERE EXISTS (SELECT 1 FROM workspace_invites WHERE id = ? AND accepted_by = ? AND accepted_at = ?)`)
      .bind(inv.workspaceId, now, user.id, inv.id, inv.id, user.id, now),
  ]);
  if (changesOf(marked) !== 1) return { ok: false, reason: 'invalid' };
  const role = (await activeRole(db, inv.workspaceId, user.id)) ?? inv.role;
  return { ok: true, workspaceId: inv.workspaceId, role };
}

// ---- Groups ----------------------------------------------------------------

export type Group = { id: number; name: string; members: number[]; source: 'manual' | 'scim' };

export async function listGroups(db: D1Database, workspaceId: number): Promise<Group[]> {
  const { results } = await db
    .prepare(`SELECT g.id, g.name, g.source, (SELECT json_group_array(gm.user_id) FROM workspace_group_members gm
        JOIN workspace_members m ON m.user_id = gm.user_id AND m.workspace_id = g.workspace_id AND m.status = 'active'
        WHERE gm.group_id = g.id) AS members
      FROM workspace_groups g WHERE g.workspace_id = ? ORDER BY g.name`)
    .bind(workspaceId)
    .all<{ id: number; name: string; members: string; source: string }>();
  return results.map((r) => ({ id: r.id, name: r.name, members: (JSON.parse(r.members) as number[]).filter((n) => typeof n === 'number'), source: r.source === 'scim' ? 'scim' : 'manual' }));
}

export async function getGroup(db: D1Database, workspaceId: number, groupId: number): Promise<{ id: number; name: string } | null> {
  return db.prepare('SELECT id, name FROM workspace_groups WHERE id = ? AND workspace_id = ?').bind(groupId, workspaceId).first<{ id: number; name: string }>();
}

/** A new group, or null when the workspace already has one by that name. */
export async function createGroup(db: D1Database, workspaceId: number, name: string, actorId: number, now: number): Promise<number | null> {
  const row = await db
    .prepare('INSERT OR IGNORE INTO workspace_groups (workspace_id, name, created_by, created_at) VALUES (?, ?, ?, ?) RETURNING id')
    .bind(workspaceId, name, actorId, now)
    .first<{ id: number }>();
  if (row === null) return null;
  await auditStatement(db, { workspaceId, at: now, actorId, action: 'group.created', targetType: 'group', targetId: String(row.id), detail: { name } }).run();
  return row.id;
}

export async function deleteGroup(db: D1Database, workspaceId: number, groupId: number, actorId: number, now: number): Promise<boolean> {
  const found = await getGroup(db, workspaceId, groupId);
  if (found === null) return false;
  await db.batch([
    // Viewer tokens on restricted pages shared with the group stop (lib/access-store.ts), before the shares go.
    bumpGroupSharedPages(db, groupId),
    db.prepare('DELETE FROM workspace_group_members WHERE group_id = ?').bind(groupId),
    db.prepare(`DELETE FROM page_shares WHERE grantee_type = 'group' AND grantee = ?`).bind(String(groupId)),
    db.prepare('DELETE FROM workspace_groups WHERE id = ? AND workspace_id = ?').bind(groupId, workspaceId),
    auditStatement(db, { workspaceId, at: now, actorId, action: 'group.deleted', targetType: 'group', targetId: String(groupId) }),
  ]);
  return true;
}

/** Add an active member of the workspace to one of its groups. False when they aren't one. */
export async function addGroupMember(db: D1Database, workspaceId: number, groupId: number, userId: number, actorId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare(`INSERT OR IGNORE INTO workspace_group_members (group_id, user_id, added_at)
      SELECT g.id, ?, ? FROM workspace_groups g JOIN workspace_members m ON m.workspace_id = g.workspace_id AND m.user_id = ? AND m.status = 'active'
      WHERE g.id = ? AND g.workspace_id = ?`)
    .bind(userId, now, userId, groupId, workspaceId)
    .run();
  if (res.meta.changes === 1) {
    await auditStatement(db, { workspaceId, at: now, actorId, action: 'group.member_added', targetType: 'group', targetId: String(groupId), detail: { user: userId } }).run();
    return true;
  }
  return (await activeRole(db, workspaceId, userId)) !== null && (await getGroup(db, workspaceId, groupId)) !== null;
}

export async function removeGroupMember(db: D1Database, workspaceId: number, groupId: number, userId: number, actorId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare('DELETE FROM workspace_group_members WHERE group_id = (SELECT id FROM workspace_groups WHERE id = ? AND workspace_id = ?) AND user_id = ?')
    .bind(groupId, workspaceId, userId)
    .run();
  if (res.meta.changes === 1) {
    await db.batch([
      bumpGroupSharedPages(db, groupId),
      auditStatement(db, { workspaceId, at: now, actorId, action: 'group.member_removed', targetType: 'group', targetId: String(groupId), detail: { user: userId } }),
    ]);
  }
  return res.meta.changes === 1;
}

/** A new access version for every restricted page shared with a group: someone left it, or it went. */
export function bumpGroupSharedPages(db: D1Database, groupId: number): D1PreparedStatement {
  return db
    .prepare(`UPDATE pages SET access_version = access_version + 1 WHERE access = 'people' AND deleted_at IS NULL
      AND id IN (SELECT page_id FROM page_shares WHERE grantee_type = 'group' AND grantee = ?)`)
    .bind(String(groupId));
}

/** The groups in a workspace a person belongs to. */
export async function groupIdsOf(db: D1Database, workspaceId: number, userId: number): Promise<number[]> {
  const { results } = await db
    .prepare('SELECT gm.group_id FROM workspace_group_members gm JOIN workspace_groups g ON g.id = gm.group_id WHERE g.workspace_id = ? AND gm.user_id = ?')
    .bind(workspaceId, userId)
    .all<{ group_id: number }>();
  return results.map((r) => r.group_id);
}

// ---- Page shares -----------------------------------------------------------

export type Share = Grant & { createdBy: number; createdAt: number };

export async function sharesOf(db: D1Database, pageId: string): Promise<Share[]> {
  const { results } = await db
    .prepare('SELECT grantee_type, grantee, level, created_by, created_at, expires_at FROM page_shares WHERE page_id = ? ORDER BY created_at')
    .bind(pageId)
    .all<{ grantee_type: Grant['type']; grantee: string; level: Level; created_by: number; created_at: number; expires_at: number | null }>();
  return results.map((r) => ({ type: r.grantee_type, grantee: r.grantee, level: r.level, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at }));
}

/** Shares for many pages at once, for a list. */
export async function sharesFor(db: D1Database, pageIds: string[]): Promise<Map<string, Grant[]>> {
  const out = new Map<string, Grant[]>();
  if (pageIds.length === 0) return out;
  const { results } = await db
    .prepare('SELECT page_id, grantee_type, grantee, level, expires_at FROM page_shares WHERE page_id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(pageIds))
    .all<{ page_id: string; grantee_type: Grant['type']; grantee: string; level: Level; expires_at: number | null }>();
  for (const r of results) {
    const list = out.get(r.page_id) ?? [];
    list.push({ type: r.grantee_type, grantee: r.grantee, level: r.level, expiresAt: r.expires_at });
    out.set(r.page_id, list);
  }
  return out;
}

/**
 * Share a page, or change an existing share. With `peopleLimit` (a guest's
 * email), a new guest only goes in while the page's own list plus its
 * in-date guests is under the limit, checked in the same statement; an
 * existing guest share can always be changed. False when the limit stopped it.
 */
export async function putShare(
  db: D1Database,
  s: { pageId: string; type: Grant['type']; grantee: string; level: Level; createdBy: number; now: number; expiresAt: number | null; workspaceId: number | null; peopleLimit?: number },
): Promise<boolean> {
  const limited = s.peopleLimit !== undefined;
  const stmts = [
    db
      .prepare(`INSERT INTO page_shares (page_id, grantee_type, grantee, level, created_by, created_at, expires_at)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? = 0
          OR EXISTS (SELECT 1 FROM page_shares WHERE page_id = ? AND grantee_type = ? AND grantee = ? AND (expires_at IS NULL OR expires_at > ?))
          OR (SELECT count(*) FROM page_access WHERE page_id = ? AND entry NOT LIKE '@%')
            + (SELECT count(*) FROM page_shares WHERE page_id = ? AND grantee_type = 'email' AND (expires_at IS NULL OR expires_at > ?)) < ?
        ON CONFLICT (page_id, grantee_type, grantee) DO UPDATE SET level = excluded.level, expires_at = excluded.expires_at
        RETURNING 1 AS ok`)
      .bind(s.pageId, s.type, s.grantee, s.level, s.createdBy, s.now, s.expiresAt, limited ? 1 : 0, s.pageId, s.type, s.grantee, s.now, s.pageId, s.pageId, s.now, s.peopleLimit ?? 0),
  ];
  if (s.workspaceId !== null) {
    stmts.push(
      db
        .prepare(`INSERT INTO workspace_audit (workspace_id, at, actor_id, action, target_type, target_id, detail) SELECT ?, ?, ?, 'page.shared', 'page', ?, ? WHERE changes() = 1`)
        .bind(s.workspaceId, s.now, s.createdBy, s.pageId, JSON.stringify({ to: `${s.type}:${s.grantee}`, level: s.level })),
    );
  }
  const [res] = await db.batch(stmts);
  return changesOf(res) === 1;
}

export async function deleteShare(db: D1Database, pageId: string, type: Grant['type'], grantee: string, actorId: number, now: number, workspaceId: number | null): Promise<boolean> {
  const res = await db.prepare('DELETE FROM page_shares WHERE page_id = ? AND grantee_type = ? AND grantee = ?').bind(pageId, type, grantee).run();
  // Viewer tokens issued while they had it stop (lib/access-store.ts).
  if (res.meta.changes === 1) await bumpPageAccessVersion(db, pageId).run();
  if (res.meta.changes === 1 && workspaceId !== null) {
    await auditStatement(db, { workspaceId, at: now, actorId, action: 'page.unshared', targetType: 'page', targetId: pageId, detail: { to: `${type}:${grantee}` } }).run();
  }
  return res.meta.changes === 1;
}

/** Guest emails shared on a page and still in date: they may open it with an email code. */
export async function guestEmails(db: D1Database, pageId: string, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT grantee FROM page_shares WHERE page_id = ? AND grantee_type = 'email' AND (expires_at IS NULL OR expires_at > ?)`)
    .bind(pageId, now)
    .all<{ grantee: string }>();
  return results.map((r) => r.grantee);
}

/** Pages shared with a person by name or email (not through the workspace): "Shared with me". */
export async function pagesSharedWith(db: D1Database, user: { id: number; email: string | null }, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT DISTINCT page_id FROM page_shares WHERE ((grantee_type = 'user' AND grantee = ?) OR (grantee_type = 'email' AND grantee = ?))
      AND (expires_at IS NULL OR expires_at > ?) LIMIT 200`)
    .bind(String(user.id), user.email?.toLowerCase() ?? '\u0000', now)
    .all<{ page_id: string }>();
  return results.map((r) => r.page_id);
}

export async function deletePageShares(db: D1Database, pageId: string): Promise<void> {
  await db.prepare('DELETE FROM page_shares WHERE page_id = ?').bind(pageId).run();
}

// ---- Anti-abuse ------------------------------------------------------------

/** Invite and guest-share emails one person may cause in 24 hours, across every workspace. */
export const EMAILS_PER_SENDER_PER_DAY = 40;
/** Invites (email or link) one person may make in 24 hours, across every workspace, deleted ones included. */
export const INVITES_PER_INVITER_PER_DAY = 60;
/** Team workspaces one person may make in 24 hours, deleted ones included. */
export const WORKSPACES_PER_DAY = 3;
/** Live team workspaces one person may be the primary owner of. */
export const LIVE_WORKSPACES = 10;
/** Invites one workspace may send in 24 hours (fewer while it's new: the route passes its own cap). */
export const INVITES_PER_WORKSPACE_PER_DAY = 50;

/**
 * Take one of the sender's daily emails: the count and the insert are one
 * statement, so parallel requests can't both get the last one. False when
 * the day's allowance is used.
 */
export async function reserveEmailSend(db: D1Database, senderId: number, kind: 'invite' | 'share', now: number, cap = EMAILS_PER_SENDER_PER_DAY): Promise<boolean> {
  const day = now - 24 * 3600 * 1000;
  const [, ins] = await db.batch([
    db.prepare('DELETE FROM workspace_email_sends WHERE sender_id = ? AND at < ?').bind(senderId, now - 2 * 24 * 3600 * 1000),
    db
      .prepare(`INSERT INTO workspace_email_sends (sender_id, kind, at) SELECT ?, ?, ?
        WHERE (SELECT count(*) FROM workspace_email_sends WHERE sender_id = ? AND at > ?) < ? RETURNING 1 AS ok`)
      .bind(senderId, kind, now, senderId, day, cap),
  ]);
  return changesOf(ins) === 1;
}

/** Invites this person made in the last 24 hours, in any workspace (deleted ones too). */
export async function invitesByInviterToday(db: D1Database, inviterId: number, now: number): Promise<number> {
  const r = await db.prepare('SELECT count(*) AS n FROM workspace_invites WHERE invited_by = ? AND created_at > ?').bind(inviterId, now - 24 * 3600 * 1000).first<{ n: number }>();
  return r?.n ?? 0;
}

/** Workspaces this person made in the last 24 hours (deleted ones too), and how many live ones they own. */
export async function workspacesMade(db: D1Database, userId: number, now: number): Promise<{ today: number; live: number }> {
  const r = await db
    .prepare(`SELECT (SELECT count(*) FROM workspaces WHERE primary_owner_id = ? AND created_at > ?) AS today,
      (SELECT count(*) FROM workspaces WHERE primary_owner_id = ? AND deleted_at IS NULL) AS live`)
    .bind(userId, now - 24 * 3600 * 1000, userId)
    .first<{ today: number; live: number }>();
  return { today: r?.today ?? 0, live: r?.live ?? 0 };
}
