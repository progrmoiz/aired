/**
 * WorkOS AuthKit over plain fetch (no SDK). WorkOS only proves who someone
 * is; aired keeps its own session cookie and account ids (lib/resolve-user.ts).
 * Off until both WORKOS_CLIENT_ID and WORKOS_API_KEY are set: until then every
 * sign-in uses GitHub as before. Imports only lib/origin.ts, so tests load
 * it directly.
 */

import { siteOrigin } from './origin.ts';

export type WorkosEnv = {
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  /** Local tests point this at a mock. Default https://api.workos.com. */
  WORKOS_API_BASE?: string;
  SITE_ORIGIN?: string;
};

export function workosEnabled(env: WorkosEnv): boolean {
  return Boolean(env.WORKOS_CLIENT_ID?.trim() && env.WORKOS_API_KEY?.trim());
}

function base(env: WorkosEnv): string {
  return (env.WORKOS_API_BASE ?? 'https://api.workos.com').replace(/\/+$/, '');
}

/** Where WorkOS sends people back: <SITE_ORIGIN>/auth/workos/callback. */
export function workosRedirectUri(env: WorkosEnv): string {
  return `${siteOrigin(env)}/auth/workos/callback`;
}

/** AuthKit's hosted sign-in page for this state. With a PKCE challenge, the code is useless without its verifier. */
export function authorizeUrl(env: WorkosEnv, state: string, codeChallenge?: string): string {
  const url = new URL(`${base(env)}/user_management/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', env.WORKOS_CLIENT_ID!.trim());
  url.searchParams.set('redirect_uri', workosRedirectUri(env));
  url.searchParams.set('provider', 'authkit');
  url.searchParams.set('state', state);
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A PKCE pair (RFC 7636, S256): the verifier stays on the server, the challenge goes in the URL. */
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

export type WorkosAuthResult = {
  userId: string;
  email: string | null;
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  /** How the person signed in on AuthKit, e.g. "GitHubOAuth", "GoogleOAuth", "MagicAuth". */
  authenticationMethod: string | null;
  /** The provider's access token, when "return OAuth tokens" is on for that connection. */
  providerAccessToken: string | null;
  /** The AuthKit session (the access token's `sid`), so signing out of aired can end it too. */
  sessionId: string | null;
};

/** The `sid` claim of a WorkOS access token (a JWT), or null. Read only to sign the session out. */
export function sessionIdFromAccessToken(token: unknown): string | null {
  if (typeof token !== 'string') return null;
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as { sid?: unknown };
    return typeof claims.sid === 'string' && /^[A-Za-z0-9_]{1,128}$/.test(claims.sid) ? claims.sid : null;
  } catch {
    return null;
  }
}

/** Where to send the browser to end the AuthKit session, then come back to aired's home page. */
export function workosLogoutUrl(env: WorkosEnv, sessionId: string): string {
  const url = new URL(`${base(env)}/user_management/sessions/logout`);
  url.searchParams.set('session_id', sessionId);
  url.searchParams.set('return_to', `${siteOrigin(env)}/`);
  return url.toString();
}

type Obj = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** Read POST /user_management/authenticate's answer; null if it isn't one. */
export function parseAuthenticateResponse(data: unknown): WorkosAuthResult | null {
  const d = (data ?? {}) as Obj;
  const user = (d.user ?? null) as Obj | null;
  const userId = user ? str(user.id) : null;
  if (user === null || userId === null) return null;
  const tokens = (d.oauth_tokens ?? null) as Obj | null;
  return {
    userId,
    email: str(user.email),
    emailVerified: user.email_verified === true,
    firstName: str(user.first_name),
    lastName: str(user.last_name),
    authenticationMethod: str(d.authentication_method),
    providerAccessToken: tokens ? str(tokens.access_token) : null,
    sessionId: sessionIdFromAccessToken(d.access_token),
  };
}

export type AuthenticateOutcome = { ok: true; result: WorkosAuthResult } | { ok: false; reason: 'rejected' | 'unavailable' };

/** Exchange the callback's code (and its PKCE verifier, when the flow made one) for the signed-in WorkOS user. */
export async function authenticateWithCode(env: WorkosEnv, code: string, codeVerifier?: string): Promise<AuthenticateOutcome> {
  return authenticate(env, {
    grant_type: 'authorization_code',
    code,
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  });
}

/**
 * End a WorkOS session from the server: on sign-out (so the browser stays
 * on aired), and right after an AuthKit sign-in on a shared computer ("Keep
 * me signed in" unticked), where aired's cookie ends with the browser and
 * nothing at WorkOS should outlive it.
 */
/** Each WorkOS call made while signing someone out gives up after this; a hang counts as unreachable. */
export const WORKOS_CALL_TIMEOUT_MS = 5_000;
/** All of sign-out-everywhere's WorkOS calls together. */
export const WORKOS_SIGNOUT_BUDGET_MS = 15_000;

export async function revokeWorkosSession(env: WorkosEnv, sessionId: string): Promise<boolean> {
  try {
    const res = await fetch(`${base(env)}/user_management/sessions/revoke`, {
      signal: AbortSignal.timeout(WORKOS_CALL_TIMEOUT_MS),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${env.WORKOS_API_KEY!.trim()}` },
      body: JSON.stringify({ session_id: sessionId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const WORKOS_USER_ID = /^user_[A-Za-z0-9]{1,64}$/;

/**
 * End every WorkOS session of these WorkOS users (sign out everywhere,
 * account deletion), so AuthKit can't sign a lost device straight back in.
 * Lists each user's sessions (GET /user_management/users/:id/sessions, paged)
 * and revokes them one by one. `ok` is false when WorkOS couldn't be asked or
 * a revoke failed, so the caller can say so.
 */
export async function revokeAllWorkosSessions(
  env: WorkosEnv,
  workosUserIds: string[],
  budgetMs = WORKOS_SIGNOUT_BUDGET_MS,
): Promise<{ ok: boolean; revoked: number }> {
  let ok = true;
  let revoked = 0;
  const deadline = Date.now() + budgetMs;
  const outOfTime = () => Date.now() >= deadline;
  for (const id of workosUserIds) {
    if (!WORKOS_USER_ID.test(id)) continue;
    if (outOfTime()) { ok = false; break; }
    let after: string | null = null;
    for (let page = 0; page < 20; page++) {
      if (outOfTime()) { ok = false; break; }
      const url = new URL(`${base(env)}/user_management/users/${encodeURIComponent(id)}/sessions`);
      url.searchParams.set('limit', '100');
      if (after) url.searchParams.set('after', after);
      let data: { data?: Array<{ id?: unknown; status?: unknown }>; list_metadata?: { after?: unknown } } | null;
      try {
        const res = await fetch(url.toString(), {
          signal: AbortSignal.timeout(Math.max(1, Math.min(WORKOS_CALL_TIMEOUT_MS, deadline - Date.now()))),
          headers: { Accept: 'application/json', Authorization: `Bearer ${env.WORKOS_API_KEY!.trim()}` },
        });
        if (!res.ok) { ok = false; break; }
        data = (await res.json().catch(() => null)) as typeof data;
      } catch {
        ok = false;
        break;
      }
      for (const session of data?.data ?? []) {
        if (typeof session.id !== 'string' || !/^[A-Za-z0-9_]{1,128}$/.test(session.id)) continue;
        if (typeof session.status === 'string' && session.status !== 'active') continue;
        if (outOfTime()) { ok = false; break; }
        if (await revokeWorkosSession(env, session.id)) revoked++;
        else ok = false;
      }
      after = typeof data?.list_metadata?.after === 'string' ? data.list_metadata.after : null;
      if (after === null) break;
    }
  }
  if (!ok) console.warn(JSON.stringify({ event: 'workos_sessions_revoke_incomplete', revoked }));
  return { ok, revoked };
}

/**
 * Sign-out's part: revoke the AuthKit session from the server, so the
 * browser never leaves aired. Only if that fails does the answer carry
 * WorkOS's logout URL for the browser to visit instead.
 */
export async function endWorkosSession(env: WorkosEnv, sessionId: string): Promise<{ redirect?: string }> {
  if (await revokeWorkosSession(env, sessionId)) return {};
  console.warn(JSON.stringify({ event: 'workos_session_revoke_failed' }));
  return { redirect: workosLogoutUrl(env, sessionId) };
}

async function authenticate(env: WorkosEnv, grant: Record<string, string>): Promise<AuthenticateOutcome> {
  let res: Response;
  try {
    res = await fetch(`${base(env)}/user_management/authenticate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: env.WORKOS_CLIENT_ID!.trim(),
        client_secret: env.WORKOS_API_KEY!.trim(),
        ...grant,
      }),
    });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (res.status >= 500) return { ok: false, reason: 'unavailable' };
  if (!res.ok) {
    // WorkOS's error code and description only; never the request body.
    const body = (await res.json().catch(() => null)) as { error?: unknown; error_description?: unknown; code?: unknown; message?: unknown } | null;
    console.error(JSON.stringify({
      event: 'workos_authenticate_rejected',
      status: res.status,
      error: typeof body?.error === 'string' ? body.error : typeof body?.code === 'string' ? body.code : null,
      description: typeof body?.error_description === 'string' ? body.error_description.slice(0, 200) : typeof body?.message === 'string' ? body.message.slice(0, 200) : null,
    }));
    return { ok: false, reason: 'rejected' };
  }
  const result = parseAuthenticateResponse(await res.json().catch(() => null));
  if (!result) console.error(JSON.stringify({ event: 'workos_authenticate_unparsed' }));
  return result ? { ok: true, result } : { ok: false, reason: 'rejected' };
}
