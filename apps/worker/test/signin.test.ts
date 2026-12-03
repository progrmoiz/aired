import "./helpers/worker-loader.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeD1 } from "./helpers/d1.ts";

/**
 * aired's own sign-in page and its flows (routes/auth-workos.ts), run
 * through the real routes and auth middleware with WorkOS (and GitHub)
 * answered by a stand-in for fetch.
 */
const { Hono } = await import("hono");
const { authMiddleware } = await import("../src/middleware/auth.ts");
const { requireCsrfHeader } = await import("../src/middleware/csrf.ts");
const { authWorkos } = await import("../src/routes/auth-workos.ts");
const { auth } = await import("../src/routes/auth.ts");
const { signSession, verifySession, shouldReissue } = await import("../src/lib/jwt.ts");
const { WEB_SESSION_SECONDS, SHORT_WEB_SESSION_SECONDS } = await import("../src/lib/session-lifetime.ts");
const { cleanIntent } = await import("../src/lib/signin-intent.ts");
const { purposeFor, signInPage, COPY, WORKOS_NOTE } = await import("../src/lib/sign-in-page.ts");

const SECRET = "test-secret-for-signin-0123456789abcdef";
const ORIGIN = "https://aired.sh";

function kv() {
  const m = new Map<string, string>();
  return {
    m,
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
  } as unknown as KVNamespace & { m: Map<string, string> };
}

type WorkosCall = { path: string; body: Record<string, unknown>; headers: Headers };

/** A WorkOS (and GitHub) stand-in. `users` maps an email to its WorkOS user id; codes are per email. */
function fakeWorkos() {
  const calls: WorkosCall[] = [];
  const codes = new Map<string, string>();
  const state = { down: false, hang: false, revokeFails: false, nextCodeUser: { id: "user_google", email: "kim@example.com", method: "GoogleOAuth", token: null as string | null } };
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "api.github.com") {
      return Response.json(url.pathname === "/user" ? { id: 777, login: "kimgh", name: "Kim", email: null } : []);
    }
    if (url.hostname !== "api.workos.com") return real(input, init);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ path: url.pathname, body, headers: new Headers(init?.headers) });
    if (state.hang) return new Promise<Response>(() => {});
    if (state.down) return new Response("down", { status: 503 });
    if (url.pathname === "/user_management/sessions/revoke") {
      return state.revokeFails ? new Response("no", { status: 500 }) : new Response(null, { status: 204 });
    }
    if (url.pathname === "/user_management/magic_auth") {
      const code = String(100000 + calls.length).slice(0, 6);
      codes.set(String(body.email), code);
      return Response.json({ object: "magic_auth", id: "magic_auth_1", email: body.email, code });
    }
    if (url.pathname === "/user_management/authenticate") {
      if (body.grant_type === "urn:workos:oauth:grant-type:magic-auth:code") {
        if (codes.get(String(body.email)) !== body.code) return Response.json({ code: "invalid_one_time_code" }, { status: 400 });
        return Response.json({ user: { id: `user_${String(body.email).split("@")[0]}`, email: body.email, email_verified: true }, authentication_method: "MagicAuth", access_token: "a.b.c" });
      }
      if (body.grant_type === "authorization_code") {
        if (body.code !== "good-code") return Response.json({ error: "invalid_grant" }, { status: 400 });
        const u = state.nextCodeUser;
        return Response.json({
          user: { id: u.id, email: u.email, email_verified: true, first_name: "Kim" },
          authentication_method: u.method,
          ...(u.token ? { oauth_tokens: { access_token: u.token } } : {}),
          access_token: "a.b.c",
        });
      }
    }
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  return { calls, codes, state, restore: () => { globalThis.fetch = real; } };
}

