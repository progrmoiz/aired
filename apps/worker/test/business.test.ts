import { setupApi, errorOf } from "./helpers/api-app.ts";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

/**
 * Business features of team workspaces (Phases 12–14) through the real
 * routes on real SQLite: company domains (DNS TXT verify, ask/auto join),
 * the audit log and its CSV export, SSO through WorkOS (portal, sign-in
 * callback, "require SSO") and directory sync (SCIM) webhooks. WorkOS and
 * DNS-over-HTTPS are stubbed at fetch.
 */

const { authSso } = await import("../src/routes/auth-sso.ts");
const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");
const { levelOn } = await import("../src/lib/workspace-access.ts");
const { verifyWebhook, parseDirectoryEvent } = await import("../src/lib/workos-sso.ts");
const { txtValues } = await import("../src/lib/dns-verify.ts");
const { csvCell } = await import("../src/lib/business-store.ts");
const { verifySession } = await import("../src/lib/jwt.ts");

const OWNER = 1, ADMIN = 2, MEMBER = 3, VIEWER = 4, OUTSIDER = 9;
const ORG = "org_01ACME";
type S = ReturnType<typeof setupApi>;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", ...extra });
const inWs = (id: number, ws: string, extra: Record<string, string> = {}) => as(id, { "X-Aired-Workspace": ws, ...extra });
const json = async (r: Response): Promise<any> => r.json();

// fetch stubs: DNS TXT answers by name, and WorkOS endpoints.
const realFetch = globalThis.fetch;
let txt: Record<string, string[]> = {};
let workos: { profile?: Record<string, unknown>; orgs: number; portals: string[]; orgBodies?: string[] } = { orgs: 0, portals: [] };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "cloudflare-dns.com") {
    const answers = txt[url.searchParams.get("name") ?? ""];
    return new Response(JSON.stringify(answers ? { Status: 0, Answer: answers.map((v) => ({ type: 16, data: `"${v}"` })) } : { Status: 3 }), { headers: { "Content-Type": "application/dns-json" } });
  }
  if (url.hostname === "workos.test") {
    if (url.pathname === "/organizations") { workos.orgs++; (workos.orgBodies ??= []).push(String(init?.body)); return Response.json({ id: ORG }); }
    if (url.pathname === "/portal/generate_link") { workos.portals.push(String(init?.body)); return Response.json({ link: "https://setup.workos.com/portal/abc" }); }
    if (url.pathname === "/sso/token") return workos.profile ? Response.json({ profile: workos.profile }) : new Response("no", { status: 400 });
  }
  return realFetch(input, init);
}) as typeof fetch;
afterEach(() => { txt = {}; workos = { orgs: 0, portals: [] }; });

function setup(): S {
  resetRateLimitsForTests();
  const s = setupApi({ routes: (app) => app.route("/auth", authSso as never) });
  Object.assign(s.env, {
    SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", TEAM_PLAN_ENABLED: "1", ADMIN_TOKEN: "a".repeat(40),
    SSO_ENABLED: "1", WORKOS_CLIENT_ID: "client_x", WORKOS_API_KEY: "sk_test_x", WORKOS_API_BASE: "https://workos.test", WORKOS_WEBHOOK_SECRET: "whsec_test",
  });
  for (let id = 1; id <= 12; id++) s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, `u${id}@acme.com`, `User ${id}`, `u${id}`);
  return s;
}

async function team(s: S, plan = "business", addons: string[] = []) {
  const ws = (await json(await s.post("/api/workspaces", { name: "Acme" }, as(OWNER)))).id as string;
  const id = Number(ws.slice(3));
  for (const [u, role] of [[ADMIN, "admin"], [MEMBER, "member"], [VIEWER, "viewer"]] as const) {
    const inv = await json(await s.post(`/api/workspaces/${ws}/invites`, { role }, as(OWNER)));
    assert.equal((await s.post("/api/workspaces/invites/accept", { token: new URL(inv.url).hash.slice(6) }, as(u))).status, 200);
  }
  s.raw.prepare("UPDATE workspaces SET plan = ?, addons = ? WHERE id = ?").run(plan, JSON.stringify(addons), id);
  return { ws, id };
}

async function verifiedDomain(s: S, ws: string, domain = "acme.com") {
  const d = await json(await s.post(`/api/workspaces/${ws}/domains`, { domain }, as(OWNER)));
  txt[d.record.name] = [d.record.value];
  const v = await s.post(`/api/workspaces/${ws}/domains/${domain}/verify`, {}, as(OWNER));
  assert.equal(v.status, 200, await v.clone().text());
  return d;
}

const verifiedIdentity = (s: S, user: number, email: string) =>
  s.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at, email_verified_at) VALUES ('workos', ?, ?, ?, 1, '2026-12-01', ?)").run(`wu_${user}_${email}`, user, email, Date.now());

test("everything here is off with the switch, and needs Business; domains and SSO are the Owner's", async () => {
  const s = setup();
  const { ws } = await team(s, "team");
  assert.equal((await s.call(`/api/workspaces/${ws}/domains`, { headers: as(OWNER) })).status, 402, "Team isn't Business");
  assert.equal((await s.call(`/api/workspaces/${ws}/audit`, { headers: as(OWNER) })).status, 402);
  s.raw.prepare("UPDATE workspaces SET plan = 'business'").run();
  assert.equal((await s.call(`/api/workspaces/${ws}/domains`, { headers: as(ADMIN) })).status, 200, "Admins can look");
  assert.equal((await s.post(`/api/workspaces/${ws}/domains`, { domain: "acme.com" }, as(ADMIN))).status, 403, "only Owners add domains");
  assert.equal((await s.call(`/api/workspaces/${ws}/domains`, { headers: as(MEMBER) })).status, 403);
  assert.equal((await s.call(`/api/workspaces/${ws}/audit`, { headers: as(MEMBER) })).status, 403);
  assert.equal((await s.call(`/api/workspaces/${ws}/domains`, { headers: as(OUTSIDER) })).status, 404, "strangers can't tell it exists");
  assert.equal((await s.post(`/api/workspaces/${ws}/domains`, { domain: "acme.com" }, { "X-Test-User": String(OWNER), "X-Test-Key-Workspace": ws.slice(3) })).status, 403, "API keys can't");
  delete (s.env as Record<string, unknown>).TEAM_PLAN_ENABLED;
  assert.equal((await s.call(`/api/workspaces/${ws}/domains`, { headers: as(OWNER) })).status, 404);
  assert.equal((await s.call(`/api/workspaces/${ws}/audit`, { headers: as(OWNER) })).status, 404);
  assert.deepEqual((await json(await s.call("/api/workspaces/joinable", { headers: as(OWNER) }))).workspaces, []);
});

