import { test } from "node:test";
import assert from "node:assert/strict";

// The dashboard's library features end to end: duplicate, pins, projects and
// "Shared with you", on the real API routes and the hosted MCP (D1 is real
// SQLite with the real migrations).
import { setup } from "./helpers/hosted-mcp.ts";
const { pruneLibraryData, sharedWith, verifiedEmails } = await import("../src/lib/library-store.ts");
const { copyTitle, duplicateContent, sharingNote } = await import("../src/routes/library.ts");
const { TIERS } = await import("../src/lib/rate-limit-tiers.ts");

const kim = { "X-Test-User": "7" };
const ana = { "X-Test-User": "8" };
const bob = { "X-Test-User": "9" };
const eve = { "X-Test-User": "10" };
const page = (t: string, body = "<h1>Hi</h1>") => `<!doctype html><html><head><title>${t}</title></head><body>${body}</body></html>`;

type S = ReturnType<typeof setup>;

async function publish(s: S, who: Record<string, string>, body: Record<string, unknown>): Promise<string> {
  const res = await s.send("POST", "/api/publish", body, who);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return String(res.body.id);
}

async function list(s: S, who: Record<string, string>): Promise<Array<Record<string, any>>> {
  const res = await s.get("/api/me/pages?limit=50", who);
  assert.equal(res.status, 200);
  return res.body.pages as Array<Record<string, any>>;
}

/** A verified (or not) sign-in email for an account. */
function email(s: S, uid: number, address: string, verified = true) {
  s.d1.raw.prepare("INSERT OR IGNORE INTO users (id, email, name, login, created_at) VALUES (?, NULL, NULL, ?, '2026-11-29T00:00:00Z')").run(uid, `u${uid}`);
  s.d1.raw
    .prepare("INSERT INTO identities (provider, subject, user_id, email, email_verified, created_at) VALUES ('workos', ?, ?, ?, ?, '2026-11-29T00:00:00Z')")
    .run(`${uid}-${address}`, uid, address, verified ? 1 : 0);
}

/** Make a page "only these people" with this list, as PATCH would (the test server has no email sending). */
function share(s: S, id: string, ownerId: number, entries: string[], at = Date.now()) {
  s.d1.raw.prepare("UPDATE pages SET access = 'people', pin = NULL WHERE id = ?").run(id);
  for (const e of entries) s.d1.raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES (?, ?, ?, ?)").run(id, e, ownerId, at);
}

// --- Duplicate ---------------------------------------------------------------------

