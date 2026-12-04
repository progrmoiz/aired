import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types.js';
import { generateId, generateToken, hashToHex } from '@aired/core';
import { requireAuth } from '../middleware/auth.js';
import { requireCsrfHeader } from '../middleware/csrf.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { apiError } from '../lib/errors.ts';
import { siteOrigin } from '../lib/origin.ts';
import { getEntitlements, planLimitError, teamPlanEnabled } from '../lib/entitlements.ts';
import { impersonationRisk } from '../lib/app-brand.ts';
import { emailSenderFor, pageSharedEmail, workspaceInviteEmail } from '../lib/email-sender.ts';
import { isEmail, normalizeEmail } from '../lib/access-list.ts';
import { listKeysInWorkspace, revokeWorkspaceKey } from '../lib/api-keys.ts';
import { pageFor, readJson } from '../lib/pages-service.ts';
import { PageGone, setPageOptions } from '../lib/page-write.ts';
import { directoryActive, groupIsSynced, memberSource } from '../lib/business-store.ts';
import { clearAccessList } from '../lib/access-store.ts';
import { deleteOwnerKits } from '../lib/brand-store.ts';
import { pruneViewersOffList } from '../lib/viewer-sources.ts';
import { callerLevel, keyWorkspaceOf, pageWorkspace, resolveMembership, ssoRequiredError, workspaceKey } from '../lib/workspace-access.ts';
import {
  acceptInvite,
  addGroupMember,
  changeRole,
  createGroup,
  createInvite,
  createWorkspace,
  deleteGroup,
  deleteShare,
  deleteWorkspace,
  findInvite,
  getGroup,
  getWorkspace,
  INVITE_TTL_MS,
  listGroups,
  listInvites,
  listMembers,
  listMyWorkspaces,
  putShare,
  removeGroupMember,
  removeMember,
  renameWorkspace,
  RESERVED_SLUGS,
  revokeInvite,
  seatUse,
  sharesOf,
  slugify,
  activeRole,
  auditStatement,
  INVITES_PER_INVITER_PER_DAY,
  LIVE_WORKSPACES,
  reserveEmailSend,
  WORKSPACES_PER_DAY,
  type Workspace,
} from '../lib/workspace-store.ts';
import {
  atLeast,
  can,
  canChangeMember,
  canInvite,
  levelCap,
  parseLevel,
  parseMemberRole,
  shareAllowed,
  teamMonthlyCents,
  type Grant,
  type Level,
  type MemberRole,
  type Permission,
} from '../lib/workspace-roles.ts';

/**
 * Team workspaces (Phases 8–11): the workspace list and switcher, members
 * and roles, email and link invites, groups, workspace API keys, and the
 * Share dialog's per-page shares. Every rule comes from
 * lib/workspace-roles.ts and lib/workspace-access.ts; the SQL guardrails
 * from lib/workspace-store.ts.
 *
 * Off unless TEAM_PLAN_ENABLED is "1": then only GET /api/workspaces
 * answers (with the personal workspace alone) and the rest are 404.
 * API keys can read but never manage a workspace: creating, inviting,
 * changing members and groups need a signed-in person (website, CLI or a
 * connected app).
 */
const workspaces = new Hono<AppBindings>();
type C = Context<AppBindings>;

const unavailable = (c: C, err: unknown, what: string) => {
  console.error(`${what} failed`, { err: String(err) });
  return apiError(c, 503, 'unavailable', 'Could not reach the workspace store. Please try again.');
};
const notFound = (c: C) => apiError(c, 404, 'workspace_not_found', "No such workspace, or you aren't a member of it.");
const off = (c: C) => apiError(c, 404, 'team_disabled', "Team workspaces aren't open yet. Join the waitlist at /teams.");
const forbidden = (c: C, message: string) => apiError(c, 403, 'role_forbidden', message);

/** Members and groups the company's directory (SCIM) manages are changed there, not in aired. */
const directoryOwned = (c: C) => apiError(c, 409, 'directory_managed', "Your company's directory manages this. Change it there; aired follows within a minute.");

/** A directory-synced group is read-only only while the directory still manages the workspace (fail closed on errors). */
async function syncedLocked(c: C, workspaceId: number, groupId: number): Promise<boolean> {
  try {
    return (await groupIsSynced(c.env.DB, groupId)) && (await directoryActive(c.env, workspaceId));
  } catch {
    return true;
  }
}

/** A person (not an API key) is required to change a workspace. */
function personRequired(c: C): Response | null {
  return c.get('via') === 'key' ? apiError(c, 403, 'key_forbidden', "API keys can't manage workspaces. Sign in (aired login or the dashboard) to do this.") : null;
}

/**
 * The workspace named in the path, with the caller's role, when they're an
 * active member; else 404. An API key only reaches its own workspace.
 */
async function memberOf(c: C): Promise<{ ws: Workspace; role: MemberRole } | Response> {
  if (!teamPlanEnabled(c.env)) return off(c);
  const user = c.get('user')!;
  let found;
  try {
    found = await resolveMembership(c.env, c.req.param('ws') ?? '', user.id, keyWorkspaceOf(c) !== undefined ? null : (c.get('ssoOrg') ?? null));
  } catch (err) {
    return unavailable(c, err, 'workspace lookup');
  }
  if (found === null) return notFound(c);
  // Keys are exempt from "require SSO" (see lib/workspace-access.ts levelOn).
  if (found.ssoRequired && keyWorkspaceOf(c) === undefined) return ssoRequiredError(c, found.workspace);
  const keyWs = keyWorkspaceOf(c);
  if (keyWs !== undefined && keyWs !== found.workspace.id) return notFound(c);
  return { ws: found.workspace, role: found.role };
}

