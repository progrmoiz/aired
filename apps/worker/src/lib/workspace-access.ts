import type { Context } from 'hono';
import type { AppBindings, Env } from '../types.js';
import { teamPlanEnabled } from './entitlements.ts';
import { apiError } from './errors.ts';
import { activeRole, getWorkspace, getWorkspaceBySlug, groupIdsOf, sharesOf, type Workspace } from './workspace-store.ts';
import { atLeast, can, effectiveLevel, type Level, type MemberRole } from './workspace-roles.ts';
import { enforcedSsoOrg } from './business-store.ts';
import { ssoEnabled } from './workos-sso.ts';

/**
 * The one place that decides who may act on a team page or in a team
 * workspace (Phases 8–10). Everything else asks here.
 *
 * How ownership works:
 * - A personal page is owned by its person (owner_id = user id), as every
 *   page always was.
 * - A team page is owned by its workspace: owner_id = -workspace id, and
 *   created_by is the person who published it. No user id is negative, so
 *   every older `ownerId === user.id` check in the codebase fails closed on
 *   team pages: nobody gets in through a route that hasn't been taught about
 *   workspaces. Routes that have been taught call pageActor(), which answers
 *   the page's owner id when the caller has the level the action needs.
 *
 * Which workspace a request acts in:
 * - An API key is scoped to one workspace (api_keys.workspace_id; NULL is
 *   personal) and never acts outside it, whatever the request asks.
 * - A signed-in session (website, CLI, connected app) is the person: it acts
 *   in their personal workspace unless the request names a team in the
 *   X-Aired-Workspace header (the dashboard switcher, `aired workspace use`,
 *   the MCP's `workspace` argument). Their level on a page is worked out
 *   from their live membership on every request, so a removed member loses
 *   access at once.
 */

export const WORKSPACE_HEADER = 'X-Aired-Workspace';

/** An owner id no person or workspace has: what pageActor answers when the caller may not act. */
export const NO_ACCESS = 0;

type C = Context<AppBindings>;

export type Acting = { kind: 'personal' } | { kind: 'team'; workspace: Workspace; role: MemberRole };

/** The public id of a team workspace. */
export const workspaceKey = (id: number): string => `ws_${id}`;

/** What a workspace reference names: personal, a team by id (ws_12) or by slug. Null when it's neither. */
export function parseWorkspaceRef(raw: string | null | undefined): { kind: 'personal' } | { kind: 'id'; id: number } | { kind: 'slug'; slug: string } | null {
  if (raw === null || raw === undefined) return { kind: 'personal' };
  const v = raw.trim().toLowerCase();
  if (v === '' || v === 'personal') return { kind: 'personal' };
  const m = /^ws_([1-9][0-9]{0,15})$/.exec(v);
  if (m !== null) return { kind: 'id', id: Number(m[1]) };
  if (/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(v)) return { kind: 'slug', slug: v };
  return null;
}

/**
 * A team workspace by reference, if the person is an active member: else
 * null (a stranger can't tell "no such team" from "not yours"). When the
 * workspace requires SSO and this session didn't come through it, the answer
 * says so (ssoRequired); Owners always get in (break-glass).
 */
export async function resolveMembership(
  env: Pick<Env, 'DB' | 'SSO_ENABLED' | 'WORKOS_CLIENT_ID' | 'WORKOS_API_KEY'>,
  ref: string,
  userId: number,
  ssoOrg: string | null = null,
): Promise<{ workspace: Workspace; role: MemberRole; ssoRequired?: true } | null> {
  const parsed = parseWorkspaceRef(ref);
  if (parsed === null || parsed.kind === 'personal') return null;
  const ws = parsed.kind === 'id' ? await getWorkspace(env.DB, parsed.id) : await getWorkspaceBySlug(env.DB, parsed.slug);
  if (ws === null) return null;
  const role = await activeRole(env.DB, ws.id, userId);
  if (role === null) return null;
  if (await ssoBlocks(env, ws.id, role, ssoOrg, userId)) return { workspace: ws, role, ssoRequired: true };
  return { workspace: ws, role };
}

