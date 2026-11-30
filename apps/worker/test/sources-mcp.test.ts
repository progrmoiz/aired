import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// The mcp data source: config, the read-only rules, results as rows, the
// network rules, token and OAuth sign-in, and runs through the real routes
// against a fake MCP server and a fake authorization server (fetch mocked;
// DNS over HTTPS answers a public address except for rebind.example.com).
const { Hono } = await import("hono");
const { sources } = await import("../src/routes/sources.ts");
const { sourceConnect } = await import("../src/routes/source-connect.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const { parseKind, secretBinding, sourceSummary, sourceHost, missingSecret } = await import("../src/lib/source-kinds.ts");
const { readOnlyVerdict, readOnlyLabel, resultData, parseSse, McpClient, runMcpTool, staticAuth, noAuth } = await import("../src/lib/source-mcp.ts");
const { bearerParams, resourceCovers, pkceChallenge, metadataUrls, discoverOAuth } = await import("../src/lib/source-oauth.ts");
const { getConnection, connectionAuth, openConnection, pruneConnections } = await import("../src/lib/source-connections.ts");
const { fetchRows, runSource } = await import("../src/lib/source-runner.ts");
const { SOURCE_LIMITS, MCP_MAX_REQUESTS } = await import("../src/lib/source-limits.ts");
const { SourceFetchError } = await import("../src/lib/source-net.ts");
const { readPageDataset } = await import("../src/lib/page-data-write.ts");
const { setLogSink } = await import("../src/lib/log.ts");
const { isAllowedReturn } = await import("../src/lib/return-path.ts");

const NOW = Date.now();
const SERVER = "https://mcp.example.com/mcp";
const TOKEN = "lin_api_SUPERSECRET0123456789abcdef";
const free = SOURCE_LIMITS.free;

const logged: string[] = [];
setLogSink({ log: (...a: unknown[]) => logged.push(JSON.stringify(a)), warn: (...a: unknown[]) => logged.push(JSON.stringify(a)), error: (...a: unknown[]) => logged.push(JSON.stringify(a)) } as never);

// --- A fake MCP server ---------------------------------------------------------------

type Tool = { name: string; annotations?: Record<string, unknown>; inputSchema?: unknown; result?: (args: Record<string, unknown>) => unknown };
const ISSUES = [
  { id: "LIN-1", title: "Fix login", state: "open", points: 3 },
  { id: "LIN-2", title: "Ship docs", state: "done", points: 1 },
];

const mcp = {
  tools: [] as Tool[],
  /** The Authorization header the server wants, or null for none. */
  want: null as string | null,
  /** Answer requests as an event stream that stays open. */
  sse: false,
  /** Echo the Authorization header in JSON-RPC errors (a careless server). */
  echo: false,
  seen: [] as Array<{ method: string; auth: string | null; session: string | null; version: string | null }>,
  calls: [] as Array<{ name: string; args: unknown }>,
};

function resetMcp() {
  mcp.tools = [
    { name: "list_issues", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { team: { type: "string" } } }, result: () => ({ content: [{ type: "text", text: "2 issues" }], structuredContent: { issues: ISSUES } }) },
    { name: "delete_issue", annotations: { destructiveHint: true }, result: () => ({ content: [{ type: "text", text: "deleted" }] }) },
    { name: "create_issue", annotations: { readOnlyHint: false, destructiveHint: false }, result: () => ({ content: [{ type: "text", text: "created" }] }) },
    { name: "search", result: () => ({ content: [{ type: "text", text: JSON.stringify(ISSUES) }] }) },
    { name: "export_csv", annotations: { readOnlyHint: true }, result: () => ({ content: [{ type: "text", text: "id,title\nLIN-1,Fix login\nLIN-2,Ship docs\n" }] }) },
  ];
  mcp.want = null;
  mcp.sse = false;
  mcp.echo = false;
  mcp.seen = [];
  mcp.calls = [];
}

