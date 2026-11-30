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
const { SIGNIN_LIMITS, BAD_CODE_MESSAGE, SENT_MESSAGE, NEW_CODE_MESSAGE, CODE_WRONG_TRIES, codesPerDay, signInNetwork, redactEmails, signInEmailKey } = await import("../src/lib/email-signin.ts");
const { WEB_SESSION_SECONDS, SHORT_WEB_SESSION_SECONDS } = await import("../src/lib/session-lifetime.ts");
const { cleanIntent } = await import("../src/lib/signin-intent.ts");
const { purposeFor, signInPage, COPY } = await import("../src/lib/sign-in-page.ts");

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
  const state = { down: false, hang: false, nextCodeUser: { id: "user_google", email: "kim@example.com", method: "GoogleOAuth", token: null as string | null } };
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

/** Page → Google → back with a code. Returns the callback's response. */
async function googleSignIn(s: ReturnType<typeof setup>, startQuery = "") {
  const start = await s.get(`/auth/start/google${startQuery}`);
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get("Location")!);
  return s.get(`/auth/workos/callback?code=good-code&state=${to.searchParams.get("state")}`);
}

test("the sign-in page is aired's own: Google, GitHub and email, with plain copy", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    const res = await s.get("/auth/login?return=/dashboard");
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Continue with Google/);
    assert.match(html, /Continue with GitHub/);
    assert.match(html, /Email me a code/);
    assert.match(html, /Sign in to see your pages and analytics\. Publishing never needs an account\./);
    assert.ok(!html.includes("authkit.app"), "never the hosted page's domain");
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
    const html = signInPage({ purpose: p, workos: true, returnPath: "/dashboard", nonce: "n", error: null });
    assert.ok(html.includes(COPY[p].title.replace(/'/g, "&#39;")), p);
  }
  const off = signInPage({ purpose: "dashboard", workos: false, returnPath: "/dashboard", nonce: "n" });
  assert.ok(!off.includes('id="email-form"') && !off.includes("/auth/start/") && off.includes("/auth/github?return=%2Fdashboard"));
  const err = signInPage({ purpose: "dashboard", workos: true, returnPath: "/", nonce: "n", error: "<script>" });
  assert.ok(!err.includes("<script>alert") && err.includes("Something went wrong signing in"), "unknown error codes get the generic line, never echoed");
});

test("Google goes straight to the provider with state and a PKCE challenge, and the callback sends the verifier", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.get("/auth/login?return=/dashboard");
    const start = await s.get("/auth/start/google");
    const to = new URL(start.headers.get("Location")!);
    assert.equal(to.origin + to.pathname, "https://api.workos.com/user_management/authorize");
    assert.equal(to.searchParams.get("provider"), "GoogleOAuth");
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
    assert.ok(!s.jar.has("aired_workos_sid"), "no AuthKit session to end for a direct provider sign-in");
    // Fresh session, not the one the page was opened with (no fixation).
    const v = await verifySession(s.jar.get("aired_session"), SECRET);
    assert.ok(v.ok && v.claims.kind === "web" && v.claims.remember);
  } finally {
    w.restore();
  }
});

test("GitHub goes straight to the provider too, and its GitHub id links the account", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    w.state.nextCodeUser = { id: "user_gh", email: "kim@example.com", method: "GitHubOAuth", token: "gho_x" };
    const start = await s.get("/auth/start/github");
    const to = new URL(start.headers.get("Location")!);
    assert.equal(to.searchParams.get("provider"), "GitHubOAuth");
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
    const start = await s.get("/auth/start/google");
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
      const back = await googleSignIn(s);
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
    const back = await googleSignIn(s, "?remember=0");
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
    assert.match(await page.text(), /Sign in the aired CLI/);
    const back = await googleSignIn(s);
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

test("email codes: every address gets the same answer, and WorkOS is asked only after answering", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.get("/auth/login");
    const a = await s.postJson("/auth/email/send", { email: "Kim@Example.com" });
    w.state.down = true; // WorkOS failing for the next address changes nothing in the answer
    const b = await s.postJson("/auth/email/send", { email: "nobody@example.org" });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(await a.json(), { ok: true, message: SENT_MESSAGE });
    assert.deepEqual(await b.json(), { ok: true, message: SENT_MESSAGE });
    await s.settle();
    assert.deepEqual(w.calls.map((c) => [c.path, c.body.email]), [["/user_management/magic_auth", "kim@example.com"], ["/user_management/magic_auth", "nobody@example.org"]]);
    assert.equal(w.calls[0]!.headers.get("Authorization"), "Bearer sk_test_secret");
    assert.equal((await s.postJson("/auth/email/send", { email: "not-an-email" })).status, 400);
    // The answer never waits for WorkOS: it comes back while WorkOS hangs.
    w.state.hang = true;
    const c = await s.postJson("/auth/email/send", { email: "slow@example.com" });
    assert.equal(c.status, 200);
    assert.deepEqual(await c.json(), { ok: true, message: SENT_MESSAGE });
  } finally {
    w.restore();
  }
});

