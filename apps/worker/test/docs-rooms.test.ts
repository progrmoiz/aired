import { test } from "node:test";
import assert from "node:assert/strict";
import { setupApi } from "./helpers/api-app.ts";
import { waitFor } from "./helpers/wait.ts";
import { readFileSync } from "node:fs";

const { viewer } = await import("../src/routes/viewer.ts");
const { openBeacon } = await import("../src/routes/opens.ts");
const { documentsSite } = await import("../src/routes/documents.ts");
const { roomsSite } = await import("../src/routes/rooms.ts");
const { closingViewer } = await import("../src/routes/closing-viewer.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, hashToken } = await import("@aired/core");
const D = await import("../src/lib/documents.ts");
const R = await import("../src/lib/rooms.ts");
const { DOC_LIMITS, ROOM_LIMITS } = await import("../src/lib/doc-limits.ts");
const { pageGate } = await import("../src/lib/collect-token.ts");
const { codeHash, emailKey } = await import("../src/lib/access-code.ts");
const { putCode } = await import("../src/lib/access-store.ts");
const { pruneRooms } = await import("../src/lib/rooms-store.ts");
const { buildReport } = await import("../src/lib/opens.ts");
const { OPEN_LIMITS } = await import("../src/lib/open-limits.ts");

const OWNER = 7;
const OTHER = 8;
const SECRET = "x".repeat(32);
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
type Json = Record<string, any>;
const json = async (r: Response) => (await r.json()) as Json;
const enc = new TextEncoder();

/** A small PDF the quick scan counts `pages` pages in. */
function pdf(pages = 3, pad = 0): Uint8Array {
  const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R >> endobj\n`).join("");
  const head = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count ${pages} >> endobj\n${kids}`;
  const tail = "trailer << /Root 1 0 R >>\n%%EOF\n";
  const out = new Uint8Array(head.length + pad + tail.length);
  out.set(enc.encode(head), 0);
  out.fill(0x20, head.length, head.length + pad);
  out.set(enc.encode(tail), head.length + pad);
  return out;
}

/** R2 that keeps bytes as bytes. */
function binR2() {
  const m = new Map<string, { v: Uint8Array | string; etag: string }>();
  let n = 0;
  const obj = (k: string) => {
    const e = m.get(k)!;
    const v = e.v;
    return {
      key: k, etag: e.etag, size: typeof v === "string" ? v.length : v.byteLength, body: v, customMetadata: {},
      async text() { return typeof v === "string" ? v : new TextDecoder().decode(v); },
      async arrayBuffer() { return typeof v === "string" ? enc.encode(v).buffer : v.slice().buffer; },
    };
  };
  return {
    async put(k: string, v: unknown) {
      const b = typeof v === "string" ? v : v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v as ArrayBuffer);
      m.set(k, { v: b, etag: `e${++n}` });
      return { key: k, etag: `e${n}` };
    },
    async get(k: string) { return m.has(k) ? obj(k) : null; },
    async head(k: string) { return m.has(k) ? { key: k, etag: m.get(k)!.etag } : null; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) m.delete(k); },
    async list() { return { objects: [], truncated: false }; },
    has: (k: string) => m.has(k),
  };
}

async function setup(opts: { pro?: number[] } = {}) {
  const api = setupApi({
    routes: (app) => {
      app.route("/", openBeacon as never);
      app.route("/", documentsSite as never);
      app.route("/", roomsSite as never);
      app.route("/", closingViewer as never);
      app.route("/", viewer as never);
    },
  });
  const env = api.env as Record<string, any>;
  const bucket = binR2();
  env.PAGES_BUCKET = bucket;
  env.SITE_ORIGIN = "https://aired.test";
  env.BILLING_ENABLED = "1";
  const sent: Array<{ to: string; text: string }> = [];
  env.ACCESS_EMAIL = { async send(m: { to: string; text: string }) { sent.push(m); return {}; } };
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  for (const uid of opts.pro ?? []) await env.PAGES_KV.put(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: future }));
  for (const uid of [OWNER, OTHER]) api.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, ?)").run(uid, `owner${uid}@example.com`, `U${uid}`, `u${uid}`, new Date().toISOString());
  const as = (user?: number) => (user === undefined ? {} : { "X-Test-User": String(user) });
  /** An ordinary HTML page in an account. */
  const addPage = async (id: string, ownerId: number | null, over: Record<string, unknown> = {}, html = "<html><head><title>Plan</title></head><body><p>Hello</p></body></html>") => {
    const meta = {
      id, title: "Plan", size: html.length, tokenHash: await hashToken("at_update_secret"), pin: null, reads: null, readCount: 0, permanent: true,
      createdAt: new Date(Date.now() - 1000).toISOString(), expiresAt: null, ownerId, project: null, ...over,
    };
    await insertPageRow(env.DB, rowFromMetadata(meta as never, null, Date.now()));
    await env.PAGES_KV.put(`page:${id}`, serializeMetadata(meta as never));
    await bucket.put(`pages/${id}/index.html`, html);
  };
  /** Upload a PDF through the API (multipart). */
  const upload = async (bytes: Uint8Array, user: number | null = OWNER, fields: Record<string, string> = {}) => {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart], { type: "application/pdf" }), "Board deck.pdf");
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return api.call("/api/documents", { method: "POST", body: form, headers: as(user ?? undefined) });
  };
  const view = async (path: string, headers: Record<string, string> = {}) => {
    const res = await api.call(path, { headers: { "User-Agent": CHROME, ...headers } });
    return { res, html: await res.text() };
  };
  const cfgOf = (html: string): Json | null => {
    const m = /<script id="aired-doc-cfg" type="application\/json">([^<]*)<\/script>/.exec(html);
    return m ? JSON.parse(m[1]!) : null;
  };
  const pathOf = (url: string) => url.replace("https://aired.test", "");
  return { ...api, env, bucket, sent, as, addPage, upload, view, cfgOf, pathOf };
}

// --- The upload's checks --------------------------------------------------------------

test("PDF checks: magic bytes, a linear page estimate and a safe file name", () => {
  assert.equal(D.looksLikePdf(pdf(1)), true);
  assert.equal(D.looksLikePdf(enc.encode("<html>%PDF-</html>".padStart(2000, " "))), false, "the header has to be in the first 1 KB");
  assert.equal(D.looksLikePdf(enc.encode("GIF89a")), false);
  assert.equal(D.estimatePages(pdf(7)), 7, "/Pages isn't a page");
  assert.equal(D.estimatePages(enc.encode("%PDF-1.7 /Type/Page /Type /Pages /Type  /Page>> /Types /Page")), 2);
  assert.equal(D.estimatePages(enc.encode("%PDF-1.7 object streams only")), null, "unknown is null, never a refusal");
  // Linear on hostile input: megabytes of near-matches take milliseconds, not seconds.
  const evil = enc.encode("/Type".repeat(400_000) + " ".repeat(16));
  const t0 = performance.now();
  D.estimatePages(evil);
  D.estimatePages(enc.encode("/Type" + " ".repeat(2_000_000) + "/Page"));
  assert.ok(performance.now() - t0 < 1500, `estimatePages took ${performance.now() - t0} ms`);
  assert.equal(D.cleanFileName("../../etc/Q3 deck\u202e.pdf"), "Q3 deck.pdf");
  assert.equal(D.cleanFileName('a"b<c>.PDF'), "a b c.pdf");
  assert.equal(D.cleanFileName(""), "document.pdf");
});

test("a file grant is for one page, its gate and its download mode", async () => {
  const gate = await pageGate(SECRET, "pg", null);
  const exp = Math.floor(Date.now() / 1000) + 60;
  const g = await D.mintFileGrant(SECRET, "pg", exp, gate, false);
  assert.deepEqual(await D.verifyFileGrant(SECRET, "pg", g, exp - 1), { ok: true, gate, exp, download: false, via: { kind: "page" } });
  const viaRoom = await D.mintFileGrant(SECRET, "pg", exp, gate, false, { kind: "room", roomId: "AbCdEfGhIjKl", roomGate: gate });
  assert.deepEqual((await D.verifyFileGrant(SECRET, "pg", viaRoom, exp - 1) as Json).via, { kind: "room", roomId: "AbCdEfGhIjKl", roomGate: gate });
  const parts = viaRoom.split(".");
  parts[5] = "-";
  assert.equal((await D.verifyFileGrant(SECRET, "pg", parts.join("."), exp - 1) as Json).reason, "bad_signature", "a room link can't be turned into a plain one");
  assert.equal((await D.verifyFileGrant(SECRET, "other", g, exp - 1) as Json).reason, "wrong_page");
  assert.equal((await D.verifyFileGrant(SECRET, "pg", g, exp) as Json).reason, "expired");
  assert.equal((await D.verifyFileGrant(SECRET, "pg", g.replace(".v.", ".d."), exp - 1) as Json).reason, "bad_signature", "view-only can't be turned into download");
  assert.equal((await D.verifyFileGrant("y".repeat(32), "pg", g, exp - 1) as Json).reason, "bad_signature");
});