async function needing(c: C, permission: Permission, message: string): Promise<{ ws: Workspace; role: MemberRole } | Response> {
  const m = await memberOf(c);
  if (m instanceof Response) return m;
  return can(m.role, permission) ? m : forbidden(c, message);
}

const wsOut = (w: Workspace, role: MemberRole) => ({
  id: workspaceKey(w.id),
  kind: 'team' as const,
  slug: w.slug,
  name: w.name,
  role,
  plan: w.plan,
});

workspaces.use('/workspaces', requireAuth);
workspaces.use('/workspaces/*', requireAuth);
workspaces.use('/pages/:id/shares', requireAuth);
workspaces.use('/pages/:id/general-access', requireAuth);
workspaces.use('/workspaces', rateLimit(TIERS.workspaces));
workspaces.use('/workspaces/*', rateLimit(TIERS.workspaces));
workspaces.use('/pages/:id/shares', rateLimit(TIERS.workspaces));
workspaces.use('/pages/:id/general-access', rateLimit(TIERS.workspaces));

// GET /api/workspaces — the switcher: your personal workspace, then every team you're in.
workspaces.get('/workspaces', async (c) => {
  const user = c.get('user')!;
  const personal = { id: 'personal', kind: 'personal' as const, slug: 'personal', name: 'Personal', role: 'owner' as const, plan: null };
  if (!teamPlanEnabled(c.env)) return c.json({ workspaces: [personal], team_enabled: false });
  try {
    let teams = await listMyWorkspaces(c.env.DB, user.id);
    const keyWs = keyWorkspaceOf(c);
    if (keyWs !== undefined) teams = teams.filter((t) => t.id === keyWs);
    return c.json({ workspaces: [...(keyWs === undefined || keyWs === 0 ? [personal] : []), ...teams.map((t) => wsOut(t, t.role))], team_enabled: true });
  } catch (err) {
    return unavailable(c, err, 'workspace list');
  }
});

const NAME_MAX = 60;
function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const n = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return n.length >= 1 && n.length <= NAME_MAX ? n : null;
}

/**
 * A workspace's name goes into invite and share emails, so it gets the same
 * check an installable app's name does (lib/app-brand.ts): plain characters,
 * no well-known brand or login/bank/wallet words, no gambling words.
 */
function nameRefused(c: C, name: string): Response | null {
  return impersonationRisk(name) === null
    ? null
    : apiError(c, 400, 'name_refused', "That name can't be used: it looks like another company's brand, or uses characters invite emails can't show safely. Pick a plain name.", { field: 'name' });
}

// POST /api/workspaces {name, slug?} — a new team workspace; you're its Owner.
workspaces.post('/workspaces', requireCsrfHeader, async (c) => {
  if (!teamPlanEnabled(c.env)) return off(c);
  const refused = personRequired(c);
  if (refused) return refused;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const body = (json.body ?? {}) as Record<string, unknown>;
  const name = cleanName(body.name);
  if (name === null) return apiError(c, 400, 'invalid_input', `Give the workspace a name of 1 to ${NAME_MAX} characters.`, { field: 'name' });
  const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : slugify(name);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/.test(slug) || RESERVED_SLUGS.has(slug)) {
    return apiError(c, 400, 'invalid_input', 'The slug needs 2 to 40 lowercase letters, digits or dashes.', { field: 'slug' });
  }
  const refusedName = nameRefused(c, name);
  if (refusedName) return refusedName;
  const user = c.get('user')!;
  try {
    // Invite spam is this feature's classic abuse, and free workspaces mustn't
    // multiply Free quotas: the caps live in the insert (lib/workspace-store.ts).
    const res = await createWorkspace(c.env.DB, { name, slug, ownerId: user.id, now: Date.now() });
    if (!res.ok) {
      if (res.reason === 'pending_exists') return apiError(c, 409, 'pending_workspace', "You already have a team workspace without a Team plan. Start its plan, or delete it, before making another.");
      if (res.reason === 'per_day') return apiError(c, 429, 'rate_limited', `You can make ${WORKSPACES_PER_DAY} team workspaces a day. Try again tomorrow.`);
      if (res.reason === 'live_limit') return apiError(c, 409, 'workspace_limit', `You can own up to ${LIVE_WORKSPACES} team workspaces.`);
      return apiError(c, 409, 'slug_taken', `"${slug}" is taken. Pick another slug.`, { field: 'slug' });
    }
    return c.json(wsOut(res.workspace, 'owner'), 201);
  } catch (err) {
    return unavailable(c, err, 'workspace create');
  }
});

// Invite acceptance comes before /workspaces/:ws so "invites" isn't read as a slug.

// POST /api/workspaces/invites/lookup {token} — what an invite is for, before accepting.
workspaces.post('/workspaces/invites/lookup', requireCsrfHeader, async (c) => {
  if (!teamPlanEnabled(c.env)) return off(c);
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const token = (json.body as Record<string, unknown> | null)?.token;
  if (typeof token !== 'string' || token.length < 10 || token.length > 200) return apiError(c, 400, 'invalid_input', 'Send the invite token.', { field: 'token' });
  try {
    const inv = await findInvite(c.env.DB, await hashToHex(token), Date.now());
    if (inv === null) return apiError(c, 404, 'invite_invalid', 'This invite has been used, revoked or has expired. Ask for a new one.');
    return c.json({ workspace: inv.workspaceName, role: inv.role, kind: inv.kind, email: inv.email, expires_at: new Date(inv.expiresAt).toISOString() });
  } catch (err) {
    return unavailable(c, err, 'invite lookup');
  }
});

