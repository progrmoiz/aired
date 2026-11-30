import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

/** The six leftovers from the re-check of the Team workspaces security review (a–f). */

const { getAccessEntries } = await import("../src/lib/access-store.ts");
const { createWorkspace, createInvite, putShare, setWorkspacePlan, INVITES_PER_INVITER_PER_DAY } = await import("../src/lib/workspace-store.ts");
const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");

const OWNER = 1, MEMBER = 3, OTHER = 5;
type S = ReturnType<typeof setupApi>;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", ...extra });
const web = (id: number) => as(id, { "X-Test-Via": "cookie" });
const json = async (r: Response): Promise<any> => r.json();
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => { const o = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = o; } };

/**
 * The test D1 (node:sqlite) can't bind one value to a repeated ?1, which
 * findUidByCustomer uses; D1 can. Rewrite those to plain ? with the value
 * repeated (the same shim as test/upgrade-prompts.test.ts).
 */
function numberedParams(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "prepare") return Reflect.get(target, prop);
      return (q: string) => {
        if (!/\?1\b/.test(q) || /\?2\b/.test(q)) return target.prepare(q);
        const times = (q.match(/\?1\b/g) ?? []).length;
        const stmt = target.prepare(q.replace(/\?1\b/g, "?"));
        const bind = stmt.bind.bind(stmt);
        (stmt as { bind: unknown }).bind = (v: unknown) => bind(...Array(times).fill(v));
        return stmt;
      };
    },
  });
}

function setup(): S {
  resetRateLimitsForTests();
  const s = setupApi();
  Object.assign(s.env, { SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", TEAM_PLAN_ENABLED: "1" });
  for (let id = 1; id <= 8; id++) s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, `u${id}@acme.com`, `User ${id}`, `u${id}`);
  return s;
}
async function team(s: S) {
  const ws = (await json(await s.post("/api/workspaces", { name: "Acme" }, as(OWNER)))).id as string;
  for (const u of [MEMBER, OTHER]) {
    const inv = await json(await s.post(`/api/workspaces/${ws}/invites`, { role: "member" }, as(OWNER)));
    assert.equal((await s.post("/api/workspaces/invites/accept", { token: new URL(inv.url).hash.slice(6) }, as(u))).status, 200);
  }
  return { ws, id: Number(ws.slice(3)) };
}

test("a) leaving a group or deleting it bumps the access version of restricted pages shared with it", async () => {
  const s = setup();
  const { ws } = await team(s);
  const page = (await json(await s.post("/api/publish", { html: "<h1>x</h1>" }, as(OWNER, { "X-Aired-Workspace": ws })))).id;
  await s.post(`/api/pages/${page}/general-access`, { access: "restricted" }, as(OWNER), "PUT");
  const gid = (await json(await s.post(`/api/workspaces/${ws}/groups`, { name: "Design" }, as(OWNER)))).id;
  await s.post(`/api/workspaces/${ws}/groups/${gid}/members`, { user_id: MEMBER }, as(OWNER));
  await s.post(`/api/pages/${page}/shares`, { to: `group:${gid}`, level: "view" }, as(OWNER));
  const version = () => (s.raw.prepare("SELECT access_version AS v FROM pages WHERE id = ?").get(page) as { v: number }).v;
  assert.equal(version(), 0);
  await s.call(`/api/workspaces/${ws}/groups/${gid}/members/${MEMBER}`, { method: "DELETE", headers: as(OWNER) });
  assert.equal(version(), 1);
  assert.deepEqual(await getAccessEntries(s.env.DB, page, true), ["#v1"]);
  await s.call(`/api/workspaces/${ws}/groups/${gid}`, { method: "DELETE", headers: as(OWNER) });
  assert.equal(version(), 2);
});

test("b) guests count toward the plan's people limit on team pages too: a pending workspace is on Free", async () => {
  const s = setup();
  const { ws, id } = await team(s);
  const page = (await json(await s.post("/api/publish", { html: "<h1>x</h1>" }, as(OWNER, { "X-Aired-Workspace": ws })))).id;
  for (const e of ["a@x.com", "b@x.com", "c@x.com"]) assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: e, level: "view" }, web(OWNER)))).status, 201);
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "d@x.com", level: "view" }, web(OWNER)))).status, 402);
  // Changing an existing guest's level still works at the limit.
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "a@x.com", level: "comment" }, web(OWNER)))).status, 201);
  // On Team (paid) the limit is Pro's.
  s.raw.prepare("UPDATE workspaces SET plan = 'team' WHERE id = ?").run(id);
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "d@x.com", level: "view" }, web(OWNER)))).status, 201);
});