/** Whether "require SSO" keeps this session out of the workspace: on, not an Owner, and not signed in through its organization. */
export async function ssoBlocks(
  env: Pick<Env, 'DB' | 'SSO_ENABLED' | 'WORKOS_CLIENT_ID' | 'WORKOS_API_KEY'>,
  workspaceId: number,
  role: MemberRole,
  ssoOrg: string | null | undefined,
  userId?: number,
): Promise<boolean> {
  if (!ssoEnabled(env)) return false;
  const org = await enforcedSsoOrg(env.DB, workspaceId);
  if (org === null || org === ssoOrg) return false;
  if (role !== 'owner') return true;
  // An Owner gets in anyway (break-glass, so a broken identity provider can't
  // lock the team out), and the audit log says so: once a day per Owner.
  if (userId !== undefined) {
    const now = Date.now();
    await env.DB
      .prepare(`INSERT INTO workspace_audit (workspace_id, at, actor_id, action) SELECT ?, ?, ?, 'sso.owner_bypass'
        WHERE NOT EXISTS (SELECT 1 FROM workspace_audit WHERE workspace_id = ? AND actor_id = ? AND action = 'sso.owner_bypass' AND at > ?)`)
      .bind(workspaceId, now, userId, workspaceId, userId, now - 24 * 3600 * 1000)
      .run()
      .catch((err: unknown) => console.error('owner bypass audit failed', { err: String(err) }));
  }
  return false;
}

/** The answer for a session that has to sign in with the workspace's SSO first. */
export const ssoRequiredError = (c: C, ws: Workspace) =>
  apiError(c, 403, 'sso_required', `${ws.name} requires signing in with your company account.`, { sign_in_url: `/auth/sso/start?workspace=${encodeURIComponent(ws.slug)}` });

const actingMemo = new WeakMap<object, Promise<Acting | Response>>();

/**
 * The workspace this request acts in: where a publish goes and which pages
 * a list shows. A key's own workspace wins and a header naming another is
 * refused; a session names a team with the header.
 */
export function actingWorkspace(c: C): Promise<Acting | Response> {
  const key = c.req.raw;
  const memo = actingMemo.get(key);
  if (memo !== undefined) return memo;
  const p = resolveActing(c);
  actingMemo.set(key, p);
  return p;
}

async function resolveActing(c: C): Promise<Acting | Response> {
  const user = c.get('user');
  const header = c.req.header(WORKSPACE_HEADER) ?? null;
  if (user === null || user === undefined) {
    if (header !== null && parseWorkspaceRef(header)?.kind !== 'personal') {
      return apiError(c, 401, 'token_required', 'Sign in to work in a team workspace.');
    }
    return { kind: 'personal' };
  }
  const keyWs = keyWorkspaceOf(c);
  const asked = parseWorkspaceRef(header);
  if (asked === null) return apiError(c, 400, 'invalid_input', `${WORKSPACE_HEADER} must be "personal", a workspace id (ws_…) or a slug.`, { field: 'workspace' });
  if (keyWs !== undefined) {
    // An API key never leaves its workspace.
    if (keyWs === 0) {
      if (asked.kind !== 'personal') return apiError(c, 403, 'key_scope', 'This API key is for your personal workspace. Make a key in the team workspace to act there.');
      return { kind: 'personal' };
    }
    if (!teamPlanEnabled(c.env)) return apiError(c, 403, 'team_disabled', "Team workspaces aren't open yet.");
    const role = await activeRole(c.env.DB, keyWs, user.id);
    const ws = role === null ? null : await getWorkspace(c.env.DB, keyWs);
    if (role === null || ws === null) return apiError(c, 401, 'invalid_key', 'Invalid or revoked API key');
    if (header !== null && header.trim() !== '' && asked.kind === 'personal') return keyScopeError(c);
    if (asked.kind === 'id' && asked.id !== ws.id) return keyScopeError(c);
    if (asked.kind === 'slug' && asked.slug !== ws.slug) return keyScopeError(c);
    // A team key acts in its team even when the request doesn't say so.
    return { kind: 'team', workspace: ws, role };
  }
  if (asked.kind === 'personal') return { kind: 'personal' };
  if (!teamPlanEnabled(c.env)) return apiError(c, 403, 'team_disabled', "Team workspaces aren't open yet.");
  const found = await resolveMembership(c.env, header!, user.id, c.get('ssoOrg') ?? null);
  if (found === null) return apiError(c, 404, 'workspace_not_found', "No such workspace, or you aren't a member of it.");
  if (found.ssoRequired) return ssoRequiredError(c, found.workspace);
  return { kind: 'team', workspace: found.workspace, role: found.role };
}