function setup(envExtra: Record<string, unknown> = {}) {
  const d1 = fakeD1();
  const env = {
    DB: d1.db,
    PAGES_KV: kv(),
    SESSION_SECRET: SECRET,
    SESSION_VALID_SINCE: "1970-01-01T00:00:00Z",
    SITE_ORIGIN: ORIGIN,
    WORKOS_CLIENT_ID: "client_test",
    WORKOS_API_KEY: "sk_test_secret",
    ...envExtra,
  } as Record<string, unknown> & { PAGES_KV: KVNamespace & { m: Map<string, string> }; DB: D1Database };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const app = new Hono();
  app.use("*", async (c, next) => { (c.set as (k: string, v: unknown) => void)("requestId", "test"); await next(); });
  app.use("*", authMiddleware as never);
  // As index.ts mounts it (middleware/api-contract.ts): signed-in browser writes under /auth need the header.
  app.use("/auth/*", requireCsrfHeader as never);
  app.route("/auth", authWorkos as never);
  app.route("/auth", auth as never);
  /** A browser: its own cookie jar, the same server. */
  const browser = () => {
  const jar = new Map<string, string>();
  const keep = (res: Response) => {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";");
      const [name, ...rest] = pair!.split("=");
      const value = rest.join("=");
      if (/Max-Age=0/i.test(sc) || value === "") jar.delete(name!);
      else jar.set(name!, value);
    }
    return res;
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const get = async (path: string, headers: Record<string, string> = {}) =>
    keep(await app.request(path, { headers: { Cookie: cookieHeader(), ...headers } }, env as never, ctx));
  const postJson = async (path: string, body: unknown, headers: Record<string, string> = {}) =>
    keep(await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Aired-Request": "1", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "CF-Connecting-IP": "203.0.113.9", Cookie: cookieHeader(), ...headers },
      body: JSON.stringify(body),
    }, env as never, ctx));
  const postForm = async (path: string, form: Record<string, string>) =>
    keep(await app.request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader() }, body: new URLSearchParams(form).toString() }, env as never, ctx));
  return { jar, get, postJson, postForm };
  };
  const settle = async () => { await Promise.all(pending.splice(0)); };
  const first = browser();
  return { env, app, ...first, browser, settle, d1 };
}

const sha256b64url = async (s: string) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))).toString("base64url");

/** Page → AuthKit → back with a code. Returns the callback's response. */
async function authkitSignIn(s: ReturnType<typeof setup>, startQuery = "", link = "/auth/start") {
  const q = startQuery.replace(/^\?/, "");
  const start = await s.get(q ? `${link}${link.includes("?") ? "&" : "?"}${q}` : link);
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get("Location")!);
  return s.get(`/auth/workos/callback?code=good-code&state=${to.searchParams.get("state")}`);
}

/** The Sign in link on a sign-in page (carries ?t=… for a CLI sign-in). */
const startLink = (html: string) => /id="go" href="([^"]+)"/.exec(html)![1]!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");

test("the sign-in page: plain copy, one Sign in button to AuthKit, and keep me signed in", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    const res = await s.get("/auth/login?return=/dashboard");
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /id="go" href="\/auth\/start" data-href="\/auth\/start">Sign in<\/a>/, "a web sign-in needs no token");
    assert.match(html, /Keep me signed in on this device/);
    assert.match(html, /Sign in to see your pages and analytics\. Publishing never needs an account\./);
    assert.ok(html.includes(WORKOS_NOTE), "says why the next screen is on WorkOS");
    assert.ok(!/Continue with Google|Continue with GitHub|Email me a code|id="email"/.test(html), "no provider buttons or email codes on aired");
    assert.match(res.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
    assert.match(res.headers.get("Content-Security-Policy") ?? "", /script-src 'nonce-/);
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith("aired_signin="))!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /Path=\/auth/);
    assert.match(cookie, /SameSite=Lax/);
    assert.equal(w.calls.length, 0, "showing the page asks WorkOS nothing");
  } finally {
    w.restore();
  }
});

