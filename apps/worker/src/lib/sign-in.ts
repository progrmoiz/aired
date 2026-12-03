import type { Context } from 'hono';
import type { AppBindings } from '../types.js';
import { kvKeys, generateOpaqueId, CLI_SESSION_MAX_AGE_SECONDS } from '@aired/core';
import { signSession } from './jwt.js';
import { setSessionCookie, clearOAuthStateCookie } from './cookies.js';
import { isAllowedReturn } from './return-path.js';
import { SHORT_WEB_SESSION_SECONDS, WEB_SESSION_SECONDS } from './session-lifetime.ts';

export { isAllowedReturn };

/**
 * The end of every sign-in (GitHub, WorkOS AuthKit, the CLI's Continue as): mint the
 * session and hand it to the browser (cookie, then the return path) or to
 * the CLI (one-time code on its localhost port).
 */

/** Constant-time string comparison to prevent timing attacks. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * What a sign-in was started for. `remember` false: a short session for a
 * shared computer (lib/session-lifetime.ts); missing means remembered. `ref`:
 * the link tag it came with (lib/ref-tag.ts), kept only if it makes an account.
 */
export type AuthState = { port?: number; client_state?: string; return?: string; remember?: boolean; ref?: string };

export type SignedInAccount = { id: number; login: string; email: string | null; name: string | null };

/**
 * Mint what a finished sign-in hands out and say where the browser goes.
 *
 * Website sign-ins get the session cookie. CLI sign-ins (a port) get a
 * one-time code on localhost for a 365-day CLI token; the browser that just
 * signed in also gets the website cookie (unless `keepWebSession`, when it
 * already has one), so the dashboard and connecting an AI app afterwards
 * need no second sign-in.
 */
export async function completeSignIn(
  c: Context<AppBindings>,
  user: SignedInAccount,
  authState: AuthState,
  opts: {
    keepWebSession?: boolean;
    /**
     * When the person actually signed in, if not just now: "Continue as"
     * mints a CLI token from an existing website session, and the token
     * keeps that session's sign-in time so sign-out-everywhere retires it.
     */
    authTime?: number;
    /** The WorkOS organization, for a sign-in through a workspace's SSO. */
    sso?: string;
  } = {},
): Promise<{ ok: true; location: string } | { ok: false }> {
  const isCliFlow = typeof authState.port === 'number';
  const remember = authState.remember !== false;
  const claims = { sub: user.id, login: user.login, email: user.email, name: user.name };

  let webJwt: string | null = null;
  try {
    if (!opts.keepWebSession) {
      webJwt = await signSession(claims, c.env.SESSION_SECRET, remember ? WEB_SESSION_SECONDS : SHORT_WEB_SESSION_SECONDS, { kind: 'web', remember, ...(opts.sso ? { sso: opts.sso } : {}) });
    }
  } catch (err) {
    console.error('Failed to mint JWT:', err);
    return { ok: false };
  }

  clearOAuthStateCookie(c);

  if (isCliFlow) {
    let cliJwt: string;
    try {
      cliJwt = await signSession(claims, c.env.SESSION_SECRET, CLI_SESSION_MAX_AGE_SECONDS, {
        kind: 'cli',
        ...(typeof opts.authTime === 'number' ? { authTime: opts.authTime } : {}),
        ...(opts.sso ? { sso: opts.sso } : {}),
      });
    } catch (err) {
      console.error('Failed to mint CLI JWT:', err);
      return { ok: false };
    }
    const cliCode = generateOpaqueId();
    const clientState = authState.client_state ?? '';
    try {
      await c.env.PAGES_KV.put(kvKeys.cliCode(cliCode), JSON.stringify({ jwt: cliJwt, client_state: clientState }), { expirationTtl: 60 });
    } catch (err) {
      console.error('Failed to write cli_code KV:', err);
      return { ok: false };
    }
    if (webJwt !== null) setSessionCookie(c, webJwt, remember);
    return { ok: true, location: `http://localhost:${authState.port}/?code=${encodeURIComponent(cliCode)}&state=${encodeURIComponent(clientState)}` };
  }

  if (webJwt !== null) setSessionCookie(c, webJwt, remember);
  const returnPath = isAllowedReturn(authState.return ?? '') ? (authState.return ?? '/dashboard') : '/dashboard';
  return { ok: true, location: returnPath };
}

/** completeSignIn as a redirect: the browser goes on, or back to the home page's failure note. */
export async function finishSignIn(c: Context<AppBindings>, user: SignedInAccount, authState: AuthState): Promise<Response> {
  const done = await completeSignIn(c, user, authState);
  return c.redirect(done.ok ? done.location : '/?login_failed=1', 302);
}
