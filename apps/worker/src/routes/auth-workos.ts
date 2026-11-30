import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppBindings } from '../types.js';
import { kvKeys, generateOpaqueId, hashToHex } from '@aired/core';
import { readOAuthStateCookie, setOAuthStateCookie, setWorkosSessionCookie } from '../lib/cookies.js';
import { fetchUser } from '../lib/github.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import {
  authenticateWithCode,
  authenticateWithMagicAuth,
  authorizeUrl,
  createMagicAuth,
  pkcePair,
  revokeWorkosSession,
  workosEnabled,
  type WorkosAuthResult,
  type WorkosProvider,
} from '../lib/workos.js';
import { NoExistingAccountError, resolveWorkosUser } from '../lib/resolve-user.js';
import { isGithubId } from '../lib/user-link.js';
import { completeSignIn, constantTimeEqual, finishSignIn, isAllowedReturn, type AuthState } from '../lib/sign-in.js';
import { clearIntent, createIntent, readIntent, updateIntent, type SignInIntent } from '../lib/signin-intent.js';
import { purposeFor, signInHeaders, signInPage } from '../lib/sign-in-page.ts';
import { newNonce } from '../lib/access-page.ts';
import { loadUserRecord } from '../lib/user-record.js';
import { retiredBy, sessionsValidSince } from '../lib/revocation.js';
import { takeDurableSlot } from '../lib/durable-limit.ts';
import { durableUsed } from '../lib/access-store.ts';
import { siteOrigin } from '../lib/origin.ts';
import { emailSenderFor } from '../lib/email-sender.ts';
import {
  BAD_CODE_MESSAGE,
  CODE_WRONG_TRIES,
  NEW_CODE_MESSAGE,
  SENT_MESSAGE,
  SIGNIN_LIMITS,
  SLOW_DOWN_MESSAGE,
  cleanEmail,
  cleanSignInCode,
  codesPerDay,
  redactEmails,
  signInCodeEmail,
  signInNetwork,
  signInEmailKey,
} from '../lib/email-signin.ts';

/**
 * Sign-in on aired's own page (lib/sign-in-page.ts), when WORKOS_CLIENT_ID
 * and WORKOS_API_KEY are set. Until then /auth/login sends people to the
 * GitHub sign-in, as before.
 *
 *   GET  /auth/login?return=        the page (or straight on, if already signed in)
 *   GET  /auth/start/:provider      google | github: straight to the provider; authkit: the hosted page (fallback)
 *   GET  /auth/workos/callback      the provider comes back here (state cookie + PKCE)
 *   POST /auth/email/send           { email }: a 6-digit code (WorkOS Magic Auth)
 *   POST /auth/email/verify         { email, code, remember }: { redirect }
 *   POST /auth/cli/continue         { t }: CLI sign-in with the website session already here
 *
 * What the sign-in is for travels in the intent cookie (lib/signin-intent.ts),
 * never in a URL a provider or the person can edit.
 */
const authWorkos = new Hono<AppBindings>();

const PROVIDERS: Record<string, WorkosProvider> = { google: 'GoogleOAuth', github: 'GitHubOAuth', authkit: 'authkit' };

/** The website session (a web token in the cookie), or null. CLI tokens and keys don't count. */
function webUser(c: Context<AppBindings>) {
  const user = c.get('user');
  return user !== null && user !== undefined && c.get('via') === 'cookie' ? user : null;
}

async function cliContinueToken(secret: string, intentId: string, userId: number): Promise<string> {
  return hashToHex(`aired-cli-continue:v1:${secret}:${intentId}:${userId}`);
}

/** Render the sign-in page for this intent (making one when there's none). */
export async function renderSignIn(c: Context<AppBindings>, intent: SignInIntent, opts: { intentId?: string; error?: string | null } = {}): Promise<Response> {
  const intentId = opts.intentId ?? (await createIntent(c, intent));
  if (intentId === null) return c.redirect('/?login_failed=1', 302);
  // The CLI, with a website session already in this browser: one click.
  let signedInAs: { label: string; formToken: string } | null = null;
  const user = webUser(c);
  if (typeof intent.port === 'number' && user !== null) {
    signedInAs = { label: user.email ?? `@${user.login}`, formToken: await cliContinueToken(c.env.SESSION_SECRET, intentId, user.id) };
  }
  const nonce = newNonce();
  const body = signInPage({
    purpose: purposeFor(intent),
    workos: workosEnabled(c.env),
    returnPath: intent.return ?? '/dashboard',
    error: opts.error ?? null,
    nonce,
    signedInAs,
  });
  // c.body keeps the cookies set on c (the intent) alongside these headers.
  return c.body(body, 200, Object.fromEntries(signInHeaders(nonce)));
}