function rpcAnswer(body: { id: number; result?: unknown; error?: unknown }): Response {
  if (!mcp.sse) return Response.json({ jsonrpc: "2.0", ...body }, { headers: { "Mcp-Session-Id": "sess-1" } });
  const enc = new TextEncoder();
  // A progress notification first, then the reply, then the stream stays open.
  const stream = new ReadableStream<Uint8Array>({
    start(ctl) {
      ctl.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`));
      ctl.enqueue(enc.encode(`: keep-alive\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...body })}\n\n`));
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "sess-1" } });
}

async function mcpServer(url: string, init: RequestInit): Promise<Response> {
  const h = new Headers(init.headers);
  if (init.method === "DELETE") return new Response(null, { status: 204 });
  const msg = JSON.parse(String(init.body)) as { id?: number; method: string; params?: Record<string, unknown> };
  mcp.seen.push({ method: msg.method, auth: h.get("Authorization"), session: h.get("Mcp-Session-Id"), version: h.get("MCP-Protocol-Version") });
  if (mcp.want !== null && h.get("Authorization") !== mcp.want) {
    return new Response("unauthorized", { status: 401, headers: { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="read"` } });
  }
  if (msg.id === undefined) return new Response(null, { status: 202 });
  if (msg.method === "initialize") return rpcAnswer({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-linear" } } });
  if (msg.method === "tools/list") {
    // Two pages, so finding the tool has to follow the cursor.
    const all = mcp.tools.map(({ result: _r, ...t }) => ({ inputSchema: { type: "object" }, ...t }));
    const page = msg.params?.cursor === "p2" ? all.slice(3) : all.slice(0, 3);
    return rpcAnswer({ id: msg.id, result: { tools: page, ...(msg.params?.cursor === "p2" ? {} : { nextCursor: "p2" }) } });
  }
  if (msg.method === "tools/call") {
    const name = String(msg.params?.name);
    mcp.calls.push({ name, args: msg.params?.arguments });
    const t = mcp.tools.find((x) => x.name === name);
    if (!t) return rpcAnswer({ id: msg.id, error: { code: -32602, message: `Unknown tool ${name}` } });
    if (mcp.echo) return rpcAnswer({ id: msg.id, error: { code: -32000, message: `Bad request with ${h.get("Authorization")}` } });
    return rpcAnswer({ id: msg.id, result: t.result!(msg.params?.arguments as Record<string, unknown>) });
  }
  return rpcAnswer({ id: msg.id, error: { code: -32601, message: "Method not found" } });
}

// --- A fake authorization server ---------------------------------------------------------

const as = {
  registered: [] as Array<Record<string, unknown>>,
  challenges: new Map<string, { challenge: string; resource: string; redirect: string }>(),
  tokenCalls: [] as Array<Record<string, string>>,
  refreshFails: false,
  noS256: false,
  prmResource: SERVER as string,
  issuer: "https://auth.example.com",
  n: 0,
  /** Holds refresh answers until released, to stagger two runs. */
  gate: null as Promise<void> | null,
};

function resetAs() {
  as.registered = [];
  as.challenges.clear();
  as.tokenCalls = [];
  as.refreshFails = false;
  as.noS256 = false;
  as.prmResource = SERVER;
  as.issuer = "https://auth.example.com";
  as.n = 0;
  as.gate = null;
}

async function authServer(url: string, init: RequestInit): Promise<Response> {
  const u = new URL(url);
  if (u.pathname === "/.well-known/oauth-protected-resource/mcp") return Response.json({ resource: as.prmResource, authorization_servers: ["https://auth.example.com"], scopes_supported: ["read"] });
  if (u.pathname === "/.well-known/oauth-authorization-server") {
    return Response.json({
      issuer: as.issuer,
      authorization_endpoint: "https://auth.example.com/authorize",
      token_endpoint: "https://auth.example.com/token",
      registration_endpoint: "https://auth.example.com/register",
      code_challenge_methods_supported: as.noS256 ? ["plain"] : ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  }
  if (u.pathname === "/register") {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    as.registered.push(body);
    return Response.json({ client_id: `cid_${as.registered.length}`, token_endpoint_auth_method: "none" }, { status: 201 });
  }
  if (u.pathname === "/token") {
    const form = Object.fromEntries(new URLSearchParams(String(init.body)));
    as.tokenCalls.push(form);
    if (form.grant_type === "authorization_code") {
      const want = as.challenges.get(form.code!);
      if (!want || want.challenge !== (await pkceChallenge(form.code_verifier!)) || want.redirect !== form.redirect_uri || form.resource !== want.resource) return Response.json({ error: "invalid_grant" }, { status: 400 });
      as.challenges.delete(form.code!);
      return Response.json({ access_token: "at_first_0123456789", refresh_token: "rt_first_0123456789", token_type: "Bearer", expires_in: 3600 });
    }
    if (form.grant_type === "refresh_token") {
      if (as.gate) await as.gate;
      if (as.refreshFails || form.refresh_token === "revoked") return Response.json({ error: "invalid_grant" }, { status: 400 });
      as.n++;
      return Response.json({ access_token: `at_new_${as.n}_0123456789`, refresh_token: `rt_new_${as.n}_0123456789`, token_type: "bearer", expires_in: 3600 });
    }
  }
  return new Response("not found", { status: 404 });
}

/** The browser at the authorization endpoint: the owner approves, a code comes back. */
function approve(authorizeUrl: string): { code: string; state: string } {
  const u = new URL(authorizeUrl);
  const code = `code_${Math.random().toString(36).slice(2)}`;
  as.challenges.set(code, { challenge: u.searchParams.get("code_challenge")!, resource: u.searchParams.get("resource")!, redirect: u.searchParams.get("redirect_uri")! });
  return { code, state: u.searchParams.get("state")! };
}

// --- fetch: the outside world ----------------------------------------------------------

const outbound: Array<{ url: string; init: RequestInit }> = [];
let other: (url: string, init: RequestInit) => Response | Promise<Response> = () => new Response("unset", { status: 500 });
const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith("https://cloudflare-dns.com/")) {
    const host = new URL(url).searchParams.get("name") ?? "";
    const a = host === "rebind.example.com" ? "10.0.0.5" : "93.184.216.34";
    return Response.json({ Status: 0, Answer: url.endsWith("type=A") ? [{ type: 1, data: a }] : [] });
  }
  outbound.push({ url, init });
  const u = new URL(url);
  if (u.origin === "https://mcp.example.com" && u.pathname === "/mcp") return mcpServer(url, init);
  if (u.origin === "https://mcp.example.com" || u.origin === "https://auth.example.com") return authServer(url, init);
  return other(url, init);
}) as typeof fetch;
globalThis.fetch = fakeFetch;

const resolve = async () => ["93.184.216.34"];
const ctx = (extra: Record<string, unknown> = {}) => ({ deadline: Date.now() + 10_000, maxBytes: 2_000_000, bytesLeft: { n: 2_000_000 }, ownHosts: ["aired.test"], resolve, fetcher: fakeFetch, ...extra });

// --- Routes harness --------------------------------------------------------------------

function fakeKv(store: Map<string, string>) {
  return {
    store,
    async get(key: string, opts?: unknown) {
      const v = store.get(key) ?? null;
      return v !== null && typeof opts === "object" && opts !== null && (opts as { type?: string }).type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, v: string) { store.set(key, v); },
    async delete(key: string) { store.delete(key); },
  };
}

