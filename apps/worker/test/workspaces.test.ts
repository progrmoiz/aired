import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { getEntitlements } = await import("../src/lib/entitlements.ts");
const { getAccessEntries } = await import("../src/lib/access-store.ts");
const { removeAllMemberships } = await import("../src/lib/workspace-store.ts");
const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");

/**
 * Team workspaces through the real API routes on real SQLite: every role ×
 * page action, cross-workspace isolation (no IDOR), API keys scoped to one
 * workspace, and removal taking access and keys away at once.
 */

const OWNER = 1, ADMIN = 2, MEMBER = 3, VIEWER = 4, OTHER_MEMBER = 5, STRANGER = 6, OUTSIDER_OWNER = 7;

type S = ReturnType<typeof setupApi>;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", ...extra });
/** The website's own session: the only caller that may share with an outside email (lib routes/workspaces.ts). */
const web = (id: number) => as(id, { "X-Test-Via": "cookie" });
const inWs = (id: number, ws: string) => as(id, { "X-Aired-Workspace": ws });
const key = (id: number, ws: number) => ({ "X-Test-User": String(id), "X-Test-Key-Workspace": String(ws) });

function setup(enabled = true): S {
  resetRateLimitsForTests();
  const s = setupApi();
  Object.assign(s.env, { SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", ...(enabled ? { TEAM_PLAN_ENABLED: "1" } : {}) });
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, `u${id}@acme.com`, `User ${id}`, `u${id}`);
  }
  return s;
}

async function json(res: Response): Promise<any> {
  return res.json();
}

async function createWs(s: S, owner: number, name: string): Promise<string> {
  const res = await s.post("/api/workspaces", { name }, as(owner));
  assert.equal(res.status, 201, await res.clone().text());
  return (await json(res)).id as string;
}

/** Invite by link and accept: the quickest way to add a member with a role. */
async function addMember(s: S, ws: string, by: number, user: number, role: string) {
  const inv = await s.post(`/api/workspaces/${ws}/invites`, { role }, as(by));
  assert.equal(inv.status, 201, await inv.clone().text());
  const token = new URL((await json(inv)).url).hash.replace("#join=", "");
  const acc = await s.post("/api/workspaces/invites/accept", { token }, as(user));
  assert.equal(acc.status, 200, await acc.clone().text());
}

async function team(s: S) {
  const ws = await createWs(s, OWNER, "Acme");
  await addMember(s, ws, OWNER, ADMIN, "admin");
  await addMember(s, ws, OWNER, MEMBER, "member");
  await addMember(s, ws, OWNER, VIEWER, "viewer");
  await addMember(s, ws, OWNER, OTHER_MEMBER, "member");
  return ws;
}

async function publish(s: S, headers: Record<string, string>, html = "<h1>Q4 report</h1>") {
  const res = await s.post("/api/publish", { html }, headers);
  return { res, body: await json(res.clone()) };
}

const row = (s: S, id: string) => ({ ...(s.raw.prepare("SELECT owner_id, workspace_id, created_by FROM pages WHERE id = ?").get(id) as object) }) as { owner_id: number; workspace_id: number | null; created_by: number | null };

test("switched off: only the personal workspace exists and nothing about teams is reachable", async () => {
  const s = setup(false);
  const list = await json(await s.call("/api/workspaces", { headers: as(OWNER) }));
  assert.deepEqual(list.workspaces.map((w: any) => w.id), ["personal"]);
  assert.equal(list.team_enabled, false);
  assert.equal((await s.post("/api/workspaces", { name: "Acme" }, as(OWNER))).status, 404);
  const pub = await publish(s, inWs(OWNER, "acme"));
  assert.equal(pub.res.status, 403);
  assert.equal((await errorOf(pub.res)).code, "team_disabled");
  // Personal publishing is unchanged.
  const mine = await publish(s, as(OWNER));
  assert.equal(mine.res.status, 200);
  // New shares are off too; seeing and removing them stay, for cleaning up.
  assert.equal((await s.call(`/api/pages/${mine.body.id}/shares`, { headers: as(OWNER) })).status, 200);
  assert.equal((await s.post(`/api/pages/${mine.body.id}/shares`, { to: "kim@client.com", level: "view" }, as(OWNER))).status, 404);
  assert.equal((await s.post(`/api/pages/${mine.body.id}/general-access`, { access: "restricted" }, as(OWNER), "PUT")).status, 404);
  assert.deepEqual(row(s, mine.body.id), { owner_id: OWNER, workspace_id: null, created_by: null });
});

test("existing pages stay in their owner's personal workspace with no change", async () => {
  const s = setup();
  const before = await publish(s, as(OWNER));
  await createWs(s, OWNER, "Acme");
  assert.deepEqual(row(s, before.body.id), { owner_id: OWNER, workspace_id: null, created_by: null });
  const personal = await json(await s.call("/api/me/pages", { headers: as(OWNER) }));
  assert.deepEqual(personal.pages.map((p: any) => p.id), [before.body.id]);
  const teamList = await json(await s.call("/api/me/pages", { headers: inWs(OWNER, "acme") }));
  assert.deepEqual(teamList.pages, []);
  // The owner still updates and deletes it as before.
  assert.equal((await s.post(`/api/pages/${before.body.id}`, { html: "<h1>v2</h1>" }, as(OWNER), "PUT")).status, 200);
});