test("every purpose says what's happening", () => {
  assert.equal(purposeFor({ port: 50000 }), "cli");
  assert.equal(purposeFor({ return: "/authorize?client_id=x" }), "mcp");
  assert.equal(purposeFor({ return: "/device?code=ABCD-EFGH" }), "device");
  assert.equal(purposeFor({ return: "/claim" }), "claim");
  assert.equal(purposeFor({ return: "/upgrade?interval=year" }), "upgrade");
  assert.equal(purposeFor({ return: "/dashboard" }), "dashboard");
  for (const p of Object.keys(COPY) as Array<keyof typeof COPY>) {
    const html = signInPage({ purpose: p, nonce: "n", error: null });
    assert.ok(html.includes(COPY[p].title.replace(/'/g, "&#39;")), p);
  }
  const err = signInPage({ purpose: "dashboard", nonce: "n", error: "<script>" });
  assert.ok(!err.includes("<script>alert") && err.includes("Something went wrong signing in"), "unknown error codes get the generic line, never echoed");
});

test("Sign in goes to AuthKit with state and a PKCE challenge, and the callback sends the verifier", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.get("/auth/login?return=/dashboard");
    const start = await s.get("/auth/start");
    const to = new URL(start.headers.get("Location")!);
    assert.equal(to.origin + to.pathname, "https://api.workos.com/user_management/authorize");
    assert.equal(to.searchParams.get("provider"), "authkit");
    assert.equal(to.searchParams.get("code_challenge_method"), "S256");
    assert.equal(to.searchParams.get("redirect_uri"), `${ORIGIN}/auth/workos/callback`);
    const state = to.searchParams.get("state")!;
    assert.equal(s.jar.get("aired_oauth_state"), state, "the state is tied to this browser");
    const stored = JSON.parse(s.env.PAGES_KV.m.get(`auth_state:${state}`)!) as { verifier: string };
    assert.equal(await sha256b64url(stored.verifier), to.searchParams.get("code_challenge"));
    assert.ok(!to.toString().includes(stored.verifier) && !to.toString().includes("sk_test_secret"));

    const back = await s.get(`/auth/workos/callback?code=good-code&state=${state}`);
    assert.equal(back.status, 302);
    assert.equal(back.headers.get("Location"), "/dashboard");
    const exchange = w.calls.find((c) => c.path === "/user_management/authenticate")!;
    assert.equal(exchange.body.code_verifier, stored.verifier);
    assert.equal(exchange.body.client_secret, "sk_test_secret");
    const session = back.headers.getSetCookie().find((c) => c.startsWith("aired_session="))!;
    assert.match(session, new RegExp(`Max-Age=${WEB_SESSION_SECONDS}`));
    assert.match(session, /HttpOnly/);
    assert.match(session, /Secure/);
    assert.match(session, /SameSite=Lax/);
    assert.ok(!/Domain=/i.test(session), "host-only");
    assert.ok(!s.jar.has("aired_signin"), "the intent is used up");
    // Fresh session, not the one the page was opened with (no fixation).
    const v = await verifySession(s.jar.get("aired_session"), SECRET);
    assert.ok(v.ok && v.claims.kind === "web" && v.claims.remember);
  } finally {
    w.restore();
  }
});

test("a GitHub sign-in on AuthKit links the account by its GitHub id", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    w.state.nextCodeUser = { id: "user_gh", email: "kim@example.com", method: "GitHubOAuth", token: "gho_x" };
    const start = await s.get("/auth/start");
    const to = new URL(start.headers.get("Location")!);
    assert.equal(to.searchParams.get("provider"), "authkit");
    const back = await s.get(`/auth/workos/callback?code=good-code&state=${to.searchParams.get("state")}`);
    assert.equal(back.headers.get("Location"), "/dashboard");
    const row = s.d1.raw.prepare("SELECT user_id FROM identities WHERE provider = 'github' AND subject = '777'").get() as { user_id: number } | undefined;
    assert.ok(row, "the GitHub id is linked");
  } finally {
    w.restore();
  }
});

test("the callback refuses a forged, missing, reused or GitHub-flow state, and a code WorkOS rejects", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    const start = await s.get("/auth/start");
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const loc = async (p: string, h: Record<string, string> = {}) => (await s.get(p, h)).headers.get("Location");
    // Someone else's state in the URL (login CSRF): this browser's cookie doesn't match.
    assert.equal(await loc(`/auth/workos/callback?code=good-code&state=00000000-0000-4000-8000-000000000000`), "/auth/login?error=state");
    // No state cookie at all.
    assert.equal(await loc(`/auth/workos/callback?code=good-code&state=${state}`, { Cookie: "" }), "/auth/login?error=state");
    // A state the GitHub flow made can't finish here.
    s.env.PAGES_KV.m.set("auth_state:11111111-1111-4111-8111-111111111111", JSON.stringify({ return: "/dashboard" }));
    s.jar.set("aired_oauth_state", "11111111-1111-4111-8111-111111111111");
    assert.equal(await loc(`/auth/workos/callback?code=good-code&state=11111111-1111-4111-8111-111111111111`), "/auth/login?error=state");
    s.jar.set("aired_oauth_state", state);
    assert.equal(await loc(`/auth/workos/callback?code=bad&state=${state}`), "/auth/login?error=1");
    // Used once already (even though that try failed): gone.
    assert.equal(await loc(`/auth/workos/callback?code=good-code&state=${state}`), "/auth/login?error=expired");
    assert.equal(await loc(`/auth/workos/callback?error=access_denied`), "/auth/login?error=cancelled");
    assert.ok(!s.jar.has("aired_session"));
  } finally {
    w.restore();
  }
});