test("duplicate: same content, 'Copy of …', same project, yours, the same PIN, no view limit", async () => {
  const s = setup();
  const id = await publish(s, kim, { html: page("Q3 report"), project: "Acme", pin: "4821", reads: 50 });
  // Things that belong to the original: views, a response, live data.
  s.d1.raw.prepare("INSERT INTO page_views (page_id, count) VALUES (?, 12)").run(id);
  s.d1.raw
    .prepare("INSERT INTO responses (id, page_id, owner_id, viewer, entry_key, data, size, created_at, updated_at, expires_at) VALUES ('r1', ?, 7, 'v', NULL, '{}', 2, 1, 1, NULL)")
    .run(id);
  s.d1.raw.prepare("INSERT INTO page_data (page_id, owner_id, data, updated_at) VALUES (?, 7, '[1]', 1)").run(id);

  const dup = await s.send("POST", `/api/pages/${id}/duplicate`, {}, kim);
  assert.equal(dup.status, 200, JSON.stringify(dup.body));
  const copy = String(dup.body.id);
  assert.notEqual(copy, id);
  assert.equal(dup.body.duplicated_from, id);
  assert.equal(dup.body.title, "Copy of Q3 report");
  assert.equal(dup.body.project, "Acme");
  assert.equal(dup.body.expiresAt, null, "permanent, like any signed-in publish");
  assert.equal(s.r2.get(`pages/${copy}/index.html`), page("Q3 report"));
  // Sharing: the PIN is kept; the view limit isn't, and the answer says so.
  assert.equal(dup.body.sharing.access, "pin");
  assert.equal(dup.body.sharing.view_limit_copied, false);
  assert.match(dup.body.sharing.message, /^Copied with the same sharing: it needs the same PIN\. The view limit wasn't copied/);
  const pinOf = (pid: string) => (s.d1.raw.prepare("SELECT pin FROM pages WHERE id = ?").get(pid) as { pin: string | null }).pin;
  assert.ok(pinOf(copy) !== null && pinOf(copy) === pinOf(id), "the same stored PIN");
  assert.notEqual(JSON.parse((await s.env.PAGES_KV.get(`page:${copy}`)) as string).pin, null, "the viewer's cached record asks for it too");

  const details = await s.get(`/api/pages/${copy}/details`, kim);
  assert.equal(details.status, 200);
  assert.equal(details.body.title, "Copy of Q3 report");
  assert.equal(details.body.project, "Acme");
  assert.equal(details.body.access, "pin");
  assert.equal(details.body.hasPin, true);
  assert.equal(details.body.reads, null);
  assert.equal(details.body.permanent, true);
  assert.equal(details.body.readCount, 0);
  assert.equal(details.body.version, 1, "a fresh history");
  const n = (sql: string) => (s.d1.raw.prepare(sql).get(copy) as { n: number }).n;
  assert.equal(n("SELECT count(*) AS n FROM responses WHERE page_id = ?"), 0);
  assert.equal(n("SELECT count(*) AS n FROM page_data WHERE page_id = ?"), 0);
  assert.equal(n("SELECT count(*) AS n FROM page_versions WHERE page_id = ?"), 1);
  assert.equal((s.d1.raw.prepare("SELECT owner_id FROM pages WHERE id = ?").get(copy) as { owner_id: number }).owner_id, 7);
  // The original is untouched.
  const orig = await s.get(`/api/pages/${id}/details`, kim);
  assert.equal(orig.body.title, "Q3 report");
  assert.equal(orig.body.hasPin, true);
});

test("duplicate keeps Markdown, a deck's notes and the people list, so a private page stays private", async () => {
  const s = setup();
  const md = "# Plan\n\nSome **bold** text.";
  const doc = await publish(s, kim, { markdown: md });
  const deckSrc = "# One\n\n???\nSay hello\n\n---\n\n# Two";
  const deck = await publish(s, kim, { markdown: deckSrc, deck: true });
  share(s, doc, 7, ["ana@client.com", "@agency.io"]);

  const d1 = await s.send("POST", `/api/pages/${doc}/duplicate`, {}, kim);
  assert.equal(d1.status, 200);
  assert.equal(d1.body.kind, "doc");
  const src1 = await s.get(`/api/pages/${d1.body.id}/source`, kim);
  assert.equal(src1.body.format, "markdown");
  assert.equal(src1.body.source, md);
  const det1 = await s.get(`/api/pages/${d1.body.id}/details`, kim);
  assert.equal(det1.body.access, "people", "still only these people");
  assert.deepEqual(det1.body.allowed, { emails: ["ana@client.com"], domains: ["agency.io"] });
  assert.equal(d1.body.sharing.access, "people");
  assert.equal(d1.body.sharing.message, "Copied with the same sharing: only the same people can open it.");
  assert.equal(JSON.parse((await s.env.PAGES_KV.get(`page:${d1.body.id}`)) as string).access, "people", "the viewer's cached record is private");
  assert.equal(d1.body.embed_url, undefined, "a private copy can't be embedded");
  // The deck was public, so its copy is public.

  const d2 = await s.send("POST", `/api/pages/${deck}/duplicate`, {}, kim);
  assert.equal(d2.status, 200);
  assert.equal(d2.body.kind, "deck");
  assert.equal(d2.body.sharing.access, "public");
  const src2 = await s.get(`/api/pages/${d2.body.id}/source`, kim);
  assert.equal(src2.body.source, deckSrc);
  assert.deepEqual(src2.body.notes, (await s.get(`/api/pages/${deck}/source`, kim)).body.notes);

  // An expiring original: the copy is permanent, and the answer says so.
  const temp = await publish(s, kim, { html: page("Temp"), ttl: 3600 });
  const d3 = await s.send("POST", `/api/pages/${temp}/duplicate`, {}, kim);
  assert.equal(d3.body.expiresAt, null);
  assert.equal(d3.body.sharing.message, "Anyone with the link can open it, like the original. The expiry wasn't copied: the copy never expires.");
  assert.match(sharingNote("people", { viewLimit: false, expiry: false }, false), /only you can open it/);

  // The helpers: what's published, and the title cap.
  assert.deepEqual(duplicateContent("<p>x</p>", null), { html: "<p>x</p>" });
  assert.equal(copyTitle(null), "Copy of Untitled page");
  assert.equal(copyTitle("x".repeat(200)).length, 200);
});

test("duplicate leaves comments behind and starts with comments off", async () => {
  const s = setup();
  const id = await publish(s, kim, { html: page("Feedback wanted") });
  const on = await s.send("PATCH", `/api/pages/${id}`, { allow_comments: true }, kim);
  assert.equal(on.status, 200, JSON.stringify(on.body));
  s.d1.raw
    .prepare("INSERT INTO comment_threads (id, page_id, owner_id, author_name, author_email, body, created_at, last_activity_at) VALUES ('cm_aaaaaaaaaaaa', ?, 7, 'Ana', 'ana@client.com', 'Nice', 1, 1)")
    .run(id);
  const dup = await s.send("POST", `/api/pages/${id}/duplicate`, {}, kim);
  assert.equal(dup.status, 200);
  const copy = String(dup.body.id);
  assert.equal((s.d1.raw.prepare("SELECT allow_comments AS v FROM pages WHERE id = ?").get(copy) as { v: number }).v, 0, "comments off on the copy");
  assert.equal((s.d1.raw.prepare("SELECT count(*) AS n FROM comment_threads WHERE page_id = ?").get(copy) as { n: number }).n, 0);
  assert.equal((s.d1.raw.prepare("SELECT allow_comments AS v FROM pages WHERE id = ?").get(id) as { v: number }).v, 1, "the original keeps them");
  assert.equal((s.d1.raw.prepare("SELECT count(*) AS n FROM comment_threads WHERE page_id = ?").get(id) as { n: number }).n, 1);
});

test("duplicate is for the signed-in owner only", async () => {
  const s = setup();
  const pub = await s.send("POST", "/api/publish", { html: page("Mine") }, kim);
  const id = String(pub.body.id);
  const token = String(pub.body.update_token);
  const other = await s.send("POST", `/api/pages/${id}/duplicate`, {}, ana);
  assert.equal(other.status, 403);
  assert.equal(other.body.error.code, "not_owner");
  const anon = await s.send("POST", `/api/pages/${id}/duplicate`, {});
  assert.equal(anon.status, 401);
  assert.equal(anon.body.error.code, "sign_in_required");
  // The update token alone isn't enough: the copy would have to belong to someone.
  const byToken = await s.send("POST", `/api/pages/${id}/duplicate`, { update_token: token }, { Authorization: `Bearer ${token}` });
  assert.equal(byToken.status, 401);
  // An anonymous page (no owner) can't be duplicated by anyone.
  const anonPage = String((await s.send("POST", "/api/publish", { html: page("Anon") })).body.id);
  assert.equal((await s.send("POST", `/api/pages/${anonPage}/duplicate`, {}, kim)).status, 403);
  assert.equal((await s.send("POST", "/api/pages/nope/duplicate", {}, kim)).status, 404);
  // Nothing was made by the refused calls.
  assert.equal((await list(s, ana)).length, 0);
  assert.equal((await list(s, kim)).length, 1);
});

test("duplicate counts against the publish limit and the plan's size limit", async () => {
  const s = setup();
  const id = await publish(s, kim, { html: page("Base") });
  // Free: 30 publishes an hour, the first one included.
  for (let i = 1; i < 30; i++) assert.equal((await s.send("POST", `/api/pages/${id}/duplicate`, {}, kim)).status, 200, `copy ${i}`);
  const over = await s.send("POST", `/api/pages/${id}/duplicate`, {}, kim);
  assert.equal(over.status, 429);
  assert.equal(over.body.error.code, "rate_limited");

  // A page past the plan's size (published on Pro, say) can't be copied on Free.
  const big = await publish(s, ana, { html: page("Big") });
  s.r2.set(`pages/${big}/index.html`, page("Big", "x".repeat(2 * 1024 * 1024 + 10)));
  const tooBig = await s.send("POST", `/api/pages/${big}/duplicate`, {}, ana);
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.body.error.code, "invalid_html");
});

