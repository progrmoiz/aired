import { setupApi } from "./helpers/api-app.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { resetRateLimitsForTests } = await import("../src/middleware/rate-limit.ts");
const V = await import("../src/lib/ds-versions.ts");
const { searchIndex } = await import("../src/lib/design-book-people.ts");
const { createAiredMcpServer } = await import("../src/routes/mcp.ts");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

/**
 * The design system slices working together, through the real routes on
 * real SQLite: files and live components in a team's systems and in
 * systems shared with people (who can change them, who can only read,
 * who made each version), "kept in code" for file and component writes,
 * history that keeps and restores files and components, the book's
 * version view, the orphan sweep, and cleanup when a team goes.
 */

const OWNER = 1, ADMIN = 2, MEMBER = 3, VIEWER = 4, STRANGER = 6, FRIEND = 8, EDITOR = 9;
type Json = Record<string, any>;

const email = (id: number) => `u${id}@acme.com`;
const as = (id: number, extra: Record<string, string> = {}) => ({ "X-Test-User": String(id), "X-Test-Via": "cli", "X-Test-Email": email(id), ...extra });
const inWs = (id: number, ws: string) => as(id, { "X-Aired-Workspace": ws });

/** An R2 that keeps bytes, lists by prefix and knows when each object was written. */
function binaryR2() {
  const m = new Map<string, { v: Uint8Array; type?: string; uploaded: Date }>();
  const bucket = {
    async put(k: string, v: unknown, opts?: { httpMetadata?: { contentType?: string } }) {
      const stored = typeof v === "string" ? new TextEncoder().encode(v) : v instanceof Uint8Array ? new Uint8Array(v) : new Uint8Array(v as ArrayBuffer);
      m.set(k, { v: stored, type: opts?.httpMetadata?.contentType, uploaded: new Date() });
      return { key: k, etag: "e" };
    },
    async get(k: string) {
      const o = m.get(k);
      if (o === undefined) return null;
      return { etag: "e1", customMetadata: {}, httpMetadata: { contentType: o.type }, body: new Blob([o.v]).stream(), text: async () => new TextDecoder().decode(o.v), arrayBuffer: async () => o.v.slice().buffer };
    },
    async head(k: string) { return m.has(k) ? { key: k, etag: "e1" } : null; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) m.delete(k); },
    async list(opts: { prefix?: string; limit?: number } = {}) {
      const objects = [...m.entries()].filter(([k]) => k.startsWith(opts.prefix ?? "")).slice(0, opts.limit ?? 1000).map(([key, o]) => ({ key, uploaded: o.uploaded, size: o.v.length }));
      return { objects, truncated: false };
    },
  };
  return { bucket, m };
}

function setup() {
  resetRateLimitsForTests();
  const s = setupApi();
  const r2 = binaryR2();
  Object.assign(s.env, { SITE_ORIGIN: "https://aired.sh", EMAIL_MODE: "log", TEAM_PLAN_ENABLED: "1", PAGES_BUCKET: r2.bucket });
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    s.raw.prepare("INSERT INTO users (id, email, name, login, created_at) VALUES (?, ?, ?, ?, '2026-12-01')").run(id, email(id), `User ${id}`, `u${id}`);
    void s.env.PAGES_KV.put(`user:${id}`, JSON.stringify({ login: `u${id}`, email: email(id), name: `User ${id}`, createdAt: "2026-12-01T00:00:00Z" }));
  }
  const req = async (headers: Record<string, string> | undefined, method: string, path: string, body?: unknown) => {
    const init: RequestInit = { method, headers: { ...(headers ?? {}) } };
    if (body instanceof Uint8Array) { init.body = body; (init.headers as Record<string, string>)["Content-Type"] = "application/octet-stream"; }
    else if (body !== undefined) { init.body = JSON.stringify(body); (init.headers as Record<string, string>)["Content-Type"] = "application/json"; }
    const res = await s.call(path, init);
    const type = res.headers.get("Content-Type") ?? "";
    return { status: res.status, headers: res.headers, body: (type.includes("json") ? await res.json() : type.startsWith("text/") ? await res.text() : new Uint8Array(await res.arrayBuffer())) as any };
  };
  return { ...s, r2, req };
}
type S = ReturnType<typeof setup>;