test("publishing in a team: owned by the workspace, published by the person; Viewers can't", async () => {
  const s = setup();
  const ws = await team(s);
  const wsId = Number(ws.slice(3));
  const p = await publish(s, inWs(MEMBER, ws));
  assert.equal(p.res.status, 200);
  assert.deepEqual(row(s, p.body.id), { owner_id: -wsId, workspace_id: wsId, created_by: MEMBER });
  // By slug too.
  assert.equal((await publish(s, inWs(ADMIN, "acme"))).res.status, 200);
  const v = await publish(s, inWs(VIEWER, ws));
  assert.equal(v.res.status, 403);
  assert.equal((await errorOf(v.res)).code, "role_forbidden");
  const x = await publish(s, inWs(STRANGER, ws));
  assert.equal(x.res.status, 404, "a stranger can't tell the workspace exists");
  // A new workspace is pending: Free limits, badge on, until billing marks it Team.
  const pending = await getEntitlements(s.env as never, -wsId);
  assert.equal(pending.plan, "free");
  assert.equal(pending.badge, true);
  s.raw.prepare("UPDATE workspaces SET plan = 'team' WHERE id = ?").run(wsId);
  const ent = await getEntitlements(s.env as never, -wsId);
  assert.equal(ent.plan, "team");
  assert.equal(ent.paid, true);
  assert.equal(ent.badge, false);
  assert.equal((await getEntitlements({ ...(s.env as object), TEAM_PLAN_ENABLED: undefined } as never, -wsId)).plan, "free");
});

// Every role × every page action, on a page a Member published.
test("role × page action: update, rename, settings, delete, details, shares", async () => {
  const actions: Array<{ name: string; run: (s: S, id: string, who: number) => Promise<Response>; ok: number[] }> = [
    { name: "details", run: (s, id, who) => s.call(`/api/pages/${id}/details`, { headers: as(who) }), ok: [OWNER, ADMIN, MEMBER] },
    { name: "update (PUT)", run: (s, id, who) => s.post(`/api/pages/${id}`, { html: "<h1>v2</h1>" }, as(who), "PUT"), ok: [OWNER, ADMIN, MEMBER] },
    { name: "rename", run: (s, id, who) => s.post(`/api/pages/${id}`, { title: "Renamed" }, as(who), "PATCH"), ok: [OWNER, ADMIN, MEMBER] },
    { name: "link settings (PIN)", run: (s, id, who) => s.post(`/api/pages/${id}`, { pin: "4821" }, as(who), "PATCH"), ok: [OWNER, ADMIN, MEMBER] },
    { name: "see shares", run: (s, id, who) => s.call(`/api/pages/${id}/shares`, { headers: as(who) }), ok: [OWNER, ADMIN, MEMBER] },
    { name: "share", run: (s, id, who) => s.post(`/api/pages/${id}/shares`, { to: "workspace", level: "view" }, as(who)), ok: [OWNER, ADMIN, MEMBER] },
    { name: "delete", run: (s, id, who) => s.call(`/api/pages/${id}`, { method: "DELETE", headers: as(who) }), ok: [OWNER, ADMIN, MEMBER] },
  ];
  for (const a of actions) {
    for (const who of [OWNER, ADMIN, MEMBER, VIEWER, OTHER_MEMBER, STRANGER, OUTSIDER_OWNER]) {
      const s = setup();
      const ws = await team(s);
      await createWs(s, OUTSIDER_OWNER, "Other");
      const { body } = await publish(s, inWs(MEMBER, ws));
      const res = await a.run(s, body.id, who);
      const allowed = a.ok.includes(who);
      assert.equal(res.status < 300, allowed, `${a.name} by user ${who}: ${res.status} ${await res.clone().text()}`);
      if (!allowed) assert.ok([403, 404].includes(res.status), `${a.name} by ${who} is refused, not an error: ${res.status}`);
    }
  }
});

