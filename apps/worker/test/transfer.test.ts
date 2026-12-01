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
  /** A Pro account older than a week: the full daily offer allowance. */
  const veteran = async (uid: number) => {
    api.raw.prepare("UPDATE users SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 30 * 86_400_000).toISOString(), uid);
    await env.PAGES_KV.put(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  };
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
  return { api, env, sent, add, as, offer, lastCode, one, all, veteran };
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
  r("INSERT INTO page_reading (page_id, load_id, owner_id, kind, outline, outline_key, ms, updated_at) VALUES (?, 'l1', ?, 'h', '[\"A\",\"B\"]', 'hx', '[1000,-1]', 1)", id, uid);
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
  // The sender by their verified address only; the pages by count only.
  assert.equal(sent[0]!.subject, "owner@agency.com wants to give you 2 pages on aired");
  assert.ok(!/Person 7/.test(sent[0]!.text! + sent[0]!.html!), "no free-text name");
  assert.ok(!/Page pg1|Page pg2/.test(sent[0]!.text! + sent[0]!.html!), "no page titles");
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
  // The old owner's custom domain shows pg1 at its root and at /deck, and keep at /keep.
  api.raw.prepare("INSERT INTO custom_domains (id, user_id, hostname, verify_token, status, status_at, default_page_id, created_at) VALUES ('dom_x', ?, 'share.acme.com', 't', 'active', 1, 'pg1', 1)").run(OWNER);
  api.raw.prepare("INSERT INTO custom_domain_paths (domain_id, path, page_id, created_at) VALUES ('dom_x', 'deck', 'pg1', 1), ('dom_x', 'keep', 'keep', 1)").run();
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
  // It leaves the old owner's custom domain; the page that stays keeps its path.
  assert.deepEqual(all("SELECT path FROM custom_domain_paths").map((r) => r.path), ["keep"]);
  assert.equal(one("SELECT default_page_id FROM custom_domains WHERE id = 'dom_x'")!.default_page_id, null);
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

test("the plan: pages that would put a Free recipient past 25 that never expire or 3 with a PIN block the accept; the offer stays open", async () => {
  const { api, add, offer, lastCode, as, one, veteran } = await setup({ billing: true });
  await veteran(OWNER);
  for (let i = 0; i < 24; i++) await add(`mine${i}`, RECIPIENT, { pin: i < 3 ? "pbkdf2$x" : null });
  await add("a", OWNER);
  await add("b", OWNER);
  await offer(["a", "b"], "client@acme.com");
  const code = lastCode();
  const res = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(res.status, 402);
  const e = (await json(res)).error;
  assert.equal(e.limit, "live_pages");
  assert.match(e.message, /would give you 26 pages that never expire\. Your Free plan keeps 25/);
  assert.equal(e.upgrade_url, "https://aired.test/go/pro?from=live_pages");
  assert.equal(one("SELECT status FROM page_transfers")!.status, "pending");
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'a'")!.owner_id, OWNER);
  // Room for both: it goes through.
  api.raw.prepare("UPDATE pages SET deleted_at = 1 WHERE id = 'mine23'").run();
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 200);

  // A PIN page past the recipient's 3.
  await add("locked", OWNER, { pin: "pbkdf2$y" });
  await offer(["locked"], "client@acme.com");
  const pin = await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT));
  assert.equal(pin.status, 402);
  assert.equal((await json(pin)).error.limit, "protected_pages");
});

test("the plan, at the same moment: two accepts that would each take the recipient's 25th forever page: one goes through, the other is a 402 and stays open", async () => {
  const { api, add, offer, lastCode, as, one, veteran } = await setup({ billing: true });
  await veteran(OWNER);
  for (let i = 0; i < 24; i++) await add(`mine${i}`, RECIPIENT);
  await add("x1", OWNER);
  await add("x2", OWNER);
  await offer(["x1"], "client@acme.com");
  const c1 = lastCode();
  await offer(["x2"], "client@acme.com");
  const c2 = lastCode();
  const res = await Promise.all([c1, c2].map((code) => api.post("/api/transfers/accept", { code }, as(RECIPIENT))));
  const statuses = res.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 402]);
  const refused = res.find((r) => r.status === 402)!;
  assert.equal((await json(refused)).error.limit, "live_pages");
  assert.equal(one("SELECT count(*) AS n FROM pages WHERE owner_id = ? AND permanent = 1 AND deleted_at IS NULL", RECIPIENT)!.n, 25);
  assert.equal(one("SELECT count(*) AS n FROM page_transfers WHERE status = 'pending'")!.n, 1, "the refused offer stays open");
});