test("c) the caps are single conditional statements: parallel requests can't get past them", async () => {
  const s = setup();
  // Workspaces: one pending at a time, even when several are made at once.
  const made = await Promise.all(["A1", "A2", "A3", "A4"].map((n, i) => createWorkspace(s.env.DB, { name: n, slug: `a-${i}`, ownerId: 7, now: Date.now() })));
  assert.equal(made.filter((r) => r.ok).length, 1);
  assert.ok(made.some((r) => !r.ok && r.reason === "pending_exists"));
  // Invites: the per-inviter daily cap holds in the insert (deleted workspaces' invites count).
  const { id } = await team(s);
  const ins = s.raw.prepare("INSERT INTO workspace_invites (id, workspace_id, kind, role, token_hash, invited_by, created_at, expires_at, revoked_at) VALUES (?, 999, 'link', 'viewer', ?, ?, ?, ?, ?)");
  const already = (s.raw.prepare("SELECT count(*) AS n FROM workspace_invites WHERE invited_by = ?").get(OWNER) as { n: number }).n;
  for (let i = 0; i < INVITES_PER_INVITER_PER_DAY - 1 - already; i++) ins.run(`inv_z${i}`, `hz${i}`, OWNER, Date.now(), Date.now() + 1e9, Date.now());
  const two = await Promise.all([0, 1, 2].map((i) => createInvite(s.env.DB, { id: `inv_p${i}`, workspaceId: id, kind: "link", email: null, role: "viewer", tokenHash: `hp${i}`, invitedBy: OWNER, now: Date.now() })));
  assert.equal(two.filter((r) => r.ok).length, 1, "only the last allowed invite goes in");
  assert.ok(two.some((r) => !r.ok && r.reason === "inviter_daily"));
  // Guests: the people limit holds in the insert.
  const page = (await json(await s.post("/api/publish", { html: "<h1>x</h1>" }, as(OWNER)))).id;
  const put = (e: string) => putShare(s.env.DB, { pageId: page, type: "email", grantee: e, level: "view", createdBy: OWNER, now: Date.now(), expiresAt: null, workspaceId: null, peopleLimit: 3 });
  const res = await Promise.all(["a@x.com", "b@x.com", "c@x.com", "d@x.com", "e@x.com"].map(put));
  assert.equal(res.filter(Boolean).length, 3);
  assert.equal(await put("a@x.com"), true, "an existing guest can always be changed");
});

test("c) the routes answer the cap that stopped them", async () => {
  const s = setup();
  await s.post("/api/workspaces", { name: "First" }, as(OWNER));
  const second = await s.post("/api/workspaces", { name: "Second" }, as(OWNER));
  assert.equal(second.status, 409);
  assert.equal((await errorOf(second)).code, "pending_workspace");
});