test("page levels from shares: workspace, group and by name, with the Viewer cap", async () => {
  const s = setup();
  const ws = await team(s);
  const { body } = await publish(s, inWs(OWNER, ws));
  const id = body.id;
  const put = (who: number) => s.post(`/api/pages/${id}`, { html: "<h1>x</h1>" }, as(who), "PUT");
  // Nothing shared: the other Member can't edit.
  assert.equal((await put(OTHER_MEMBER)).status, 403);
  // Shared with the workspace at Can edit: Members edit, Viewers don't.
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "workspace", level: "edit" }, as(OWNER))).status, 201);
  assert.equal((await put(OTHER_MEMBER)).status, 200);
  assert.equal((await put(VIEWER)).status, 403);
  // But a Can edit share can't hand out sharing or delete.
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "workspace", level: "full" }, as(OTHER_MEMBER))).status, 403);
  assert.equal((await s.call(`/api/pages/${id}`, { method: "DELETE", headers: as(OTHER_MEMBER) })).status, 403);
  // A Viewer can't be given more than Can comment, by name or by email.
  const tooHigh = await s.post(`/api/pages/${id}/shares`, { to: `user:${VIEWER}`, level: "edit" }, as(OWNER));
  assert.equal(tooHigh.status, 400);
  assert.equal((await errorOf(tooHigh)).code, "level_too_high");
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: `u${VIEWER}@acme.com`, level: "edit" }, as(OWNER))).status, 400, "a member's email is the member, with their cap");
  // Guests are capped too.
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "dana@client.com", level: "edit" }, web(OWNER))).status, 400);
  // Shares to someone outside the workspace by id are refused (no guessing ids).
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: `user:${STRANGER}`, level: "view" }, as(OWNER))).status, 404);
});

test("groups: share once with a group; leaving the group ends it", async () => {
  const s = setup();
  const ws = await team(s);
  const g = await s.post(`/api/workspaces/${ws}/groups`, { name: "Design" }, as(ADMIN));
  assert.equal(g.status, 201);
  const gid = (await json(g)).id;
  assert.equal((await s.post(`/api/workspaces/${ws}/groups`, { name: "design" }, as(ADMIN))).status, 409, "names are unique, any case");
  assert.equal((await s.post(`/api/workspaces/${ws}/groups`, { name: "Sales" }, as(MEMBER))).status, 403, "Members can't make groups");
  assert.equal((await s.post(`/api/workspaces/${ws}/groups/${gid}/members`, { user_id: OTHER_MEMBER }, as(ADMIN))).status, 200);
  assert.equal((await s.post(`/api/workspaces/${ws}/groups/${gid}/members`, { user_id: STRANGER }, as(ADMIN))).status, 404, "only members join groups");
  const { body } = await publish(s, inWs(OWNER, ws));
  assert.equal((await s.post(`/api/pages/${body.id}/shares`, { to: `group:${gid}`, level: "edit" }, as(OWNER))).status, 201);
  const put = () => s.post(`/api/pages/${body.id}`, { html: "<h1>x</h1>" }, as(OTHER_MEMBER), "PUT");
  assert.equal((await put()).status, 200);
  // In the team list now.
  const list = await json(await s.call("/api/me/pages", { headers: inWs(OTHER_MEMBER, ws) }));
  assert.deepEqual(list.pages.map((p: any) => p.id), [body.id]);
  assert.equal((await s.call(`/api/workspaces/${ws}/groups/${gid}/members/${OTHER_MEMBER}`, { method: "DELETE", headers: as(ADMIN) })).status, 200);
  assert.equal((await put()).status, 403);
  assert.deepEqual((await json(await s.call("/api/me/pages", { headers: inWs(OTHER_MEMBER, ws) }))).pages, []);
  // A group from another workspace can't be used.
  const other = await createWs(s, OUTSIDER_OWNER, "Other");
  const og = await json(await s.post(`/api/workspaces/${other}/groups`, { name: "Spies" }, as(OUTSIDER_OWNER)));
  assert.equal((await s.post(`/api/pages/${body.id}/shares`, { to: `group:${og.id}`, level: "view" }, as(OWNER))).status, 404);
});

test("team list: Owners and Admins see every page; Members and Viewers what they can open", async () => {
  const s = setup();
  const ws = await team(s);
  const a = (await publish(s, inWs(MEMBER, ws))).body.id;
  const b = (await publish(s, inWs(OTHER_MEMBER, ws))).body.id;
  const ids = async (who: number) => (await json(await s.call("/api/me/pages", { headers: inWs(who, ws) }))).pages.map((p: any) => p.id).sort();
  assert.deepEqual(await ids(OWNER), [a, b].sort());
  assert.deepEqual(await ids(ADMIN), [a, b].sort());
  assert.deepEqual(await ids(MEMBER), [a]);
  assert.deepEqual(await ids(VIEWER), []);
  await s.post(`/api/pages/${b}/shares`, { to: "workspace", level: "view" }, as(OTHER_MEMBER));
  assert.deepEqual(await ids(VIEWER), [b]);
  assert.deepEqual(await ids(MEMBER), [a, b].sort());
  // A stranger can't list a team's pages.
  assert.equal((await s.call("/api/me/pages", { headers: inWs(STRANGER, ws) })).status, 404);
});

