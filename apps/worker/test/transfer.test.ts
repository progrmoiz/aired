import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";
const { insertPageRow, rowFromMetadata, getPageRow } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, parseMetadata, hashToken, verifyToken } = await import("@aired/core");
const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");
const T = await import("../src/lib/transfer.ts");
const { transferOfferEmail, transferDecidedEmail } = await import("../src/lib/email-sender.ts");
const { registerTransferTools, TRANSFER_PAGE_DESCRIPTION } = await import("../src/lib/mcp-transfer.ts");

type Json = Record<string, any>;
const json = async (r: Response) => (await r.json()) as Json;

const OWNER = 7;
const RECIPIENT = 8;
const STRANGER = 9;
const TOKEN = "at_update_secret";

type Mail = { to: string; from: unknown; subject: string; text?: string; html?: string };

async function setup(opts: { billing?: boolean } = {}) {
  const api = setupApi();
  const env = api.env as Record<string, any>;
  const sent: Mail[] = [];
  env.SITE_ORIGIN = "https://aired.test";
  env.ACCESS_EMAIL = { send: async (m: Mail) => void sent.push(m) };
  if (opts.billing) env.BILLING_ENABLED = "1";
  const now = new Date().toISOString();
  const person = (id: number, email: string, verified = 1) => {
    api.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(id, email, `Person ${id}`, `u${id}`, now);
    api.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('workos', ?, ?, ?, ?, ?)").run(`wos_${id}`, id, email, verified, now);
  };
  person(OWNER, "owner@agency.com");
  person(RECIPIENT, "client@acme.com");
  person(STRANGER, "stranger@else.com");

  const add = async (id: string, ownerId: number | null, over: Record<string, unknown> = {}) => {
    const meta = {
      id, title: `Page ${id}`, size: 1000, tokenHash: await hashToken(TOKEN), pin: null, reads: null, readCount: 3, permanent: true,
      createdAt: new Date(Date.now() - 1000).toISOString(), expiresAt: null, ownerId, project: "Client work", ...over,
    };
    await insertPageRow(env.DB, rowFromMetadata(meta as never, null, Date.now()));
    await env.PAGES_KV.put(`page:${id}`, serializeMetadata(meta as never));
    await env.PAGES_BUCKET.put(`pages/${id}/index.html`, "<html><body>hi</body></html>");
  };
  const as = (user: number, via = "cookie") => ({ "X-Test-User": String(user), "X-Test-Via": via });
  const offer = (pages: string[], email: string, user = OWNER, via = "cookie") => api.post("/api/transfers", { pages, email }, as(user, via));
  /** The code from the last offer email. */
  const lastCode = () => {
    const offerMail = [...sent].reverse().find((x) => /aired transfer accept tr_/.test(x.text ?? ""));
    const m = /aired transfer accept (tr_[A-Za-z0-9_-]{43})/.exec(offerMail?.text ?? "");
    assert.ok(m, "the email carries the code");
    return m[1]!;
  };
  const one = (sql: string, ...args: unknown[]) => api.raw.prepare(sql).get(...(args as never[])) as Json | undefined;
  const all = (sql: string, ...args: unknown[]) => api.raw.prepare(sql).all(...(args as never[])) as Json[];
  return { api, env, sent, add, as, offer, lastCode, one, all };
}

