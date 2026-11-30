import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

/** The fixes from the independent security review of the Team workspaces branch, one test per finding. */

const { getEntitlements } = await import("../src/lib/entitlements.ts");
const { getAccessEntries } = await import("../src/lib/access-store.ts");
const { gateMaterial } = await import("../src/lib/access-list.ts");
const { levelOn } = await import("../src/lib/workspace-access.ts");
const { EMAILS_PER_SENDER_PER_DAY, INVITES_PER_INVITER_PER_DAY } = await import("../src/lib/workspace-store.ts");
const { isTeamPrice, teamExtraSeats } = await import("../src/lib/billing/webhook-plan.ts");
const { normalizeSubscription } = await import("../src/lib/billing/stripe-shapes.ts");
const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");

// Workers have crypto.subtle.timingSafeEqual (the admin token check); Node doesn't.
const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean };
if (subtle.timingSafeEqual === undefined) {
  subtle.timingSafeEqual = (a, b) => { const x = new Uint8Array(a), y = new Uint8Array(b); return x.length === y.length && x.every((v, i) => v === y[i]); };
}

const OWNER = 1, ADMIN = 2, MEMBER = 3, VIEWER = 4;
type S = ReturnType<typeof setupApi>;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", ...extra });
/** The website's own session: the only caller that may share with an outside email (lib routes/workspaces.ts). */
const web = (id: number) => as(id, { "X-Test-Via": "cookie" });
const inWs = (id: number, ws: string) => as(id, { "X-Aired-Workspace": ws });
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