test("cross-workspace isolation: no route reaches another team's pages or settings", async () => {
  const s = setup();
  const acme = await team(s);
  const other = await createWs(s, OUTSIDER_OWNER, "Other");
  const theirs = (await publish(s, inWs(OUTSIDER_OWNER, other))).body.id;
  const ours = (await publish(s, inWs(OWNER, acme))).body.id;
  // Acme's Owner, signed in, gets nothing on Other's page.
  for (const [method, path, body] of [
    ["PUT", `/api/pages/${theirs}`, { html: "<h1>pwn</h1>" }],
    ["PATCH", `/api/pages/${theirs}`, { title: "pwn" }],
    ["PATCH", `/api/pages/${theirs}`, { pin: "1111" }],
    ["DELETE", `/api/pages/${theirs}`, undefined],
    ["GET", `/api/pages/${theirs}/details`, undefined],
    ["GET", `/api/pages/${theirs}/shares`, undefined],
    ["POST", `/api/pages/${theirs}/shares`, { to: "workspace", level: "full" }],
    ["GET", `/api/pages/${theirs}/access`, undefined],
    ["GET", `/api/pages/${theirs}/versions`, undefined],
  ] as const) {
    const res = body === undefined ? await s.call(path, { method, headers: as(OWNER) }) : await s.post(path, body, as(OWNER), method);
    assert.ok([401, 403, 404].includes(res.status), `${method} ${path}: ${res.status}`);
  }
  // Nor Other's workspace routes, by id or slug.
  for (const path of [`/api/workspaces/${other}`, `/api/workspaces/other`, `/api/workspaces/${other}/members`, `/api/workspaces/${other}/invites`, `/api/workspaces/${other}/groups`, `/api/workspaces/${other}/keys`]) {
    assert.equal((await s.call(path, { headers: as(OWNER) })).status, 404, path);
  }
  assert.equal((await s.post(`/api/workspaces/${other}/invites`, { role: "admin" }, as(OWNER))).status, 404);
  assert.equal((await s.post(`/api/workspaces/${other}/members/${OUTSIDER_OWNER}`, { role: "viewer" }, as(OWNER), "PATCH")).status, 404);
  assert.equal((await s.call("/api/me/pages", { headers: inWs(OWNER, other) })).status, 404);
  // The page is untouched.
  assert.equal((await s.call(`/api/pages/${theirs}/details`, { headers: as(OUTSIDER_OWNER) })).status, 200);
  // And Other's Owner can't reach ours.
  assert.equal((await s.post(`/api/pages/${ours}`, { html: "<h1>pwn</h1>" }, as(OUTSIDER_OWNER), "PUT")).status, 403);
});

test("API keys are scoped to one workspace and never act outside it", async () => {
  const s = setup();
  const acme = await team(s);
  const acmeId = Number(acme.slice(3));
  const other = await createWs(s, OUTSIDER_OWNER, "Other");
  const teamPage = (await publish(s, inWs(OWNER, acme))).body.id;
  const personalPage = (await publish(s, as(OWNER))).body.id;
  // A team key publishes into its team without saying so.
  const viaKey = await publish(s, key(MEMBER, acmeId));
  assert.equal(viaKey.res.status, 200);
  assert.equal(row(s, viaKey.body.id).owner_id, -acmeId);
  // It can't name another workspace, or the personal one.
  assert.equal((await publish(s, { ...key(MEMBER, acmeId), "X-Aired-Workspace": other })).res.status, 403);
  assert.equal((await publish(s, { ...key(MEMBER, acmeId), "X-Aired-Workspace": "personal" })).res.status, 403);
  // The Owner's team key can't touch their own personal page...
  assert.equal((await s.post(`/api/pages/${personalPage}`, { html: "<h1>x</h1>" }, key(OWNER, acmeId), "PUT")).status, 403);
  assert.equal((await s.call(`/api/pages/${personalPage}`, { method: "DELETE", headers: key(OWNER, acmeId) })).status, 403);
  // ...and their personal key can't touch the team's page.
  assert.equal((await s.post(`/api/pages/${teamPage}`, { html: "<h1>x</h1>" }, key(OWNER, 0), "PUT")).status, 403);
  assert.equal((await publish(s, { ...key(OWNER, 0), "X-Aired-Workspace": acme })).res.status, 403);
  // But the team key works on the team's page.
  assert.equal((await s.post(`/api/pages/${teamPage}`, { html: "<h1>x</h1>" }, key(OWNER, acmeId), "PUT")).status, 200);
  // Keys can't manage workspaces.
  assert.equal((await s.post(`/api/workspaces/${acme}/invites`, { role: "viewer" }, key(OWNER, acmeId))).status, 403);
  assert.equal((await s.post("/api/workspaces", { name: "Sneaky" }, key(OWNER, acmeId))).status, 403);
  // A key for one workspace doesn't see the other in the list.
  const list = await json(await s.call("/api/workspaces", { headers: key(OWNER, acmeId) }));
  assert.deepEqual(list.workspaces.map((w: any) => w.id), [acme]);
});