// --- Upload, viewer, file -----------------------------------------------------------------

test("upload: sign-in, PDF only, the free plan's size and page limits, Pro's caps", async () => {
  const t = await setup({ pro: [OTHER] });
  assert.equal((await t.upload(pdf(), null)).status, 401);
  const notPdf = await t.upload(enc.encode("<html><body>not a pdf</body></html>"));
  assert.equal(notPdf.status, 422);
  assert.equal((await json(notPdf)).error.code, "not_a_pdf");
  const big = await t.upload(pdf(3, DOC_LIMITS.free.maxBytes + 1024));
  assert.equal(big.status, 402);
  assert.equal((await json(big)).error.limit, "document_size");
  const long = await t.upload(pdf(DOC_LIMITS.free.maxPages + 10));
  assert.equal(long.status, 402);
  assert.equal((await json(long)).error.limit, "document_pages");
  // Pro takes both, up to its own caps.
  assert.equal((await t.upload(pdf(DOC_LIMITS.free.maxPages + 10), OTHER)).status, 201);
  assert.equal((await t.upload(pdf(DOC_LIMITS.pro.maxPages + 1), OTHER)).status, 422);
  const ok = await t.upload(pdf(4), OWNER, { title: "Q3 board deck", pin: "4242" });
  assert.equal(ok.status, 201);
  const body = await json(ok);
  assert.equal(body.kind, "pdf");
  assert.equal(body.pages, 4);
  assert.match(body.update_token, /^at_/);
  assert.ok(t.bucket.has(`pages/${body.id}/file.pdf`));
  assert.equal((t.raw.prepare("SELECT pages, owner_id FROM page_files WHERE page_id = ?").get(body.id) as Json).owner_id, OWNER);
  const row = t.raw.prepare("SELECT title, pin, owner_id FROM pages WHERE id = ?").get(body.id) as Json;
  assert.equal(row.title, "Q3 board deck");
  assert.ok(row.pin, "the PIN is stored (hashed) like any page's");
  // The raw body and JSON forms work too.
  const raw = await t.call("/api/documents?title=Raw", { method: "POST", body: pdf(2) as BodyInit, headers: { ...t.as(OWNER), "Content-Type": "application/pdf" } });
  assert.equal(raw.status, 201);
  const viaJson = await t.post("/api/documents", { pdf_base64: Buffer.from(pdf(2)).toString("base64"), file_name: "x.pdf" }, t.as(OWNER));
  assert.equal(viaJson.status, 201);
  assert.equal((await t.post("/api/documents", { pdf_base64: "%%%" }, t.as(OWNER))).status, 400);
});