async function team(s: S): Promise<{ ws: string; id: number }> {
  const res = await s.post("/api/workspaces", { name: "Acme" }, as(OWNER));
  assert.equal(res.status, 201, await res.clone().text());
  const ws = ((await res.json()) as Json).id as string;
  for (const [user, role] of [[ADMIN, "admin"], [MEMBER, "member"], [VIEWER, "viewer"]] as const) {
    const inv = await s.post(`/api/workspaces/${ws}/invites`, { role }, as(OWNER));
    const token = new URL(((await inv.json()) as Json).url).hash.replace("#join=", "");
    const acc = await s.post("/api/workspaces/invites/accept", { token }, as(user));
    assert.equal(acc.status, 200, await acc.clone().text());
  }
  return { ws, id: Number(ws.slice(3)) };
}

const PNG = (n = 1) => {
  const b = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, n, 0, 0, 0, n, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
  return b;
};
const BUNDLE = "(function(){var R=window.React;function Button(p){return R.createElement('button',null,p.children)}window.Acme={Button:Button};})();";
const PREVIEW = "<!doctype html><html><body><div id=root></div><script>ReactDOM.createRoot(root).render(React.createElement(Acme.Button,null,'Go'))</script></body></html>";

/** A personal system shared with an editor and a viewer by email, opened by its ds_ reference. */
async function shared(s: S) {
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Halden", slug: "halden" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.system.id as string;
  assert.equal((await s.req(as(OWNER), "POST", "/api/design-systems/halden/people", { emails: [email(EDITOR)], role: "editor", notify: false })).status, 200);
  assert.equal((await s.req(as(OWNER), "POST", "/api/design-systems/halden/people", { emails: [email(FRIEND)], role: "viewer", notify: false })).status, 200);
  return { id, ref: `ds_${id}` };
}

// --- People and teams ---------------------------------------------------------------------

test("an invited editor uploads files, sets components and restores versions by the ds_ reference; a viewer only reads; the stamp names the editor", async () => {
  const s = setup();
  const { id, ref } = await shared(s);
  const base = `/api/design-systems/${ref}`;
  // The editor: a file, the bundle and a component, each a version stamped with who did it.
  const up = await s.req(as(EDITOR), "PUT", `${base}/files/assets/Logos/mark.png`, PNG());
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal((await s.req(as(EDITOR), "PUT", `${base}/components/bundle`, { namespace: "Acme", js: BUNDLE })).status, 200);
  assert.equal((await s.req(as(EDITOR), "PUT", `${base}/components/Button`, { preview_html: PREVIEW, readme: "# Button\n\nThe main action." })).status, 201);
  const list = await s.req(as(OWNER), "GET", "/api/design-systems/halden/versions");
  assert.equal(list.status, 200);
  const [newest, , filesV] = list.body.versions as Json[];
  assert.equal(newest.by, email(EDITOR), "the stamp names the person, not the owner");
  assert.equal(newest.summary, "1 live component added");
  assert.equal(filesV.summary, "1 file added");
  const sys = (await s.req(as(OWNER), "GET", "/api/design-systems/halden")).body.system;
  assert.equal(sys.last_change.by, email(EDITOR));
  // The editor restores the version before the component: the component goes, the file stays.
  const before = newest.n - 1;
  const restored = await s.req(as(EDITOR), "POST", `${base}/versions/${before}/restore`);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal((await s.req(as(OWNER), "GET", "/api/design-systems/halden/components")).body.components.length, 0);
  assert.equal((await s.req(as(OWNER), "GET", "/api/design-systems/halden/files")).body.files.length, 1);

  // The viewer: reads files, components and history (without who), changes nothing.
  assert.equal((await s.req(as(FRIEND), "GET", `${base}/files`)).status, 200);
  assert.equal((await s.req(as(FRIEND), "GET", `${base}/components`)).status, 200);
  const seen = await s.req(as(FRIEND), "GET", `${base}/versions`);
  assert.equal(seen.status, 200);
  assert.ok((seen.body.versions as Json[]).every((v) => v.by === null), "viewers don't see who");
  for (const [m, p, body] of [
    ["PUT", `${base}/files/assets/Logos/x.png`, PNG()],
    ["DELETE", `${base}/files/assets/Logos/mark.png`],
    ["PATCH", `${base}/asset-groups`, { groups: [] }],
    ["PUT", `${base}/components/bundle`, { js: BUNDLE }],
    ["PUT", `${base}/components/Card`, { readme: "x" }],
    ["POST", `${base}/components/key`],
    ["POST", `${base}/versions/1/restore`],
  ] as const) {
    assert.equal((await s.req(as(FRIEND), m, p, body)).status, 403, `${m} ${p}`);
  }
  // A stranger: nothing at all, by any route.
  for (const p of [`${base}/files`, `${base}/components`, `${base}/versions`]) assert.equal((await s.req(as(STRANGER), "GET", p)).status, 404, p);
  assert.equal((await s.req(as(STRANGER), "GET", `/ds/${id}/files/assets/Logos/mark.png`)).status, 404);
  // Where it's edited (here or in code) is the owner's choice, not an editor's.
  assert.equal((await s.req(as(EDITOR), "PATCH", base, { editing: "code" })).status, 403);
  // Taking the editor off ends their access at once.
  await s.req(as(OWNER), "DELETE", "/api/design-systems/halden/people", { email: email(EDITOR) });
  assert.equal((await s.req(as(EDITOR), "PUT", `${base}/files/assets/Logos/y.png`, PNG())).status, 404);
});

