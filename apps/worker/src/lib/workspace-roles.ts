/**
 * The decided roles and permissions (master plan, "Sharing and roles"), as
 * pure functions. No runtime imports, so the role × action tests run on
 * them directly. Code checks permissions and page levels, never role names
 * (except here), so a custom role later is a new bundle with no new checks.
 *
 * Roles: Owner, Admin, Member are paid editor seats; Viewer is a free
 * member; Guest is free and not a member (sees only what's shared to them
 * by email or by name).
 */

export type Role = 'owner' | 'admin' | 'member' | 'viewer' | 'guest';
/** The roles a workspace_members row can hold. Guests aren't members. */
export type MemberRole = Exclude<Role, 'guest'>;
export const MEMBER_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export type Permission =
  | 'workspace.billing'
  | 'workspace.delete'
  | 'workspace.settings'
  | 'members.list'
  | 'members.invite'
  | 'members.manage'
  | 'groups.manage'
  | 'audit.read'
  | 'tokens.manage_all'
  | 'pages.create'
  | 'pages.manage_all'
  | 'pages.view_workspace'
  | 'domains.manage'
  | 'sso.manage';

const ALL: readonly Permission[] = [
  'workspace.billing', 'workspace.delete', 'workspace.settings', 'members.list', 'members.invite', 'members.manage',
  'groups.manage', 'audit.read', 'tokens.manage_all', 'pages.create', 'pages.manage_all', 'pages.view_workspace',
  'domains.manage', 'sso.manage',
];

const BUNDLES: Record<Role, ReadonlySet<Permission>> = {
  // Everything: billing, plan, delete or transfer the workspace, manage owners.
  owner: new Set(ALL),
  // Members, invites, groups, roles up to Admin, audit log, anyone's tokens. No billing, deletion, domains or SSO.
  admin: new Set(ALL.filter((p) => p !== 'workspace.billing' && p !== 'workspace.delete' && p !== 'domains.manage' && p !== 'sso.manage')),
  // Publish, update and delete their own pages; share within policy; invite (the default policy).
  member: new Set<Permission>(['members.list', 'members.invite', 'pages.create', 'pages.view_workspace']),
  // Open pages shared with the workspace or with them, and comment. Can't publish.
  viewer: new Set<Permission>(['members.list', 'pages.view_workspace']),
  // Only what's shared to them. Can't see the member list.
  guest: new Set<Permission>(),
};

export function can(role: Role | null, permission: Permission): boolean {
  return role !== null && BUNDLES[role].has(permission);
}

const RANK: Record<Role, number> = { owner: 4, admin: 3, member: 2, viewer: 1, guest: 0 };
export const roleRank = (role: Role): number => RANK[role];

/** Owner, Admin and Member take a paid editor seat; Viewer and Guest are free. */
export function isEditorRole(role: Role): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

export function parseMemberRole(v: unknown): MemberRole | null {
  return typeof v === 'string' && (MEMBER_ROLES as readonly string[]).includes(v) ? (v as MemberRole) : null;
}

/**
 * Whether someone with `actor` may invite a new person as `role`. Inviting
 * needs members.invite, and nobody grants a role above their own; Owners
 * are made by promotion, never by invite.
 */
export function canInvite(actor: Role | null, role: MemberRole): boolean {
  if (actor === null || !can(actor, 'members.invite') || role === 'owner') return false;
  return RANK[role] <= RANK[actor];
}

export type MemberChange = { kind: 'role'; to: MemberRole } | { kind: 'remove' };

/**
 * Whether `actor` may change `target`'s membership. The guardrails:
 * members.manage needed; Admins can't change Owners; nobody grants a role
 * above their own; changing your own role (or removing yourself here; that's
 * "leave") needs another Owner or Admin; the primary owner can't be demoted
 * or removed. The "at least one active Owner" rule is enforced in the write
 * itself (lib/workspace-store.ts), where the count can't race.
 */
export function canChangeMember(input: {
  actorId: number;
  actorRole: Role | null;
  targetId: number;
  targetRole: MemberRole;
  primaryOwnerId: number;
  change: MemberChange;
}): { ok: true } | { ok: false; reason: string } {
  const { actorId, actorRole, targetId, targetRole, primaryOwnerId, change } = input;
  if (actorRole === null || !can(actorRole, 'members.manage')) return { ok: false, reason: 'Only Owners and Admins can change members.' };
  if (actorId === targetId) return { ok: false, reason: 'Another Owner or Admin has to change your own role.' };
  if (targetId === primaryOwnerId) return { ok: false, reason: "The primary owner can't be changed or removed. Transfer ownership first." };
  if (targetRole === 'owner' && actorRole !== 'owner') return { ok: false, reason: "Admins can't change Owners." };
  if (change.kind === 'role' && RANK[change.to] > RANK[actorRole]) return { ok: false, reason: "You can't give a role above your own." };
  return { ok: true };
}

// ---- Page access levels ----------------------------------------------------

export type Level = 'view' | 'comment' | 'edit' | 'full';
export const LEVELS: readonly Level[] = ['view', 'comment', 'edit', 'full'];
const LEVEL_RANK: Record<Level, number> = { view: 1, comment: 2, edit: 3, full: 4 };

export function parseLevel(v: unknown): Level | null {
  return typeof v === 'string' && (LEVELS as readonly string[]).includes(v) ? (v as Level) : null;
}