// GET /auth/login?return=&error= — the one sign-in entry point.
const loginRateLimit = rateLimit(TIERS.signin_start);
authWorkos.get('/login', (c, next) => (workosEnabled(c.env) ? loginRateLimit(c, next) : next()), async (c) => {
  const returnParam = c.req.query('return');
  const returnPath = returnParam !== undefined && isAllowedReturn(returnParam) ? returnParam : '/dashboard';
  if (!workosEnabled(c.env)) {
    return c.redirect(`/auth/github?return=${encodeURIComponent(returnPath)}`, 302);
  }
  const error = c.req.query('error') ?? null;
  // Back from a failed attempt: keep what the sign-in was for (the CLI's port included).
  const existing = returnParam === undefined ? await readIntent(c) : null;
  if (existing !== null) return renderSignIn(c, existing.intent, { intentId: existing.id, error });
  // Already signed in on this browser: no second sign-in.
  if (error === null && webUser(c) !== null) return c.redirect(returnPath, 302);
  return renderSignIn(c, { return: returnPath }, { error });
});

/** Back to the page with a note. The intent cookie keeps what the sign-in was for. */
const failed = (c: Context<AppBindings>, why = '1') => c.redirect(`/auth/login?error=${encodeURIComponent(why)}`, 302);

// GET /auth/start/:provider — Google or GitHub straight away, or AuthKit's page.
authWorkos.get('/start/:provider', rateLimit(TIERS.signin_start), async (c) => {
  if (!workosEnabled(c.env)) return c.redirect('/auth/login', 302);
  const provider = PROVIDERS[c.req.param('provider') ?? ''];
  if (provider === undefined) return c.redirect('/auth/login', 302);
  const found = await readIntent(c);
  const intent: AuthState = { ...(found?.intent ?? { return: '/dashboard' }), remember: c.req.query('remember') !== '0' };
  const state = generateOpaqueId();
  const { verifier, challenge } = await pkcePair();
  try {
    await c.env.PAGES_KV.put(
      kvKeys.authState(state),
      JSON.stringify({ ...intent, provider: 'workos', method: provider, verifier, intentId: found?.id ?? null }),
      { expirationTtl: 600 },
    );
  } catch (err) {
    console.error('Failed to write auth_state KV:', err);
    return failed(c);
  }
  setOAuthStateCookie(c, state);
  return c.redirect(authorizeUrl(c.env, state, provider, challenge), 302);
});

/** For CLI versions that still call it: the CLI's port flow with WorkOS on (routes/auth.ts). */
export async function startWorkosSignIn(c: Context<AppBindings>, authState: AuthState): Promise<Response> {
  return renderSignIn(c, authState);
}

/** The aired account behind a WorkOS sign-in. Throws NoExistingAccountError (GitHub id unreadable, no account) or on failure. */
async function accountFor(c: Context<AppBindings>, result: WorkosAuthResult) {
  // A GitHub sign-in tells us the GitHub id (through the provider token),
  // which is how GitHub-era accounts are keyed. Without it a GitHub-era
  // account could be missed and a new one made in its place, so when the id
  // can't be read, the sign-in may only reach an account that already exists
  // (this WorkOS identity, or a verified email); it never makes a new one.
  let githubId: number | null = null;
  let githubUnreadable = false;
  if (result.authenticationMethod === 'GitHubOAuth') {
    if (!result.providerAccessToken) {
      console.warn('WorkOS returned no GitHub token: turn on returning OAuth tokens for the GitHub connection');
      githubUnreadable = true;
    } else {
      try {
        const gh = await fetchUser(result.providerAccessToken);
        if (!isGithubId(gh.id)) throw new Error('GitHub returned no user id');
        githubId = gh.id;
      } catch (err) {
        console.error('GitHub lookup through WorkOS tokens failed:', err);
        githubUnreadable = true;
      }
    }
  }
  return resolveWorkosUser(c.env, {
    workosUserId: result.userId,
    email: result.email,
    emailVerified: result.emailVerified,
    firstName: result.firstName,
    lastName: result.lastName,
    githubId,
    requireExisting: githubUnreadable,
  });
}