test("domains: verified by a DNS TXT record; one workspace holds a domain verified; public email domains refused", async () => {
  const s = setup();
  const { ws } = await team(s);
  assert.equal((await s.post(`/api/workspaces/${ws}/domains`, { domain: "gmail.com" }, as(OWNER))).status, 400);
  assert.equal((await s.post(`/api/workspaces/${ws}/domains`, { domain: "not a domain" }, as(OWNER))).status, 400);
  const d = await json(await s.post(`/api/workspaces/${ws}/domains`, { domain: "Acme.COM" }, as(OWNER)));
  assert.equal(d.domain, "acme.com");
  assert.equal(d.record.name, "_aired-verify.acme.com");
  assert.match(d.record.value, /^aired-verify=[A-Za-z0-9_-]{32}$/);
  assert.equal(d.verified, false);
  // No record yet.
  assert.equal((await s.post(`/api/workspaces/${ws}/domains/acme.com/verify`, {}, as(OWNER))).status, 422);
  // Joining needs a verified domain.
  assert.equal((await s.post(`/api/workspaces/${ws}/domains/acme.com`, { join_mode: "auto" }, as(OWNER), "PATCH")).status, 409);
  // A wrong value isn't enough.
  txt[d.record.name] = ["aired-verify=somethingelse"];
  assert.equal((await s.post(`/api/workspaces/${ws}/domains/acme.com/verify`, {}, as(OWNER))).status, 422);
  txt[d.record.name] = ["v=spf1 -all", d.record.value];
  const v = await json(await s.post(`/api/workspaces/${ws}/domains/acme.com/verify`, {}, as(OWNER)));
  assert.equal(v.verified, true);
  // Another workspace may claim it (no squatting), but never verify it while Acme holds it.
  const other = (await json(await s.post("/api/workspaces", { name: "Other" }, as(OUTSIDER)))).id as string;
  s.raw.prepare("UPDATE workspaces SET plan = 'business' WHERE id = ?").run(Number(other.slice(3)));
  const od = await json(await s.post(`/api/workspaces/${other}/domains`, { domain: "acme.com" }, as(OUTSIDER)));
  txt[od.record.name] = [d.record.value, od.record.value];
  const taken = await s.post(`/api/workspaces/${other}/domains/acme.com/verify`, {}, as(OUTSIDER));
  assert.equal(taken.status, 409);
  assert.equal((await errorOf(taken)).code, "domain_taken");
  // The audit log has it.
  const audit = await json(await s.call(`/api/workspaces/${ws}/audit?action=domain`, { headers: as(OWNER) }));
  assert.deepEqual(audit.events.map((e: any) => e.action).sort(), ["domain.added", "domain.check_failed", "domain.check_failed", "domain.verified"]);
});