function setup(): S {
  resetRateLimitsForTests();
  const s = setupApi();
  Object.assign(s.env, { SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", TEAM_PLAN_ENABLED: "1", ADMIN_TOKEN: "a".repeat(40) });
  for (let id = 1; id <= 12; id++) s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, `u${id}@acme.com`, `User ${id}`, `u${id}`);
  return s;
}
const json = async (r: Response): Promise<any> => r.json();
async function createWs(s: S, owner: number, name = "Acme") {
  const r = await s.post("/api/workspaces", { name }, as(owner));
  assert.equal(r.status, 201, await r.clone().text());
  return (await json(r)).id as string;
}
async function linkInvite(s: S, ws: string, by: number, role: string) {
  const r = await s.post(`/api/workspaces/${ws}/invites`, { role }, as(by));
  assert.equal(r.status, 201, await r.clone().text());
  const b = await json(r);
  return { id: b.id as string, token: new URL(b.url).hash.replace("#join=", "") };
}
const accept = (s: S, token: string, who: number) => s.post("/api/workspaces/invites/accept", { token }, as(who));
async function team(s: S) {
  const ws = await createWs(s, OWNER);
  for (const [u, role] of [[ADMIN, "admin"], [MEMBER, "member"], [VIEWER, "viewer"]] as const) assert.equal((await accept(s, (await linkInvite(s, ws, OWNER, role)).token, u)).status, 200);
  return ws;
}
const publish = async (s: S, headers: Record<string, string>, html = "<h1>Q4</h1>") => json(await s.post("/api/publish", { html }, headers));

test("P1: a new workspace is pending with Free limits; only billing or the operator makes it Team", async () => {
  const s = setup();
  const ws = await createWs(s, OWNER);
  const id = Number(ws.slice(3));
  assert.equal((s.raw.prepare("SELECT plan FROM workspaces WHERE id = ?").get(id) as { plan: string }).plan, "pending");
  const free = await getEntitlements(s.env as never, -id);
  assert.deepEqual([free.plan, free.badge, free.paid, free.maxBytes], ["free", true, false, 2 * 1024 * 1024]);
  // Publishing works, with Free limits: a 3 MB page is refused.
  assert.equal((await s.post("/api/publish", { html: "<p>" + "x".repeat(3 * 1024 * 1024) + "</p>" }, inWs(OWNER, ws))).status, 400);
  assert.ok((await publish(s, inWs(OWNER, ws))).id);
  // Members have no way to set the plan.
  assert.equal((await s.post(`/api/workspaces/${ws}`, { name: "Acme", plan: "team" }, as(OWNER), "PATCH")).status, 200);
  assert.equal((s.raw.prepare("SELECT plan FROM workspaces WHERE id = ?").get(id) as { plan: string }).plan, "pending");
  // The operator (ADMIN_TOKEN) turns a pilot on.
  assert.equal((await s.post(`/api/admin/workspaces/${id}/plan`, { plan: "team", extra_seats: 2 }, { "X-Admin-Token": "nope" })).status, 404);
  const on = await s.post(`/api/admin/workspaces/${id}/plan`, { plan: "team", extra_seats: 2 }, { "X-Admin-Token": "a".repeat(40) });
  assert.equal(on.status, 200, await on.clone().text());
  assert.equal((await getEntitlements(s.env as never, -id)).plan, "team");
  assert.equal((s.raw.prepare("SELECT extra_seats FROM workspaces WHERE id = ?").get(id) as { extra_seats: number }).extra_seats, 2);
  // A lapsed plan can't publish new pages.
  await s.post(`/api/admin/workspaces/${id}/plan`, { plan: "lapsed" }, { "X-Admin-Token": "a".repeat(40) });
  assert.equal((await s.post("/api/publish", { html: "<h1>x</h1>" }, inWs(OWNER, ws))).status, 402);
});

test("P1: the Stripe side reads a Team subscription's workspace and extra seats, and only Team prices count", () => {
  const env = { STRIPE_PRICE_TEAM_MONTHLY: "price_tm", STRIPE_PRICE_TEAM_YEARLY: "price_ty", STRIPE_PRICE_TEAM_SEAT_MONTHLY: "price_sm", STRIPE_PRICE_TEAM_SEAT_YEARLY: "price_sy" };
  assert.equal(isTeamPrice("price_tm", env), true);
  assert.equal(isTeamPrice("price_pro", env), false);
  assert.equal(isTeamPrice(null, env), false);
  assert.equal(isTeamPrice("", {}), false, "unset prices never match");
  const sub = normalizeSubscription({
    id: "sub_1", customer: "cus_1", status: "active", metadata: { uid: "1", workspace_id: "7" },
    items: { data: [{ price: { id: "price_tm", recurring: { interval: "month" } }, current_period_end: 1900000000 }, { price: { id: "price_sm" }, quantity: 3 }] },
  })!;
  assert.equal(sub.workspaceId, 7);
  assert.equal(teamExtraSeats(sub.moreItems, env), 3);
  // A Pro subscription is shaped exactly as before.
  const pro = normalizeSubscription({ id: "sub_2", customer: "cus_2", status: "active", metadata: { uid: "1" }, items: { data: [{ price: { id: "price_pro" } }] } })!;
  assert.equal("workspaceId" in pro, false);
  assert.equal("moreItems" in pro, false);
});

test("P2a: removing someone revokes the invites they made; demotion revokes those above the new role; no self-accept", async () => {
  const s = setup();
  const ws = await team(s);
  // A removed Admin's own link can't bring them back.
  const adminLink = await linkInvite(s, ws, ADMIN, "admin");
  assert.equal((await s.call(`/api/workspaces/${ws}/members/${ADMIN}`, { method: "DELETE", headers: as(OWNER) })).status, 200);
  assert.equal((await accept(s, adminLink.token, ADMIN)).status, 404);
  assert.equal((await accept(s, adminLink.token, 9)).status, 404, "revoked for everyone");
  // Demoted Admin → Member: their Admin invites go, Member ones stay.
  assert.equal((await accept(s, (await linkInvite(s, ws, OWNER, "admin")).token, 5)).status, 200);
  const asAdmin = await linkInvite(s, ws, 5, "admin");
  const asMember = await linkInvite(s, ws, 5, "member");
  assert.equal((await s.post(`/api/workspaces/${ws}/members/5`, { role: "member" }, as(OWNER), "PATCH")).status, 200);
  assert.equal((await accept(s, asAdmin.token, 10)).status, 404);
  // Demoted further to Viewer: everything they made goes, so they can't leave and come back as a Member.
  assert.equal((await s.post(`/api/workspaces/${ws}/members/5`, { role: "viewer" }, as(OWNER), "PATCH")).status, 200);
  assert.equal((await s.post(`/api/workspaces/${ws}/leave`, {}, as(5))).status, 200);
  assert.equal((await accept(s, asMember.token, 5)).status, 404);
  // Nobody accepts an invite they made themselves.
  const own = await linkInvite(s, ws, MEMBER, "member");
  assert.equal((await accept(s, own.token, MEMBER)).status, 404);
  // An inviter who can no longer invite at that role (role changed outside the route) can't hand the seat on.
  const stale = await linkInvite(s, ws, MEMBER, "member");
  s.raw.prepare("UPDATE workspace_members SET role = 'viewer' WHERE user_id = ?").run(MEMBER);
  assert.equal((await accept(s, stale.token, 11)).status, 404);
});

test("P2b: with the switch off, shares and team access count for nothing, and owners can still see and remove shares", async () => {
  const s = setup();
  const ws = await team(s);
  const teamPage = (await publish(s, inWs(OWNER, ws))).id;
  const mine = (await publish(s, as(OWNER))).id;
  await s.post(`/api/pages/${teamPage}/shares`, { to: "workspace", level: "edit" }, as(OWNER));
  await quiet(() => s.post(`/api/pages/${mine}/shares`, { to: "kim@client.com", level: "view" }, web(OWNER)));
  const teamOwner = (s.raw.prepare("SELECT owner_id FROM pages WHERE id = ?").get(teamPage) as { owner_id: number }).owner_id;
  assert.equal(await levelOn(s.env as never, { id: MEMBER, email: null }, { id: teamPage, ownerId: teamOwner }), "edit");
  delete (s.env as Record<string, unknown>).TEAM_PLAN_ENABLED;
  assert.equal(await levelOn(s.env as never, { id: MEMBER, email: null }, { id: teamPage, ownerId: teamOwner }), null);
  assert.equal(await levelOn(s.env as never, { id: OWNER, email: null }, { id: teamPage, ownerId: teamOwner }), null, "even Owners: nothing team-shaped works");
  assert.equal(await levelOn(s.env as never, { id: OWNER, email: null }, { id: mine, ownerId: OWNER }), "full", "your own personal page is untouched");
  assert.equal(await levelOn(s.env as never, { id: 9, email: "kim@client.com" }, { id: mine, ownerId: OWNER }), null);
  assert.equal((await s.post(`/api/pages/${teamPage}`, { html: "<h1>x</h1>" }, as(MEMBER), "PUT")).status, 403);
  assert.equal((await s.post(`/api/pages/${teamPage}`, { html: "<h1>x</h1>" }, as(OWNER), "PUT")).status, 403);
  // The guest is out of every gate's list.
  assert.deepEqual(await getAccessEntries(s.env.DB, mine, false), []);
  // And the owner can still see and remove the share.
  const list = await json(await s.call(`/api/pages/${mine}/shares`, { headers: as(OWNER) }));
  assert.equal(list.shares[0].to, "kim@client.com");
  assert.equal((await s.call(`/api/pages/${mine}/shares`, { method: "DELETE", body: JSON.stringify({ to: "kim@client.com" }), headers: { ...as(OWNER), "Content-Type": "application/json" } })).status, 200);
  assert.equal((await s.post(`/api/pages/${mine}/shares`, { to: "eve@client.com", level: "view" }, web(OWNER))).status, 404, "no new shares while off");
});

test("P2c: workspace creation caps count deleted ones; names are screened; invites capped per inviter", async () => {
  const s = setup();
  assert.equal((await errorOf(await s.post("/api/workspaces", { name: "PayPal Support" }, as(OWNER)))).code, "name_refused");
  assert.equal((await errorOf(await s.post("/api/workspaces", { name: "Сhase Bank" }, as(OWNER)))).code, "name_refused", "other alphabets can't pose as a brand");
  for (const n of ["One", "Two", "Three"]) {
    const ws = await createWs(s, OWNER, n);
    assert.equal((await s.call(`/api/workspaces/${ws}`, { method: "DELETE", headers: as(OWNER) })).status, 200);
  }
  const fourth = await s.post("/api/workspaces", { name: "Four" }, as(OWNER));
  assert.equal(fourth.status, 429, "deleted workspaces still count toward the day's three");
  const ws = await createWs(s, 2, "Acme");
  assert.equal((await errorOf(await s.post(`/api/workspaces/${ws}`, { name: "Wells Fargo login" }, as(2), "PATCH"))).code, "name_refused");
  // Per inviter, across workspaces: fill the day with rows (deleted workspaces' invites count too).
  const ins = s.raw.prepare("INSERT INTO workspace_invites (id, workspace_id, kind, role, token_hash, invited_by, created_at, expires_at, revoked_at) VALUES (?, 999, 'link', 'viewer', ?, 2, ?, ?, ?)");
  for (let i = 0; i < INVITES_PER_INVITER_PER_DAY; i++) ins.run(`inv_x${i}`, `h${i}`, Date.now(), Date.now() + 1e9, Date.now());
  const over = await s.post(`/api/workspaces/${ws}/invites`, { role: "viewer" }, as(2));
  assert.equal(over.status, 429);
});

test("P2c: invite and guest emails share a durable daily cap per sender, and an existing share isn't emailed again", async () => {
  const s = setup();
  const ws = await createWs(s, OWNER);
  const page = (await publish(s, as(OWNER))).id;
  const sends = () => (s.raw.prepare("SELECT count(*) AS n FROM workspace_email_sends WHERE sender_id = ?").get(OWNER) as { n: number }).n;
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "kim@client.com", level: "view" }, web(OWNER)))).status, 201);
  assert.equal(sends(), 1);
  // Again for the same address while it's in date: the level changes, no second email.
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "kim@client.com", level: "comment" }, web(OWNER)))).status, 201);
  assert.equal(sends(), 1);
  // Use up the day.
  const ins = s.raw.prepare("INSERT INTO workspace_email_sends (sender_id, kind, at) VALUES (?, 'share', ?)");
  for (let i = 1; i < EMAILS_PER_SENDER_PER_DAY; i++) ins.run(OWNER, Date.now());
  assert.equal((await quiet(() => s.post(`/api/workspaces/${ws}/invites`, { email: "new@acme.com", role: "viewer" }, as(OWNER)))).status, 429);
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "lee@client.com", level: "view" }, web(OWNER)))).status, 429);
  // Deleting and re-adding doesn't get round it.
  await s.call(`/api/pages/${page}/shares`, { method: "DELETE", body: JSON.stringify({ to: "kim@client.com" }), headers: { ...as(OWNER), "Content-Type": "application/json" } });
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "kim@client.com", level: "view" }, web(OWNER)))).status, 429);
});

