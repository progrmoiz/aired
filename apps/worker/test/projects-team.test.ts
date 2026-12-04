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
