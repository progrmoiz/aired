import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");
const { levelFor } = await import("../src/lib/design-people.ts");
const { parseDsAnchor } = await import("../src/lib/design-comments.ts");
const { jsonForScript, askPrompts } = await import("../src/lib/design-book-people.ts");
const { isAllowedReturn } = await import("../src/lib/return-path.ts");
const { createAiredMcpServer } = await import("../src/routes/mcp.ts");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

/**
 * Design systems for people and teams, through the real routes on real
 * SQLite: team workspaces owning systems (roles, keys, the team default,
 * plan limits), sharing with people by email (who can read, who can write,
 * removal taking access at once), comments on the brand book (who may post,
 * resolve, read; escaping), the book's nonce script and its view counts.
 */

const OWNER = 1, ADMIN = 2, MEMBER = 3, VIEWER = 4, STRANGER = 6, FRIEND = 8, EDITOR = 9;
type Json = Record<string, any>;
type S = ReturnType<typeof setup>;

const email = (id: number) => `u${id}@acme.com`;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", "X-Test-Email": email(id), ...extra });
const inWs = (id: number, ws: string) => as(id, { "X-Aired-Workspace": ws });
const key = (id: number, ws: number) => ({ "X-Test-User": String(id), "X-Test-Key-Workspace": String(ws), "X-Test-Email": email(id) });
const web = (id: number) => as(id, { "X-Test-Via": "cookie", "X-Aired-Request": "1" });

function setup() {
  resetRateLimitsForTests();
  const s = setupApi();
  Object.assign(s.env, { SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", TEAM_PLAN_ENABLED: "1" });
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, email(id), `User ${id}`, `u${id}`);
    void s.env.PAGES_KV.put(`user:${id}`, JSON.stringify({ login: `u${id}`, email: email(id), name: `User ${id}`, createdAt: "2026-12-01T00:00:00Z" }));
  }
  const req = async (headers: Record<string, string> | undefined, method: string, path: string, body?: unknown) => {
    const res = body === undefined ? await s.call(path, { method, headers: headers ?? {} }) : await s.post(path, body, headers ?? {}, method);
    const type = res.headers.get("Content-Type") ?? "";
    return { status: res.status, headers: res.headers, body: (type.includes("json") ? await res.json() : await res.text()) as any };
  };
  return { ...s, req };
}

async function team(s: S): Promise<{ ws: string; id: number }> {
  const res = await s.post("/api/workspaces", { name: "Acme" }, as(OWNER));
  assert.equal(res.status, 201, await res.clone().text());
  const ws = ((await res.json()) as Json).id as string;
  for (const [user, role] of [[ADMIN, "admin"], [MEMBER, "member"], [VIEWER, "viewer"]] as const) {
    const inv = await s.post(`/api/workspaces/${ws}/invites`, { role }, as(OWNER));
    const token = new URL(((await inv.json()) as Json).url).hash.replace("#join=", "");
    const acc = await s.post("/api/workspaces/invites/accept", { token }, as(user));
    assert.equal(acc.status, 200, await acc.clone().text());
  }
  return { ws, id: Number(ws.slice(3)) };
}