/** One row in every table a page owns, for page `id` and owner `uid`. */
function seedOwned(raw: any, id: string, uid: number) {
  const r = (sql: string, ...a: unknown[]) => raw.prepare(sql).run(...a);
  r("INSERT INTO responses (id, page_id, owner_id, viewer, data, size, created_at, updated_at) VALUES (?, ?, ?, 'v', '{}', 2, 1, 1)", `r_${id}`, id, uid);
  r("INSERT INTO page_data (page_id, owner_id, data, updated_at) VALUES (?, ?, '[]', 1)", id, uid);
  r("INSERT INTO page_db (page_id, owner_id, rules, updated_at) VALUES (?, ?, '{}', 1)", id, uid);
  r("INSERT INTO page_db_rows (page_id, collection, doc_id, owner_id, author, author_kind, editor, editor_kind, data, size, created_at, updated_at) VALUES (?, 'tasks', 'd1', ?, 'a', 'anon', 'a', 'anon', '{}', 2, 1, 1)", id, uid);
  r("INSERT INTO page_datasets (page_id, name, owner_id, data, size, updated_at) VALUES (?, 'sales', ?, '[]', 2, 1)", id, uid);
  r("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES (?, 'client@acme.com', ?, 1)", id, uid);
  r("INSERT INTO access_log (page_id, email, owner_id, first_at, last_at, views) VALUES (?, 'viewer@x.com', ?, 1, 1, 1)", id, uid);
  r("INSERT INTO recipient_links (page_id, token, owner_id, name, created_at) VALUES (?, 'Xk3pQ9aB2cDe', ?, 'Acme – Sarah', 1)", id, uid);
  r("INSERT INTO page_opens (page_id, load_id, owner_id, recipient, opened_at, last_at) VALUES (?, 'l1', ?, 'l:Xk3pQ9aB2cDe', 1, 1)", id, uid);
  r("INSERT INTO open_alerts (page_id, scope, owner_id, mode, created_at) VALUES (?, '', ?, 'first', 1)", id, uid);
  r("INSERT INTO open_alert_queue (page_id, load_id, owner_id, queued_at) VALUES (?, 'l1', ?, 1)", id, uid);
  r("INSERT INTO page_data_settings (page_id, owner_id, updated_at) VALUES (?, ?, 1)", id, uid);
  r("INSERT INTO comment_threads (id, page_id, owner_id, author_name, body, created_at, last_activity_at) VALUES (?, ?, ?, 'Sam', 'Nice', 1, 1)", `cm_${id}`, id, uid);
  r("INSERT INTO comment_replies (id, thread_id, page_id, owner_id, author_user_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, 'Kim', 'Thanks', 1)", `cr_${id}`, `cm_${id}`, id, uid, uid);
  r("INSERT INTO page_pins (owner_id, page_id, pinned_at) VALUES (?, ?, 1)", uid, id);
  // Data sources: one holding the owner's token, one using their MCP sign-in, one with no secrets.
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, secrets, schedule, next_run_at, created_at, updated_at) VALUES (?, ?, ?, 'sales', 'airtable', '{\"base\":\"app1\"}', 'v1.cipher', 'hourly', 5, 1, 1)", `src_a_${id}`, id, uid);
  r(`INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, created_at, updated_at) VALUES (?, ?, ?, 'tickets', 'mcp', '{\"server\":\"https://mcp.example.com/mcp\",\"tool\":\"list\",\"auth\":\"oauth\",\"connection\":\"con_owner_${id}\"}', 1, 1)`, `src_m_${id}`, id, uid);
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, created_at, updated_at) VALUES (?, ?, ?, 'weather', 'url', '{\"url\":\"https://example.com/w.json\"}', 1, 1)", `src_u_${id}`, id, uid);
  r("INSERT INTO source_runs (source_id, page_id, owner_id, trigger, started_at, duration_ms, status) VALUES (?, ?, ?, 'cron', 1, 1, 'ok')", `src_a_${id}`, id, uid);
  // The owner's own MCP sign-in, and a viewer's sign-in on this page (per-viewer source).
  r("INSERT INTO source_connections (id, owner_id, principal_kind, principal_id, server, origin, status, secrets, created_at, updated_at) VALUES (?, ?, 'owner', ?, 'https://mcp.example.com/mcp', 'https://mcp.example.com', 'ok', 'v1.tokens', 1, 1)", `con_owner_${id}`, uid, String(uid));
  r("INSERT INTO source_connections (id, owner_id, principal_kind, principal_id, server, origin, status, created_at, updated_at) VALUES (?, ?, 'viewer', ?, 'https://mcp.example.com/mcp', 'https://mcp.example.com', 'ok', 1, 1)", `con_v_${id}`, uid, `${id}/src_m_${id}/viewer1`);
  r("INSERT INTO viewer_sources (page_id, source_id, viewer_id, owner_id, email, connection_id, consent, host, last_used_at, created_at, updated_at) VALUES (?, ?, 'viewer1', ?, 'v@x.com', ?, 'h', 'mcp.example.com', 1, 1, 1)", id, `src_m_${id}`, uid, `con_v_${id}`);
}

const OWNED = [...T.OWNED_TABLES, "page_sources"];