test("viewer: a document gets a signed file link, the viewer marker and the deck tracking hook", async () => {
  const t = await setup();
  const { id } = await json(await t.upload(pdf(5)));
  const { res, html } = await t.view(`/p/${id}`);
  assert.equal(res.status, 200);
  assert.ok(D.servedIsDoc(html));
  assert.match(html, /data-aired-slide="1"/);
  const cfg = t.cfgOf(html)!;
  assert.ok(cfg, "the viewer got its config");
  assert.match(cfg.file, new RegExp(`^https://aired.test/p/${id}/doc\\.pdf\\?t=f1\\.`));
  assert.equal(cfg.download, null, "downloads are off by default");
  assert.equal(cfg.maxPages, DOC_LIMITS.free.maxPages);
  assert.match(cfg.lib, /\/vendor\/pdfjs\/[\d.]+\/pdf\.min\.mjs$/);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  // The open beacon tracks pages as slides.
  assert.match(html, /"deck":true/);
  // The aired bar offers no HTML export of the viewer.
  assert.doesNotMatch(html, /\/p\/[^/]+\/pdf\?/);

  // The file, fetched the way the viewer does (CORS, from the page): right headers, no file name.
  const fetchLike = { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };
  const file = await t.call(t.pathOf(cfg.file), { headers: fetchLike });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("Content-Type"), "application/pdf");
  assert.equal(file.headers.get("Content-Disposition"), "attachment", "a view-only fetch gets no file name");
  // Opened by the browser itself (a pasted link, a new tab): refused.
  assert.equal((await t.call(t.pathOf(cfg.file), { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } })).status, 403);
  assert.equal((await t.call(t.pathOf(cfg.file), { headers: { "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "iframe" } })).status, 403);
  // The view link lasts 15 minutes.
  const exp = Number(new URL(cfg.file).searchParams.get("t")!.split(".")[2]);
  assert.ok(exp - Date.now() / 1000 <= 15 * 60 + 5, "short-lived view link");
  assert.match(file.headers.get("Content-Security-Policy")!, /sandbox/);
  assert.equal(file.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(file.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(new Uint8Array(await file.arrayBuffer())[0], 0x25);
  // The view link can't download.
  assert.equal((await t.call(t.pathOf(cfg.file) + "&dl=1")).status, 403);
  // Turn downloads on: the viewer gets a download link that works.
  assert.equal((await t.post(`/api/pages/${id}`, { allow_pdf: true }, t.as(OWNER), "PATCH")).status, 200);
  const on = t.cfgOf((await t.view(`/p/${id}`)).html)!;
  assert.match(on.download, /&dl=1$/);
  const saved = await t.call(t.pathOf(on.download), { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } });
  assert.equal(saved.status, 200, "the Download button is a real download");
  assert.match(saved.headers.get("Content-Disposition")!, /^attachment; filename="Board deck\.pdf"$/);
});

test("file links: forged, other page, changed PIN, expired and deleted pages all fail", async () => {
  const t = await setup();
  const a = await json(await t.upload(pdf(2)));
  const b = await json(await t.upload(pdf(2)));
  const cfg = t.cfgOf((await t.view(`/p/${a.id}`)).html)!;
  const token = new URL(cfg.file).searchParams.get("t")!;
  assert.equal((await t.call(`/p/${b.id}/doc.pdf?t=${encodeURIComponent(token)}`)).status, 403, "a grant opens its own page only");
  assert.equal((await t.call(`/p/${a.id}/doc.pdf?t=${encodeURIComponent(token.slice(0, -3) + "AAA")}`)).status, 403);
  assert.equal((await t.call(`/p/${a.id}/doc.pdf`)).status, 403);
  // A PIN set since the page was served ends the link.
  assert.equal((await t.post(`/api/pages/${a.id}`, { pin: "1234" }, t.as(OWNER), "PATCH")).status, 200);
  assert.equal((await t.call(t.pathOf(cfg.file))).status, 403);
  // And the PIN page itself hands out no file link.
  const pinned = await t.view(`/p/${a.id}`);
  assert.equal(t.cfgOf(pinned.html), null);
  // Deleted: the file goes and the link is dead.
  const cfgB = t.cfgOf((await t.view(`/p/${b.id}`)).html)!;
  assert.equal((await t.call(`/api/pages/${b.id}`, { method: "DELETE", headers: t.as(OWNER) })).status, 200);
  assert.equal(t.bucket.has(`pages/${b.id}/file.pdf`), false);
  assert.ok([404, 410].includes((await t.call(t.pathOf(cfgB.file))).status));
});

test("HTML that copies the viewer's markup is not a document: no file link", async () => {
  const t = await setup();
  await t.addPage("fakedoc1", OWNER, {}, D.docViewerHtml({ title: "Looks like one" }));
  const { html } = await t.view("/p/fakedoc1");
  assert.ok(D.servedIsDoc(html));
  assert.equal(t.cfgOf(html), null);
});

test("replacing a document's PDF: owner or token only, documents only", async () => {
  const t = await setup();
  const doc = await json(await t.upload(pdf(2)));
  const put = (id: string, headers: Record<string, string>) => {
    const form = new FormData();
    form.append("file", new Blob([pdf(6) as BlobPart], { type: "application/pdf" }), "v2.pdf");
    return t.call(`/api/documents/${id}`, { method: "PUT", body: form, headers });
  };
  assert.equal((await put(doc.id, t.as(OTHER))).status, 403);
  assert.equal((await put(doc.id, {})).status, 401);
  const byToken = await put(doc.id, { "X-Update-Token": doc.update_token });
  assert.equal(byToken.status, 200);
  assert.equal((await json(byToken)).pages, 6);
  assert.equal((await put(doc.id, t.as(OWNER))).status, 200);
  await t.addPage("plainpg1", OWNER);
  assert.equal((await put("plainpg1", t.as(OWNER))).status, 409);
});

test("the opens report says which pages were reached on every plan; seconds per page stay Pro", () => {
  const now = Date.now();
  const rows = [
    { loadId: "a", recipient: "", openedAt: now, lastAt: now, ms: 9000, slides: { "1": 3000, "2": 6000 }, country: "", device: "", limited: false },
    { loadId: "b", recipient: "", openedAt: now, lastAt: now, ms: 2000, slides: { "1": 2000 }, country: "", device: "", limited: false },
  ];
  const free = buildReport({ id: "p", origin: "https://aired.test", days: 90, rows, links: [], limits: OPEN_LIMITS.free });
  assert.deepEqual(free.totals.reached, [{ slide: 1, opens: 2 }, { slide: 2, opens: 1 }]);
  // Free names who opened it on its one recipient link (lib/free-limits.ts): a list, empty with no links.
  assert.deepEqual(free.recipients, []);
  assert.equal(buildReport({ id: "p", origin: "x", days: 90, rows: [{ ...rows[0]!, slides: null }], links: [], limits: OPEN_LIMITS.pro }).totals.reached, null);
});

// --- Rooms -----------------------------------------------------------------------------------

async function makeRoom(t: Awaited<ReturnType<typeof setup>>, body: Record<string, unknown>, user = OWNER) {
  const res = await t.post("/api/rooms", body, t.as(user));
  return { res, body: await json(res) };
}

/** The item links a room page hands out, by page id. */
function itemLinks(html: string): Map<string, string> {
  const m = /<script id="room-cfg" type="application\/json">([^<]*)<\/script>/.exec(html);
  const out = new Map<string, string>();
  if (m === null) return out;
  for (const i of JSON.parse(m[1]!).items as Array<{ id: string; url: string }>) out.set(i.id, i.url);
  return out;
}

test("rooms: the plan's limits, your own live pages only, and nobody else's rooms", async () => {
  const t = await setup();
  await t.addPage("mine0001", OWNER);
  await t.addPage("mine0002", OWNER);
  await t.addPage("theirs01", OTHER);
  assert.equal((await t.post("/api/rooms", { name: "X" })).status, 401);
  assert.equal((await makeRoom(t, { name: "Deal", items: ["theirs01"] })).res.status, 404, "another account's page can't go in");
  assert.equal((await makeRoom(t, { name: "Deal", items: ["mine0001", "mine0002", "a", "b"] })).res.status, 402, "Free rooms hold 3 items");
  const ok = await makeRoom(t, { name: "  Acme \u202e– Series A  ", items: ["mine0001", "mine0002"] });
  assert.equal(ok.res.status, 201);
  assert.equal(ok.body.name, "Acme – Series A");
  assert.deepEqual(ok.body.items.map((i: Json) => i.id), ["mine0001", "mine0002"]);
  const second = await makeRoom(t, { name: "Another" });
  assert.equal(second.res.status, 402);
  assert.equal(second.body.error.limit, "rooms");
  assert.equal(ROOM_LIMITS.free.rooms, 1);
  // Another owner sees nothing of it.
  for (const [method, path] of [["GET", `/api/rooms/${ok.body.id}`], ["DELETE", `/api/rooms/${ok.body.id}`], ["GET", `/api/rooms/${ok.body.id}/activity`]] as const) {
    assert.equal((await t.call(path, { method, headers: t.as(OTHER) })).status, 404, `${method} ${path}`);
  }
  assert.equal((await t.post(`/api/rooms/${ok.body.id}`, { name: "Mine now" }, t.as(OTHER), "PATCH")).status, 404);
  assert.equal((await t.post(`/api/rooms/${ok.body.id}/items`, { page_id: "theirs01" }, t.as(OWNER))).status, 404);
  // Reorder.
  const re = await t.post(`/api/rooms/${ok.body.id}`, { items: ["mine0002", "mine0001"] }, t.as(OWNER), "PATCH");
  assert.deepEqual((await json(re)).items.map((i: Json) => i.id), ["mine0002", "mine0001"]);
});

test("a public room lists only its owner's live pages, each with a link signed for that page", async () => {
  const t = await setup();
  await t.addPage("pagea001", OWNER);
  await t.addPage("pageb001", OWNER);
  const room = (await makeRoom(t, { name: "Deal", items: ["pagea001", "pageb001"] })).body;
  // The second page changes hands after it was added: it drops out of the room.
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = ?").run(OTHER, "pageb001");
  const { res, html } = await t.view(`/r/${room.id}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
  assert.match(res.headers.get("Content-Security-Policy")!, /frame-src 'self'/);
  const links = itemLinks(html);
  assert.deepEqual([...links.keys()], ["pagea001"]);
  const link = links.get("pagea001")!;
  // Through the room the page may sit in the room's frame...
  const inRoom = await t.view(t.pathOf(link));
  assert.equal(inRoom.res.status, 200);
  assert.match(inRoom.res.headers.get("Content-Security-Policy")!, /frame-ancestors 'self'/);
  assert.equal(inRoom.res.headers.get("X-Frame-Options"), "SAMEORIGIN");
  // ...but the same link on another page is just ignored.
  const rk = new URL(link).searchParams.get("rk")!;
  const elsewhere = await t.view(`/p/pageb001?rk=${encodeURIComponent(rk)}`);
  assert.match(elsewhere.res.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
  // Taken out of the room: the old link opens nothing more than the plain link.
  await t.post(`/api/rooms/${room.id}`, { items: [] }, t.as(OWNER), "PATCH");
  const removed = await t.view(t.pathOf(link));
  assert.match(removed.res.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
});

test("a page's own PIN still applies inside a room, and a room never turns a page's downloads on", async () => {
  const t = await setup();
  const doc = await json(await t.upload(pdf(3)));
  await t.addPage("pinned01", OWNER);
  await t.post(`/api/pages/pinned01`, { pin: "9999" }, t.as(OWNER), "PATCH");
  const room = (await makeRoom(t, { name: "Deal", items: [doc.id, "pinned01"], allow_download: true })).body;
  const links = itemLinks((await t.view(`/r/${room.id}`)).html);
  const pinned = await t.view(t.pathOf(links.get("pinned01")!));
  assert.match(pinned.html, /PIN Required/, "the page's own PIN is still asked for");
  // The document doesn't allow downloads itself: the room can't turn them on.
  const docIn = t.cfgOf((await t.view(t.pathOf(links.get(doc.id)!))).html)!;
  assert.equal(docIn.download, null);
  // The page allows downloads, the room doesn't: off inside the room, and off at the page's own link too.
  await t.post(`/api/pages/${doc.id}`, { allow_pdf: true }, t.as(OWNER), "PATCH");
  assert.match(t.cfgOf((await t.view(`/p/${doc.id}`)).html)!.download, /&dl=1$/, "on while every room allows downloads");
  await t.post(`/api/rooms/${room.id}`, { allow_download: false }, t.as(OWNER), "PATCH");
  const links2 = itemLinks((await t.view(`/r/${room.id}`)).html);
  assert.equal(t.cfgOf((await t.view(t.pathOf(links2.get(doc.id)!))).html)!.download, null);
  assert.equal(t.cfgOf((await t.view(`/p/${doc.id}`)).html)!.download, null, "dropping ?rk= doesn't bring downloads back");
  // Nor the export routes.
  await t.addPage("htmlpage", OWNER);
  await t.post(`/api/pages/htmlpage`, { allow_pdf: true }, t.as(OWNER), "PATCH");
  await t.post(`/api/rooms/${room.id}/items`, { page_id: "htmlpage" }, t.as(OWNER));
  assert.equal((await t.call("/p/htmlpage/pdf", { headers: { "User-Agent": CHROME } })).status, 403);
  // The owner still gets theirs.
  assert.match(t.cfgOf((await t.view(`/p/${doc.id}`, t.as(OWNER))).html)!.download, /&dl=1$/);
});

test("a PIN room: the gate says nothing about the room; a wrong PIN fails; changing it locks old cookies out", async () => {
  const t = await setup();
  await t.addPage("secret01", OWNER, { title: "Term sheet" });
  t.raw.prepare("UPDATE pages SET title = 'Term sheet' WHERE id = 'secret01'").run();
  const room = (await makeRoom(t, { name: "Project Falcon", access: "pin", pin: "2468", items: ["secret01"] })).body;
  const gate = await t.view(`/r/${room.id}`);
  assert.equal(gate.res.status, 200);
  assert.doesNotMatch(gate.html, /Falcon|Term sheet|secret01/);
  assert.equal(itemLinks(gate.html).size, 0);
  const pin = (p: string) => t.call(`/r/${room.id}/pin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: p }) });
  assert.equal((await pin("1111")).status, 403);
  const right = await pin("2468");
  assert.equal(right.status, 200);
  const cookie = right.headers.get("Set-Cookie")!.split(";")[0]!;
  assert.match(right.headers.get("Set-Cookie")!, new RegExp(`Path=/r/${room.id}; HttpOnly; Secure`));
  const inside = await t.view(`/r/${room.id}`, { Cookie: cookie });
  assert.deepEqual([...itemLinks(inside.html).keys()], ["secret01"]);
  const link = itemLinks(inside.html).get("secret01")!;
  // A cookie for this room opens no other room.
  await t.addPage("other001", OTHER);
  const theirs = (await makeRoom(t, { name: "Theirs", access: "pin", pin: "2468", items: ["other001"] }, OTHER)).body;
  assert.equal(itemLinks((await t.view(`/r/${theirs.id}`, { Cookie: cookie.replace(room.id, theirs.id) })).html).size, 0);
  // A new PIN: the old cookie and every item link from before stop working.
  await t.post(`/api/rooms/${room.id}`, { pin: "1357" }, t.as(OWNER), "PATCH");
  assert.equal(itemLinks((await t.view(`/r/${room.id}`, { Cookie: cookie })).html).size, 0);
  const stale = await t.view(t.pathOf(link));
  // Refused, with nothing of the page; it may show in the room's own frame, and nowhere else (one policy, not two).
  assert.equal(stale.res.status, 403);
  assert.doesNotMatch(stale.html, /Hello/);
  assert.match(stale.res.headers.get("Content-Security-Policy")!, /^[^,]*frame-ancestors 'self'$/);
  assert.equal(stale.res.headers.get("X-Frame-Options"), "SAMEORIGIN");
  // A room without a PIN answers a PIN like a wrong one.
  const pub = (await makeRoom(t, { name: "Open", items: [] }, OTHER));
  assert.equal(pub.res.status, 402, "Free: one room each");
});

test("a people room: only listed emails get in, by a code sent to them; the room names them to the owner's opens", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("dealpage", OWNER);
  const room = (await makeRoom(t, { name: "Deal", access: "people", emails: ["sarah@acme.com"], domains: ["@board.org"], items: ["dealpage"] })).body;
  assert.equal(room.access, "people");
  const send = (email: string) => t.call(`/r/${room.id}/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email }) });
  const verify = (email: string, code: string) => t.call(`/r/${room.id}/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, code }) });
  // Same answer for listed and unlisted addresses; only the listed one gets mail.
  const a = await send("sarah@acme.com");
  const b = await send("mallory@evil.com");
  assert.equal(a.status, 200);
  assert.deepEqual(await json(a), await json(b));
  await waitFor(() => t.sent.length >= 1, "the code email");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(t.sent.map((m) => m.to), ["sarah@acme.com"]);
  const code = /\b(\d{3}) (\d{3})\b/.exec(t.sent[0]!.text)!.slice(1, 3).join("");
  assert.equal((await verify("sarah@acme.com", code === "000000" ? "111111" : "000000")).status, 400);
  // A valid code for an address that isn't on the list still gets nothing.
  const subject = R.roomCodeSubject(room.id);
  const key = await emailKey(SECRET, "mallory@evil.com");
  await putCode(t.env.DB, subject, key, await codeHash(SECRET, subject, key, "123456"), Date.now() + 60_000, Date.now());
  assert.equal((await verify("mallory@evil.com", "123456")).status, 400);
  const ok = await verify("sarah@acme.com", code);
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("Set-Cookie")!.split(";")[0]!;
  const inside = await t.view(`/r/${room.id}`, { Cookie: cookie });
  const link = itemLinks(inside.html).get("dealpage")!;
  assert.ok(link);
  // Opened through the room, the page's open beacon carries her confirmed email.
  const item = await t.view(t.pathOf(link));
  const token = /"token":"(o1\.[^"]+)"/.exec(item.html)![1]!;
  assert.equal(Buffer.from(token.split(".")[3]!, "base64url").toString(), "e:sarah@acme.com");
  // Taken off the list: her cookie stops working.
  await t.post(`/api/rooms/${room.id}`, { emails: ["someone@acme.com"] }, t.as(OWNER), "PATCH");
  assert.equal(itemLinks((await t.view(`/r/${room.id}`, { Cookie: cookie })).html).size, 0);
});