async function setup() {
  resetMcp();
  resetAs();
  outbound.length = 0;
  const { db, raw } = fakeD1();
  const kv = new Map<string, string>();
  const tokenHash = await hashToken("tok_page_update_secret");
  for (const [id, owner] of [["board", 7], ["other", 8]] as const) {
    const meta = { id, title: id, size: 10, tokenHash, pin: null, reads: null, readCount: 0, permanent: true, createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId: owner, project: null };
    await insertPageRow(db, rowFromMetadata(meta as never, null, NOW));
    kv.set(`page:${id}`, serializeMetadata(meta as never));
  }
  const env = { DB: db, PAGES_KV: fakeKv(kv), SESSION_SECRET: "test-session-secret-0123456789abcdef", SOURCES_KEY: "test-sources-key-0123456789", SITE_ORIGIN: "https://aired.test" };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const uid = c.req.header("X-Test-User");
    c.set("user" as never, (uid ? { id: Number(uid), login: `u${uid}`, email: null, name: null } : null) as never);
    c.set("via" as never, (uid ? (c.req.header("X-Test-Via") ?? "key") : null) as never);
    await next();
  });
  app.route("/api", sources);
  app.route("/", sourceConnect);
  let ip = 0;
  const call = (method: string, path: string, user?: number, body?: unknown, via?: string) => {
    const headers = new Headers({ "CF-Connecting-IP": `198.51.100.${++ip % 250}`, "X-Aired-Request": "1" });
    if (user !== undefined) headers.set("X-Test-User", String(user));
    if (via !== undefined) headers.set("X-Test-Via", via);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    return app.fetch(new Request(`https://aired.test${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), env as never, { waitUntil() {}, passThroughOnException() {} } as never);
  };
  return { db, raw, env, call };
}

const json = async (res: Response) => (await res.json()) as Record<string, any>;
const mcpSource = (config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ name: "issues", kind: "mcp", config: { server: SERVER, tool: "list_issues", arguments: { team: "ENG" }, ...config }, ...extra });

// --- Config ------------------------------------------------------------------------------

test("mcp config: server, tool, arguments, result and auth are checked; secrets only with auth token", () => {
  const ok = parseKind("mcp", { server: SERVER, tool: "list_issues", arguments: { team: "ENG" } }, {}, { requireSecrets: true });
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.config, { server: SERVER, tool: "list_issues", arguments: { team: "ENG" }, result: "auto", auth: "none" });
  const tok = parseKind("mcp", { server: SERVER, tool: "t" }, { token: TOKEN }, { requireSecrets: true });
  assert.ok(tok.ok && tok.config.auth === "token", "a token means auth token");
  const oauth = parseKind("mcp", { server: SERVER, tool: "t", connection: "con_aaaaaaaaaaaa", confirm_read_only: true }, {}, { requireSecrets: true });
  assert.ok(oauth.ok && oauth.config.auth === "oauth" && oauth.config.confirm_read_only === true);
  const bad = (config: Record<string, unknown>, secrets: Record<string, unknown> = {}, ownHosts: string[] = []) => {
    const r = parseKind("mcp", { server: SERVER, tool: "t", ...config }, secrets, { requireSecrets: true, ownHosts });
    assert.ok(!r.ok, JSON.stringify(config));
    return r.ok ? "" : r.error;
  };
  assert.match(bad({ server: "http://mcp.example.com/mcp" }), /https/);
  assert.match(bad({ server: "https://10.0.0.1/mcp" }), /private/);
  assert.match(bad({ server: "https://localhost/mcp" }), /network/);
  assert.match(bad({ server: "https://aired.sh/mcp" }), /aired itself/);
  assert.match(bad({ server: "https://mcp.aired.sh/mcp/account" }), /aired itself/);
  assert.match(bad({ server: "https://aired.example.com/mcp" }, {}, ["aired.example.com"]), /aired itself/);
  assert.match(bad({ server: "https://mcp.example.com/mcp?api_key=x" }), /secret header/);
  assert.match(bad({ server: "https://mcp.example.com/mcp#x" }), /fragment/);
  assert.match(bad({ tool: "rm -rf" }), /tool/);
  assert.match(bad({ arguments: [1] }), /object/);
  assert.match(bad({ arguments: { q: "x".repeat(5000) } }), /KB/);
  assert.match(bad({ result: "xml" }), /auto, structured, json or csv/);
  assert.match(bad({ auth: "token" }), /secrets\.token/);
  assert.match(bad({ auth: "none" }, { token: "x" }), /auth token/);
  assert.match(bad({ auth: "token" }, { "header:Mcp-Session-Id": "x" }), /set by aired/);
  assert.match(bad({ connection: "nope" }), /con_/);
  assert.match(bad({ confirm_read_only: "yes" }), /true or false/);
  assert.equal(secretBinding("mcp", { server: SERVER }), "mcp:https://mcp.example.com");
  assert.equal(sourceHost("mcp", { server: SERVER }), "mcp.example.com");
  assert.equal(missingSecret("mcp", { auth: "token" }, {}), "token");
  assert.equal(missingSecret("mcp", { auth: "token" }, { "header:X-Api-Key": "k" }), null);
  assert.equal(sourceSummary("mcp", { server: SERVER, tool: "list_issues" }), "MCP · mcp.example.com · list_issues");
  assert.equal(sourceSummary("mcp", { server: SERVER, tool: "search", confirm_read_only: true }), "MCP · mcp.example.com · search · owner confirmed read-only");
});

// --- Read-only ---------------------------------------------------------------------------

test("read-only: readOnlyHint true runs; destructive or readOnlyHint false never; unannotated only with the owner's confirmation", async () => {
  assert.deepEqual(readOnlyVerdict({ name: "a", annotations: { readOnlyHint: true } }, false), { ok: true, basis: "annotated" });
  assert.equal(readOnlyVerdict({ name: "a", annotations: { destructiveHint: true } }, true).ok, false, "confirming doesn't override destructive");
  assert.equal(readOnlyVerdict({ name: "a", annotations: { readOnlyHint: true, destructiveHint: true } }, true).ok, false, "contradictory hints: refused");
  assert.equal(readOnlyVerdict({ name: "a", annotations: { readOnlyHint: false } }, true).ok, false, "confirming doesn't override readOnlyHint false");
  assert.equal(readOnlyVerdict({ name: "a", annotations: { readOnlyHint: "true" } }, true).ok, false, "a hint that isn't a boolean counts against the tool");
  assert.equal(readOnlyVerdict({ name: "a" }, false).ok, false);
  assert.deepEqual(readOnlyVerdict({ name: "a", annotations: { destructiveHint: false } }, true), { ok: true, basis: "confirmed" });
  assert.equal(readOnlyLabel({ name: "a", annotations: { readOnlyHint: true } }), "yes");
  assert.equal(readOnlyLabel({ name: "a", annotations: { destructiveHint: true } }), "no");
  assert.equal(readOnlyLabel({ name: "a" }), "unknown");

  // And in a real run: the tool is never called when it's refused.
  resetMcp();
  const run = (tool: string, confirm = false) => runMcpTool({ server: SERVER, tool, arguments: {}, result: "auto", confirmReadOnly: confirm }, noAuth, { ...ctx(), maxRows: 500, rootSet: false });
  const got = await run("list_issues");
  assert.deepEqual(got.data, ISSUES);
  assert.equal(got.basis, "annotated");
  for (const tool of ["delete_issue", "create_issue", "search", "no_such_tool"]) {
    await assert.rejects(run(tool), (e: InstanceType<typeof SourceFetchError>) => e.code === "not_read_only", tool);
  }
  assert.deepEqual(mcp.calls.map((c) => c.name), ["list_issues"], "refused tools were never called");
  const confirmed = await run("search", true);
  assert.equal(confirmed.basis, "confirmed");
  await assert.rejects(run("delete_issue", true), /destructive/);
  assert.deepEqual(mcp.calls.map((c) => c.name), ["list_issues", "search"]);
});

// --- Results -----------------------------------------------------------------------------

test("results: structuredContent, JSON text and CSV text become rows; one wrapped list is unwrapped; isError fails", () => {
  const o = { maxRows: 500, rootSet: false };
  assert.deepEqual(resultData({ structuredContent: { issues: ISSUES }, content: [] }, "auto", o).data, ISSUES);
  assert.deepEqual(resultData({ structuredContent: { issues: ISSUES }, content: [] }, "auto", { ...o, rootSet: true }).data, { issues: ISSUES }, "transform.root picks the rows itself");
  assert.deepEqual(resultData({ structuredContent: { a: [1], b: [2] } }, "structured", o).data, { a: [1], b: [2] }, "two lists: left for transform.root");
  assert.deepEqual(resultData({ content: [{ type: "text", text: JSON.stringify(ISSUES) }] }, "auto", o).data, ISSUES);
  assert.deepEqual(resultData({ content: [{ type: "image", data: "x" }, { type: "text", text: '{"rows":[{"a":1}]}' }] }, "json", o).data, [{ a: 1 }]);
  assert.deepEqual(resultData({ content: [{ type: "text", text: "id,points\nLIN-1,3\nLIN-2,1\n" }] }, "auto", o).data, [{ id: "LIN-1", points: 3 }, { id: "LIN-2", points: 1 }]);
  assert.deepEqual(resultData({ content: [{ type: "text", text: "a\n1\n2\n3\n" }] }, "csv", { ...o, maxRows: 2 }), { data: [{ a: 1 }, { a: 2 }], note: "Read the first 2 rows; the answer has more." });
  assert.throws(() => resultData({ content: [{ type: "text", text: "nope" }] }, "structured", o), /structuredContent/);
  assert.throws(() => resultData({ content: [{ type: "text", text: "not json" }] }, "json", o), /isn't JSON/);
  assert.throws(() => resultData({ isError: true, content: [{ type: "text", text: "rate limited" }] }, "auto", o), /tool answered with an error: rate limited/);
});

test("event streams: the reply is read from an open stream (after other events), then the stream is let go", async () => {
  resetMcp();
  mcp.sse = true;
  assert.deepEqual(parseSse("event: message\ndata: {\"a\":\ndata: 1}\n\n: comment\n\ndata: partial"), [{ event: "message", data: '{"a":\n1}' }]);
  const got = await runMcpTool({ server: SERVER, tool: "export_csv", arguments: {}, result: "auto", confirmReadOnly: false }, noAuth, { ...ctx(), maxRows: 500, rootSet: false });
  assert.deepEqual(got.data, [{ id: "LIN-1", title: "Fix login" }, { id: "LIN-2", title: "Ship docs" }]);
  // initialize, its notification, two tools/list pages, the call; then the session is closed.
  assert.deepEqual(mcp.seen.map((s) => s.method), ["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/call"]);
  assert.equal(mcp.seen[0]!.session, null);
  assert.ok(mcp.seen.slice(1).every((s) => s.session === "sess-1" && s.version === "2025-06-18"), "session id and protocol version after initialize");
  assert.equal(outbound.at(-1)!.init.method, "DELETE");
});

// --- Network rules -----------------------------------------------------------------------

test("SSRF: a server name pointing at a private address, aired itself, and redirects of a POST are refused; requests per run are capped", async () => {
  resetMcp();
  const client = (server: string, opts: Record<string, unknown> = {}) => new McpClient(server, noAuth, ctx({ resolve: async (h: string) => (h === "rebind.example.com" ? ["10.0.0.5"] : ["93.184.216.34"]), ...opts }));
  await assert.rejects(client("https://rebind.example.com/mcp").initialize(), /private address/);
  await assert.rejects(client("https://aired.example.com/mcp", { ownHosts: ["aired.example.com"] }).initialize(), /aired itself/);
  await assert.rejects(client("https://aired.sh/mcp", { ownHosts: ["aired.sh"] }).initialize(), /aired itself/);
  await assert.rejects(client("https://[::ffff:127.0.0.1]/mcp").initialize(), /private/);
  other = (url) => (url.startsWith("https://moved.example.com/") ? new Response(null, { status: 307, headers: { Location: "https://169.254.169.254/latest" } }) : new Response("x", { status: 404 }));
  const before = outbound.length;
  await assert.rejects(client("https://moved.example.com/mcp").initialize(), /redirect/);
  assert.ok(!outbound.slice(before).some((o) => o.url.includes("169.254")), "the redirect was never followed");
  // An address that only speaks the old SSE transport gets a clear error.
  other = () => new Response("method not allowed", { status: 405 });
  await assert.rejects(client("https://old.example.com/sse").initialize(), /older SSE transport/);
  // A server that keeps paging tools/list can't make a run send more than MCP_MAX_REQUESTS requests.
  other = async (url, init) => {
    const m = JSON.parse(String(init.body)) as { id?: number; method: string };
    if (m.id === undefined) return new Response(null, { status: 202 });
    if (m.method === "initialize") return Response.json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18" } });
    return Response.json({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: `t${m.id}` }], nextCursor: `c${m.id}` } });
  };
  const c = client("https://pager.example.com/mcp");
  await c.initialize();
  await assert.rejects(c.listTools("never", 50), new RegExp(`Stopped after ${MCP_MAX_REQUESTS} requests`));
  assert.equal(c.requests, MCP_MAX_REQUESTS);
  // The byte cap covers every request of the run.
  await assert.rejects(runMcpTool({ server: SERVER, tool: "list_issues", arguments: {}, result: "auto", confirmReadOnly: false }, noAuth, { ...ctx({ bytesLeft: { n: 300 } }), maxRows: 500, rootSet: false }), /over/);
});

test("token auth: Bearer (or a custom header) goes to the server only; a token the server echoes is taken out of the error", async () => {
  resetMcp();
  outbound.length = 0;
  mcp.want = `Bearer ${TOKEN}`;
  const got = await fetchRows({ SITE_ORIGIN: "https://aired.test" }, { kind: "mcp", config: { server: SERVER, tool: "list_issues", arguments: {}, result: "auto", auth: "token" }, secrets: { token: TOKEN }, transform: null }, free, { fetcher: fakeFetch, resolve });
  assert.equal(got.rows.length, 2);
  assert.ok(outbound.every((o) => new URL(o.url).origin === "https://mcp.example.com"), "requests went to the server's origin only");
  const auth = await staticAuth({ "header:X-Api-Key": "k1" }).headers();
  assert.deepEqual(auth, { "X-Api-Key": "k1" });
  // Without the token: needs sign-in, with the server's challenge kept for the API's hint.
  await assert.rejects(fetchRows({}, { kind: "mcp", config: { server: SERVER, tool: "list_issues", arguments: {}, result: "auto", auth: "none" }, secrets: {}, transform: null }, free, { fetcher: fakeFetch, resolve }), (e: InstanceType<typeof SourceFetchError>) => e.code === "auth_required" && /resource_metadata/.test(e.challenge ?? ""));
  // A careless server echoes the Authorization header in its error: the run's error never shows it.
  mcp.echo = true;
  const { runError } = await import("../src/lib/source-runner.ts");
  try {
    await fetchRows({}, { kind: "mcp", config: { server: SERVER, tool: "list_issues", arguments: {}, result: "auto", auth: "token" }, secrets: { token: TOKEN }, transform: null }, free, { fetcher: fakeFetch, resolve });
    assert.fail("should fail");
  } catch (err) {
    assert.match((err as Error).message, new RegExp(TOKEN), "the raw error has it");
    const shown = runError(err, { token: TOKEN });
    assert.ok(!shown.includes(TOKEN) && !shown.includes("SUPERSECRET"), shown);
  }
});

// --- Through the routes --------------------------------------------------------------------

test("routes: an mcp source runs as the owner, reads like 'MCP · host · tool', and a tool that turns destructive pauses it", async () => {
  const t = await setup();
  const res = await t.call("POST", "/api/pages/board/sources", 7, mcpSource({}, { schedule: "daily" }));
  assert.equal(res.status, 201);
  const body = await json(res);
  assert.equal(body.run.status, "ok", JSON.stringify(body.run));
  assert.equal(body.run.rows, 2);
  assert.equal(body.source.summary, "MCP · mcp.example.com · list_issues");
  assert.deepEqual(body.source.mcp.read_only, { basis: "server_annotation" });
  assert.deepEqual(mcp.calls, [{ name: "list_issues", args: { team: "ENG" } }]);
  const ds = await readPageDataset(t.db, "board", "issues");
  assert.deepEqual(ds?.value, ISSUES);
  assert.equal((ds?.meta as Record<string, unknown>).summary, "MCP · mcp.example.com · list_issues", "the Data panel's line");
  // The server now marks the tool destructive: the next run refuses it and pauses the source.
  mcp.tools[0]!.annotations = { destructiveHint: true };
  const r2 = await runSource(t.env as never, body.source.id, "cron", { fetcher: fakeFetch, resolve });
  assert.equal(r2.status, "error");
  assert.equal(r2.status === "error" && r2.code, "not_read_only");
  const after = await json(await t.call("GET", `/api/pages/board/sources/${body.source.id}`, 7));
  assert.equal(after.source.status, "paused");
  assert.equal(after.source.next_run_at, null, "it doesn't run again on its own");
  assert.match(after.source.last_error, /destructive/);
  assert.equal(mcp.calls.length, 1, "the destructive tool was never called");
  assert.deepEqual((await readPageDataset(t.db, "board", "issues"))?.value, ISSUES, "the last good rows stay");
});

test("routes: an unannotated tool needs confirm_read_only, which is dated and shown; changing the server needs the token again", async () => {
  const t = await setup();
  const first = await json(await t.call("POST", "/api/pages/board/sources", 7, mcpSource({ tool: "search" })));
  assert.equal(first.run.status, "error");
  assert.equal(first.run.code, "not_read_only");
  assert.equal(first.source.status, "paused");
  assert.equal(mcp.calls.length, 0);
  const fixed = await json(await t.call("PATCH", `/api/pages/board/sources/${first.source.id}`, 7, { config: { server: SERVER, tool: "search", confirm_read_only: true }, run: true }));
  assert.equal(fixed.run.status, "ok", JSON.stringify(fixed));
  assert.equal(fixed.source.summary, "MCP · mcp.example.com · search · owner confirmed read-only");
  assert.equal(fixed.source.mcp.read_only.basis, "owner_confirmed");
  assert.ok(!Number.isNaN(Date.parse(fixed.source.mcp.read_only.confirmed_at)));
  assert.match(fixed.source.note, /owner's word/);
  // A token source: its token is bound to the server's origin.
  mcp.want = `Bearer ${TOKEN}`;
  const tok = await t.call("POST", "/api/pages/board/sources", 7, mcpSource({}, { name: "tok", secrets: { token: TOKEN } }));
  const tb = await tok.text();
  assert.ok(!tb.includes(TOKEN), "the token is never sent back");
  const tid = JSON.parse(tb).source.id;
  const moved = await t.call("PATCH", `/api/pages/board/sources/${tid}`, 7, { config: { server: "https://elsewhere.example.com/mcp", tool: "list_issues" } });
  assert.equal(moved.status, 400);
  assert.equal((await json(moved)).error.code, "secrets_required");
  // Other accounts can't see or run it.
  assert.equal((await t.call("GET", `/api/pages/board/sources/${tid}`, 8)).status, 404);
});

test("routes: tools listing shows each tool's read-only status; a server that needs sign-in says so", async () => {
  const t = await setup();
  const res = await t.call("POST", "/api/sources/mcp/tools", 7, { server: SERVER });
  assert.equal(res.status, 200);
  const body = await json(res);
  assert.equal(body.server.name, "fake-linear");
  assert.deepEqual(body.tools.map((x: { name: string; read_only: string }) => [x.name, x.read_only]), [["list_issues", "yes"], ["delete_issue", "no"], ["create_issue", "no"], ["search", "unknown"], ["export_csv", "yes"]]);
  assert.deepEqual(body.tools[0].input_schema, { type: "object", properties: { team: { type: "string" } } });
  assert.equal(mcp.calls.length, 0, "listing calls no tool");
  mcp.want = "Bearer x";
  const locked = await t.call("POST", "/api/sources/mcp/tools", 7, { server: SERVER });
  assert.equal(locked.status, 422);
  const lb = await json(locked);
  assert.equal(lb.error.code, "auth_required");
  assert.equal(lb.error.oauth, true);
  assert.equal((await t.call("POST", "/api/sources/mcp/tools", undefined, { server: SERVER })).status, 401);
  assert.equal((await t.call("POST", "/api/sources/mcp/tools", 7, { server: "https://aired.test/mcp" })).status, 400, "never aired's own MCP");
  // Test without saving: the first rows.
  mcp.want = null;
  const prev = await json(await t.call("POST", "/api/pages/board/sources/test", 7, { kind: "mcp", config: { server: SERVER, tool: "export_csv" } }));
  assert.equal(prev.row_count, 2);
  assert.equal(prev.summary, "MCP · mcp.example.com · export_csv");
  const refused = await t.call("POST", "/api/pages/board/sources/test", 7, { kind: "mcp", config: { server: SERVER, tool: "delete_issue" } });
  assert.equal(refused.status, 422);
  assert.equal((await json(refused)).error.code, "not_read_only");
});

// --- OAuth -------------------------------------------------------------------------------

test("oauth helpers: challenge parameters, resource matching, metadata addresses, PKCE S256", async () => {
  assert.deepEqual(bearerParams(`Bearer realm="x", resource_metadata="https://a.example/.well-known/oauth-protected-resource", scope="read write"`), { realm: "x", resource_metadata: "https://a.example/.well-known/oauth-protected-resource", scope: "read write" });
  assert.deepEqual(bearerParams("Basic realm=x"), {});
  assert.ok(resourceCovers("https://mcp.example.com", SERVER));
  assert.ok(resourceCovers("https://mcp.example.com/mcp", SERVER));
  assert.ok(!resourceCovers("https://mcp.example.com/other", SERVER));
  assert.ok(!resourceCovers("https://evil.example.com/mcp", SERVER));
  assert.deepEqual(metadataUrls("https://auth.example.com/tenant"), ["https://auth.example.com/.well-known/oauth-authorization-server/tenant", "https://auth.example.com/.well-known/openid-configuration/tenant", "https://auth.example.com/tenant/.well-known/openid-configuration"]);
  const { createHash } = await import("node:crypto");
  const verifier = "dBjftJeZ4CVP-mJ92K1rmnaAXmjKyMlT9-7mhYCI0wo";
  assert.equal(await pkceChallenge(verifier), createHash("sha256").update(verifier).digest("base64url"));
  resetAs();
  const opts = { deadline: Date.now() + 5000, maxBytes: 1_000_000, ownHosts: ["aired.test"], resolve, fetcher: fakeFetch };
  const meta = await discoverOAuth(SERVER, `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"`, opts);
  assert.equal(meta.issuer, "https://auth.example.com");
  assert.equal(meta.scope, "read");
  // Only the read scopes the server offers: aired only calls tools that read.
  const { readScopes } = await import("../src/lib/source-oauth.ts");
  assert.equal(readScopes("read write"), "read");
  assert.equal(readScopes("org:read project:write team:write event:write alerts:write"), "org:read");
  assert.equal(readScopes("issues.read issues.write user:email"), "issues.read");
  assert.equal(readScopes("mcp"), null, "nothing that reads: the server's default");
  assert.equal(readScopes(null), null);
  assert.equal((await discoverOAuth(SERVER, `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp", scope="read write admin"`, opts)).scope, "read");
  assert.equal((await discoverOAuth(SERVER, undefined, opts, "read write")).scope, "read write", "the owner can ask for more");
  as.prmResource = "https://evil.example.com/mcp";
  await assert.rejects(discoverOAuth(SERVER, undefined, opts), /another address/);
  resetAs();
  as.noS256 = true;
  await assert.rejects(discoverOAuth(SERVER, undefined, opts), /PKCE/);
  resetAs();
  as.issuer = "https://evil.example.com";
  await assert.rejects(discoverOAuth(SERVER, undefined, opts), /another issuer/);
});

/** Start a sign-in as user 7 and approve it at the fake authorization server. */
async function signIn(t: Awaited<ReturnType<typeof setup>>, user = 7) {
  mcp.want = "Bearer at_first_0123456789";
  const res = await t.call("POST", "/api/sources/connections", user, { server: SERVER });
  assert.equal(res.status, 201, await res.clone().text());
  const body = await json(res);
  return { body, ...approve(body.authorize_url) };
}

test("oauth: discovery, registration, PKCE and a one-use state; the owner's browser finishes it and the source runs with the token", async () => {
  const t = await setup();
  const { body, code, state } = await signIn(t);
  const u = new URL(body.authorize_url);
  assert.equal(u.origin + u.pathname, "https://auth.example.com/authorize");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("redirect_uri"), "https://aired.test/connect/mcp/callback");
  assert.equal(u.searchParams.get("resource"), SERVER);
  assert.equal(u.searchParams.get("client_id"), "cid_1");
  assert.equal(u.searchParams.get("scope"), "read");
  assert.ok(state.length >= 43);
  assert.deepEqual(as.registered[0]!.redirect_uris, ["https://aired.test/connect/mcp/callback"]);
  assert.equal(as.registered[0]!.token_endpoint_auth_method, "none");
  assert.equal(body.connection.status, "pending");
  assert.equal(body.connection.waiting, true);
  const stored = t.raw.prepare("SELECT flow_state, flow FROM source_connections").get() as { flow_state: string; flow: string };
  assert.notEqual(stored.flow_state, state, "the state is stored hashed");
  assert.ok(!stored.flow.includes(u.searchParams.get("code_challenge")!) && stored.flow.startsWith("v1."), "the flow is encrypted");
  // A source can't use a connection before it's finished.
  const early = await t.call("POST", "/api/pages/board/sources", 7, mcpSource({ auth: "oauth" }));
  assert.equal((await json(early)).error.code, "connect_required");
  // The authorization server sends the owner's browser back, with its issuer.
  const cb = await t.call("GET", `/connect/mcp/callback?code=${code}&state=${state}&iss=${encodeURIComponent("https://auth.example.com")}`, 7, undefined, "cookie");
  assert.equal(cb.status, 200);
  const page = await cb.text();
  assert.match(page, /Connected mcp\.example\.com/);
  assert.equal(cb.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(as.tokenCalls[0]!.code_verifier.length, 43);
  // The state works once.
  assert.equal((await t.call("GET", `/connect/mcp/callback?code=${code}&state=${state}&iss=${encodeURIComponent("https://auth.example.com")}`, 7, undefined, "cookie")).status, 410);
  const con = await json(await t.call("GET", `/api/sources/connections/${body.connection.id}`, 7));
  assert.equal(con.connection.status, "ok");
  assert.equal(con.connection.waiting, false);
  assert.equal((await t.call("GET", `/api/sources/connections/${body.connection.id}`, 8)).status, 404, "another account can't see it");
  const listed = await t.call("GET", "/api/sources/connections", 7);
  assert.ok(!(await listed.text()).includes("at_first"), "tokens are never shown");
  // Tools and a source, with the connection picked by the server's origin.
  const tools = await json(await t.call("POST", "/api/sources/mcp/tools", 7, { server: SERVER, auth: "oauth" }));
  assert.equal(tools.tools.length, 5);
  const add = await json(await t.call("POST", "/api/pages/board/sources", 7, mcpSource({ auth: "oauth" })));
  assert.equal(add.run.status, "ok", JSON.stringify(add.run));
  assert.equal(add.source.config.connection, body.connection.id);
  assert.equal(add.source.mcp.connection.status, "ok");
  assert.ok(mcp.seen.filter((s) => s.method === "tools/call").every((s) => s.auth === "Bearer at_first_0123456789"));
  // Another account can't use this connection for its own page.
  const theft = await t.call("POST", "/api/pages/other/sources", 8, mcpSource({ auth: "oauth", connection: body.connection.id }));
  assert.equal((await json(theft)).error.code, "connect_required");
});

test("oauth callback: another aired account's browser is refused; a browser not signed in parks it for the owner; a wrong issuer is refused", async () => {
  const t = await setup();
  const a = await signIn(t);
  const wrong = await t.call("GET", `/connect/mcp/callback?code=${a.code}&state=${a.state}&iss=${encodeURIComponent("https://auth.example.com")}`, 8, undefined, "cookie");
  assert.equal(wrong.status, 403);
  assert.equal(as.tokenCalls.length, 0, "no code was traded");
  assert.equal((await getConnection(t.db, a.body.connection.id, 7))!.status, "pending");
  // A mix-up: the code comes back claiming another issuer.
  const b = await signIn(t);
  const mixed = await t.call("GET", `/connect/mcp/callback?code=${b.code}&state=${b.state}&iss=${encodeURIComponent("https://evil.example.com")}`, 7, undefined, "cookie");
  assert.equal(mixed.status, 400);
  assert.equal(as.tokenCalls.length, 0);
  // The CLI's link, opened in a browser that isn't signed in: the tokens wait for the owner.
  const c = await signIn(t);
  const parked = await t.call("GET", `/connect/mcp/callback?code=${c.code}&state=${c.state}&iss=${encodeURIComponent("https://auth.example.com")}`);
  assert.equal(parked.status, 302);
  const back = decodeURIComponent(new URL(parked.headers.get("Location")!, "https://aired.test").searchParams.get("return")!);
  assert.ok(isAllowedReturn(back), back);
  assert.equal((await getConnection(t.db, c.body.connection.id, 7))!.status, "pending");
  assert.equal((await t.call("GET", back, 8, undefined, "cookie")).status, 410, "someone else signing in can't take it");
  assert.equal((await t.call("GET", back, 7, undefined, "key")).status, 302, "only a browser session finishes it");
  const done = await t.call("GET", back, 7, undefined, "cookie");
  assert.equal(done.status, 200);
  assert.equal((await getConnection(t.db, c.body.connection.id, 7))!.status, "ok");
  assert.equal((await t.call("GET", back, 7, undefined, "cookie")).status, 410, "once");
});

test("oauth refresh: an expiring token is refreshed before the run; a refused refresh marks the connection and the source 'reconnect'", async () => {
  const t = await setup();
  const s = await signIn(t);
  await t.call("GET", `/connect/mcp/callback?code=${s.code}&state=${s.state}&iss=${encodeURIComponent("https://auth.example.com")}`, 7, undefined, "cookie");
  const id = s.body.connection.id as string;
  const add = await json(await t.call("POST", "/api/pages/board/sources", 7, mcpSource({ auth: "oauth" }, { schedule: "daily" })));
  assert.equal(add.run.status, "ok");
  // An hour later the token is about to expire: the run refreshes first, with the refresh token and the resource.
  mcp.want = "Bearer at_new_1_0123456789";
  const later = () => NOW + 3600_000;
  const r = await runSource(t.env as never, add.source.id, "cron", { fetcher: fakeFetch, resolve, now: later });
  assert.equal(r.status, "ok", JSON.stringify(r));
  const refresh = as.tokenCalls.find((x) => x.grant_type === "refresh_token")!;
  assert.equal(refresh.refresh_token, "rt_first_0123456789");
  assert.equal(refresh.resource, SERVER);
  const sealed = (await openConnection(t.env, (await getConnection(t.db, id, 7))!))!;
  assert.equal(sealed.tokens.refresh_token, "rt_new_1_0123456789", "the rotated refresh token is kept");
  // The server revokes the sign-in: a 401, the refresh is refused, and the owner is asked to reconnect.
  mcp.want = "Bearer something_else";
  as.refreshFails = true;
  t.raw.prepare("UPDATE page_sources SET lease_until = NULL").run();
  const r2 = await runSource(t.env as never, add.source.id, "manual", { fetcher: fakeFetch, resolve, now: later });
  assert.equal(r2.status, "error");
  assert.equal(r2.status === "error" && r2.code, "reconnect");
  assert.match(r2.status === "error" ? r2.error : "", /Reconnect mcp\.example\.com/);
  assert.ok(!(r2.status === "error" ? r2.error : "").includes("at_new"), "no token in the error");
  assert.equal((await getConnection(t.db, id, 7))!.status, "reconnect");
  const view = await json(await t.call("GET", `/api/pages/board/sources/${add.source.id}`, 7));
  assert.equal(view.source.status, "reconnect");
  assert.equal(view.source.mcp.connection.status, "reconnect");
  assert.ok(!logged.some((l) => l.includes("rt_new_1_0123456789") || l.includes("at_new_1_0123456789")), "no token in the logs");
  // Signing in again reuses the connection and its registered client.
  as.refreshFails = false;
  const again = await json(await t.call("POST", "/api/sources/connections", 7, { server: SERVER }));
  assert.equal(again.connection.id, id);
  assert.equal(new URL(again.authorize_url).searchParams.get("client_id"), "cid_1");
  assert.equal(as.registered.length, 1);
  // Removing a connection: sources using it show reconnect.
  assert.equal((await t.call("DELETE", `/api/sources/connections/${id}`, 7)).status, 200);
  assert.equal((await json(await t.call("GET", `/api/pages/board/sources/${add.source.id}`, 7))).source.status, "reconnect");
});

test("oauth refresh: two runs at once spend the refresh token once", async () => {
  const t = await setup();
  const s = await signIn(t);
  await t.call("GET", `/connect/mcp/callback?code=${s.code}&state=${s.state}&iss=${encodeURIComponent("https://auth.example.com")}`, 7, undefined, "cookie");
  const id = s.body.connection.id as string;
  const opts = { deadline: Date.now() + 5000, maxBytes: 1_000_000, ownHosts: [], resolve, fetcher: fakeFetch };
  const later = () => NOW + 3600_000;
  const [a, b] = await Promise.all([
    connectionAuth(t.env, 7, { server: SERVER, connection: id }, opts, { now: later, waitMs: 5 }),
    connectionAuth(t.env, 7, { server: SERVER, connection: id }, opts, { now: later, waitMs: 5 }),
  ]);
  assert.equal(as.tokenCalls.filter((x) => x.grant_type === "refresh_token").length, 1);
  assert.deepEqual(await a.headers(), await b.headers());
  // Another server's address never gets this connection's token.
  await assert.rejects(connectionAuth(t.env, 7, { server: "https://evil.example.com/mcp", connection: id }, opts), /another server/);
  await assert.rejects(connectionAuth(t.env, 8, { server: SERVER, connection: id }, opts), /Connect mcp\.example\.com first/);
});

test("oauth: an unfinished sign-in expires and housekeeping drops it", async () => {
  const t = await setup();
  const s = await signIn(t);
  assert.equal(await pruneConnections(t.db, Date.now()), 0);
  assert.equal(await pruneConnections(t.db, Date.now() + 16 * 60_000), 1);
  assert.equal((await t.call("GET", `/connect/mcp/callback?code=${s.code}&state=${s.state}`, 7, undefined, "cookie")).status, 410);
  assert.equal((await t.call("POST", "/api/sources/connections", 7, { server: "https://aired.test/mcp" })).status, 400, "never aired's own MCP");
  // A server that answers without sign-in doesn't need a connection.
  mcp.want = null;
  const open = await t.call("POST", "/api/sources/connections", 7, { server: SERVER });
  assert.equal(open.status, 409);
  assert.equal((await json(open)).error.code, "no_auth_needed");
});

test("oauth: one client registration per server, shared by every account's sign-in; tokens are per principal", async () => {
  const t = await setup();
  const a = await signIn(t, 7);
  await t.call("GET", `/connect/mcp/callback?code=${a.code}&state=${a.state}&iss=${encodeURIComponent("https://auth.example.com")}`, 7, undefined, "cookie");
  const b = await signIn(t, 8);
  await t.call("GET", `/connect/mcp/callback?code=${b.code}&state=${b.state}&iss=${encodeURIComponent("https://auth.example.com")}`, 8, undefined, "cookie");
  assert.equal(as.registered.length, 1, "aired registered once with this server");
  assert.equal(new URL(b.body.authorize_url).searchParams.get("client_id"), "cid_1");
  const clients = t.raw.prepare("SELECT origin, issuer, redirect_uri, registration FROM source_oauth_clients").all() as Array<Record<string, string>>;
  assert.equal(clients.length, 1);
  assert.deepEqual([clients[0]!.origin, clients[0]!.issuer, clients[0]!.redirect_uri], ["https://mcp.example.com", "https://auth.example.com", "https://aired.test/connect/mcp/callback"]);
  assert.ok(clients[0]!.registration.startsWith("v1.") && !clients[0]!.registration.includes("cid_1"), "the registration is encrypted");
  const rows = t.raw.prepare("SELECT id, owner_id, principal_kind, principal_id, client_ref FROM source_connections ORDER BY owner_id").all() as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((r) => [r.owner_id, r.principal_kind, r.principal_id]), [[7, "owner", "7"], [8, "owner", "8"]]);
  assert.ok(rows.every((r) => typeof r.client_ref === "string" && r.client_ref === rows[0]!.client_ref), "both point at the shared registration");
  // Each principal's tokens are its own, and the client comes from the shared row.
  const s7 = (await openConnection(t.env, (await getConnection(t.db, String(rows[0]!.id), 7))!))!;
  assert.equal(s7.client.client_id, "cid_1");
  assert.equal(s7.tokens.access_token, "at_first_0123456789");
  // A client id the owner brings stays on their connection, not shared.
  const own = await json(await t.call("POST", "/api/sources/connections", 7, { server: "https://mcp.example.com/mcp", client_id: "my-own-client" }));
  assert.equal(new URL(own.authorize_url).searchParams.get("client_id"), "my-own-client");
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM source_oauth_clients").get() as { n: number }).n, 1);
});