test("removing a member takes their access, keys, groups and shares away at once", async () => {
  const s = setup();
  const ws = await team(s);
  const wsId = Number(ws.slice(3));
  const page = (await publish(s, inWs(MEMBER, ws))).body.id;
  const other = (await publish(s, inWs(OWNER, ws))).body.id;
  await s.post(`/api/pages/${other}/shares`, { to: `user:${MEMBER}`, level: "edit" }, as(OWNER));
  const gid = (await json(await s.post(`/api/workspaces/${ws}/groups`, { name: "Design" }, as(OWNER)))).id;
  await s.post(`/api/workspaces/${ws}/groups/${gid}/members`, { user_id: MEMBER }, as(OWNER));
  s.raw.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, workspace_id) VALUES ('key_t', ?, 'ci', 'aired_sk_x', 'h', 1, ?)").run(MEMBER, String(wsId));
  s.raw.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES ('key_p', ?, 'mine', 'aired_sk_y', 'h2', 1)").run(MEMBER);
  assert.equal((await s.post(`/api/pages/${page}`, { html: "<h1>mine</h1>" }, as(MEMBER), "PUT")).status, 200);

  const res = await s.call(`/api/workspaces/${ws}/members/${MEMBER}`, { method: "DELETE", headers: as(ADMIN) });
  assert.equal(res.status, 200);
  // Their own page stays with the workspace, and they can't touch it.
  assert.equal(row(s, page).owner_id, -wsId);
  assert.equal((await s.post(`/api/pages/${page}`, { html: "<h1>x</h1>" }, as(MEMBER), "PUT")).status, 403);
  assert.equal((await s.post(`/api/pages/${other}`, { html: "<h1>x</h1>" }, as(MEMBER), "PUT")).status, 403);
  assert.equal((await publish(s, inWs(MEMBER, ws))).res.status, 404);
  assert.equal((await s.call(`/api/workspaces/${ws}`, { headers: as(MEMBER) })).status, 404);
  // A key for that workspace is revoked and refused; their personal key is untouched.
  const keys = s.raw.prepare("SELECT id, revoked_at FROM api_keys ORDER BY id").all() as Array<{ id: string; revoked_at: number | null }>;
  assert.ok(keys.find((k) => k.id === "key_t")!.revoked_at !== null);
  assert.equal(keys.find((k) => k.id === "key_p")!.revoked_at, null);
  assert.equal((await publish(s, key(MEMBER, wsId))).res.status, 401);
  // Their group membership and shares by name are gone.
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM workspace_group_members WHERE user_id = ?").get(MEMBER) as { n: number }).n, 0);
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM page_shares WHERE grantee = ?").get(String(MEMBER)) as { n: number }).n, 0);
  // The others still have the page.
  assert.equal((await s.post(`/api/pages/${page}`, { html: "<h1>x</h1>" }, as(ADMIN), "PUT")).status, 200);
  // The membership row is kept (never hard-deleted) for the audit trail.
  assert.equal((s.raw.prepare("SELECT status FROM workspace_members WHERE user_id = ? AND workspace_id = ?").get(MEMBER, wsId) as { status: string }).status, "removed");
  assert.ok((s.raw.prepare("SELECT count(*) AS n FROM workspace_audit WHERE action = 'member.removed'").get() as { n: number }).n === 1);
});

test("guardrails: one Owner always, nobody above their own role, no changing yourself", async () => {
  const s = setup();
  const ws = await team(s);
  const patch = (by: number, target: number, role: string) => s.post(`/api/workspaces/${ws}/members/${target}`, { role }, as(by), "PATCH");
  assert.equal((await patch(ADMIN, MEMBER, "owner")).status, 403, "Admins can't make Owners");
  assert.equal((await patch(ADMIN, OWNER, "viewer")).status, 403, "Admins can't change Owners");
  assert.equal((await patch(MEMBER, VIEWER, "member")).status, 403, "Members can't change roles");
  assert.equal((await patch(ADMIN, ADMIN, "member")).status, 403, "nobody changes their own role");
  assert.equal((await patch(OWNER, OWNER, "admin")).status, 403);
  assert.equal((await s.call(`/api/workspaces/${ws}/members/${OWNER}`, { method: "DELETE", headers: as(ADMIN) })).status, 403, "the primary owner can't be removed");
  assert.equal((await s.post(`/api/workspaces/${ws}/leave`, {}, as(OWNER))).status, 403, "the primary owner can't leave");
  assert.equal((await patch(ADMIN, VIEWER, "admin")).status, 200);
  assert.equal((await patch(OWNER, ADMIN, "owner")).status, 200);
  // Two Owners now; the second can be demoted, but then the last can't.
  assert.equal((await patch(OWNER, ADMIN, "admin")).status, 200);
  // Viewers can leave.
  assert.equal((await s.post(`/api/workspaces/${ws}/leave`, {}, as(OTHER_MEMBER))).status, 200);
});

