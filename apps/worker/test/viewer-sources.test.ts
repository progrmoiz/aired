import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-stubs.ts";
import { fakeD1 } from "./helpers/d1.ts";
import { waitFor } from "./helpers/wait.ts";

// Per-viewer mcp sources (lib/viewer-sources.ts, routes/viewer-sources.ts):
// the setup rules, each viewer's OAuth bound to their identity and browser,
// isolation between viewers and from the owner on every route, token
// deletion, limits, and the read-only gate. The real routes run against a
// fake MCP server that answers each viewer's token with that viewer's rows,
// and a fake authorization server (fetch mocked).
const { Hono } = await import("hono");
const { sources } = await import("../src/routes/sources.ts");
const { sourceConnect } = await import("../src/routes/source-connect.ts");
const { viewerSources } = await import("../src/routes/viewer-sources.ts");
const { pageDb } = await import("../src/routes/page-db.ts");
const { dataPanel } = await import("../src/routes/data-panel.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { mintDbToken, emailViewerId } = await import("../src/lib/viewer-identity.ts");
const { pageGate } = await import("../src/lib/collect-token.ts");
const { gateMaterial } = await import("../src/lib/access-list.ts");
const { accessCookieValue } = await import("../src/lib/access-code.ts");
const { replaceAccessList, clearAccessList } = await import("../src/lib/access-store.ts");
const { mintPanelToken } = await import("../src/lib/data-panel.ts");
const { pkceChallenge } = await import("../src/lib/source-oauth.ts");
const { SOURCE_LIMITS, VIEWER_IDLE_MS } = await import("../src/lib/source-limits.ts");
const { runSource, refreshStaleOnOpen } = await import("../src/lib/source-runner.ts");
const { dueSources, staleSources, getSource } = await import("../src/lib/source-store.ts");
const { listConnections, countConnections } = await import("../src/lib/source-connections.ts");
const { listPageDatasets } = await import("../src/lib/page-data-write.ts");
const { PageRoom } = await import("../src/lib/page-room.ts");
const { collectRuntime, usesDataLayer } = await import("../src/lib/collect-runtime.ts");
const { BACKUP_SKIP_TABLES } = await import("../src/lib/backup.ts");
const {
  consentHash, dropPageViewers, isKnownMcpHost, openViewerRows, openViewerError, pruneViewersOffList, pruneViewerSources, runViewerSource, viewerCounts, getViewerSource,
} = await import("../src/lib/viewer-sources.ts");
const { setLogSink } = await import("../src/lib/log.ts");

const SECRET = "test-session-secret-0123456789abcdef";
const SITE = "https://aired.test";
const SERVER = "https://mcp.example.com/mcp";
const NOW = Date.now();
const ALICE = "alice@x.test";
const BOB = "bob@x.test";
const CAROL = "carol@x.test";
const ENTRIES = [ALICE, BOB, CAROL];

const logged: string[] = [];
setLogSink({ log: (...a: unknown[]) => logged.push(JSON.stringify(a)), warn: (...a: unknown[]) => logged.push(JSON.stringify(a)), error: (...a: unknown[]) => logged.push(JSON.stringify(a)) } as never);

// --- Each person's data at the MCP server -------------------------------------------------

const DATA: Record<string, Array<Record<string, unknown>>> = {
  [ALICE]: [{ id: "A-1", title: "alice secret plan", owner: "alice" }, { id: "A-2", title: "alice salary review", owner: "alice" }],
  [BOB]: [{ id: "B-1", title: "bob medical leave", owner: "bob" }],
  [CAROL]: [{ id: "C-1", title: "carol offer letter", owner: "carol" }],
};
const SECRET_WORDS = ["alice secret plan", "alice salary review", "bob medical leave", "carol offer letter"];

type Tool = { name: string; annotations?: Record<string, unknown> };
const mcp = {
  tools: [] as Tool[],
  calls: [] as Array<{ name: string; auth: string | null; args: unknown }>,
};
function resetMcp() {
  mcp.tools = [
    { name: "my_issues", annotations: { readOnlyHint: true } },
    { name: "search_unmarked" },
    { name: "create_issue", annotations: { readOnlyHint: false } },
  ];
  mcp.calls = [];
}

/** access token → whose account it is. */
const tokens = new Map<string, string>();

function rpc(id: number, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "Mcp-Session-Id": "s1" } });
}

async function mcpServer(url: string, init: RequestInit, prm: string): Promise<Response> {
  if (init.method === "DELETE") return new Response(null, { status: 204 });
  const auth = new Headers(init.headers).get("Authorization");
  const who = auth?.startsWith("Bearer ") ? tokens.get(auth.slice(7)) : undefined;
  if (who === undefined) return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": as.noScopes ? `Bearer resource_metadata="${prm}"` : `Bearer resource_metadata="${prm}", scope="read"` } });
  const msg = JSON.parse(String(init.body)) as { id?: number; method: string; params?: Record<string, unknown> };
  if (msg.id === undefined) return new Response(null, { status: 202 });
  if (msg.method === "initialize") return rpc(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } });
  if (msg.method === "tools/list") return rpc(msg.id, { tools: mcp.tools.map((t) => ({ inputSchema: { type: "object" }, ...t })) });
  if (msg.method === "tools/call") {
    mcp.calls.push({ name: String(msg.params?.name), auth, args: msg.params?.arguments });
    return rpc(msg.id, { content: [{ type: "text", text: "ok" }], structuredContent: { issues: DATA[who] ?? [] } });
  }
  return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no" } });
}

const as = {
  codes: new Map<string, { challenge: string; redirect: string; resource: string; who: string }>(),
  revoked: [] as string[],
  registered: 0,
  n: 0,
  /** The server names no scopes anywhere: the provider's default would be granted. */
  noScopes: false,
};
function resetAs() {
  as.codes.clear();
  as.revoked = [];
  as.registered = 0;
  as.n = 0;
  as.noScopes = false;
}

async function authServer(url: string, init: RequestInit): Promise<Response> {
  const u = new URL(url);
  if (u.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: `${u.origin}/mcp`, authorization_servers: ["https://auth.example.com"], ...(as.noScopes ? {} : { scopes_supported: ["read"] }) });
  if (u.pathname === "/.well-known/oauth-authorization-server") {
    return Response.json({
      issuer: "https://auth.example.com",
      authorization_endpoint: "https://auth.example.com/authorize",
      token_endpoint: "https://auth.example.com/token",
      registration_endpoint: "https://auth.example.com/register",
      revocation_endpoint: "https://auth.example.com/revoke",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  }
  if (u.pathname === "/register") {
    as.registered++;
    return Response.json({ client_id: `cid_${as.registered}`, token_endpoint_auth_method: "none" }, { status: 201 });
  }
  if (u.pathname === "/token") {
    const form = Object.fromEntries(new URLSearchParams(String(init.body)));
    if (form.grant_type === "authorization_code") {
      const want = as.codes.get(form.code!);
      if (!want || want.challenge !== (await pkceChallenge(form.code_verifier!)) || want.redirect !== form.redirect_uri || want.resource !== form.resource) return Response.json({ error: "invalid_grant" }, { status: 400 });
      as.codes.delete(form.code!);
      as.n++;
      const at = `at_${want.who.split("@")[0]}_${as.n}_0123456789`;
      tokens.set(at, want.who);
      return Response.json({ access_token: at, refresh_token: `rt_${want.who.split("@")[0]}_${as.n}_0123456789`, token_type: "Bearer", expires_in: 3600 });
    }
  }
  if (u.pathname === "/revoke") {
    const form = Object.fromEntries(new URLSearchParams(String(init.body)));
    as.revoked.push(form.token!);
    return new Response(null, { status: 200 });
  }
  return new Response("not found", { status: 404 });
}

/** The person at the authorization server approves, signed in there as `who`. */
function approve(authorizeUrl: string, who: string): { code: string; state: string; cb: string } {
  const u = new URL(authorizeUrl);
  const code = `code_${Math.random().toString(36).slice(2)}`;
  as.codes.set(code, { challenge: u.searchParams.get("code_challenge")!, redirect: u.searchParams.get("redirect_uri")!, resource: u.searchParams.get("resource")!, who });
  return { code, state: u.searchParams.get("state")!, cb: new URL(u.searchParams.get("redirect_uri")!).pathname };
}

const outbound: string[] = [];
globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Status: 0, Answer: url.endsWith("type=A") ? [{ type: 1, data: "93.184.216.34" }] : [] });
  outbound.push(url);
  const u = new URL(url);
  if (u.origin === "https://mcp.example.com" && u.pathname === "/mcp") return mcpServer(url, init, "https://mcp.example.com/.well-known/oauth-protected-resource/mcp");
  // Another site's MCP server whose sign-in is run by auth.example.com: a mix-up for viewers.
  if (u.origin === "https://mcp.elsewhere.example.net" && u.pathname === "/mcp") return mcpServer(url, init, "https://mcp.elsewhere.example.net/.well-known/oauth-protected-resource/mcp");
  if (u.origin === "https://mcp.example.com" || u.origin === "https://auth.example.com" || u.origin === "https://mcp.elsewhere.example.net") return authServer(url, init);
  return new Response("unset", { status: 500 });
}) as typeof fetch;