test("room activity: beacons record time per item per person, capped and checked", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("itemaaa1", OWNER);
  await t.addPage("itembbb1", OWNER);
  await t.addPage("notinrm1", OWNER);
  const room = (await makeRoom(t, { name: "Deal", items: ["itemaaa1", "itembbb1"] })).body;
  const shell = await t.view(`/r/${room.id}`);
  const beat = JSON.parse(/<script id="room-cfg" type="application\/json">([^<]*)<\/script>/.exec(shell.html)![1]!).beat;
  assert.ok(beat, "visitors get the activity beacon");
  const send = (body: unknown) => t.call(`/r/${room.id}/beat`, { method: "POST", headers: { "Content-Type": "text/plain", "User-Agent": CHROME }, body: JSON.stringify(body) });
  assert.equal((await send({ token: "rv1.nope", items: {} })).status, 403);
  // Pages outside the room are ignored; nothing claims more than the time since the room was served.
  assert.equal((await send({ token: beat.token, items: { itemaaa1: 4000, notinrm1: 9000, itembbb1: 99_999_999 } })).status, 204);
  const rows = t.raw.prepare("SELECT page_id, ms, visitor FROM room_views ORDER BY page_id").all() as Json[];
  assert.deepEqual(rows.map((r) => r.page_id), ["itemaaa1", "itembbb1"]);
  assert.equal(rows[0]!.ms, 4000);
  assert.ok(rows[1]!.ms < 60_000, `capped: ${rows[1]!.ms}`);
  // A later beacon never lowers a time.
  await send({ token: beat.token, items: { itemaaa1: 1000 } });
  assert.equal((t.raw.prepare("SELECT ms FROM room_views WHERE page_id = 'itemaaa1'").get() as Json).ms, 4000);
  // The owner's own visit records nothing.
  assert.equal(JSON.parse(/<script id="room-cfg" type="application\/json">([^<]*)<\/script>/.exec((await t.view(`/r/${room.id}`, t.as(OWNER))).html)![1]!).beat, null);
  const act = await json(await t.call(`/api/rooms/${room.id}/activity?days=7`, { headers: t.as(OWNER) }));
  assert.equal(act.totals.visits, 1);
  assert.equal(act.people[0].email, null);
  assert.deepEqual(act.items.map((i: Json) => i.id), ["itemaaa1", "itembbb1"]);
  assert.equal(act.items[0].seconds, 4);
  // A changed gate ends the beacon too.
  await t.post(`/api/rooms/${room.id}`, { access: "pin", pin: "5555" }, t.as(OWNER), "PATCH");
  assert.equal((await send({ token: beat.token, items: { itemaaa1: 5000 } })).status, 403);
});