test("oauth refresh: a run that reads the connection while another's refresh is in flight waits for it instead of reusing the refresh token", async () => {
  const t = await setup();
  const s = await signIn(t);
  await t.call("GET", `/connect/mcp/callback?code=${s.code}&state=${s.state}&iss=${encodeURIComponent("https://auth.example.com")}`, 7, undefined, "cookie");
  const id = s.body.connection.id as string;
  const opts = { deadline: Date.now() + 5000, maxBytes: 1_000_000, ownHosts: [], resolve, fetcher: fakeFetch };
  const later = () => NOW + 3600_000;
  let release!: () => void;
  as.gate = new Promise((r) => (release = r));
  const a = connectionAuth(t.env, 7, { server: SERVER, connection: id }, opts, { now: later, waitMs: 5 });
  // Run B starts once A has taken the refresh and its request is on the network.
  while (as.tokenCalls.filter((x) => x.grant_type === "refresh_token").length === 0) await new Promise((r) => setTimeout(r, 2));
  const b = connectionAuth(t.env, 7, { server: SERVER, connection: id }, opts, { now: later, waitMs: 5 });
  await new Promise((r) => setTimeout(r, 30));
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(as.tokenCalls.filter((x) => x.grant_type === "refresh_token").length, 1, "the refresh token was sent once");
  assert.deepEqual(await rb.headers(), { Authorization: "Bearer at_new_1_0123456789" });
  assert.deepEqual(await ra.headers(), await rb.headers());
  const sealed = (await openConnection(t.env, (await getConnection(t.db, id, 7))!))!;
  assert.equal(sealed.tokens.refresh_token, "rt_new_1_0123456789", "A's rotated refresh token was kept");
  assert.equal((t.raw.prepare("SELECT refreshing_until FROM source_connections WHERE id = ?").get(id) as { refreshing_until: number | null }).refreshing_until, null);
});