test("the plan: an account already past 25 forever pages (an ex-Pro account) can still accept an expiring page; a forever one is a 402, not a 409", async () => {
  const { api, add, offer, lastCode, as, one, veteran } = await setup({ billing: true });
  await veteran(OWNER);
  for (let i = 0; i < 40; i++) await add(`old${i}`, RECIPIENT);
  await add("soon1", OWNER, { permanent: false, expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString() });
  await offer(["soon1"], "client@acme.com");
  assert.equal((await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT))).status, 200);
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'soon1'")!.owner_id, RECIPIENT);
  await add("keep1", OWNER);
  await offer(["keep1"], "client@acme.com");
  const res = await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT));
  assert.equal(res.status, 402);
  assert.equal((await json(res)).error.limit, "live_pages");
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
  const { add, offer, veteran } = await setup({ billing: true });
  await veteran(OWNER);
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

test("emails: no header injection, the sender by verified address only, no titles, the code after # only", () => {
  const m = transferOfferEmail({ to: "client@acme.com", fromEmail: "kim@agency.com\r\nBcc: evil@x.com", count: 2, link: "https://aired.sh/transfer#tr_x", code: "tr_x", days: 7, availableAt: Date.parse("2026-12-02T09:30:00Z") });
  assert.ok(!/[\r\n]/.test(m.subject), "subject is one line");
  assert.match(m.subject, /^kim@agency\.com Bcc: evil@x\.com wants to give you 2 pages on aired$/);
  assert.match(m.text, /You can accept it from 2 Dec 2026, 09:30 UTC/);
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
  assert.match(notice.text!, /can't be accepted before .* UTC/);
  assert.match(notice.text!, /cancel it before then/);
  assert.ok(!/tr_[A-Za-z0-9_-]{43}/.test(notice.text!), "never the code: the owner's copy can't accept");
});

// --- Follow-up review fixes ------------------------------------------------------------

test("P1: sources whose address carries a key, and every Google Sheet, move paused with the address masked", async () => {
  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  const key = "sk_live_9f8a7b6c5d4e3f2a1b0c";
  const r = (sql: string, ...a: unknown[]) => api.raw.prepare(sql).run(...(a as never[]));
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, next_run_at, created_at, updated_at) VALUES ('src_zap', 'pg1', ?, 'zap', 'mcp', ?, 'hourly', 5, 1, 1)", OWNER, JSON.stringify({ server: `https://actions.zapier.com/mcp/${key}/sse`, tool: "list", auth: "none" }));
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, next_run_at, created_at, updated_at) VALUES ('src_feed', 'pg1', ?, 'feed', 'url', ?, 'hourly', 5, 1, 1)", OWNER, JSON.stringify({ url: `https://feeds.example.com/v1/${key}/data.json`, format: "json" }));
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, next_run_at, created_at, updated_at) VALUES ('src_sheet', 'pg1', ?, 'sheet', 'google_sheet', ?, 'hourly', 5, 1, 1)", OWNER, JSON.stringify({ url: "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0" }));
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, next_run_at, created_at, updated_at) VALUES ('src_ok', 'pg1', ?, 'weather', 'url', ?, 'hourly', 5, 1, 1)", OWNER, JSON.stringify({ url: "https://api.example.com/weather/today.json", format: "json" }));
  await offer(["pg1"], "client@acme.com");
  const body = await json(await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT)));
  assert.deepEqual(body.reconnect.map((s: Json) => s.name).sort(), ["feed", "sheet", "zap"]);
  for (const id of ["src_zap", "src_feed", "src_sheet"]) {
    const row = one("SELECT * FROM page_sources WHERE id = ?", id)!;
    assert.equal(row.paused, 1, id);
    assert.equal(row.next_run_at, null, id);
    assert.equal(row.owner_id, RECIPIENT, id);
    assert.ok(!row.config.includes(key), `${id}: the key is gone`);
    assert.ok(!row.config.includes("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"), `${id}: the sheet id is gone`);
  }
  assert.match(JSON.parse(one("SELECT config FROM page_sources WHERE id = 'src_zap'")!.config).server, /\/mcp\/•••\/sse$/);
  assert.equal(JSON.parse(one("SELECT config FROM page_sources WHERE id = 'src_sheet'")!.config).url, "https://docs.google.com/spreadsheets/d/•••");
  assert.equal(one("SELECT paused FROM page_sources WHERE id = 'src_ok'")!.paused, 0, "an address with nothing secret keeps running");
  // And the new owner's own view of the sources never shows them.
  const list = await api.call("/api/pages/pg1/sources", { headers: as(RECIPIENT) });
  assert.equal(list.status, 200);
  const text = await list.text();
  assert.ok(!text.includes(key) && !text.includes("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"));
});