// GET /auth/workos/callback — the provider (through WorkOS) sends the person back here with a code.
authWorkos.get('/workos/callback', rateLimit(TIERS.oauth_init), async (c) => {
  if (!workosEnabled(c.env)) return c.redirect('/?login_failed=1', 302);
  const error = c.req.query('error');
  if (error === 'access_denied') return failed(c, 'cancelled');
  if (error) return failed(c);

  const urlState = c.req.query('state');
  const cookieState = readOAuthStateCookie(c);
  if (!urlState || !cookieState || !constantTimeEqual(urlState, cookieState)) return failed(c, 'state');

  const raw = await c.env.PAGES_KV.get(kvKeys.authState(urlState));
  if (raw === null) return failed(c, 'expired');
  await c.env.PAGES_KV.delete(kvKeys.authState(urlState)).catch(() => {});
  let authState: AuthState & { provider?: string; method?: string; verifier?: string; intentId?: string | null };
  try {
    authState = JSON.parse(raw) as typeof authState;
  } catch {
    return failed(c);
  }
  // A state minted for the GitHub flow can't finish here.
  if (authState.provider !== 'workos') return failed(c, 'state');

  const code = c.req.query('code');
  if (!code) return failed(c);

  const auth = await authenticateWithCode(c.env, code, typeof authState.verifier === 'string' ? authState.verifier : undefined);
  if (!auth.ok) return failed(c, auth.reason === 'unavailable' ? 'workos_unavailable' : '1');

  let user;
  try {
    user = await accountFor(c, auth.result);
  } catch (err) {
    if (err instanceof NoExistingAccountError) return failed(c, 'github_unavailable');
    console.error({ event: 'signin_resolve_user_failed', via: 'provider', error: errText(err) });
    return failed(c);
  }
  const intent: AuthState = { port: authState.port, client_state: authState.client_state, return: authState.return, remember: authState.remember };
  // Only AuthKit's hosted page keeps a WorkOS session that could sign the
  // next visitor straight back in; remember it so signing out ends it too.
  // CLI sign-ins included, since they now sign the browser in as well.
  if (authState.method === 'authkit' && auth.result.sessionId) {
    if (intent.remember === false) {
      // A shared computer: end the AuthKit session now, so closing the browser really signs out.
      const sid = auth.result.sessionId;
      c.executionCtx.waitUntil(revokeWorkosSession(c.env, sid).then((ok) => { if (!ok) console.warn('WorkOS session revoke failed'); }));
    } else {
      setWorkosSessionCookie(c, auth.result.sessionId);
    }
  }
  await clearIntent(c, authState.intentId);
  return finishSignIn(c, user, intent);
});

/**
 * The email steps take JSON from aired's own page only: the custom header
 * and JSON body need a CORS preflight that only aired passes, and a request
 * that says it's from another site is refused outright.
 */
function sameSiteJson(c: Context<AppBindings>): Response | null {
  const origin = c.req.header('Origin');
  const site = c.req.header('Sec-Fetch-Site');
  const ok =
    (c.req.header('Content-Type') ?? '').toLowerCase().startsWith('application/json') &&
    c.req.header('X-Aired-Request') === '1' &&
    (origin === undefined || origin === siteOrigin(c.env)) &&
    (site === undefined || site === 'same-origin');
  return ok ? null : c.json({ error: 'Sign in from the aired sign-in page.' }, 403);
}

