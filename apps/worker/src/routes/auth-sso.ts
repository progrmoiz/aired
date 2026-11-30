import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types.js';
import { generateOpaqueId, kvKeys } from '@aired/core';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { readOAuthStateCookie, setOAuthStateCookie } from '../lib/cookies.js';
import { completeSignIn, constantTimeEqual } from '../lib/sign-in.ts';
import { teamPlanEnabled } from '../lib/entitlements.ts';
import { getWorkspace, getWorkspaceBySlug } from '../lib/workspace-store.ts';
import { addMember, getSso, linkWaitingDirectoryUser, listDomains, recordDomainCheck } from '../lib/business-store.ts';
import { hasVerifyRecord } from '../lib/dns-verify.ts';
import { activeRole } from '../lib/workspace-store.ts';
import { auditStatement } from '../lib/workspace-store.ts';
import { ssoAuthorizeUrl, ssoEnabled, ssoProfile, type SsoProfile } from '../lib/workos-sso.ts';
import { createUser, ensureUserRow, findIdentityUser, findVerifiedEmailOwner, linkIdentity } from '../lib/users.ts';
import { upsertUserRecord } from '../lib/resolve-user.ts';
import { loadUserRecord } from '../lib/user-record.ts';
import { loginFor } from '../lib/user-link.ts';

/**
 * Company sign-in (SSO) into a team workspace, through WorkOS (Phase 13):
 *   GET /auth/sso/start?workspace=<slug>   to the company's identity provider
 *   GET /auth/sso/callback                  back from it
 *
 * A profile is trusted only when it comes from the workspace's own WorkOS
 * organization AND its email is at a domain the workspace verified (DNS
 * TXT): an identity provider can't vouch for addresses outside the company.
 * The person signs in to the aired account with that identity (or that
 * verified address), and joins the workspace: as the directory provisioned
 * them (SCIM), or with the SSO default role when just-in-time joining is on.
 * The session carries the organization, which "require SSO" checks.
 */
const authSso = new Hono<AppBindings>();
type C = Context<AppBindings>;

const failed = (c: C, why: string) => c.redirect(`/auth/login?error=${encodeURIComponent(`sso_${why}`)}`, 302);

/** Whether SSO may be used for this workspace right now. */
async function ssoWorkspace(c: C, ws: Awaited<ReturnType<typeof getWorkspace>>) {
  if (ws === null || ws.plan !== 'business' || !ws.addons.includes('sso')) return null;
  const sso = await getSso(c.env.DB, ws.id);
  return sso === null ? null : { ws, sso };
}

authSso.get('/sso/start', rateLimit(TIERS.signin_start), async (c) => {
  if (!teamPlanEnabled(c.env) || !ssoEnabled(c.env)) return failed(c, 'unavailable');
  const slug = (c.req.query('workspace') ?? '').trim().toLowerCase();
  if (!/^[a-z0-9-]{1,40}$/.test(slug)) return failed(c, 'unknown');
  const found = await ssoWorkspace(c, await getWorkspaceBySlug(c.env.DB, slug));
  // An unknown workspace and one without SSO look the same.
  if (found === null) return failed(c, 'unknown');
  const state = generateOpaqueId();
  try {
    await c.env.PAGES_KV.put(kvKeys.authState(state), JSON.stringify({ provider: 'sso', workspaceId: found.ws.id, return: '/dashboard' }), { expirationTtl: 600 });
  } catch (err) {
    console.error('Failed to write SSO auth_state KV:', err);
    return failed(c, 'unavailable');
  }
  setOAuthStateCookie(c, state);
  return c.redirect(ssoAuthorizeUrl(c.env, found.sso.organizationId, state), 302);
});