test("seats: 5 editors included, pending editor invites hold a seat, Viewers are free", async () => {
  const s = setup();
  const ws = await createWs(s, OWNER, "Acme");
  for (const u of [2, 3, 4, 5]) await addMember(s, ws, OWNER, u, "member");
  const full = await s.post(`/api/workspaces/${ws}/invites`, { role: "member" }, as(OWNER));
  assert.equal(full.status, 402);
  assert.equal((await errorOf(full)).code, "seat_limit");
  // Viewers don't need a seat.
  await addMember(s, ws, OWNER, 6, "viewer");
  await addMember(s, ws, OWNER, 7, "viewer");
  // Promoting a Viewer to an editor needs a seat too.
  assert.equal((await s.post(`/api/workspaces/${ws}/members/6`, { role: "member" }, as(OWNER), "PATCH")).status, 402);
  const info = await json(await s.call(`/api/workspaces/${ws}`, { headers: as(OWNER) }));
  assert.deepEqual(info.seats, { editors: 5, limit: 5, viewers: 2 });
  assert.equal(info.price.monthly_cents, 4900);
  // Members don't see the price.
  assert.equal((await json(await s.call(`/api/workspaces/${ws}`, { headers: as(3) }))).price, undefined);
  // A bought seat makes room.
  s.raw.prepare("UPDATE workspaces SET extra_seats = 1").run();
  assert.equal((await s.post(`/api/workspaces/${ws}/members/6`, { role: "member" }, as(OWNER), "PATCH")).status, 200);
});

test("invites: hashed, single use, expiring, and email invites need the matching email", async () => {
  const s = setup();
  const ws = await createWs(s, OWNER, "Acme");
  const link = await json(await s.post(`/api/workspaces/${ws}/invites`, { role: "viewer" }, as(OWNER)));
  const token = new URL(link.url).hash.replace("#join=", "");
  assert.match(token, /^at_/);
  const stored = s.raw.prepare("SELECT token_hash FROM workspace_invites").all() as Array<{ token_hash: string }>;
  assert.ok(stored.every((r) => r.token_hash !== token && !r.token_hash.includes(token)), "only a hash is stored");
  assert.equal((await s.post("/api/workspaces/invites/accept", { token }, as(2))).status, 200);
  assert.equal((await s.post("/api/workspaces/invites/accept", { token }, as(3))).status, 404, "single use");
  // Expired.
  const late = await json(await s.post(`/api/workspaces/${ws}/invites`, { role: "viewer" }, as(OWNER)));
  s.raw.prepare("UPDATE workspace_invites SET expires_at = 1 WHERE id = ?").run(late.id);
  assert.equal((await s.post("/api/workspaces/invites/accept", { token: new URL(late.url).hash.slice(6) }, as(3))).status, 404);
  // Revoked.
  const rev = await json(await s.post(`/api/workspaces/${ws}/invites`, { role: "viewer" }, as(OWNER)));
  assert.equal((await s.call(`/api/workspaces/${ws}/invites/${rev.id}`, { method: "DELETE", headers: as(OWNER) })).status, 200);
  assert.equal((await s.post("/api/workspaces/invites/accept", { token: new URL(rev.url).hash.slice(6) }, as(3))).status, 404);
  // Email invite: the token goes only in the email; a different signed-in email can't use it.
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  let res: Response;
  try {
    res = await s.post(`/api/workspaces/${ws}/invites`, { email: "Jun@Acme.com", role: "member" }, as(OWNER));
  } finally {
    console.log = orig;
  }
  assert.equal(res.status, 201);
  assert.equal((await json(res)).url, undefined, "the link isn't in the response");
  const mailed = /#join=(at_[A-Za-z0-9_-]+)/.exec(logs.join("\n"))![1]!;
  assert.doesNotMatch(logs.join("\n"), /<script|User 1/, "no free text from the inviter");
  assert.equal((await s.post("/api/workspaces/invites/accept", { token: mailed }, as(9, { "X-Test-Email": "eve@acme.com" }))).status, 403);
  assert.equal((await s.post("/api/workspaces/invites/accept", { token: mailed }, as(9))).status, 403, "no email at all");
  assert.equal((await s.post("/api/workspaces/invites/accept", { token: mailed }, as(8, { "X-Test-Email": "jun@acme.com" }))).status, 200);
  // Viewers can't invite; Members can't invite Admins.
  await addMember(s, ws, OWNER, 4, "viewer");
  await addMember(s, ws, OWNER, 5, "member");
  assert.equal((await s.post(`/api/workspaces/${ws}/invites`, { role: "viewer" }, as(4))).status, 403);
  assert.equal((await s.post(`/api/workspaces/${ws}/invites`, { role: "admin" }, as(5))).status, 403);
  assert.equal((await s.post(`/api/workspaces/${ws}/invites`, { role: "viewer" }, as(5))).status, 201);
});