test("duplicate_page on the hosted MCP: signed in only, structured output", async () => {
  const s = setup();
  const id = await publish(s, kim, { html: page("Deck draft"), project: "Talks" });
  const tool = await s.mcp(7);
  const out = await tool("duplicate_page", { id });
  assert.equal(out.isError, undefined, out.content[0]?.text);
  assert.equal(out.structuredContent?.duplicated_from, id);
  assert.equal(out.structuredContent?.title, "Copy of Deck draft");
  assert.equal(out.structuredContent?.project, "Talks");
  assert.equal(out.structuredContent?.expires_at, null);
  assert.match(out.content[0]!.text, /^Duplicated /);
  assert.equal("update_token" in (out.structuredContent ?? {}), false, "no token in the transcript");
  const anon = await s.mcp();
  const refused = await anon("duplicate_page", { id });
  assert.equal(refused.isError, true);
  const someoneElse = await (await s.mcp(8))("duplicate_page", { id });
  assert.equal(someoneElse.isError, true);
  // The tool's hints.
  const client = await s.mcpClient(7);
  const listed = (await client.listTools()).tools.find((t) => t.name === "duplicate_page")!;
  assert.equal(listed.annotations?.readOnlyHint, false);
  assert.equal(listed.annotations?.destructiveHint, false);
  assert.ok(listed.outputSchema);
});