test("an offer: the owner names pages and an address; the email has Accept, Decline and the code; nothing moves yet", async () => {
  const { add, offer, sent, one, lastCode } = await setup();
  await add("pg1", OWNER);
  await add("pg2", OWNER);
  const res = await offer(["pg1", "pg2"], "  Client@Acme.com ");
  assert.equal(res.status, 201);
  const body = await json(res);
  assert.match(body.transfer.id, /^tf_[a-z0-9]{16}$/);
  assert.equal(body.transfer.email, "client@acme.com");
  assert.equal(body.transfer.status, "pending");
  assert.deepEqual(body.transfer.pages.map((p: Json) => p.id).sort(), ["pg1", "pg2"]);
  assert.equal(Date.parse(body.transfer.expires_at) - Date.parse(body.transfer.created_at), 7 * 86_400_000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "client@acme.com");
  assert.match(sent[0]!.subject, /Person 7 wants to give you 2 pages on aired/);
  assert.match(sent[0]!.text!, /Person 7 \(owner@agency\.com\)/);
  assert.match(sent[0]!.text!, /Page pg1/);
  const code = lastCode();
  assert.match(sent[0]!.text!, new RegExp(`https://aired\\.test/transfer#${code}`));
  assert.match(sent[0]!.html!, new RegExp(`/transfer#${code}\\.accept`));
  assert.match(sent[0]!.html!, new RegExp(`/transfer#${code}\\.decline`));
  // The code is stored only as its hash.
  const row = one("SELECT token_hash FROM page_transfers WHERE id = ?", body.transfer.id)!;
  assert.equal(row.token_hash, await T.hashCode(code));
  assert.ok(!JSON.stringify(one("SELECT * FROM page_transfers")).includes(code));
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, OWNER, "nothing moved");
});

test("enumeration: the answer and the email are the same whether or not the address has an account", async () => {
  const { add, offer, sent } = await setup();
  await add("pg1", OWNER);
  await add("pg2", OWNER);
  const known = await json(await offer(["pg1"], "client@acme.com"));
  const unknown = await json(await offer(["pg2"], "nobody-here@nowhere.org"));
  const shape = (b: Json) => ({ ...b, transfer: { ...b.transfer, id: "x", email: "x", pages: b.transfer.pages.length, created_at: "x", expires_at: "x" }, message: b.message.replace(b.transfer.email, "X") });
  assert.deepEqual(shape(known), shape(unknown));
  const norm = (m: Mail) => m.text!.replace(/tr_[A-Za-z0-9_-]{43}/g, "CODE").replace(/client@acme\.com|nobody-here@nowhere\.org/g, "ADDR").replace(/Page pg\d/g, "PAGE");
  assert.equal(norm(sent[0]!), norm(sent[1]!));
});