test("joining by domain: only with a verified address; auto joins at the domain's role; request waits for an Admin", async () => {
  const s = setup();
  const { ws, id } = await team(s);
  await verifiedDomain(s, ws);
  // Not on yet.
  verifiedIdentity(s, 10, "kim@acme.com");
  assert.deepEqual((await json(await s.call("/api/workspaces/joinable", { headers: as(10) }))).workspaces, []);
  assert.equal((await s.post(`/api/workspaces/${ws}/domains/acme.com`, { join_mode: "auto", join_role: "viewer" }, as(OWNER), "PATCH")).status, 200);
  const j = await json(await s.call("/api/workspaces/joinable", { headers: as(10) }));
  assert.deepEqual(j.workspaces.map((w: any) => [w.slug, w.mode, w.role]), [["acme", "auto", "viewer"]]);
  // An unverified address at the domain doesn't count (the session email isn't enough either).
  s.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('workos', 'x', 11, 'lee@acme.com', 0, '2026-12-01')").run();
  assert.deepEqual((await json(await s.call("/api/workspaces/joinable", { headers: as(11, { "X-Test-Email": "lee@acme.com" }) }))).workspaces, []);
  assert.equal((await s.post(`/api/workspaces/${ws}/join`, {}, as(11, { "X-Test-Email": "lee@acme.com" }))).status, 404);
  // Auto-join.
  const joined = await json(await s.post(`/api/workspaces/${ws}/join`, {}, as(10)));
  assert.equal(joined.joined, true);
  assert.equal((s.raw.prepare("SELECT role, source FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id) as any).source, "domain");
  // Ask to join: an Admin approves.
  await s.post(`/api/workspaces/${ws}/domains/acme.com`, { join_mode: "request", join_role: "viewer" }, as(OWNER), "PATCH");
  verifiedIdentity(s, 12, "sam@acme.com");
  const asked = await json(await s.post(`/api/workspaces/${ws}/join`, {}, as(12)));
  assert.deepEqual([asked.joined, asked.requested], [false, true]);
  assert.equal((await s.call(`/api/workspaces/${ws}/requests`, { headers: as(MEMBER) })).status, 403);
  const reqs = await json(await s.call(`/api/workspaces/${ws}/requests`, { headers: as(ADMIN) }));
  assert.deepEqual(reqs.requests.map((r: any) => r.email), ["sam@acme.com"]);
  assert.equal((await s.post(`/api/workspaces/${ws}/requests/12`, { approve: true, role: "member" }, as(ADMIN))).status, 200);
  assert.equal((s.raw.prepare("SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = 12").get(id) as any).role, "member");
  assert.equal((await s.post(`/api/workspaces/${ws}/requests/12`, { approve: true }, as(ADMIN))).status, 404, "decided once");
});

test("a domain whose TXT record went away stops letting people in on the next join", async () => {
  const s = setup();
  const { ws } = await team(s);
  const d = await verifiedDomain(s, ws);
  await s.post(`/api/workspaces/${ws}/domains/acme.com`, { join_mode: "auto", join_role: "viewer" }, as(OWNER), "PATCH");
  verifiedIdentity(s, 10, "kim@acme.com");
  // A day later, the record is gone.
  s.raw.prepare("UPDATE workspace_domains SET last_checked_at = 1").run();
  delete txt[d.record.name];
  assert.equal((await s.post(`/api/workspaces/${ws}/join`, {}, as(10))).status, 404);
  const row = s.raw.prepare("SELECT verified_at, join_mode FROM workspace_domains").get() as any;
  assert.deepEqual([row.verified_at, row.join_mode], [null, "off"]);
});

test("audit log: Owners and Admins page and filter it; the CSV export can't carry spreadsheet formulas", async () => {
  const s = setup();
  const { ws } = await team(s);
  await s.post("/api/publish", { html: "<h1>Board</h1>", title: "Board" }, inWs(MEMBER, ws));
  s.raw.prepare("UPDATE users SET name = '=HYPERLINK(\"https://evil.test\",\"x\")' WHERE id = ?").run(ADMIN);
  await s.post(`/api/workspaces/${ws}/groups`, { name: "Design" }, as(ADMIN));
  const all = await json(await s.call(`/api/workspaces/${ws}/audit?limit=200`, { headers: as(ADMIN) }));
  const actions = all.events.map((e: any) => e.action);
  for (const a of ["workspace.created", "member.invited", "invite.accepted", "page.published", "group.created"]) assert.ok(actions.includes(a), a);
  // Newest first, and paging works.
  const first = await json(await s.call(`/api/workspaces/${ws}/audit?limit=2`, { headers: as(OWNER) }));
  assert.equal(first.events.length, 2);
  const second = await json(await s.call(`/api/workspaces/${ws}/audit?limit=2&before=${first.next}`, { headers: as(OWNER) }));
  assert.ok(second.events[0].id < first.events[1].id);
  // A prefix filter.
  const members = await json(await s.call(`/api/workspaces/${ws}/audit?action=member`, { headers: as(OWNER) }));
  assert.ok(members.events.every((e: any) => e.action.startsWith("member.")));
  assert.equal((await s.call(`/api/workspaces/${ws}/audit?action=x%25`, { headers: as(OWNER) })).status, 400, "no SQL wildcards");
  // CSV.
  const csv = await s.call(`/api/workspaces/${ws}/audit/export`, { headers: as(OWNER) });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("Content-Type") ?? "", /^text\/csv/);
  assert.match(csv.headers.get("Content-Disposition") ?? "", /attachment; filename="aired-audit-acme\.csv"/);
  const body = await csv.text();
  assert.match(body, /^"time","actor_id","actor","action"/);
  assert.match(body, /"'=HYPERLINK\(""https:\/\/evil\.test"",""x""\)"/, "a formula is kept as text");
  assert.equal(csvCell("-1+1"), `"'-1+1"`);
  assert.equal(csvCell({ a: 1 }), `"{""a"":1}"`);
  // Another workspace's log is out of reach.
  const other = (await json(await s.post("/api/workspaces", { name: "Other" }, as(OUTSIDER)))).id;
  assert.equal((await s.call(`/api/workspaces/${other}/audit`, { headers: as(OWNER) })).status, 404);
});

test("SSO setup: needs the add-on and a verified domain; makes the WorkOS organization once and hands back a portal link", async () => {
  const s = setup();
  const { ws, id } = await team(s);
  const portal = () => s.post(`/api/workspaces/${ws}/sso/portal`, { intent: "sso" }, as(OWNER));
  assert.equal((await portal()).status, 402, "no add-on");
  s.raw.prepare(`UPDATE workspaces SET addons = '["sso"]' WHERE id = ?`).run(id);
  assert.equal((await errorOf(await portal())).code, "domain_required");
  await verifiedDomain(s, ws);
  assert.equal((await s.post(`/api/workspaces/${ws}/sso/portal`, { intent: "sso" }, as(ADMIN))).status, 403, "Owners only");
  const r = await json(await portal());
  assert.equal(r.url, "https://setup.workos.com/portal/abc");
  await portal();
  assert.equal(workos.orgs, 1, "one organization");
  assert.equal((await s.post(`/api/workspaces/${ws}/sso/portal`, { intent: "dsync" }, as(OWNER))).status, 402, "SCIM is its own add-on");
  const st = await json(await s.call(`/api/workspaces/${ws}/sso`, { headers: as(ADMIN) }));
  assert.deepEqual([st.available, st.configured, st.scim_available], [true, true, false]);
  delete (s.env as Record<string, unknown>).SSO_ENABLED;
  assert.equal((await portal()).status, 404);
});

async function ssoReady(s: S, opts: { jit?: boolean; enforce?: boolean; scim?: boolean } = {}) {
  const t = await team(s, "business", opts.scim ? ["sso", "scim"] : ["sso"]);
  await verifiedDomain(s, t.ws);
  await s.post(`/api/workspaces/${t.ws}/sso/portal`, { intent: "sso" }, as(OWNER));
  await s.post(`/api/workspaces/${t.ws}/sso`, { jit: opts.jit ?? true, enforce: opts.enforce ?? false, default_role: "viewer" }, as(OWNER), "PATCH");
  return t;
}

async function ssoSignIn(s: S, profile: Record<string, unknown>, callbackHeaders: Record<string, string> = {}) {
  const start = await s.call("/auth/sso/start?workspace=acme");
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get("Location")!);
  assert.equal(to.origin + to.pathname, "https://workos.test/sso/authorize");
  assert.equal(to.searchParams.get("organization"), ORG);
  const state = to.searchParams.get("state")!;
  const cookie = (start.headers.get("Set-Cookie") ?? "").split(";")[0]!;
  workos.profile = profile;
  return s.call(`/auth/sso/callback?code=c1&state=${state}`, { headers: { Cookie: cookie, ...callbackHeaders } });
}

/**
 * The confirm step a first company sign-in needs: the callback's redirect to
 * /auth/sso/confirm, its page (with the token), and the page's POST. Answers
 * the page's HTML and the POST's JSON (where the browser goes next).
 */
async function confirmSso(s: S, callback: Response, session: Record<string, string> = {}) {
  assert.equal(callback.headers.get("Location"), "/auth/sso/confirm", "a first sign-in asks first");
  const pending = /aired_sso_pending=([^;,]+)/.exec(callback.headers.get("Set-Cookie") ?? "")![1]!;
  const page = await (await s.call("/auth/sso/confirm", { headers: { Cookie: `aired_sso_pending=${pending}`, ...session } })).text();
  const token = /token:"([0-9a-f]{64})"/.exec(page)?.[1];
  const post = token === undefined ? null : await s.call("/auth/sso/confirm", { method: "POST", body: JSON.stringify({ token }), headers: { "Content-Type": "application/json", "X-Aired-Request": "1", Cookie: `aired_sso_pending=${pending}`, ...session } });
  return { page, pending, token, post, json: post === null ? null : await post.clone().json() as any };
}

test("SSO sign-in: only the workspace's organization, only addresses at its verified domains; JIT joins at the default role", async () => {
  const s = setup();
  const { id } = await ssoReady(s);
  const base = { id: "prof_1", email: "dana@acme.com", organization_id: ORG, connection_id: "conn_1", first_name: "Dana", last_name: "Cole" };
  // Another organization's profile can't sign in here.
  let r = await ssoSignIn(s, { ...base, organization_id: "org_OTHER" });
  assert.match(r.headers.get("Location")!, /error=sso_organization/);
  // An address outside the verified domains can't either, even from the right IdP.
  r = await ssoSignIn(s, { ...base, email: "ceo@evil.com" });
  assert.match(r.headers.get("Location")!, /error=sso_domain/);
  // A wrong state never gets to WorkOS.
  const bad = await s.call("/auth/sso/callback?code=c1&state=nope", { headers: { Cookie: "aired_oauth_state=nope2" } });
  assert.match(bad.headers.get("Location")!, /error=sso_state/);
  // The real thing: the person confirms a new account, joins JIT at the default role, and the session carries the organization.
  r = await ssoSignIn(s, base);
  assert.equal(s.raw.prepare("SELECT 1 FROM identities WHERE provider = 'sso'").get(), undefined, "nothing is made before they confirm");
  const c1 = await confirmSso(s, r);
  assert.match(c1.page, /makes a new aired account for <b>dana@acme\.com<\/b>/);
  assert.match(c1.page, /controls the company sign-in for addresses there/);
  assert.equal(c1.json.location, "/dashboard");
  const session = /aired_session=([^;]+)/.exec(c1.post!.headers.get("Set-Cookie") ?? "")![1]!;
  const claims = await verifySession(session, s.env.SESSION_SECRET);
  assert.ok(claims.ok && claims.claims.sso === ORG);
  const uid = (s.raw.prepare("SELECT user_id FROM identities WHERE provider = 'sso'").get() as any).user_id;
  const m = s.raw.prepare("SELECT role, source FROM workspace_members WHERE workspace_id = ? AND user_id = ?").get(id, uid) as any;
  assert.deepEqual([m.role, m.source], ["viewer", "sso_jit"]);
  // Next time the same company identity signs straight in.
  assert.equal((await ssoSignIn(s, base)).headers.get("Location"), "/dashboard");
  // An existing personal account with that address isn't taken over: its owner, signed in their usual way, confirms on aired's page.
  verifiedIdentity(s, 10, "kim@acme.com");
  const kim = { ...base, id: "prof_2", email: "kim@acme.com" };
  const notSignedIn = await confirmSso(s, await ssoSignIn(s, kim));
  assert.match(notSignedIn.page, /Sign in to it the way you usually do/);
  assert.equal(notSignedIn.token, undefined, "no button: nothing to post");
  // Signed in as someone else doesn't count, even posting the token.
  const other = await confirmSso(s, await ssoSignIn(s, kim), { "X-Test-User": "11", "X-Test-Via": "cookie" });
  assert.equal(other.token, undefined);
  const forged = await s.call("/auth/sso/confirm", { method: "POST", body: JSON.stringify({ token: "0".repeat(64) }), headers: { "Content-Type": "application/json", "X-Aired-Request": "1", Cookie: `aired_sso_pending=${other.pending}`, "X-Test-User": "10", "X-Test-Via": "cookie" } });
  assert.equal(forged.status, 403, "a wrong token");
  assert.equal(s.raw.prepare("SELECT 1 FROM identities WHERE provider = 'sso' AND subject = ?").get(`${ORG}:prof_2`), undefined);
  const yes = await confirmSso(s, await ssoSignIn(s, kim), { "X-Test-User": "10", "X-Test-Via": "cookie" });
  assert.match(yes.page, /connects your company sign-in to your aired account/);
  assert.equal(yes.json.location, "/dashboard");
  assert.equal((s.raw.prepare("SELECT user_id FROM identities WHERE provider = 'sso' AND subject = ?").get(`${ORG}:prof_2`) as any).user_id, 10);
});

test("SSO sign-in without JIT: only people already in the team, or provisioned by the directory", async () => {
  const s = setup();
  await ssoReady(s, { jit: false });
  const r = await ssoSignIn(s, { id: "prof_9", email: "new@acme.com", organization_id: ORG, connection_id: "conn_1" });
  assert.match(r.headers.get("Location")!, /error=sso_not_member/);
});

test("require SSO: members must come through the company sign-in; Owners and API keys are exempt", async () => {
  const s = setup();
  const { ws, id } = await ssoReady(s, { enforce: true });
  const page = (await json(await s.post("/api/publish", { html: "<h1>x</h1>" }, inWs(OWNER, ws)))).id;
  await s.post(`/api/pages/${page}/shares`, { to: "workspace", level: "edit" }, as(OWNER));
  const pub = await s.post("/api/publish", { html: "<h1>y</h1>" }, inWs(MEMBER, ws));
  assert.equal(pub.status, 403);
  const e = await errorOf(pub);
  assert.equal(e.code, "sso_required");
  assert.equal(e.sign_in_url, "/auth/sso/start?workspace=acme");
  assert.equal((await s.call(`/api/workspaces/${ws}/members`, { headers: as(MEMBER) })).status, 403);
  assert.equal((await s.post(`/api/pages/${page}`, { html: "<h1>z</h1>" }, as(MEMBER), "PUT")).status, 403);
  // Through SSO: fine.
  assert.equal((await s.post("/api/publish", { html: "<h1>y</h1>" }, inWs(MEMBER, ws, { "X-Test-Sso": ORG }))).status, 200);
  assert.equal((await s.post(`/api/pages/${page}`, { html: "<h1>z</h1>" }, as(MEMBER, { "X-Test-Sso": ORG }), "PUT")).status, 200);
  // Another organization's SSO doesn't count.
  assert.equal((await s.post(`/api/pages/${page}`, { html: "<h1>z</h1>" }, as(MEMBER, { "X-Test-Sso": "org_OTHER" }), "PUT")).status, 403);
  // Owners break glass; team keys keep working.
  assert.equal((await s.post("/api/publish", { html: "<h1>o</h1>" }, inWs(OWNER, ws))).status, 200);
  assert.equal((await s.post("/api/publish", { html: "<h1>k</h1>" }, { "X-Test-User": String(MEMBER), "X-Test-Key-Workspace": String(id) })).status, 200);
  assert.equal(await levelOn(s.env as never, { id: MEMBER, email: null }, { id: page, ownerId: -id }), null);
  assert.equal(await levelOn(s.env as never, { id: MEMBER, email: null, ssoOrg: ORG }, { id: page, ownerId: -id }), "edit");
  // Dropping the add-on can't lock the team out.
  s.raw.prepare(`UPDATE workspaces SET addons = '[]' WHERE id = ?`).run(id);
  assert.equal(await levelOn(s.env as never, { id: MEMBER, email: null }, { id: page, ownerId: -id }), "edit");
});

async function signed(body: unknown, secret = "whsec_test", t = Date.now()) {
  const raw = JSON.stringify(body);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { raw, header: `t=${t}, v1=${mac}` };
}
let eventSeq = 0;
/** A signed Directory Sync webhook. Each gets a fresh event id and a later time unless the body sets them. */
const hook = async (s: S, body: Record<string, unknown>, opts: { secret?: string; t?: number } = {}) => {
  eventSeq++;
  const stamped = { id: `event_${eventSeq}`, created_at: new Date(Date.now() + eventSeq * 1000).toISOString(), ...body };
  const { raw, header } = await signed(stamped, opts.secret, opts.t);
  return s.call("/api/workos/webhook", { method: "POST", body: raw, headers: { "Content-Type": "application/json", "WorkOS-Signature": header } });
};

test("directory sync: signed webhooks only; provisions, locks, deprovisions at once, and syncs groups", async () => {
  const s = setup();
  const { ws, id } = await ssoReady(s, { scim: true });
  // Unsigned, wrongly signed or stale: refused.
  assert.equal((await s.call("/api/workos/webhook", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await hook(s, { event: "dsync.activated", data: {} }, { secret: "wrong" })).status, 401);
  assert.equal((await hook(s, { event: "dsync.activated", data: {} }, { t: Date.now() - 10 * 60 * 1000 })).status, 401);
  // The directory connects.
  assert.equal((await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } })).status, 200);
  // A directory user with an existing account becomes a member the directory owns.
  verifiedIdentity(s, 10, "kim@acme.com");
  await hook(s, { event: "dsync.user.created", data: { id: "du_1", directory_id: "dir_1", emails: [{ primary: true, value: "Kim@Acme.com" }], state: "active" } });
  const m = s.raw.prepare("SELECT role, source, status FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id) as any;
  assert.deepEqual([m.role, m.source, m.status], ["viewer", "scim", "active"]);
  assert.equal((await errorOf(await s.post(`/api/workspaces/${ws}/members/10`, { role: "member" }, as(OWNER), "PATCH"))).code, "directory_managed");
  assert.equal((await s.call(`/api/workspaces/${ws}/members/10`, { method: "DELETE", headers: as(OWNER) })).status, 409);
  // Groups from the directory are read-only here.
  await hook(s, { event: "dsync.group.created", data: { id: "dg_1", directory_id: "dir_1", name: "Design" } });
  await hook(s, { event: "dsync.group.user_added", data: { directory_id: "dir_1", group: { id: "dg_1" }, user: { id: "du_1" } } });
  const groups = await json(await s.call(`/api/workspaces/${ws}/groups`, { headers: as(OWNER) }));
  assert.deepEqual(groups.groups.map((g: any) => [g.name, g.synced, g.members]), [["Design", true, [10]]]);
  assert.equal((await s.post(`/api/workspaces/${ws}/groups/${groups.groups[0].id}/members`, { user_id: MEMBER }, as(OWNER))).status, 409);
  // Someone with no account yet waits, and their first SSO sign-in links them.
  await hook(s, { event: "dsync.user.created", data: { id: "du_2", directory_id: "dir_1", email: "newbie@acme.com", state: "active" } });
  assert.equal((s.raw.prepare("SELECT user_id FROM workspace_scim_users WHERE directory_user_id = 'du_2'").get() as any).user_id, null);
  await hook(s, { event: "dsync.group.user_added", data: { directory_id: "dir_1", group: { id: "dg_1" }, user: { id: "du_2" } } });
  await s.post(`/api/workspaces/${ws}/sso`, { jit: false }, as(OWNER), "PATCH");
  const r = await confirmSso(s, await ssoSignIn(s, { id: "prof_n", email: "newbie@acme.com", organization_id: ORG, connection_id: "conn_1" }));
  assert.equal(r.json.location, "/dashboard", "provisioned by the directory, so no JIT needed");
  const newbie = (s.raw.prepare("SELECT user_id FROM workspace_scim_users WHERE directory_user_id = 'du_2'").get() as any).user_id;
  assert.ok(newbie);
  assert.equal((s.raw.prepare("SELECT source FROM workspace_members WHERE workspace_id = ? AND user_id = ?").get(id, newbie) as any).source, "scim");
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM workspace_group_members WHERE user_id = ?").get(newbie) as any).n, 1, "pending group applied");
  // Deprovisioned: out at once, keys revoked.
  s.raw.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, workspace_id) VALUES ('key_k', 10, 'ci', 'p', 'h', 1, ?)").run(String(id));
  await hook(s, { event: "dsync.user.deleted", data: { id: "du_1", directory_id: "dir_1", email: "kim@acme.com", state: "inactive" } });
  assert.equal((s.raw.prepare("SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id) as any).status, "removed");
  assert.ok((s.raw.prepare("SELECT revoked_at FROM api_keys WHERE id = 'key_k'").get() as any).revoked_at !== null);
  // Disconnecting the directory hands its members and groups back to aired.
  await hook(s, { event: "dsync.deleted", data: { id: "dir_1", organization_id: ORG } });
  assert.equal((s.raw.prepare("SELECT source FROM workspace_members WHERE workspace_id = ? AND user_id = ?").get(id, newbie) as any).source, "invite");
  assert.equal((await s.post(`/api/workspaces/${ws}/groups/${groups.groups[0].id}/members`, { user_id: MEMBER }, as(OWNER))).status, 200);
});

test("directory events for a workspace without the SCIM add-on change nothing", async () => {
  const s = setup();
  const { id } = await ssoReady(s);
  await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } });
  verifiedIdentity(s, 10, "kim@acme.com");
  const r = await json(await hook(s, { event: "dsync.user.created", data: { id: "du_1", directory_id: "dir_1", email: "kim@acme.com", state: "active" } }));
  assert.equal(r.skipped, true);
  assert.equal(s.raw.prepare("SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id), undefined);
});

test("parsers: TXT chunks, webhook signatures, directory events", async () => {
  assert.deepEqual(txtValues({ Answer: [{ type: 16, data: '"aired-verify=" "abc"' }, { type: 5, data: "x" }] }), ["aired-verify=abc"]);
  const { raw, header } = await signed({ a: 1 });
  assert.equal(await verifyWebhook("whsec_test", header, raw), true);
  assert.equal(await verifyWebhook("whsec_test", header, raw + " "), false);
  assert.equal(await verifyWebhook("whsec_test", undefined, raw), false);
  assert.equal(await verifyWebhook("", header, raw), false);
  assert.deepEqual(parseDirectoryEvent({ id: "event_1", created_at: "2026-12-01T00:00:00Z", event: "dsync.user.updated", data: { id: "u", directory_id: "d", email: "A@B.co", state: "suspended" } }), { kind: "user", directoryId: "d", userId: "u", email: "a@b.co", active: false, eventId: "event_1", eventAt: Date.parse("2026-12-01T00:00:00Z") });
  assert.deepEqual(parseDirectoryEvent({ event: "dsync.user.updated", data: { id: "u", directory_id: "d", email: "a@b.co", state: "active" } }), { kind: "ignore" }, "no event id or time: ignored");
  assert.deepEqual(parseDirectoryEvent({ event: "user.created", data: {} }), { kind: "ignore" });
});

// ---- Round-3 review fixes ---------------------------------------------------

const { linkIdentity } = await import("../src/lib/users.ts");
const { putShare } = await import("../src/lib/workspace-store.ts");

test("P2-1: the directory links an existing account only by an address at a verified domain", async () => {
  const s = setup();
  const { id } = await ssoReady(s, { scim: true });
  await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } });
  // eve has an aired account with a verified address somewhere else.
  verifiedIdentity(s, 10, "eve@personal.test");
  await hook(s, { event: "dsync.user.created", data: { id: "du_e", directory_id: "dir_1", email: "eve@personal.test", state: "active" } });
  assert.equal((s.raw.prepare("SELECT user_id FROM workspace_scim_users WHERE directory_user_id = 'du_e'").get() as any).user_id, null, "waits");
  assert.equal(s.raw.prepare("SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id), undefined, "and isn't made a member");
});