test("return paths: only the allow-list, whatever is put in the URL or the stored intent", async () => {
  const w = fakeWorkos();
  try {
    for (const [ret, want] of [
      ["//evil.com", "/dashboard"],
      ["https://evil.com/x", "/dashboard"],
      ["/\\evil.com", "/dashboard"],
      ["/device?code=ABCD-EFGH&next=//evil.com", "/dashboard"],
      ["/p/abc123", "/p/abc123"],
      ["/authorize?client_id=x&state=y", "/authorize?client_id=x&state=y"],
    ] as const) {
      const s = setup();
      await s.get(`/auth/login?return=${encodeURIComponent(ret)}`);
      const back = await authkitSignIn(s);
      assert.equal(back.headers.get("Location"), want, ret);
    }
    // A tampered intent is cleaned the same way.
    assert.deepEqual(cleanIntent({ return: "https://evil.com" }), { return: "/dashboard" });
    assert.equal(cleanIntent({ port: 80 }), null, "only unprivileged localhost ports");
    assert.deepEqual(cleanIntent({ port: 50000, client_state: "s", return: "//evil.com" }), { port: 50000, client_state: "s" });
  } finally {
    w.restore();
  }
});

test("already signed in on this browser: /auth/login goes straight on, no second sign-in", async () => {
  const s = setup();
  s.env.PAGES_KV.m.set("user:42", JSON.stringify({ id: 42, login: "kim", email: "kim@example.com", name: "Kim", createdAt: "2026-01-01T00:00:00Z" }));
  s.jar.set("aired_session", await signSession({ sub: 42, login: "kim", email: "kim@example.com", name: "Kim" }, SECRET, undefined, { kind: "web" }));
  const res = await s.get("/auth/login?return=/authorize?client_id=x");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "/authorize?client_id=x");
  // A CLI token sent as the cookie isn't a website session.
  s.jar.set("aired_session", await signSession({ sub: 42, login: "kim", email: null, name: null }, SECRET, 365 * 86400, { kind: "cli" }));
  assert.equal((await s.get("/auth/login?return=/dashboard")).status, 200);
});

test("'keep me signed in' unticked: a browser-session cookie and a 12-hour token that never renews", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.get("/auth/login");
    const back = await authkitSignIn(s, "?remember=0");
    const cookie = back.headers.getSetCookie().find((c) => c.startsWith("aired_session="))!;
    assert.ok(!/Max-Age/i.test(cookie), "gone when the browser closes");
    const v = await verifySession(s.jar.get("aired_session"), SECRET);
    assert.ok(v.ok);
    if (v.ok) {
      assert.equal(v.claims.remember, false);
      assert.equal(v.claims.exp - v.claims.iat, SHORT_WEB_SESSION_SECONDS);
      assert.equal(shouldReissue(v.claims, (v.claims.iat + 2 * 86400) * 1000), false);
    }
  } finally {
    w.restore();
  }
});

test("the CLI: sign in on the page, the CLI gets its code and the browser stays signed in too", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    const page = await s.get("/auth/cli?port=50123&state=cli-state");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Sign in the aired CLI/);
    const back = await authkitSignIn(s, "", startLink(html));
    const to = new URL(back.headers.get("Location")!);
    assert.equal(to.origin, "http://localhost:50123");
    assert.equal(to.searchParams.get("state"), "cli-state");
    assert.ok(s.jar.has("aired_session"), "the browser that signed in has the website session");
    const web = await verifySession(s.jar.get("aired_session"), SECRET);
    assert.ok(web.ok && web.claims.kind === "web");
    const ex = await s.app.request("/auth/cli/exchange", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: to.searchParams.get("code"), state: "cli-state" }) }, s.env as never, { waitUntil() {} } as never);
    const { jwt } = (await ex.json()) as { jwt: string };
    const cli = await verifySession(jwt, SECRET);
    assert.ok(cli.ok && cli.claims.kind === "cli" && cli.claims.exp - cli.claims.iat === 365 * 86400);
  } finally {
    w.restore();
  }
});