// --- Pins -----------------------------------------------------------------------------

test("pins: per owner, only your own live pages, and gone with the page", async () => {
  const s = setup();
  const a = await publish(s, kim, { html: page("A") });
  const b = await publish(s, kim, { html: page("B") });
  const theirs = await publish(s, ana, { html: page("Theirs") });

  const pin = await s.send("PUT", `/api/me/pins/${a}`, {}, kim);
  assert.equal(pin.status, 200);
  assert.deepEqual(pin.body, { id: a, pinned: true });
  assert.equal((await s.send("PUT", `/api/me/pins/${a}`, {}, kim)).status, 200, "pinning twice is fine");
  const pinned = (await list(s, kim)).filter((p) => p.pinnedAt !== null).map((p) => p.id);
  assert.deepEqual(pinned, [a]);
  assert.equal((await list(s, kim)).find((p) => p.id === b)!.pinnedAt, null);

  // Someone else's page, a page that doesn't exist, and signed out.
  const other = await s.send("PUT", `/api/me/pins/${theirs}`, {}, kim);
  assert.equal(other.status, 404);
  assert.equal(other.body.error.code, "not_found");
  assert.equal((await s.send("PUT", "/api/me/pins/nope", {}, kim)).status, 404);
  assert.equal((await s.send("PUT", `/api/me/pins/${a}`, {})).status, 401);
  // Ana doesn't see Kim's pin, and her own page isn't pinned.
  assert.ok((await list(s, ana)).every((p) => p.pinnedAt === null));

  const unpin = await s.send("DELETE", `/api/me/pins/${a}`, {}, kim);
  assert.deepEqual(unpin.body, { id: a, pinned: false });
  assert.ok((await list(s, kim)).every((p) => p.pinnedAt === null));
  assert.equal((await s.send("DELETE", `/api/me/pins/${a}`, {}, kim)).status, 200, "unpinning twice is fine");

  // Deleting the page deletes its pin.
  await s.send("PUT", `/api/me/pins/${b}`, {}, kim);
  assert.equal((await s.send("DELETE", `/api/pages/${b}`, {}, kim)).status, 200);
  assert.equal((s.d1.raw.prepare("SELECT count(*) AS n FROM page_pins WHERE page_id = ?").get(b) as { n: number }).n, 0);

  // A pin left behind by a page that changed owner goes in housekeeping.
  await s.send("PUT", `/api/me/pins/${a}`, {}, kim);
  s.d1.raw.prepare("UPDATE pages SET owner_id = NULL WHERE id = ?").run(a);
  await pruneLibraryData(s.d1.db, Date.now());
  assert.equal((s.d1.raw.prepare("SELECT count(*) AS n FROM page_pins").get() as { n: number }).n, 0);
});