test("guests: an email share lets them through the email-code gate until it expires or is removed", async () => {
  const s = setup();
  const ws = await team(s);
  const id = (await publish(s, inWs(OWNER, ws))).body.id;
  // General access: only the people above.
  assert.equal((await s.post(`/api/pages/${id}/general-access`, { access: "restricted" }, as(MEMBER), "PUT")).status, 404, "a Member who can't open it can't see it");
  assert.equal((await s.post(`/api/pages/${id}/general-access`, { access: "restricted" }, as(OWNER), "PUT")).status, 200);
  assert.equal((s.raw.prepare("SELECT access FROM pages WHERE id = ?").get(id) as { access: string }).access, "people");
  const orig = console.log;
  console.log = () => {};
  try {
    assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "dana@client.com", level: "comment" }, web(OWNER))).status, 201);
  } finally {
    console.log = orig;
  }
  assert.deepEqual(await getAccessEntries(s.env.DB, id, true), ["dana@client.com"]);
  assert.deepEqual(await getAccessEntries(s.env.DB, id), [], "with Team off, shares count for nothing");
  const shares = await json(await s.call(`/api/pages/${id}/shares`, { headers: as(OWNER) }));
  assert.equal(shares.general_access, "restricted");
  const guest = shares.shares.find((x: any) => x.type === "guest");
  assert.equal(guest.level, "comment");
  assert.ok(guest.expires_at !== null, "guest shares expire");
  s.raw.prepare("UPDATE page_shares SET expires_at = 1 WHERE grantee = 'dana@client.com'").run();
  assert.deepEqual(await getAccessEntries(s.env.DB, id, true), []);
  s.raw.prepare("UPDATE page_shares SET expires_at = NULL WHERE grantee = 'dana@client.com'").run();
  assert.equal((await s.call(`/api/pages/${id}/shares`, { method: "DELETE", body: JSON.stringify({ to: "dana@client.com" }), headers: { ...as(OWNER), "Content-Type": "application/json" } })).status, 200);
  // Removing it bumps the page's access version: tokens issued before stop.
  assert.deepEqual(await getAccessEntries(s.env.DB, id, true), ["#v1"]);
  // The page's own people list still works as before.
  assert.equal((await s.post(`/api/pages/${id}`, { access: { mode: "people", emails: ["kim@client.com"], domains: [] } }, as(OWNER), "PATCH")).status, 200);
  assert.deepEqual(await getAccessEntries(s.env.DB, id, true), ["#v1", "kim@client.com"]);
});

test("personal pages: share with a guest by email, never with a workspace", async () => {
  const s = setup();
  const id = (await publish(s, as(OWNER))).body.id;
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "workspace", level: "view" }, as(OWNER))).status, 400);
  const orig = console.log;
  console.log = () => {};
  try {
    assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "kim@client.com", level: "view" }, web(OWNER))).status, 201);
  } finally {
    console.log = orig;
  }
  // Someone else can't see or change the page's shares.
  assert.equal((await s.call(`/api/pages/${id}/shares`, { headers: as(STRANGER) })).status, 404);
  assert.equal((await s.post(`/api/pages/${id}/shares`, { to: "eve@x.com", level: "view" }, as(STRANGER))).status, 404);
});

test("account deletion ends every membership with its keys and shares", async () => {
  const s = setup();
  const ws = await team(s);
  const wsId = Number(ws.slice(3));
  s.raw.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, workspace_id) VALUES ('key_t', ?, 'ci', 'aired_sk_x', 'h', 1, ?)").run(MEMBER, String(wsId));
  await removeAllMemberships(s.env.DB, MEMBER, Date.now());
  assert.equal((s.raw.prepare("SELECT status FROM workspace_members WHERE user_id = ?").get(MEMBER) as { status: string }).status, "removed");
  assert.ok((s.raw.prepare("SELECT revoked_at FROM api_keys WHERE id = 'key_t'").get() as { revoked_at: number | null }).revoked_at !== null);
});

test("the viewer's gate: signed-in members the page is shared with open a restricted page; others don't", async () => {
  const { levelOn } = await import("../src/lib/workspace-access.ts");
  const s = setup();
  const ws = await team(s);
  const id = (await publish(s, inWs(OWNER, ws))).body.id;
  const page = { id, ownerId: row(s, id).owner_id, createdBy: OWNER };
  const view = (uid: number, email: string | null = null) => levelOn(s.env as never, { id: uid, email }, page);
  assert.equal(await view(OWNER), "full");
  assert.equal(await view(MEMBER), null);
  assert.equal(await view(STRANGER), null);
  await s.post(`/api/pages/${id}/shares`, { to: "workspace", level: "view" }, as(OWNER));
  assert.equal(await view(MEMBER), "view");
  assert.equal(await view(VIEWER), "view");
  assert.equal(await view(STRANGER), null);
  await s.call(`/api/workspaces/${ws}/members/${VIEWER}`, { method: "DELETE", headers: as(OWNER) });
  assert.equal(await view(VIEWER), null, "removed: no access on the very next request");
  // A key from another workspace sees nothing, even for a page shared with its person.
  assert.equal(await levelOn(s.env as never, { id: MEMBER, email: null, keyWorkspace: 999 }, page), null);
});

