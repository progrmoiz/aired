import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Context } from 'hono';
import type { AppBindings } from '../types.js';
import { WEB_SESSION_SECONDS } from './session-lifetime.ts';

export const SESSION_COOKIE_NAME = 'aired_session';
export const OAUTH_STATE_COOKIE_NAME = 'aired_oauth_state';
/** The AuthKit session id, so signing out of aired ends the WorkOS session too. */
export const WORKOS_SESSION_COOKIE_NAME = 'aired_workos_sid';

/**
 * Set the session cookie: Secure, HttpOnly, SameSite=Lax, host-only (no
 * Domain, so page subdomains never see it), Path=/. Remembered sessions
 * last 90 days; a short one is a browser-session cookie with no Max-Age.
 */
export function setSessionCookie(c: Context<AppBindings>, jwt: string, remember = true): void {
  setCookie(c, SESSION_COOKIE_NAME, jwt, {
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    ...(remember ? { maxAge: WEB_SESSION_SECONDS } : {}),
  });
}

/**
 * Clear the session cookie.
 */
export function clearSessionCookie(c: Context<AppBindings>): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
  });
}

/**
 * Read the session cookie value, or null if absent.
 */
export function readSessionCookie(c: Context<AppBindings>): string | null {
  return getCookie(c, SESSION_COOKIE_NAME) ?? null;
}

/**
 * Set the OAuth state cookie (10-minute lifetime).
 */
export function setOAuthStateCookie(c: Context<AppBindings>, state: string): void {
  setCookie(c, OAUTH_STATE_COOKIE_NAME, state, {
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 600,
  });
}

/**
 * Read the OAuth state cookie value, or null if absent.
 */
export function readOAuthStateCookie(c: Context<AppBindings>): string | null {
  return getCookie(c, OAUTH_STATE_COOKIE_NAME) ?? null;
}

/**
 * Clear the OAuth state cookie.
 */
export function clearOAuthStateCookie(c: Context<AppBindings>): void {
  deleteCookie(c, OAUTH_STATE_COOKIE_NAME, {
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
  });
}

/** Lives as long as the aired session it came with, so signing out of that ends the AuthKit session too. */
export function setWorkosSessionCookie(c: Context<AppBindings>, sessionId: string, remember = true): void {
  setCookie(c, WORKOS_SESSION_COOKIE_NAME, sessionId, {
    secure: true,
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    ...(remember ? { maxAge: WEB_SESSION_SECONDS } : {}),
  });
}

export function readWorkosSessionCookie(c: Context<AppBindings>): string | null {
  return getCookie(c, WORKOS_SESSION_COOKIE_NAME) ?? null;
}

export function clearWorkosSessionCookie(c: Context<AppBindings>): void {
  deleteCookie(c, WORKOS_SESSION_COOKIE_NAME, { secure: true, path: '/' });
}