// --- Projects ---------------------------------------------------------------------------

test("move a page between projects with PATCH project, by owner or token", async () => {
  const s = setup();
  const pub = await s.send("POST", "/api/publish", { html: page("P") }, kim);
  const id = String(pub.body.id);
  const moved = await s.send("PATCH", `/api/pages/${id}`, { project: "  Client work " }, kim);
  assert.equal(moved.status, 200);
  assert.equal(moved.body.project, "Client work");
  assert.deepEqual(moved.body.changed, ["project"]);
  assert.deepEqual((await s.get("/api/me/projects", kim)).body.projects, [{ name: "Client work", count: 1 }]);
  const out = await s.send("PATCH", `/api/pages/${id}`, { project: null }, kim);
  assert.equal(out.body.project, null);
  assert.equal((await s.send("PATCH", `/api/pages/${id}`, { project: "" }, kim)).body.project, null, "empty is no project");
  const byToken = await s.send("PATCH", `/api/pages/${id}`, { project: "Via token", update_token: pub.body.update_token });
  assert.equal(byToken.body.project, "Via token");
  for (const bad of ["x".repeat(65), "line\nbreak", "__unsorted__", 5]) {
    const res = await s.send("PATCH", `/api/pages/${id}`, { project: bad }, kim);
    assert.equal(res.status, 400, String(bad));
    assert.equal(res.body.error.code, "invalid_input");
  }
  assert.equal((await s.send("PATCH", `/api/pages/${id}`, { project: "Theirs now" }, ana)).status, 403);
  // set_options takes it too.
  const tool = await s.mcp(7);
  const set = await tool("set_options", { id, project: "From the agent" });
  assert.equal(set.isError, undefined, set.content[0]?.text);
  assert.equal(set.structuredContent?.project, "From the agent");
  assert.deepEqual(set.structuredContent?.changed, ["project"]);
});