async function mcpAs(s: S, headers: Record<string, string>) {
  const callApi = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const h: Record<string, string> = { "User-Agent": "aired-mcp", ...headers, ...extra };
    if (body !== undefined) h["Content-Type"] = "application/json";
    const res = await s.call(path, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const server = createAiredMcpServer(s.env as never, { login: "u", origin: "https://aired.sh" }, callApi as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Json; content: Array<{ text: string }> };
}

// --- The rules, as a pure function -------------------------------------------------------

test("levelFor: owner, team roles, invites only while shared, and keys kept to their workspace", () => {
  const personal = { owner: { kind: "user" as const, id: OWNER }, share: "people" as const };
  const teamSys = { owner: { kind: "workspace" as const, id: 5 }, share: "private" as const };
  assert.equal(levelFor({ system: personal, userId: OWNER, teamRole: null, invited: null }), "admin");
  assert.equal(levelFor({ system: personal, userId: FRIEND, teamRole: null, invited: "viewer" }), "view");
  assert.equal(levelFor({ system: personal, userId: FRIEND, teamRole: null, invited: "editor" }), "edit");
  assert.equal(levelFor({ system: { ...personal, share: "private" }, userId: FRIEND, teamRole: null, invited: "editor" }), null, "a private system lets nobody in through its list");
  assert.equal(levelFor({ system: personal, userId: FRIEND, teamRole: null, invited: null }), null);
  for (const [role, want] of [["owner", "admin"], ["admin", "admin"], ["member", "edit"], ["viewer", "view"]] as const) {
    assert.equal(levelFor({ system: teamSys, userId: MEMBER, teamRole: role, invited: null }), want, role);
  }
  assert.equal(levelFor({ system: teamSys, userId: STRANGER, teamRole: null, invited: null }), null);
  // A team key reaches only its own team's systems, never a personal one or through an invite.
  assert.equal(levelFor({ system: teamSys, userId: MEMBER, keyWorkspace: 5, teamRole: "member", invited: null }), "edit");
  assert.equal(levelFor({ system: teamSys, userId: MEMBER, keyWorkspace: 6, teamRole: "member", invited: null }), null);
  assert.equal(levelFor({ system: personal, userId: OWNER, keyWorkspace: 5, teamRole: null, invited: null }), null);
  assert.equal(levelFor({ system: personal, userId: FRIEND, keyWorkspace: 5, teamRole: null, invited: "editor" }), null);
  // A personal key never acts as a team member, but an invite to the person still counts.
  assert.equal(levelFor({ system: teamSys, userId: MEMBER, keyWorkspace: 0, teamRole: "member", invited: null }), null);
  assert.equal(levelFor({ system: { ...teamSys, share: "people" }, userId: FRIEND, keyWorkspace: 0, teamRole: null, invited: "viewer" }), "view");
  // A Viewer member invited as an editor gets the better of the two.
  assert.equal(levelFor({ system: { ...teamSys, share: "people" }, userId: VIEWER, teamRole: "viewer", invited: "editor" }), "edit");
});

test("anchors, the script's JSON and the sign-in return path are checked", () => {
  assert.deepEqual(parseDsAnchor({ section: "colors", name: "  primary   blue " }), { ok: true, anchor: { section: "colors", name: "primary blue" } });
  assert.deepEqual(parseDsAnchor(undefined), { ok: true, anchor: { section: "overview", name: null } });
  for (const bad of [{ section: "Colors" }, { section: "x;y" }, { section: "colors", name: "a\u0007b" }, { section: "colors", name: "x".repeat(81) }, { section: "colors", extra: 1 }, "colors"]) {
    assert.equal(parseDsAnchor(bad).ok, false, JSON.stringify(bad));
  }
  const j = jsonForScript({ n: "</script><script>alert(1)</script>", u: "a & b  " });
  assert.ok(!j.includes("<") && !j.includes(">") && !j.includes("&") && !j.includes(" "));
  assert.deepEqual(JSON.parse(j), { n: "</script><script>alert(1)</script>", u: "a & b  " });
  assert.equal(isAllowedReturn("/ds/AbCdEf1234567890"), true);
  assert.equal(isAllowedReturn("/ds/x/../../evil"), false);
  assert.equal(isAllowedReturn("//evil.com/ds/abcdefgh"), false);
  // Nothing private goes in an app link: no prompt for a private system; the slug and link otherwise.
  assert.equal(askPrompts({ name: "Acme", ref: "acme", bookUrl: "https://aired.sh/ds/id12345678", share: "private", member: true }).urlPrompt, null);
  assert.match(askPrompts({ name: "Acme", ref: "acme", bookUrl: "https://aired.sh/ds/tok", share: "link", member: true }).urlPrompt!, /get_design_system with slug "acme"/);
  assert.equal(askPrompts({ name: "Acme", ref: "acme", bookUrl: "https://aired.sh/ds/tok", share: "people", member: false }).urlPrompt, null);
});

// --- Team workspaces own systems ------------------------------------------------------------

test("team workspaces: the team's own list and default, roles decide who writes, keys stay in their team", async () => {
  const s = setup();
  const { ws, id } = await team(s);
  s.raw.prepare("UPDATE workspaces SET plan = 'team' WHERE id = ?").run(id);

  const made = await s.req(inWs(OWNER, ws), "POST", "/api/design-systems", { name: "Acme brand" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(made.body.system.owner, { kind: "workspace", id: ws });
  const row = s.raw.prepare("SELECT owner_id, workspace_id, is_default FROM brand_kits WHERE id = ?").get(made.body.system.id) as Json;
  assert.deepEqual({ ...row }, { owner_id: null, workspace_id: String(id), is_default: 1 });

  // The team's list marks the organization's default; the owner's personal list doesn't have it.
  const list = await s.req(inWs(VIEWER, ws), "GET", "/api/design-systems");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.systems.map((x: Json) => x.slug), ["acme-brand"]);
  assert.equal(list.body.default, "acme-brand");
  assert.equal(list.body.default_scope, "workspace");
  assert.deepEqual(list.body.can, { create: false, set_default: false });
  const personal = await s.req(as(OWNER), "GET", "/api/design-systems");
  assert.deepEqual(personal.body.systems, []);
  assert.equal(personal.body.default_scope, "person");

  // Viewers read; Members write; only Owners and Admins set the default or delete.
  assert.equal((await s.req(inWs(VIEWER, ws), "GET", "/api/design-systems/acme-brand")).status, 200);
  assert.equal((await s.req(inWs(VIEWER, ws), "PATCH", "/api/design-systems/acme-brand", { primary: "#123456" })).status, 403);
  assert.equal((await s.req(inWs(VIEWER, ws), "POST", "/api/design-systems", { name: "Nope" })).status, 403);
  const edit = await s.req(inWs(MEMBER, ws), "PATCH", "/api/design-systems/acme-brand", { primary: "#123456" });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal(edit.body.system.settings.colors.primary, "#123456");
  assert.equal((await s.req(inWs(MEMBER, ws), "POST", "/api/design-systems", { name: "Second" })).status, 201);
  assert.equal((await s.req(inWs(MEMBER, ws), "POST", "/api/design-systems/default", { slug: "second" })).status, 403);
  assert.equal((await s.req(inWs(MEMBER, ws), "DELETE", "/api/design-systems/second")).status, 403);
  assert.equal((await s.req(inWs(MEMBER, ws), "PATCH", "/api/design-systems/second", { share: "link" })).status, 403, "sharing is the admins'");
  assert.equal((await s.req(inWs(ADMIN, ws), "POST", "/api/design-systems/default", { slug: "second" })).status, 200);
  assert.equal((await s.req(inWs(ADMIN, ws), "DELETE", "/api/design-systems/second")).status, 200);

  // Strangers can't name the team; a slug never reaches across owners.
  assert.equal((await s.req(inWs(STRANGER, ws), "GET", "/api/design-systems")).status, 404);
  assert.equal((await s.req(as(STRANGER), "GET", `/api/design-systems/ds_${made.body.system.id}`)).status, 404);
  assert.equal((await s.req(as(OWNER), "GET", "/api/design-systems/acme-brand")).status, 404, "the personal workspace has no such slug");

  // A team API key acts in its team without the header; a personal key never acts as a member.
  const viaKey = await s.req(key(MEMBER, id), "GET", "/api/design-systems");
  assert.equal(viaKey.status, 200, JSON.stringify(viaKey.body));
  assert.deepEqual(viaKey.body.systems.map((x: Json) => x.slug), ["acme-brand"]);
  assert.equal((await s.req(key(MEMBER, id), "PATCH", "/api/design-systems/acme-brand", { accent: "#654321" })).status, 200);
  assert.equal((await s.req(key(MEMBER, 0), "GET", `/api/design-systems/ds_${made.body.system.id}`)).status, 404);
  assert.equal((await s.req(key(MEMBER, 0), "GET", "/api/design-systems", undefined)).body.systems.length, 0);

  // A removed member loses access at once.
  const removed = await s.post(`/api/workspaces/${ws}/members/${MEMBER}`, {}, as(OWNER), "DELETE");
  assert.equal(removed.status, 200, await removed.clone().text());
  assert.equal((await s.req(inWs(MEMBER, ws), "GET", "/api/design-systems/acme-brand")).status, 404);
  assert.equal((await s.req(as(MEMBER), "GET", `/api/design-systems/ds_${made.body.system.id}`)).status, 404);
  assert.equal((await s.req(key(MEMBER, id), "GET", "/api/design-systems")).status, 401, "their team key is revoked");
});

test("team workspaces: plan limits follow the team's plan, and a team page with brand: true uses the team's default", async () => {
  const s = setup();
  Object.assign(s.env, { BILLING_ENABLED: "1" });
  const { ws, id } = await team(s);
  // A workspace with no subscription yet has Free limits: one system.
  assert.equal((await s.req(inWs(OWNER, ws), "POST", "/api/design-systems", { name: "One" })).status, 201);
  const second = await s.req(inWs(OWNER, ws), "POST", "/api/design-systems", { name: "Two" });
  assert.equal(second.status, 402, JSON.stringify(second.body));
  s.raw.prepare("UPDATE workspaces SET plan = 'team' WHERE id = ?").run(id);
  assert.equal((await s.req(inWs(OWNER, ws), "POST", "/api/design-systems", { name: "Two", primary: "#e11d48" })).status, 201);
  await s.req(inWs(OWNER, ws), "POST", "/api/design-systems/default", { slug: "two" });
  // The person's own default differs, so we can tell which one a publish used.
  await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Mine", primary: "#16a34a" });

  const teamPage = await s.post("/api/publish", { markdown: "# Hello", brand: true }, inWs(MEMBER, ws));
  const tb = (await teamPage.json()) as Json;
  assert.equal(teamPage.status, 200, JSON.stringify(tb));
  assert.equal(tb.brand.applied, true, JSON.stringify(tb.brand));
  assert.equal(tb.brand.system, "two");
  const mine = (await (await s.post("/api/publish", { markdown: "# Hello", brand: true }, as(OWNER))).json()) as Json;
  assert.equal(mine.brand.system, "mine");
});

// --- Sharing with people ---------------------------------------------------------------------

test("invites: viewers read, editors write through the API, and removing someone ends their access at once", async () => {
  const s = setup();
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme" });
  const ref = `ds_${made.body.system.id}`;

  // Only the owner shares; addresses are checked, open webmail domains refused.
  assert.equal((await s.req(as(OWNER), "POST", "/api/design-systems/acme/people", { emails: ["not-an-email"] })).status, 400);
  assert.equal((await s.req(as(OWNER), "POST", "/api/design-systems/acme/people", { emails: "@gmail.com" })).status, 400);
  const shared = await s.req(as(OWNER), "POST", "/api/design-systems/acme/people", { emails: `${email(FRIEND)}, ${email(EDITOR).toUpperCase()}`, role: "viewer" });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  assert.equal(shared.body.share, "people", "adding people to a private system shares it with them");
  assert.deepEqual(shared.body.people.map((p: Json) => p.email).sort(), [email(FRIEND), email(EDITOR)].sort());
  assert.deepEqual(shared.body.emailed, [], "no email outside the website");
  assert.equal(shared.body.not_emailed.length, 2);
  assert.match(shared.body.message, /Send them the link/);
  assert.equal((await s.req(as(OWNER), "PATCH", "/api/design-systems/acme/people", { email: email(EDITOR), role: "editor" })).status, 200);

  // From the website, an invite email goes out.
  const fromWeb = await s.req(web(OWNER), "POST", "/api/design-systems/acme/people", { emails: ["new@client.co"] });
  assert.deepEqual(fromWeb.body.emailed, ["new@client.co"]);

  // The viewer sees it under "Shared with you", reads it by ref, and can't change it.
  const list = await s.req(as(FRIEND), "GET", "/api/design-systems");
  assert.deepEqual(list.body.shared.map((x: Json) => [x.ref, x.role]), [[ref, "viewer"]]);
  assert.equal((await s.req(as(FRIEND), "GET", `/api/design-systems/${ref}`)).status, 200);
  assert.equal((await s.req(as(FRIEND), "PATCH", `/api/design-systems/${ref}`, { primary: "#000000" })).status, 403);
  assert.equal((await s.req(as(FRIEND), "GET", `/api/design-systems/${ref}/people`)).status, 403);
  assert.equal((await s.req(as(FRIEND), "GET", `/ds/${made.body.system.id}`)).status, 200, "and opens the book");

  // The editor changes it through the API (and so MCP and the CLI), but can't share, rename or delete it.
  const edit = await s.req(as(EDITOR), "PATCH", `/api/design-systems/${ref}`, { primary: "#4f46e5", readme: "# Edited by a friend" });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal((await s.req(as(OWNER), "GET", "/api/design-systems/acme")).body.system.readme, "# Edited by a friend");
  assert.equal((await s.req(as(EDITOR), "PATCH", `/api/design-systems/${ref}`, { share: "link" })).status, 403);
  assert.equal((await s.req(as(EDITOR), "PATCH", `/api/design-systems/${ref}`, { new_slug: "mine" })).status, 403);
  assert.equal((await s.req(as(EDITOR), "DELETE", `/api/design-systems/${ref}`)).status, 403);
  assert.equal((await s.req(as(EDITOR), "POST", `/api/design-systems/${ref}/people`, { emails: ["x@client.co"] })).status, 403);
  const set = await (await mcpAs(s, as(EDITOR)))("set_design_system", { slug: ref, accent: "#0ea5e9" });
  assert.equal(set.isError, undefined, set.content[0]!.text);

  // Someone signed in with another address gets nothing; neither does a team API key.
  assert.equal((await s.req(as(STRANGER), "GET", `/api/design-systems/${ref}`)).status, 404);
  assert.equal((await s.req(as(STRANGER), "GET", `/ds/${made.body.system.id}`)).status, 404);

  // Turning sharing off (private) suspends the list; turning it on brings the same people back.
  await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "private" });
  assert.equal((await s.req(as(FRIEND), "GET", `/api/design-systems/${ref}`)).status, 404);
  assert.deepEqual((await s.req(as(FRIEND), "GET", "/api/design-systems")).body.shared, []);
  await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "people" });
  assert.equal((await s.req(as(FRIEND), "GET", `/api/design-systems/${ref}`)).status, 200);

  // Removing someone ends their access with that request.
  const gone = await s.req(as(OWNER), "DELETE", "/api/design-systems/acme/people", { email: email(EDITOR) });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.equal((await s.req(as(EDITOR), "PATCH", `/api/design-systems/${ref}`, { primary: "#111111" })).status, 404);
  assert.equal((await s.req(as(EDITOR), "GET", `/ds/${made.body.system.id}`)).status, 404);

  // A whole domain works for everyone with an address there.
  await s.req(as(OWNER), "POST", "/api/design-systems/acme/people", { emails: ["@acme.com"] });
  assert.equal((await s.req(as(STRANGER), "GET", `/api/design-systems/${ref}`)).status, 200, "u6@acme.com is under @acme.com");
});