export function atLeast(level: Level | null, need: Level): boolean {
  return level !== null && LEVEL_RANK[level] >= LEVEL_RANK[need];
}

const maxLevel = (a: Level | null, b: Level | null): Level | null =>
  a === null ? b : b === null ? a : LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
const minLevel = (a: Level, b: Level): Level => (LEVEL_RANK[a] <= LEVEL_RANK[b] ? a : b);

/** Page actions and the level each needs (master plan, "Page access levels"). */
export type PageAction = 'open' | 'comment' | 'edit' | 'rename' | 'share' | 'link_settings' | 'delete' | 'move' | 'transfer';
const ACTION_LEVEL: Record<PageAction, Level> = {
  open: 'view',
  comment: 'comment',
  edit: 'edit',
  rename: 'edit',
  share: 'full',
  link_settings: 'full',
  delete: 'full',
  move: 'full',
  transfer: 'full',
};
export const levelFor = (action: PageAction): Level => ACTION_LEVEL[action];

/** Viewers and guests get at most Can comment: that keeps them free seats. */
export function levelCap(role: Role): Level {
  return role === 'viewer' || role === 'guest' ? 'comment' : 'full';
}

/** Whether `actorLevel` may hand out `level` on a page, for a grantee who'd be capped at `cap`. */
export function shareAllowed(actorLevel: Level | null, level: Level, cap: Level): { ok: true } | { ok: false; reason: string } {
  if (!atLeast(actorLevel, 'full')) return { ok: false, reason: 'You need Full access to change who can open this page.' };
  if (LEVEL_RANK[level] > LEVEL_RANK[cap]) return { ok: false, reason: 'Viewers and guests can get at most Can comment. They need a Member seat to edit; ask an admin.' };
  return { ok: true };
}

export type Grant = { type: 'user' | 'group' | 'workspace' | 'email'; grantee: string; level: Level; expiresAt: number | null };

/**
 * A caller's level on a page, or null for none.
 *
 * - Personal page (workspaceId null): its owner has Full access. Anyone else
 *   only through a share to them by name or email, as a guest (capped).
 * - Team page: Owners and Admins have Full access; the member who published
 *   it has Full access while they hold an editor role; otherwise the best of
 *   the shares to the workspace, their groups and them, capped by role.
 *   Someone who isn't an active member is a guest: only their own shares,
 *   capped at Can comment.
 * - Expired shares count for nothing.
 */
export function effectiveLevel(input: {
  page: { ownerId: number | null; workspaceId: number | null; createdBy: number | null };
  userId: number | null;
  /** Verified email of the caller (signed in, or confirmed by an email code). */
  email: string | null;
  /** The caller's active role in the page's team workspace, or null. */
  role: MemberRole | null;
  /** Groups (in the page's workspace) the caller belongs to. */
  groupIds: readonly number[];
  grants: readonly Grant[];
  now: number;
}): Level | null {
  const { page, userId, email, role, groupIds, grants, now } = input;
  if (page.ownerId === null) return null; // anonymous pages: update token only
  if (page.workspaceId === null) {
    if (userId !== null && page.ownerId === userId) return 'full';
    return capped(direct(grants, userId, email, now), 'guest');
  }
  if (role === null) return capped(direct(grants, userId, email, now), 'guest');
  if (role === 'owner' || role === 'admin') return 'full';
  let level: Level | null = page.createdBy !== null && page.createdBy === userId ? 'full' : null;
  level = maxLevel(level, direct(grants, userId, email, now));
  const groups = new Set(groupIds.map(String));
  for (const g of grants) {
    if (g.expiresAt !== null && g.expiresAt <= now) continue;
    if (g.type === 'workspace' && g.grantee === String(page.workspaceId)) level = maxLevel(level, g.level);
    if (g.type === 'group' && groups.has(g.grantee)) level = maxLevel(level, g.level);
  }
  return capped(level, role);
}

function direct(grants: readonly Grant[], userId: number | null, email: string | null, now: number): Level | null {
  let level: Level | null = null;
  for (const g of grants) {
    if (g.expiresAt !== null && g.expiresAt <= now) continue;
    if (g.type === 'user' && userId !== null && g.grantee === String(userId)) level = maxLevel(level, g.level);
    if (g.type === 'email' && email !== null && g.grantee === email.toLowerCase()) level = maxLevel(level, g.level);
  }
  return level;
}

const capped = (level: Level | null, role: Role): Level | null => (level === null ? null : minLevel(level, levelCap(role)));

// ---- Seats and price -------------------------------------------------------

/** The flat Team price covers this many editors. */
export const INCLUDED_EDITORS = 5;

/** Team prices in cents per month: flat for 5 editors, then per extra editor. Viewers are free. */
export const TEAM_PRICE = {
  month: { base: 4900, extra: 1000 },
  year: { base: 3900, extra: 800 },
} as const;

/** What a team with `editors` editor seats pays per month on that interval, in cents. */
export function teamMonthlyCents(editors: number, interval: 'month' | 'year'): number {
  const p = TEAM_PRICE[interval];
  return p.base + Math.max(0, editors - INCLUDED_EDITORS) * p.extra;
}

/** Editor seats a workspace may fill: the 5 included plus any bought. */
export function seatLimit(extraSeats: number): number {
  return INCLUDED_EDITORS + Math.max(0, Math.floor(extraSeats));
}