test("P2-2: directory-managed members and groups are locked only while the directory still manages the workspace", async () => {
  const s = setup();
  const { ws, id } = await ssoReady(s, { scim: true });
  await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } });
  verifiedIdentity(s, 10, "kim@acme.com");
  await hook(s, { event: "dsync.user.created", data: { id: "du_1", directory_id: "dir_1", email: "kim@acme.com", state: "active" } });
  await hook(s, { event: "dsync.group.created", data: { id: "dg_1", directory_id: "dir_1", name: "Design" } });
  const gid = (s.raw.prepare("SELECT id FROM workspace_groups WHERE external_id = 'dg_1'").get() as any).id;
  assert.equal((await s.post(`/api/workspaces/${ws}/members/10`, { role: "member" }, as(OWNER), "PATCH")).status, 409);
  assert.equal((await s.post(`/api/workspaces/${ws}/groups/${gid}/members`, { user_id: MEMBER }, as(OWNER))).status, 409);
  // The SCIM add-on goes: aired manages them again, even though the rows still say "scim".
  s.raw.prepare(`UPDATE workspaces SET addons = '["sso"]' WHERE id = ?`).run(id);
  assert.equal((await s.post(`/api/workspaces/${ws}/members/10`, { role: "member" }, as(OWNER), "PATCH")).status, 200);
  assert.equal((await s.post(`/api/workspaces/${ws}/groups/${gid}/members`, { user_id: MEMBER }, as(OWNER))).status, 200);
  assert.equal((await json(await s.call(`/api/workspaces/${ws}/groups`, { headers: as(OWNER) }))).groups[0].synced, false);
  // And with SSO switched off on the server.
  s.raw.prepare(`UPDATE workspaces SET addons = '["sso","scim"]' WHERE id = ?`).run(id);
  delete (s.env as Record<string, unknown>).SSO_ENABLED;
  assert.equal((await s.post(`/api/workspaces/${ws}/members/10`, { role: "viewer" }, as(OWNER), "PATCH")).status, 200);
});