const keyScopeError = (c: C) => apiError(c, 403, 'key_scope', "This API key belongs to another workspace. It can only act in its own.");

/** The workspace an API key caller is bound to (0: personal), or undefined for any other caller. */
export function keyWorkspaceOf(c: C): number | undefined {
  if (c.get('via') !== 'key') return undefined;
  const ws = c.get('keyWorkspace');
  return typeof ws === 'number' ? ws : 0;
}

export type PageRef = { id: string; ownerId: number | null; createdBy?: number | null };

/** The team workspace a page belongs to (its owner is -id), or null for a personal or anonymous page. */
export const pageWorkspace = (ownerId: number | null): number | null => (ownerId !== null && ownerId < 0 ? -ownerId : null);

/**
 * A caller's level on a page (view, comment, edit, full) or null. The rules
 * are lib/workspace-roles.ts effectiveLevel; this reads what they need from
 * D1: the caller's live role in the page's workspace, their groups there,
 * and the page's shares. Throws on a D1 error (callers fail closed).
 */
export async function levelOn(
  env: Pick<Env, 'DB' | 'TEAM_PLAN_ENABLED' | 'SSO_ENABLED' | 'WORKOS_CLIENT_ID' | 'WORKOS_API_KEY'>,
  caller: { id: number; email: string | null; keyWorkspace?: number; ssoOrg?: string | null },
  page: PageRef,
  now = Date.now(),
): Promise<Level | null> {
  if (page.ownerId === null) return null;
  const ws = pageWorkspace(page.ownerId);
  // The kill switch: with Team off, no membership, group or share counts;
  // only a personal page's own owner has it (not through a team key).
  if (!teamPlanEnabled(env)) {
    return ws === null && page.ownerId === caller.id && (caller.keyWorkspace === undefined || caller.keyWorkspace === 0) ? 'full' : null;
  }
  if (caller.keyWorkspace !== undefined) {
    // Keys: their own workspace's pages only, never through a share.
    if (caller.keyWorkspace === 0) return ws === null && page.ownerId === caller.id ? 'full' : null;
    if (ws !== caller.keyWorkspace) return null;
  }
  if (ws === null && page.ownerId === caller.id) return 'full';
  const role = ws === null ? null : await activeRole(env.DB, ws, caller.id);
  if (caller.keyWorkspace !== undefined && role === null) return null;
  // "Require SSO": a session that didn't come through the company's sign-in
  // gets nothing on the workspace's pages (Owners excepted). API keys are
  // exempt; Owners and Admins revoke them, and the directory's removals do.
  if (ws !== null && role !== null && caller.keyWorkspace === undefined && (await ssoBlocks(env, ws, role, caller.ssoOrg, caller.id))) return null;
  const [groupIds, grants] = await Promise.all([
    ws !== null && role !== null ? groupIdsOf(env.DB, ws, caller.id) : Promise.resolve([]),
    caller.keyWorkspace !== undefined && role !== null && (role === 'owner' || role === 'admin') ? Promise.resolve([]) : sharesOf(env.DB, page.id),
  ]);
  const level = effectiveLevel({
    page: { ownerId: page.ownerId, workspaceId: ws, createdBy: page.createdBy ?? null },
    userId: caller.id,
    email: caller.email,
    role,
    groupIds,
    grants,
    now,
  });
  return level;
}

/** The signed-in caller's level on a page, with their key's scope. Null when signed out. */
export async function callerLevel(c: C, page: PageRef): Promise<Level | null> {
  const user = c.get('user');
  if (user === null || user === undefined) return null;
  const keyWorkspace = keyWorkspaceOf(c);
  return levelOn(c.env, { id: user.id, email: user.email, ssoOrg: c.get('ssoOrg') ?? null, ...(keyWorkspace !== undefined ? { keyWorkspace } : {}) }, page);
}

