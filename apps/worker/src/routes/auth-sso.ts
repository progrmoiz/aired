import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types.js';
import { generateOpaqueId, kvKeys } from '@aired/core';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { readOAuthStateCookie, setOAuthStateCookie } from '../lib/cookies.js';
import { completeSignIn, constantTimeEqual } from '../lib/sign-in.ts';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { gateHeaders, newNonce } from '../lib/access-page.ts';
import { escapeHtml } from '../lib/sign-in-page.ts';
import { teamPlanEnabled } from '../lib/entitlements.ts';
import { getWorkspace, getWorkspaceBySlug } from '../lib/workspace-store.ts';
import { addMember, getSso, linkWaitingDirectoryUser, listDomains, recordDomainCheck } from '../lib/business-store.ts';
import { hasVerifyRecord } from '../lib/dns-verify.ts';
import { activeRole } from '../lib/workspace-store.ts';
import { auditStatement } from '../lib/workspace-store.ts';
import { ssoAuthorizeUrl, ssoEnabled, ssoProfile, type SsoProfile } from '../lib/workos-sso.ts';
import { saveSignupVia } from '../lib/signup-via.ts';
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
 * A company controls the accounts at a domain it verified: its SSO can sign
 * people in as them. So the first time a company identity is used, aired asks
 * on its own page (/auth/sso/confirm, a POST only that page can make) before
 * making a new account or connecting it to an existing one, and connecting
 * an existing account needs that account signed in its usual way in the same
 * browser. After that the identity signs in directly. The person joins the
 * workspace as the directory provisioned them (SCIM), or with the SSO
 * default role when just-in-time joining is on. The session carries the
 * organization, which "require SSO" checks.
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

  // A company identity that already signs in to an aired account: straight in.
  const subject = `${profile.organizationId}:${profile.id}`;
  const linkedId = await findIdentityUser(c.env.DB, 'sso', subject);
  if (linkedId !== null) {
    // The company just vouched for the address again: keep it fresh for joining by domain (lib/users.ts).
    await linkIdentity(c.env.DB, { provider: 'sso', subject, userId: linkedId, email: profile.email, emailVerified: true, freshEmail: true }, new Date().toISOString());
    const rec = await loadUserRecord(c.env.PAGES_KV, linkedId);
    const user = { id: linkedId, login: rec?.login ?? loginFor(profile.email, null), email: rec?.email ?? profile.email, name: rec?.name ?? null };
    return finishSso(c, found.ws.id, found.sso, profile, user);
  }
  // First time: never link to an existing account, or make a new one, without
  // the person saying so on aired's own page (/auth/sso/start can be opened
  // cross-site, so an identity provider's admin could otherwise attach their
  // company identity to someone's personal account, or sign a browser in to
  // an account the company controls). Held for ten minutes.
  const owner = await findVerifiedEmailOwner(c.env.DB, profile.email);
  if (owner.kind === 'ambiguous') return failed(c, 'account');
  // Someone who couldn't get into the team anyway isn't asked to make or connect an account.
  if (!(await mayEnter(c, found.ws.id, found.sso.jit, profile.email, owner.kind === 'one' ? owner.userId : null))) return failed(c, 'not_member');
  const token = generateOpaqueId();
  const pending: Pending = { workspaceId: found.ws.id, profile, existingUserId: owner.kind === 'one' ? owner.userId : null };
  try {
    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM sso_pending WHERE expires_at < ?').bind(now - PENDING_SECONDS * 1000),
      c.env.DB.prepare('INSERT INTO sso_pending (id, payload, expires_at) VALUES (?, ?, ?)').bind(token, JSON.stringify(pending), now + PENDING_SECONDS * 1000),
    ]);
  } catch (err) {
    console.error('Failed to store the SSO pending sign-in:', err);
    return failed(c, 'unavailable');
  }
  setCookie(c, PENDING_COOKIE, token, { secure: true, httpOnly: true, sameSite: 'Lax', path: '/auth/sso', maxAge: PENDING_SECONDS });
  return c.redirect('/auth/sso/confirm', 302);
});

