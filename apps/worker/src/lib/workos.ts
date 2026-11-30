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

/**
 * Who WorkOS sends people to. GoogleOAuth and GitHubOAuth go straight to the
 * provider and skip AuthKit's hosted page; authkit is the hosted page, kept
 * as the fallback for the methods aired's own page doesn't offer (Microsoft,
 * Apple, passkeys).
 */
export type WorkosProvider = 'GoogleOAuth' | 'GitHubOAuth' | 'authkit';

/** The sign-in URL for this state. With a PKCE challenge, the code is useless without its verifier. */
export function authorizeUrl(env: WorkosEnv, state: string, provider: WorkosProvider = 'authkit', codeChallenge?: string): string {
  const url = new URL(`${base(env)}/user_management/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', env.WORKOS_CLIENT_ID!.trim());
  url.searchParams.set('redirect_uri', workosRedirectUri(env));
  url.searchParams.set('provider', provider);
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
  /** e.g. "GitHubOAuth", "GoogleOAuth", "MagicAuth". */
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
 * Check an email sign-in code (WorkOS Magic Auth). A wrong code, an expired
 * one and an address WorkOS never sent one to all come back 'rejected'.
 */
export async function authenticateWithMagicAuth(
  env: WorkosEnv,
  email: string,
  code: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
): Promise<AuthenticateOutcome> {
  return authenticate(env, {
    grant_type: 'urn:workos:oauth:grant-type:magic-auth:code',
    email,
    code,
    ...(meta.ip ? { ip_address: meta.ip } : {}),
    ...(meta.userAgent ? { user_agent: meta.userAgent.slice(0, 512) } : {}),
  });
}

/**
 * Ask WorkOS for an email sign-in code (Magic Auth). WorkOS makes the user
 * if the address is new, and either emails the code itself (the default) or
 * leaves that to aired when its "send emails yourself" setting is on; the
 * code comes back in the answer either way. Never logs the code or address.
 */
export async function createMagicAuth(
  env: WorkosEnv,
  email: string,
): Promise<{ ok: true; code: string | null } | { ok: false; reason: 'rejected' | 'unavailable' }> {
  let res: Response;
  try {
    res = await fetch(`${base(env)}/user_management/magic_auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${env.WORKOS_API_KEY!.trim()}` },
      body: JSON.stringify({ email }),
    });
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
  if (res.status >= 500 || res.status === 429) return { ok: false, reason: 'unavailable' };
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
    console.error(JSON.stringify({ event: 'workos_magic_auth_rejected', status: res.status, error: typeof body?.code === 'string' ? body.code : null }));
    return { ok: false, reason: 'rejected' };
  }
  const data = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return { ok: true, code: typeof data?.code === 'string' && /^\d{6}$/.test(data.code) ? data.code : null };
}

/**
 * End a WorkOS session from the server. Used for an AuthKit sign-in on a
 * shared computer ("Keep me signed in" unticked): aired's cookie ends with
 * the browser, and nothing at WorkOS should outlive it. Best effort.
 */
export async function revokeWorkosSession(env: WorkosEnv, sessionId: string): Promise<boolean> {
  try {
    const res = await fetch(`${base(env)}/user_management/sessions/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${env.WORKOS_API_KEY!.trim()}` },
      body: JSON.stringify({ session_id: sessionId }),
    });
    return res.ok;
  } catch {
    return false;
  }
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