test("a team's files, components and history: Members change them, Viewers read them, and they go when the team does", async () => {
  const s = setup();
  const { ws } = await team(s);
  const made = await s.req(inWs(OWNER, ws), "POST", "/api/design-systems", { name: "Team", slug: "team" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const sysId = made.body.system.id as string;
  assert.equal((await s.req(inWs(MEMBER, ws), "PUT", "/api/design-systems/team/files/assets/Logos/a.png", PNG())).status, 201);
  assert.equal((await s.req(inWs(MEMBER, ws), "PUT", "/api/design-systems/team/components/bundle", { namespace: "Acme", js: BUNDLE })).status, 200);
  assert.equal((await s.req(inWs(VIEWER, ws), "PUT", "/api/design-systems/team/files/assets/Logos/b.png", PNG())).status, 403);
  assert.equal((await s.req(inWs(VIEWER, ws), "GET", "/api/design-systems/team/files")).status, 200);
  // The person's own space doesn't see the team's system.
  assert.equal((await s.req(as(MEMBER), "GET", "/api/design-systems/team/files")).status, 404);
  // Rows carry the team, not a person.
  const fileRow = s.raw.prepare("SELECT owner_id, workspace_id FROM design_system_files WHERE system_id = ?").get(sysId) as Json;
  assert.deepEqual({ ...fileRow }, { owner_id: null, workspace_id: ws.slice(3) });
  const vRow = s.raw.prepare("SELECT owner_id, workspace_id FROM design_system_versions WHERE system_id = ? AND current = 1").get(sysId) as Json;
  assert.deepEqual({ ...vRow }, { owner_id: null, workspace_id: ws.slice(3) });
  const versions = await s.req(inWs(ADMIN, ws), "GET", "/api/design-systems/team/versions");
  assert.equal(versions.body.versions[0].by, email(MEMBER));
  // Hourly housekeeping keeps the team's history (its systems aren't "gone").
  const pruned = await V.pruneSystemVersions(s.env as never, Date.now());
  assert.equal(pruned.gone, 0);

  // The team goes: its systems, files, components, history and their bytes go too.
  const del = await s.req({ ...as(OWNER), "X-Aired-Request": "1" }, "DELETE", `/api/workspaces/${ws}`);
  assert.ok(del.status === 200, JSON.stringify(del.body));
  for (const t of ["brand_kits", "design_system_files", "design_system_bundles", "design_system_versions"]) {
    const col = t === "brand_kits" ? "id" : "system_id";
    assert.equal((s.raw.prepare(`SELECT count(*) AS n FROM ${t} WHERE ${col} = ?`).get(sysId) as Json).n, 0, t);
  }
  assert.equal([...s.r2.m.keys()].filter((k) => k.includes(sysId)).length, 0, "no bytes left");
});

// --- Kept in code -------------------------------------------------------------------------

test("a system kept in code refuses file and component writes unless sync is sent", async () => {
  const s = setup();
  await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Code", slug: "code" });
  assert.equal((await s.req(as(OWNER), "PATCH", "/api/design-systems/code", { editing: "code" })).status, 200);
  const refused = [
    await s.req(as(OWNER), "PUT", "/api/design-systems/code/files/assets/Logos/a.png", PNG()),
    await s.req(as(OWNER), "PUT", "/api/design-systems/code/components/bundle", { namespace: "Acme", js: BUNDLE }),
    await s.req(as(OWNER), "PUT", "/api/design-systems/code/components/Button", { readme: "x" }),
    await s.req(as(OWNER), "PATCH", "/api/design-systems/code/sections", { order: [] }),
  ];
  for (const r of refused) {
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "kept_in_code");
  }
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/code/files/assets/Logos/a.png?sync=1", PNG())).status, 201);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/code/components/bundle", { namespace: "Acme", js: BUNDLE, sync: true })).status, 200);
  assert.equal((await s.req(as(OWNER), "DELETE", "/api/design-systems/code/files/assets/Logos/a.png")).status, 409);
});