// POST /api/workspaces/invites/accept {token} — join. Email invites need your verified email to match.
workspaces.post('/workspaces/invites/accept', requireCsrfHeader, async (c) => {
  if (!teamPlanEnabled(c.env)) return off(c);
  const refused = personRequired(c);
  if (refused) return refused;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const token = (json.body as Record<string, unknown> | null)?.token;
  if (typeof token !== 'string' || token.length < 10 || token.length > 200) return apiError(c, 400, 'invalid_input', 'Send the invite token.', { field: 'token' });
  const user = c.get('user')!;
  try {
    const res = await acceptInvite(c.env.DB, await hashToHex(token), { id: user.id, email: user.email }, Date.now());
    if (!res.ok) {
      return res.reason === 'wrong_email'
        ? apiError(c, 403, 'invite_wrong_email', 'This invite is for another email address. Sign in with the address it was sent to.')
        : apiError(c, 404, 'invite_invalid', 'This invite has been used, revoked or has expired. Ask for a new one.');
    }
    const ws = await getWorkspace(c.env.DB, res.workspaceId);
    return c.json(ws === null ? { ok: true } : { ok: true, workspace: wsOut(ws, res.role) });
  } catch (err) {
    return unavailable(c, err, 'invite accept');
  }
});

// GET /api/workspaces/:ws — the workspace, your role, seats and price.
workspaces.get('/workspaces/:ws', async (c) => {
  const m = await memberOf(c);
  if (m instanceof Response) return m;
  try {
    const seats = await seatUse(c.env.DB, m.ws.id, Date.now());
    return c.json({
      ...wsOut(m.ws, m.role),
      primary_owner: m.ws.primaryOwnerId,
      seats: { editors: seats.used, limit: seats.limit, viewers: seats.viewers },
      price: can(m.role, 'workspace.billing')
        ? { monthly_cents: teamMonthlyCents(seats.used, 'month'), yearly_monthly_cents: teamMonthlyCents(seats.used, 'year') }
        : undefined,
      permissions: (['workspace.settings', 'workspace.delete', 'workspace.billing', 'members.invite', 'members.manage', 'groups.manage', 'tokens.manage_all', 'pages.create', 'audit.read', 'domains.manage', 'sso.manage'] as Permission[]).filter((p) => can(m.role, p)),
      addons: m.ws.addons,
    });
  } catch (err) {
    return unavailable(c, err, 'workspace read');
  }
});

// PATCH /api/workspaces/:ws {name} — rename (Owners and Admins).
workspaces.patch('/workspaces/:ws', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'workspace.settings', 'Only Owners and Admins can rename the workspace.');
  if (m instanceof Response) return m;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const name = cleanName((json.body as Record<string, unknown> | null)?.name);
  if (name === null) return apiError(c, 400, 'invalid_input', `Give the workspace a name of 1 to ${NAME_MAX} characters.`, { field: 'name' });
  const refusedName = nameRefused(c, name);
  if (refusedName) return refusedName;
  try {
    await renameWorkspace(c.env.DB, m.ws.id, name, c.get('user')!.id, Date.now());
    return c.json(wsOut({ ...m.ws, name }, m.role));
  } catch (err) {
    return unavailable(c, err, 'workspace rename');
  }
});

// DELETE /api/workspaces/:ws — Owners only, once it has no live pages.
workspaces.delete('/workspaces/:ws', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'workspace.delete', 'Only Owners can delete the workspace.');
  if (m instanceof Response) return m;
  try {
    if (!(await deleteWorkspace(c.env.DB, m.ws.id, c.get('user')!.id, Date.now()))) {
      return apiError(c, 409, 'workspace_not_empty', 'Delete or move its pages first: the workspace still has live pages.');
    }
    // Its design systems, their logos, people, comments and views go with it.
    await deleteOwnerKits(c.env, { kind: 'workspace', id: m.ws.id }).catch((err) => console.error('workspace design systems cleanup failed', err));
    return c.json({ ok: true });
  } catch (err) {
    return unavailable(c, err, 'workspace delete');
  }
});

// ---- Members ---------------------------------------------------------------

// GET /api/workspaces/:ws/members — members and roles. Members and Viewers may see it; guests aren't members.
workspaces.get('/workspaces/:ws/members', async (c) => {
  const m = await needing(c, 'members.list', "You can't see this workspace's members.");
  if (m instanceof Response) return m;
  try {
    const members = await listMembers(c.env.DB, m.ws.id);
    return c.json({
      members: members.map((x) => ({ user_id: x.userId, role: x.role, name: x.name, email: x.email, login: x.login, joined_at: new Date(x.joinedAt).toISOString(), primary_owner: x.userId === m.ws.primaryOwnerId })),
    });
  } catch (err) {
    return unavailable(c, err, 'member list');
  }
});