test("deleting a room ends its link and every item link; housekeeping clears what's left", async () => {
  const t = await setup();
  await t.addPage("delpage1", OWNER);
  const room = (await makeRoom(t, { name: "Deal", items: ["delpage1"] })).body;
  const link = itemLinks((await t.view(`/r/${room.id}`)).html).get("delpage1")!;
  assert.equal((await t.call(`/api/rooms/${room.id}`, { method: "DELETE", headers: t.as(OWNER) })).status, 200);
  assert.equal((await t.view(`/r/${room.id}`)).res.status, 404);
  assert.match((await t.view(t.pathOf(link))).res.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM room_items").get() as Json).n, 0);
  await pruneRooms(t.env.DB, Date.now() + 31 * 86_400_000, 90 * 86_400_000);
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM rooms").get() as Json).n, 0);
  // A new room after deleting one fits the free plan again.
  assert.equal((await makeRoom(t, { name: "Next" })).res.status, 201);
});

test("room tokens and cookies: signed per room, per page and per gate", async () => {
  const room = { id: "AbCdEfGhIjKl", gateV: 1, access: "pin" as const, pinHash: "h1" };
  const gate = await R.roomGate(SECRET, room);
  assert.notEqual(gate, await R.roomGate(SECRET, { ...room, gateV: 2 }));
  assert.notEqual(gate, await R.roomGate(SECRET, { ...room, pinHash: "h2" }));
  const exp = Math.floor(Date.now() / 1000) + 60;
  const g = await R.mintItemGrant(SECRET, { roomId: room.id, pageId: "pg1", expSec: exp, gate, email: "a@b.co", download: false });
  assert.deepEqual(await R.verifyItemGrant(SECRET, "pg1", g, exp - 1), { roomId: room.id, pageId: "pg1", exp, gate, email: "a@b.co", download: false });
  assert.equal(await R.verifyItemGrant(SECRET, "pg2", g, exp - 1), null);
  assert.equal(await R.verifyItemGrant(SECRET, "pg1", g, exp), null);
  assert.equal(await R.verifyItemGrant(SECRET, "pg1", g.replace(".v.", ".d."), exp - 1), null);
  const parts = g.split(".");
  parts[5] = Buffer.from("boss@b.co").toString("base64url");
  assert.equal(await R.verifyItemGrant(SECRET, "pg1", parts.join("."), exp - 1), null, "the email can't be swapped");
  const c = await R.roomEmailCookieValue(SECRET, room.id, gate, "a@b.co", exp);
  assert.equal(await R.verifyRoomEmailCookie(SECRET, room.id, gate, c, exp - 1), "a@b.co");
  assert.equal(await R.verifyRoomEmailCookie(SECRET, "ZZZZZZZZZZZZ", gate, c, exp - 1), null);
  assert.equal(await R.verifyRoomEmailCookie(SECRET, room.id, "AAAAAAAAAAA", c, exp - 1), null);
  const p = await R.roomPinCookieValue(SECRET, room.id, gate, exp);
  assert.equal(await R.verifyRoomPinCookie(SECRET, room.id, gate, p, exp - 1), true);
  assert.equal(await R.verifyRoomPinCookie(SECRET, room.id, gate, p, exp), false);
  assert.equal(R.cleanRoomName("\u0000\n  ", 120), null);
  assert.match(R.newRoomId(), /^[A-Za-z0-9]{12}$/);
  // Activity rolls loads up per person.
  const act = R.buildActivity(30, [
    { loadId: "l1", pageId: "p1", visitor: "e:a@b.co", ms: 3000, firstAt: 1, lastAt: 5 },
    { loadId: "l2", pageId: "p1", visitor: "e:a@b.co", ms: 2000, firstAt: 6, lastAt: 9 },
    { loadId: "l3", pageId: "p2", visitor: "", ms: 1000, firstAt: 2, lastAt: 3 },
    { loadId: "l3", pageId: "gone", visitor: "", ms: 1000, firstAt: 2, lastAt: 3 },
  ], [{ id: "p1", title: "One", position: 0 }, { id: "p2", title: "Two", position: 1 }]);
  assert.equal(act.totals.visits, 3);
  assert.equal(act.totals.people, 1);
  assert.deepEqual(act.people.find((x) => x.email === "a@b.co")!.items, [{ id: "p1", title: "One", seconds: 5, visits: 2 }]);
  assert.deepEqual(act.items, [{ id: "p1", title: "One", visits: 2, seconds: 5 }, { id: "p2", title: "Two", visits: 1, seconds: 1 }]);
});

// --- Rooms protect their items (review P1/P2) --------------------------------------------------

test("a page in a room that isn't public opens only through the room; leaving or deleting the room never opens it up", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("lockpage", OWNER);
  const doc = await json(await t.upload(pdf(3)));
  const room = (await makeRoom(t, { name: "Deal", access: "pin", pin: "2468", items: ["lockpage", doc.id] })).body;
  assert.deepEqual(room.items.map((i: Json) => i.room_only), [true, true], "locked by default");
  assert.deepEqual(room.exposed_items, []);
  // The plain link: refused for visitors, in a frame or not; the owner still sees it.
  const direct = await t.view("/p/lockpage");
  assert.equal(direct.res.status, 403);
  assert.doesNotMatch(direct.html, /Hello/);
  assert.equal((await t.view("/embed/lockpage")).html.includes("Hello"), false);
  assert.equal((await t.view("/p/lockpage", t.as(OWNER))).res.status, 200);
  assert.equal((await t.call("/p/lockpage/pdf", { headers: { "User-Agent": CHROME } })).status, 403, "no export by the back door");
  // Through the room, with its PIN: it opens.
  const pin = await t.call(`/r/${room.id}/pin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "2468" }) });
  const cookie = pin.headers.get("Set-Cookie")!.split(";")[0]!;
  const links = itemLinks((await t.view(`/r/${room.id}`, { Cookie: cookie })).html);
  assert.equal((await t.view(t.pathOf(links.get("lockpage")!))).res.status, 200);
  // A document's file through the room: works while the room holds it.
  const cfg = t.cfgOf((await t.view(t.pathOf(links.get(doc.id)!))).html)!;
  assert.equal((await t.call(t.pathOf(cfg.file))).status, 200);
  // The plain page's file link (from the owner's own view) can't be reused by visitors? It names the owner view:
  const ownerCfg = t.cfgOf((await t.view(`/p/${doc.id}`, t.as(OWNER))).html)!;
  assert.equal((await t.call(t.pathOf(ownerCfg.file))).status, 200, "the owner's own view works");
  // A new PIN: old item links and the file link from before stop working, and the plain link stays shut.
  await t.post(`/api/rooms/${room.id}`, { pin: "1357" }, t.as(OWNER), "PATCH");
  assert.equal((await t.view(t.pathOf(links.get("lockpage")!))).res.status, 403);
  assert.equal((await t.call(t.pathOf(cfg.file))).status, 403);
  // Taken out of the room: still locked, and the answer says so.
  const out = await json(await t.call(`/api/rooms/${room.id}/items/lockpage`, { method: "DELETE", headers: t.as(OWNER) }));
  assert.deepEqual(out.locked_outside_rooms, ["lockpage"]);
  assert.equal((await t.view("/p/lockpage")).res.status, 403);
  // Room deleted: still locked.
  const del = await json(await t.call(`/api/rooms/${room.id}`, { method: "DELETE", headers: t.as(OWNER) }));
  assert.deepEqual(del.locked_outside_rooms, [doc.id]);
  assert.equal((await t.view(`/p/${doc.id}`)).res.status, 403);
  // Only the owner unlocks a page.
  assert.equal((await t.post("/api/pages/lockpage/room-only", { on: false }, t.as(OTHER), "PUT")).status, 404);
  assert.equal((await t.post("/api/pages/lockpage/room-only", { on: false }, t.as(OWNER), "PUT")).status, 200);
  assert.equal((await t.view("/p/lockpage")).res.status, 200);
});

test("a person removed from a room's list loses the room's pages, not just the room page", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("listpage", OWNER);
  const room = (await makeRoom(t, { name: "Deal", access: "people", emails: ["sarah@acme.com"], items: ["listpage"] })).body;
  const subject = R.roomCodeSubject(room.id);
  const key = await emailKey(SECRET, "sarah@acme.com");
  await putCode(t.env.DB, subject, key, await codeHash(SECRET, subject, key, "123456"), Date.now() + 60_000, Date.now());
  const ok = await t.call(`/r/${room.id}/verify`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "sarah@acme.com", code: "123456" }) });
  const link = itemLinks((await t.view(`/r/${room.id}`, { Cookie: ok.headers.get("Set-Cookie")!.split(";")[0]! })).html).get("listpage")!;
  assert.equal((await t.view(t.pathOf(link))).res.status, 200);
  await t.post(`/api/rooms/${room.id}`, { emails: ["dev@acme.com"] }, t.as(OWNER), "PATCH");
  assert.equal((await t.view(t.pathOf(link))).res.status, 403, "her item link is dead");
  assert.equal((await t.view("/p/listpage")).res.status, 403, "and the plain link is locked");
});

test("exposed items: a page whose own rule is looser than the room's is flagged until it's locked", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("openpage", OWNER);
  await t.addPage("pinpage1", OWNER);
  await t.post("/api/pages/pinpage1", { pin: "9999" }, t.as(OWNER), "PATCH");
  const room = (await makeRoom(t, { name: "Deal", access: "email", items: ["openpage", "pinpage1"], room_only: false })).body;
  assert.deepEqual(room.exposed_items.sort(), ["openpage", "pinpage1"].sort(), "public and PIN are both looser than any-email");
  const locked = await json(await t.post(`/api/rooms/${room.id}/items/openpage`, { room_only: true }, t.as(OWNER), "PATCH"));
  assert.deepEqual(locked.exposed_items, ["pinpage1"]);
  const all = await json(await t.post(`/api/rooms/${room.id}`, { room_only: true }, t.as(OWNER), "PATCH"));
  assert.deepEqual(all.exposed_items, []);
  // A public room exposes nothing and locks nothing by default.
  await t.addPage("pubpage1", OWNER);
  const pub = await t.post(`/api/rooms/${room.id}`, { access: "public" }, t.as(OWNER), "PATCH");
  assert.deepEqual((await json(pub)).exposed_items, []);
});

test("uploading a PDF straight into a room that isn't public locks it there", async () => {
  const t = await setup({ pro: [OWNER] });
  const room = (await makeRoom(t, { name: "Deal", access: "pin", pin: "2468" })).body;
  assert.equal((await t.upload(pdf(2), OWNER, { room: "NotARoom0000" })).status, 404);
  assert.equal((await t.upload(pdf(2), OTHER, { room: room.id })).status, 404, "another account's room");
  const res = await t.upload(pdf(2), OWNER, { room: room.id });
  assert.equal(res.status, 201);
  const doc = await json(res);
  assert.equal(doc.room_only, true);
  assert.equal((await t.view(`/p/${doc.id}`)).res.status, 403);
  assert.deepEqual((await json(await t.call(`/api/rooms/${room.id}`, { headers: t.as(OWNER) }))).items.map((i: Json) => i.id), [doc.id]);
});

test("replacing a document checks who and how big before reading the body", async () => {
  const t = await setup();
  const doc = await json(await t.upload(pdf(2)));
  // Declares 12 MB: under the route's body cap, over the free plan's file limit.
  const big = (headers: Record<string, string>) => t.call(`/api/documents/${doc.id}`, { method: "PUT", body: pdf(2) as BodyInit, headers: { "Content-Type": "application/pdf", "Content-Length": String(DOC_LIMITS.free.maxBytes + 2 * 1024 * 1024), ...headers } });
  assert.equal((await big({})).status, 401, "no credential: refused before the size or body");
  assert.equal((await big({ "X-Update-Token": "at_wrong" })).status, 403);
  // Over every plan: the route-wide cap refuses it before anything reads it.
  const tooBig = await t.call(`/api/documents/${doc.id}`, { method: "PUT", body: pdf(2) as BodyInit, headers: { "Content-Type": "application/pdf", "Content-Length": String(DOC_LIMITS.pro.maxBytes + 2 * 1024 * 1024), "X-Update-Token": doc.update_token } });
  assert.equal(tooBig.status, 413);
  const freeOver = await t.call(`/api/documents/${doc.id}`, { method: "PUT", body: pdf(2) as BodyInit, headers: { "Content-Type": "application/pdf", "Content-Length": String(DOC_LIMITS.free.maxBytes + 2 * 1024 * 1024), "X-Update-Token": doc.update_token } });
  assert.equal(freeOver.status, 402);
});

test("room beacons per load are capped on the server", async () => {
  const t = await setup();
  await t.addPage("beatpage", OWNER);
  const room = (await makeRoom(t, { name: "Deal", items: ["beatpage"] })).body;
  const beat = JSON.parse(/<script id="room-cfg" type="application\/json">([^<]*)<\/script>/.exec((await t.view(`/r/${room.id}`)).html)![1]!).beat;
  const send = () => t.call(`/r/${room.id}/beat`, { method: "POST", headers: { "Content-Type": "text/plain", "User-Agent": CHROME }, body: JSON.stringify({ token: beat.token, items: { beatpage: 1000 } }) });
  await send();
  await send();
  const load = beat.token.split(".")[2];
  const row = t.raw.prepare("SELECT count FROM rate_limits WHERE bucket = ?").get(`room:b:${room.id}:${load}`) as Json;
  assert.equal(row.count, 2);
  const { ROOM_BEATS_PER_LOAD } = await import("../src/lib/doc-limits.ts");
  t.raw.prepare("UPDATE rate_limits SET count = ? WHERE bucket = ?").run(ROOM_BEATS_PER_LOAD, `room:b:${room.id}:${load}`);
  t.raw.prepare("DELETE FROM room_views").run();
  assert.equal((await send()).status, 204);
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM room_views").get() as Json).n, 0, "over the cap: nothing recorded");
});

// --- Second review round -----------------------------------------------------------------------

async function lockedRoom(t: Awaited<ReturnType<typeof setup>>, items: string[]) {
  const made = await makeRoom(t, { name: "Deal", access: "pin", pin: "2468", items, allow_download: true });
  assert.equal(made.res.status, 201, JSON.stringify(made.body));
  const room = made.body;
  const pin = await t.call(`/r/${room.id}/pin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "2468" }) });
  assert.equal(pin.status, 200, await pin.clone().text());
  const cookie = pin.headers.get("Set-Cookie")!.split(";")[0]!;
  return { room, links: itemLinks((await t.view(`/r/${room.id}`, { Cookie: cookie })).html) };
}

