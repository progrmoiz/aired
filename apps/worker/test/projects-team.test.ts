import { setupApi } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");

/**
 * Projects in a team workspace: renaming or deleting one changes the team's
 * pages, never the person's personal pages with the same name, and only an
 * Owner or Admin may do it.
 */

const OWNER = 1, ADMIN = 2, MEMBER = 3, VIEWER = 4;

type S = ReturnType<typeof setupApi>;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", ...extra });
const inWs = (id: number, ws: string) => as(id, { "X-Aired-Workspace": ws });
const key = (id: number, ws: number) => ({ "X-Test-User": String(id), "X-Test-Key-Workspace": String(ws) });

function setup(): S {
  resetRateLimitsForTests();
  const s = setupApi();
  Object.assign(s.env, { SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", TEAM_PLAN_ENABLED: "1" });
  for (const id of [1, 2, 3, 4]) {
    s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, `u${id}@acme.com`, `User ${id}`, `u${id}`);
  }
  return s;
}

async function team(s: S): Promise<string> {
  const res = await s.post("/api/workspaces", { name: "Acme" }, as(OWNER));
  assert.equal(res.status, 201, await res.clone().text());
  const ws = (await res.json()).id as string;
  for (const [user, role] of [[ADMIN, "admin"], [MEMBER, "member"], [VIEWER, "viewer"]] as const) {
    const inv = await s.post(`/api/workspaces/${ws}/invites`, { role }, as(OWNER));
    const token = new URL((await inv.json()).url).hash.replace("#join=", "");
    assert.equal((await s.post("/api/workspaces/invites/accept", { token }, as(user))).status, 200);
  }
  return ws;
}

async function publish(s: S, headers: Record<string, string>, project: string): Promise<string> {
  const res = await s.post("/api/publish", { html: "<h1>Hi</h1>", project }, headers);
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json()).id as string;
}

const projectOf = (s: S, id: string) => (s.raw.prepare("SELECT project FROM pages WHERE id = ?").get(id) as { project: string | null }).project;