test("the CLI with a website session already here: one click, bound to this browser and account", async () => {
  const s = setup();
  s.env.PAGES_KV.m.set("user:42", JSON.stringify({ id: 42, login: "kim", email: "kim@example.com", name: "Kim", createdAt: "2026-01-01T00:00:00Z" }));
  const web = await signSession({ sub: 42, login: "kim", email: "kim@example.com", name: "Kim" }, SECRET, undefined, { kind: "web" });
  s.jar.set("aired_session", web);
  const html = await (await s.get("/auth/cli?port=50124&state=st")).text();
  assert.match(html, /Continue as kim@example\.com/);
  const token = /data-t="([0-9a-f]+)"/.exec(html)![1]!;
  // A plain cross-site form post (no header, not JSON) is refused before anything else.
  assert.equal((await s.postForm("/auth/cli/continue", { t: token })).status, 403);
  // A wrong token (another browser's page) is refused.
  assert.equal((await s.postJson("/auth/cli/continue", { t: "0".repeat(64) })).status, 400);
  const ok = await s.postJson("/auth/cli/continue", { t: token });
  assert.equal(ok.status, 200);
  const to = new URL(((await ok.json()) as { redirect: string }).redirect);
  assert.equal(to.origin, "http://localhost:50124");
  assert.equal(s.jar.get("aired_session"), web, "the website session is kept as it was");
  // Used up: the same token can't send a second CLI token.
  assert.equal((await s.postJson("/auth/cli/continue", { t: token })).status, 400);
  // Without the website session, no shortcut.
  s.jar.delete("aired_session");
  await s.get("/auth/cli?port=50125&state=st");
  assert.equal((await s.postJson("/auth/cli/continue", { t: token })).status, 400);
});

test("a failed attempt comes back to the page with a note, keeping what the sign-in was for", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    const link = startLink(await (await s.get("/auth/cli?port=50126&state=st")).text());
    const start = await s.get(link);
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const back = await s.get(`/auth/workos/callback?code=bad&state=${state}`);
    assert.equal(back.headers.get("Location"), "/auth/login?error=1");
    const page = await (await s.get("/auth/login?error=1")).text();
    assert.match(page, /Something went wrong signing in/);
    assert.match(page, /Sign in the aired CLI/, "still the CLI's sign-in");
    const again = await authkitSignIn(s, "", startLink(page));
    assert.equal(new URL(again.headers.get("Location")!).origin, "http://localhost:50126");
  } finally {
    w.restore();
  }
});

test("a CLI sign-in only starts from aired's page for it: another site can't skip it with /auth/start", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    // Another site opens these two in your browser, one after the other.
    await s.get("/auth/cli?port=50150&state=planted");
    const skipped = await s.get("/auth/start");
    assert.equal(skipped.headers.get("Location"), "/auth/login?error=state", "no token: back to aired's page, not on to AuthKit");
    assert.equal((await s.get("/auth/start?t=" + "0".repeat(64))).headers.get("Location"), "/auth/login?error=state");
    assert.ok(!s.jar.has("aired_oauth_state"), "no AuthKit round-trip was started");
    // A plain Log in afterwards ignores the planted intent: it's a normal website sign-in.
    const page = await (await s.get("/auth/login")).text();
    assert.match(page, /Sign in to aired/);
    assert.ok(!page.includes("Sign in the aired CLI"));
    const back = await authkitSignIn(s, "", startLink(page));
    assert.equal(back.headers.get("Location"), "/dashboard");
  } finally {
    w.restore();
  }
});

test("with WorkOS off nothing changes: /auth/login hands over to GitHub and the new routes are closed", async () => {
  const s = setup({ WORKOS_CLIENT_ID: undefined, WORKOS_API_KEY: undefined });
  const res = await s.get("/auth/login?return=/claim");
  assert.equal(res.headers.get("Location"), "/auth/github?return=%2Fclaim");
  assert.equal((await s.get("/auth/start")).headers.get("Location"), "/auth/login");
  assert.equal((await s.postJson("/auth/email/send", { email: "kim@example.com" })).status, 404);
});

test("session lifetime: remembered sessions renew daily for a year after signing in; short ones never do", () => {
  const day = 86400;
  const base = { sub: 1, login: "k", email: null, name: null, jti: "j", v: 1 as const, iat: 1_000_000, exp: 1_000_000 + WEB_SESSION_SECONDS, authTime: 1_000_000, remember: true };
  assert.equal(shouldReissue(base, (base.iat + day - 60) * 1000), false, "not before a day");
  assert.equal(shouldReissue(base, (base.iat + day + 60) * 1000), true);
  assert.equal(shouldReissue({ ...base, remember: false }, (base.iat + 2 * day) * 1000), false);
  assert.equal(shouldReissue({ ...base, iat: base.authTime + 366 * day, exp: base.authTime + 456 * day }, (base.authTime + 367 * day) * 1000), false, "a year after the real sign-in it stops");
  assert.equal(shouldReissue(base, (base.exp + 1) * 1000), false, "expired stays expired");
});