// --- The app ------------------------------------------------------------------------------

function fakeKv(store: Map<string, string>) {
  return {
    async get(key: string, opts?: unknown) {
      const v = store.get(key) ?? null;
      return v !== null && typeof opts === "object" && opts !== null && (opts as { type?: string }).type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, v: string) { store.set(key, v); },
    async delete(key: string) { store.delete(key); },
  };
}

class FakeSocket {
  sent: string[] = [];
  closed: number | null = null;
  att: unknown = null;
  tags: string[] = [];
  send(s: string) { this.sent.push(s); }
  close(code: number) { this.closed = code; }
  serializeAttachment(v: unknown) { this.att = structuredClone(v); }
  deserializeAttachment() { return structuredClone(this.att); }
  messages() { return this.sent.filter((s) => s !== "pong").map((s) => JSON.parse(s) as Record<string, any>); }
}

function fakeRoomState() {
  const sockets: FakeSocket[] = [];
  return {
    acceptWebSocket(ws: FakeSocket, tags: string[]) { ws.tags = tags; sockets.push(ws); },
    getWebSockets(tag?: string) { return sockets.filter((s) => s.closed === null && (tag === undefined || s.tags.includes(tag))) as unknown as WebSocket[]; },
  };
}

async function setup() {
  resetMcp();
  resetAs();
  tokens.clear();
  outbound.length = 0;
  const { db, raw } = fakeD1();
  const kv = new Map<string, string>();
  const tokenHash = await hashToken("tok_page_update_secret");
  for (const [id, owner, people] of [["team", 7, true], ["open", 7, false], ["theirs", 8, true]] as const) {
    const meta = { id, title: id, size: 10, tokenHash, pin: null, reads: null, readCount: 0, permanent: true, createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId: owner, project: null, ...(people ? { access: "people" } : {}) };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
    if (people) await replaceAccessList(db, id, owner, ENTRIES, NOW);
  }
  raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (7, 'owner@x.test', 'Olive Owner', 'olive', '2026-01-01')").run();
  const pushes: Array<Record<string, any>> = [];
  const room = new PageRoom(fakeRoomState() as never, {});
  const env = {
    DB: db, PAGES_KV: fakeKv(kv), SESSION_SECRET: SECRET, SOURCES_KEY: "test-sources-key-0123456789", SITE_ORIGIN: SITE,
    PAGE_ROOM: {
      idFromName: (n: string) => n,
      get: (n: string) => ({
        fetch: async (url: string, init?: RequestInit) => {
          if (url.endsWith("/push")) pushes.push({ page: n, ...(JSON.parse(String(init?.body)) as Record<string, unknown>) });
          return room.fetch(new Request(url, init));
        },
      }),
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const uid = c.req.header("X-Test-User");
    c.set("user" as never, (uid ? { id: Number(uid), login: `u${uid}`, email: null, name: null } : null) as never);
    c.set("via" as never, (uid ? (c.req.header("X-Test-Via") ?? "cookie") : null) as never);
    await next();
  });
  app.route("/api", sources);
  app.route("/", sourceConnect);
  app.route("/", dataPanel);
  app.route("/", viewerSources);
  app.route("/", pageDb);
  let ip = 0;
  const fetchApp = (path: string, init: RequestInit & { user?: number; cookie?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", `198.51.100.${++ip % 250}`);
    if (init.user !== undefined) headers.set("X-Test-User", String(init.user));
    if (init.cookie !== undefined) headers.set("Cookie", init.cookie);
    return app.fetch(new Request(`${SITE}${path}`, { ...init, headers }), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
  };
  const owner = (method: string, path: string, body?: unknown, user = 7) =>
    fetchApp(path, { method, user, headers: { "X-Aired-Request": "1", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const nowSec = () => Math.floor(Date.now() / 1000);
  const gate = async (page = "team", entries = ENTRIES) => pageGate(SECRET, page, gateMaterial(null, "people", entries));
  const vid = (email: string, page = "team") => emailViewerId(SECRET, page, email);
  const dbToken = async (email: string, page = "team", entries = ENTRIES) =>
    mintDbToken(SECRET, page, { id: await vid(email, page), kind: "email", email, name: null }, nowSec() + 3600, await gate(page, entries));
  const acc = async (email: string, page = "team") => `acc_${page}=${await accessCookieValue(SECRET, page, email, nowSec() + 3600)}`;
  /** The page's code calling aired.sources / aired.data for a per-viewer source. */
  const vsource = async (token: string, body: Record<string, unknown>, page = "team", path = "vsource") => {
    const res = await fetchApp(`/c/${page}/${path}`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ token, ...body }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  /** aired's own page for the viewer: GET it, and the nonce its forms carry. */
  const viewerPage = async (cookie: string, name = "issues", page = "team") => {
    const res = await fetchApp(`/p/${page}/source/${name}`, { cookie });
    const html = await res.text();
    return { res, html, nonce: /name="nonce" value="([^"]+)"/.exec(html)?.[1] ?? "" };
  };
  const post = (cookie: string, form: Record<string, string>, name = "issues", page = "team", origin = SITE) =>
    fetchApp(`/p/${page}/source/${name}`, { method: "POST", cookie, headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  /** The whole connect: consent page, Connect, the server's sign-in as `atServer`, back to aired in the same browser. */
  const connect = async (email: string, opts: { atServer?: string; name?: string; browserCookie?: (cid: string, binding: string) => string } = {}) => {
    const cookie = await acc(email);
    const { nonce } = await viewerPage(cookie, opts.name);
    const started = await post(cookie, { nonce, action: "connect" }, opts.name);
    assert.equal(started.status, 303, await started.clone().text());
    const setCookie = started.headers.get("Set-Cookie") ?? "";
    const m = /aired_vf_(con_[A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)/.exec(setCookie)!;
    const a = approve(started.headers.get("Location")!, opts.atServer ?? email);
    const back = await fetchApp(`${a.cb}?code=${a.code}&state=${a.state}`, { cookie: opts.browserCookie ? opts.browserCookie(m[1]!, m[2]!) : `aired_vf_${m[1]}=${m[2]}` });
    return { started, back, cid: m[1]!, binding: m[2]!, setCookie };
  };
  const panelToken = async (owner = false) => mintPanelToken(SECRET, "team", nowSec() + 3600, await gate(), owner ? 7 : null, "p");
  return { db, raw, env, fetchApp, owner, dbToken, acc, vid, vsource, viewerPage, post, connect, panelToken, pushes, room, gate };
}

type T = Awaited<ReturnType<typeof setup>>;
const perViewer = (config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ name: "issues", kind: "mcp", config: { server: SERVER, tool: "my_issues", arguments: { state: "open" }, per_viewer: true, ...config }, ...extra });
const json = async (res: Response) => (await res.json()) as Record<string, any>;
const noSecrets = (text: string, label: string) => {
  for (const w of SECRET_WORDS) assert.ok(!text.includes(w), `${label} carries a viewer's row (${w})`);
};

async function addSource(t: T, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const res = await t.owner("POST", "/api/pages/team/sources", perViewer(config, extra));
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json()));
  return (await json(res)).source as Record<string, any>;
}

// --- Setup rules ---------------------------------------------------------------------------

test("setup: only on a page shared with named people; OAuth only, no owner connection or confirmation, no schedule; it never runs as the owner", async () => {
  const t = await setup();
  const refused = async (page: string, body: Record<string, unknown>, code: string, field?: RegExp) => {
    const res = await t.owner("POST", `/api/pages/${page}/sources`, body);
    const j = await json(res);
    assert.equal(res.status, 400, JSON.stringify(j));
    assert.equal(j.error.code, code, JSON.stringify(j));
    if (field) assert.match(String(j.error.field ?? j.error.message), field);
  };
  await refused("open", perViewer(), "named_people_only");
  await refused("team", perViewer({ confirm_read_only: true }), "invalid_input", /confirm_read_only/);
  await refused("team", perViewer({ connection: "con_aaaaaaaaaaaa" }), "invalid_input", /connection/);
  await refused("team", perViewer({ auth: "token" }, { secrets: { token: "x" } }), "invalid_input", /auth/);
  await refused("team", perViewer({ auth: "none" }), "invalid_input", /auth/);
  await refused("team", perViewer({ scope: "read write" }), "invalid_input", /scope/);
  await refused("team", perViewer({ viewer_rows: "everyone" }), "invalid_input", /viewer_rows/);
  await refused("team", perViewer({}, { schedule: "daily" }), "invalid_input", /schedule/);
  await refused("team", { name: "x", kind: "mcp", config: { server: SERVER, tool: "my_issues", viewer_rows: "page" } }, "invalid_input", /viewer_rows/);

  const s = await addSource(t, { viewer_rows: "page" }, { stale_after: 3600 });
  assert.equal(s.schedule, "manual");
  assert.equal(s.config.auth, "oauth");
  assert.equal(s.config.per_viewer, true);
  assert.equal(s.config.viewer_rows, "page");
  assert.equal(s.config.connection, undefined, "no owner connection is picked");
  assert.deepEqual(s.per_viewer.viewers, { connected: 0, ok: 0, error: 0, reconnect: 0, last_run_at: null });
  assert.match(s.summary, /each viewer's own account/);
  assert.equal(outbound.length, 0, "adding it calls nobody: there's no owner run");
  // Never as the owner: not by hand, not by the cron, not on open.
  const refresh = await t.owner("POST", `/api/pages/team/sources/${s.id}/refresh`);
  assert.equal(refresh.status, 409);
  assert.equal((await json(refresh)).error.code, "per_viewer");
  assert.deepEqual(await runSource(t.env as never, s.id, "manual"), { status: "skipped", reason: "per_viewer" });
  t.raw.prepare("UPDATE page_sources SET next_run_at = ? WHERE id = ?").run(Date.now() - 1000, s.id);
  assert.equal((await dueSources(t.db, Date.now(), 30, 5)).length, 0, "the cron never picks it");
  assert.equal((await staleSources(t.db, "team", Date.now(), 3)).length, 0, "opening the page doesn't run it as the owner");
  assert.equal(await refreshStaleOnOpen(t.env as never, "team"), 0);
  const all = await json(await t.owner("POST", "/api/pages/team/sources/refresh"));
  assert.deepEqual(all.results, []);
  assert.equal(outbound.length, 0);
  // Testing it uses the owner's own sign-in, never a viewer's: none yet.
  const test1 = await t.owner("POST", "/api/pages/team/sources/test", { source_id: s.id });
  assert.equal((await json(test1)).error.code, "connect_required");
});

// --- The viewer flow and isolation -----------------------------------------------------------

test("viewers: each connects their own account and gets only their own rows; nobody else does, by any route", async () => {
  const t = await setup();
  const s = await addSource(t, { viewer_rows: "page" });
  const aliceToken = await t.dbToken(ALICE);
  const bobToken = await t.dbToken(BOB);

  // Before connecting: the page's code learns where to connect, nothing else.
  const before = await t.vsource(aliceToken, { name: "issues" });
  assert.equal(before.status, 200);
  assert.equal(before.body.connected, false);
  assert.equal(before.body.status, "not_connected");
  assert.equal(before.body.connect_url, `${SITE}/p/team/source/issues`);
  assert.equal(before.body.rows, null);

  // The consent page, on aired, names the owner and the app, and says who sees the rows.
  const page = await t.viewerPage(await t.acc(ALICE));
  assert.equal(page.res.status, 200);
  assert.match(page.html, /<b>Olive Owner<\/b> asks to show your <b>mcp\.example\.com<\/b> data on this page\./);
  // Who gets access is said plainly: the server's domain, which aired can't vouch for.
  assert.match(page.html, /<b>example\.com<\/b> receives access to your <b>mcp\.example\.com<\/b> account each time this page refreshes\. aired can't control what example\.com does with it\./);
  assert.match(page.html, /<b>Unverified app\.<\/b> aired doesn't know who runs <b>mcp\.example\.com<\/b>/);
  assert.match(page.html, /aired itself never shows your rows to Olive Owner/);
  assert.ok(!page.html.includes("Only you will see it"), "no promise aired can't keep about the server's side");
  assert.match(page.html, /page's own code, which Olive Owner wrote, gets your rows/, "rows mode page says the page's code gets them");
  assert.match(page.res.headers.get("Content-Security-Policy") ?? "", /default-src 'none'/);
  assert.ok(!/<script/i.test(page.html), "no scripts on aired's own page");

  const a = await t.connect(ALICE);
  assert.equal(a.back.status, 303, await a.back.clone().text());
  assert.equal(a.back.headers.get("Location"), "/p/team/source/issues?connected=1");
  assert.match(a.back.headers.get("Set-Cookie") ?? "", /aired_vf_con_[^=]+=;.*Max-Age=0/, "the one-use cookie is cleared");
  const b = await t.connect(BOB);
  assert.equal(b.back.status, 303);

  // Each viewer's own rows, fetched with their own token.
  const ra = await t.vsource(aliceToken, { name: "issues" });
  const rb = await t.vsource(bobToken, { name: "issues" });
  assert.deepEqual(ra.body.rows.map((r: any) => r.id), ["A-1", "A-2"]);
  assert.deepEqual(rb.body.rows.map((r: any) => r.id), ["B-1"]);
  assert.equal(ra.body.connected, true);
  noSecrets(JSON.stringify(ra.body).replace(/alice secret plan|alice salary review/g, ""), "Alice's answer");
  const calls = mcp.calls.filter((c) => c.name === "my_issues");
  assert.ok(calls.every((c) => /^Bearer at_(alice|bob)_/.test(c.auth ?? "")), "every call uses a viewer's own token");
  assert.deepEqual(calls[0]!.args, { state: "open" }, "with the owner's arguments");

  // Carol hasn't connected: she sees nothing, and there's no way to ask for someone else's.
  const carol = await t.vsource(await t.dbToken(CAROL), { name: "issues" });
  assert.equal(carol.body.connected, false);
  assert.equal(carol.body.rows, null);
  const sneaky = await t.vsource(await t.dbToken(CAROL), { name: "issues", viewer: await t.vid(ALICE), email: ALICE, viewer_id: await t.vid(ALICE) });
  assert.equal(sneaky.body.rows, null, "a body naming another viewer changes nothing");
  // A token for one email can't carry another's viewer id.
  const forged = await mintDbToken(SECRET, "team", { id: await t.vid(ALICE), kind: "email", email: CAROL, name: null }, Math.floor(Date.now() / 1000) + 3600, await t.gate());
  assert.equal((await t.vsource(forged, { name: "issues" })).status, 403);
  const tampered = aliceToken.slice(0, -3) + (aliceToken.endsWith("A") ? "BBB" : "AAA");
  assert.equal((await t.vsource(tampered, { name: "issues" })).status, 403);
  // Alice's token is for this page only.
  assert.equal((await t.vsource(aliceToken, { name: "issues" }, "theirs")).status, 403);
  // An anonymous viewer (or "save as you") token: named people only.
  const anon = await mintDbToken(SECRET, "team", { id: "a".repeat(22), kind: "anonymous", email: null, name: null }, Math.floor(Date.now() / 1000) + 3600, await t.gate());
  assert.equal((await t.vsource(anon, { name: "issues" })).body.code, "named_people_only");

  // The owner: counts only, on every owner route.
  const view = await json(await t.owner("GET", `/api/pages/team/sources/${s.id}`));
  assert.equal(view.source.per_viewer.viewers.connected, 2);
  assert.equal(view.source.per_viewer.viewers.ok, 2);
  assert.equal(view.source.rows, null);
  assert.deepEqual(view.source.columns, []);
  noSecrets(JSON.stringify(view), "the owner's source view");
  const list = await t.owner("GET", "/api/pages/team/sources");
  noSecrets(await list.text(), "the owner's source list");
  const runs = await t.owner("GET", `/api/pages/team/sources/${s.id}/runs`);
  noSecrets(await runs.text(), "the owner's run history");
  assert.equal((await json(await t.owner("GET", "/api/sources/connections"))).connections.length, 0, "viewers' sign-ins never show in the owner's");
  assert.equal(await countConnections(t.db, 7), 0, "nor count against the owner's limit");
  const vcons = t.raw.prepare("SELECT id FROM source_connections WHERE principal_kind = 'viewer'").all() as Array<{ id: string }>;
  assert.equal(vcons.length, 2);
  assert.equal((await t.owner("GET", `/api/sources/connections/${vcons[0]!.id}`)).status, 404);
  assert.equal((await t.owner("DELETE", `/api/sources/connections/${vcons[0]!.id}`)).status, 404, "the owner can't touch a viewer's sign-in");
  // The owner's own test can't reach a viewer's token either.
  const test1 = await t.owner("POST", "/api/pages/team/sources/test", { source_id: s.id });
  assert.equal((await json(test1)).error.code, "connect_required");
  // The owner opening aired's page sees what it is, not anyone's rows.
  const ownerPage = await t.fetchApp("/p/team/source/issues", { user: 7 });
  const ownerHtml = await ownerPage.text();
  assert.equal(ownerPage.status, 200);
  assert.match(ownerHtml, /never what came back/);
  noSecrets(ownerHtml, "the owner on aired's page");

  // Page datasets, the Data panel, its downloads and the public dataset route: nothing of anyone's.
  assert.deepEqual(await listPageDatasets(t.db, "team"), [], "no page dataset: exports and MCP query_page_data read only those");
  const panel = await t.fetchApp("/c/team/sources", { method: "POST", body: JSON.stringify({ token: await t.panelToken(true) }) });
  const panelJson = await json(panel);
  assert.equal(panelJson.datasets[0].per_viewer, true);
  assert.equal(panelJson.datasets[0].csv_url, null);
  noSecrets(JSON.stringify(panelJson), "the owner's Data panel");
  const viewerPanel = await t.fetchApp("/c/team/sources", { method: "POST", body: JSON.stringify({ token: await t.panelToken(false) }) });
  noSecrets(await viewerPanel.text(), "a viewer's Data panel");
  const dlToken = await mintPanelToken(SECRET, "team", Math.floor(Date.now() / 1000) + 600, await t.gate(), 7, "d");
  const dl = await t.fetchApp(`/c/team/dl/issues.csv?t=${encodeURIComponent(dlToken)}`);
  assert.equal(dl.status, 404, "no CSV of anyone's rows");
  const { mintViewerToken } = await import("../src/lib/collect-token.ts");
  const vt = await mintViewerToken(SECRET, "team", "x".repeat(22), Math.floor(Date.now() / 1000) + 600, await t.gate());
  const ds = await t.fetchApp("/c/team/dataset", { method: "POST", body: JSON.stringify({ token: vt, name: "issues" }) });
  const dsJson = await json(ds);
  assert.equal(dsJson.per_viewer, true);
  assert.equal(dsJson.value, null);

  // aired's page for Alice: her rows, never Bob's.
  const mine = await t.viewerPage(await t.acc(ALICE));
  assert.match(mine.html, /alice secret plan/);
  assert.ok(!mine.html.includes("bob medical leave"));
  const bobs = await t.viewerPage(await t.acc(BOB));
  assert.match(bobs.html, /bob medical leave/);
  assert.ok(!bobs.html.includes("alice secret plan"));

  // Pushes: a signal to one viewer, never rows.
  const vpushes = t.pushes.filter((p) => p.t === "vsource");
  assert.ok(vpushes.length >= 2);
  for (const p of vpushes) {
    assert.deepEqual(Object.keys(p).sort(), ["name", "page", "t", "v", "viewer"]);
    noSecrets(JSON.stringify(p), "a push");
  }
  const ids = new Set([await t.vid(ALICE), await t.vid(BOB)]);
  assert.ok(vpushes.every((p) => ids.has(p.viewer) && p.page === "team"), "each push names the one viewer whose rows changed");
  // Logs never carry anyone's rows.
  noSecrets(logged.join("\n"), "the logs");
});

test("the room: a viewer's signal reaches only that viewer's sockets, and carries no rows", () => {
  const room = new PageRoom(fakeRoomState() as never, {});
  const tab = (sub: string | null) => {
    const ws = new FakeSocket();
    room.accept(ws as unknown as WebSocket, { sub, kind: sub ? "email" : null, name: null });
    ws.sent = [];
    return ws;
  };
  const alice1 = tab("e_" + "a".repeat(20));
  const alice2 = tab("e_" + "a".repeat(20));
  const bob = tab("e_" + "b".repeat(20));
  const watcher = tab(null);
  assert.equal(room.push({ t: "vsource", name: "issues", v: 3, viewer: "e_" + "a".repeat(20) }), 2);
  assert.deepEqual(alice1.messages(), [{ t: "vsource", name: "issues", v: 3 }], "no viewer id in the message, no rows");
  assert.equal(alice2.messages().length, 1);
  assert.equal(bob.messages().length, 0);
  assert.equal(watcher.messages().length, 0);
  assert.equal(room.push({ t: "vsource", name: "issues", v: 4, viewer: "bad id" }), 0);
});

test("rows mode private: the page's code learns only whether the viewer is connected; aired's page shows the rows", async () => {
  const t = await setup();
  await addSource(t);
  const page = await t.viewerPage(await t.acc(ALICE));
  assert.match(page.html, /aired itself never shows your rows to Olive Owner or to anyone else on the list, and doesn't hand them to the page's own code/);
  assert.ok(!page.html.includes("page's own code, which Olive Owner wrote, gets your rows"), "no page-code warning in private mode");
  await t.connect(ALICE);
  const r = await t.vsource(await t.dbToken(ALICE), { name: "issues" });
  assert.equal(r.body.connected, true);
  assert.equal(r.body.rows_mode, "private");
  assert.equal(r.body.status, "connected");
  assert.equal(r.body.updated_at, null);
  assert.equal(r.body.rows, null);
  // A failing run looks the same to the page's code: ok or error would be a fact about the data.
  mcp.tools = [{ name: "my_issues", annotations: { readOnlyHint: false } }];
  const failed = await t.vsource(await t.dbToken(ALICE), { name: "issues", refresh: true });
  assert.deepEqual([failed.body.status, failed.body.error, failed.body.connected], ["connected", null, true]);
  resetMcp();
  assert.equal(r.body.meta, null);
  noSecrets(JSON.stringify(r.body), "the page's code in private mode");
  const mine = await t.viewerPage(await t.acc(ALICE));
  assert.match(mine.html, /alice secret plan/);
});

// --- OAuth bound to the viewer and their browser -------------------------------------------

test("connect: bound to the viewer's gate cookie, aired's own form, and the browser that started it", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  // No gate cookie: to the page's gate. A cookie for someone not on the list: the same.
  assert.equal((await t.fetchApp("/p/team/source/issues")).status, 303);
  assert.equal((await t.fetchApp("/p/team/source/issues", { cookie: await t.acc("mallory@x.test") })).status, 303);
  // The form: only from aired itself, with a nonce for this viewer.
  const cookie = await t.acc(ALICE);
  const { nonce } = await t.viewerPage(cookie);
  assert.equal((await t.post(cookie, { nonce, action: "connect" }, "issues", "team", "null")).status, 403, "the page's sandboxed code sends Origin: null");
  assert.equal((await t.post(cookie, { nonce: "1.xxxxxxxxxxxxxxxxxxxxxxxx", action: "connect" })).status, 403);
  const bobNonce = (await t.viewerPage(await t.acc(BOB))).nonce;
  assert.equal((await t.post(cookie, { nonce: bobNonce, action: "connect" })).status, 403, "Bob's nonce isn't Alice's");

  // Bob starts a sign-in and sends the link to Alice; Alice approves at the server.
  // Her browser doesn't hold Bob's flow cookie: nothing is saved, and Bob gets nothing.
  const bobCookie = await t.acc(BOB);
  const started = await t.post(bobCookie, { nonce: bobNonce, action: "connect" });
  assert.equal(started.status, 303);
  const link = approve(started.headers.get("Location")!, ALICE);
  const victim = await t.fetchApp(`${link.cb}?code=${link.code}&state=${link.state}`, { cookie: await t.acc(ALICE) });
  assert.equal(victim.status, 403);
  assert.match(await victim.text(), /started in another browser/);
  assert.equal(as.n, 0, "the code was never traded for a token");
  const row = t.raw.prepare("SELECT status FROM source_connections WHERE principal_kind = 'viewer'").get() as { status: string };
  assert.equal(row.status, "pending");
  assert.equal((await t.vsource(await t.dbToken(BOB), { name: "issues" })).body.connected, false);
  // The state is spent: the right browser can't finish it later either.
  const m = /aired_vf_(con_[A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)/.exec(started.headers.get("Set-Cookie")!)!;
  const late = await t.fetchApp(`${link.cb}?code=${link.code}&state=${link.state}`, { cookie: `aired_vf_${m[1]}=${m[2]}` });
  assert.equal(late.status, 410);

  // Another flow's cookie in the same browser doesn't count.
  const wrongCookie = await t.connect(ALICE, { browserCookie: (_cid, binding) => `aired_vf_con_someoneelse=${binding}` });
  assert.equal(wrongCookie.back.status, 403);

  // The person leaves the list while signing in: nothing is kept.
  const c2 = await t.acc(CAROL);
  const n2 = (await t.viewerPage(c2)).nonce;
  const s2 = await t.post(c2, { nonce: n2, action: "connect" });
  const m2 = /aired_vf_(con_[A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)/.exec(s2.headers.get("Set-Cookie")!)!;
  await replaceAccessList(t.db, "team", 7, [ALICE, BOB], Date.now());
  const l2 = approve(s2.headers.get("Location")!, CAROL);
  const gone = await t.fetchApp(`${l2.cb}?code=${l2.code}&state=${l2.state}`, { cookie: `aired_vf_${m2[1]}=${m2[2]}` });
  assert.equal(gone.status, 403);
  assert.equal(as.n, 0);

  // The right browser finishes it.
  const ok = await t.connect(ALICE);
  assert.equal(ok.back.status, 303);
  assert.equal((await t.vsource(await t.dbToken(ALICE, "team", [ALICE, BOB]), { name: "issues" })).body.connected, true);
});

test("connect: a server whose sign-in is run by another site is refused for viewers", async () => {
  const t = await setup();
  await addSource(t, { server: "https://mcp.elsewhere.example.net/mcp" });
  const cookie = await t.acc(ALICE);
  const { nonce } = await t.viewerPage(cookie);
  const res = await t.post(cookie, { nonce, action: "connect" });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /sends sign-ins to another site \(auth\.example\.com\)/);
  assert.equal(as.registered, 0);
});

// --- The owner changing what viewers agreed to ------------------------------------------------

test("owner changes: new arguments, transform, server or rows mode drop every viewer's token (revoked) and rows first; a description doesn't", async () => {
  const t = await setup();
  const s = await addSource(t, { viewer_rows: "private" });
  await t.connect(ALICE);
  await t.connect(BOB);
  assert.equal((await viewerCounts(t.db, s.id)).connected, 2);

  // A description is harmless.
  const d = await json(await t.owner("PATCH", `/api/pages/team/sources/${s.id}`, { description: "My issues" }));
  assert.equal(d.viewers_disconnected, 0);
  assert.equal((await viewerCounts(t.db, s.id)).connected, 2);

  // A transform is a new agreement too: reshaping freely would let the owner ask yes/no questions about the rows.
  const tr = await json(await t.owner("PATCH", `/api/pages/team/sources/${s.id}`, { transform: { fields: ["id"] } }));
  assert.equal(tr.viewers_disconnected, 2);
  assert.equal((await viewerCounts(t.db, s.id)).connected, 0);
  await t.connect(ALICE);
  await t.connect(BOB);
  // The consent page says the rows are reshaped.
  assert.match((await t.viewerPage(await t.acc(CAROL))).html, /reshaped before they/);

  // The owner widens the arguments to read more: every token goes, revoked at the server.
  const before = as.revoked.length;
  const changed = await json(await t.owner("PATCH", `/api/pages/team/sources/${s.id}`, { config: { ...perViewer().config, viewer_rows: "private", arguments: { state: "all", include: "private" } } }));
  assert.equal(changed.viewers_disconnected, 2);
  assert.equal((await viewerCounts(t.db, s.id)).connected, 0);
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get()!.n, 0);
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM viewer_sources").get()!.n, 0);
  assert.equal(as.revoked.length - before, 2);
  assert.ok(as.revoked.every((tok) => tok.startsWith("at_")), "only access tokens: revoking a refresh token could end the person's grant to aired's shared app everywhere");
  // The page's code learns they must connect again; nothing ran with the old consent.
  const callsBefore = mcp.calls.length;
  const r = await t.vsource(await t.dbToken(ALICE), { name: "issues" });
  assert.equal(r.body.connected, false);
  assert.equal(mcp.calls.length, callsBefore);

  // Rows mode private → page is a new agreement too.
  await t.connect(ALICE);
  const toPage = await json(await t.owner("PATCH", `/api/pages/team/sources/${s.id}`, { config: { ...perViewer().config, arguments: { state: "all", include: "private" }, viewer_rows: "page" } }));
  assert.equal(toPage.viewers_disconnected, 1);
  // Leaving per-viewer mode drops them as well (and never hands their tokens to the owner).
  await t.connect(ALICE);
  const off = await t.owner("PATCH", `/api/pages/team/sources/${s.id}`, { config: { server: SERVER, tool: "my_issues", auth: "none" } });
  assert.equal(off.status, 200, JSON.stringify(await off.clone().json()));
  assert.equal((await json(off)).viewers_disconnected, 1);
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get()!.n, 0);
});

test("a run refuses a token whose consent doesn't match the source as it is now", async () => {
  const t = await setup();
  const s = await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  // Change the arguments behind the API's back (as a bug or a direct write would).
  t.raw.prepare("UPDATE page_sources SET config = json_set(config, '$.arguments', json('{\"state\":\"all\"}')) WHERE id = ?").run(s.id);
  const source = (await getSource(t.db, "team", s.id))!;
  const calls = mcp.calls.length;
  const revoked = as.revoked.length;
  const r = await runViewerSource(t.env as never, source, await t.vid(ALICE), "manual");
  assert.deepEqual(r, { status: "skipped", reason: "not_connected" });
  assert.equal(mcp.calls.length, calls, "the tool was never called");
  // That token is gone for good (revoked): switching the settings back can't revive it.
  assert.equal(await getViewerSource(t.db, "team", s.id, await t.vid(ALICE)), null);
  assert.equal(t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get()!.n, 0);
  assert.equal(as.revoked.length - revoked, 1);
  void consentHash;
});

// --- Deleting tokens ------------------------------------------------------------------------

test("tokens are deleted on disconnect (revoked), when the viewer leaves the list, when the page stops being shared with people, and with the source or page", async () => {
  const t = await setup();
  const s = await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  await t.connect(BOB);
  await t.connect(CAROL);
  const count = () => (t.raw.prepare("SELECT COUNT(*) AS n FROM viewer_sources WHERE connection_id IS NOT NULL").get() as { n: number }).n;
  const cons = () => (t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get() as { n: number }).n;
  assert.equal(count(), 3);

  // Disconnect from the page's code: Carol's token goes, revoked at the server.
  const out = await t.vsource(await t.dbToken(CAROL), { name: "issues" }, "team", "vsource/disconnect");
  assert.equal(out.body.disconnected, true);
  assert.equal(count(), 2);
  assert.equal(cons(), 2);
  assert.match(as.revoked.at(-1)!, /^at_carol_/);
  // And from aired's own page.
  await t.connect(CAROL);
  const c = await t.acc(CAROL);
  const { nonce } = await t.viewerPage(c);
  assert.equal((await t.post(c, { nonce, action: "disconnect" })).status, 303);
  assert.equal(count(), 2);

  // Bob leaves the list: his token and rows go at once; Alice keeps hers.
  await replaceAccessList(t.db, "team", 7, [ALICE, CAROL], Date.now());
  assert.equal(await pruneViewersOffList(t.env as never, "team"), 1);
  assert.equal(await getViewerSource(t.db, "team", s.id, await t.vid(BOB)), null);
  assert.ok(await getViewerSource(t.db, "team", s.id, await t.vid(ALICE)));
  assert.equal(cons(), 1);
  // A domain on the list keeps the people it covers.
  await replaceAccessList(t.db, "team", 7, ["@x.test"], Date.now());
  assert.equal(await pruneViewersOffList(t.env as never, "team"), 0);

  // The page isn't "only these people" any more: everyone's go.
  t.raw.prepare("UPDATE pages SET access = NULL WHERE id = 'team'").run();
  await clearAccessList(t.db, "team");
  assert.equal(await pruneViewersOffList(t.env as never, "team"), 1);
  assert.equal(count(), 0);
  assert.equal(cons(), 0);

  // Removing the source, and deleting the page.
  t.raw.prepare("UPDATE pages SET access = 'people' WHERE id = 'team'").run();
  await replaceAccessList(t.db, "team", 7, ENTRIES, Date.now());
  await t.connect(ALICE);
  const del = await t.owner("DELETE", `/api/pages/team/sources/${s.id}`);
  assert.equal(del.status, 200);
  assert.equal(count(), 0);
  assert.equal(cons(), 0);
  const s2 = await addSource(t);
  await t.connect(BOB);
  await dropPageViewers(t.env, "team");
  assert.equal(count(), 0);
  assert.equal(cons(), 0);

  // Housekeeping: a month unused, a page that changed owner, a source that's gone.
  await t.connect(ALICE);
  t.raw.prepare("UPDATE viewer_sources SET last_used_at = ?").run(Date.now() - VIEWER_IDLE_MS - 1000);
  assert.equal(await pruneViewerSources(t.env as never, Date.now()), 1);
  assert.equal(count(), 0);
  await t.connect(BOB);
  t.raw.prepare("UPDATE pages SET owner_id = 9 WHERE id = 'team'").run();
  assert.equal(await pruneViewerSources(t.env as never, Date.now()), 1);
  assert.equal(cons(), 0);
  void s2;
});

// --- Limits -------------------------------------------------------------------------------

test("limits: viewers per page, runs per viewer per hour, and runs per page per hour; cached for stale_after", async () => {
  const t = await setup();
  const saved = { ...SOURCE_LIMITS.free };
  try {
    SOURCE_LIMITS.free.viewersPerPage = 2;
    SOURCE_LIMITS.free.viewerRunsPerHour = 3;
    await addSource(t, { viewer_rows: "page" }, { stale_after: 3600 });
    await t.connect(ALICE);
    await t.connect(BOB);
    // A third person: the page is full on the owner's plan.
    const c = await t.acc(CAROL);
    const { nonce } = await t.viewerPage(c);
    const full = await t.post(c, { nonce, action: "connect" });
    assert.equal(full.status, 409);
    assert.match(await full.text(), /room for 2 people/);
    // Opening again within stale_after uses the cache: no call.
    const calls = mcp.calls.length;
    const token = await t.dbToken(ALICE);
    await t.vsource(token, { name: "issues" });
    await t.vsource(token, { name: "issues" });
    assert.equal(mcp.calls.length, calls, "cached");
    // Refreshes count: connect's run was 1 of 3 this hour.
    assert.equal((await t.vsource(token, { name: "issues", refresh: true })).body.refresh, undefined);
    assert.equal((await t.vsource(token, { name: "issues", refresh: true })).body.refresh, undefined);
    const limited = await t.vsource(token, { name: "issues", refresh: true });
    assert.deepEqual(limited.body.refresh, { status: "skipped", reason: "rate_limited" });
    assert.equal(limited.body.rows.length, 2, "the last good rows stay");
    // Per page per hour, every viewer together.
    SOURCE_LIMITS.free.viewerRunsPerHour = 100;
    SOURCE_LIMITS.free.pageViewerRunsPerHour = 0;
    const page = await t.vsource(await t.dbToken(BOB), { name: "issues", refresh: true });
    assert.deepEqual(page.body.refresh, { status: "skipped", reason: "page_limit" });
    // The per-host caps: another owner's busy runs don't block this owner; this owner's own share does; so does the global cap.
    SOURCE_LIMITS.free.pageViewerRunsPerHour = 1000;
    const lease = (owner: number, i: number) => t.raw.prepare("INSERT INTO viewer_sources (page_id, source_id, viewer_id, owner_id, email, consent, host, lease_until, last_used_at, created_at, updated_at) VALUES ('other', 'src_x', ?, ?, 'z@x', 'c', 'mcp.example.com', ?, 0, 0, 0)").run(`e_${String(owner)}${String(i).padStart(19, "0")}`, owner, Date.now() + 60_000);
    for (let i = 0; i < 6; i++) lease(8, i);
    const others = await t.vsource(await t.dbToken(BOB), { name: "issues", refresh: true });
    assert.equal(others.body.refresh, undefined, "six of another owner's runs at once don't block this owner");
    t.raw.prepare("UPDATE viewer_sources SET lease_until = ? WHERE viewer_id = ?").run(Date.now() + 60_000, await t.vid(ALICE));
    lease(7, 0);
    const own = await t.vsource(await t.dbToken(BOB), { name: "issues", refresh: true });
    assert.deepEqual(own.body.refresh, { status: "skipped", reason: "host_busy" }, "this owner's share (2) is taken");
    t.raw.prepare("DELETE FROM viewer_sources WHERE owner_id = 7 AND page_id = 'other'").run();
    t.raw.prepare("UPDATE viewer_sources SET lease_until = NULL WHERE viewer_id = ?").run(await t.vid(ALICE));
    for (let i = 6; i < 64; i++) lease(8, i);
    const global = await t.vsource(await t.dbToken(BOB), { name: "issues", refresh: true });
    assert.deepEqual(global.body.refresh, { status: "skipped", reason: "host_busy" }, "the host's global backstop (64)");
  } finally {
    Object.assign(SOURCE_LIMITS.free, saved);
  }
});

// --- Read-only, unchanged and stricter ------------------------------------------------------------

test("read-only: only a tool the server marks read-only runs with a viewer's token, checked every run", async () => {
  const t = await setup();
  const unmarked = await addSource(t, { tool: "search_unmarked", viewer_rows: "page" });
  const a = await t.connect(ALICE);
  assert.equal(a.back.status, 303);
  const r = await t.vsource(await t.dbToken(ALICE), { name: "issues" });
  assert.equal(r.body.status, "error");
  assert.match(r.body.error, /doesn't say whether search_unmarked only reads/);
  assert.ok(!mcp.calls.some((c) => c.name === "search_unmarked"), "never called");
  await t.owner("DELETE", `/api/pages/team/sources/${unmarked.id}`);

  // A tool that stops being read-only after viewers connected is refused at the next run.
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  mcp.tools = [{ name: "my_issues", annotations: { readOnlyHint: false } }];
  const calls = mcp.calls.length;
  const again = await t.vsource(await t.dbToken(ALICE), { name: "issues", refresh: true });
  assert.equal(again.body.status, "error");
  assert.match(again.body.error, /isn't read-only/);
  assert.equal(mcp.calls.length, calls);
});

// --- The runtime -------------------------------------------------------------------------------

test("runtime: aired.sources gets the data layer; connect opens aired's page; subscribe(name) switches to the viewer's own state", () => {
  assert.ok(usesDataLayer(`<script>aired.sources.connect("issues")</script>`));
  const js = collectRuntime({ enabled: true, origin: SITE, id: "team", token: "t", viewer: "v", db: { token: "d1.x", viewer: { id: "e_x", kind: "email", email: ALICE, name: null } } });
  assert.ok(js.includes(`"page":"https://aired.test/p/team"`));
  assert.ok(js.includes(`window.open(C.page+"/source/"+encodeURIComponent(name),"_blank","noopener")`), "no handle back to aired's tab");
  assert.ok(js.includes(`post("vsource",D.token,`), "per-viewer calls carry the db token");
  assert.ok(js.includes(`if(j.per_viewer){s.pv=true;return pullViewer(name)}`));
  assert.ok(js.includes(`CH.on("vsource"`));
});

test("runtime in a browser: aired.data.subscribe(name) gets this viewer's own rows (page mode) through the real routes; private mode gets none", async () => {
  const { Window } = await import("happy-dom");
  const { mintViewerToken } = await import("../src/lib/collect-token.ts");
  for (const mode of ["page", "private"] as const) {
    const t = await setup();
    await addSource(t, { viewer_rows: mode });
    await t.connect(ALICE);
    await t.connect(BOB);
    const window = new Window({ url: `${SITE}/p/team` });
    const w = window as unknown as Record<string, any>;
    window.document.write("<!doctype html><html><body></body></html>");
    // The page's fetches go to the real routes; nothing else is reachable.
    const paths: string[] = [];
    w.fetch = async (url: string, init: { method: string; body: string }) => {
      const u = new URL(url);
      paths.push(u.pathname);
      const res = await t.fetchApp(u.pathname, { method: init.method, headers: { "Content-Type": "text/plain" }, body: init.body });
      return new w.Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } });
    };
    const opened: string[] = [];
    w.open = (u: string) => { opened.push(u); return null; };
    const vt = await mintViewerToken(SECRET, "team", "x".repeat(22), Math.floor(Date.now() / 1000) + 600, await t.gate());
    const js = collectRuntime({ enabled: true, origin: SITE, id: "team", token: vt, viewer: "x".repeat(22), db: { token: await t.dbToken(ALICE), viewer: { id: await t.vid(ALICE), kind: "email", email: ALICE, name: null } } });
    w.eval(/<script>([\s\S]*)<\/script>/.exec(js)![1]!);
    const got = await new Promise<{ rows: any; meta: any }>((resolve) => {
      w.aired.data.subscribe("issues", (rows: unknown, meta: unknown) => resolve({ rows, meta }));
    });
    assert.deepEqual(paths.slice(0, 2), ["/c/team/dataset", "/c/team/vsource"], `${mode}: the dataset route says per-viewer, then the runtime asks for this viewer's state`);
    assert.equal(got.meta.per_viewer, true);
    assert.equal(got.meta.connected, true);
    if (mode === "page") assert.deepEqual(got.rows.map((r: any) => r.id), ["A-1", "A-2"], "Alice's own rows, never Bob's");
    else assert.equal(got.rows, null, "private: the page's code gets no rows");
    const st = await w.aired.sources.status("issues");
    assert.equal(st.connected, true);
    w.aired.sources.connect("issues").catch(() => {});
    assert.deepEqual(opened, [`${SITE}/p/team/source/issues`], "connect opens aired's own page");
    window.happyDOM.abort();
    await window.happyDOM.close();
  }
});

test("review fixes: consent shows arguments and scope; no opener; view limit; read scopes only; the viewer cap holds at the callback", async () => {
  const t = await setup();
  // Scopes asked of viewers must each name read.
  for (const scope of ["repo", "https://www.googleapis.com/auth/drive", "mcp", "issues:read issues:write"]) {
    const res = await t.owner("POST", "/api/pages/team/sources", perViewer({ scope }));
    assert.equal(res.status, 400, scope);
  }
  await addSource(t, { scope: "issues:read", viewer_rows: "private" });
  const page = await t.viewerPage(await t.acc(ALICE));
  assert.match(page.html, /Arguments sent with every call:<\/p><pre[^>]*>\{\n  &quot;state&quot;: &quot;open&quot;\n\}<\/pre>/);
  assert.match(page.html, /Access asked for: <code>issues:read<\/code>/);
  assert.equal(page.res.headers.get("Cross-Origin-Opener-Policy"), "same-origin");
  assert.equal(page.res.headers.get("Cross-Origin-Resource-Policy"), "same-origin");

  // Two sign-ins started while one place is left: the second to come back is refused, its token deleted.
  const saved = { ...SOURCE_LIMITS.free };
  try {
    SOURCE_LIMITS.free.viewersPerPage = 1;
    const start = async (email: string) => {
      const cookie = await t.acc(email);
      const { nonce } = await t.viewerPage(cookie);
      const res = await t.post(cookie, { nonce, action: "connect" });
      const m = /aired_vf_(con_[A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)/.exec(res.headers.get("Set-Cookie")!)!;
      return { res, flow: `aired_vf_${m[1]}=${m[2]}`, email };
    };
    const a = await start(ALICE);
    const b = await start(BOB);
    const finish = async (s: Awaited<ReturnType<typeof start>>) => {
      const l = approve(s.res.headers.get("Location")!, s.email);
      return t.fetchApp(`${l.cb}?code=${l.code}&state=${l.state}`, { cookie: s.flow });
    };
    assert.equal((await finish(a)).status, 303);
    const late = await finish(b);
    assert.equal(late.status, 409);
    assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer' AND status = 'ok'").get() as { n: number }).n, 1);
  } finally {
    Object.assign(SOURCE_LIMITS.free, saved);
  }

  // Past its view limit, the page is gone on aired's own page too.
  t.raw.prepare("UPDATE pages SET reads = 1 WHERE id = 'team'").run();
  t.raw.prepare("INSERT OR REPLACE INTO page_views (page_id, count) VALUES ('team', 5)").run();
  const gone = await t.fetchApp("/p/team/source/issues", { cookie: await t.acc(ALICE) });
  assert.equal(gone.status, 410);
});


// --- Second review round ------------------------------------------------------------------

test("consent: a known provider gets no warning; any other server is an unverified app, named by its domain", async () => {
  assert.ok(isKnownMcpHost("mcp.linear.app") && isKnownMcpHost("MCP.SENTRY.DEV") && isKnownMcpHost("mcp.stripe.com"));
  assert.ok(!isKnownMcpHost("mcp.linear.app.evil.com") && !isKnownMcpHost("linear.app") && !isKnownMcpHost("mcp.example.com"));
  const t = await setup();
  await addSource(t, { server: "https://mcp.linear.app/mcp" });
  const known = await t.viewerPage(await t.acc(ALICE));
  assert.match(known.html, /<b>linear\.app<\/b> receives access to your <b>mcp\.linear\.app<\/b> account each time this page refreshes/);
  assert.ok(!known.html.includes("Unverified app"));
  assert.match(known.html, /the provider's own MCP server/);
});

test("connect: a server that names no scopes (and none set) is refused, so its default access is never granted on a viewer's account", async () => {
  const t = await setup();
  await addSource(t);
  as.noScopes = true;
  const cookie = await t.acc(ALICE);
  const { nonce } = await t.viewerPage(cookie);
  const res = await t.post(cookie, { nonce, action: "connect" });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /doesn&#39;t say what access it grants/);
  assert.equal(as.registered, 0, "aired didn't even register");
});

test("storage: a viewer's rows are sealed in D1 under their principal, and left out of backups", async () => {
  const t = await setup();
  const s = await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  const raw = t.raw.prepare("SELECT rows, meta FROM viewer_sources").get() as { rows: string; meta: string | null };
  assert.match(raw.rows, /^v1\./);
  assert.equal(raw.meta, null);
  noSecrets(raw.rows, "the stored row");
  const row = (await getViewerSource(t.db, "team", s.id, await t.vid(ALICE)))!;
  assert.deepEqual((await openViewerRows(t.env, row))!.rows.map((r: any) => r.id), ["A-1", "A-2"]);
  // Moved under another viewer's key, it doesn't open.
  assert.equal(await openViewerRows(t.env, { ...row, viewerId: await t.vid(BOB) }), null);
  assert.ok(BACKUP_SKIP_TABLES.has("viewer_sources"));
});

test("limits: each connected viewer keeps a fair share of the page's runs an hour", async () => {
  const t = await setup();
  const saved = { ...SOURCE_LIMITS.free };
  try {
    SOURCE_LIMITS.free.viewerRunsPerHour = 100;
    SOURCE_LIMITS.free.pageViewerRunsPerHour = 4;
    await addSource(t, { viewer_rows: "page" });
    await t.connect(ALICE); // 1 of the page's 4
    await t.connect(BOB); // 2 of 4
    const alice = await t.dbToken(ALICE);
    const bob = await t.dbToken(BOB);
    assert.equal((await t.vsource(alice, { name: "issues", refresh: true })).body.refresh, undefined); // 3
    assert.equal((await t.vsource(alice, { name: "issues", refresh: true })).body.refresh, undefined); // 4: used up
    assert.deepEqual((await t.vsource(alice, { name: "issues", refresh: true })).body.refresh, { status: "skipped", reason: "page_limit" }, "Alice is past her share (4 / 2 viewers)");
    assert.equal((await t.vsource(bob, { name: "issues", refresh: true })).body.refresh, undefined, "Bob still has his share although the page's budget is used up");
    assert.deepEqual((await t.vsource(bob, { name: "issues", refresh: true })).body.refresh, { status: "skipped", reason: "page_limit" });
  } finally {
    Object.assign(SOURCE_LIMITS.free, saved);
  }
});

test("private mode: pushes carry no version, whether a run worked or failed", async () => {
  const t = await setup();
  await addSource(t);
  await t.connect(ALICE);
  await t.vsource(await t.dbToken(ALICE), { name: "issues", refresh: true });
  mcp.tools = [{ name: "my_issues", annotations: { readOnlyHint: false } }];
  await t.vsource(await t.dbToken(ALICE), { name: "issues", refresh: true });
  const vp = t.pushes.filter((p) => p.t === "vsource");
  assert.ok(vp.length >= 3);
  assert.ok(vp.every((p) => p.v === 0), JSON.stringify(vp.map((p) => p.v)));
});

test("owner changes: only the transform, or only rows mode private to page, revokes and deletes every viewer's token", async () => {
  for (const change of ["transform", "rows_mode"] as const) {
    const t = await setup();
    const s = await addSource(t, { viewer_rows: "private" });
    await t.connect(ALICE);
    await t.connect(BOB);
    const before = as.revoked.length;
    const body = change === "transform" ? { transform: { fields: ["id"] } } : { config: { ...perViewer().config, viewer_rows: "page" } };
    const res = await json(await t.owner("PATCH", `/api/pages/team/sources/${s.id}`, body));
    assert.equal(res.viewers_disconnected, 2, change);
    assert.equal(as.revoked.length - before, 2, `${change}: both revoked at the server`);
    assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get() as { n: number }).n, 0, change);
    assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM viewer_sources").get() as { n: number }).n, 0, change);
  }
});

test("an owner-mode source naming a viewer's connection id is refused at create, test and run", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  const cid = (t.raw.prepare("SELECT id FROM source_connections WHERE principal_kind = 'viewer'").get() as { id: string }).id;
  const owned = { name: "steal", kind: "mcp", config: { server: SERVER, tool: "my_issues", auth: "oauth", connection: cid } };
  const created = await t.owner("POST", "/api/pages/team/sources", owned);
  assert.equal((await json(created)).error.code, "connect_required", "create");
  const tested = await t.owner("POST", "/api/pages/team/sources/test", { kind: "mcp", config: owned.config });
  assert.equal((await json(tested)).error.code, "connect_required", "test");
  // Written straight into D1 (as a bug might), a run still can't load it as the owner's.
  t.raw.prepare("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, created_at, updated_at) VALUES ('src_stealstealst', 'team', 7, 'steal', 'mcp', ?, 'manual', 0, 0)").run(JSON.stringify({ ...owned.config, result: "auto", arguments: {} }));
  const calls = mcp.calls.length;
  const run = await runSource(t.env as never, "src_stealstealst", "manual");
  assert.equal(run.status === "error" && run.code, "reconnect", JSON.stringify(run));
  assert.equal(mcp.calls.length, calls, "the tool was never called with Alice's token");
});

test("viewer B's token never gets viewer A's rows: not from /c/:id/vsource, not over the socket", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  await t.connect(BOB);
  const aliceId = await t.vid(ALICE);
  const bobId = await t.vid(BOB);
  // Both in the room, with their real ids.
  const tab = (sub: string) => { const ws = new FakeSocket(); t.room.accept(ws as unknown as WebSocket, { sub, kind: "email", name: null }); ws.sent = []; return ws; };
  const aSock = tab(aliceId);
  const bSock = tab(bobId);
  const bob = await t.dbToken(BOB);
  for (const body of [{ name: "issues" }, { name: "issues", refresh: true }, { name: "issues", viewer: aliceId }, { name: "issues", token_for: ALICE }]) {
    const r = await t.vsource(bob, body);
    assert.deepEqual(r.body.rows.map((x: any) => x.id), ["B-1"], JSON.stringify(body));
    noSecrets(JSON.stringify(r.body).replace(/bob medical leave/g, ""), "Bob's answer");
  }
  bSock.sent = [];
  aSock.sent = [];
  await t.vsource(await t.dbToken(ALICE), { name: "issues", refresh: true });
  assert.equal(bSock.messages().length, 0, "Bob's socket hears nothing of Alice's run");
  assert.deepEqual(aSock.messages().map((m) => Object.keys(m).sort()), [["name", "t", "v"]], "Alice's socket gets a signal with no rows");
});


// --- Third review round -------------------------------------------------------------------

test("consent: an unknown host shows the unverified-app warning, a look-alike of a known one included", async () => {
  const t = await setup();
  await addSource(t, { server: "https://mcp.linear.app.example.com/mcp" });
  const page = await t.viewerPage(await t.acc(ALICE));
  assert.match(page.html, /<p class="warn"><b>Unverified app\.<\/b> aired doesn't know who runs <b>mcp\.linear\.app\.example\.com<\/b>\. Olive Owner chose it, and whoever runs example\.com gets access to your account there/);
  assert.ok(!page.html.includes("the provider's own MCP server"));
});

test("limits: a viewer's fair share of the page's runs counts every source on the page, not one share per source", async () => {
  const t = await setup();
  const saved = { ...SOURCE_LIMITS.free };
  try {
    SOURCE_LIMITS.free.viewerRunsPerHour = 100;
    SOURCE_LIMITS.free.pageViewerRunsPerHour = 4;
    await addSource(t, { viewer_rows: "page" });
    const two = await t.owner("POST", "/api/pages/team/sources", { ...perViewer({ viewer_rows: "page" }), name: "more" });
    assert.equal(two.status, 201);
    await t.connect(ALICE); // page 1 of 4 (Alice: 1)
    await t.connect(BOB); // 2 of 4 (Bob: 1)
    await t.connect(ALICE, { name: "more" }); // 3 of 4 (Alice: 2)
    const alice = await t.dbToken(ALICE);
    assert.equal((await t.vsource(alice, { name: "more", refresh: true })).body.refresh, undefined); // 4 of 4 (Alice: 3)
    // The budget is used; Alice's share is 4 / 2 viewers = 2 across both sources, and she has 3.
    assert.deepEqual((await t.vsource(alice, { name: "issues", refresh: true })).body.refresh, { status: "skipped", reason: "page_limit" }, "her other source doesn't give her another share");
    assert.equal((await t.vsource(await t.dbToken(BOB), { name: "issues", refresh: true })).body.refresh, undefined, "Bob still has his");
  } finally {
    Object.assign(SOURCE_LIMITS.free, saved);
  }
});

test("storage: a failed run's message is sealed like the rows, and only that viewer reads it", async () => {
  const t = await setup();
  const s = await addSource(t, { viewer_rows: "page", tool: "search_unmarked" });
  await t.connect(ALICE);
  const raw = t.raw.prepare("SELECT status, last_error FROM viewer_sources").get() as { status: string; last_error: string };
  assert.equal(raw.status, "error");
  assert.match(raw.last_error, /^v1\./);
  assert.ok(!raw.last_error.includes("search_unmarked"), "no readable text in D1");
  const row = (await getViewerSource(t.db, "team", s.id, await t.vid(ALICE)))!;
  assert.match((await openViewerError(t.env, row))!, /doesn't say whether search_unmarked only reads/);
  assert.equal(await openViewerError(t.env, { ...row, viewerId: await t.vid(BOB) }), null);
  // The viewer still sees it: on aired's page, and (rows mode page) through the page's API.
  assert.match((await t.viewerPage(await t.acc(ALICE))).html, /The last refresh failed: The server doesn/);
  assert.match((await t.vsource(await t.dbToken(ALICE), { name: "issues" })).body.error, /search_unmarked/);
});

// --- Revoking at the provider when aired deletes sign-ins (lib/source-revoke.ts) ----------------

const { deletePage, loadPage } = await import("../src/lib/page-write.ts");
const { pendingAccountRevokes, pendingPageRevokes, sendRevokes } = await import("../src/lib/source-revoke.ts");
const { sealConnection } = await import("../src/lib/source-connections.ts");
const { readFileSync: readSrc } = await import("node:fs");

/** An owner's own working sign-in to SERVER, sealed as the connect flow seals it. */
async function ownerConnection(t: T, ownerId: number, at: string): Promise<string> {
  const id = `con_owner${ownerId}${Math.random().toString(36).slice(2, 8)}`;
  const sealed = await sealConnection(t.env, id, "https://mcp.example.com", {
    tokens: { access_token: at, refresh_token: `rt_owner_${ownerId}`, expires_at: null, scope: "read" },
    client: { client_id: "cid_owner", client_secret: null, token_auth: "none" },
    token_endpoint: "https://auth.example.com/token",
    resource: SERVER,
    issuer: "https://auth.example.com",
    revocation_endpoint: "https://auth.example.com/revoke",
  }, null);
  t.raw.prepare("INSERT INTO source_connections (id, owner_id, principal_kind, principal_id, server, origin, status, secrets, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?, 'https://mcp.example.com', 'ok', ?, ?, ?)")
    .run(id, ownerId, String(ownerId), SERVER, sealed, Date.now(), Date.now());
  return id;
}

const fakeBucket = () => ({
  async delete() {}, async get() { return null; }, async head() { return null; }, async put() {},
  async list() { return { objects: [], truncated: false, delimitedPrefixes: [] }; },
});

test("deleting a page revokes its viewers' access tokens at the provider, in the background after the delete", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  await t.connect(BOB);
  const before = as.revoked.length;
  const env = { ...t.env, PAGES_BUCKET: fakeBucket() };
  const page = await loadPage(env as never, "team");
  assert.ok(page);
  const later: Promise<unknown>[] = [];
  await deletePage(env as never, page, (p) => later.push(p));
  // The sign-ins are gone from aired as soon as the delete returns.
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get() as { n: number }).n, 0);
  await Promise.all(later);
  const sent = as.revoked.slice(before);
  assert.equal(sent.length, 2);
  assert.ok(sent.some((tok) => tok.startsWith("at_alice_")) && sent.some((tok) => tok.startsWith("at_bob_")), sent.join());
  assert.ok(sent.every((tok) => tok.startsWith("at_")), "only access tokens: revoking a refresh token could end the person's grant to aired's shared app everywhere");
  // Read before the rows go, sent after, through waitUntil (later).
  const src = readSrc(new URL("../src/lib/page-write.ts", import.meta.url), "utf8");
  assert.ok(src.indexOf("pendingPageRevokes(env, row.id)") < src.indexOf("await dropPageViewers(env, row.id)"));
  assert.ok(src.indexOf("await dropPageViewers(env, row.id)") < src.indexOf("later(sendRevokes(env, revokes))"));
});

test("page revocations are capped, and a provider that fails or hangs never fails the delete", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  await t.connect(BOB);
  assert.equal((await pendingPageRevokes(t.env, "team", 1)).length, 1);
  // Another page's id that LIKE would match without escaping finds nothing.
  assert.equal((await pendingPageRevokes(t.env, "te_m")).length, 0);
  const pending = await pendingPageRevokes(t.env, "team");
  assert.equal(pending.length, 2);
  const failing = (async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Status: 0, Answer: url.endsWith("type=A") ? [{ type: 1, data: "93.184.216.34" }] : [] });
    throw new Error("provider down");
  }) as typeof fetch;
  assert.equal(await sendRevokes(t.env, pending, failing), 0);
});