test("P2-3: even a member's own account is only connected after they confirm, signed in as it", async () => {
  const s = setup();
  await ssoReady(s);
  verifiedIdentity(s, MEMBER, "u3@acme.com");
  const anon = await confirmSso(s, await ssoSignIn(s, { id: "prof_m", email: "u3@acme.com", organization_id: ORG, connection_id: "conn_1" }));
  assert.equal(anon.token, undefined);
  assert.equal(s.raw.prepare("SELECT 1 FROM identities WHERE provider = 'sso'").get(), undefined);
  const r = await confirmSso(s, await ssoSignIn(s, { id: "prof_m", email: "u3@acme.com", organization_id: ORG, connection_id: "conn_1" }), { "X-Test-User": String(MEMBER), "X-Test-Via": "cookie" });
  assert.equal(r.json.location, "/dashboard");
  assert.equal((s.raw.prepare("SELECT user_id FROM identities WHERE provider = 'sso'").get() as any).user_id, MEMBER);
});

test("P2-3: the confirm POST only works from aired's own page: custom header, same site, its token, once", async () => {
  const s = setup();
  await ssoReady(s);
  const cb = await ssoSignIn(s, { id: "prof_x", email: "zed@acme.com", organization_id: ORG, connection_id: "conn_1" });
  const pending = /aired_sso_pending=([^;,]+)/.exec(cb.headers.get("Set-Cookie") ?? "")![1]!;
  const page = await (await s.call("/auth/sso/confirm", { headers: { Cookie: `aired_sso_pending=${pending}` } })).text();
  const token = /token:"([0-9a-f]{64})"/.exec(page)![1]!;
  const post = (h: Record<string, string>, body = JSON.stringify({ token })) => s.call("/auth/sso/confirm", { method: "POST", body, headers: { Cookie: `aired_sso_pending=${pending}`, ...h } });
  // A cross-site form can't send the custom header or JSON.
  assert.equal((await post({ "Content-Type": "application/x-www-form-urlencoded" }, `token=${token}`)).status, 403);
  assert.equal((await post({ "Content-Type": "application/json", "X-Aired-Request": "1", "Sec-Fetch-Site": "cross-site" })).status, 403);
  // Another pending sign-in's token doesn't work.
  assert.equal((await post({ "Content-Type": "application/json", "X-Aired-Request": "1" }, JSON.stringify({ token: token.replace(/^./, (ch) => (ch === "a" ? "b" : "a")) }))).status, 403);
  assert.equal(s.raw.prepare("SELECT 1 FROM identities WHERE provider = 'sso'").get(), undefined);
  // The real one works once.
  assert.equal((await post({ "Content-Type": "application/json", "X-Aired-Request": "1", "Sec-Fetch-Site": "same-origin" })).status, 200);
  assert.equal((await post({ "Content-Type": "application/json", "X-Aired-Request": "1" })).status, 410);
  const res = await s.call("/auth/sso/confirm", { headers: { Cookie: `aired_sso_pending=${pending}` } });
  assert.match(res.headers.get("Location") ?? "", /error=sso_expired/, "the pending sign-in is gone once used");
});