async function jsonObject(c: Context<AppBindings>): Promise<Record<string, unknown> | null> {
  try {
    const text = await c.req.text();
    if (text.length > 2048) return null;
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The requester's network (IPv4 address, IPv6 /48), hashed: only ever a rate-limit key. */
async function networkKey(c: Context<AppBindings>): Promise<string> {
  return hashToHex(signInNetwork(c.req.header('CF-Connecting-IP') ?? 'unknown'), 16);
}

/** Count against each bucket; false when any is used up. Throws on a D1 error. */
async function underLimits(db: D1Database, buckets: Array<[string, { limit: number; windowSeconds: number }]>, now: number): Promise<boolean> {
  for (const [bucket, limit] of buckets) {
    if (!(await takeDurableSlot(db, bucket, limit, now))) return false;
  }
  return true;
}

const errText = (err: unknown) => redactEmails(err instanceof Error ? `${err.name}: ${err.message}` : String(err));

// POST /auth/email/send — ask for a code. The same answer for every address.
// The code is tied to this browser: its intent records the address, and
// only this browser can enter the code (/auth/email/verify).
authWorkos.post('/email/send', async (c) => {
  if (!workosEnabled(c.env)) return c.json({ error: 'Not found' }, 404);
  const refused = sameSiteJson(c);
  if (refused) return refused;
  const body = await jsonObject(c);
  const email = cleanEmail(body?.email);
  if (email === null) return c.json({ error: 'Enter your email address.' }, 400);

  const now = Date.now();
  const key = await signInEmailKey(c.env.SESSION_SECRET, email);
  try {
    // Network first, so a network that's used up can't spend an address's
    // allowance. The per-address limit is per network too: a stranger can't
    // use up what the address's owner gets elsewhere.
    const net = await networkKey(c);
    const ok = await underLimits(c.env.DB, [
      [`si:sn:${net}`, SIGNIN_LIMITS.sendNet],
      [`si:se:${key}:${net}`, SIGNIN_LIMITS.sendEmail],
    ], now);
    if (!ok) return c.json({ error: SLOW_DOWN_MESSAGE }, 429);
  } catch (err) {
    console.error({ event: 'signin_send_limit_failed', error: errText(err) });
    return c.json({ error: 'Codes can’t be sent right now. Try again in a minute.' }, 503);
  }

  // This browser holds the code from now on, with a fresh count of wrong answers.
  const found = await readIntent(c);
  const intent: SignInIntent = { ...(found?.intent ?? { return: '/dashboard' }), pending: { key, wrong: 0 } };
  const stored = found !== null ? await updateIntent(c, found.id, intent) : (await createIntent(c, intent)) !== null;
  if (!stored) return c.json({ error: 'Codes can’t be sent right now. Try again in a minute.' }, 503);

  // WorkOS is asked after the answer, so the time taken says nothing either.
  c.executionCtx.waitUntil(sendCode(c, email, now).catch((err) => console.error({ event: 'signin_code_send_failed', error: errText(err) })));
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, message: SENT_MESSAGE });
});

async function sendCode(c: Context<AppBindings>, email: string, now: number): Promise<void> {
  // The whole service's daily cap: past it the answer was the same, but no email goes out.
  const global = { ...SIGNIN_LIMITS.sendGlobal, limit: codesPerDay(c.env.SIGNIN_CODES_PER_DAY) };
  if (!(await takeDurableSlot(c.env.DB, 'si:global', global, now))) {
    console.error({ event: 'signin_code_global_cap', limit: global.limit });
    return;
  }
  const made = await createMagicAuth(c.env, email);
  if (!made.ok) {
    console.warn({ event: 'signin_code_not_created', reason: made.reason });
    return;
  }
  if (c.env.MAGIC_AUTH_EMAIL !== 'aired') return; // WorkOS emails it.
  const sender = emailSenderFor(c.env);
  if (sender === null || made.code === null) {
    console.error({ event: 'signin_email_not_configured' });
    return;
  }
  await sender.send(signInCodeEmail({ to: email, code: made.code, origin: siteOrigin(c.env) }));
}