// --- History ------------------------------------------------------------------------------

test("restore brings back the files' own bytes and the components; the book's version view shows that version's files", async () => {
  const s = setup();
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme", slug: "acme" });
  const id = made.body.system.id as string;
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/files/assets/Logos/mark.png", PNG(1))).status, 201);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/components/bundle", { namespace: "Acme", js: BUNDLE })).status, 200);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/components/Button", { preview_html: PREVIEW, readme: "# Button" })).status, 201);
  const keep = (await s.req(as(OWNER), "GET", "/api/design-systems/acme/versions")).body.current as number;
  // Then the logo is replaced, a file added, and the component removed.
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/files/assets/Logos/mark.png", PNG(2))).status, 200);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/files/assets/Logos/new.png", PNG(3))).status, 201);
  assert.equal((await s.req(as(OWNER), "DELETE", "/api/design-systems/acme/components/Button")).status, 200);

  // The version view: that version's mark.png bytes, by ?version=; not for a link visitor.
  const page = await s.req(as(OWNER), "GET", `/ds/${id}?v=${keep}`);
  assert.equal(page.status, 200);
  assert.match(page.body, new RegExp(`/ds/${id}/files/assets/Logos/mark\\.png\\?v=[0-9a-f]{16}&amp;version=${keep}`));
  assert.ok(!page.body.includes("new.png"), "files added later aren't in the version view");
  assert.match(page.body, /Button/, "that version's components are listed");
  assert.ok(!page.body.includes('data-live sandbox="allow-scripts"'), "no live previews of today's bundle on a version view");
  const old = await s.req(as(OWNER), "GET", `/ds/${id}/files/assets/Logos/mark.png?version=${keep}`);
  assert.equal(old.status, 200);
  assert.deepEqual([...old.body], [...PNG(1)]);
  const shareUrl = (await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "link" })).body.system.share_url as string;
  const token = shareUrl.split("/").pop()!;
  assert.equal((await s.req(undefined, "GET", `/ds/${token}/files/assets/Logos/mark.png?version=${keep}`)).status, 404);
  assert.equal((await s.req(undefined, "GET", `/ds/${token}?v=${keep}`)).status, 404);

  // Restore: the old bytes are live again, the later file is gone, the component is back.
  const r = await s.req(as(OWNER), "POST", `/api/design-systems/acme/versions/${keep}/restore`, { message: "Back" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.notes, []);
  const files = (await s.req(as(OWNER), "GET", "/api/design-systems/acme/files")).body.files as Json[];
  assert.deepEqual(files.map((f) => f.path), ["assets/Logos/mark.png"]);
  const live = await s.req(as(OWNER), "GET", `/ds/${id}/files/assets/Logos/mark.png`);
  assert.deepEqual([...live.body], [...PNG(1)]);
  const comps = (await s.req(as(OWNER), "GET", "/api/design-systems/acme/components")).body;
  assert.deepEqual(comps.components.map((c: Json) => c.name), ["Button"]);
  assert.equal(comps.components[0].has_preview, true);

  // Pruning every earlier version, then sweeping: only the bytes the live system uses are left.
  await V.trimSystemVersions(s.env as never, { kind: "user", id: OWNER }, id, 0);
  for (const o of s.r2.m.values()) o.uploaded = new Date(Date.now() - 7 * 3_600_000);
  await V.sweepOrphanKeys(s.env as never, Date.now());
  const fileKeys = [...s.r2.m.keys()].filter((k) => k.startsWith(`ds/${id}/`));
  assert.equal(fileKeys.length, 1);
  const compKeys = [...s.r2.m.keys()].filter((k) => k.startsWith(`design/${id}/components/`));
  assert.equal(compKeys.length, 2, "bundle.js and the preview");
});