test("email codes: send limits per network (IPv6 by /48) and per address on that network; the owner elsewhere still gets codes", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    for (let i = 0; i < SIGNIN_LIMITS.sendEmail.limit; i++) assert.equal((await s.postJson("/auth/email/send", { email: "kim@example.com" })).status, 200);
    assert.equal((await s.postJson("/auth/email/send", { email: "kim@example.com" })).status, 429);
    // That network can't keep the address locked out: Kim, elsewhere, still gets codes, as often as she likes within her own limits.
    const kim = s.browser();
    for (let i = 0; i < 3; i++) assert.equal((await kim.postJson("/auth/email/send", { email: "kim@example.com" }, { "CF-Connecting-IP": "198.51.100.1" })).status, 200);
    // One /48 can't spray addresses by rotating /64s.
    for (let i = 0; i < SIGNIN_LIMITS.sendNet.limit; i++) {
      assert.equal((await s.postJson("/auth/email/send", { email: `p${i}@example.com` }, { "CF-Connecting-IP": `2001:db8:1:${i.toString(16)}::1` })).status, 200);
    }
    assert.equal((await s.postJson("/auth/email/send", { email: "fresh@example.com" }, { "CF-Connecting-IP": "2001:db8:1:ffff::9" })).status, 429, "same /48");
    assert.equal((await s.postJson("/auth/email/send", { email: "fresh@example.com" }, { "CF-Connecting-IP": "2001:db8:2::9" })).status, 200, "another /48");
  } finally {
    w.restore();
  }
});

test("email codes: a service-wide daily cap on code emails, with the same answer past it", async () => {
  const w = fakeWorkos();
  try {
    const s = setup({ SIGNIN_CODES_PER_DAY: "2" });
    for (let i = 0; i < 3; i++) {
      const res = await s.postJson("/auth/email/send", { email: `p${i}@example.com` }, { "CF-Connecting-IP": `198.51.100.${i}` });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, message: SENT_MESSAGE });
    }
    await s.settle();
    assert.equal(w.calls.filter((c) => c.path === "/user_management/magic_auth").length, 2, "nothing asked of WorkOS past the cap");
    assert.equal(codesPerDay(undefined), SIGNIN_LIMITS.sendGlobal.limit);
    assert.equal(codesPerDay("junk"), SIGNIN_LIMITS.sendGlobal.limit);
  } finally {
    w.restore();
  }
});

test("networks and logs: IPv6 groups by /48; email addresses are taken out of error text", () => {
  assert.equal(signInNetwork("203.0.113.9"), "203.0.113.9");
  assert.equal(signInNetwork("2001:db8:1:2::1"), "2001:db8:1::/48");
  assert.equal(signInNetwork("2001:0db8:0001:ffff:aaaa::1"), "2001:db8:1::/48");
  assert.equal(signInNetwork("::1"), "0:0:0::/48");
  assert.equal(redactEmails("Error: WorkOS identity for kim@example.com is linked to another account"), "Error: WorkOS identity for <email> is linked to another account");
  assert.equal(redactEmails('{"email":"a.b+c@x.co"}'), '{"email":"<email>"}');
});