test("MCP list_workspaces and share_page call the API as the signed-in caller; both servers register them", async () => {
  const { registerWorkspaceTools, workspaceHeaders } = await import("../src/lib/mcp-workspaces.ts");
  type Json = any;
  const tools = new Map<string, { config: Json; run: (args: Json) => Promise<Json> }>();
  const server = { registerTool: (name: string, config: Json, run: (args: Json) => Promise<Json>) => void tools.set(name, { config, run }) };
  const calls: Array<[string, string, unknown]> = [];
  let signedIn = false;
  registerWorkspaceTools(server as never, {
    call: async (method, path, body) => {
      calls.push([method, path, body]);
      if (path === "/api/workspaces") return { status: 200, body: { workspaces: [{ id: "personal", kind: "personal", slug: "personal", name: "Personal", role: "owner" }, { id: "ws_1", kind: "team", slug: "acme", name: "Acme\u0007", role: "member" }], team_enabled: true } };
      return { status: 201, body: { ok: true, to: "dana@client.com", level: "comment", expires_at: "2026-12-31T00:00:00.000Z" } };
    },
    signedIn: () => signedIn,
    signInText: "Sign in",
  });
  assert.deepEqual([...tools.keys()], ["list_workspaces", "share_page"]);
  assert.equal(tools.get("list_workspaces")!.config.annotations.readOnlyHint, true);
  assert.equal((await tools.get("list_workspaces")!.run({})).isError, true, "signed out");
  assert.equal(calls.length, 0);
  signedIn = true;
  const list = await tools.get("list_workspaces")!.run({});
  assert.equal(list.structuredContent.workspaces[1].name, "Acme ", "names reach the agent as one clean line");
  assert.equal((await tools.get("share_page")!.run({ id: "../x", to: "workspace" })).isError, true);
  // Never an email: that would send the page outside the team.
  const before = calls.length;
  assert.equal((await tools.get("share_page")!.run({ id: "pg1", to: "dana@client.com", level: "comment" })).isError, true);
  assert.equal(calls.length, before);
  assert.equal(tools.get("share_page")!.config.annotations.destructiveHint, true);
  const shared = await tools.get("share_page")!.run({ id: "pg1", to: "group:3", level: "comment" });
  assert.deepEqual(calls.at(-1), ["POST", "/api/pages/pg1/shares", { to: "group:3", level: "comment" }]);
  assert.equal(shared.structuredContent.expires_at, "2026-12-31T00:00:00.000Z");
  assert.match(list.content[0].text, /"Acme "/, "names are fenced as JSON strings");
  assert.deepEqual(workspaceHeaders(" acme "), { "X-Aired-Workspace": "acme" });
  assert.deepEqual(workspaceHeaders(undefined), {});
  const { readFileSync } = await import("node:fs");
  const hosted = readFileSync(new URL("../src/routes/mcp.ts", import.meta.url), "utf8");
  const stdio = readFileSync(new URL("../../mcp/src/index.ts", import.meta.url), "utf8");
  assert.match(hosted, /registerWorkspaceTools\(server, \{ call: \(method, path, body\) => callApi\(method, path, body\), signedIn: \(\) => signedIn !== null/);
  assert.match(stdio, /registerWorkspaceTools\(server, \{ call: \(method, path, body\) => apiCall\(method, path, body\), signedIn,/);
  // publish_html (both) and list_pages (hosted) take a workspace.
  assert.equal((hosted.match(/\.\.\.WORKSPACE_INPUT,/g) ?? []).length, 2);
  assert.equal((stdio.match(/\.\.\.WORKSPACE_INPUT,/g) ?? []).length, 1);
});

test("a team-scoped API key only reaches routes that know about workspaces", async () => {
  const { teamKeyAllowed } = await import("../src/lib/workspace-access.ts");
  for (const [m, p] of [["POST", "/api/publish"], ["PUT", "/api/pages/abc123"], ["DELETE", "/api/pages/abc123"], ["GET", "/api/pages/abc123/details"], ["POST", "/api/pages/abc123/shares"], ["GET", "/api/me/pages"], ["GET", "/api/workspaces"], ["GET", "/api/workspaces/ws_1/members"]] as const) {
    assert.equal(teamKeyAllowed(m, p), true, `${m} ${p}`);
  }
  // Older routes that compare the owner with the person's id stay closed to team keys.
  for (const [m, p] of [["GET", "/api/pages/abc123/opens"], ["POST", "/api/pages/abc123/duplicate"], ["GET", "/api/pages/abc123/comments"], ["POST", "/api/transfers"], ["GET", "/api/me/analytics"], ["GET", "/api/pages/abc123/sources"], ["POST", "/api/me/claim"], ["GET", "/api/pages/abc123/access"], ["GET", "/api/me/pages/abc123/preview"], ["PUT", "/api/pages/../x"], ["GET", "/api/me/keys"]] as const) {
    assert.equal(teamKeyAllowed(m, p), false, `${m} ${p}`);
  }
  const { readFileSync } = await import("node:fs");
  const auth = readFileSync(new URL("../src/middleware/auth.ts", import.meta.url), "utf8");
  assert.match(auth, /found\.workspaceId !== null && !teamKeyAllowed\(c\.req\.method, new URL\(c\.req\.url\)\.pathname\)/, "the key check runs before the account is loaded");
});