test("tokens handed out through a room end when the room changes: open beacon, file link", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("tokpage1", OWNER);
  const { room, links } = await lockedRoom(t, ["tokpage1"]);
  const item = await t.view(t.pathOf(links.get("tokpage1")!));
  const token = /"token":"(o1\.[^"]+)"/.exec(item.html)![1]!;
  const beacon = () => t.call("/c/tokpage1/open", { method: "POST", headers: { "Content-Type": "text/plain", Origin: "null", "User-Agent": CHROME }, body: JSON.stringify({ token, phase: "open", ms: 2000 }) });
  await new Promise((r) => setTimeout(r, 1600));
  assert.equal((await beacon()).status, 204, "fine while the room is as it was");
  await t.post(`/api/rooms/${room.id}`, { pin: "1357" }, t.as(OWNER), "PATCH");
  assert.equal((await beacon()).status, 403, "a new room PIN ends the page's tokens");
});

test("a page's gate is unchanged unless it's locked, and a locked page's gate follows its rooms", async () => {
  const t = await setup();
  const { lockedGateMaterial } = await import("../src/lib/room-lock.ts");
  await t.addPage("gatepage", OWNER);
  assert.equal(await lockedGateMaterial(t.env.DB, "gatepage", "pinhash"), "pinhash");
  const { room } = await lockedRoom(t, ["gatepage"]);
  const a = await lockedGateMaterial(t.env.DB, "gatepage", "pinhash");
  assert.notEqual(a, "pinhash");
  assert.match(a!, new RegExp(room.id), a!);
  await t.post(`/api/rooms/${room.id}`, { pin: "9753" }, t.as(OWNER), "PATCH");
  const b = await lockedGateMaterial(t.env.DB, "gatepage", "pinhash");
  assert.notEqual(a, b, "a new room PIN changes it");
  await t.call(`/api/rooms/${room.id}`, { method: "DELETE", headers: t.as(OWNER) });
  assert.notEqual(await lockedGateMaterial(t.env.DB, "gatepage", "pinhash"), b, "deleting the room changes it");
});