// --- Comments ----------------------------------------------------------------------------------

test("comments: who may post, resolve and read; link visitors only when allowed; emails only for editors; all escaped", async () => {
  const s = setup();
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme" });
  const id = made.body.system.id as string;
  await s.req(as(OWNER), "POST", "/api/design-systems/acme/people", { emails: [email(FRIEND)], role: "viewer" });
  const link = (await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "link" })).body.system.share_url as string;
  const token = link.split("/").pop()!;
  const book = (k: string, action: string, body: unknown, headers: Record<string, string> = {}) => s.req({ "X-Aired-Request": "1", ...headers }, "POST", `/ds/${k}/comments/${action}`, body);

  // An invited viewer comments on a colour; anchors are checked.
  const first = await book(id, "new", { body: "Is <b>primary</b> too dark? <img src=x onerror=alert(1)>", anchor: { section: "colors", name: "primary" } }, as(FRIEND));
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const tid = first.body.thread.id as string;
  assert.deepEqual(first.body.thread.anchor, { section: "colors", name: "primary" });
  assert.equal((await book(id, "new", { body: "x", anchor: { section: "../x" } }, as(FRIEND))).status, 400);
  // A viewer can't resolve.
  assert.equal((await book(id, "resolve", { thread: tid }, as(FRIEND))).status, 403);

  // Link visitors read, but can't post until the owner allows it; then they give a name and an email.
  const read = await s.req(undefined, "GET", `/ds/${token}/comments/list`);
  assert.equal(read.status, 200);
  assert.equal(read.body.threads.length, 1);
  assert.equal(read.body.threads[0].author.email, undefined, "visitors never see emails or ids");
  assert.equal((await book(token, "new", { body: "hi", name: "Ann", email: "ann@x.co" })).status, 403);
  await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { link_comments: true });
  assert.equal((await book(token, "new", { body: "hi" })).status, 400, "a name and email are needed");
  const visitor = await book(token, "reply", { thread: tid, body: "Looks fine to me", name: "Ann", email: "ann@x.co" });
  assert.equal(visitor.status, 201, JSON.stringify(visitor.body));
  assert.equal(visitor.body.thread.replies[0].author.email, undefined);
  // A stranger by id gets nothing at all.
  assert.equal((await book(id, "new", { body: "x" }, as(STRANGER))).status, 404);

  // The owner (and agents, through the API) read with emails, reply and resolve.
  const api = await s.req(as(OWNER), "GET", "/api/design-systems/acme/comments?status=all");
  assert.equal(api.body.counts.open, 1);
  assert.equal(api.body.threads[0].replies[0].author.email, "ann@x.co");
  assert.equal((await s.req(as(OWNER), "POST", `/api/design-systems/acme/comments/${tid}/replies`, { body: "Fixed in 1.2" })).status, 201);
  const resolved = await s.req(as(OWNER), "POST", `/api/design-systems/acme/comments/${tid}/resolve`, {});
  assert.equal(resolved.body.thread.status, "resolved");
  assert.equal((await s.req(as(OWNER), "GET", "/api/design-systems/acme/comments")).body.threads.length, 0, "open by default");
  const counts = await s.req(as(OWNER), "GET", "/api/design-systems");
  assert.equal(counts.body.systems[0].comments_open, 0);

  // A signed-in browser must send the request header (CSRF); a form post from elsewhere can't.
  const csrf = await s.req({ ...as(FRIEND), "X-Test-Via": "cookie", Cookie: "aired_session=x" }, "POST", `/ds/${id}/comments/new`, { body: "x" });
  assert.equal(csrf.status, 403);

  // Agents read them fenced, with where each points.
  const call = await mcpAs(s, as(OWNER));
  const listed = await call("list_design_system_comments", { slug: "acme", status: "all" });
  assert.equal(listed.isError, undefined, listed.content[0]!.text);
  assert.match(listed.content[0]!.text, /\[location\] Colors › "primary"/);
  assert.match(listed.content[0]!.text, /<<<BEGIN COMMENT cm_/);
  const reopened = await call("resolve_design_system_comment", { slug: "acme", thread: tid, resolved: false });
  assert.equal(reopened.structuredContent!.thread.status, "open");
  assert.equal((await call("reply_design_system_comment", { slug: "acme", thread: tid, body: "Reopened to check dark mode" })).isError, undefined);

  // The book draws them escaped.
  const page = await s.req(as(OWNER), "GET", `/ds/${id}`);
  assert.ok(!page.body.includes("<img src=x"), "a comment's HTML is shown as text");
  assert.match(page.body, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(page.body, /id="comments"/);
});