test("email codes: other sites can't post to the email steps", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    assert.equal((await s.postJson("/auth/email/send", { email: "kim@example.com" }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await s.postJson("/auth/email/send", { email: "kim@example.com" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await s.postJson("/auth/email/verify", { email: "kim@example.com", code: "123456" }, { "X-Aired-Request": "" })).status, 403);
    assert.equal((await s.postJson("/auth/email/verify", { email: "kim@example.com", code: "123456" }, { "Content-Type": "text/plain" })).status, 403);
    assert.equal(w.calls.length, 0);
  } finally {
    w.restore();
  }
});

test("email codes: a right code signs in; wrong codes and unknown addresses get one answer", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.get("/auth/login?return=/claim");
    await s.postJson("/auth/email/send", { email: "kim@example.com" });
    await s.settle();
    const code = w.codes.get("kim@example.com")!;
    const wrong = await s.postJson("/auth/email/verify", { email: "kim@example.com", code: code === "000000" ? "111111" : "000000" });
    const stranger = await s.postJson("/auth/email/verify", { email: "never-asked@example.com", code: "123456" });
    assert.equal(wrong.status, 400);
    assert.equal(stranger.status, 400);
    assert.deepEqual(await wrong.json(), { error: BAD_CODE_MESSAGE });
    assert.deepEqual(await stranger.json(), { error: BAD_CODE_MESSAGE });
    const ok = await s.postJson("/auth/email/verify", { email: "kim@example.com", code: `${code.slice(0, 3)} ${code.slice(3)}`, remember: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, redirect: "/claim" });
    assert.ok(s.jar.has("aired_session"));
    const magic = w.calls.find((c) => c.body.grant_type === "urn:workos:oauth:grant-type:magic-auth:code")!;
    assert.equal(magic.body.ip_address, "203.0.113.9");
  } finally {
    w.restore();
  }
});

test("email codes: only the browser that asked for a code can enter it", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.postJson("/auth/email/send", { email: "kim@example.com" });
    await s.settle();
    const code = w.codes.get("kim@example.com")!;
    const other = s.browser();
    const before = w.calls.length;
    const res = await other.postJson("/auth/email/verify", { email: "kim@example.com", code });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: BAD_CODE_MESSAGE });
    assert.equal(w.calls.length, before, "WorkOS isn't even asked");
    assert.ok(!other.jar.has("aired_session"));
    assert.equal((await s.postJson("/auth/email/verify", { email: "kim@example.com", code })).status, 200, "the asking browser can");
  } finally {
    w.restore();
  }
});

test("email codes: six wrong answers use the code up; a new code starts the count again", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.postJson("/auth/email/send", { email: "lee@example.com" });
    await s.settle();
    const right = w.codes.get("lee@example.com")!;
    const wrongCode = right === "999999" ? "999998" : "999999";
    for (let i = 0; i < CODE_WRONG_TRIES; i++) assert.equal((await s.postJson("/auth/email/verify", { email: "lee@example.com", code: wrongCode })).status, 400);
    const used = await s.postJson("/auth/email/verify", { email: "lee@example.com", code: right });
    assert.equal(used.status, 400, "even the right code, once six wrong ones were tried");
    assert.deepEqual(await used.json(), { error: NEW_CODE_MESSAGE });
    await s.postJson("/auth/email/send", { email: "lee@example.com" });
    await s.settle();
    assert.equal((await s.postJson("/auth/email/verify", { email: "lee@example.com", code: w.codes.get("lee@example.com")! })).status, 200);
  } finally {
    w.restore();
  }
});

test("email codes: 60 wrong tries from one network at someone else's address leave its owner able to sign in", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    const attacker = s.browser();
    const net = { "CF-Connecting-IP": "203.0.113.66" };
    let wrongAnswers = 0;
    let refused = 0;
    await attacker.postJson("/auth/email/send", { email: "victim@example.com" }, net);
    for (let i = 0; i < 60; i++) {
      const res = await attacker.postJson("/auth/email/verify", { email: "victim@example.com", code: String(900000 + i) }, net);
      const { error } = (await res.json()) as { error: string };
      if (res.status === 429) refused++;
      else {
        assert.equal(res.status, 400);
        wrongAnswers++;
        if (error === NEW_CODE_MESSAGE) await attacker.postJson("/auth/email/send", { email: "victim@example.com" }, net);
      }
    }
    assert.ok(!attacker.jar.has("aired_session"));
    assert.ok(wrongAnswers <= SIGNIN_LIMITS.wrongNet.limit + CODE_WRONG_TRIES, `that network got ${wrongAnswers} wrong answers in`);
    assert.ok(refused > 0, "and was stopped");
    // The owner, from home, signs in as usual.
    const owner = s.browser();
    const home = { "CF-Connecting-IP": "198.51.100.20" };
    assert.equal((await owner.postJson("/auth/email/send", { email: "victim@example.com" }, home)).status, 200);
    await s.settle();
    const ok = await owner.postJson("/auth/email/verify", { email: "victim@example.com", code: w.codes.get("victim@example.com")! }, home);
    assert.equal(ok.status, 200);
    assert.ok(owner.jar.has("aired_session"));
  } finally {
    w.restore();
  }
});