test("deleting an account revokes its own sign-ins and its viewers'; another account's stay", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  await ownerConnection(t, 7, "at_owner7_0123456789");
  await ownerConnection(t, 8, "at_owner8_0123456789");
  const pending = await pendingAccountRevokes(t.env, 7);
  assert.equal(pending.length, 2);
  const before = as.revoked.length;
  assert.equal(await sendRevokes(t.env, pending), 2);
  const sent = as.revoked.slice(before);
  assert.ok(sent.includes("at_owner7_0123456789"));
  assert.ok(sent.some((tok) => tok.startsWith("at_alice_")));
  assert.ok(!sent.includes("at_owner8_0123456789"), "another account's sign-in isn't touched");
  assert.ok(sent.every((tok) => tok.startsWith("at_")));
  // The route reads them before its batch deletes the rows, and sends them in waitUntil after it commits.
  const me = readSrc(new URL("../src/routes/me.ts", import.meta.url), "utf8");
  const read = me.indexOf("revokes = await pendingAccountRevokes(c.env, userId)");
  const batch = me.indexOf("await deleteAccountRows(c.env.DB, userId");
  const send = me.indexOf("c.executionCtx.waitUntil(sendRevokes(c.env, revokes))");
  assert.ok(read > 0 && read < batch && batch < send, `${read} ${batch} ${send}`);
});