test("the sweep deletes only old bytes that no row and no version lists", async () => {
  const s = setup();
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme", slug: "acme" });
  const id = made.body.system.id as string;
  await s.req(as(OWNER), "PUT", "/api/design-systems/acme/files/assets/Logos/a.png", PNG());
  const old = new Date(Date.now() - 7 * 3_600_000);
  await s.r2.bucket.put(`ds/${id}/asset/orphan.png`, PNG());
  await s.r2.bucket.put(`ds/${id}/asset/fresh.png`, PNG());
  await s.r2.bucket.put(`design/${id}/components/${"a".repeat(64)}.js`, "x");
  for (const [k, o] of s.r2.m) if (!k.endsWith("fresh.png")) o.uploaded = old;
  const n = await V.sweepOrphanKeys(s.env as never, Date.now());
  assert.equal(n, 2);
  assert.ok(!s.r2.m.has(`ds/${id}/asset/orphan.png`));
  assert.ok(s.r2.m.has(`ds/${id}/asset/fresh.png`), "too new to judge");
  assert.equal([...s.r2.m.keys()].filter((k) => k.startsWith(`ds/${id}/`)).length, 2, "the live file and the fresh one");
});

test("making a system private gives its components a new link; the dashboard's rotate does too", async () => {
  const s = setup();
  await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme", slug: "acme" });
  const first = (await s.req(as(OWNER), "PUT", "/api/design-systems/acme/components/bundle", { namespace: "Acme", js: BUNDLE })).body.loader.js as string;
  assert.equal((await s.req(undefined, "GET", new URL(first).pathname)).status, 200);
  const rotated = await s.req(as(OWNER), "POST", "/api/design-systems/acme/components/key");
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.body.loader.js, first);
  assert.equal((await s.req(undefined, "GET", new URL(first).pathname)).status, 404, "the old link stops at once");
  await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "link" });
  await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { share: "private" });
  const after = (await s.req(as(OWNER), "GET", "/api/design-systems/acme/components")).body.loader.js as string;
  assert.notEqual(after, rotated.body.loader.js);
});

// --- The book -----------------------------------------------------------------------------

test("the book's search covers every token family, extra sections, assets and live components", () => {
  const items = searchIndex({
    tokens: {
      colors: [{ name: "brand-500", value: { light: "#123456" } }],
      type: [{ name: "display", family: "Inter", size: "3rem", weight: 700 }],
      families: [{ key: "sans", stack: "Inter, system-ui" }],
      spacing: [{ name: "space-4", value: { light: 16, dark: 18 } }],
      radii: [{ name: "radius-md", value: 8 }],
      shadows: [{ name: "shadow-sm", value: "0 1px 2px #0002" }],
      extras: [{ key: "opacity", tokens: [{ name: "opacity-50", value: 0.5 }] }],
    },
    components: [{ name: "Card" }],
    live: [{ name: "Button", group: "Actions" }],
    logo: { light: null, dark: null },
    sections: [["overview", "Overview"], ["doc-voice", "Voice"]],
    files: [{ path: "assets/Icons/close.svg", kind: "asset", group: "Icons" }, { path: "fonts/Halden.woff2", kind: "font", family: "Halden Sans" }],
  });
  const find = (n: string) => items.find((x) => x.n === n);
  assert.equal(find("display")?.v, "Inter 3rem 700");
  assert.equal(find("space-4")?.v, "light 16px / dark 18px");
  assert.equal(find("opacity-50")?.s, "tokens-opacity");
  assert.equal(find("sans")?.k, "Font family");
  assert.equal(find("Voice")?.s, "doc-voice");
  assert.equal(find("Button")?.s, "components");
  assert.equal(find("close.svg")?.s, "assets");
  assert.equal(find("Halden Sans")?.k, "Font");
});