test("only the signed-in owner can offer: not an update token, not another account, not their own address, one plain address", async () => {
  const { api, add, offer } = await setup();
  await add("pg1", OWNER);
  await add("anon", null);
  // An update token (in the body, a header or Bearer) is never enough.
  for (const headers of [{ "X-Update-Token": TOKEN }, { Authorization: `Bearer ${TOKEN}` }, {}]) {
    const res = await api.post("/api/transfers", { pages: ["pg1"], email: "client@acme.com", update_token: TOKEN }, headers);
    assert.equal(res.status, 401);
    const e = (await json(res)).error;
    assert.equal(e.code, "sign_in_required");
    assert.match(e.message, /update token can't/);
  }
  assert.equal((await offer(["pg1"], "client@acme.com", STRANGER)).status, 404, "someone else's page is not found");
  assert.equal((await offer(["anon"], "client@acme.com")).status, 404, "an anonymous page has no owner to give it");
  assert.equal((await offer(["nope"], "client@acme.com")).status, 404);
  const own = await offer(["pg1"], "OWNER@agency.com");
  assert.equal(own.status, 400);
  assert.match((await json(own)).error.message, /your own address/);
  for (const bad of ["client@acme.com\r\nBcc: evil@x.com", "Sam <client@acme.com>", "a@b.com, c@d.com", "client@acme.com\nBcc: x@y.com", "nope", "a@b", "client@acme.com;x@y.com", `${"a".repeat(65)}@acme.com`]) {
    const res = await offer(["pg1"], bad);
    assert.equal(res.status, 400, bad);
    assert.equal((await json(res)).error.field, "email");
  }
  assert.equal((await api.post("/api/transfers", { pages: [], email: "client@acme.com" }, { "X-Test-User": String(OWNER) })).status, 400);
  assert.equal((await api.post("/api/transfers", { pages: Array.from({ length: 51 }, (_, i) => `p${i}`), email: "client@acme.com" }, { "X-Test-User": String(OWNER) })).status, 400);
});

test("accept: every owned table moves, the old token stops working, the old owner loses access", async () => {
  const { api, env, add, offer, lastCode, one, all, as } = await setup();
  await add("pg1", OWNER);
  await add("keep", OWNER);
  seedOwned(api.raw, "pg1", OWNER);
  seedOwned(api.raw, "keep", OWNER);
  api.raw.prepare("INSERT INTO page_claims (page_id, owner_id, token_hash, prev_token_hash, claimed_at) VALUES ('pg1', ?, 'h', 'p', 1)").run(OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();

  const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT, "cookie"));
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  const body = await json(res);
  assert.deepEqual(body.pages.map((p: Json) => [p.id, p.moved]), [["pg1", true]]);

  // The page, and every row it owns.
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, RECIPIENT);
  for (const table of OWNED) {
    assert.equal(one(`SELECT count(*) AS n FROM ${table} WHERE page_id = 'pg1' AND owner_id = ?`, OWNER)!.n, 0, `${table}: nothing left with the old owner`);
    assert.ok(one(`SELECT count(*) AS n FROM ${table} WHERE page_id = 'pg1' AND owner_id = ?`, RECIPIENT)!.n > 0, `${table}: moved`);
    assert.ok(one(`SELECT count(*) AS n FROM ${table} WHERE page_id = 'keep' AND owner_id = ?`, OWNER)!.n > 0, `${table}: the other page is untouched`);
  }
  assert.equal(one("SELECT owner_id FROM page_claims WHERE page_id = 'pg1'")!.owner_id, RECIPIENT);
  // The old owner's pin of it goes; their other pin stays.
  assert.deepEqual(all("SELECT page_id FROM page_pins").map((r) => r.page_id), ["keep"]);
  // The update token the old owner holds no longer matches.
  const row = (await getPageRow(env.DB, "pg1"))!;
  assert.equal(await verifyToken(TOKEN, row.tokenHash), false);
  assert.equal(row.prevTokenHash, null);
  // The KV record follows.
  const kv = parseMetadata((await env.PAGES_KV.get("page:pg1"))!)!;
  assert.equal(kv.ownerId, RECIPIENT);
  assert.equal(kv.tokenHash, row.tokenHash);
  // The old owner: not their page any more, and their old token is refused.
  assert.equal((await api.call("/api/pages/pg1/details", { headers: { "X-Test-User": String(OWNER) } })).status, 403);
  assert.equal((await api.call("/api/pages/pg1/details", { headers: { "X-Update-Token": TOKEN } })).status, 403);
  assert.equal((await api.post("/api/pages/pg1", { title: "mine again" }, { "X-Update-Token": TOKEN }, "PATCH")).status, 403);
  // The new owner can.
  assert.equal((await api.call("/api/pages/pg1/details", { headers: { "X-Test-User": String(RECIPIENT) } })).status, 200);
  // The offer is done, and the sender heard.
  assert.equal(one("SELECT status, to_user_id FROM page_transfers")!.status, "accepted");
  assert.equal(one("SELECT to_user_id FROM page_transfers")!.to_user_id, RECIPIENT);
});

test("secrets stay with the account that made them: sources move paused without the token or MCP sign-in; viewers' sign-ins go", async () => {
  const { api, add, offer, lastCode, one, all, as } = await setup();
  await add("pg1", OWNER);
  seedOwned(api.raw, "pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const body = await json(await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT, "cli")));
  assert.deepEqual(body.reconnect.map((s: Json) => s.name).sort(), ["sales", "tickets"]);
  assert.ok(body.notes.some((n: string) => /reconnect/i.test(n)));

  const token = one("SELECT * FROM page_sources WHERE name = 'sales'")!;
  assert.equal(token.secrets, null, "the old owner's token is dropped");
  assert.equal(token.paused, 1);
  assert.equal(token.next_run_at, null);
  assert.equal(token.last_status, "error");
  assert.match(token.last_error, /Reconnect/);
  assert.equal(JSON.parse(token.config).base, "app1", "settings that aren't secret stay");
  const mcp = one("SELECT * FROM page_sources WHERE name = 'tickets'")!;
  assert.equal(JSON.parse(mcp.config).connection, undefined, "no longer points at the old owner's sign-in");
  assert.equal(mcp.paused, 1);
  const plain = one("SELECT * FROM page_sources WHERE name = 'weather'")!;
  assert.equal(plain.paused, 0, "a source with no secrets keeps running");
  assert.equal(plain.owner_id, RECIPIENT);
  // The old owner's own MCP sign-in is still theirs; the viewer's sign-in and rows on the page are gone.
  assert.deepEqual(all("SELECT id, owner_id FROM source_connections").map((r) => ({ ...r })), [{ id: "con_owner_pg1", owner_id: OWNER }]);
  assert.equal(one("SELECT count(*) AS n FROM viewer_sources")!.n, 0);
});

test("accept is only for the recipient, signed in with the verified address, in person", async () => {
  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();
  // Anonymous.
  assert.equal((await api.post("/api/transfers/accept", { code })).status, 401);
  // Another account: told which address, masked.
  const wrong = await api.post("/api/transfers/accept", { code }, as(STRANGER));
  assert.equal(wrong.status, 403);
  const we = (await json(wrong)).error;
  assert.equal(we.code, "wrong_account");
  assert.match(we.message, /c•••@acme\.com/);
  assert.ok(!we.message.includes("client@acme.com"));
  // The right address, but not verified by the sign-in provider.
  api.raw.prepare("UPDATE identities SET email_verified = 0 WHERE user_id = ?").run(RECIPIENT);
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 403);
  api.raw.prepare("UPDATE identities SET email_verified = 1 WHERE user_id = ?").run(RECIPIENT);
  // An API key or a connected app (MCP) never accepts.
  for (const via of ["key", "oauth"]) {
    const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT, via));
    assert.equal(res.status, 403, via);
    assert.equal((await json(res)).error.code, "accept_in_person");
  }
  // The sender can't accept their own offer.
  api.raw.prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('github', 'g7', ?, 'client@acme.com', 1, 'x')").run(OWNER);
  assert.equal((await api.post("/api/transfers/accept", { code }, as(OWNER))).status, 400);
  // A made-up or mangled code.
  assert.equal((await api.post("/api/transfers/accept", { code: "tr_" + "b".repeat(43) }, as(RECIPIENT))).status, 404);
  assert.equal((await api.post("/api/transfers/accept", { code: code.slice(0, -1) }, as(RECIPIENT))).status, 404);
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, OWNER, "none of that moved anything");
});

