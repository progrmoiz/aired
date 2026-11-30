import type { Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { generateOpaqueId, isValidUUID } from '@aired/core';
import type { AppBindings } from '../types.js';
import type { AuthState } from './sign-in.js';
import { isAllowedReturn } from './return-path.js';

/**
 * What a sign-in on aired's own page is for (a return path, or the CLI's
 * port and state), kept between the page and whichever way the person picks:
 * KV `signin:<id>` for 15 minutes, its id in an HttpOnly cookie scoped to
 * /auth. Nothing about where to go afterwards travels in a URL the provider
 * or the person can edit, and the return path is checked again on use.
 */

export const SIGNIN_COOKIE = 'aired_signin';
const TTL_SECONDS = 15 * 60;
const key = (id: string) => `signin:${id}`;
const COOKIE_OPTS = { secure: true, httpOnly: true, sameSite: 'Lax' as const, path: '/auth' };

/**
 * `pending`: the email code this browser asked for. Only this browser can
 * enter it (routes/auth-workos.ts /auth/email/verify), and `wrong` counts
 * its wrong answers; sending a new code starts again.
 */
export type PendingCode = { key: string; wrong: number };
export type SignInIntent = AuthState & { pending?: PendingCode };

/** Only the fields a sign-in may carry, each checked. */
export function cleanIntent(raw: unknown): SignInIntent | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: SignInIntent = {};
  if (r.port !== undefined) {
    if (typeof r.port !== 'number' || !Number.isInteger(r.port) || r.port < 1024 || r.port > 65535) return null;
    out.port = r.port;
    out.client_state = typeof r.client_state === 'string' ? r.client_state.slice(0, 256) : '';
  } else {
    out.return = typeof r.return === 'string' && isAllowedReturn(r.return) ? r.return : '/dashboard';
  }
  const p = r.pending as Record<string, unknown> | undefined;
  if (p && typeof p === 'object' && typeof p.key === 'string' && /^[0-9a-f]{32}$/.test(p.key) && Number.isInteger(p.wrong) && (p.wrong as number) >= 0) {
    out.pending = { key: p.key, wrong: p.wrong as number };
  }
  return out;
}

/** Rewrite this browser's intent (same id, fresh 15 minutes). False if KV couldn't be written. */
export async function updateIntent(c: Context<AppBindings>, id: string, intent: SignInIntent): Promise<boolean> {
  try {
    await c.env.PAGES_KV.put(key(id), JSON.stringify(cleanIntent(intent) ?? { return: '/dashboard' }), { expirationTtl: TTL_SECONDS });
  } catch (err) {
    console.error('Failed to update sign-in intent:', err);
    return false;
  }
  setCookie(c, SIGNIN_COOKIE, id, { ...COOKIE_OPTS, maxAge: TTL_SECONDS });
  return true;
}

export async function createIntent(c: Context<AppBindings>, intent: SignInIntent): Promise<string | null> {
  const id = generateOpaqueId();
  try {
    await c.env.PAGES_KV.put(key(id), JSON.stringify(cleanIntent(intent) ?? { return: '/dashboard' }), { expirationTtl: TTL_SECONDS });
  } catch (err) {
    console.error('Failed to write sign-in intent:', err);
    return null;
  }
  setCookie(c, SIGNIN_COOKIE, id, { ...COOKIE_OPTS, maxAge: TTL_SECONDS });
  return id;
}

/** The intent this browser started, or null (no cookie, expired, or not one). */
export async function readIntent(c: Context<AppBindings>): Promise<{ id: string; intent: SignInIntent } | null> {
  const id = getCookie(c, SIGNIN_COOKIE);
  if (!id || !isValidUUID(id)) return null;
  const raw = await c.env.PAGES_KV.get(key(id));
  if (raw === null) return null;
  try {
    const intent = cleanIntent(JSON.parse(raw));
    return intent === null ? null : { id, intent };
  } catch {
    return null;
  }
}

/** Used up: a finished sign-in can't be replayed into another CLI port. */
export async function clearIntent(c: Context<AppBindings>, id: string | null | undefined): Promise<void> {
  if (id) await c.env.PAGES_KV.delete(key(id)).catch(() => {});
  deleteCookie(c, SIGNIN_COOKIE, COOKIE_OPTS);
}