test("renaming a team project moves the team's pages, not your personal pages of the same name", async () => {
  const s = setup();
  const ws = await team(s);
  const personal = await publish(s, as(OWNER), "Year 9");
  const t1 = await publish(s, inWs(OWNER, ws), "Year 9");
  const t2 = await publish(s, inWs(MEMBER, ws), "Year 9");

  const res = await s.call(`/api/me/projects/${encodeURIComponent("Year 9")}`, { method: "PATCH", headers: { ...inWs(OWNER, ws), "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify({ name: "Year 10" }) });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).moved, 2);
  assert.equal(projectOf(s, t1), "Year 10");
  assert.equal(projectOf(s, t2), "Year 10", "a page another member published moves too");
  assert.equal(projectOf(s, personal), "Year 9", "the personal page is untouched");

  // And the personal project still renames on its own, outside the team.
  const mine = await s.call(`/api/me/projects/${encodeURIComponent("Year 9")}`, { method: "PATCH", headers: { ...as(OWNER), "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify({ name: "Mine" }) });
  assert.equal(mine.status, 200);
  assert.equal(projectOf(s, personal), "Mine");
  assert.equal(projectOf(s, t1), "Year 10");
});

test("deleting a team project takes its pages out of it; only Owners and Admins may rename or delete", async () => {
  const s = setup();
  const ws = await team(s);
  const t1 = await publish(s, inWs(MEMBER, ws), "Events");
  const send = (headers: Record<string, string>, method: string, body?: unknown) =>
    s.call("/api/me/projects/Events", { method, headers: { ...headers, "Content-Type": "application/json", "X-Aired-Request": "1" }, ...(body ? { body: JSON.stringify(body) } : {}) });

  for (const who of [MEMBER, VIEWER]) {
    const r = await send(inWs(who, ws), "PATCH", { name: "Trips" });
    assert.equal(r.status, 403, `role ${who} can't rename`);
    assert.equal((await send(inWs(who, ws), "DELETE")).status, 403, `role ${who} can't delete`);
  }
  assert.equal(projectOf(s, t1), "Events");

  // A Member still moves a page they published, one at a time.
  const moved = await s.call(`/api/pages/${t1}`, { method: "PATCH", headers: { ...inWs(MEMBER, ws), "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify({ project: "Trips" }) });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.equal(projectOf(s, t1), "Trips");

  const del = await s.call("/api/me/projects/Trips", { method: "DELETE", headers: { ...inWs(ADMIN, ws), "X-Aired-Request": "1" } });
  assert.equal(del.status, 200, await del.clone().text());
  assert.equal(projectOf(s, t1), null, "the page stays, out of any project");
});

test("an API key scoped to the team may rename the team's projects", async () => {
  const s = setup();
  const ws = await team(s);
  const wsId = Number((s.raw.prepare("SELECT id FROM workspaces LIMIT 1").get() as { id: number }).id);
  const t1 = await publish(s, inWs(OWNER, ws), "Q4");
  const res = await s.call("/api/me/projects/Q4", { method: "PATCH", headers: { ...key(OWNER, wsId), "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify({ name: "Q1" }) });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(projectOf(s, t1), "Q1");
});

// --- Bulk move ---------------------------------------------------------------------

const move = (s: S, headers: Record<string, string>, body: unknown) =>
  s.call("/api/me/pages/move", { method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify(body) });

test("bulk move: your pages move at once, with where each was; others' pages are skipped", async () => {
  const s = setup();
  const a = await publish(s, as(OWNER), "Old");
  const b = await publish(s, as(OWNER), "");
  const c = await publish(s, as(OWNER), "Client work");
  const theirs = await publish(s, as(ADMIN), "Theirs");

  const res = await move(s, as(OWNER), { ids: [a, b, c, theirs, "nope"], project: "Client work" });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  assert.deepEqual(body.moved.sort((x: any, y: any) => x.id.localeCompare(y.id)), [{ id: a, from: "Old" }, { id: b, from: null }].sort((x, y) => x.id.localeCompare(y.id)));
  assert.deepEqual(body.skipped.sort(), [c, theirs, "nope"].sort(), "already there, not yours, and unknown are skipped");
  assert.equal(projectOf(s, a), "Client work");
  assert.equal(projectOf(s, b), "Client work");
  assert.equal(projectOf(s, theirs), "Theirs");

  // Undo: each back where it was.
  assert.equal((await move(s, as(OWNER), { ids: [a], project: "Old" })).status, 200);
  assert.equal((await move(s, as(OWNER), { ids: [b], project: null })).status, 200);
  assert.equal(projectOf(s, a), "Old");
  assert.equal(projectOf(s, b), null);
});

test("bulk move: bad input is refused", async () => {
  const s = setup();
  const a = await publish(s, as(OWNER), "X");
  for (const body of [{}, { ids: [a] }, { ids: [], project: "Y" }, { ids: ["bad id!"], project: "Y" }, { ids: [a], project: "y".repeat(65) }, { ids: Array.from({ length: 201 }, (_, i) => `p${i}`), project: "Y" }]) {
    assert.equal((await move(s, as(OWNER), body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await move(s, {}, { ids: [a], project: "Y" })).status, 401);
});

test("bulk move in a team: Admins move any team page, Members only their own, personal pages never", async () => {
  const s = setup();
  const ws = await team(s);
  const byOwner = await publish(s, inWs(OWNER, ws), "A");
  const byMember = await publish(s, inWs(MEMBER, ws), "A");
  const personal = await publish(s, as(MEMBER), "A");

  const m = await (await move(s, inWs(MEMBER, ws), { ids: [byOwner, byMember, personal], project: "B" })).json();
  assert.deepEqual(m.moved.map((x: any) => x.id), [byMember]);
  assert.equal(projectOf(s, byOwner), "A");
  assert.equal(projectOf(s, personal), "A", "a team move never touches personal pages");

  const a = await (await move(s, inWs(ADMIN, ws), { ids: [byOwner, byMember], project: "C" })).json();
  assert.equal(a.moved.length, 2);
  assert.equal(projectOf(s, byOwner), "C");

  assert.equal((await move(s, inWs(VIEWER, ws), { ids: [byOwner], project: "D" })).status, 403, "Viewers can't move pages");

  // A team move never reaches the caller's personal pages, even by id.
  const own = await (await move(s, inWs(ADMIN, ws), { ids: [personal], project: "E" })).json();
  assert.deepEqual(own.moved, []);
  assert.equal(projectOf(s, personal), "A");
});

// --- Projects made on purpose, and case ------------------------------------------

const projects = async (s: S, headers: Record<string, string>) => (await (await s.call("/api/me/projects", { headers })).json()).projects as Array<{ name: string; count: number }>;
const create = (s: S, headers: Record<string, string>, name: unknown) =>
  s.call("/api/me/projects", { method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Aired-Request": "1" }, body: JSON.stringify({ name }) });
const send = (s: S, headers: Record<string, string>, method: string, path: string, body?: unknown) =>
  s.call(path, { method, headers: { ...headers, "Content-Type": "application/json", "X-Aired-Request": "1" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

test("a project can exist before it has pages, and stays after they leave", async () => {
  const s = setup();
  const made = await create(s, as(OWNER), "  Client work ");
  assert.equal(made.status, 201);
  assert.deepEqual(await made.json(), { name: "Client work", created: true });
  assert.deepEqual(await projects(s, as(OWNER)), [{ name: "Client work", count: 0 }]);

  // Same name in another case is the same project.
  const again = await create(s, as(OWNER), "client WORK");
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { name: "Client work", created: false });

  // Publishing into it in another case files it under the stored spelling.
  const id = await publish(s, as(OWNER), "CLIENT WORK");
  assert.equal(projectOf(s, id), "Client work");
  assert.deepEqual(await projects(s, as(OWNER)), [{ name: "Client work", count: 1 }]);

  // Moving the page out leaves the empty project.
  assert.equal((await send(s, as(OWNER), "PATCH", `/api/pages/${id}`, { project: null })).status, 200);
  assert.deepEqual(await projects(s, as(OWNER)), [{ name: "Client work", count: 0 }]);

  // Rename an empty project, then delete it.
  const renamed = await send(s, as(OWNER), "PATCH", `/api/me/projects/${encodeURIComponent("Client work")}`, { name: "Acme" });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.deepEqual(await projects(s, as(OWNER)), [{ name: "Acme", count: 0 }]);
  assert.equal((await send(s, as(OWNER), "DELETE", "/api/me/projects/Acme")).status, 200);
  assert.deepEqual(await projects(s, as(OWNER)), []);
  assert.equal((await send(s, as(OWNER), "DELETE", "/api/me/projects/Acme")).status, 404);

  for (const bad of ["", "   ", "x".repeat(65), 5, null, "__unsorted__"]) assert.equal((await create(s, as(OWNER), bad)).status, 400, String(bad));
  assert.equal((await create(s, {}, "X")).status, 401);
});

test("moving and renaming match existing projects whatever the case", async () => {
  const s = setup();
  const a = await publish(s, as(OWNER), "Reports");
  const b = await publish(s, as(OWNER), "");
  assert.equal((await send(s, as(OWNER), "PATCH", `/api/pages/${b}`, { project: "reports" })).status, 200);
  assert.equal(projectOf(s, b), "Reports", "a single move lands in the existing spelling");

  const c = await publish(s, as(OWNER), "Drafts");
  const bulk = await (await move(s, as(OWNER), { ids: [c], project: "REPORTS" })).json();
  assert.equal(bulk.project, "Reports");
  assert.equal(projectOf(s, c), "Reports");

  // Renaming onto another project in a different case merges into its spelling.
  const d = await publish(s, as(OWNER), "Archive");
  const merged = await (await send(s, as(OWNER), "PATCH", "/api/me/projects/Archive", { name: "reports" })).json();
  assert.equal(merged.name, "Reports");
  assert.equal(projectOf(s, d), "Reports");

  // Changing only the case keeps one project, with the new spelling.
  const recased = await (await send(s, as(OWNER), "PATCH", "/api/me/projects/Reports", { name: "REPORTS" })).json();
  assert.equal(recased.name, "REPORTS");
  assert.deepEqual(await projects(s, as(OWNER)), [{ name: "REPORTS", count: 4 }]);
  assert.equal(projectOf(s, a), "REPORTS");
});

test("team: members and admins make team projects, viewers can't; personal and team names don't mix", async () => {
  const s = setup();
  const ws = await team(s);
  assert.equal((await create(s, inWs(MEMBER, ws), "Events")).status, 201);
  assert.equal((await create(s, inWs(VIEWER, ws), "Trips")).status, 403);
  assert.deepEqual(await projects(s, inWs(VIEWER, ws)), [{ name: "Events", count: 0 }]);
  assert.deepEqual(await projects(s, as(MEMBER)), [], "the team's project isn't in the member's personal list");
  const id = await publish(s, inWs(MEMBER, ws), "events");
  assert.equal(projectOf(s, id), "Events");
});

test("bulk move: 200 pages in one call stays under D1's 100 bound parameters", async () => {
  const s = setup();
  const ids = Array.from({ length: 200 }, (_, i) => `bulk${String(i).padStart(3, "0")}`);
  const insert = s.raw.prepare("INSERT INTO pages (id, owner_id, project, size, token_hash, permanent, created_at, updated_at) VALUES (?, ?, 'Old', 10, 'h', 1, 1, 1)");
  for (const id of ids) insert.run(id, OWNER);
  const res = await move(s, as(OWNER), { ids, project: "New" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).moved.length, 200);
  assert.equal((s.raw.prepare("SELECT COUNT(*) AS n FROM pages WHERE project = 'New'").get() as { n: number }).n, 200);
  // A Member's move in a team adds one more parameter (created_by); still fine.
  const ws = await team(s);
  const wsId = Number((s.raw.prepare("SELECT id FROM workspaces LIMIT 1").get() as { id: number }).id);
  const teamIds = ids.map((id) => `t${id}`);
  const ins2 = s.raw.prepare("INSERT INTO pages (id, owner_id, workspace_id, created_by, project, size, token_hash, permanent, created_at, updated_at) VALUES (?, ?, ?, ?, 'A', 10, 'h', 1, 1, 1)");
  for (const id of teamIds) ins2.run(id, -wsId, wsId, MEMBER);
  const m = await move(s, inWs(MEMBER, ws), { ids: teamIds, project: "B" });
  assert.equal(m.status, 200, await m.clone().text());
  assert.equal((await m.json()).moved.length, 200);
});

test("team: a made project holding pages a Member can't open stays hidden from them", async () => {
  const s = setup();
  const ws = await team(s);
  assert.equal((await create(s, inWs(ADMIN, ws), "Acme acquisition")).status, 201);
  assert.equal((await create(s, inWs(ADMIN, ws), "Empty one")).status, 201);
  const secret = await publish(s, inWs(ADMIN, ws), "acme acquisition");
  // Only the Admin's own: take it out of workspace-wide view.
  s.raw.prepare("UPDATE pages SET access = 'people' WHERE id = ?").run(secret);
  const seen = (await projects(s, inWs(VIEWER, ws))).map((p) => p.name);
  assert.ok(!seen.includes("Acme acquisition"), JSON.stringify(seen));
  assert.ok(seen.includes("Empty one"), "a truly empty project still shows, to publish into");
  assert.ok((await projects(s, inWs(ADMIN, ws))).some((p) => p.name === "Acme acquisition" && p.count === 1));
});

test("an owner can make up to 500 projects on purpose", async () => {
  const s = setup();
  const insert = s.raw.prepare("INSERT INTO projects (owner_id, name, created_at) VALUES (?, ?, 1)");
  for (let i = 0; i < 500; i++) insert.run(OWNER, `p${i}`);
  const r = await create(s, as(OWNER), "One more");
  assert.equal(r.status, 400);
  assert.equal((await create(s, as(OWNER), "P7")).status, 200, "an existing name still answers");
});

test("rename and delete find the project whatever case the name is typed in", async () => {
  const s = setup();
  assert.equal((await create(s, as(OWNER), "Acme")).status, 201);
  const a = await publish(s, as(OWNER), "Acme");
  // An old label that differs only by case, from before names matched.
  const b = await publish(s, as(OWNER), "");
  s.raw.prepare("UPDATE pages SET project = 'acme' WHERE id = ?").run(b);

  const renamed = await send(s, as(OWNER), "PATCH", "/api/me/projects/ACME", { name: "Foo" });
  assert.equal(renamed.status, 200, await renamed.clone().text());
  assert.equal((await renamed.json()).moved, 2, "both spellings move");
  assert.equal(projectOf(s, a), "Foo");
  assert.equal(projectOf(s, b), "Foo");
  assert.deepEqual(await projects(s, as(OWNER)), [{ name: "Foo", count: 2 }], "one project, the made row followed");

  const deleted = await send(s, as(OWNER), "DELETE", "/api/me/projects/foo");
  assert.equal(deleted.status, 200);
  assert.equal(projectOf(s, a), null);
  assert.deepEqual(await projects(s, as(OWNER)), []);

  // A page-only project deletes in any case too.
  const c = await publish(s, as(OWNER), "Ops");
  assert.equal((await send(s, as(OWNER), "DELETE", "/api/me/projects/OPS")).status, 200);
  assert.equal(projectOf(s, c), null);
});

test("made projects: accented names match the way SQLite does (A–Z only), so nothing hides", async () => {
  const s = setup();
  await publish(s, as(OWNER), "Église");
  const made = await (await create(s, as(OWNER), "église")).json();
  const names = (await projects(s, as(OWNER))).map((p) => p.name);
  assert.ok(names.includes(made.name), JSON.stringify({ made, names }));
});