test("rename and delete a project: only your pages move, and no page is deleted", async () => {
  const s = setup();
  const a = await publish(s, kim, { html: page("A"), project: "Acme/2026" });
  const b = await publish(s, kim, { html: page("B"), project: "Acme/2026" });
  const c = await publish(s, kim, { html: page("C"), project: "Other" });
  const hers = await publish(s, ana, { html: page("Hers"), project: "Acme/2026" });
  const path = `/api/me/projects/${encodeURIComponent("Acme/2026")}`;

  const renamed = await s.send("PATCH", path, { name: "Acme 2026" }, kim);
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.deepEqual(renamed.body, { from: "Acme/2026", name: "Acme 2026", moved: 2 });
  const projectOf = async (who: Record<string, string>, id: string) => (await list(s, who)).find((p) => p.id === id)!.project;
  assert.equal(await projectOf(kim, a), "Acme 2026");
  assert.equal(await projectOf(kim, b), "Acme 2026");
  assert.equal(await projectOf(ana, hers), "Acme/2026", "someone else's project of the same name stays");
  assert.deepEqual((await s.get("/api/me/projects", ana)).body.projects, [{ name: "Acme/2026", count: 1 }]);
  const anaRow = () => s.d1.raw.prepare("SELECT project, updated_at FROM pages WHERE id = ?").get(hers) as { project: string; updated_at: number };
  const anaBefore = anaRow();

  // Onto a name in use: the two merge.
  const merged = await s.send("PATCH", `/api/me/projects/${encodeURIComponent("Acme 2026")}`, { name: "Other" }, kim);
  assert.equal(merged.body.moved, 2);
  assert.deepEqual((await s.get("/api/me/projects", kim)).body.projects, [{ name: "Other", count: 3 }]);

  // Bad names and unknown projects.
  assert.equal((await s.send("PATCH", "/api/me/projects/Other", { name: "" }, kim)).status, 400);
  assert.equal((await s.send("PATCH", "/api/me/projects/Other", {}, kim)).status, 400);
  assert.equal((await s.send("PATCH", "/api/me/projects/Other", { name: "y".repeat(65) }, kim)).status, 400);
  assert.equal((await s.send("PATCH", "/api/me/projects/Nope", { name: "X" }, kim)).status, 404);
  assert.equal((await s.send("PATCH", "/api/me/projects/Other", { name: "X" })).status, 401);
  // Ana can't rename Kim's project by its name: she has none called that.
  assert.equal((await s.send("PATCH", "/api/me/projects/Other", { name: "Mine" }, ana)).status, 404);

  // Delete: the pages stay, with no project.
  const del = await s.send("DELETE", "/api/me/projects/Other", {}, kim);
  assert.equal(del.status, 200);
  assert.deepEqual(del.body, { name: "Other", moved: 3 });
  const pages = await list(s, kim);
  assert.equal(pages.length, 3);
  assert.ok(pages.every((p) => p.project === null));
  assert.deepEqual((await s.get("/api/me/projects", kim)).body.projects, []);
  assert.equal((await s.send("DELETE", "/api/me/projects/Other", {}, kim)).status, 404);
  assert.equal(await projectOf(ana, hers), "Acme/2026");
  // Kim deleting a project Ana also has (by name) leaves Ana's untouched, row and all.
  await publish(s, kim, { html: page("K2"), project: "Acme/2026" });
  assert.equal((await s.send("DELETE", path, {}, kim)).body.moved, 1);
  assert.deepEqual(anaRow(), anaBefore, "not even updated_at moved");
  assert.deepEqual((await s.get("/api/me/projects", ana)).body.projects, [{ name: "Acme/2026", count: 1 }]);
  assert.equal(pages.find((p) => p.id === c)!.project, null);
});

// --- The list's new facts ------------------------------------------------------------------

test("the page list says each page's kind, whether it has a form, and its pin", async () => {
  const s = setup();
  const plain = await publish(s, kim, { html: page("Plain") });
  const form = await publish(s, kim, { html: page("Form", "<script>aired.collect.save({a:1})</script>") });
  const doc = await publish(s, kim, { markdown: "# Doc" });
  const deck = await publish(s, kim, { markdown: "# A\n\n---\n\n# B", deck: true });
  const pages = await list(s, kim);
  const by = (id: string) => pages.find((p) => p.id === id)!;
  assert.equal(by(plain).kind, "page");
  assert.equal(by(plain).hasForm, false);
  assert.equal(by(form).hasForm, true);
  assert.equal(by(doc).kind, "doc");
  assert.equal(by(deck).kind, "deck");
  // An update that drops the form updates the marker.
  await s.send("PUT", `/api/pages/${form}`, { html: page("Form gone") }, kim);
  assert.equal((await list(s, kim)).find((p) => p.id === form)!.hasForm, false);
  // A page from before the marker: unknown.
  s.d1.raw.prepare("DELETE FROM page_forms WHERE page_id = ?").run(plain);
  assert.equal((await list(s, kim)).find((p) => p.id === plain)!.hasForm, null);
});

// --- Shared with you -------------------------------------------------------------------------

/** Someone opened the page through the emailed code, as routes/access.ts logs it. */
function opened(s: S, id: string, ownerId: number, address: string, at = Date.now()) {
  s.d1.raw
    .prepare("INSERT INTO access_log (page_id, email, owner_id, first_at, last_at, views) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT (page_id, email) DO UPDATE SET last_at = excluded.last_at")
    .run(id, address, ownerId, at, at);
}