test("session renewal keeps the sign-in time, so SESSION_VALID_SINCE and sign-out-everywhere still end it", async () => {
  const s = setup();
  s.env.PAGES_KV.m.set("user:42", JSON.stringify({ id: 42, login: "kim", email: "kim@example.com", name: "Kim", createdAt: "2026-01-01T00:00:00Z" }));
  const { SignJWT } = await import("jose");
  const now = Math.floor(Date.now() / 1000);
  const old = await new SignJWT({ sub: "42", login: "kim", email: "kim@example.com", name: "Kim", jti: crypto.randomUUID(), v: 1, kind: "web", auth_time: now - 10 * 86400 })
    .setProtectedHeader({ alg: "HS256" }).setIssuedAt(now - 2 * 86400).setExpirationTime(now + 88 * 86400).sign(new TextEncoder().encode(SECRET));
  s.app.get("/who", (c) => c.json({ user: (c.get as (k: string) => unknown)("user") }));
  s.jar.set("aired_session", old);
  const res = await s.get("/who");
  const renewed = res.headers.getSetCookie().find((c) => c.startsWith("aired_session="))!;
  assert.match(renewed, new RegExp(`Max-Age=${WEB_SESSION_SECONDS}`));
  const v = await verifySession(s.jar.get("aired_session"), SECRET);
  assert.ok(v.ok && v.claims.authTime === now - 10 * 86400, "renewal keeps when the person signed in");
  const renewedToken = s.jar.get("aired_session")!;
  assert.equal(((await (await s.get("/who")).json()) as { user: { id: number } | null }).user?.id, 42, "the renewed one works");
  // A request already in flight with the old token, a moment later: still fine, and not renewed again.
  s.jar.set("aired_session", old);
  const inFlight = await s.get("/who");
  assert.equal(((await inFlight.json()) as { user: { id: number } | null }).user?.id, 42, "the old token has a few seconds' grace");
  assert.ok(!inFlight.headers.getSetCookie().some((c) => c.startsWith("aired_session=")), "and isn't renewed twice");
  // After the grace, it's retired.
  const oldJti = (await verifySession(old, SECRET) as { ok: true; claims: { jti: string } }).claims.jti;
  s.env.PAGES_KV.m.set(`revoked_jti:${oldJti}`, `${Date.now() - 1}.00000000-0000-4000-8000-000000000000`);
  s.jar.set("aired_session", old);
  assert.equal(((await (await s.get("/who")).json()) as { user: unknown }).user, null, "the old token is retired once renewed");
  // Sign out everywhere (svs marker) after the sign-in retires the renewed one too.
  s.env.PAGES_KV.m.set("svs:42", String(now - 5 * 86400));
  s.jar.set("aired_session", renewedToken);
  assert.equal(((await (await s.get("/who")).json()) as { user: unknown }).user, null);
  // As does a global SESSION_VALID_SINCE later than the token.
  s.env.PAGES_KV.m.delete("svs:42");
  const fresh = await signSession({ sub: 42, login: "kim", email: null, name: null }, SECRET, undefined, { kind: "web" });
  s.jar.set("aired_session", fresh);
  s.env.SESSION_VALID_SINCE = new Date((now + 60) * 1000).toISOString();
  assert.equal(((await (await s.get("/who")).json()) as { user: unknown }).user, null);
});

test("Continue as keeps the website session's sign-in time, and a session signed out everywhere mints nothing", async () => {
  const s = setup();
  s.env.PAGES_KV.m.set("user:42", JSON.stringify({ id: 42, login: "kim", email: "kim@example.com", name: "Kim", createdAt: "2026-01-01T00:00:00Z" }));
  const signedInAt = Math.floor(Date.now() / 1000) - 3 * 86400;
  s.jar.set("aired_session", await signSession({ sub: 42, login: "kim", email: "kim@example.com", name: "Kim" }, SECRET, undefined, { kind: "web", authTime: signedInAt }));
  const token = /data-t="([0-9a-f]+)"/.exec(await (await s.get("/auth/cli?port=50130&state=st")).text())![1]!;
  const ok = await s.postJson("/auth/cli/continue", { t: token });
  const code = new URL(((await ok.json()) as { redirect: string }).redirect).searchParams.get("code")!;
  const { jwt } = JSON.parse(s.env.PAGES_KV.m.get(`cli_code:${code}`)!) as { jwt: string };
  const cli = await verifySession(jwt, SECRET);
  assert.ok(cli.ok && cli.claims.kind === "cli" && cli.claims.authTime === signedInAt, "the CLI token is as old as the sign-in it came from");
  // Sign out everywhere after that sign-in: the marker retires the web session and stops a new CLI token.
  const t2 = /data-t="([0-9a-f]+)"/.exec(await (await s.get("/auth/cli?port=50131&state=st")).text())![1]!;
  s.env.PAGES_KV.m.set("svs:42", String(signedInAt + 60));
  assert.equal((await s.postJson("/auth/cli/continue", { t: t2 })).status, 400);
});