/** A company sign-in waiting for the person to confirm it on aired's page. */
type Pending = { workspaceId: number; profile: SsoProfile; existingUserId: number | null };
const PENDING_COOKIE = 'aired_sso_pending';
const PENDING_SECONDS = 600;

/** The form's token: tied to this pending sign-in, unknowable to another site (the pending id is in an HttpOnly cookie). */
async function confirmToken(secret: string, pendingId: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`aired-sso-confirm:${pendingId}`)));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The pending sign-in this browser's cookie names, while it's open (not expired, not claimed). */
async function readPending(c: C): Promise<{ id: string; pending: Pending } | null> {
  const id = getCookie(c, PENDING_COOKIE);
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) return null;
  const row = await c.env.DB
    .prepare('SELECT payload FROM sso_pending WHERE id = ? AND claimed_at IS NULL AND expires_at > ?')
    .bind(id, Date.now())
    .first<{ payload: string }>();
  return row === null ? null : parsePending(id, row.payload);
}

/** Take the pending sign-in: one UPDATE that only one request can win, so a double click can't make two accounts. */
async function claimPending(c: C, id: string): Promise<boolean> {
  const row = await c.env.DB
    .prepare('UPDATE sso_pending SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL AND expires_at > ? RETURNING id')
    .bind(Date.now(), id, Date.now())
    .first();
  return row !== null;
}

function parsePending(id: string, raw: string): { id: string; pending: Pending } | null {
  try {
    return { id, pending: JSON.parse(raw) as Pending };
  } catch {
    return null;
  }
}

// GET /auth/sso/confirm — "Sign in to <team> with your company account?": what it will do, and a button.
authSso.get('/sso/confirm', async (c) => {
  if (!teamPlanEnabled(c.env) || !ssoEnabled(c.env)) return failed(c, 'unavailable');
  const found = await readPending(c);
  if (found === null) return failed(c, 'expired');
  const ws = await getWorkspace(c.env.DB, found.pending.workspaceId);
  if (ws === null) return failed(c, 'unknown');
  const session = c.get('user');
  const existing = found.pending.existingUserId;
  const signedInAsIt = existing !== null && c.get('via') === 'cookie' && session != null && session.id === existing;
  const nonce = newNonce();
  const page = confirmPage({
    nonce,
    workspace: ws.name,
    email: found.pending.profile.email,
    kind: existing === null ? 'new' : signedInAsIt ? 'link' : 'sign_in_first',
    token: await confirmToken(c.env.SESSION_SECRET, found.id),
  });
  return new Response(page, { status: 200, headers: gateHeaders(nonce) });
});