test("shared with you: only pages you opened with the code, at a verified email still on the list", async () => {
  const s = setup();
  await s.env.PAGES_KV.put("user:7", JSON.stringify({ login: "kim", name: "Kim Lee", email: "kim@studio.com" }));
  const toAna = await publish(s, kim, { html: page("For Ana") });
  const toAgency = await publish(s, kim, { html: page("For the agency") });
  const publicPage = await publish(s, kim, { html: page("Public") });
  share(s, toAna, 7, ["ana@client.com"], 1000);
  share(s, toAgency, 7, ["@agency.io", "someone@else.com"], 2000);
  email(s, 8, "Ana@Client.com");
  email(s, 9, "bob@agency.io");

  // On the list but never opened: nothing yet. New shares show up after the first visit.
  assert.deepEqual((await s.get("/api/me/shared", ana)).body.pages, []);
  opened(s, toAna, 7, "ana@client.com", 5000);
  const forAna = await s.get("/api/me/shared", ana);
  assert.equal(forAna.status, 200);
  assert.deepEqual(forAna.body.pages.map((p: any) => p.id), [toAna]);
  const item = forAna.body.pages[0];
  assert.equal(item.title, "For Ana");
  assert.equal(item.url, `https://aired.sh/p/${toAna}`);
  assert.deepEqual(item.owner, { name: "Kim Lee" });
  assert.equal(item.sharedAt, new Date(1000).toISOString());
  assert.equal(item.openedAt, new Date(5000).toISOString());
  assert.equal("tile" in item, false, "no screenshots");
  // Never the list, and never the owner's email.
  assert.doesNotMatch(JSON.stringify(forAna.body), /someone@else|agency\.io|ana@client|kim@studio/);

  // Through the domain, once Bob has opened it.
  assert.deepEqual((await s.get("/api/me/shared", bob)).body.pages, []);
  opened(s, toAgency, 7, "bob@agency.io");
  assert.deepEqual((await s.get("/api/me/shared", bob)).body.pages.map((p: any) => p.id), [toAgency]);
  // The owner's own pages aren't "shared with you"; a public page is nobody's; signed out is 401.
  assert.deepEqual((await s.get("/api/me/shared", kim)).body.pages, []);
  assert.ok(!JSON.stringify((await s.get("/api/me/shared", bob)).body).includes(publicPage));
  assert.equal((await s.get("/api/me/shared")).status, 401);

  // The owner's name, else their login, else "Someone".
  await s.env.PAGES_KV.put("user:7", JSON.stringify({ login: "kim", name: null, email: "kim@studio.com" }));
  assert.deepEqual((await s.get("/api/me/shared", ana)).body.pages[0].owner, { name: "kim" });
  await s.env.PAGES_KV.delete("user:7");
  assert.deepEqual((await s.get("/api/me/shared", ana)).body.pages[0].owner, { name: "Someone" });

  // There is no shared tile route any more: screenshots stay behind the page's own gate.
  assert.equal((await s.call(`/api/me/shared/${toAna}/tile`, { headers: ana })).status, 404);
});

test("shared with you: an unverified email, another address of yours, or a subdomain gets nothing", async () => {
  const s = setup();
  const id = await publish(s, kim, { html: page("Private") });
  share(s, id, 7, ["ana@client.com", "@agency.io"]);
  // Eve added Ana's address to her account without verifying it; the page was opened at it (by Ana).
  email(s, 10, "ana@client.com", false);
  opened(s, id, 7, "ana@client.com");
  assert.deepEqual((await s.get("/api/me/shared", eve)).body.pages, []);
  // A subdomain isn't the domain, even with a log row.
  email(s, 9, "bob@eu.agency.io");
  opened(s, id, 7, "bob@eu.agency.io");
  assert.deepEqual((await s.get("/api/me/shared", bob)).body.pages, []);
  // Opened at one address, on the list at none of Ana's others: the log row has to match the list itself.
  email(s, 8, "ana@personal.org");
  opened(s, id, 7, "ana@personal.org");
  assert.deepEqual((await s.get("/api/me/shared", ana)).body.pages, []);
});