test("P2a: an offer made with an API key, the CLI or an MCP app can't be accepted for 24 hours; the owner can cancel meanwhile", async () => {
  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  await add("pg2", OWNER);
  const made = await json(await offer(["pg1"], "client@acme.com", OWNER, "key"));
  assert.ok(made.transfer.available_at, "the answer says when");
  assert.match(made.message, /can't be accepted for 24 hours/);
  const code = lastCode();
  const view = await json(await api.post("/api/transfers/view", { code }, as(RECIPIENT)));
  assert.equal(Date.parse(view.transfer.available_at) - Date.parse(made.transfer.created_at), 86_400_000);
  const early = await api.post("/api/transfers/accept", { code }, as(RECIPIENT));
  assert.equal(early.status, 409);
  const e = (await json(early)).error;
  assert.equal(e.code, "on_hold");
  assert.equal(e.available_at, view.transfer.available_at);
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, OWNER);
  // Once the day is up, it goes through.
  api.raw.prepare("UPDATE page_transfers SET accept_after = ? WHERE id = ?").run(Date.now() - 1, made.transfer.id);
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 200);
  // The CLI and MCP apps wait too; the owner cancels within the hold.
  for (const via of ["cli", "oauth"]) {
    await add(`h_${via}`, OWNER);
    const held = await json(await offer([`h_${via}`], "client@acme.com", OWNER, via));
    assert.ok(held.transfer.available_at, via);
    assert.equal((await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT))).status, 409, via);
    assert.equal((await api.call(`/api/transfers/${held.transfer.id}`, { method: "DELETE", headers: as(OWNER) })).status, 200, via);
  }
  // Made on the website: no hold.
  const site = await json(await offer(["pg2"], "client@acme.com", OWNER, "cookie"));
  assert.equal(site.transfer.available_at, undefined);
});