test("P2c: on a personal page, guests count toward the plan's people limit with the page's own list", async () => {
  const s = setup();
  const page = (await publish(s, as(OWNER))).id;
  for (const e of ["a@x.com", "b@x.com", "c@x.com"]) assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: e, level: "view" }, web(OWNER)))).status, 201);
  const fourth = await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "d@x.com", level: "view" }, web(OWNER)));
  assert.equal(fourth.status, 402, "Free lists 3 people a page");
});

test("P2d: agents (API keys, connected apps) can't share with email addresses", async () => {
  const s = setup();
  const ws = await team(s);
  const page = (await publish(s, inWs(OWNER, ws))).id;
  const id = Number(ws.slice(3));
  for (const headers of [{ "X-Test-User": String(OWNER), "X-Test-Key-Workspace": String(id) }, as(OWNER, { "X-Test-Via": "oauth" })]) {
    const r = await s.post(`/api/pages/${page}/shares`, { to: "attacker@evil.com", level: "view" }, headers);
    assert.equal(r.status, 403);
    assert.equal((await errorOf(r)).code, "person_required");
  }
  // A member's email over a key becomes a member share, which is fine.
  assert.equal((await s.post(`/api/pages/${page}/shares`, { to: `u${MEMBER}@acme.com`, level: "edit" }, { "X-Test-User": String(OWNER), "X-Test-Key-Workspace": String(id) })).status, 201);
  assert.equal((await s.post(`/api/pages/${page}/shares`, { to: "workspace", level: "view" }, as(OWNER, { "X-Test-Via": "oauth" }))).status, 201);
});