const userIdParam = (c: C): number | null => {
  const n = Number(c.req.param('userId'));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

// PATCH /api/workspaces/:ws/members/:userId {role} — change a role, within the guardrails.
workspaces.patch('/workspaces/:ws/members/:userId', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await memberOf(c);
  if (m instanceof Response) return m;
  const target = userIdParam(c);
  if (target === null) return apiError(c, 404, 'not_found', 'No such member.');
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const to = parseMemberRole((json.body as Record<string, unknown> | null)?.role);
  if (to === null) return apiError(c, 400, 'invalid_input', 'role must be owner, admin, member or viewer.', { field: 'role' });
  const user = c.get('user')!;
  try {
    const targetRole = await activeRole(c.env.DB, m.ws.id, target);
    if (targetRole === null) return apiError(c, 404, 'not_found', 'No such member.');
    const ok = canChangeMember({ actorId: user.id, actorRole: m.role, targetId: target, targetRole, primaryOwnerId: m.ws.primaryOwnerId, change: { kind: 'role', to } });
    if (!ok.ok) return forbidden(c, ok.reason);
    if ((await memberSource(c.env.DB, m.ws.id, target)) === 'scim' && (await directoryActive(c.env, m.ws.id))) return directoryOwned(c);
    const res = await changeRole(c.env.DB, m.ws.id, target, to, user.id, Date.now());
    if (res === 'last_owner') return apiError(c, 409, 'last_owner', 'A workspace needs at least one Owner.');
    if (res === 'seats') return apiError(c, 402, 'seat_limit', 'Every editor seat is taken. Add a seat, or make someone a Viewer first.', { limit: 'seats' });
    if (res === 'not_found') return apiError(c, 404, 'not_found', 'No such member.');
    return c.json({ user_id: target, role: to });
  } catch (err) {
    return unavailable(c, err, 'role change');
  }
});

// DELETE /api/workspaces/:ws/members/:userId — remove: access, keys and their shares end at once.
workspaces.delete('/workspaces/:ws/members/:userId', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await memberOf(c);
  if (m instanceof Response) return m;
  const target = userIdParam(c);
  if (target === null) return apiError(c, 404, 'not_found', 'No such member.');
  const user = c.get('user')!;
  try {
    const targetRole = await activeRole(c.env.DB, m.ws.id, target);
    if (targetRole === null) return apiError(c, 404, 'not_found', 'No such member.');
    const ok = canChangeMember({ actorId: user.id, actorRole: m.role, targetId: target, targetRole, primaryOwnerId: m.ws.primaryOwnerId, change: { kind: 'remove' } });
    if (!ok.ok) return forbidden(c, target === user.id ? 'To leave, use POST /api/workspaces/:ws/leave.' : ok.reason);
    if ((await memberSource(c.env.DB, m.ws.id, target)) === 'scim' && (await directoryActive(c.env, m.ws.id))) return directoryOwned(c);
    const res = await removeMember(c.env.DB, m.ws.id, target, user.id, Date.now());
    if (res === 'last_owner') return apiError(c, 409, 'last_owner', 'A workspace needs at least one Owner.');
    if (res === 'not_found') return apiError(c, 404, 'not_found', 'No such member.');
    return c.json({ ok: true });
  } catch (err) {
    return unavailable(c, err, 'member remove');
  }
});

// POST /api/workspaces/:ws/leave — leave. The primary owner has to hand over first.
workspaces.post('/workspaces/:ws/leave', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await memberOf(c);
  if (m instanceof Response) return m;
  const user = c.get('user')!;
  if (user.id === m.ws.primaryOwnerId) return forbidden(c, "The primary owner can't leave. Transfer ownership first.");
  try {
    const res = await removeMember(c.env.DB, m.ws.id, user.id, user.id, Date.now());
    if (res === 'last_owner') return apiError(c, 409, 'last_owner', 'A workspace needs at least one Owner. Make someone else an Owner first.');
    return c.json({ ok: true });
  } catch (err) {
    return unavailable(c, err, 'leave');
  }
});

// ---- Invites ---------------------------------------------------------------

/** Invites a workspace may send in 24 hours (fewer while it's new): invite spam is this feature's classic abuse. */
const INVITES_PER_DAY = 50;
const INVITES_PER_DAY_NEW = 15;

// GET /api/workspaces/:ws/invites — open invites (Owners, Admins, and Members who may invite).
workspaces.get('/workspaces/:ws/invites', async (c) => {
  const m = await needing(c, 'members.invite', "You can't see this workspace's invites.");
  if (m instanceof Response) return m;
  try {
    const invites = await listInvites(c.env.DB, m.ws.id, Date.now());
    return c.json({ invites: invites.map((i) => ({ id: i.id, kind: i.kind, email: i.email, role: i.role, invited_by: i.invitedBy, expires_at: new Date(i.expiresAt).toISOString() })) });
  } catch (err) {
    return unavailable(c, err, 'invite list');
  }
});