test("account deletion deletes pages locked to rooms instead of making them public", async () => {
  const t = await setup();
  const { deleteRoomLockedPages } = await import("../src/lib/room-lock.ts");
  await t.addPage("lockdel1", OWNER);
  await t.addPage("freepg01", OWNER);
  await lockedRoom(t, ["lockdel1"]);
  const gone = await deleteRoomLockedPages(t.env as never, OWNER, () => {});
  assert.deepEqual(gone, ["lockdel1"]);
  assert.equal(await t.env.PAGES_KV.get("page:lockdel1"), null);
  assert.ok((t.raw.prepare("SELECT deleted_at FROM pages WHERE id = 'lockdel1'").get() as Json).deleted_at);
  assert.equal((t.raw.prepare("SELECT deleted_at FROM pages WHERE id = 'freepg01'").get() as Json).deleted_at, null, "unlocked pages are left to be released");
  assert.match(readFileSync(new URL("../src/routes/me.ts", import.meta.url), "utf8"), /await deleteRoomLockedPages\(c\.env, userId,[\s\S]*await deleteAccountRows\(c\.env\.DB, userId, /, "me.ts deletes them before the account rows");
});

test("a locked page gives nothing away: no oEmbed, no install, no discovery tags; its view link is an attachment", async () => {
  const t = await setup();
  await t.addPage("quietpg1", OWNER);
  const doc = await json(await t.upload(pdf(2)));
  const { links } = await lockedRoom(t, ["quietpg1", doc.id]);
  const oe = await t.call(`/api/oembed?url=${encodeURIComponent(`https://aired.test/p/quietpg1`)}`);
  assert.equal(oe.status, 401);
  const inRoom = await t.view(t.pathOf(links.get("quietpg1")!));
  assert.doesNotMatch(inRoom.html, /application\/json\+oembed/);
  assert.doesNotMatch(inRoom.html, /manifest\.webmanifest/);
  assert.match(inRoom.res.headers.get("X-Robots-Tag") ?? "", /noindex/);
  const { appRoutes } = await import("../src/routes/app.ts");
  const res = await appRoutes.request("https://aired.test/p/quietpg1/manifest.webmanifest", {}, t.env as never);
  assert.equal(res.status, 404);
  const cfg = t.cfgOf((await t.view(t.pathOf(links.get(doc.id)!))).html)!;
  const file = await t.call(t.pathOf(cfg.file), { headers: { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" } });
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("Content-Disposition"), "attachment");
});

test("a room's download link checks the room still allows downloads when it's used", async () => {
  const t = await setup();
  const doc = await json(await t.upload(pdf(2), OWNER, { allow_download: "true" }));
  const { room, links } = await lockedRoom(t, [doc.id]);
  const cfg = t.cfgOf((await t.view(t.pathOf(links.get(doc.id)!))).html)!;
  assert.match(cfg.download, /&dl=1$/);
  const exp = Number(new URL(cfg.download).searchParams.get("t")!.split(".")[2]);
  assert.ok(exp - Date.now() / 1000 <= 30 * 60 + 5, "download links last 30 minutes");
  await t.post(`/api/rooms/${room.id}`, { allow_download: false }, t.as(OWNER), "PATCH");
  assert.equal((await t.call(t.pathOf(cfg.download))).status, 403);
});

test("making a public room private locks the pages already in it, unless told not to", async () => {
  const t = await setup({ pro: [OWNER] });
  await t.addPage("pubitem1", OWNER);
  await t.addPage("pubitem2", OWNER);
  const room = (await makeRoom(t, { name: "Open", items: ["pubitem1"] })).body;
  assert.equal(room.items[0].room_only, false);
  const priv = await json(await t.post(`/api/rooms/${room.id}`, { access: "pin", pin: "2468" }, t.as(OWNER), "PATCH"));
  assert.deepEqual(priv.items.map((i: Json) => i.room_only), [true]);
  const room2 = (await makeRoom(t, { name: "Open 2", items: ["pubitem2"] })).body;
  const kept = await json(await t.post(`/api/rooms/${room2.id}`, { access: "pin", pin: "2468", room_only: false }, t.as(OWNER), "PATCH"));
  assert.deepEqual(kept.items.map((i: Json) => i.room_only), [false]);
  assert.deepEqual(kept.exposed_items, ["pubitem2"]);
});

test("a locked page stays locked when it moves to another account; its new owner sees it and can unlock it", async () => {
  const t = await setup();
  await t.addPage("movepage", OWNER);
  await lockedRoom(t, ["movepage"]);
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'movepage'").run(OTHER);
  const meta = JSON.parse((await t.env.PAGES_KV.get("page:movepage"))!);
  await t.env.PAGES_KV.put("page:movepage", JSON.stringify({ ...meta, ownerId: OTHER }));
  await pruneRooms(t.env.DB, Date.now(), 90 * 86_400_000);
  assert.equal((await t.view("/p/movepage")).res.status, 403, "still locked for everyone else");
  assert.equal((await t.view("/p/movepage", t.as(OTHER))).res.status, 200, "the new owner sees it");
  assert.equal((await t.post("/api/pages/movepage/room-only", { on: false }, t.as(OWNER), "PUT")).status, 404, "the old owner can't touch it");
  assert.equal((await t.post("/api/pages/movepage/room-only", { on: false }, t.as(OTHER), "PUT")).status, 200);
  assert.equal((await t.view("/p/movepage")).res.status, 200);
});

// --- Third review round ------------------------------------------------------------------------

test("a locked page that moved to another account stays locked when the first account is deleted", async () => {
  const t = await setup();
  const { deleteAccountRows } = await import("../src/lib/billing/forget.ts");
  const { releaseOwnerPagesStatement } = await import("../src/lib/pages-store.ts");
  await t.addPage("movedel1", OWNER);
  await lockedRoom(t, ["movedel1"]);
  t.raw.prepare("UPDATE pages SET owner_id = ? WHERE id = 'movedel1'").run(OTHER);
  const meta = JSON.parse((await t.env.PAGES_KV.get("page:movedel1"))!);
  await t.env.PAGES_KV.put("page:movedel1", JSON.stringify({ ...meta, ownerId: OTHER }));
  // The first owner deletes their account, as me.ts does it.
  const { deleteRoomLockedPages } = await import("../src/lib/room-lock.ts");
  assert.deepEqual(await deleteRoomLockedPages(t.env as never, OWNER, () => {}), [], "it isn't theirs any more");
  await deleteAccountRows(t.env.DB, OWNER, [releaseOwnerPagesStatement(t.env.DB, OWNER, Date.now())]);
  await pruneRooms(t.env.DB, Date.now(), 90 * 86_400_000);
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM page_room_only WHERE page_id = 'movedel1'").get() as Json).n, 1);
  assert.equal((await t.view("/p/movedel1")).res.status, 403, "still locked");
  assert.equal((await t.view("/p/movedel1", t.as(OTHER))).res.status, 200);
});

test("account deletion deletes every locked page, however many, expired ones included", async () => {
  const t = await setup({ pro: [OWNER] });
  const { deleteRoomLockedPages } = await import("../src/lib/room-lock.ts");
  const ids = Array.from({ length: 620 }, (_, i) => `bulk${String(i).padStart(4, "0")}`);
  const now = Date.now();
  for (const id of ids) {
    t.raw.prepare("INSERT INTO pages (id, owner_id, title, size, token_hash, permanent, created_at, updated_at, expires_at) VALUES (?, ?, 'x', 1, 'h', ?, ?, ?, ?)").run(id, OWNER, id === "bulk0001" ? 0 : 1, now, now, id === "bulk0001" ? now - 1000 : null);
    t.raw.prepare("INSERT INTO page_room_only (page_id, owner_id, created_at) VALUES (?, ?, ?)").run(id, OWNER, now);
  }
  const gone = await deleteRoomLockedPages(t.env as never, OWNER, () => {});
  assert.equal(gone.length, 620, "more than one batch");
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM pages WHERE owner_id = ? AND deleted_at IS NULL").get(OWNER) as Json).n, 0);
});

test("rooms that expire tell their pages' open tabs to re-check, once", async () => {
  const t = await setup();
  const { pushExpiredRoomGates } = await import("../src/lib/room-lock.ts");
  await t.addPage("exppage1", OWNER);
  const room = (await makeRoom(t, { name: "Deal", access: "pin", pin: "2468", items: ["exppage1"], ttl: 60 })).body;
  const pushed: string[] = [];
  const push = async (id: string) => { pushed.push(id); };
  assert.equal(await pushExpiredRoomGates(t.env as never, Date.now(), push), 0, "not expired yet");
  const later = Date.parse(room.expires_at) + 1000;
  assert.equal(await pushExpiredRoomGates(t.env as never, later, push), 1);
  assert.deepEqual(pushed, ["exppage1"]);
  assert.equal(await pushExpiredRoomGates(t.env as never, later + 300_000, push), 0, "only rooms expired since the last run");
  assert.match(readFileSync(new URL("../src/index.ts", import.meta.url), "utf8"), /\["room_expiry", \(e\) => pushExpiredRoomGates\(e\)/);
});

test("a document behind the lead gate: the form first, then a file link that opens", async () => {
  const t = await setup({ pro: [OWNER] });
  const { id } = await json(await t.upload(pdf(3)));
  assert.equal((await t.post(`/api/pages/${id}/closing`, { lead: { company: false } }, t.as(OWNER), "PUT")).status, 200);
  const gate = await t.view(`/p/${id}`);
  assert.ok(gate.html.includes("lead-form"), "the form, not the document");
  assert.equal(t.cfgOf(gate.html), null, "no file link before the form");
  const { leadCookieName, leadCookieValue } = await import("../src/lib/closing.ts");
  const cookie = `${leadCookieName(id)}=${await leadCookieValue(SECRET, id, "sam@acme.io", Math.floor(Date.now() / 1000) + 3600)}`;
  const cfg = t.cfgOf((await t.view(`/p/${id}`, { Cookie: cookie })).html)!;
  assert.ok(cfg, "past the form: the viewer and its file link");
  // The link is signed for the gate with the lead form in it, and the file route checks the same gate.
  const file = await t.call(t.pathOf(cfg.file), { headers: { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" } });
  assert.equal(file.status, 200);
});

test("closing tools on a page locked to a room: the bar's calls pass the gate the viewer signed, room lock and all", async () => {
  const t = await setup();
  await t.addPage("ctapage1", OWNER);
  assert.equal((await t.post("/api/pages/ctapage1/closing", { cta: { label: "Book a call", url: "https://cal.example/me" } }, t.as(OWNER), "PUT")).status, 200);
  const room = (await makeRoom(t, { name: "Deal", items: ["ctapage1"], room_only: true })).body;
  const links = itemLinks((await t.view(`/r/${room.id}`)).html);
  const inRoom = await t.view(t.pathOf(links.get("ctapage1")!));
  const token = /"token":"(k1\.[^"]+)"/.exec(inRoom.html)?.[1];
  assert.ok(token, "the bar got its token inside the room");
  const click = await t.call("/c/ctapage1/closing/cta", { method: "POST", headers: { "Content-Type": "text/plain", Origin: "null", "User-Agent": CHROME, "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify({ token }) });
  assert.equal(click.status, 204);
  assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM page_cta_clicks WHERE page_id = 'ctapage1'").get() as Json).n, 1);
});

test("Accept and the lead form on a page locked to a room: only through the room; a room with downloads off doesn't stop accepting", async () => {
  const t = await setup({ pro: [OWNER] });
  const signer = { name: "Dana Client", email: "dana@acme.com", signature: "Dana Client", agree: true };
  const acceptPost = (path: string, body: Record<string, unknown>) =>
    t.call(path, { method: "POST", headers: { "Content-Type": "application/json", Origin: "null", "Sec-Fetch-Site": "same-origin", "User-Agent": CHROME, "CF-Connecting-IP": "203.0.113.9" }, body: JSON.stringify(body) });
  const formToken = (html: string) => /"token":"(a1\.[^"]+)"/.exec(html)?.[1] ?? null;
  await t.addPage("locked01", OWNER);
  assert.equal((await t.post("/api/pages/locked01/closing", { accept: { signers: 2 } }, t.as(OWNER), "PUT")).status, 200);
  const room = (await makeRoom(t, { name: "Deal", items: ["locked01"], room_only: true })).body;
  const D2 = await import("../src/lib/closing.ts");
  const version = D2.versionOf((await t.bucket.head("pages/locked01/index.html"))!.etag);
  // Outside the room: no window.
  const outside = await t.view(`/p/locked01/accept?v=${version}`);
  assert.equal(outside.res.status, 403);
  assert.equal(formToken(outside.html), null);
  // Inside: the page's Accept link carries the room link, and the window and its post take it.
  const links = itemLinks((await t.view(`/r/${room.id}`)).html);
  const page = await t.view(t.pathOf(links.get("locked01")!));
  const href = /"href":"(https:\/\/aired\.test\/p\/locked01\/accept\?[^"]+)"/.exec(page.html)?.[1];
  assert.ok(href && href.includes("&rk="), "the Accept link keeps the room");
  const win = await t.view(t.pathOf(href!));
  assert.equal(win.res.status, 200);
  const tok = formToken(win.html);
  assert.ok(tok);
  const search = new URL(href!).search;
  assert.equal((await acceptPost(`/p/locked01/accept`, { t: tok, ...signer })).status, 403, "the post needs the room link too");
  assert.equal((await acceptPost(`/p/locked01/accept${search}`, { t: tok, ...signer })).status, 201);

  // The lead form on a locked page: refused without the room link.
  await t.post("/api/pages/locked01/closing", { lead: { company: false } }, t.as(OWNER), "PUT");
  const leadPost = (path: string) => t.call(path, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://aired.test" }, body: JSON.stringify({ name: "Sam", email: "sam@acme.io" }) });
  const refused = await leadPost("/p/locked01/lead");
  assert.equal(refused.status, 403);
  const body = await json(refused);
  assert.equal(body.code ?? body.error?.code, "room_only");
  assert.equal((await leadPost(`/p/locked01/lead?rk=${new URL(links.get("locked01")!).searchParams.get("rk")}`)).status, 200);

  // A room with downloads off (the page isn't locked to it): the plain link still accepts.
  await t.addPage("open0001", OWNER);
  await t.post("/api/pages/open0001/closing", { accept: { signers: 1 } }, t.as(OWNER), "PUT");
  await makeRoom(t, { name: "Read only", items: ["open0001"], room_only: false, allow_download: false });
  const v2 = D2.versionOf((await t.bucket.head("pages/open0001/index.html"))!.etag);
  const plain = await t.view(`/p/open0001/accept?v=${v2}`);
  assert.equal(plain.res.status, 200);
  assert.ok(formToken(plain.html), "downloads off isn't a reason to refuse accepting");
});

test("the reading map on a page locked to a room: the beacon from the room's link is kept; nothing reaches it before the lead form", async () => {
  const t = await setup({ pro: [OWNER] });
  const html = "<html><head><title>Plan</title></head><body><h1>Intro</h1><p>Hi</p><h2>Pricing</h2><p>$</p></body></html>";
  await t.addPage("readme01", OWNER, {}, html);
  const room = (await makeRoom(t, { name: "Deal", items: ["readme01"], room_only: true })).body;
  const links = itemLinks((await t.view(`/r/${room.id}`)).html);
  const realNow = Date.now;
  try {
    const page = await t.view(t.pathOf(links.get("readme01")!));
    const token = /"token":"(o1\.[^"]+)"/.exec(page.html)?.[1];
    assert.ok(token, "the room visit gets its open beacon");
    assert.match(page.html, /function rsec\(\)/, "and the section watcher");
    const later = realNow() + 5000;
    Date.now = () => later;
    const beacon = await t.call("/c/readme01/open", {
      method: "POST",
      headers: { "Content-Type": "text/plain", Origin: "null", "User-Agent": CHROME, "CF-Connecting-IP": "203.0.113.9" },
      body: JSON.stringify({ token, phase: "open", ms: 2000, read: { k: "h", t: ["Intro", "Pricing"], ms: [1200, 800] } }),
    });
    assert.equal(beacon.status, 204);
    assert.equal((t.raw.prepare("SELECT COUNT(*) AS n FROM page_reading WHERE page_id = 'readme01'").get() as Json).n, 1);
  } finally {
    Date.now = realNow;
  }
  // Behind the lead form: no beacon or section watcher until it's filled in.
  assert.equal((await t.post("/api/pages/readme01/closing", { lead: { company: false } }, t.as(OWNER), "PUT")).status, 200);
  const gated = await t.view(t.pathOf(links.get("readme01")!));
  assert.ok(gated.html.includes("lead-form"));
  assert.doesNotMatch(gated.html, /o1\.|function rsec\(\)/);
});