// --- The book: the nonce script, search, Ask your AI, views -------------------------------------

test("the book: a fresh nonce for one first-party script, fetches only to its comments, readable without script; views counted for visitors only", async () => {
  const s = setup();
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme", colors: [{ name: "brand-blue", value: "#1971c2", usage: "</script><script>alert(1)</script>" }] });
  const id = made.body.system.id as string;
  const a = await s.req(as(OWNER), "GET", `/ds/${id}`);
  const b = await s.req(as(OWNER), "GET", `/ds/${id}`);
  const csp = a.headers.get("Content-Security-Policy")!;
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
  assert.notEqual(nonce, /script-src 'nonce-([^']+)'/.exec(b.headers.get("Content-Security-Policy")!)![1], "a new nonce each response");
  assert.ok(!csp.includes("unsafe-eval") && !/script-src[^;]*unsafe-inline/.test(csp));
  assert.match(csp, new RegExp(`connect-src https://aired\\.sh/ds/${id}/comments/(;|$)`));
  assert.match(a.body, new RegExp(`<script src="/ds/assets/book\\.js\\?v=[a-z0-9]+" nonce="${nonce.replace(/[+/=]/g, (c) => `\\${c}`)}" defer></script>`));
  assert.ok(!/ on[a-z]+="/i.test(a.body), "no inline handlers");
  // The owner's words can't close the JSON block.
  assert.equal((a.body.match(/<\/script>/g) ?? []).length, 3, "only the two JSON blocks and the script tag close");
  assert.match(a.body, /\\u003c\/script\\u003e/);
  // Readable with script off: the search box waits for the script, the Ask menu is a <details>.
  assert.match(a.body, /id="ds-search" hidden/);
  assert.match(a.body, /<details class="ask"/);
  assert.match(a.body, /<textarea id="ds-prompt" readonly/);
  assert.ok(!a.body.includes("claude.ai/new"), "a private system's prompt never goes in a link");

  const js = await s.req(undefined, "GET", "/ds/assets/book.js");
  assert.equal(js.status, 200);
  assert.match(js.headers.get("Content-Type")!, /text\/javascript/);
  assert.equal(js.headers.get("X-Content-Type-Options"), "nosniff");
  assert.ok(!/\beval\(|new Function|innerHTML/.test(js.body), "the script never evaluates text or writes HTML");

  // Shared by link: Open in Claude and ChatGPT carry only the prompt with the link, each with its logo.
  const link = (await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "link" })).body.system.share_url as string;
  const token = link.split("/").pop()!;
  const visitor = await s.req(undefined, "GET", `/ds/${token}`);
  assert.equal(visitor.status, 200);
  const claude = /href="https:\/\/claude\.ai\/new\?q=([^"]+)"/.exec(visitor.body);
  assert.ok(claude !== null && /class="brand-ico claude"/.test(visitor.body));
  assert.match(decodeURIComponent(claude![1]!), new RegExp(`${token}/README\\.md`));
  assert.ok(!decodeURIComponent(claude![1]!).includes(id), "the private id link isn't in it");
  assert.match(visitor.body, /href="https:\/\/chatgpt\.com\/\?q=/);

  // Views: visitors count, the owner doesn't.
  await s.req(undefined, "GET", `/ds/${token}`);
  const stats = await s.req(as(OWNER), "GET", "/api/design-systems/acme");
  assert.equal(stats.body.stats.views_30d, 2);
  assert.deepEqual(stats.body.access, { level: "admin", can_edit: true, can_admin: true });
});

test("the old brand book link answers sign-in for any unknown key, without saying whether it exists", async () => {
  const s = setup();
  const res = await s.req(undefined, "GET", "/ds/AAAAAAAAAAAAAAAA");
  assert.equal(res.status, 401);
  assert.match(res.body, /auth\/login\?return=%2Fds%2FAAAAAAAAAAAAAAAA/);
  assert.match(res.headers.get("Content-Security-Policy")!, /default-src 'none'/);
  const e = await errorOf(await s.call("/api/design-systems/ds_AAAAAAAAAAAAAAAA", { headers: as(OWNER) }));
  assert.equal(e.code, "not_found");
});