test("removing an MCP sign-in from the dashboard revokes its access token at the provider", async () => {
  const t = await setup();
  const id = await ownerConnection(t, 7, "at_dashboard_0123456789");
  const other = await ownerConnection(t, 8, "at_notmine_0123456789");
  // Someone else's sign-in: not found, and nothing is revoked.
  assert.equal((await t.owner("DELETE", `/api/sources/connections/${other}`)).status, 404);
  const res = await t.owner("DELETE", `/api/sources/connections/${id}`);
  assert.equal(res.status, 200);
  assert.equal(t.raw.prepare("SELECT id FROM source_connections WHERE id = ?").get(id), undefined);
  // Sent in waitUntil (a no-op in this app), so wait for it to land.
  await waitFor(() => as.revoked.includes("at_dashboard_0123456789"), "the revoke to reach the provider");
  assert.ok(as.revoked.includes("at_dashboard_0123456789"));
  assert.ok(!as.revoked.includes("at_notmine_0123456789"));
  assert.ok(!as.revoked.some((tok) => tok.startsWith("rt_")));
});

test("scheduled cleanup revokes too: viewers of a page that expired, and sign-ins whose row is gone, a few per run", async () => {
  const t = await setup();
  await addSource(t, { viewer_rows: "page" });
  await t.connect(ALICE);
  await t.connect(BOB);
  // The page expires: the hourly cleanup drops its viewers and revokes their access tokens.
  t.raw.prepare("UPDATE pages SET expires_at = ? WHERE id = 'team'").run(Date.now() - 1000);
  let before = as.revoked.length;
  assert.equal(await pruneViewerSources(t.env as never, Date.now()), 2);
  let sent = as.revoked.slice(before);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((tok) => tok.startsWith("at_")));

  // A sign-in whose viewer row was deleted before it: revoked, then deleted.
  t.raw.prepare("UPDATE pages SET expires_at = NULL WHERE id = 'team'").run();
  await t.connect(CAROL);
  t.raw.prepare("DELETE FROM viewer_sources").run();
  before = as.revoked.length;
  await pruneViewerSources(t.env as never, Date.now());
  sent = as.revoked.slice(before);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^at_carol_/);
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM source_connections WHERE principal_kind = 'viewer'").get() as { n: number }).n, 0);
  // Bounded: at most REVOKE_MAX_ORPHANS a run.
  const { REVOKE_MAX_ORPHANS } = await import("../src/lib/source-revoke.ts");
  assert.equal(REVOKE_MAX_ORPHANS, 10);
});