/**
 * The id to compare with a page's owner in an owner check, for an action
 * that needs `need`: the page's own owner id when the caller has that level
 * on it (a team member with the right role or share, or the owner), else
 * NO_ACCESS, which matches no page. Null when signed out, so routes still
 * answer 401 rather than 403. Anonymous pages keep their old rule (the
 * signed-in id, which never matches a null owner).
 *
 * On a D1 error it answers NO_ACCESS: fail closed.
 */
export async function pageActor(c: C, page: PageRef, need: Level): Promise<number | null> {
  const user = c.get('user');
  if (user === null || user === undefined) return null;
  if (page.ownerId === null) return user.id;
  // The common case needs no D1 read: your own personal page, not through a team key.
  if (page.ownerId === user.id && keyWorkspaceOf(c) !== undefined && keyWorkspaceOf(c) !== 0) return NO_ACCESS;
  if (page.ownerId === user.id) return user.id;
  try {
    return atLeast(await callerLevel(c, page), need) ? page.ownerId : NO_ACCESS;
  } catch (err) {
    console.error('page access lookup failed', { id: page.id, err: String(err) });
    return NO_ACCESS;
  }
}

/**
 * Who a new page from this request belongs to: the signed-in person
 * (personal), the acting team workspace (owner -id, published by the
 * person), or nobody (anonymous). Publishing in a team needs pages.create:
 * Owners, Admins and Members, not Viewers.
 */
export async function publishOwner(c: C): Promise<{ ownerId: number | null; createdBy: number | null } | Response> {
  const user = c.get('user');
  if (user === null || user === undefined) return { ownerId: null, createdBy: null };
  const acting = await actingWorkspace(c);
  if (acting instanceof Response) return acting;
  if (acting.kind === 'personal') return { ownerId: user.id, createdBy: null };
  if (!can(acting.role, 'pages.create')) {
    return apiError(c, 403, 'role_forbidden', `Viewers can't publish in ${acting.workspace.name}. Ask an admin for a Member seat, or publish in your personal workspace.`);
  }
  // 'pending' (no subscription yet) publishes with Free limits (getEntitlements);
  // a workspace whose Team plan ended can't publish new pages.
  if (acting.workspace.plan === 'lapsed') {
    return apiError(c, 402, 'plan_limit', `${acting.workspace.name}'s Team plan has ended, so it can't publish new pages.`, { limit: 'team_plan' });
  }
  return { ownerId: -acting.workspace.id, createdBy: user.id };
}

/**
 * The routes an API key scoped to a team workspace may call: the ones that
 * decide access through this module (publish, a page's read/update/settings/
 * delete/details, its versions, its shares, the page and project lists, the
 * workspace routes, feedback). Older routes still compare a page's owner
 * with the person's id, which would let a team key reach that person's
 * personal pages; until each is taught about workspaces, a team key gets a
 * 403 there. Personal keys and sessions are unaffected.
 */
const TEAM_KEY_ROUTES: ReadonlyArray<[string, RegExp]> = [
  ['POST', /^\/api\/publish$/],
  ['GET|PUT|PATCH|DELETE', /^\/api\/pages\/[A-Za-z0-9_-]{1,64}$/],
  ['GET', /^\/api\/pages\/[A-Za-z0-9_-]{1,64}\/details$/],
  ['GET|POST|DELETE', /^\/api\/pages\/[A-Za-z0-9_-]{1,64}\/shares$/],
  ['PUT', /^\/api\/pages\/[A-Za-z0-9_-]{1,64}\/general-access$/],
  ['GET', /^\/api\/me$/],
  ['GET', /^\/api\/me\/(pages|projects)$/],
  ['POST', /^\/api\/me\/projects$/],
  ['PATCH|DELETE', /^\/api\/me\/projects\/[^/]{1,256}$/],
  ['POST', /^\/api\/me\/pages\/move$/],
  ['GET|POST|PATCH|PUT|DELETE', /^\/api\/workspaces(\/.*)?$/],
  ['POST', /^\/api\/feedback$/],
  // Design systems: owner, team role and invites decided in lib/design-access.ts (a team key acts on its team's systems only).
  ['GET|POST|PATCH|PUT|DELETE', /^\/api\/design-systems(\/.*)?$/],
];

export function teamKeyAllowed(method: string, path: string): boolean {
  return TEAM_KEY_ROUTES.some(([methods, re]) => methods.split('|').includes(method.toUpperCase()) && re.test(path));
}