// POST /api/workspaces/:ws/invites {email?, role} — an email invite, or (no email) a one-use invite link.
workspaces.post('/workspaces/:ws/invites', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await memberOf(c);
  if (m instanceof Response) return m;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const body = (json.body ?? {}) as Record<string, unknown>;
  const role = parseMemberRole(body.role ?? 'member');
  if (role === null || role === 'owner') return apiError(c, 400, 'invalid_input', 'role must be admin, member or viewer.', { field: 'role' });
  if (!canInvite(m.role, role)) return forbidden(c, m.role === 'viewer' ? "Viewers can't invite people." : "You can't invite someone with a role above your own.");
  let email: string | null = null;
  if (body.email !== undefined && body.email !== null) {
    email = typeof body.email === 'string' ? normalizeEmail(body.email) : '';
    if (!isEmail(email)) return apiError(c, 400, 'invalid_input', "That isn't an email address.", { field: 'email' });
  }
  const sender = email !== null ? emailSenderFor(c.env) : null;
  if (email !== null && sender === null) return apiError(c, 503, 'email_unavailable', "Email invites need email, which isn't set up on this server. Make an invite link instead.");
  const user = c.get('user')!;
  const now = Date.now();
  try {
    const token = generateToken();
    const id = `inv_${generateId(16)}`;
    // Seats and both daily caps (this inviter across workspaces, deleted ones
    // counted; this workspace, fewer while it's new) are in the insert.
    const workspaceDailyCap = now - m.ws.createdAt < 24 * 3600 * 1000 ? INVITES_PER_DAY_NEW : INVITES_PER_DAY;
    const res = await createInvite(c.env.DB, { id, workspaceId: m.ws.id, kind: email === null ? 'link' : 'email', email, role, tokenHash: await hashToHex(token), invitedBy: user.id, now, workspaceDailyCap });
    if (!res.ok) {
      if (res.reason === 'inviter_daily') return apiError(c, 429, 'rate_limited', `You can make ${INVITES_PER_INVITER_PER_DAY} invites a day across your workspaces. Try again tomorrow.`);
      if (res.reason === 'workspace_daily') return apiError(c, 429, 'rate_limited', `This workspace can send ${workspaceDailyCap} invites a day. Try again tomorrow.`);
      return res.reason === 'seats'
        ? apiError(c, 402, 'seat_limit', 'Every editor seat is taken (pending invites hold one). Add a seat, revoke an invite, or invite them as a Viewer.', { limit: 'seats' })
        : apiError(c, 409, 'already_member', 'That person is already a member.');
    }
    if (email !== null && !(await reserveEmailSend(c.env.DB, user.id, 'invite', now))) {
      await revokeInvite(c.env.DB, m.ws.id, id, user.id, now).catch(() => undefined);
      return apiError(c, 429, 'rate_limited', "You've sent as many invite and share emails as you can today. Try again tomorrow, or make an invite link.");
    }
    // The token rides after "#": it never reaches a server log or a Referer.
    const link = `${siteOrigin(c.env)}/dashboard#join=${token}`;
    if (email !== null) {
      try {
        await sender!.send(workspaceInviteEmail({ to: email, workspace: m.ws.name, role, link, days: Math.round(INVITE_TTL_MS / 86400000) }));
      } catch (err) {
        console.error('invite email failed', { workspace: m.ws.id, err: String(err) });
        await revokeInvite(c.env.DB, m.ws.id, id, user.id, Date.now()).catch(() => undefined);
        return apiError(c, 502, 'email_failed', "The invite email couldn't be sent. Try again, or make an invite link.");
      }
      return c.json({ id, kind: 'email', email, role }, 201);
    }
    // A link invite: shown once, like an API key.
    c.header('Cache-Control', 'no-store');
    return c.json({ id, kind: 'link', role, url: link, expires_at: new Date(now + INVITE_TTL_MS).toISOString() }, 201);
  } catch (err) {
    return unavailable(c, err, 'invite create');
  }
});

// DELETE /api/workspaces/:ws/invites/:id — revoke (Owners and Admins).
workspaces.delete('/workspaces/:ws/invites/:id', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'members.manage', 'Only Owners and Admins can revoke invites.');
  if (m instanceof Response) return m;
  try {
    return (await revokeInvite(c.env.DB, m.ws.id, c.req.param('id') ?? '', c.get('user')!.id, Date.now()))
      ? c.json({ ok: true })
      : apiError(c, 404, 'not_found', 'No such open invite.');
  } catch (err) {
    return unavailable(c, err, 'invite revoke');
  }
});

// ---- Workspace API keys (Owners and Admins: anyone's) ----------------------

workspaces.get('/workspaces/:ws/keys', async (c) => {
  const m = await needing(c, 'tokens.manage_all', "Only Owners and Admins can see everyone's keys.");
  if (m instanceof Response) return m;
  try {
    return c.json({ keys: await listKeysInWorkspace(c.env.DB, m.ws.id) });
  } catch (err) {
    return unavailable(c, err, 'workspace key list');
  }
});

workspaces.delete('/workspaces/:ws/keys/:id', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'tokens.manage_all', "Only Owners and Admins can revoke other people's keys.");
  if (m instanceof Response) return m;
  try {
    return (await revokeWorkspaceKey(c.env.DB, m.ws.id, c.req.param('id') ?? '', Date.now())) ? c.json({ ok: true }) : apiError(c, 404, 'not_found', 'No such key.');
  } catch (err) {
    return unavailable(c, err, 'workspace key revoke');
  }
});

// ---- Groups (Phase 11) -----------------------------------------------------

workspaces.get('/workspaces/:ws/groups', async (c) => {
  const m = await needing(c, 'members.list', "You can't see this workspace's groups.");
  if (m instanceof Response) return m;
  try {
    const managed = await directoryActive(c.env, m.ws.id);
    return c.json({ groups: (await listGroups(c.env.DB, m.ws.id)).map((g) => ({ id: g.id, name: g.name, members: g.members, synced: managed && g.source === 'scim' })) });
  } catch (err) {
    return unavailable(c, err, 'group list');
  }
});

workspaces.post('/workspaces/:ws/groups', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'groups.manage', 'Only Owners and Admins can make groups.');
  if (m instanceof Response) return m;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const name = cleanName((json.body as Record<string, unknown> | null)?.name);
  if (name === null) return apiError(c, 400, 'invalid_input', `Give the group a name of 1 to ${NAME_MAX} characters.`, { field: 'name' });
  try {
    const existing = await listGroups(c.env.DB, m.ws.id);
    if (existing.length >= 100) return apiError(c, 409, 'group_limit', 'A workspace can have up to 100 groups.');
    const id = await createGroup(c.env.DB, m.ws.id, name, c.get('user')!.id, Date.now());
    if (id === null) return apiError(c, 409, 'group_exists', `There's already a group called "${name}".`);
    return c.json({ id, name, members: [] }, 201);
  } catch (err) {
    return unavailable(c, err, 'group create');
  }
});