test("the AuthKit session id is kept for sign-out (CLI sign-ins too); unticked, it's ended at once", async () => {
  const w = fakeWorkos();
  try {
    const sid = Buffer.from(JSON.stringify({ sid: "session_01ABC" })).toString("base64url");
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/user_management/authenticate") && res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        return Response.json({ ...body, access_token: `h.${sid}.s` });
      }
      return res;
    }) as typeof fetch;
    try {
      const s = setup();
      const start = await s.get(startLink(await (await s.get("/auth/cli?port=50140&state=st")).text()));
      assert.equal(new URL(start.headers.get("Location")!).searchParams.get("provider"), "authkit");
      await s.get(`/auth/workos/callback?code=good-code&state=${new URL(start.headers.get("Location")!).searchParams.get("state")}`);
      assert.equal(s.jar.get("aired_workos_sid"), "session_01ABC");

      const t = setup();
      await t.get("/auth/login");
      const st = await t.get("/auth/start?remember=0");
      await t.get(`/auth/workos/callback?code=good-code&state=${new URL(st.headers.get("Location")!).searchParams.get("state")}`);
      await t.settle();
      assert.ok(!t.jar.has("aired_workos_sid"));
      const revoke = w.calls.find((c) => c.path === "/user_management/sessions/revoke");
      assert.equal(revoke?.body.session_id, "session_01ABC");
    } finally {
      globalThis.fetch = real;
    }
  } finally {
    w.restore();
  }
});

test("signing out stays on aired: the AuthKit session is revoked from the server, WorkOS's logout page only if that fails", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    s.env.PAGES_KV.m.set("user:42", JSON.stringify({ id: 42, login: "kim", email: "kim@example.com", name: "Kim", createdAt: "2026-01-01T00:00:00Z" }));
    const signIn = async () => {
      s.jar.set("aired_session", await signSession({ sub: 42, login: "kim", email: "kim@example.com", name: "Kim" }, SECRET, undefined, { kind: "web" }));
      s.jar.set("aired_workos_sid", "session_01XYZ");
    };
    await signIn();
    const out = await s.postJson("/auth/logout", {});
    assert.equal(out.status, 200);
    assert.deepEqual(await out.json(), { ok: true }, "no redirect: the browser stays on aired");
    assert.equal(w.calls.find((c) => c.path === "/user_management/sessions/revoke")?.body.session_id, "session_01XYZ");
    assert.ok(!s.jar.has("aired_session") && !s.jar.has("aired_workos_sid"));

    w.state.revokeFails = true;
    await signIn();
    const fallback = (await (await s.postJson("/auth/logout", {})).json()) as { redirect?: string };
    assert.ok(fallback.redirect?.startsWith("https://api.workos.com/user_management/sessions/logout?session_id=session_01XYZ"), "if WorkOS can't be told, the browser ends it on WorkOS's page");
  } finally {
    w.restore();
  }
});

test("renewal never carries a session past a year after the real sign-in, and only a renewal's own marker gives grace", async () => {
  const { renewedLifetime, revokedGraceActive, RENEWAL_GRACE_MS } = await import("../src/middleware/auth.ts");
  const day = 86400;
  const t0 = 1_800_000_000;
  assert.equal(renewedLifetime(t0, t0 + 10 * day), WEB_SESSION_SECONDS, "early on: the full 90 days");
  assert.equal(renewedLifetime(t0, t0 + 300 * day), 65 * day, "near the end: only up to a year after signing in");
  assert.ok(t0 + 300 * day + renewedLifetime(t0, t0 + 300 * day) <= t0 + 365 * day);
  const now = Date.now();
  assert.equal(revokedGraceActive(`${now + 5000}.00000000-0000-4000-8000-000000000000`, now), true);
  assert.equal(revokedGraceActive(`${now - 1}.00000000-0000-4000-8000-000000000000`, now), false, "grace over");
  assert.equal(revokedGraceActive("1", now), false, "sign-out's marker: ended at once");
  assert.equal(revokedGraceActive(String(now + 5000), now), false, "a bare time isn't a renewal marker");
  assert.equal(revokedGraceActive(`${now + RENEWAL_GRACE_MS + 60_000}.00000000-0000-4000-8000-000000000000`, now), false, "no marker can grant more than the grace");
});