// POST /auth/sso/confirm {token} — only from aired's own page: JSON with X-Aired-Request (a custom header no other site can send without a preflight aired refuses), the token from the page, and, to link an existing account, a website session as that very account.
authSso.post('/sso/confirm', async (c) => {
  if (!teamPlanEnabled(c.env) || !ssoEnabled(c.env)) return c.json({ error: 'unavailable' }, 404);
  const site = c.req.header('Sec-Fetch-Site');
  if (c.req.header('X-Aired-Request') !== '1' || !(c.req.header('Content-Type') ?? '').startsWith('application/json') || (site !== undefined && site !== 'same-origin')) {
    return c.json({ error: 'Confirm on aired\'s own page.' }, 403);
  }
  const found = await readPending(c);
  if (found === null) return c.json({ error: 'This sign-in expired. Start again.', location: '/auth/login?error=sso_expired' }, 410);
  let body: { token?: unknown };
  try {
    body = (await c.req.json()) as { token?: unknown };
  } catch {
    return c.json({ error: 'Bad request' }, 400);
  }
  if (typeof body.token !== 'string' || !constantTimeEqual(body.token, await confirmToken(c.env.SESSION_SECRET, found.id))) return c.json({ error: 'Confirm on aired\'s own page.' }, 403);
  const { pending } = found;
  const session = c.get('user');
  if (pending.existingUserId !== null && !(c.get('via') === 'cookie' && session != null && session.id === pending.existingUserId)) {
    return c.json({ error: 'Sign in to your aired account first.', location: '/auth/login?return=%2Fauth%2Fsso%2Fconfirm' }, 403);
  }
  // Used once: a second request (a double click, a retry) loses here.
  if (!(await claimPending(c, found.id))) return c.json({ error: 'This sign-in expired or was already used. Start again.', location: '/auth/login?error=sso_expired' }, 410);
  deleteCookie(c, PENDING_COOKIE, { path: '/auth/sso', secure: true });
  const ws = await ssoWorkspace(c, await getWorkspace(c.env.DB, pending.workspaceId));
  if (ws === null) return c.json({ error: 'That team doesn\'t use company sign-in any more.', location: '/auth/login?error=sso_unknown' }, 409);
  if (!(await mayEnter(c, ws.ws.id, ws.sso.jit, pending.profile.email, pending.existingUserId))) return c.json({ error: 'You aren\'t in that team yet.', location: '/auth/login?error=sso_not_member' }, 403);
  let user;
  try {
    user = await linkAccount(c, pending);
  } catch (err) {
    console.error('SSO account link failed', { err: String(err) });
    return c.json({ error: 'Something went wrong. Start again.', location: '/auth/login?error=sso_account' }, 500);
  }
  const res = await finishSso(c, ws.ws.id, ws.sso, pending.profile, user);
  // finishSso answers a redirect; the page follows it. The session cookie it set is on this answer too (Hono keeps it on the context).
  return c.json({ location: res.headers.get('Location') ?? '/dashboard' });
});

/** Whether this person could enter the workspace: already a member, waiting from the directory, or joining just in time. */
async function mayEnter(c: C, workspaceId: number, jit: boolean, email: string, existingUserId: number | null): Promise<boolean> {
  if (jit) return true;
  if (existingUserId !== null && (await activeRole(c.env.DB, workspaceId, existingUserId)) !== null) return true;
  const waiting = await c.env.DB
    .prepare('SELECT 1 AS x FROM workspace_scim_users WHERE workspace_id = ? AND email = ? AND active = 1')
    .bind(workspaceId, email.toLowerCase())
    .first();
  return waiting !== null;
}

/** Membership (as the directory provisioned them, else just in time, else not at all), then the session. */
async function finishSso(c: C, workspaceId: number, sso: { organizationId: string; jit: boolean; defaultRole: 'viewer' | 'member' }, profile: SsoProfile, user: { id: number; login: string; email: string | null; name: string | null }): Promise<Response> {
  const now = Date.now();
  if ((await activeRole(c.env.DB, workspaceId, user.id)) === null) {
    const fromDirectory = await linkWaitingDirectoryUser(c.env.DB, workspaceId, profile.email, user.id, now);
    if (fromDirectory || sso.jit) {
      const added = await addMember(c.env.DB, workspaceId, user.id, sso.defaultRole, fromDirectory ? 'scim' : 'sso_jit', null, now);
      if (added === 'seats') return failed(c, 'seats');
    } else {
      return failed(c, 'not_member');
    }
  }
  await auditStatement(c.env.DB, { workspaceId, at: now, actorId: user.id, action: 'sso.signed_in', detail: { connection: profile.connectionId } }).run();
  const done = await completeSignIn(c, user, { return: '/dashboard' }, { sso: sso.organizationId });
  return c.redirect(done.ok ? done.location : '/?login_failed=1', 302);
}

/**
 * Tie a confirmed company identity to its aired account: the existing one
 * holding the address (its owner is signed in and said yes), or a new one.
 * A company controls the accounts at its verified domain: this is the
 * moment a person accepts that for this sign-in.
 */