test("the code is single-use: a second accept, or a decline after it, is refused", async () => {
  const { api, add, offer, lastCode, as } = await setup();
  await add("pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 200);
  const again = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(again.status, 410);
  assert.equal((await json(again)).error.status, "accepted");
  assert.equal((await api.post("/api/transfers/decline", { code })).status, 410);
});

test("decline closes the offer; the pages stay; the sender hears", async () => {
  const { api, add, offer, lastCode, as, one, sent } = await setup();
  await add("pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();
  const res = await api.post("/api/transfers/decline", { code });
  assert.equal(res.status, 200);
  assert.equal(one("SELECT status FROM page_transfers")!.status, "declined");
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 410);
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, OWNER);
  // The notice goes to the sender's own address (waitUntil runs it in the background).
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(sent.some((m) => m.to === "owner@agency.com" && /declined/.test(m.subject)));
});

test("expiry: after 7 days the offer can't be accepted and shows as expired", async () => {
  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  const made = await json(await offer(["pg1"], "client@acme.com"));
  const code = lastCode();
  api.raw.prepare("UPDATE page_transfers SET expires_at = ? WHERE id = ?").run(Date.now() - 1, made.transfer.id);
  const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(res.status, 410);
  assert.equal((await json(res)).error.status, "expired");
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, OWNER);
  const list = await json(await api.call("/api/transfers", { headers: as(OWNER) }));
  assert.equal(list.transfers[0].status, "expired");
  // An expired offer no longer holds its pages: they can be offered again.
  assert.equal((await offer(["pg1"], "client@acme.com")).status, 201);
});

test("cancel: only the sender, only while open; a cancelled code is dead", async () => {
  const { api, add, offer, lastCode, as } = await setup();
  await add("pg1", OWNER);
  const made = await json(await offer(["pg1"], "client@acme.com"));
  const code = lastCode();
  assert.equal((await api.call(`/api/transfers/${made.transfer.id}`, { method: "DELETE", headers: as(STRANGER) })).status, 404);
  assert.equal((await api.call(`/api/transfers/${made.transfer.id}`, { method: "DELETE", headers: as(OWNER) })).status, 200);
  assert.equal((await api.call(`/api/transfers/${made.transfer.id}`, { method: "DELETE", headers: as(OWNER) })).status, 409);
  const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(res.status, 410);
  assert.equal((await json(res)).error.status, "cancelled");
});

test("a page can be in one open offer; pages deleted since the offer stay behind", async () => {
  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  await add("pg2", OWNER);
  await offer(["pg1", "pg2"], "client@acme.com");
  const code = lastCode();
  const dup = await offer(["pg2"], "someone@else.org");
  assert.equal(dup.status, 409);
  assert.equal((await json(dup)).error.code, "already_offered");
  // pg2 is deleted before the accept.
  assert.equal((await api.call("/api/pages/pg2", { method: "DELETE", headers: { "X-Test-User": String(OWNER) } })).status, 200);
  const body = await json(await api.post("/api/transfers/accept", { code }, as(RECIPIENT)));
  assert.deepEqual(body.pages.map((p: Json) => [p.id, p.moved]).sort(), [["pg1", true], ["pg2", false]]);
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg2'")!.owner_id, OWNER, "a deleted page never changes hands");
});