test("signing out with the old cookie during a renewal's grace ends the renewed token too", async () => {
  const s = setup();
  s.env.PAGES_KV.m.set("user:42", JSON.stringify({ id: 42, login: "kim", email: "kim@example.com", name: "Kim", createdAt: "2026-01-01T00:00:00Z" }));
  const { SignJWT } = await import("jose");
  const now = Math.floor(Date.now() / 1000);
  const old = await new SignJWT({ sub: "42", login: "kim", email: "kim@example.com", name: "Kim", jti: crypto.randomUUID(), v: 1, kind: "web", auth_time: now - 10 * 86400 })
    .setProtectedHeader({ alg: "HS256" }).setIssuedAt(now - 2 * 86400).setExpirationTime(now + 88 * 86400).sign(new TextEncoder().encode(SECRET));
  s.app.get("/who", (c) => c.json({ user: (c.get as (k: string) => unknown)("user") }));
  // One tab renews the session...
  s.jar.set("aired_session", old);
  await s.get("/who");
  const renewed = s.jar.get("aired_session")!;
  assert.notEqual(renewed, old);
  // ...another tab, still holding the old cookie, signs out a moment later.
  s.jar.set("aired_session", old);
  assert.equal((await s.postJson("/auth/logout", {})).status, 200);
  for (const token of [old, renewed]) {
    s.jar.set("aired_session", token);
    assert.equal(((await (await s.get("/who")).json()) as { user: unknown }).user, null, token === old ? "old token" : "renewed token");
  }
  // A CLI token's marker outlives the token itself (365 days), never the other way round.
  const { renewalSuccessor } = await import("../src/middleware/auth.ts");
  assert.equal(renewalSuccessor("1"), null);
  assert.equal(renewalSuccessor(`${Date.now()}.00000000-0000-4000-8000-000000000000`), "00000000-0000-4000-8000-000000000000");
});

// --- The link tag a new account came with (lib/ref-tag.ts) ---

/** Its own address, so the sign-in limits the tests above used up don't apply. */
let lastIp = 0;
const setupAt = () => {
  const s = setup();
  s.d1.raw.exec("INSERT INTO ref_tags (tag, created_at) VALUES ('x-launch', '2026-12-03')");
  const ip = `203.0.113.${100 + ++lastIp}`;
  return { ...s, get: (path: string, headers: Record<string, string> = {}) => s.get(path, { "CF-Connecting-IP": ip, ...headers }) };
};

const sourceOf = (s: ReturnType<typeof setup>, email: string) =>
  (s.d1.raw.prepare("SELECT signup_source FROM users WHERE email = ?").get(email) as { signup_source: string | null } | undefined)?.signup_source;

test("a new account keeps the link tag it came with, and sets no cookie for it", async () => {
  const w = fakeWorkos();
  try {
    const s = setupAt();
    const page = await s.get("/auth/login?return=/dashboard&ref=x-launch");
    assert.ok(page.headers.getSetCookie().every((c) => !c.includes("x-launch")), "the tag is never in a cookie");
    await authkitSignIn(s);
    assert.equal(sourceOf(s, "kim@example.com"), "x-launch");
  } finally {
    w.restore();
  }
});

test("a later sign-in never changes the tag, and an account made without one stays without", async () => {
  const w = fakeWorkos();
  try {
    const s = setupAt();
    await s.get("/auth/login?return=/dashboard");
    await authkitSignIn(s);
    assert.equal(sourceOf(s, "kim@example.com"), null);
    const other = s.browser();
    const at = { "CF-Connecting-IP": "203.0.113.200" };
    await other.get("/auth/login?return=/dashboard&ref=x-launch", at);
    const start = await other.get("/auth/start", at);
    await other.get(`/auth/workos/callback?code=good-code&state=${new URL(start.headers.get("Location")!).searchParams.get("state")}`, at);
    assert.equal(sourceOf(s, "kim@example.com"), null);
  } finally {
    w.restore();
  }
});

test("a tag we didn't make is dropped, and a failed save doesn't stop the sign-in", async () => {
  const w = fakeWorkos();
  try {
    const s = setupAt();
    await s.get("/auth/login?return=/dashboard&ref=email-kim");
    await authkitSignIn(s);
    assert.equal(sourceOf(s, "kim@example.com"), null);

    const t = setupAt();
    t.d1.raw.exec("ALTER TABLE users DROP COLUMN signup_source");
    await t.get("/auth/login?return=/dashboard&ref=x-launch");
    const done = await authkitSignIn(t);
    assert.equal(done.headers.get("Location"), "/dashboard");
  } finally {
    w.restore();
  }
});