test("P3a: removing a share or a member bumps the page's access version, which changes the gate material", async () => {
  const s = setup();
  const ws = await team(s);
  const page = (await publish(s, inWs(OWNER, ws))).id;
  await s.post(`/api/pages/${page}/general-access`, { access: "restricted" }, as(OWNER), "PUT");
  const material = async () => gateMaterial(null, "people", await getAccessEntries(s.env.DB, page, true));
  const m0 = await material();
  await s.post(`/api/pages/${page}/shares`, { to: `user:${MEMBER}`, level: "view" }, as(OWNER));
  await s.call(`/api/pages/${page}/shares`, { method: "DELETE", body: JSON.stringify({ to: `user:${MEMBER}` }), headers: { ...as(OWNER), "Content-Type": "application/json" } });
  const m1 = await material();
  assert.notEqual(m1, m0);
  await s.call(`/api/workspaces/${ws}/members/${VIEWER}`, { method: "DELETE", headers: as(OWNER) });
  assert.notEqual(await material(), m1);
});

test("P3c: an update uses the team page's own plan, whatever workspace the request names", async () => {
  const s = setup();
  const ws = await team(s);
  const id = Number(ws.slice(3));
  s.raw.prepare("UPDATE workspaces SET plan = 'team' WHERE id = ?").run(id);
  const page = (await publish(s, inWs(MEMBER, ws))).id;
  const big = "<p>" + "x".repeat(3 * 1024 * 1024) + "</p>";
  // The member is on Free personally and the request says "personal": the team's Pro-size limit still applies.
  assert.equal((await s.post(`/api/pages/${page}`, { html: big }, inWs(MEMBER, "personal"), "PUT")).status, 200);
  // A personal page keeps the person's own limit.
  const mine = (await publish(s, as(MEMBER))).id;
  assert.equal((await s.post(`/api/pages/${mine}`, { html: big }, inWs(MEMBER, ws), "PUT")).status, 400);
});