test("P2-4: joining by domain needs an address a sign-in vouched for in the last 30 days", async () => {
  const s = setup();
  const { ws } = await team(s);
  await verifiedDomain(s, ws);
  await s.post(`/api/workspaces/${ws}/domains/acme.com`, { join_mode: "auto", join_role: "viewer" }, as(OWNER), "PATCH");
  s.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at, email_verified_at) VALUES ('workos', 'old', 10, 'kim@acme.com', 1, '2024-01-01', ?)").run(Date.now() - 31 * 86400000);
  assert.deepEqual((await json(await s.call("/api/workspaces/joinable", { headers: as(10) }))).workspaces, []);
  assert.equal((await s.post(`/api/workspaces/${ws}/join`, {}, as(10))).status, 404);
  // Rows from before the column: never fresh.
  s.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('github', 'g11', 11, 'lee@acme.com', 1, '2024-01-01')").run();
  assert.deepEqual((await json(await s.call("/api/workspaces/joinable", { headers: as(11) }))).workspaces, []);
  // An email-code sign-in refreshes it.
  await linkIdentity(s.env.DB, { provider: "workos", subject: "old", userId: 10, email: "kim@acme.com", emailVerified: true, freshEmail: true }, new Date().toISOString());
  assert.equal((await json(await s.post(`/api/workspaces/${ws}/join`, {}, as(10)))).joined, true);
  // An unverified sign-in clears it.
  await linkIdentity(s.env.DB, { provider: "workos", subject: "old", userId: 10, email: "kim@acme.com", emailVerified: false }, new Date().toISOString());
  assert.equal((s.raw.prepare("SELECT email_verified_at FROM identities WHERE subject = 'old'").get() as any).email_verified_at, null);
});