// POST /auth/email/verify — a right code signs in (or up), then { redirect }.
authWorkos.post('/email/verify', async (c) => {
  if (!workosEnabled(c.env)) return c.json({ error: 'Not found' }, 404);
  const refused = sameSiteJson(c);
  if (refused) return refused;
  const body = await jsonObject(c);
  const email = cleanEmail(body?.email);
  const code = cleanSignInCode(body?.code);
  if (email === null || code === null) return c.json({ error: BAD_CODE_MESSAGE }, 400);

  const now = Date.now();
  const key = await signInEmailKey(c.env.SESSION_SECRET, email);
  const net = await networkKey(c);
  const wrongNet = `si:wn:${key}:${net}`;
  const wrongDay = `si:wd:${key}`;
  try {
    // A flood guard on every try from this network.
    if (!(await takeDurableSlot(c.env.DB, `si:vn:${net}`, SIGNIN_LIMITS.verifyNet, now))) return c.json({ error: SLOW_DOWN_MESSAGE }, 429);
  } catch (err) {
    console.error({ event: 'signin_verify_limit_failed', error: errText(err) });
    return c.json({ error: 'Codes can’t be checked right now. Try again in a minute.' }, 503);
  }

  // Only the browser that asked for the code can enter it.
  const found = await readIntent(c);
  const pending = found?.intent.pending;
  if (found === null || pending === undefined || pending.key !== key) return c.json({ error: BAD_CODE_MESSAGE }, 400);
  if (pending.wrong >= CODE_WRONG_TRIES) return c.json({ error: NEW_CODE_MESSAGE }, 400);
  try {
    // Wrong answers only: per address from this network, and per address overall.
    if ((await durableUsed(c.env.DB, wrongNet, now)) >= SIGNIN_LIMITS.wrongNet.limit || (await durableUsed(c.env.DB, wrongDay, now)) >= SIGNIN_LIMITS.wrongDay.limit) {
      return c.json({ error: SLOW_DOWN_MESSAGE }, 429);
    }
  } catch (err) {
    console.error({ event: 'signin_verify_limit_failed', error: errText(err) });
    return c.json({ error: 'Codes can’t be checked right now. Try again in a minute.' }, 503);
  }

  const auth = await authenticateWithMagicAuth(c.env, email, code, {
    ip: c.req.header('CF-Connecting-IP') ?? null,
    userAgent: c.req.header('User-Agent') ?? null,
  });
  if (!auth.ok) {
    if (auth.reason === 'unavailable') return c.json({ error: 'Sign-in is having trouble right now. Try again in a minute.' }, 503);
    await updateIntent(c, found.id, { ...found.intent, pending: { key, wrong: pending.wrong + 1 } });
    try {
      await takeDurableSlot(c.env.DB, wrongNet, SIGNIN_LIMITS.wrongNet, now);
      await takeDurableSlot(c.env.DB, wrongDay, SIGNIN_LIMITS.wrongDay, now);
    } catch (err) {
      console.error({ event: 'signin_wrong_count_failed', error: errText(err) });
    }
    return c.json({ error: pending.wrong + 1 >= CODE_WRONG_TRIES ? NEW_CODE_MESSAGE : BAD_CODE_MESSAGE }, 400);
  }

  let user;
  try {
    user = await accountFor(c, auth.result);
  } catch (err) {
    console.error({ event: 'signin_resolve_user_failed', via: 'email', error: errText(err) });
    return c.json({ error: 'Something went wrong signing in. Try again.' }, 500);
  }
  const { pending: _used, ...rest } = found.intent;
  const intent: AuthState = { ...rest, remember: body?.remember !== false };
  const done = await completeSignIn(c, user, intent);
  if (!done.ok) return c.json({ error: 'Something went wrong signing in. Try again.' }, 500);
  await clearIntent(c, found.id);
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, redirect: done.location });
});

// POST /auth/cli/continue { t } — "Continue as …": the CLI gets a token for
// the account already signed in on this browser, then { redirect } to its
// localhost port. JSON with X-Aired-Request from aired's own page only, and
// a token tied to this browser's intent and this account.
const EXPIRED = 'This sign-in expired. Run aired login again.';
authWorkos.post('/cli/continue', rateLimit(TIERS.signin_start), async (c) => {
  const refused = sameSiteJson(c);
  if (refused) return refused;
  const user = webUser(c);
  const found = await readIntent(c);
  if (user === null || found === null || typeof found.intent.port !== 'number') return c.json({ error: EXPIRED }, 400);
  const body = await jsonObject(c);
  const given = typeof body?.t === 'string' ? body.t : '';
  const want = await cliContinueToken(c.env.SESSION_SECRET, found.id, user.id);
  if (!constantTimeEqual(given, want)) return c.json({ error: EXPIRED }, 400);
  const record = await loadUserRecord(c.env.PAGES_KV, user.id);
  if (record === null) return c.json({ error: EXPIRED }, 400);
  // The token keeps the website session's sign-in time, and a session just
  // signed out everywhere (read fresh, not the edge cache) mints nothing.
  const authTime = c.get('authTime');
  if (typeof authTime !== 'number' || retiredBy(await sessionsValidSince(c.env.PAGES_KV, user.id, { fresh: true }), authTime)) {
    return c.json({ error: EXPIRED }, 400);
  }
  const done = await completeSignIn(c, record, found.intent, { keepWebSession: true, authTime });
  if (!done.ok) return c.json({ error: 'Something went wrong signing in. Try again.' }, 500);
  await clearIntent(c, found.id);
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, redirect: done.location });
});

export { authWorkos };