test("email codes: wrong answers from many networks hit the address's daily cap; right answers don't count", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    // Right answers never fill it: sign in a few times.
    for (let i = 0; i < 3; i++) {
      const b = s.browser();
      await b.postJson("/auth/email/send", { email: "lee@example.com" }, { "CF-Connecting-IP": `198.51.100.${i}` });
      await s.settle();
      assert.equal((await b.postJson("/auth/email/verify", { email: "lee@example.com", code: w.codes.get("lee@example.com")! }, { "CF-Connecting-IP": `198.51.100.${i}` })).status, 200);
    }
    // Fill the daily wrong-answer cap directly, as many networks would.
    const key = await signInEmailKey(SECRET, "lee@example.com");
    s.d1.raw.prepare("INSERT INTO rate_limits (bucket, window_start, count, expires_at) VALUES (?, ?, ?, ?)").run(`si:wd:${key}`, Date.now(), SIGNIN_LIMITS.wrongDay.limit, Date.now() + 86_400_000);
    const b = s.browser();
    await b.postJson("/auth/email/send", { email: "lee@example.com" }, { "CF-Connecting-IP": "192.0.2.5" });
    await s.settle();
    assert.equal((await b.postJson("/auth/email/verify", { email: "lee@example.com", code: w.codes.get("lee@example.com")! }, { "CF-Connecting-IP": "192.0.2.5" })).status, 429);
  } finally {
    w.restore();
  }
});

test("email codes: aired can send the code itself, from its own address", async () => {
  const w = fakeWorkos();
  try {
    const sent: Array<{ to: string; subject: string; text?: string; from: unknown }> = [];
    const s = setup({ MAGIC_AUTH_EMAIL: "aired", ACCESS_EMAIL: { async send(m: { to: string; subject: string; text?: string; from: unknown }) { sent.push(m); } }, EMAIL_FROM: "aired <hello@aired.sh>" });
    await s.postJson("/auth/email/send", { email: "kim@example.com" });
    await s.settle();
    const code = w.codes.get("kim@example.com")!;
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, "kim@example.com");
    assert.match(sent[0]!.subject, new RegExp(`${code.slice(0, 3)} ${code.slice(3)} is your aired sign-in code`));
    assert.deepEqual(sent[0]!.from, { email: "hello@aired.sh", name: "aired" });
  } finally {
    w.restore();
  }
});

test("a failed attempt comes back to the page with a note, keeping what the sign-in was for", async () => {
  const w = fakeWorkos();
  try {
    const s = setup();
    await s.get("/auth/cli?port=50126&state=st");
    const start = await s.get("/auth/start/google");
    const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
    const back = await s.get(`/auth/workos/callback?code=bad&state=${state}`);
    assert.equal(back.headers.get("Location"), "/auth/login?error=1");
    const page = await (await s.get("/auth/login?error=1")).text();
    assert.match(page, /Something went wrong signing in/);
    assert.match(page, /Sign in the aired CLI/, "still the CLI's sign-in");
    const again = await googleSignIn(s);
    assert.equal(new URL(again.headers.get("Location")!).origin, "http://localhost:50126");
  } finally {
    w.restore();
  }
});

test("with WorkOS off nothing changes: /auth/login hands over to GitHub and the new routes are closed", async () => {
  const s = setup({ WORKOS_CLIENT_ID: undefined, WORKOS_API_KEY: undefined });
  const res = await s.get("/auth/login?return=/claim");
  assert.equal(res.headers.get("Location"), "/auth/github?return=%2Fclaim");
  assert.equal((await s.get("/auth/start/google")).headers.get("Location"), "/auth/login");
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

test("the AuthKit fallback: its session id is kept for sign-out (CLI sign-ins too); unticked, it's ended at once", async () => {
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
      await s.get("/auth/cli?port=50140&state=st");
      const start = await s.get("/auth/start/authkit");
      assert.equal(new URL(start.headers.get("Location")!).searchParams.get("provider"), "authkit");
      await s.get(`/auth/workos/callback?code=good-code&state=${new URL(start.headers.get("Location")!).searchParams.get("state")}`);
      assert.equal(s.jar.get("aired_workos_sid"), "session_01ABC");

      const t = setup();
      await t.get("/auth/login");
      const st = await t.get("/auth/start/authkit?remember=0");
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