test("P2-5: the WorkOS organization is made without domains", async () => {
  const s = setup();
  await ssoReady(s);
  assert.equal(workos.orgBodies!.length, 1);
  assert.deepEqual(JSON.parse(workos.orgBodies![0]!), { name: "Acme" });
});

test("P3: the SSO callback looks a day-old domain up again", async () => {
  const s = setup();
  await ssoReady(s);
  s.raw.prepare("UPDATE workspace_domains SET last_checked_at = 1").run();
  txt = {};
  const r = await ssoSignIn(s, { id: "prof_1", email: "dana@acme.com", organization_id: ORG, connection_id: "conn_1" });
  assert.match(r.headers.get("Location")!, /error=sso_domain/);
  assert.equal((s.raw.prepare("SELECT verified_at FROM workspace_domains").get() as any).verified_at, null);
});

test("P3: deleting a workspace frees its domains for another workspace and ends its company sign-in", async () => {
  const s = setup();
  const { ws } = await ssoReady(s);
  // Its pages must go first; it has none here.
  assert.equal((await s.call(`/api/workspaces/${ws}`, { method: "DELETE", headers: as(OWNER) })).status, 200);
  assert.equal(s.raw.prepare("SELECT 1 FROM workspace_domains").get(), undefined);
  assert.equal(s.raw.prepare("SELECT 1 FROM workspace_sso").get(), undefined);
  const other = (await json(await s.post("/api/workspaces", { name: "Other" }, as(OUTSIDER)))).id as string;
  s.raw.prepare("UPDATE workspaces SET plan = 'business' WHERE id = ?").run(Number(other.slice(3)));
  const d = await json(await s.post(`/api/workspaces/${other}/domains`, { domain: "acme.com" }, as(OUTSIDER)));
  txt[d.record.name] = [d.record.value];
  assert.equal((await s.post(`/api/workspaces/${other}/domains/acme.com/verify`, {}, as(OUTSIDER))).status, 200);
});

test("P3: turning on Require SSO says how many team keys there are and revokes them when asked", async () => {
  const s = setup();
  const { ws, id } = await ssoReady(s);
  for (const k of ["k1", "k2"]) s.raw.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, workspace_id) VALUES (?, ?, 'ci', 'p', ?, 1, ?)").run(k, MEMBER, `h${k}`, String(id));
  const on = await json(await s.post(`/api/workspaces/${ws}/sso`, { enforce: true }, as(OWNER), "PATCH"));
  assert.equal(on.team_keys, 2);
  const revoke = await json(await s.post(`/api/workspaces/${ws}/sso`, { enforce: true, revoke_team_keys: true }, as(OWNER), "PATCH"));
  assert.deepEqual([revoke.team_keys, revoke.revoked_keys], [0, 2]);
  assert.ok((s.raw.prepare("SELECT count(*) AS n FROM workspace_audit WHERE action = 'token.revoked_all'").get() as any).n === 1);
});

test("P3: an Owner getting past Require SSO is in the audit log, once a day", async () => {
  const s = setup();
  const { ws } = await ssoReady(s, { enforce: true });
  for (let i = 0; i < 3; i++) assert.equal((await s.call("/api/me/pages", { headers: inWs(OWNER, ws) })).status, 200);
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM workspace_audit WHERE action = 'sso.owner_bypass' AND actor_id = ?").get(OWNER) as any).n, 1);
  // Through SSO there's nothing to log.
  await s.call("/api/me/pages", { headers: inWs(ADMIN, ws, { "X-Test-Sso": ORG }) });
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM workspace_audit WHERE action = 'sso.owner_bypass'").get() as any).n, 1);
});

test("P3: a replayed directory event does nothing, and an older one arriving late is ignored", async () => {
  const s = setup();
  const { id } = await ssoReady(s, { scim: true });
  await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } });
  verifiedIdentity(s, 10, "kim@acme.com");
  const t0 = Date.now() + 100_000;
  const created = { id: "event_c", created_at: new Date(t0).toISOString(), event: "dsync.user.created", data: { id: "du_1", directory_id: "dir_1", email: "kim@acme.com", state: "active" } };
  await hook(s, created);
  const removed = { id: "event_d", created_at: new Date(t0 + 5000).toISOString(), event: "dsync.user.deleted", data: { id: "du_1", directory_id: "dir_1", email: "kim@acme.com", state: "inactive" } };
  await hook(s, removed);
  const status = () => (s.raw.prepare("SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id) as any).status;
  assert.equal(status(), "removed");
  // The create replayed (same id) is skipped...
  assert.equal((await json(await hook(s, created))).skipped, true);
  // ...and an update stamped before the deletion, arriving now, is too.
  const late = { id: "event_u", created_at: new Date(t0 + 1000).toISOString(), event: "dsync.user.updated", data: { id: "du_1", directory_id: "dir_1", email: "kim@acme.com", state: "active" } };
  assert.equal((await json(await hook(s, late))).skipped, true);
  assert.equal(status(), "removed");
});

test("P3: an expired guest share counts as a new guest against the people limit", async () => {
  const s = setup();
  const page = (await json(await s.post("/api/publish", { html: "<h1>x</h1>" }, as(OWNER)))).id;
  const put = (e: string, now = Date.now()) => putShare(s.env.DB, { pageId: page, type: "email", grantee: e, level: "view", createdBy: OWNER, now, expiresAt: Date.now() + 1e6, workspaceId: null, peopleLimit: 2 });
  assert.equal(await put("a@x.com"), true);
  assert.equal(await put("b@x.com"), true);
  s.raw.prepare("UPDATE page_shares SET expires_at = 1 WHERE grantee = 'a@x.com'").run();
  assert.equal(await put("c@x.com"), true, "a's expired share no longer counts");
  assert.equal(await put("a@x.com"), false, "and re-adding a is a new guest, over the limit");
  assert.equal(await put("b@x.com"), true, "b is in date and can always be changed");
});