const groupIdParam = (c: C): number | null => {
  const n = Number(c.req.param('groupId'));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

workspaces.delete('/workspaces/:ws/groups/:groupId', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'groups.manage', 'Only Owners and Admins can delete groups.');
  if (m instanceof Response) return m;
  const gid = groupIdParam(c);
  if (gid !== null && (await syncedLocked(c, m.ws.id, gid))) return directoryOwned(c);
  try {
    return gid !== null && (await deleteGroup(c.env.DB, m.ws.id, gid, c.get('user')!.id, Date.now())) ? c.json({ ok: true }) : apiError(c, 404, 'not_found', 'No such group.');
  } catch (err) {
    return unavailable(c, err, 'group delete');
  }
});

workspaces.post('/workspaces/:ws/groups/:groupId/members', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'groups.manage', 'Only Owners and Admins can change groups.');
  if (m instanceof Response) return m;
  const gid = groupIdParam(c);
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const uid = Number((json.body as Record<string, unknown> | null)?.user_id);
  if (gid === null || !Number.isSafeInteger(uid) || uid <= 0) return apiError(c, 400, 'invalid_input', 'Send user_id: a member of this workspace.', { field: 'user_id' });
  if (await syncedLocked(c, m.ws.id, gid)) return directoryOwned(c);
  try {
    return (await addGroupMember(c.env.DB, m.ws.id, gid, uid, c.get('user')!.id, Date.now()))
      ? c.json({ ok: true })
      : apiError(c, 404, 'not_found', "No such group, or that person isn't a member of this workspace.");
  } catch (err) {
    return unavailable(c, err, 'group add');
  }
});

workspaces.delete('/workspaces/:ws/groups/:groupId/members/:userId', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await needing(c, 'groups.manage', 'Only Owners and Admins can change groups.');
  if (m instanceof Response) return m;
  const gid = groupIdParam(c);
  const uid = userIdParam(c);
  if (gid !== null && (await syncedLocked(c, m.ws.id, gid))) return directoryOwned(c);
  try {
    return gid !== null && uid !== null && (await removeGroupMember(c.env.DB, m.ws.id, gid, uid, c.get('user')!.id, Date.now()))
      ? c.json({ ok: true })
      : apiError(c, 404, 'not_found', 'Not in that group.');
  } catch (err) {
    return unavailable(c, err, 'group remove');
  }
});

// ---- Page shares: the Share dialog (Phase 10) ------------------------------

/** How long a guest's share lasts unless the sharer says otherwise. */
const GUEST_DAYS = 30;
const MAX_SHARES_PER_PAGE = 200;

type Target = { type: Grant['type']; grantee: string };

/** "workspace", "group:<id>", "user:<id>", or an email address. */
function parseTarget(v: unknown): Target | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (s === 'workspace') return { type: 'workspace', grantee: '' };
  let m = /^group:([1-9][0-9]{0,15})$/.exec(s);
  if (m) return { type: 'group', grantee: m[1]! };
  m = /^user:([1-9][0-9]{0,15})$/.exec(s);
  if (m) return { type: 'user', grantee: m[1]! };
  const e = normalizeEmail(s.replace(/^email:/, ''));
  return isEmail(e) ? { type: 'email', grantee: e } : null;
}

/** The page and the caller's level on it; 404 when they can't even open it (a stranger can't tell it's there). */
async function sharePage(c: C, need: Level, cleanup = false) {
  // The Share dialog ships with Team: new shares are off with the switch. Seeing
  // and removing them (cleanup) still works, so an owner can tidy up after it's
  // turned off; shares count for nothing meanwhile (lib/workspace-access.ts).
  if (!teamPlanEnabled(c.env) && !cleanup) return off(c);
  const page = await pageFor(c, c.req.param('id') ?? '', 'shares');
  if (page instanceof Response) return page;
  let level: Level | null;
  try {
    level = await callerLevel(c, { id: page.row.id, ownerId: page.row.ownerId, createdBy: page.row.createdBy });
  } catch (err) {
    return unavailable(c, err, 'page access');
  }
  if (level === null) return apiError(c, 404, 'not_found', 'Page not found');
  if (!atLeast(level, need)) return forbidden(c, need === 'full' ? 'You need Full access to change who can open this page.' : "You can't see who this page is shared with.");
  return { page, level, workspaceId: pageWorkspace(page.row.ownerId) };
}