async function linkAccount(c: C, pending: Pending): Promise<{ id: number; login: string; email: string | null; name: string | null }> {
  const { profile } = pending;
  const subject = `${profile.organizationId}:${profile.id}`;
  const nowIso = new Date().toISOString();
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(' ') || null;
  let user;
  if (pending.existingUserId !== null) {
    const existing = await loadUserRecord(c.env.PAGES_KV, pending.existingUserId);
    user = { id: pending.existingUserId, login: existing?.login ?? loginFor(profile.email, name), email: existing?.email ?? profile.email, name: existing?.name ?? name };
    await ensureUserRow(c.env.DB, user, nowIso);
  } else {
    const login = loginFor(profile.email, name);
    user = { id: await createUser(c.env.DB, { login, email: profile.email, name }, nowIso), login, email: profile.email, name };
    await saveSignupVia(c.env.DB, user.id, 'company');
  }
  const linked = await linkIdentity(c.env.DB, { provider: 'sso', subject, userId: user.id, email: profile.email, emailVerified: true, freshEmail: true }, nowIso);
  if (linked !== user.id) throw new Error('SSO identity is linked to another account');
  await upsertUserRecord(c.env.PAGES_KV, user, true);
  return user;
}

function confirmPage(o: { nonce: string; workspace: string; email: string; kind: 'new' | 'link' | 'sign_in_first'; token: string }): string {
  const ws = escapeHtml(o.workspace);
  const email = escapeHtml(o.email);
  const what =
    o.kind === 'new'
      ? `This makes a new aired account for <b>${email}</b> and signs you in to ${ws}. ${ws}'s company sign-in will be able to open this whole account.`
      : o.kind === 'link'
        ? `This connects your company sign-in to your aired account <b>${email}</b>. After that, ${ws}'s company sign-in can open your whole aired account, your personal pages included, not just the team's.`
        : `You already have an aired account with <b>${email}</b>. Sign in to it the way you usually do, then come back here to connect your company sign-in.`;
  const button =
    o.kind === 'sign_in_first'
      ? `<a class="b" href="/auth/login?return=%2Fauth%2Fsso%2Fconfirm">Sign in to your aired account</a>`
      : `<button class="b" id="go" type="button">${o.kind === 'new' ? 'Create my account' : 'Connect and sign in'}</button>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Company sign-in · aired</title>
<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0b0b0c;color:#ececee;display:grid;place-items:center;min-height:100vh}main{max-width:420px;padding:32px;border:1px solid #26262b;border-radius:16px;background:#131316}h1{font-size:20px;font-weight:500;margin:0 0 12px}p{color:#a1a1aa;line-height:1.5;font-size:14px}.b{display:inline-block;margin-top:12px;background:#ececee;color:#0b0b0c;border:0;border-radius:8px;padding:10px 16px;font:500 14px inherit;cursor:pointer;text-decoration:none}.n{font-size:12px;color:#71717a}#err{color:#f87171}</style></head>
<body><main><h1>Sign in to ${ws} with your company account?</h1><p>${what}</p><p class="n">${ws} has verified its company domain, so it controls the company sign-in for addresses there. Didn't start this? Close this page and nothing happens.</p>${button}<p id="err" role="alert"></p></main>
${o.kind === 'sign_in_first' ? '' : `<script nonce="${o.nonce}">document.getElementById('go').addEventListener('click',async()=>{const b=document.getElementById('go');b.disabled=true;try{const r=await fetch('/auth/sso/confirm',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Aired-Request':'1'},body:JSON.stringify({token:${JSON.stringify(o.token)}})});const j=await r.json();if(j.location){location.href=j.location;return}document.getElementById('err').textContent=j.error||'Something went wrong.';}catch(e){document.getElementById('err').textContent='Something went wrong.'}b.disabled=false});</script>`}
</body></html>`;
}

export { authSso };