test("shared with you follows the page: off the list, public, PIN, new owner, deleted or expired and it's gone", async () => {
  const s = setup();
  email(s, 8, "ana@client.com");
  const titles = ["Removed", "Public", "Pin", "New owner", "Deleted", "Expired", "Still shared"];
  const ids = await Promise.all(titles.map((t) => publish(s, kim, { html: page(t) })));
  for (const id of ids) { share(s, id, 7, ["ana@client.com"]); opened(s, id, 7, "ana@client.com"); }
  assert.equal((await s.get("/api/me/shared", ana)).body.pages.length, 7);
  const [removed, pub, pin, owner, deleted, expired, still] = ids as [string, string, string, string, string, string, string];
  // Taken off the list (the visit log stays for the owner, but no longer counts).
  s.d1.raw.prepare("DELETE FROM page_access WHERE page_id = ?").run(removed);
  s.d1.raw.prepare("INSERT INTO page_access (page_id, entry, owner_id, created_at) VALUES (?, 'other@client.com', 7, 1)").run(removed);
  // Back to public, with the list left behind.
  s.d1.raw.prepare("UPDATE pages SET access = NULL WHERE id = ?").run(pub);
  // Switched to a PIN.
  s.d1.raw.prepare("UPDATE pages SET access = NULL, pin = 'hash' WHERE id = ?").run(pin);
  // A new owner: the old owner's list and log don't vouch for it.
  s.d1.raw.prepare("UPDATE pages SET owner_id = 11 WHERE id = ?").run(owner);
  assert.equal((await s.send("DELETE", `/api/pages/${deleted}`, {}, kim)).status, 200);
  s.d1.raw.prepare("UPDATE pages SET expires_at = 1, permanent = 0 WHERE id = ?").run(expired);
  assert.deepEqual((await s.get("/api/me/shared", ana)).body.pages.map((p: any) => p.id), [still]);
  for (const id of [removed, pub, pin, owner, deleted, expired]) {
    assert.equal((await s.call(`/api/me/shared/${id}/tile`, { headers: ana })).status, 404, id);
  }
});

test("shared lookups use the email indexes, and the list has a rate limit", async () => {
  const s = setup();
  email(s, 8, "ana@client.com");
  email(s, 8, "ana@personal.org");
  email(s, 8, "old@former.com", false);
  assert.deepEqual((await verifiedEmails(s.d1.db, 8)).sort(), ["ana@client.com", "ana@personal.org"]);
  const plan = (sql: string) => JSON.stringify(s.d1.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(JSON.stringify(["ana@client.com"])));
  assert.match(plan("SELECT page_id FROM access_log WHERE email IN (SELECT value FROM json_each(?))"), /access_log_email/);
  assert.match(plan("SELECT page_id FROM page_access WHERE entry IN (SELECT value FROM json_each(?))"), /page_access_entry/);
  assert.deepEqual(await sharedWith(s.d1.db, [], 8, Date.now()), []);
  // A light limit per caller.
  assert.equal(TIERS.shared_list.limit, 120);
  const fresh = { "X-Test-User": "21" }; // a caller no other test used, so the in-memory count starts at 0
  for (let i = 0; i < 120; i++) assert.equal((await s.get("/api/me/shared", fresh)).status, 200, `call ${i + 1}`);
  const over = await s.get("/api/me/shared", fresh);
  assert.equal(over.status, 429);
});

// --- The CLI ------------------------------------------------------------------------------

test("aired set --project and --clear-project make the PATCH body's project", async () => {
  const { projectFromFlags } = await import("../../cli/src/lib/project-flags.ts");
  assert.deepEqual(projectFromFlags({ project: " Client work " }), { project: "Client work" });
  assert.deepEqual(projectFromFlags({ clearProject: true }), { project: null });
  assert.deepEqual(projectFromFlags({}), {});
  assert.ok("error" in projectFromFlags({ project: "A", clearProject: true }));
  assert.ok("error" in projectFromFlags({ project: "  " }));
  const set = (await import("node:fs")).readFileSync(new URL("../../cli/src/commands/set.ts", import.meta.url), "utf8");
  assert.match(set, /\.option\('--project <name>'/);
  assert.match(set, /\.option\('--clear-project'/);
});