test("P2b: offers per account a day (5 on Free or in the first week, 20 otherwise); a sender needs a verified address", async () => {
  const { api, add, offer, veteran } = await setup({ billing: true });
  for (let i = 0; i < 22; i++) await add(`d${i}`, OWNER);
  for (let i = 0; i < 5; i++) assert.equal((await offer([`d${i}`], `p${i}@acme.com`)).status, 201, `offer ${i}`);
  const capped = await offer(["d5"], "p5@acme.com");
  assert.equal(capped.status, 429);
  assert.match((await json(capped)).error.message, /5 transfer offers today/);
  // Pro, but a new account: still 5.
  await (api.env as any).PAGES_KV.put(`ent:${OWNER}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  assert.equal((await offer(["d5"], "p5@acme.com")).status, 429);
  // Pro and older than a week: 20 a day (14 more sent earlier today, cancelled since, still count).
  await veteran(OWNER);
  const now = Date.now();
  for (let i = 0; i < 14; i++) {
    api.raw.prepare("INSERT INTO page_transfers (id, from_owner, to_email, token_hash, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'cancelled', ?, ?)").run(`tf_earlier${String(i).padStart(6, "0")}`, OWNER, `e${i}@x.com`, `he${i}`, now - 3_600_000, now + 86_400_000);
  }
  assert.equal((await offer(["d5"], "p5@acme.com")).status, 201, "the 20th today");
  const full = await offer(["d6"], "p6@acme.com");
  assert.equal(full.status, 429);
  assert.match((await json(full)).error.message, /20 transfer offers today/);
  // No verified address: no offer.
  await add("s1", STRANGER);
  api.raw.prepare("UPDATE identities SET email_verified = 0 WHERE user_id = ?").run(STRANGER);
  const unverified = await offer(["s1"], "client@acme.com", STRANGER);
  assert.equal(unverified.status, 403);
  assert.equal((await json(unverified)).error.code, "verified_email_required");
});

test("P3a: a racing accept that lost moves nothing, even for another account with the same address", async () => {
  const { api, env, add, offer, lastCode, as, one } = await setup();
  const { transferPagesStatement } = await import("../src/lib/pages-store.ts");
  await add("pg1", OWNER);
  seedOwned(api.raw, "pg1", OWNER);
  await offer(["pg1"], "client@acme.com");
  const code = lastCode();
  const t = (await T.offerByCode(env.DB, code, Date.now()))!;
  const reconnect = await T.sourcesToReconnect(env.DB, ["pg1"]);
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 200);
  // The other accept's batch, built from what it read before the winner committed, runs after it.
  const loser = STRANGER;
  const now = Date.now();
  await env.DB.batch(T.acceptStatements(env.DB, { transfer: t, toUser: loser, nonce: "loser-nonce", pageIds: ["pg1"], reconnect, tokenHash: "x", now }, (m, a) => transferPagesStatement(env.DB, loser, "x", now, m, a)));
  assert.equal(one("SELECT owner_id FROM pages WHERE id = 'pg1'")!.owner_id, RECIPIENT);
  for (const table of [...T.OWNED_TABLES, "page_sources", "page_claims"]) {
    assert.equal(one(`SELECT count(*) AS n FROM ${table} WHERE owner_id = ?`, loser)!.n, 0, table);
  }
  assert.equal(one("SELECT to_user_id FROM page_transfers")!.to_user_id, RECIPIENT);
});

test("P3b: the plan check uses the page's size now, not when it was offered", async () => {
  const { api, add, offer, lastCode, as } = await setup({ billing: true });
  await add("grows", OWNER, { size: 1000 });
  await offer(["grows"], "client@acme.com");
  const code = lastCode();
  api.raw.prepare("UPDATE pages SET size = ? WHERE id = 'grows'").run(3 * 1024 * 1024);
  const view = await json(await api.post("/api/transfers/view", { code }, as(RECIPIENT)));
  assert.equal(view.pages[0].fits, false);
  assert.ok(view.blocked);
  assert.equal((await api.post("/api/transfers/accept", { code }, as(RECIPIENT))).status, 402);
});

test("P3c: the expired-page sweep removes a page's custom thumbnail too", async () => {
  const { pageIdFromKey } = await import("../src/lib/expired-sweep.ts");
  assert.equal(pageIdFromKey("pages/abc123/thumb"), "abc123");
  assert.equal(pageIdFromKey("pages/abc123/thumbs"), null);
});

test("P3d: the offer and accept say the pages run the sender's code; the sender's design-system logo is copied into the page", async () => {
  const { api, env, add, offer, lastCode, as, one } = await setup();
  const r2 = new Map<string, { bytes: Uint8Array; meta: Record<string, string> }>();
  let n = 0;
  env.PAGES_BUCKET = {
    async put(k: string, v: string | Uint8Array, o: { customMetadata?: Record<string, string> } = {}) { r2.set(k, { bytes: typeof v === "string" ? new TextEncoder().encode(v) : v, meta: o.customMetadata ?? {} }); return { key: k, etag: `e${++n}` }; },
    async get(k: string) { const o = r2.get(k); return o ? { etag: `e${n}`, body: o.bytes, customMetadata: o.meta, async text() { return new TextDecoder().decode(o.bytes); }, async arrayBuffer() { return o.bytes.slice().buffer; } } : null; },
    async head(k: string) { return r2.has(k) ? { key: k, etag: `e${n}` } : null; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) r2.delete(k); },
    async list() { return { objects: [], truncated: false }; },
  };
  await add("branded", OWNER);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(24).fill(0)]);
  await env.PAGES_BUCKET.put("brand/kitOwner01/light.png", png);
  api.raw.prepare("INSERT INTO brand_kits (id, owner_id, name, slug, is_default, tokens, logo_light, created_at, updated_at) VALUES ('kitOwner01', ?, 'Agency', 'agency', 1, '{}', ?, 1, 1)").run(OWNER, JSON.stringify({ key: "brand/kitOwner01/light.png", type: "image/png", bytes: png.length, hash: "h1" }));
  const link = "https://aired.test/brand/kitOwner01/light?v=h1";
  await env.PAGES_BUCKET.put("pages/branded/index.html", `<html><head><style id="aired-brand">:root{--brand-logo:url("${link}")}</style></head><body><img src="${link}"></body></html>`);
  await offer(["branded"], "client@acme.com");
  const code = lastCode();
  const view = await json(await api.post("/api/transfers/view", { code }, as(RECIPIENT)));
  assert.match(view.warning, /written by the sender/);
  const body = await json(await api.post("/api/transfers/accept", { code }, as(RECIPIENT)));
  assert.equal(body.logos_copied, 1);
  assert.ok(body.notes.some((x: string) => /written by the sender/.test(x)));
  const html = await (await env.PAGES_BUCKET.get("pages/branded/index.html"))!.text();
  assert.ok(!html.includes("/brand/kitOwner01/"), "no link to the sender's design system left");
  assert.equal((html.match(/data:image\/png;base64,/g) ?? []).length, 2);
  // A new version, so History keeps the one before.
  assert.ok(one("SELECT count(*) AS n FROM page_versions WHERE page_id = 'branded'")!.n >= 1);
  // Restoring the version from before the transfer brings the logo back copied in, never the link.
  const versions = await json(await api.call("/api/pages/branded/versions", { headers: as(RECIPIENT) }));
  const older = versions.versions.find((v: Json) => !v.current);
  assert.ok(older, "the pre-transfer version is in History");
  const restored = await api.post(`/api/pages/branded/versions/${older.version}/restore`, {}, as(RECIPIENT));
  assert.equal(restored.status, 200, await restored.clone().text());
  const after = await (await env.PAGES_BUCKET.get("pages/branded/index.html"))!.text();
  assert.ok(!after.includes("/brand/kitOwner01/"), "a restore can't bring the sender's logo link back");
  assert.match(after, /data:image\/png;base64,/);
  // A link to someone else's kit (not the sender's) is left alone.
  const { brandLogoLinks, inlineForeignLogos } = await import("../src/lib/transfer-brand.ts");
  // An owner's own design system is never copied in: its logo stays a link they control.
  assert.equal(await inlineForeignLogos(env as never, `url("${link}")`, OWNER), null);
  assert.match((await inlineForeignLogos(env as never, `url("${link}")`, RECIPIENT))!, /data:image\/png/);
  assert.equal(brandLogoLinks(`url("https://evil.example/brand/kitOwner01/light")`, "https://aired.test").length, 0, "only aired's own hosts");
});

test("leftover 1: any query string or long word-less path part sends a url or mcp source to reconnect, masked", async () => {
  assert.equal(T.addressMayHoldKey("https://fn.azurewebsites.net/api/data?code=abc"), true, "Azure-style ?code=");
  assert.equal(T.addressMayHoldKey("https://api.example.com/v1/a1b2c3d4e5f6g7h8/rows"), true, "16 mixed characters");
  assert.equal(T.addressMayHoldKey("https://user:pw@api.example.com/rows"), true, "credentials in the address");
  assert.equal(T.addressMayHoldKey("https://api.example.com/weather/today.json"), false);
  assert.equal(T.addressMayHoldKey("https://api.example.com/transfer-reports-weekly/latest.json"), false, "a long plain word");
  assert.equal(T.maskAddress("https://fn.azurewebsites.net/api/data?code=abc"), "https://fn.azurewebsites.net/api/data");
  assert.equal(T.maskAddress("https://api.example.com/v1/a1b2c3d4e5f6g7h8/rows"), "https://api.example.com/v1/•••/rows");

  const { api, add, offer, lastCode, as, one } = await setup();
  await add("pg1", OWNER);
  const r = (sql: string, ...a: unknown[]) => api.raw.prepare(sql).run(...(a as never[]));
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, created_at, updated_at) VALUES ('src_az', 'pg1', ?, 'az', 'url', ?, 'hourly', 1, 1)", OWNER, JSON.stringify({ url: "https://fn.azurewebsites.net/api/data?code=AzureKey123", format: "json" }));
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, created_at, updated_at) VALUES ('src_mcp', 'pg1', ?, 'mcp', 'mcp', ?, 'manual', 1, 1)", OWNER, JSON.stringify({ server: "https://mcp.example.com/u/a1b2c3d4e5f6g7h8/mcp", tool: "list", auth: "none" }));
  // leftover 2: run history errors that repeat the address go for the sources sent to reconnect.
  r("INSERT INTO source_runs (source_id, page_id, owner_id, trigger, started_at, duration_ms, status, error) VALUES ('src_az', 'pg1', ?, 'cron', 1, 1, 'error', 'fetch https://fn.azurewebsites.net/api/data?code=AzureKey123 failed')", OWNER);
  r("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, schedule, created_at, updated_at) VALUES ('src_ok', 'pg1', ?, 'ok', 'url', ?, 'hourly', 1, 1)", OWNER, JSON.stringify({ url: "https://api.example.com/weather/today.json", format: "json" }));
  r("INSERT INTO source_runs (source_id, page_id, owner_id, trigger, started_at, duration_ms, status, error) VALUES ('src_ok', 'pg1', ?, 'cron', 1, 1, 'error', 'answered 500')", OWNER);
  await offer(["pg1"], "client@acme.com");
  const body = await json(await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT)));
  assert.deepEqual(body.reconnect.map((x: Json) => x.name).sort(), ["az", "mcp"]);
  const az = one("SELECT * FROM page_sources WHERE id = 'src_az'")!;
  assert.equal(az.paused, 1);
  assert.equal(JSON.parse(az.config).url, "https://fn.azurewebsites.net/api/data");
  assert.equal(JSON.parse(one("SELECT config FROM page_sources WHERE id = 'src_mcp'")!.config).server, "https://mcp.example.com/u/•••/mcp");
  assert.equal(one("SELECT error FROM source_runs WHERE source_id = 'src_az'")!.error, null, "the key in the old error is gone");
  assert.equal(one("SELECT owner_id FROM source_runs WHERE source_id = 'src_az'")!.owner_id, RECIPIENT, "the run itself stays, with the new owner");
  assert.equal(one("SELECT error FROM source_runs WHERE source_id = 'src_ok'")!.error, "answered 500", "other sources' history is untouched");
  assert.equal(one("SELECT paused FROM page_sources WHERE id = 'src_ok'")!.paused, 0);
});

test("accept: the page leaves the old owner's rooms and the gallery; a lock to rooms stays with the page; the new owner re-lists it", async () => {
  const { api, env, add, offer, lastCode, one, all, as } = await setup();
  await add("roomed", OWNER);
  await add("stays1", OWNER);
  const r = (sql: string, ...a: unknown[]) => api.raw.prepare(sql).run(...(a as never[]));
  r("INSERT INTO rooms (id, owner_id, name, access, gate_v, created_at, updated_at) VALUES ('room00000001', ?, 'Deal', 'pin', 1, 1, 1)", OWNER);
  r("INSERT INTO room_items (room_id, page_id, position, added_at) VALUES ('room00000001', 'roomed', 0, 1), ('room00000001', 'stays1', 1, 1)");
  r("INSERT INTO page_room_only (page_id, owner_id, created_at) VALUES ('roomed', ?, 1)", OWNER);
  // Listed in the gallery, with hearts and a review.
  r("INSERT INTO gallery_pages (page_id, owner_id, on_at, listed_at, reviewed_at, hearts, created_at) VALUES ('roomed', ?, 1, 2, 3, 5, 1), ('stays1', ?, 1, 2, NULL, 1, 1)", OWNER, OWNER);
  await offer(["roomed"], "client@acme.com");
  const res = await api.post("/api/transfers/accept", { code: lastCode() }, as(RECIPIENT, "cookie"));
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));

  assert.deepEqual(all("SELECT page_id FROM room_items ORDER BY page_id").map((x) => x.page_id), ["stays1"], "out of the old owner's room; the other page stays in it");
  assert.equal(one("SELECT owner_id FROM page_room_only WHERE page_id = 'roomed'")!.owner_id, RECIPIENT, "still locked, now the new owner's lock");
  const g = one("SELECT off_at, listed_at, reviewed_at, hearts FROM gallery_pages WHERE page_id = 'roomed'")!;
  assert.ok(g.off_at !== null, "switched off");
  assert.equal(g.listed_at, null);
  assert.equal(g.reviewed_at, null);
  assert.equal(one("SELECT off_at FROM gallery_pages WHERE page_id = 'stays1'")!.off_at, null, "the page that stays keeps its listing");
  // The new owner's gallery switch shows it off.
  const view = await json(await api.call("/api/pages/roomed/gallery", { headers: { "X-Test-User": String(RECIPIENT) } }));
  assert.equal(view.gallery.on, false);
  const { galleryState, setGallery } = await import("../src/lib/gallery.ts");
  assert.equal((await galleryState(env.DB, "roomed", Date.now())).listed, false, "not listed for the new owner until they turn it on");
  // Turning it on starts a new run under the new owner (it has to earn its place again).
  const entry = await setGallery(env.DB, "roomed", RECIPIENT, true, Date.now());
  assert.equal(entry.ownerId, RECIPIENT);
  assert.equal(entry.offAt, null);
  assert.equal(entry.listedAt, null);
});