test("P2-4: only an email code or a company sign-in moves the 30-day clock; GitHub and Google sign-ins don't", async () => {
  const s = setup();
  const at = (sub: string) => (s.raw.prepare("SELECT email_verified_at FROM identities WHERE subject = ?").get(sub) as any).email_verified_at;
  const now = new Date().toISOString();
  await linkIdentity(s.env.DB, { provider: "github", subject: "g1", userId: 10, email: "kim@acme.com", emailVerified: true }, now);
  assert.equal(at("g1"), null, "GitHub never vouches for the mailbox now");
  await linkIdentity(s.env.DB, { provider: "workos", subject: "w1", userId: 10, email: "kim@acme.com", emailVerified: true, freshEmail: true }, now);
  const first = at("w1");
  assert.ok(first > 0);
  // A later non-fresh sign-in (Google through AuthKit) keeps the old time; it doesn't move it forward.
  await linkIdentity(s.env.DB, { provider: "workos", subject: "w1", userId: 10, email: "kim@acme.com", emailVerified: true }, new Date(Date.parse(now) + 86400000).toISOString());
  assert.equal(at("w1"), first);
  // A different address resets it.
  await linkIdentity(s.env.DB, { provider: "workos", subject: "w1", userId: 10, email: "kim@other.test", emailVerified: true }, now);
  assert.equal(at("w1"), null);
  // AuthKit sign-ins say which method: only MagicAuth (the email code) is fresh.
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(new URL("../src/lib/resolve-user.ts", import.meta.url), "utf8"), /freshEmail: profile\.authenticationMethod === 'MagicAuth'/);
});

test("a Directory Sync event whose apply fails is taken back, so the retry applies it", async () => {
  const s = setup();
  const { id } = await ssoReady(s, { scim: true });
  await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } });
  verifiedIdentity(s, 10, "kim@acme.com");
  const evt = { id: "event_retry", created_at: new Date(Date.now() + 50_000).toISOString(), event: "dsync.user.created", data: { id: "du_r", directory_id: "dir_1", email: "kim@acme.com", state: "active" } };
  s.d1.fail(/INSERT INTO workspace_scim_users/);
  const failedOnce = await hook(s, evt);
  s.d1.fail(null);
  assert.equal(failedOnce.status, 500);
  assert.equal(s.raw.prepare("SELECT 1 FROM workspace_directory_events WHERE event_id = 'event_retry'").get(), undefined, "the claim was taken back");
  const retry = await json(await hook(s, evt));
  assert.equal(retry.skipped, undefined);
  assert.equal((s.raw.prepare("SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id) as any).status, "active");
  // And now it's a replay.
  assert.equal((await json(await hook(s, evt))).skipped, true);
});

// ---- Round-5 review fixes ---------------------------------------------------

test("round 5 a) an event applied but not recorded is applied again on retry, then recorded", async () => {
  const s = setup();
  const { id } = await ssoReady(s, { scim: true });
  await hook(s, { event: "dsync.activated", data: { id: "dir_1", organization_id: ORG } });
  verifiedIdentity(s, 10, "kim@acme.com");
  const evt = { id: "event_rec", created_at: new Date(Date.now() + 60_000).toISOString(), event: "dsync.user.created", data: { id: "du_r", directory_id: "dir_1", email: "kim@acme.com", state: "active" } };
  s.d1.fail(/INSERT OR IGNORE INTO workspace_directory_events/);
  assert.equal((await hook(s, evt)).status, 200, "applied; the record failed quietly");
  s.d1.fail(null);
  assert.equal((s.raw.prepare("SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = 10").get(id) as any).status, "active");
  assert.equal(s.raw.prepare("SELECT 1 FROM workspace_directory_events WHERE event_id = 'event_rec'").get(), undefined);
  // The retry applies again (harmless) and is recorded this time; the next is a replay.
  assert.equal((await json(await hook(s, evt))).skipped, undefined);
  assert.equal((await json(await hook(s, evt))).skipped, true);
});

test("round 5 b) a double click on a new-account confirm makes one account", async () => {
  const s = setup();
  await ssoReady(s);
  const cb = await ssoSignIn(s, { id: "prof_d", email: "dbl@acme.com", organization_id: ORG, connection_id: "conn_1" });
  const pending = /aired_sso_pending=([^;,]+)/.exec(cb.headers.get("Set-Cookie") ?? "")![1]!;
  const page = await (await s.call("/auth/sso/confirm", { headers: { Cookie: `aired_sso_pending=${pending}` } })).text();
  const token = /token:"([0-9a-f]{64})"/.exec(page)![1]!;
  const post = () => s.call("/auth/sso/confirm", { method: "POST", body: JSON.stringify({ token }), headers: { "Content-Type": "application/json", "X-Aired-Request": "1", Cookie: `aired_sso_pending=${pending}` } });
  const results = await Promise.all([post(), post(), post()]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 410, 410]);
  assert.equal((s.raw.prepare("SELECT count(*) AS n FROM users WHERE email = 'dbl@acme.com'").get() as any).n, 1);
  // Stored in D1, claimed once.
  assert.ok((s.raw.prepare("SELECT claimed_at FROM sso_pending").get() as any).claimed_at > 0);
});

test("round 5 c) the confirm page says the company's sign-in can open the whole account", async () => {
  const s = setup();
  await ssoReady(s);
  verifiedIdentity(s, 10, "kim@acme.com");
  const linkPage = await confirmSso(s, await ssoSignIn(s, { id: "prof_k", email: "kim@acme.com", organization_id: ORG, connection_id: "conn_1" }), { "X-Test-User": "10", "X-Test-Via": "cookie" });
  assert.match(linkPage.page, /company sign-in can open your whole aired account, your personal pages included/);
  const newPage = await confirmSso(s, await ssoSignIn(s, { id: "prof_n2", email: "new2@acme.com", organization_id: ORG, connection_id: "conn_1" }));
  assert.match(newPage.page, /company sign-in will be able to open this whole account/);
});

test("round 5 d) a later straight-in company sign-in keeps the address fresh", async () => {
  const s = setup();
  await ssoReady(s);
  const profile = { id: "prof_f", email: "fresh@acme.com", organization_id: ORG, connection_id: "conn_1" };
  await confirmSso(s, await ssoSignIn(s, profile));
  s.raw.prepare("UPDATE identities SET email_verified_at = 1 WHERE provider = 'sso'").run();
  assert.equal((await ssoSignIn(s, profile)).headers.get("Location"), "/dashboard", "straight in");
  assert.ok((s.raw.prepare("SELECT email_verified_at FROM identities WHERE provider = 'sso'").get() as any).email_verified_at > Date.now() - 60_000);
});