authSso.get('/sso/callback', rateLimit(TIERS.oauth_init), async (c) => {
  if (!teamPlanEnabled(c.env) || !ssoEnabled(c.env)) return failed(c, 'unavailable');
  if (c.req.query('error')) return failed(c, 'cancelled');
  const urlState = c.req.query('state');
  const cookieState = readOAuthStateCookie(c);
  if (!urlState || !cookieState || !constantTimeEqual(urlState, cookieState)) return failed(c, 'state');
  const raw = await c.env.PAGES_KV.get(kvKeys.authState(urlState));
  if (raw === null) return failed(c, 'expired');
  await c.env.PAGES_KV.delete(kvKeys.authState(urlState)).catch(() => {});
  let st: { provider?: string; workspaceId?: number };
  try {
    st = JSON.parse(raw) as typeof st;
  } catch {
    return failed(c, 'state');
  }
  // A state minted for another sign-in flow can't finish here.
  if (st.provider !== 'sso' || typeof st.workspaceId !== 'number') return failed(c, 'state');
  const code = c.req.query('code');
  if (!code) return failed(c, 'state');

  const found = await ssoWorkspace(c, await getWorkspace(c.env.DB, st.workspaceId));
  if (found === null) return failed(c, 'unknown');
  const profile = await ssoProfile(c.env, code);
  if (profile === null) return failed(c, 'unavailable');
  if (profile.organizationId !== found.sso.organizationId) return failed(c, 'organization');
  const domain = profile.email.slice(profile.email.lastIndexOf('@') + 1);
  const d = (await listDomains(c.env.DB, found.ws.id)).find((x) => x.verifiedAt !== null && x.domain === domain);
  if (d === undefined) return failed(c, 'domain');
  // A domain checked more than a day ago is looked up again: one the company let go stops vouching.
  if (d.lastCheckedAt === null || Date.now() - d.lastCheckedAt > 24 * 3600 * 1000) {
    const present = await hasVerifyRecord(d.domain, d.token);
    if (present === null) return failed(c, 'unavailable');
    if ((await recordDomainCheck(c.env.DB, found.ws.id, d.domain, present, null, Date.now())) !== 'verified') return failed(c, 'domain');
  }

  let user: { id: number; login: string; email: string | null; name: string | null };
  try {
    user = await accountFor(c, profile, found.ws.id);
  } catch (err) {
    if (err instanceof ConfirmAccountFirst) return failed(c, 'confirm_account');
    console.error('SSO account resolution failed', { err: String(err) });
    return failed(c, 'account');
  }
  const now = Date.now();
  // Membership: as the directory provisioned them, else just-in-time, else not at all.
  if ((await activeRole(c.env.DB, found.ws.id, user.id)) === null) {
    const fromDirectory = await linkWaitingDirectoryUser(c.env.DB, found.ws.id, profile.email, user.id, now);
    if (fromDirectory || found.sso.jit) {
      const added = await addMember(c.env.DB, found.ws.id, user.id, found.sso.defaultRole, fromDirectory ? 'scim' : 'sso_jit', null, now);
      if (added === 'seats') return failed(c, 'seats');
    } else {
      return failed(c, 'not_member');
    }
  }
  await auditStatement(c.env.DB, { workspaceId: found.ws.id, at: now, actorId: user.id, action: 'sso.signed_in', detail: { connection: profile.connectionId } }).run();
  const done = await completeSignIn(c, user, { return: '/dashboard' }, { sso: found.sso.organizationId });
  return c.redirect(done.ok ? done.location : '/?login_failed=1', 302);
});

/** An aired account already holds this address, and nothing yet ties this company identity to it. */
class ConfirmAccountFirst extends Error {}

/**
 * The aired account for an SSO profile:
 * - the one this company identity already signs in as;
 * - else the one account holding that verified address, but only when it's
 *   already an active member of this workspace or the company's directory
 *   provisioned it here, or when the browser is signed in to that very
 *   account its usual way (a one-time confirm): a company sign-in never takes
 *   over someone's personal aired account on its own;
 * - else a new account.
 * Two accounts holding the address is no answer: refused.
 */
async function accountFor(c: C, profile: SsoProfile, workspaceId: number): Promise<{ id: number; login: string; email: string | null; name: string | null }> {
  const subject = `${profile.organizationId}:${profile.id}`;
  const nowIso = new Date().toISOString();
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(' ') || null;
  let userId = await findIdentityUser(c.env.DB, 'sso', subject);
  if (userId === null) {
    const owner = await findVerifiedEmailOwner(c.env.DB, profile.email);
    if (owner.kind === 'ambiguous') throw new Error('two accounts hold this address');
    if (owner.kind === 'one') {
      const session = c.get('user');
      const confirmed = c.get('via') === 'cookie' && session != null && session.id === owner.userId;
      const member = (await activeRole(c.env.DB, workspaceId, owner.userId)) !== null;
      const provisioned = (await c.env.DB
        .prepare('SELECT 1 AS x FROM workspace_scim_users WHERE workspace_id = ? AND user_id = ? AND active = 1')
        .bind(workspaceId, owner.userId)
        .first()) !== null;
      if (!confirmed && !member && !provisioned) throw new ConfirmAccountFirst();
      userId = owner.userId;
    }
  }
  let user;
  if (userId !== null) {
    const existing = await loadUserRecord(c.env.PAGES_KV, userId);
    user = { id: userId, login: existing?.login ?? loginFor(profile.email, name), email: existing?.email ?? profile.email, name: existing?.name ?? name };
    await ensureUserRow(c.env.DB, user, nowIso);
  } else {
    const login = loginFor(profile.email, name);
    user = { id: await createUser(c.env.DB, { login, email: profile.email, name }, nowIso), login, email: profile.email, name };
  }
  const linked = await linkIdentity(c.env.DB, { provider: 'sso', subject, userId: user.id, email: profile.email, emailVerified: true }, nowIso);
  if (linked !== user.id) throw new Error('SSO identity is linked to another account');
  await upsertUserRecord(c.env.PAGES_KV, user, true);
  return user;
}

export { authSso };
