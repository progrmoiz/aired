import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { blocksAccountDeletion, deleteAccountRows } from "../src/lib/billing/forget.ts";
import { resolveWebhookUid } from "../src/lib/billing/webhook-plan.ts";

const migration = (f: string) => readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8");

/** Enough of D1 over node:sqlite to run the real statements, batch included. */
function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(migration("0001_accounts_billing.sql"));
  db.exec(migration("0002_billing_customers.sql"));
  db.exec(migration("0006_api_keys.sql"));
  db.exec(migration("0010_pages.sql"));
  db.exec(migration("0014_collect.sql"));
  db.exec(migration("0017_page_access.sql"));
  db.exec(migration("0024_page_db.sql"));
  db.exec(migration("0022_page_comments.sql"));
  db.exec(migration("0023_dashboard_basics.sql"));
  db.exec(migration("0025_data_sources.sql"));
  db.exec(migration("0028_source_connections.sql"));
  db.exec(migration("0029_recipient_opens.sql"));
  db.exec(migration("0031_viewer_sources.sql"));
  db.exec(migration("0032_brand_kits.sql"));
  db.exec(migration("0034_design_systems.sql"));
  db.exec(migration("0035_upgrade_prompts.sql"));
  db.exec(migration("0036_transfers_thumbnails.sql"));
  db.exec(migration("0038_pricing_v2.sql"));
  db.exec(migration("0039_docs_rooms.sql"));
  db.exec(migration("0040_gallery.sql"));
  db.exec(migration("0041_custom_domains.sql"));
  db.exec(migration("0046_closing_tools.sql"));
  db.exec(migration("0047_alerts_reading_map.sql"));
  db.exec(migration("0049_projects.sql"));
  db.exec(migration("0050_design_system_files.sql"));
  db.exec(migration("0051_design_system_components.sql"));
  db.exec(migration("0052_design_system_versions.sql"));
  db.exec(migration("0053_design_system_people.sql"));
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const stmt = {
      bind(...a: unknown[]) { args = a; return stmt; },
      run: () => db.prepare(sql).run(...(args as never[])),
      all: async () => ({ results: db.prepare(sql).all(...(args as never[])) }),
    };
    return stmt;
  };
  const batch = async (stmts: Array<{ run: () => unknown }>) => {
    db.exec("BEGIN");
    try { for (const s of stmts) s.run(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  return { raw: db, d1: { prepare, batch } as unknown as D1Database };
}

function seed(raw: DatabaseSync, uid: number, cus: string) {
  const now = "2026-11-25T00:00:00Z";
  raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(uid, `u${uid}@example.com`, "U", `u${uid}`, now);
  raw.prepare("INSERT INTO identities (provider, subject, user_id, email, created_at) VALUES ('github', ?, ?, ?, ?)").run(String(uid), uid, `u${uid}@example.com`, now);
  raw.prepare("INSERT INTO billing_customers (user_id, customer_id, created_at) VALUES (?, ?, ?)").run(uid, cus, now);
  raw.prepare("INSERT INTO subscriptions (user_id, provider, customer_id, subscription_id, plan, status, updated_at) VALUES (?, 'stripe', ?, ?, 'pro', 'active', ?)").run(uid, cus, `sub_${uid}`, now);
  raw.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES (?, ?, 'ci', 'aired_sk_x', ?, 1)").run(`key_${uid}`, uid, `hash_${uid}`);
  // What a viewer saved on one of their pages, and its live data.
  raw.prepare("INSERT INTO responses (id, page_id, owner_id, viewer, data, size, created_at, updated_at) VALUES (?, ?, ?, 'v', '{}', 2, 1, 1)").run(`r_${uid}`, `page${uid}`, uid);
  raw.prepare("INSERT INTO page_data (page_id, owner_id, data, updated_at) VALUES (?, ?, '[]', 1)").run(`page${uid}`, uid);
  // An "only these people" list, a live code and who opened the page.
  raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES (?, 'client@example.com', ?, 1)").run(`page${uid}`, uid);
  raw.prepare("INSERT INTO access_codes (page_id, email_key, code_hash, expires_at, attempts, created_at) VALUES (?, 'k', 'h', 9999999999999, 0, 1)").run(`page${uid}`);
  raw.prepare("INSERT INTO access_log (page_id, email, owner_id, first_at, last_at, views) VALUES (?, 'client@example.com', ?, 1, 1, 1)").run(`page${uid}`, uid);
  // A dashboard pin.
  raw.prepare("INSERT INTO page_pins (owner_id, page_id, pinned_at) VALUES (?, ?, 1)").run(uid, `page${uid}`);
  // A data source (with its encrypted token), a run and the page's data settings.
  raw.prepare("INSERT INTO page_sources (id, page_id, owner_id, name, kind, config, secrets, created_at, updated_at) VALUES (?, ?, ?, 'sales', 'airtable', '{}', 'v1.x.y', 1, 1)").run(`src_${uid}`, `page${uid}`, uid);
  raw.prepare("INSERT INTO source_runs (source_id, page_id, owner_id, trigger, started_at, duration_ms, status) VALUES (?, ?, ?, 'cron', 1, 1, 'ok')").run(`src_${uid}`, `page${uid}`, uid);
  raw.prepare("INSERT INTO page_data_settings (page_id, owner_id, updated_at) VALUES (?, ?, 1)").run(`page${uid}`, uid);
  // A sign-in to a remote MCP server (its encrypted OAuth tokens).
  raw.prepare("INSERT INTO source_connections (id, owner_id, principal_id, server, origin, status, secrets, created_at, updated_at) VALUES (?, ?, ?, 'https://mcp.example.com/mcp', 'https://mcp.example.com', 'ok', 'v1.x.y', 1, 1)").run(`con_${uid}`, uid, String(uid));
  // A brand kit.
  raw.prepare("INSERT INTO brand_kits (id, owner_id, name, is_default, tokens, created_at, updated_at) VALUES (?, ?, 'Acme', 1, '{}', 1, 1)").run(`kit${uid}`, uid);
}

const OWNER_COLUMN: Record<string, string> = { users: "id", responses: "owner_id", page_data: "owner_id", page_access: "owner_id", access_log: "owner_id", page_pins: "owner_id", page_sources: "owner_id", source_runs: "owner_id", page_data_settings: "owner_id", source_connections: "owner_id", brand_kits: "owner_id" };
const count = (raw: DatabaseSync, table: string, uid: number) =>
  (raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${OWNER_COLUMN[table] ?? "user_id"} = ?`).get(uid) as { n: number }).n;

test("account deletion removes the user's billing, sign-in and response rows, and only theirs", async () => {
  const { raw, d1: db } = d1();
  seed(raw, 1, "cus_1");
  seed(raw, 2, "cus_2");
  await deleteAccountRows(db, 1);
  for (const table of ["subscriptions", "billing_customers", "identities", "users", "api_keys", "responses", "page_data", "page_access", "access_log", "page_pins", "page_sources", "source_runs", "page_data_settings", "source_connections", "brand_kits"]) {
    assert.equal(count(raw, table, 1), 0, table);
    assert.equal(count(raw, table, 2), 1, table);
  }
  // The deleted owner's live codes go too; the other owner's stay.
  const codes = (page: string) => (raw.prepare("SELECT count(*) AS n FROM access_codes WHERE page_id = ?").get(page) as { n: number }).n;
  assert.equal(codes("page1"), 0);
  assert.equal(codes("page2"), 1);
});

test("account deletion stops the account's custom domains serving and drops their owner and paths, and only theirs", async () => {
  const { raw, d1: db } = d1();
  seed(raw, 1, "cus_1");
  seed(raw, 2, "cus_2");
  for (const uid of [1, 2]) {
    raw.prepare("INSERT INTO custom_domains (id, user_id, hostname, verify_token, cf_id, status, status_at, default_page_id, created_at, verified_at) VALUES (?, ?, ?, 't', ?, 'active', 1, ?, 1, 1)").run(`dom_${uid}`, uid, `share${uid}.example.com`, `cf${uid}`, `page${uid}`);
    raw.prepare("INSERT INTO custom_domain_paths (domain_id, path, page_id, created_at) VALUES (?, 'deck', ?, 1)").run(`dom_${uid}`, `page${uid}`);
  }
  await deleteAccountRows(db, 1);
  const row = (id: string) => raw.prepare("SELECT user_id, status, default_page_id, cf_id FROM custom_domains WHERE id = ?").get(id) as Record<string, unknown>;
  // Kept, ownerless and 'removing', until the cron deletes it at Cloudflare and the row.
  assert.deepEqual({ ...row("dom_1") }, { user_id: null, status: "removing", default_page_id: null, cf_id: "cf1" });
  assert.deepEqual({ ...row("dom_2") }, { user_id: 2, status: "active", default_page_id: "page2", cf_id: "cf2" });
  const paths = (id: string) => (raw.prepare("SELECT count(*) AS n FROM custom_domain_paths WHERE domain_id = ?").get(id) as { n: number }).n;
  assert.equal(paths("dom_1"), 0);
  assert.equal(paths("dom_2"), 1);
});

test("account deletion removes its design systems' people, comments and views, and blanks its comments on other people's books", async () => {
  const { raw, d1: db } = d1();
  seed(raw, 1, "cus_1");
  seed(raw, 2, "cus_2");
  for (const uid of [1, 2]) {
    raw.prepare("INSERT INTO design_system_people (system_id, email, role, invited_by, created_at) VALUES (?, 'client@example.com', 'viewer', ?, 1)").run(`kit${uid}`, uid);
    raw.prepare("INSERT INTO design_system_views (system_id, day, count) VALUES (?, '2026-12-01', 3)").run(`kit${uid}`);
    raw.prepare("INSERT INTO design_system_comments (id, system_id, anchor_section, author_user_id, author_name, author_email, body, created_at, last_activity_at) VALUES (?, ?, 'colors', ?, 'Owner', ?, 'hi', 1, 1)").run(`cm_own${uid}`, `kit${uid}`, uid, `u${uid}@example.com`);
  }
  // Account 1 also commented on account 2's book.
  raw.prepare("INSERT INTO design_system_comments (id, system_id, anchor_section, author_user_id, author_name, author_email, body, created_at, last_activity_at, resolved_by, resolved_at) VALUES ('cm_x', 'kit2', 'typography', 1, 'Ann', 'u1@example.com', 'too small', 1, 1, 1, 2)").run();
  await deleteAccountRows(db, 1);
  const n = (sql: string, ...a: unknown[]) => (raw.prepare(sql).get(...(a as never[])) as { n: number }).n;
  for (const t of ["design_system_people", "design_system_views", "design_system_comments"]) {
    assert.equal(n(`SELECT count(*) AS n FROM ${t} WHERE system_id = 'kit1'`), 0, t);
    assert.ok(n(`SELECT count(*) AS n FROM ${t} WHERE system_id = 'kit2'`) >= 1, t);
  }
  const left = raw.prepare("SELECT author_user_id, author_name, author_email, resolved_by, body FROM design_system_comments WHERE id = 'cm_x'").get() as Record<string, unknown>;
  assert.deepEqual({ ...left }, { author_user_id: null, author_name: null, author_email: null, resolved_by: null, body: "too small" });
});

test("deleting an account with no billing rows is a no-op, not an error", async () => {
  const { d1: db } = d1();
  await deleteAccountRows(db, 99);
});

test("a webhook for a deleted account is refused, whichever way it finds the user", () => {
  // No customer row any more (deleted), metadata names the deleted user.
  assert.deepEqual(resolveWebhookUid(null, 4242, false), { uid: null, conflict: false, deletedUser: true });
  // A webhook already in flight still found our row: refused too.
  assert.deepEqual(resolveWebhookUid(4242, null, false), { uid: null, conflict: false, deletedUser: true });
  assert.deepEqual(resolveWebhookUid(7, 4242, false), { uid: null, conflict: true, deletedUser: true });
  // The account exists: our row wins, metadata is the fallback, as before.
  assert.deepEqual(resolveWebhookUid(null, 4242, true), { uid: 4242, conflict: false, deletedUser: false });
  assert.deepEqual(resolveWebhookUid(7, 4242, true), { uid: 7, conflict: true, deletedUser: false });
  assert.deepEqual(resolveWebhookUid(null, null, false), { uid: null, conflict: false, deletedUser: false });
});

test("only a subscription that will renew blocks account deletion", () => {
  assert.equal(blocksAccountDeletion([]), false);
  assert.equal(blocksAccountDeletion([{ cancelAtPeriodEnd: true }]), false);
  assert.equal(blocksAccountDeletion([{ cancelAtPeriodEnd: true }, { cancelAtPeriodEnd: false }]), true);
});

test("me.ts deletes the D1 rows before responding, refusing on failure, and asks Stripe when D1 has no subscription", () => {
  const code = readFileSync(new URL("../src/routes/me.ts", import.meta.url), "utf8");
  const del = code.indexOf("await deleteAccountRows(c.env.DB, userId, ");
  assert.ok(del > 0);
  assert.ok(del < code.indexOf("const response = c.json("), "D1 delete must run before the response");
  assert.ok(del < code.indexOf("c.executionCtx.waitUntil("), "D1 delete must not be in the background sweep");
  assert.match(code, /Could not delete your account records/);
  assert.match(code, /PAGES_KV\.delete\(`ent:\$\{userId\}`\)/);
  // Stripe is asked whenever a customer is known (a stored row or billing_customers), and a missing customer counts as none.
  assert.match(code, /const customerId = sub\?\.customerId \?\? \(await getCustomerId\(c\.env\.DB, userId\)\);/);
  assert.match(code, /live = await listActiveSubscriptions\(c\.env, customerId\);/);
  assert.match(code, /if \(!isMissingCustomer\(err\)\) throw err;/);
  assert.match(code, /if \(blocksAccountDeletion\(live\)\) return blocked;/);
  const billing = readFileSync(new URL("../src/routes/billing.ts", import.meta.url), "utf8");
  assert.match(billing, /const candidate = dbUid \?\? metadataUid;/);
  assert.match(billing, /userRowExists\(c\.env\.DB, candidate\)/);
});

test("account deletion blanks the name and email on rows the person wrote on other owners' pages, and only theirs", async () => {
  const { raw, d1: db } = d1();
  seed(raw, 1, "cus_1");
  seed(raw, 2, "cus_2");
  const row = (doc: string, kind: string, name: string | null, email: string | null, userId: number | null) =>
    raw.prepare(`INSERT INTO page_db_rows (page_id, collection, doc_id, owner_id, author, author_kind, author_name, author_email, author_user_id,
      editor, editor_kind, editor_name, editor_email, editor_user_id, data, size, created_at, updated_at)
      VALUES ('page2', 'tasks', ?, 2, 'sub', ?, ?, ?, ?, 'sub', ?, ?, ?, ?, '{}', 2, 1, 1)`).run(doc, kind, name, email, userId, kind, name, email, userId);
  row("as-aired", "aired", "U One", "u1@example.com", 1);
  row("as-email", "email", null, "U1@Example.com", null);
  row("someone-else", "email", null, "client@example.com", null);
  row("other-aired", "aired", "Two", "u2@example.com", 2);
  await deleteAccountRows(db, 1);
  const get = (doc: string) => ({ ...(raw.prepare("SELECT author_name, author_email, author_user_id, editor_name, editor_email FROM page_db_rows WHERE doc_id = ?").get(doc) as Record<string, unknown>) });
  assert.deepEqual(get("as-aired"), { author_name: null, author_email: null, author_user_id: null, editor_name: null, editor_email: null });
  assert.equal(get("as-email").author_email, null, "matched by their email, case aside");
  assert.equal(get("as-email").editor_email, null);
  assert.equal(get("someone-else").author_email, "client@example.com");
  assert.equal(get("other-aired").author_email, "u2@example.com");
  assert.equal((raw.prepare("SELECT count(*) AS n FROM page_db_rows").get() as { n: number }).n, 4, "the rows stay: they're on someone else's page");
});