test("an invited editor publishes with the system by its ds_ reference; a viewer can't; uploaded fonts never go to Google", async () => {
  const s = setup();
  const { id, ref } = await shared(s);
  // A font the owner uploaded, used for headings.
  const woff2 = new Uint8Array(64);
  woff2.set([0x77, 0x4f, 0x46, 0x32]);
  const font = await s.req(as(OWNER), "PUT", "/api/design-systems/halden/files/fonts/HaldenSans.woff2?rights=yes&family=Halden%20Sans&weight=700", woff2);
  assert.equal(font.status, 201, JSON.stringify(font.body));
  const named = await s.req(as(OWNER), "PATCH", "/api/design-systems/halden", { heading_font: "Halden Sans" });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.ok(!named.body.system.fonts_hrefs.some((h: string) => h.includes("Halden")), "the API's font links skip it too");
  const html = "<!doctype html><html><head><title>x</title></head><body>x</body></html>";
  const ed = await s.req(as(EDITOR), "POST", "/api/publish", { html, brand: ref });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.equal(ed.body.brand?.applied, true, JSON.stringify(ed.body.brand));
  const page = new TextDecoder().decode((await s.r2.m.get(`pages/${ed.body.id}/index.html`))!.v);
  assert.match(page, /id="aired-brand"/);
  assert.match(page, /@font-face\{font-family:"Halden Sans"/);
  assert.ok(!/fonts\.googleapis\.com[^"]*Halden/.test(page), "an uploaded family is never asked of Google Fonts");
  const book = await s.req(as(OWNER), "GET", `/ds/${id}`);
  assert.ok(!/fonts\.googleapis\.com[^"]*Halden/.test(book.body), "nor in the brand book");
  const viewer = await s.req(as(FRIEND), "POST", "/api/publish", { html, brand: ref });
  assert.equal(viewer.status, 200);
  assert.equal(viewer.body.brand.applied, false);
  assert.equal(viewer.body.brand.reason, "not_found");
  const stranger = await s.req(as(STRANGER), "POST", "/api/publish", { html, brand: ref });
  assert.equal(stranger.body.brand.applied, false);
});

test("one brand book: the menu in order, pins on every named thing, one CSP with one nonce, and search over all of it", async () => {
  const s = setup();
  const made = await s.req(as(OWNER), "POST", "/api/design-systems", { name: "Acme", slug: "acme" });
  const id = made.body.system.id as string;
  const ex = await s.req(as(OWNER), "PATCH", "/api/design-systems/acme", { extras: [{ key: "opacity", tokens: [{ name: "opacity-50", value: 0.5 }] }] });
  assert.equal(ex.status, 200, JSON.stringify(ex.body));
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/files/sections/voice.md", new TextEncoder().encode("# Voice\n\nPlain words."))).status, 201);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/files/assets/Icons/close.png", PNG())).status, 201);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/components/bundle", { namespace: "Acme", js: BUNDLE })).status, 200);
  assert.equal((await s.req(as(OWNER), "PUT", "/api/design-systems/acme/components/Button", { preview_html: PREVIEW, readme: "# Button" })).status, 201);
  const page = await s.req(as(OWNER), "GET", `/ds/${id}`);
  assert.equal(page.status, 200);
  const html = page.body as string;
  // The menu: Overview, sections, the token views, other families, Components, Assets, Files.
  const nav = html.slice(html.indexOf('<nav class="side">'), html.indexOf("</nav>"));
  const order = [...nav.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order.filter((x) => x !== "comments"), ["overview", "doc-voice", "colors", "typography", "spacing", "radius", "shadows", "tokens-opacity", "components", "assets", "files"]);
  // Pins: each section has its own <h2>; named things carry data-anchor.
  assert.match(html, /<section id="doc-voice"><h2>Voice<\/h2>/);
  assert.match(html, /<div class="trow" data-anchor="opacity-50">/);
  assert.match(html, /<div class="comp live" id="component-Button" data-anchor="Button">/);
  assert.match(html, /<figure class="tile" data-anchor="close\.png">/);
  assert.match(html, /<article class="ccard" data-anchor="[^"]+"><div class="cs">/, "colour cards");
  // One CSP: one script-src with one nonce for both of aired's scripts; fonts and video from aired.
  const csp = page.headers.get("Content-Security-Policy")!;
  assert.equal(csp.match(/script-src/g)!.length, 1);
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
  assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com/);
  assert.match(csp, /media-src 'self'/);
  assert.match(csp, new RegExp(`connect-src https?://[^ ;]+/ds/${id}/comments/`));
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]).filter((t) => !t.includes("application/json"));
  assert.equal(scripts.length, 2);
  assert.ok(scripts.every((t) => t.includes(`nonce="${nonce}"`)));
  // Search covers the other family, the section, the asset and the live component.
  const index = JSON.parse(/<script type="application\/json" id="ds-index">([^<]*)<\/script>/.exec(html)![1]!) as Array<{ s: string; n: string }>;
  for (const [sec, name] of [["tokens-opacity", "opacity-50"], ["doc-voice", "Voice"], ["assets", "close.png"], ["components", "Button"]]) {
    assert.ok(index.some((x) => x.s === sec && x.n === name), `${sec} ${name}`);
  }
  // A comment can point at the other family's section.
  const cm = await s.req(as(OWNER), "POST", "/api/design-systems/acme/comments", { body: "Too faint", anchor: { section: "tokens-opacity", name: "opacity-50" } });
  assert.equal(cm.status, 201, JSON.stringify(cm.body));
});

async function mcpAs(s: S, headers: Record<string, string>) {
  const callApi = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const h: Record<string, string> = { "User-Agent": "aired-mcp", ...headers, ...extra };
    if (body !== undefined) h["Content-Type"] = "application/json";
    const res = await s.call(path, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const server = createAiredMcpServer(s.env as never, { login: "u", origin: "https://aired.sh" }, callApi as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-agent", version: "1" }, { capabilities: {} });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: Json; content: Array<{ text: string }> };
}

test("agents: an invited editor's tools work by the ds_ reference; a viewer reads a read-only system named by its reference", async () => {
  const s = setup();
  const { ref } = await shared(s);
  const ed = await mcpAs(s, as(EDITOR));
  const up = await ed("upload_design_system_file", { slug: ref, path: "assets/Logos/mark.png", content_base64: Buffer.from(PNG()).toString("base64"), message: "Logo" });
  assert.ok(!up.isError, up.content[0]!.text);
  const comps = await ed("set_design_system_components", { slug: ref, bundle: { namespace: "Acme", js: BUNDLE }, components: [{ name: "Button", preview_html: PREVIEW, readme: "# Button" }] });
  assert.ok(!comps.isError, comps.content[0]!.text);
  const versions = await ed("list_design_system_versions", { slug: ref });
  assert.ok(!versions.isError, versions.content[0]!.text);
  const files = (versions.structuredContent!.versions as Json[]).find((v) => v.message === "Logo")!;
  assert.match(String(files.via), /MCP · test-agent/);
  const got = await ed("get_design_system", { slug: ref });
  assert.match(got.content[0]!.text, new RegExp(`brand: "${ref}"`), "named by the reference the agent can publish with");
  assert.match(got.content[0]!.text, /assets\/Logos\/mark\.png/);
  assert.match(got.content[0]!.text, /Button/);
  const viewer = await mcpAs(s, as(FRIEND));
  const read = await viewer("get_design_system", { slug: ref });
  assert.match(read.content[0]!.text, /^You can read this design system but not change it/);
  const refused = await viewer("upload_design_system_file", { slug: ref, path: "assets/Logos/x.png", content_base64: Buffer.from(PNG()).toString("base64") });
  assert.equal(refused.isError, true);
});