test("read-only confirmation comes from a person: aired's MCP tools and its OAuth connectors can't give it", async () => {
  const t = await setup();
  // The hosted MCP's OAuth callers (agents in connector apps).
  const viaOauth = await t.call("POST", "/api/pages/board/sources", 7, mcpSource({ tool: "search", confirm_read_only: true }), "oauth");
  assert.equal(viaOauth.status, 403);
  assert.equal((await json(viaOauth)).error.code, "confirm_by_person");
  // The shared MCP tool refuses it before calling the API, on both servers.
  const { registerSourceTools } = await import("../src/lib/mcp-sources.ts");
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>>();
  const calls: string[] = [];
  registerSourceTools({ registerTool: (name: string, _def: unknown, fn: never) => handlers.set(name, fn) } as never, { call: async (m, p) => (calls.push(`${m} ${p}`), { status: 201, body: {} }), signedIn: () => true, signInText: "" });
  const r = await handlers.get("add_source")!({ id: "board", name: "issues", kind: "mcp", config: { server: SERVER, tool: "search", confirm_read_only: true } });
  assert.equal(r.isError, true);
  assert.match(r.content[0]!.text, /Only the user can confirm/);
  assert.deepEqual(calls, [], "the API was never called");
  // A person in the dashboard (session) or the CLI can.
  const person = await json(await t.call("POST", "/api/pages/board/sources", 7, mcpSource({ tool: "search", confirm_read_only: true }), "cookie"));
  assert.equal(person.run.status, "ok", JSON.stringify(person.run));
});