// GET /api/pages/:id/shares — who has access, for the Share dialog. Editors and up.
workspaces.get('/pages/:id/shares', async (c) => {
  const s = await sharePage(c, 'edit', true);
  if (s instanceof Response) return s;
  const { page, level, workspaceId } = s;
  try {
    const [shares, ws] = await Promise.all([sharesOf(c.env.DB, page.row.id), workspaceId !== null ? getWorkspace(c.env.DB, workspaceId) : Promise.resolve(null)]);
    const userIds = shares.filter((x) => x.type === 'user').map((x) => Number(x.grantee));
    const people = new Map<number, { name: string | null; email: string | null }>();
    if (userIds.length > 0) {
      const { results } = await c.env.DB.prepare('SELECT id, name, email FROM users WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(userIds)).all<{ id: number; name: string | null; email: string | null }>();
      for (const r of results) people.set(r.id, { name: r.name, email: r.email });
    }
    const groups = workspaceId !== null ? new Map((await listGroups(c.env.DB, workspaceId)).map((g) => [String(g.id), g])) : new Map();
    const now = Date.now();
    return c.json({
      page: { id: page.row.id, title: page.row.title, workspace: workspaceId === null ? 'personal' : workspaceKey(workspaceId), workspace_name: ws?.name ?? null },
      your_level: level,
      general_access: page.row.access === 'people' ? 'restricted' : page.row.pin !== null ? 'pin' : 'link',
      shares: shares
        .filter((x) => x.expiresAt === null || x.expiresAt > now)
        .map((x) => {
          const base = { level: x.level, expires_at: x.expiresAt === null ? null : new Date(x.expiresAt).toISOString() };
          if (x.type === 'workspace') return { ...base, to: 'workspace', type: 'workspace', label: `Everyone at ${ws?.name ?? 'the workspace'}` };
          if (x.type === 'group') {
            const g = groups.get(x.grantee);
            return { ...base, to: `group:${x.grantee}`, type: 'group', label: g?.name ?? 'Deleted group', members: g?.members.length ?? 0 };
          }
          if (x.type === 'user') {
            const p = people.get(Number(x.grantee));
            return { ...base, to: `user:${x.grantee}`, type: 'user', label: p?.name ?? p?.email ?? `Member ${x.grantee}`, email: p?.email ?? null };
          }
          return { ...base, to: x.grantee, type: 'guest', label: x.grantee, email: x.grantee };
        }),
    });
  } catch (err) {
    return unavailable(c, err, 'share list');
  }
});

// POST /api/pages/:id/shares {to, level, days?} — share with a member, a group, the workspace or a guest email. Full access needed.
workspaces.post('/pages/:id/shares', requireCsrfHeader, async (c) => {
  const s = await sharePage(c, 'full');
  if (s instanceof Response) return s;
  const { page, level: actorLevel, workspaceId } = s;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const body = (json.body ?? {}) as Record<string, unknown>;
  let target = parseTarget(body.to);
  const level = parseLevel(body.level ?? 'view');
  if (target === null) return apiError(c, 400, 'invalid_input', 'to must be "workspace", "group:<id>", "user:<id>" or an email address.', { field: 'to' });
  if (level === null) return apiError(c, 400, 'invalid_input', 'level must be view, comment, edit or full.', { field: 'level' });
  if (page.row.ownerId === null) return apiError(c, 403, 'owner_required', 'Only pages in an account can be shared.');
  // Sharing outside the team by email is for a person in the dashboard,
  // never an agent: one talked into it by a page or a prompt could send a page to anyone.
  // Only the website's own session may share outside the team by email: not an
  // API key, a connected app, a CLI token or the local MCP server using one.
  const agent = c.get('via') !== 'cookie';
  const user = c.get('user')!;
  const now = Date.now();
  try {
    let cap: Level = 'full';
    if (target.type === 'workspace') {
      if (workspaceId === null) return apiError(c, 400, 'invalid_input', 'Personal pages have no workspace to share with. Share with people by email.', { field: 'to' });
      target = { type: 'workspace', grantee: String(workspaceId) };
    } else if (target.type === 'group') {
      if (workspaceId === null || (await getGroup(c.env.DB, workspaceId, Number(target.grantee))) === null) return apiError(c, 404, 'not_found', 'No such group in this workspace.');
    } else if (target.type === 'user') {
      const role = workspaceId === null ? null : await activeRole(c.env.DB, workspaceId, Number(target.grantee));
      if (role === null) return apiError(c, 404, 'not_found', "That person isn't a member of this page's workspace. Share by email to invite them as a guest.");
      cap = levelCap(role);
    } else if (workspaceId !== null) {
      // An email that's a member's: share with the member, not a guest.
      const member = await c.env.DB
        .prepare(`SELECT m.user_id, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND m.status = 'active' AND lower(u.email) = ?`)
        .bind(workspaceId, target.grantee)
        .first<{ user_id: number; role: MemberRole }>();
      if (member !== null) {
        target = { type: 'user', grantee: String(member.user_id) };
        cap = levelCap(member.role);
      } else cap = levelCap('guest');
    } else cap = levelCap('guest');
    const allowed = shareAllowed(actorLevel, level, cap);
    if (!allowed.ok) return apiError(c, 400, 'level_too_high', allowed.reason, { field: 'level', max: cap });
    // A member's email became their user share above; anything still an email is a guest.
    if (agent && target.type === 'email') {
      return apiError(c, 403, 'person_required', 'Sharing with an email address outside the team is done in the aired dashboard. Agents, API keys and the CLI can share with members, groups or the whole team.');
    }
    const count = await c.env.DB.prepare('SELECT count(*) AS n FROM page_shares WHERE page_id = ?').bind(page.row.id).first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_SHARES_PER_PAGE) return apiError(c, 409, 'share_limit', `A page can be shared with up to ${MAX_SHARES_PER_PAGE} people and groups.`);
    const guest = target.type === 'email';
    // An unexpired share to this address already exists: change it, send nothing again.
    const existing = guest
      ? await c.env.DB.prepare(`SELECT 1 AS x FROM page_shares WHERE page_id = ? AND grantee_type = 'email' AND grantee = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(page.row.id, target.grantee, now).first<{ x: number }>()
      : null;
    // Guests count toward the page owner's plan limit for "only these people",
    // with the page's own list: a personal page's person, or a team page's
    // workspace (a pending one is on Free). Checked in the insert itself.
    const ent = guest ? await getEntitlements(c.env, page.row.ownerId) : null;
    const limitMessage = ent === null ? '' : `This page can be shared with ${ent.access.people} people on its plan.`;
    const limitRefusal = () => ent!.paid ? apiError(c, 400, 'invalid_input', limitMessage, { field: 'to' }) : c.json({ ...planLimitError('access_people', siteOrigin(c.env), 'share'), error: limitMessage }, 402);
    if (guest && existing === null) {
      const used = await c.env.DB
        .prepare(`SELECT (SELECT count(*) FROM page_access WHERE page_id = ? AND entry NOT LIKE '@%')
          + (SELECT count(*) FROM page_shares WHERE page_id = ? AND grantee_type = 'email' AND (expires_at IS NULL OR expires_at > ?)) AS n`)
        .bind(page.row.id, page.row.id, now)
        .first<{ n: number }>();
      // Said early so no email allowance is spent; the insert checks again.
      if ((used?.n ?? 0) >= ent!.access.people) return limitRefusal();
    }
    let expiresAt: number | null = null;
    if (guest) {
      const days = typeof body.days === 'number' && Number.isInteger(body.days) && body.days >= 1 && body.days <= 365 ? body.days : GUEST_DAYS;
      expiresAt = now + days * 86400000;
    }
    const sendEmail = guest && existing === null;
    const sender = sendEmail ? emailSenderFor(c.env) : null;
    if (sendEmail && sender === null) return apiError(c, 503, 'email_unavailable', "Sharing with a guest needs email, which isn't set up on this server.");
    if (sendEmail && !(await reserveEmailSend(c.env.DB, user.id, 'share', now))) {
      return apiError(c, 429, 'rate_limited', "You've sent as many invite and share emails as you can today. Try again tomorrow.");
    }
    if (!(await putShare(c.env.DB, { pageId: page.row.id, type: target.type, grantee: target.grantee, level, createdBy: user.id, now, expiresAt, workspaceId, ...(guest ? { peopleLimit: ent!.access.people } : {}) }))) {
      return limitRefusal();
    }
    if (sendEmail) {
      const ws = workspaceId !== null ? await getWorkspace(c.env.DB, workspaceId) : null;
      try {
        await sender!.send(pageSharedEmail({ to: target.grantee, workspace: ws?.name ?? null, title: page.row.title, link: `${siteOrigin(c.env)}/p/${page.row.id}`, days: expiresAt === null ? null : Math.round((expiresAt - now) / 86400000) }));
      } catch (err) {
        // The share stands: the guest can still open the page with an email code.
        console.error('share email failed', { id: page.row.id, err: String(err) });
      }
    }
    return c.json({ ok: true, to: target.type === 'email' ? target.grantee : target.type === 'workspace' ? 'workspace' : `${target.type}:${target.grantee}`, level, expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString() }, 201);
  } catch (err) {
    return unavailable(c, err, 'share');
  }
});

// DELETE /api/pages/:id/shares {to} — stop sharing. Full access needed.
workspaces.delete('/pages/:id/shares', requireCsrfHeader, async (c) => {
  const s = await sharePage(c, 'full', true);
  if (s instanceof Response) return s;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  let target = parseTarget((json.body as Record<string, unknown> | null)?.to);
  if (target === null) return apiError(c, 400, 'invalid_input', 'to must be "workspace", "group:<id>", "user:<id>" or an email address.', { field: 'to' });
  if (target.type === 'workspace') target = { type: 'workspace', grantee: String(s.workspaceId ?? '') };
  try {
    return (await deleteShare(c.env.DB, s.page.row.id, target.type, target.grantee, c.get('user')!.id, Date.now(), s.workspaceId))
      ? c.json({ ok: true })
      : apiError(c, 404, 'not_found', "The page isn't shared with them.");
  } catch (err) {
    return unavailable(c, err, 'unshare');
  }
});

// PUT /api/pages/:id/general-access {access: "restricted" | "link"} — the Share
// dialog's General access. "restricted": only the people and groups above
// (and anyone on the page's own list); members open it signed in, guests
// with an email code. "link": anyone with the link, as aired pages always
// were (a PIN, view limit and expiry still apply). Full access needed.
workspaces.put('/pages/:id/general-access', requireCsrfHeader, async (c) => {
  const s = await sharePage(c, 'full');
  if (s instanceof Response) return s;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const want = (json.body as Record<string, unknown> | null)?.access;
  if (want !== 'restricted' && want !== 'link') return apiError(c, 400, 'invalid_input', 'access must be "restricted" or "link".', { field: 'access' });
  const { page } = s;
  const now = Date.now();
  try {
    if (want === 'restricted' && page.row.access !== 'people') {
      await setPageOptions(c.env, page, { access: 'people', pin: null }, now);
    } else if (want === 'link' && page.row.access === 'people') {
      await setPageOptions(c.env, page, { access: null }, now);
      // Out of "only these people": the list and live codes go, and viewers' own connections with them.
      await clearAccessList(c.env.DB, page.row.id).catch((err) => console.error('access list clear failed', { id: page.row.id, err: String(err) }));
      await pruneViewersOffList(c.env, page.row.id).catch((err) => console.error('viewer source prune failed', { id: page.row.id, err: String(err) }));
    }
    if (s.workspaceId !== null) {
      await auditStatement(c.env.DB, { workspaceId: s.workspaceId, at: now, actorId: c.get('user')!.id, action: 'page.access_changed', targetType: 'page', targetId: page.row.id, detail: { general_access: want } }).run().catch(() => undefined);
    }
    return c.json({ ok: true, general_access: want });
  } catch (err) {
    if (err instanceof PageGone) return apiError(c, 404, 'not_found', 'Page not found');
    return unavailable(c, err, 'general access');
  }
});

export { workspaces };
