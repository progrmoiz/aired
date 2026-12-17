import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppBindings } from '../types.js';
import { kvKeys, generateOpaqueId, hashToHex } from '@aired/core';
import { readOAuthStateCookie, setOAuthStateCookie, setWorkosSessionCookie } from '../lib/cookies.js';
import { fetchUser } from '../lib/github.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { authenticateWithCode, authorizeUrl, pkcePair, revokeWorkosSession, workosEnabled, type WorkosAuthResult } from '../lib/workos.js';
import { NoExistingAccountError, resolveWorkosUser } from '../lib/resolve-user.js';
import { isGithubId } from '../lib/user-link.js';
import { completeSignIn, constantTimeEqual, finishSignIn, isAllowedReturn, type AuthState } from '../lib/sign-in.js';
import { clearIntent, createIntent, readIntent, type SignInIntent } from '../lib/signin-intent.js';
import { purposeFor, signInHeaders, signInPage } from '../lib/sign-in-page.ts';
import { newNonce } from '../lib/access-page.ts';
import { loadUserRecord } from '../lib/user-record.js';
import { retiredBy, sessionsValidSince } from '../lib/revocation.js';
import { siteOrigin } from '../lib/origin.ts';
import { refTag } from '../lib/ref-tag.ts';
import { signupVia, type SignupVia } from '../lib/signup-via.ts';

/**
 * Sign-in through WorkOS AuthKit's hosted page, when WORKOS_CLIENT_ID and
 * WORKOS_API_KEY are set. Until then /auth/login sends people to the GitHub
 * sign-in, as before.
 *
 *   GET  /auth/login?return=        aired's short page before AuthKit (lib/sign-in-page.ts),
 *                                   or straight on if already signed in
 *   GET  /auth/start                to AuthKit (state cookie + PKCE); ?remember=0 for a short session
 *   GET  /auth/workos/callback      AuthKit comes back here
 *   POST /auth/cli/continue         { t }: CLI sign-in with the website session already here
 *
 * What the sign-in is for travels in the intent cookie (lib/signin-intent.ts),
 * never in a URL AuthKit or the person can edit.
 */
const authWorkos = new Hono<AppBindings>();

/** The website session (a web token in the cookie), or null. CLI tokens and keys don't count. */
function webUser(c: Context<AppBindings>) {
  const user = c.get('user');
  return user !== null && user !== undefined && c.get('via') === 'cookie' ? user : null;
}

async function cliContinueToken(secret: string, intentId: string, userId: number): Promise<string> {
  return hashToHex(`aired-cli-continue:v1:${secret}:${intentId}:${userId}`);
}

/**
 * The Sign in link's token for a CLI sign-in. Another site can open
 * /auth/cli?port=… and then /auth/start in your browser, and AuthKit may
 * sign you in silently; without this, that would hand a CLI code to the
 * port it chose without you ever seeing aired's page. Only the page this
 * browser was shown carries it.
 */
async function startToken(secret: string, intentId: string): Promise<string> {
  return hashToHex(`aired-signin-start:v1:${secret}:${intentId}`);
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
  const startHref = typeof intent.port === 'number' ? `/auth/start?t=${await startToken(c.env.SESSION_SECRET, intentId)}` : '/auth/start';
  const body = signInPage({
    purpose: purposeFor(intent),
    startHref,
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
  // Back from a failed attempt (only then): keep what the sign-in was for, the CLI's port included.
  const existing = error !== null ? await readIntent(c) : null;
  if (existing !== null) return renderSignIn(c, existing.intent, { intentId: existing.id, error });
  // Already signed in on this browser: no second sign-in.
  if (error === null && webUser(c) !== null) return c.redirect(returnPath, 302);
  const ref = refTag(c.req.query('ref'));
  return renderSignIn(c, { return: returnPath, ...(ref !== null ? { ref } : {}) }, { error });
});

/** Back to the page with a note. The intent cookie keeps what the sign-in was for. */
const failed = (c: Context<AppBindings>, why = '1') => c.redirect(`/auth/login?error=${encodeURIComponent(why)}`, 302);

// GET /auth/start — to AuthKit's hosted page, remembering what the sign-in is for.
authWorkos.get('/start', rateLimit(TIERS.signin_start), async (c) => {
  if (!workosEnabled(c.env)) return c.redirect('/auth/login', 302);
  const found = await readIntent(c);
  // A CLI sign-in only from aired's own page for it (startToken).
  if (found !== null && typeof found.intent.port === 'number') {
    const given = c.req.query('t') ?? '';
    if (!constantTimeEqual(given, await startToken(c.env.SESSION_SECRET, found.id))) return failed(c, 'state');
  }
  const intent: AuthState = { ...(found?.intent ?? { return: '/dashboard' }), remember: c.req.query('remember') !== '0' };
  const state = generateOpaqueId();
  const { verifier, challenge } = await pkcePair();
  try {
    await c.env.PAGES_KV.put(
      kvKeys.authState(state),
      JSON.stringify({ ...intent, provider: 'workos', verifier, intentId: found?.id ?? null }),
      { expirationTtl: 600 },
    );
  } catch (err) {
    console.error('Failed to write auth_state KV:', err);
    return failed(c);
  }
  setOAuthStateCookie(c, state);
  return c.redirect(authorizeUrl(c.env, state, challenge), 302);
});

/** For CLI versions that still call it: the CLI's port flow with WorkOS on (routes/auth.ts). */
export async function startWorkosSignIn(c: Context<AppBindings>, authState: AuthState): Promise<Response> {
  return renderSignIn(c, authState);
}

/** The aired account behind a WorkOS sign-in. Throws NoExistingAccountError (GitHub id unreadable, no account) or on failure. */
async function accountFor(c: Context<AppBindings>, result: WorkosAuthResult, signupRef: string | null, via: SignupVia) {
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
    authenticationMethod: result.authenticationMethod,
    email: result.email,
    emailVerified: result.emailVerified,
    firstName: result.firstName,
    lastName: result.lastName,
    githubId,
    requireExisting: githubUnreadable,
    signupRef,
    signupVia: via,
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
  let authState: AuthState & { provider?: string; verifier?: string; intentId?: string | null };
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
    user = await accountFor(c, auth.result, refTag(authState.ref), signupVia(authState));
  } catch (err) {
    if (err instanceof NoExistingAccountError) return failed(c, 'github_unavailable');
    console.error('Failed to resolve WorkOS user:', err instanceof Error ? err.message : String(err));
    return failed(c);
  }
  const intent: AuthState = { port: authState.port, client_state: authState.client_state, return: authState.return, remember: authState.remember };
  // AuthKit keeps its own session, which would sign the next visitor
  // straight back in; remember its id so signing out of aired ends it too.
  // CLI sign-ins included, since they sign the browser in as well.
  if (auth.result.sessionId) {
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
 * "Continue as" takes JSON from aired's own page only: the custom header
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