test("d) the Team webhook needs the workspace's primary owner as payer, and only its own subscription changes it", async () => {
  const s = setup();
  const { id } = await team(s);
  s.env.DB = numberedParams(s.env.DB);
  Object.assign(s.env, { BILLING_ENABLED: "1", STRIPE_SECRET_KEY: "rk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_PRICE_TEAM_MONTHLY: "price_team", STRIPE_PRICE_YEARLY: "price_pro_y", STRIPE_PRICE_MONTHLY: "price_pro_m" });
  const end = Math.floor((Date.now() + 30 * 86400000) / 1000);
  const subs: Record<string, unknown> = {};
  const sub = (sid: string, uid: number, status: string) => (subs[sid] = { id: sid, object: "subscription", customer: `cus_${uid}`, status, metadata: { uid: String(uid), workspace_id: String(id) }, items: { data: [{ price: { id: "price_team", recurring: { interval: "month" } }, current_period_end: end }] } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const m = /\/v1\/subscriptions\/(sub_\w+)/.exec(String(url));
    return m && subs[m[1]!] ? new Response(JSON.stringify(subs[m[1]!]), { status: 200 }) : new Response("{}", { status: 404 });
  }) as typeof fetch;
  const send = async (evt: string, sid: string) => {
    const body = JSON.stringify({ id: evt, type: "customer.subscription.updated", data: { object: { id: sid, object: "subscription" } } });
    const t = Math.floor(Date.now() / 1000);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("whsec_test"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`))).toString("hex");
    return s.call("/api/billing/webhook", { method: "POST", body, headers: { "Stripe-Signature": `t=${t},v1=${sig}`, "Content-Type": "application/json" } });
  };
  const plan = () => s.raw.prepare("SELECT plan, subscription_id FROM workspaces WHERE id = ?").get(id) as { plan: string; subscription_id: string | null };
  try {
    // Someone else paying can't turn the workspace on.
    sub("sub_other", MEMBER, "active");
    assert.equal((await send("evt_1", "sub_other")).status, 200);
    assert.equal(plan().plan, "pending");
    // The primary owner's subscription does, and is recorded.
    sub("sub_own", OWNER, "active");
    await send("evt_2", "sub_own");
    assert.deepEqual({ ...plan() }, { plan: "team", subscription_id: "sub_own" });
    // A late cancelled event from an older subscription of the owner's changes nothing.
    sub("sub_old", OWNER, "canceled");
    await send("evt_3", "sub_old");
    assert.equal(plan().plan, "team");
    // Its own subscription ending lapses it.
    sub("sub_own", OWNER, "canceled");
    await send("evt_4", "sub_own");
    assert.equal(plan().plan, "lapsed");
    // A new paid subscription after that takes over.
    sub("sub_new", OWNER, "active");
    await send("evt_5", "sub_new");
    assert.deepEqual({ ...plan() }, { plan: "team", subscription_id: "sub_new" });
  } finally {
    globalThis.fetch = realFetch;
  }
  // The store guard on its own.
  assert.equal(await setWorkspacePlan(s.env.DB, id, { plan: "lapsed" }, "test", Date.now(), { id: "sub_stale", paid: false }), false);
});

test("e) outside email shares need the website's session: not a CLI token, a key or a connected app", async () => {
  const s = setup();
  const page = (await json(await s.post("/api/publish", { html: "<h1>x</h1>" }, as(OWNER)))).id;
  for (const via of ["cli", "key", "oauth"]) {
    const r = await s.post(`/api/pages/${page}/shares`, { to: "kim@client.com", level: "view" }, as(OWNER, { "X-Test-Via": via }));
    assert.equal(r.status, 403, via);
    assert.equal((await errorOf(r)).code, "person_required");
  }
  assert.equal((await quiet(() => s.post(`/api/pages/${page}/shares`, { to: "kim@client.com", level: "view" }, web(OWNER)))).status, 201);
});

test("f) one pending workspace per person, so free workspaces can't multiply Free quotas", async () => {
  const s = setup();
  const first = await json(await s.post("/api/workspaces", { name: "First" }, as(OWNER)));
  assert.equal((await s.post("/api/workspaces", { name: "Second" }, as(OWNER))).status, 409);
  // Once the first has a Team plan, another can be made.
  s.raw.prepare("UPDATE workspaces SET plan = 'team' WHERE id = ?").run(Number(first.id.slice(3)));
  assert.equal((await s.post("/api/workspaces", { name: "Second" }, as(OWNER))).status, 201);
  // Deleting the pending one frees the slot too.
  const third = await s.post("/api/workspaces", { name: "Third" }, as(OWNER));
  assert.equal(third.status, 409);
});