test("an offer whose pages are all gone fails instead of accepting nothing", async () => {
  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();
  api.raw.prepare("UPDATE pages SET deleted_at = 1 WHERE id = 'pg1'").run();
  const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(res.status, 410);
  assert.equal(one("SELECT status FROM page_transfers")!.status, "failed");
});

test("the plan: a page bigger than the recipient's plan holds blocks the accept with the reason; the offer stays open", async () => {
  const { api, add, offer, lastCode, as, one } = await setup({ billing: true });
  await add("big", OWNER, { size: 3 * 1024 * 1024 });
  await offer(["big"], "client@acme.com");
  const code = lastCode();
  const view = await json(await api.post("/api/transfers/view", { code }, as(RECIPIENT)));
  assert.equal(view.pages[0].fits, false);
  assert.match(view.blocked.message, /up to 2\.0 MB/);
  const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(res.status, 402);
  const e = (await json(res)).error;
  assert.equal(e.code, "plan_limit");
  assert.match(e.message, /Upgrade to Pro and accept again/);
  assert.ok(e.upgrade_url);
  assert.equal(one("SELECT status FROM page_transfers")!.status, "pending");
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'big'")!.owner_id, OWNER);
  // On Pro it goes through, with its Pro-only settings as they were.
  await (api.env as any).PAGES_KV.put(`ent:${RECIPIENT}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 86_400_000 * 30).toISOString() }));
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 200);
});

test("view: the recipient sees who it's from and the pages; anyone else only the masked address", async () => {
  const { api, add, offer, lastCode, as } = await setup();
  await add("pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();
  const v = await json(await api.post("/api/transfers/view", { code }, as(RECIPIENT)));
  assert.deepEqual(v.transfer.from, { name: "Person 7", email: "owner@agency.com" });
  assert.equal(v.pages[0].title, "Page pg1");
  assert.equal(v.pages[0].available, true);
  const other = await api.post("/api/transfers/view", { code }, as(STRANGER));
  assert.equal(other.status, 403);
  assert.ok(!JSON.stringify(await json(other)).includes("Page pg1"), "a forwarded link shows no titles to someone else");
});

test("rate limits: 20 offers an hour per account, 10 a day to one address, 25 open at once", async () => {
  const { add, offer } = await setup();
  for (let i = 0; i < 22; i++) await add(`p${i}`, OWNER);
  for (let i = 0; i < 10; i++) assert.equal((await offer([`p${i}`], "client@acme.com")).status, 201, `offer ${i}`);
  const flood = await offer(["p10"], "client@acme.com");
  assert.equal(flood.status, 429);
  assert.equal((await json(flood)).error.code, "too_many_offers");
  // Other addresses still work, up to the account's hourly limit (the refused one counted).
  for (let i = 10; i < 19; i++) assert.equal((await offer([`p${i}`], `person${i}@acme.com`)).status, 201, `offer ${i}`);
  const hourly = await offer(["p20"], "late@acme.com");
  assert.equal(hourly.status, 429);
});

test("open offers per account are capped", async () => {
  const { api, add, offer } = await setup();
  for (let i = 0; i < 26; i++) await add(`q${i}`, OWNER);
  const now = Date.now();
  for (let i = 0; i < 25; i++) {
    api.raw.prepare("INSERT INTO page_transfers (id, from_owner, to_email, token_hash, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)").run(`tf_seed${String(i).padStart(9, "0")}`, OWNER, `x${i}@y.com`, `h${i}`, now - 2 * 86_400_000, now + 86_400_000);
  }
  const res = await offer(["q25"], "client@acme.com");
  assert.equal(res.status, 429);
  assert.match((await json(res)).error.message, /25 open transfer offers/);
});

test("account deletion: the deleted account's own offers go; offers to its address wait for the inbox", async () => {
  const { api, env, add, offer, one } = await setup();
  await add("pg1", OWNER);
  await add("pg2", STRANGER);
  await offer(["pg1"], "client@acme.com");
  await offer(["pg2"], "client@acme.com", STRANGER);
  await deleteAccountRows(env.DB, OWNER);
  assert.equal(one("SELECT count(*) AS n FROM page_transfers WHERE from_owner = ?", OWNER)!.n, 0);
  assert.equal(one("SELECT count(*) AS n FROM page_transfer_items WHERE page_id = 'pg1'")!.n, 0);
  // The recipient deletes their account: an offer to the address stays, acceptable only by whoever signs in with it.
  await deleteAccountRows(env.DB, RECIPIENT);
  assert.equal(one("SELECT count(*) AS n FROM page_transfers WHERE from_owner = ?", STRANGER)!.n, 1);
  void api;
});

test("housekeeping removes offers decided or expired a month ago, with their pages list", async () => {
  const { env, api, one } = await setup();
  const now = Date.now();
  const ins = (id: string, status: string, created: number, expires: number, decided: number | null) => {
    api.raw.prepare("INSERT INTO page_transfers (id, from_owner, to_email, token_hash, status, created_at, expires_at, decided_at) VALUES (?, 7, 'a@b.co', ?, ?, ?, ?, ?)").run(id, `h_${id}`, status, created, expires, decided);
    api.raw.prepare("INSERT INTO page_transfer_items (transfer_id, page_id) VALUES (?, 'p')").run(id);
  };
  ins("old_done", "accepted", now - 40 * 86_400_000, now - 33 * 86_400_000, now - 35 * 86_400_000);
  ins("old_open", "pending", now - 45 * 86_400_000, now - 38 * 86_400_000, null);
  ins("recent", "declined", now - 3 * 86_400_000, now + 4 * 86_400_000, now - 2 * 86_400_000);
  assert.equal(await T.pruneTransfers(env.DB, now), 2);
  assert.deepEqual((api.raw.prepare("SELECT id FROM page_transfers").all() as Json[]).map((r) => r.id), ["recent"]);
  assert.equal(one("SELECT count(*) AS n FROM page_transfer_items")!.n, 1);
});

test("emails: no header injection, names and titles one plain line, the code after # only", () => {
  const m = transferOfferEmail({
    to: "client@acme.com",
    fromName: "Kim\r\nBcc: evil@x.com‮",
    fromEmail: "kim@agency.com",
    titles: ["Q4 <script>alert(1)</script>", "Line\nbreak"],
    count: 2,
    link: "https://aired.sh/transfer#tr_x",
    code: "tr_x",
    days: 7,
  });
  assert.ok(!/[\r\n]/.test(m.subject), "subject is one line");
  assert.ok(!m.subject.includes("‮"));
  assert.match(m.subject, /^Kim Bcc: evil@x\.com wants to give you 2 pages on aired$/);
  assert.ok(!m.html.includes("<script>"), "titles escaped in HTML");
  assert.match(m.html, /Q4 &lt;script&gt;/);
  assert.match(m.text, /• Line break/);
  assert.ok(!m.html.includes("?code=") && !m.text.includes("?code="), "never in a query string");
  const d = transferDecidedEmail({ to: "kim@agency.com", recipient: "client@acme.com", accepted: true, moved: 1, count: 2, dashboard: "https://aired.sh/dashboard" });
  assert.match(d.text, /1 of 2 moved/);
  assert.ok(!/[\r\n]/.test(d.subject));
});

test("addresses and codes: what normalizeEmail and isOfferCode accept", () => {
  assert.equal(T.normalizeEmail(" Kim@Agency.COM "), "kim@agency.com");
  assert.equal(T.normalizeEmail("kim@agency.com\r\n"), "kim@agency.com", "surrounding whitespace is trimmed");
  for (const bad of ["kim@agency.com\r\nBcc: x@y.com", "a b@c.com", "kim@@agency.com", ".kim@agency.com", "kim@agency", "kim@-agency.com", "\"kim\"@agency.com", "kim@agency.com>", 5, null]) {
    assert.equal(T.normalizeEmail(bad), null, String(bad));
  }
  assert.equal(T.maskEmail("client@acme.com"), "c•••@acme.com");
  assert.equal(T.isOfferCode(T.newOfferCode()), true);
  assert.equal(T.isOfferCode("tr_short"), false);
  assert.notEqual(T.newOfferCode(), T.newOfferCode());
});

test("MCP transfer_page: offers through the API as the signed-in owner; nothing accepts", async () => {
  const tools = new Map<string, { config: Json; run: (args: Json) => Promise<Json> }>();
  const server = { registerTool: (name: string, config: Json, run: (args: Json) => Promise<Json>) => void tools.set(name, { config, run }) };
  const calls: Array<[string, string, unknown]> = [];
  let signedIn = false;
  registerTransferTools(server as never, {
    call: async (method, path, body) => {
      calls.push([method, path, body]);
      return { status: 201, body: { transfer: { id: "tf_0123456789abcdef", email: "client@acme.com", status: "pending", pages: [{ id: "pg1", title: "Q4" }], expires_at: "2026-12-07T00:00:00Z" } } };
    },
    signedIn: () => signedIn,
    signInText: "Sign in",
  });
  assert.deepEqual([...tools.keys()], ["transfer_page"], "only the offer is a tool");
  assert.equal(tools.get("transfer_page")!.config.annotations.destructiveHint, true);
  assert.match(TRANSFER_PAGE_DESCRIPTION, /Ask the user first/);
  assert.match(TRANSFER_PAGE_DESCRIPTION, /can't accept/);
  const anon = await tools.get("transfer_page")!.run({ pages: ["pg1"], email: "client@acme.com" });
  assert.equal(anon.isError, true);
  assert.equal(calls.length, 0);
  signedIn = true;
  assert.equal((await tools.get("transfer_page")!.run({ pages: ["../x"], email: "client@acme.com" })).isError, true);
  const ok = await tools.get("transfer_page")!.run({ pages: ["pg1"], email: "client@acme.com" });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(calls, [["POST", "/api/transfers", { pages: ["pg1"], email: "client@acme.com" }]]);
  assert.equal(ok.structuredContent.id, "tf_0123456789abcdef");
  // And the hosted server registers it, and nothing that accepts.
  const { readFileSync } = await import("node:fs");
  const mcp = readFileSync(new URL("../src/routes/mcp.ts", import.meta.url), "utf8");
  assert.match(mcp, /registerTransferTools\(server, \{ call: \(method, path, body\) => callApi\(method, path, body\), signedIn: \(\) => signedIn !== null/);
  assert.doesNotMatch(mcp + readFileSync(new URL("../src/lib/mcp-transfer.ts", import.meta.url), "utf8"), /transfers\/accept/);
});

test("an MCP OAuth caller (via oauth) can offer as the owner, and can't accept", async () => {
  const { api, add, offer, lastCode, as } = await setup();
  await add("pg1", OWNER);
  assert.equal((await offer(["pg1"], "client@acme.com", OWNER, "oauth")).status, 201);
  assert.equal((await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT, "oauth"))).status, 403);
});

test("the dashboard is never framed: its Transfer and Accept buttons can't be clickjacked", async () => {
  const { dashboard } = await import("../src/routes/dashboard.ts");
  const { Hono } = await import("hono");
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("user" as never, { id: 1 } as never); await next(); });
  app.route("/", dashboard as never);
  const env = { ASSETS: { fetch: async () => new Response("<html>dashboard</html>", { headers: { "Content-Type": "text/html" } }) } };
  const res = await app.request("https://aired.test/dashboard", {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Frame-Options"), "DENY");
  assert.equal(res.headers.get("Content-Security-Policy"), "frame-ancestors 'none'");
  assert.equal(await res.text(), "<html>dashboard</html>");
  // And the email link's hand-off page.
  const { transferPage } = await import("../src/routes/transfers.ts");
  const page = await (transferPage as any).request("https://aired.test/transfer");
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");
  assert.match(page.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
  assert.match(page.headers.get("Content-Security-Policy")!, /script-src 'nonce-/);
  const html = await page.text();
  assert.match(html, /sessionStorage\.setItem\("aired\.transfer"/);
  assert.ok(!/fetch\(|XMLHttpRequest/.test(html), "the hand-off page sends the code nowhere");
});

test("an offer made with an API key, the CLI or an agent is emailed to the owner too, to cancel if it wasn't them", async () => {
  const { add, offer, sent } = await setup();
  await add("pg1", OWNER);
  await add("pg2", OWNER);
  await offer(["pg1"], "client@acme.com", OWNER, "cookie");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.filter((m) => m.to === "owner@agency.com").length, 0, "made on the website: no second email");
  await offer(["pg2"], "client@acme.com", OWNER, "key");
  await new Promise((r) => setTimeout(r, 20));
  const notice = sent.find((m) => m.to === "owner@agency.com")!;
  assert.ok(notice, "the owner is told");
  assert.match(notice.subject, /You offered a page to client@acme\.com/);
  assert.match(notice.text!, /with an API key/);
  assert.match(notice.text!, /cancel it now/);
  assert.ok(!/tr_[A-Za-z0-9_-]{43}/.test(notice.text!), "never the code: the owner's copy can't accept");
});