test("P3d: deleting a page deletes its shares; a transfer drops the old owner's shares", async () => {
  const s = setup();
  const page = (await publish(s, as(OWNER))).id;
  await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "kim@client.com", level: "view" }, web(OWNER)));
  assert.equal((await s.call(`/api/pages/${page}`, { method: "DELETE", headers: as(OWNER) })).status, 200);
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM page_shares WHERE page_id = ?").get(page) as { n: number }).n, 0);
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(new URL("../src/lib/transfer.ts", import.meta.url), "utf8"), /DELETE FROM page_shares WHERE page_id IN \(\$\{moved\}\)/);
});

test("member removal deletes shares to their email on that workspace's pages", async () => {
  const s = setup();
  const ws = await team(s);
  const page = (await publish(s, inWs(OWNER, ws))).id;
  // A share to the member's address that predates them joining (or was added by hand).
  s.raw.prepare("INSERT INTO page_shares (page_id, grantee_type, grantee, level, created_by, created_at) VALUES (?, 'email', ?, 'view', 1, 1)").run(page, `u${MEMBER}@acme.com`);
  await s.call(`/api/workspaces/${ws}/members/${MEMBER}`, { method: "DELETE", headers: as(OWNER) });
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM page_shares WHERE page_id = ?").get(page) as { n: number }).n, 0);
});
