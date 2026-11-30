import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// PNG, PowerPoint, Markdown and HTML exports: the real routes, page store,
// budget and access rules on fake bindings. The fake browser records what
// it was served and hands back a real (1×1) PNG per screenshot, so the
// files that come out are real ZIP and PowerPoint packages, opened here
// with Python's zipfile and XML parser (test/helpers/ooxml-check.py).
const { Hono } = await import("hono");
const { exportsRouter } = await import("../src/routes/exports.ts");
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { buildContent, writeSidecar } = await import("../src/lib/page-content.ts");
const { replaceAccessList } = await import("../src/lib/access-store.ts");
const { accessCookieValue } = await import("../src/lib/access-code.ts");
const { pinCookieValue } = await import("../src/lib/pin-hash.ts");
const { addSpent, readBudget } = await import("../src/lib/og-shot.ts");
const { forgetShots } = await import("../src/lib/og-render.ts");
const { pdfViewerGrant, pdfLinkToken, DEFAULT_PDF_BUDGET_MS } = await import("../src/lib/pdf-export.ts");
const ef = await import("../src/lib/export-formats.ts");
const { crc32, zipBytes, zipStream } = await import("../src/lib/zip.ts");
const { pptxEntries } = await import("../src/lib/pptx.ts");
const { parseSlideLayout, parseCssColor, safeHref, fontName } = await import("../src/lib/slide-layout.ts");
const { pageIdFromKey } = await import("../src/lib/expired-sweep.ts");
const { injectAiredBar } = await import("../src/lib/aired-bar.ts");
const { hashToken } = await import("@aired/core");

type User = { id: number; login: string; email: null; name: null };
const kim: User = { id: 7, login: "kim", email: null, name: null };
const SECRET = "test-session-secret-0123456789abcdef";
const TOKEN = "tok_owner_secret_value";
const PIN_HASH = "pbkdf2$100000$c2FsdA$aGFzaA";
const NOW = Date.now();
const NOTE = "Pause here and ask about the Q3 budget";
const PNG_1X1 = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (ch) => ch.charCodeAt(0));

function fakeR2() {
  type Obj = { body: Uint8Array; etag: string; customMetadata?: Record<string, string> };
  const objects = new Map<string, Obj>();
  let n = 0;
  const view = (o: Obj) => ({
    body: new Blob([o.body]).stream(),
    etag: o.etag,
    size: o.body.byteLength,
    customMetadata: o.customMetadata,
    async text() { return new TextDecoder().decode(o.body); },
    async arrayBuffer() { return o.body.slice().buffer; },
  });
  return {
    objects,
    async get(key: string) { const o = objects.get(key); return o ? view(o) : null; },
    async head(key: string) { const o = objects.get(key); return o ? { etag: o.etag, size: o.body.byteLength } : null; },
    async put(key: string, v: string | Uint8Array, opts?: { customMetadata?: Record<string, string> }) {
      const etag = `etag${++n}abcdef`;
      objects.set(key, { body: typeof v === "string" ? new TextEncoder().encode(v) : v, etag, customMetadata: opts?.customMetadata });
      return { etag };
    },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) objects.delete(k); },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return {
        objects: [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.body.byteLength, customMetadata: o.customMetadata, uploaded: new Date() })),
        truncated: false,
      };
    },
  };
}

/** Layouts the fake probe answers, by slide number; anything else is "not simple". */
type ProbeAnswers = Record<number, unknown>;

function fakeBrowser(probe: ProbeAnswers = {}) {
  const runs: Array<{ html: string; viewports: unknown[]; shots: number[]; evaluated: string[]; clips: unknown[]; isolated: number }> = [];
  let failWith: string | null = null;
  let onShot: (() => Promise<void>) | null = null;
  return {
    runs,
    failNext(message: string) { failWith = message; },
    /** Run this when the next screenshot is taken (to change the page mid-render). */
    duringShot(f: () => Promise<void>) { onShot = f; },
    async launch() {
      if (failWith !== null) { const m = failWith; failWith = null; throw new Error(m); }
      const handlers: Record<string, (x: unknown) => void> = {};
      const mainFrame = {};
      const run = { html: "", viewports: [] as unknown[], shots: [] as number[], evaluated: [] as string[], clips: [] as unknown[], isolated: 0 };
      runs.push(run);
      let slide = 1;
      const page = {
        async setViewport(v: unknown) { run.viewports.push(v); },
        on(event: string, h: (x: unknown) => void) { handlers[event] = h; },
        async setRequestInterception() {},
        async emulateMediaFeatures() {},
        mainFrame: () => mainFrame,
        async goto(url: string) {
          handlers.request?.({ url: () => url, isNavigationRequest: () => true, frame: () => mainFrame, resourceType: () => "document", respond: async (r: { body: string }) => { run.html = r.body; }, abort: async () => {}, continue: async () => {} });
        },
        async evaluate(src: string) {
          run.evaluated.push(src);
          const show = /var n=(\d+),t0=/.exec(src);
          if (show) { slide = Number(show[1]); return true; }
          if (src.includes("loose text")) throw new Error("the probe must not run in the page's own world");
          if (src.includes("scrollHeight")) return 30000;
          return true;
        },
        // The layout probe runs in an isolated world, over CDP.
        async createCDPSession() {
          return {
            async send(method: string, params: { expression?: string } = {}) {
              if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
              if (method === "Page.createIsolatedWorld") { run.isolated++; return { executionContextId: 7 }; }
              if (method === "Runtime.evaluate") {
                run.evaluated.push(params.expression ?? "");
                const n = /\)\((\d+)\)$/.exec(params.expression ?? "");
                return { result: { value: probe[Number(n?.[1])] ?? { simple: false, why: "media" } } };
              }
              throw new Error(`unexpected ${method}`);
            },
          };
        },
        async screenshot(opts?: { clip?: unknown }) {
          if (onShot) { const f = onShot; onShot = null; await f(); }
          run.clips.push(opts?.clip ?? null);
          run.shots.push(slide);
          // A real PNG, made different per slide by a trailing marker (readers stop at IEND).
          const tail = new TextEncoder().encode(`slide:${slide}`);
          const out = new Uint8Array(PNG_1X1.length + tail.length);
          out.set(PNG_1X1);
          out.set(tail, PNG_1X1.length);
          return out;
        },
        async close() {},
      };
      return { newPage: async () => page, close: async () => {} };
    },
  };
}

const DECK_HTML = `<!DOCTYPE html><html><head><title>Q3 review</title></head><body>
<section><h1>Q3 review</h1><p>Revenue <b>up 12%</b> &amp; costs flat</p><aside class="notes">${NOTE}</aside></section>
<section><h2>Chart</h2><img src="https://example.com/c.png"></section>
<section><h2>Next steps</h2><ul><li>Hire</li><li>Ship</li></ul></section>
</body></html>`;

const MD_DECK = `---
type: deck
title: Plan
client_budget: 40k, do not share
---
# Plan

Note: say hello first

---

## Step two
<!-- private aside -->
- one
`;

const MD_DOC = `# Doc\n\nVisible.\n\n<!-- hidden from readers -->\nMore.\n`;

async function setup(opts: { user?: User | null; pro?: boolean; burst?: boolean; probe?: ProbeAnswers } = {}) {
  const { db } = fakeD1();
  const r2 = fakeR2();
  const browser = fakeBrowser(opts.probe);
  const hash = await hashToken(TOKEN);
  const meta = (id: string, extra: Record<string, unknown> = {}) => ({
    id, title: `Page ${id}`, size: 40, tokenHash: hash, pin: null, reads: null, readCount: 0, permanent: true,
    createdAt: new Date(NOW - 1000).toISOString(), expiresAt: null, ownerId: 7, project: null, allowPdf: false, ...extra,
  });
  const pages: Array<[string, Record<string, unknown>]> = [
    ["closed", {}],
    ["open", { allowPdf: true }],
    ["pinned", { pin: PIN_HASH, allowPdf: true }],
    ["pinclosed", { pin: PIN_HASH }],
    ["people", { access: "people", allowPdf: true }],
    ["limited", { reads: 5, allowPdf: true }],
    ["deck", { allowPdf: true, title: "Q3 review" }],
    ["mddeck", { allowPdf: true }],
    ["mddoc", { allowPdf: true }],
    ["big", { allowPdf: true }],
    ["deck25", { allowPdf: true }],
    ["anon", { ownerId: null, allowPdf: true }],
  ];
  for (const [id, extra] of pages) {
    await insertPageRow(db, rowFromMetadata(meta(id, extra) as never, null, NOW));
    await r2.put(`pages/${id}/index.html`, `<html><head><title>${id}</title></head><body><h1>${id}</h1></body></html>`);
  }
  const deck = buildContent({ html: DECK_HTML, deck: true });
  await r2.put("pages/deck/index.html", deck.html);
  await writeSidecar(r2 as never, "deck", deck.sidecar);
  for (const [id, md] of [["mddeck", MD_DECK], ["mddoc", MD_DOC]] as const) {
    const c = buildContent({ markdown: md });
    await r2.put(`pages/${id}/index.html`, c.html);
    await writeSidecar(r2 as never, id, c.sidecar);
  }
  const bigHtml = `<html><body>${Array.from({ length: 101 }, (_, i) => `<section><h2>S${i + 1}</h2></section>`).join("")}</body></html>`;
  const big = buildContent({ html: bigHtml, deck: true });
  await r2.put("pages/big/index.html", big.html);
  await writeSidecar(r2 as never, "big", big.sidecar);
  const d25 = buildContent({ html: `<html><body>${Array.from({ length: 25 }, (_, i) => `<section><p>S${i + 1}</p></section>`).join("")}</body></html>`, deck: true });
  await r2.put("pages/deck25/index.html", d25.html);
  await writeSidecar(r2 as never, "deck25", d25.sidecar);
  await replaceAccessList(db, "people", 7, ["ana@client.com"], NOW);

  let burstLeft = opts.burst === false ? 0 : 1000;
  const env = {
    DB: db,
    PAGES_BUCKET: r2,
    PAGES_KV: {
      async get(key: string) {
        if (opts.pro && key === "ent:7") return { status: "active", currentPeriodEnd: new Date(NOW + 30 * 86_400_000).toISOString() };
        return null;
      },
      async put() {}, async delete() {},
    },
    BROWSER: browser,
    SESSION_SECRET: SECRET,
    SITE_ORIGIN: "https://aired.test",
    ...(opts.pro ? { BILLING_ENABLED: "1" } : {}),
    PDF_BURST: { async limit() { return { success: burstLeft-- > 0 }; } },
  };
  let user = opts.user ?? null;
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user" as never, user as never);
    c.set("via" as never, (user ? "key" : null) as never);
    await next();
  });
  app.route("/", exportsRouter);
  let ipN = 0;
  const call = (method: string, path: string, o: { body?: unknown; cookie?: string; ip?: string } = {}) =>
    app.fetch(
      new Request(`https://aired.test${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": o.ip ?? `198.51.100.${++ipN}`,
          ...(o.cookie ? { Cookie: o.cookie } : {}),
        },
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      }),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
  return { call, db, r2, browser, env, as(u: User | null) { user = u; } };
}

const bytesOf = async (res: Response) => new Uint8Array(await res.arrayBuffer());
const pinCookie = async (id: string) => `pin_${id}=${await pinCookieValue(SECRET, id, Math.floor(NOW / 1000) + 3600)}`;
const shotsIn = (t: { browser: ReturnType<typeof fakeBrowser> }) => t.browser.runs.reduce((n, r) => n + r.shots.length, 0);

let python: boolean | null = null;
function hasPython(): boolean {
  if (python === null) {
    try {
      execFileSync("python3", ["-c", "import zipfile, xml.etree.ElementTree"], { stdio: "ignore" });
      python = true;
    } catch {
      python = false;
    }
  }
  return python;
}

type Checked = {
  ok: boolean; errors: string[]; names: string[]; first: string; methods: number[];
  slide_ids?: number; slide_size?: [number, number]; notes_master?: boolean;
  slides?: Array<{ pictures: number; texts: string[]; bold: Array<string | null>; bullets: number; bg: string[]; links: string[] }>;
  notes?: Record<string, string>;
};
/** Open a file with Python's zipfile and XML parser (test/helpers/ooxml-check.py). */
function inspect(bytes: Uint8Array): Checked {
  const dir = mkdtempSync(join(tmpdir(), "aired-export-"));
  const file = join(dir, "out.bin");
  writeFileSync(file, bytes);
  const script = new URL("./helpers/ooxml-check.py", import.meta.url).pathname;
  return JSON.parse(execFileSync("python3", ["-I", script, file], { encoding: "utf-8" })) as Checked;
}

// --- Who may download ---------------------------------------------------------------

test("viewers: an open page's PNG downloads; without downloads on, or with a view limit, it's refused before any browser starts", async () => {
  const t = await setup();
  const ok = await t.call("GET", "/p/open/png");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Content-Type"), "image/png");
  assert.match(ok.headers.get("Content-Disposition") ?? "", /^attachment; filename="page-open\.png"$/);
  assert.equal(ok.headers.get("Cache-Control"), "private, no-store");
  assert.equal(ok.headers.get("Content-Security-Policy"), "sandbox; default-src 'none'");
  assert.ok(ef.looksLikePng(await bytesOf(ok)));

  for (const path of ["/p/closed/png", "/p/closed/pptx", "/p/closed/source", "/p/limited/png", "/p/limited/source"]) {
    const res = await t.call("GET", path);
    assert.equal(res.status, 403, path);
    assert.match(await res.text(), /hasn't turned on downloads/, path);
  }
  assert.equal((await t.call("GET", "/p/nope/png")).status, 404);
  assert.equal(t.browser.runs.length, 1, "refusals never start a browser");
});

test("viewers: a PIN page is locked without the cookie, with the same refusal whether or not downloads are on; the cookie or the button's grant opens it", async () => {
  const t = await setup();
  const locked = await t.call("GET", "/p/pinned/png");
  const lockedOff = await t.call("GET", "/p/pinclosed/png");
  assert.equal(locked.status, 403);
  assert.equal(lockedOff.status, 403);
  assert.equal(await locked.text(), await lockedOff.text(), "nothing about a locked page leaks");
  assert.equal((await t.call("GET", "/p/pinned/source")).status, 403);

  assert.equal((await t.call("GET", "/p/pinned/png", { cookie: await pinCookie("pinned") })).status, 200);
  const grant = await pdfViewerGrant(SECRET, "pinned", PIN_HASH, Math.floor(Date.now() / 1000) + 3600);
  assert.equal((await t.call("GET", `/p/pinned/source?g=${encodeURIComponent(grant)}`)).status, 200);
  const otherPin = await pdfViewerGrant(SECRET, "pinned", "pbkdf2$1$b2xk$b2xk", Math.floor(Date.now() / 1000) + 3600);
  assert.equal((await t.call("GET", `/p/pinned/source?g=${encodeURIComponent(otherPin)}`)).status, 403, "a grant for an old PIN is dead");
  // The PIN cookie of another page doesn't open this one.
  assert.equal((await t.call("GET", "/p/pinned/png", { cookie: `pin_pinned=${(await pinCookie("open")).split("=")[1]}` })).status, 403);
});

test("viewers: an 'only these people' page needs someone still on the list", async () => {
  const t = await setup();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  assert.equal((await t.call("GET", "/p/people/png")).status, 403);
  const listed = `acc_people=${await accessCookieValue(SECRET, "people", "ana@client.com", exp)}`;
  assert.equal((await t.call("GET", "/p/people/png", { cookie: listed })).status, 200);
  const stranger = `acc_people=${await accessCookieValue(SECRET, "people", "eve@else.com", exp)}`;
  assert.equal((await t.call("GET", "/p/people/png", { cookie: stranger })).status, 403);
  await replaceAccessList(t.db, "people", 7, ["bob@client.com"], NOW);
  assert.equal((await t.call("GET", "/p/people/png", { cookie: listed })).status, 403, "the list as it is now decides");
});

test("the signed-in owner can always export, even with downloads off or a view limit; viewers never get speaker notes", async () => {
  const t = await setup();
  assert.equal((await t.call("GET", "/p/deck/pptx?notes=1")).status, 403, "notes are the owner's");
  t.as(kim);
  for (const path of ["/p/closed/png", "/p/limited/png", "/p/pinclosed/source", "/p/deck/pptx?notes=1"]) {
    assert.equal((await t.call("GET", path)).status, 200, path);
  }
  t.as({ ...kim, id: 9, login: "ana" });
  assert.equal((await t.call("GET", "/p/closed/png")).status, 403, "someone else's page");
});

// --- PNG ------------------------------------------------------------------------------

test("PNG of a page: desktop or mobile, first screen or full, 1x or 2x; each kept per version", async () => {
  const t = await setup();
  await t.call("GET", "/p/open/png");
  assert.deepEqual(t.browser.runs[0]!.viewports[0], { width: 1280, height: 800, deviceScaleFactor: 2, isMobile: false, hasTouch: false });
  await t.call("GET", "/p/open/png?width=mobile&scale=1&full=1");
  assert.deepEqual(t.browser.runs[1]!.viewports[0], { width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  assert.ok(t.browser.runs[1]!.evaluated.some((e) => e.includes("scrollHeight")), "full page measures the page");
  assert.deepEqual(t.browser.runs[1]!.clips[0], { x: 0, y: 0, width: 390, height: 15384 }, "a 30,000 px page stops at 6M device pixels (390 px wide at 1x)");
  assert.equal(ef.maxFullHeightCss(1280, 2), 1171);
  assert.equal(ef.maxFullHeightCss(1280, 1), 4687);
  assert.equal(ef.maxFullHeightCss(100, 1), 16_000, "and never past Chrome's height limit");
  assert.match(t.browser.runs[1]!.html, /class="aired-export-foot"/, "a full page gets the line underneath");
  assert.match(t.browser.runs[0]!.html, /class="aired-export-mark"/, "the first screen gets the corner mark");
  assert.match(t.browser.runs[0]!.html, /id="aired-export-css"/);

  await t.call("GET", "/p/open/png");
  assert.equal(t.browser.runs.length, 2, "asked again: from R2");
  const kept = [...t.r2.objects.keys()].filter((k) => k.startsWith(ef.exportPrefix("open")));
  assert.equal(kept.length, 2);
  for (const k of kept) assert.equal(pageIdFromKey(k), "open", `the expired-page sweep knows ${k}`);

  await t.r2.put("pages/open/index.html", "<h1>v2</h1>");
  await t.call("GET", "/p/open/png");
  assert.equal(t.browser.runs.length, 3, "a new version is a new image");
  await forgetShots(t.env as never, "open");
  assert.deepEqual([...t.r2.objects.keys()].filter((k) => k.startsWith(ef.exportPrefix("open"))), [], "an update or delete drops every export");

  assert.equal((await t.call("GET", "/p/open/png?width=tablet")).status, 400);
  assert.equal((await t.call("GET", "/p/open/png?scale=3")).status, 400);
  assert.equal((await t.call("GET", "/p/open/png?slide=2")).status, 400, "a page has no slides");
});

test("PNG of a deck: one slide by number (the deck's own #/n), all slides as a ZIP; slides already drawn aren't drawn again", async () => {
  const t = await setup();
  const one = await t.call("GET", "/p/deck/png?slide=2");
  assert.equal(one.status, 200);
  assert.match(one.headers.get("Content-Disposition") ?? "", /q3-review-slide-2\.png/);
  assert.deepEqual(t.browser.runs[0]!.shots, [2]);
  assert.deepEqual(t.browser.runs[0]!.viewports[0], { width: 1280, height: 720, deviceScaleFactor: 2 });
  assert.ok(t.browser.runs[0]!.evaluated.some((e) => e.includes('location.hash="#/"+n') && e.includes("var n=2,")));
  assert.doesNotMatch(t.browser.runs[0]!.html, new RegExp(NOTE), "speaker notes never reach the browser");

  const zip = await t.call("GET", "/p/deck/png?slide=all");
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get("Content-Type"), "application/zip");
  const bytes = await bytesOf(zip);
  assert.equal(Number(zip.headers.get("Content-Length")), bytes.byteLength);
  assert.deepEqual(t.browser.runs[1]!.shots, [1, 3], "slide 2 was kept from before");
  if (hasPython()) {
    const z = inspect(bytes);
    assert.deepEqual(z.errors, []);
    assert.deepEqual(z.names, ["slide-1.png", "slide-2.png", "slide-3.png"]);
    assert.deepEqual(z.methods, [0], "stored: PNGs are compressed already");
  }
  assert.equal((await t.call("GET", "/p/deck/png?slide=9")).status, 400, "the deck has 3 slides");
  assert.equal((await t.call("GET", "/p/deck/png?slide=0")).status, 400);
  assert.equal((await t.call("GET", "/p/deck/png?slide=all")).status, 200);
  assert.equal(t.browser.runs.length, 2, "all kept now");
});

test("free and anonymous images carry 'Made with aired'; Pro images have none", async () => {
  const free = await setup();
  await free.call("GET", "/p/deck/png");
  await free.call("GET", "/p/anon/png");
  assert.match(free.browser.runs[0]!.html, /class="aired-export-mark"/);
  assert.match(free.browser.runs[1]!.html, /class="aired-export-mark"/);
  const pro = await setup({ pro: true });
  await pro.call("GET", "/p/deck/png");
  assert.doesNotMatch(pro.browser.runs[0]!.html, /aired-export-mark"/);
});

// --- PowerPoint ---------------------------------------------------------------------------

const SIMPLE_1 = {
  simple: true,
  bg: "rgb(16, 16, 20)",
  blocks: [
    { x: 96, y: 80, w: 800, h: 70, align: "left", fs: 64, lh: 70, ls: 0, bold: true, italic: false, color: "rgb(255, 255, 255)", font: "Inter, sans-serif", list: null, runs: [{ text: "Q3 review", bold: true, color: "rgb(255, 255, 255)", size: 64, font: "Inter", href: null }] },
    { x: 96, y: 180, w: 800, h: 40, align: "left", fs: 28, lh: 40, ls: 0, bold: false, italic: false, color: "rgb(200, 200, 200)", font: "Inter", list: null, runs: [
      { text: "Revenue ", color: "rgb(200, 200, 200)" },
      { text: "up 12%", bold: true, color: "rgb(255, 255, 255)", href: "https://example.com/q3" },
      { text: " & <costs> flat", color: "rgb(200, 200, 200)", href: "javascript:alert(1)" },
    ] },
  ],
};
const SIMPLE_3 = {
  simple: true,
  bg: "rgb(255, 255, 255)",
  blocks: [
    { x: 96, y: 80, w: 800, h: 50, align: "center", fs: 44, lh: 50, ls: 0, bold: true, italic: false, color: "rgb(10, 10, 11)", font: "system-ui", list: null, runs: [{ text: "Next steps", bold: true, color: "rgb(10, 10, 11)" }] },
    { x: 130, y: 180, w: 700, h: 36, align: "left", fs: 28, lh: 36, ls: 0, bold: false, italic: false, color: "rgb(10, 10, 11)", font: "system-ui", list: { type: "disc", n: 1 }, runs: [{ text: "Hire", color: "rgb(10, 10, 11)" }] },
    { x: 130, y: 220, w: 700, h: 36, align: "left", fs: 28, lh: 36, ls: 0, bold: false, italic: false, color: "rgb(10, 10, 11)", font: "system-ui", list: { type: "decimal", n: 2 }, runs: [{ text: "Ship", color: "rgb(10, 10, 11)" }] },
  ],
};

test("PowerPoint, picture slides: every slide an image, a valid package Python's zipfile and XML parser can read", async () => {
  const t = await setup();
  const res = await t.call("GET", "/p/deck/pptx");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.match(res.headers.get("Content-Disposition") ?? "", /filename="q3-review\.pptx"/);
  const bytes = await bytesOf(res);
  assert.equal(Number(res.headers.get("Content-Length")), bytes.byteLength);
  assert.deepEqual(t.browser.runs[0]!.shots, [1, 2, 3]);
  if (!hasPython()) return;
  const p = inspect(bytes);
  assert.deepEqual(p.errors, [], "content types, relationships and XML all check out");
  assert.equal(p.first, "[Content_Types].xml");
  for (const part of ["_rels/.rels", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels", "ppt/slideMasters/slideMaster1.xml", "ppt/slideLayouts/slideLayout1.xml", "ppt/theme/theme1.xml", "docProps/core.xml", "docProps/app.xml"]) {
    assert.ok(p.names.includes(part), part);
  }
  assert.equal(p.slide_ids, 3);
  assert.deepEqual(p.slide_size, [12192000, 6858000], "16:9 widescreen, 1280×720 at 96 dpi");
  assert.deepEqual(p.slides!.map((s) => s.pictures), [1, 1, 1]);
  assert.deepEqual(p.names.filter((n) => n.startsWith("ppt/media/")), ["ppt/media/image1.png", "ppt/media/image2.png", "ppt/media/image3.png"]);
  assert.equal(p.notes_master, false, "no notes asked for, no notes pages");
  assert.equal(p.names.some((n) => n.includes("notesSlide")), false);
});

test("PowerPoint, editable: simple slides become text boxes (bold, bullets, background, safe links), the rest pictures; the owner's copy has speaker notes", async () => {
  const t = await setup({ user: kim, probe: { 1: SIMPLE_1, 3: SIMPLE_3 } });
  const res = await t.call("POST", "/api/pages/deck/export", { body: { format: "pptx", mode: "editable", notes: true } });
  assert.equal(res.status, 200, await res.clone().text());
  const out = (await res.json()) as Record<string, unknown>;
  assert.equal(out.format, "pptx");
  assert.equal(out.mode, "editable");
  assert.equal(out.editable_slides, 2);
  assert.equal(out.slides, 3);
  assert.equal(out.notes, true);
  assert.equal(out.cached, false);
  assert.deepEqual(t.browser.runs[0]!.shots, [2], "only the slide with an image is drawn as one");
  assert.ok(t.browser.runs[0]!.evaluated.filter((e) => e.includes("loose text")).length === 3, "every slide's layout read");
  assert.equal(t.browser.runs[0]!.isolated, 1, "in one isolated world, out of the page's reach");

  const dl = await t.call("GET", new URL(String(out.download_url)).pathname + new URL(String(out.download_url)).search);
  assert.equal(dl.status, 200);
  const bytes = await bytesOf(dl);
  assert.equal(bytes.byteLength, out.bytes);
  assert.equal(t.browser.runs.length, 1, "the link serves what's kept");
  if (!hasPython()) return;
  const p = inspect(bytes);
  assert.deepEqual(p.errors, []);
  const [s1, s2, s3] = p.slides!;
  assert.equal(s1!.pictures, 0);
  assert.ok(s1!.texts.includes("Q3 review"));
  assert.ok(s1!.texts.includes("Revenue up 12% & <costs> flat"), "special characters survive as text");
  assert.ok(s1!.bold.includes("1"));
  assert.deepEqual(s1!.bg, ["101014"]);
  assert.deepEqual(s1!.links, ["https://example.com/q3"], "only http(s) and mailto links are kept");
  assert.ok(s1!.texts.includes("Made with aired · aired.sh"), "free: the corner line, as text");
  assert.equal(s2!.pictures, 1);
  assert.equal(s3!.bullets, 2);
  assert.deepEqual(s3!.bg, ["FFFFFF"]);
  assert.equal(p.notes_master, true);
  assert.match(p.notes!["ppt/notesSlides/notesSlide1.xml"] ?? "", new RegExp(NOTE));
  assert.equal(Object.keys(p.notes!).length, 1, "only slides with notes get a notes page");

  // Asked again: layout and images are kept, so no browser.
  const again = await t.call("POST", "/api/pages/deck/export", { body: { format: "pptx", mode: "editable" } });
  assert.equal(((await again.json()) as { cached: boolean }).cached, true);
  assert.equal(t.browser.runs.length, 1);
});

test("PowerPoint: only for decks, notes need the signed-in owner (a token isn't enough), and 100 slides at most", async () => {
  const t = await setup();
  const notDeck = await t.call("POST", "/api/pages/open/export", { body: { format: "pptx", update_token: TOKEN } });
  assert.equal(notDeck.status, 422);
  assert.equal(((await notDeck.json()) as { error: { code: string } }).error.code, "not_a_deck");
  const notes = await t.call("POST", "/api/pages/deck/export", { body: { format: "pptx", notes: true, update_token: TOKEN } });
  assert.equal(notes.status, 403);
  assert.equal(((await notes.json()) as { error: { code: string } }).error.code, "owner_required");
  const big = await t.call("POST", "/api/pages/big/export", { body: { format: "pptx", update_token: TOKEN } });
  assert.equal(big.status, 413);
  assert.equal(((await big.json()) as { error: { code: string } }).error.code, "too_many_slides");
  assert.equal((await t.call("GET", "/p/big/png?slide=all")).status, 413);
  assert.equal((await t.call("GET", "/p/big/png?slide=101")).status, 200, "one slide of a big deck is fine");
  assert.equal(t.browser.runs.length, 1);
  assert.equal((await t.call("GET", "/p/deck/pptx?mode=animated")).status, 400);
});

// --- Markdown and HTML ------------------------------------------------------------------

test("source: Markdown when published from Markdown, else HTML; viewers never get notes or hidden comments, the owner gets the source as published", async () => {
  const t = await setup();
  const doc = await t.call("GET", "/p/mddoc/source");
  assert.equal(doc.status, 200);
  assert.equal(doc.headers.get("Content-Type"), "text/markdown; charset=utf-8");
  assert.match(doc.headers.get("Content-Disposition") ?? "", /page-mddoc\.md/);
  const docText = await doc.text();
  assert.match(docText, /Visible\./);
  assert.doesNotMatch(docText, /hidden from readers/);

  const deck = await (await t.call("GET", "/p/mddeck/source")).text();
  assert.match(deck, /^---\ntype: deck\ntitle: Plan\n---\n/, "the front matter the page shows stays");
  assert.doesNotMatch(deck, /client_budget|do not share/, "keys the page never shows don't");
  assert.match(deck, /# Plan/);
  assert.match(deck, /- one/);
  assert.doesNotMatch(deck, /say hello first/);
  assert.doesNotMatch(deck, /private aside/);

  const html = await t.call("GET", "/p/deck/source?format=html");
  assert.equal(html.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.equal(html.headers.get("Content-Security-Policy"), "sandbox; default-src 'none'", "a downloaded page never runs as aired.sh");
  const htmlText = await html.text();
  assert.match(htmlText, /<section><h1>Q3 review<\/h1>/);
  assert.doesNotMatch(htmlText, new RegExp(NOTE));
  assert.doesNotMatch(htmlText, /<aside class="notes"/, "an HTML deck's notes asides never reach a viewer");
  assert.equal((await t.call("GET", "/p/open/source?format=md")).status, 422);
  assert.equal((await t.call("GET", "/p/mddoc/source?format=html")).status, 200);
  assert.equal((await t.call("GET", "/p/mddoc/source?format=docx")).status, 400);

  t.as(kim);
  assert.equal(await (await t.call("GET", "/p/mddeck/source")).text(), MD_DECK, "the signed-in owner's browser download is the source as published");
  t.as(null);
  const owner = await t.call("POST", "/api/pages/mddeck/export", { body: { format: "md", update_token: TOKEN } });
  assert.equal(owner.status, 200);
  const o = (await owner.json()) as { download_url: string; content_type: string; filename: string };
  assert.equal(o.content_type, "text/markdown; charset=utf-8");
  const full = await (await t.call("GET", new URL(o.download_url).pathname + new URL(o.download_url).search)).text();
  assert.equal(full, MD_DECK, "the owner's Markdown, notes and all");
  const notMd = await t.call("POST", "/api/pages/open/export", { body: { format: "md", update_token: TOKEN } });
  assert.equal(notMd.status, 422);
  assert.equal(((await notMd.json()) as { error: { code: string } }).error.code, "not_markdown");
  assert.equal(t.browser.runs.length, 0, "no browser for text");
});

// --- The API and its links --------------------------------------------------------------------

test("POST /api/pages/:id/export: the owner's token or sign-in, a 15-minute link for that version and that file only", async () => {
  const t = await setup();
  assert.equal((await t.call("POST", "/api/pages/open/export", { body: { format: "png" } })).status, 401);
  assert.equal((await t.call("POST", "/api/pages/open/export", { body: { format: "png", update_token: "wrong" } })).status, 403);
  assert.equal((await t.call("POST", "/api/pages/open/export", { body: { format: "gif", update_token: TOKEN } })).status, 400);
  assert.equal((await t.call("POST", "/api/pages/open/export", { body: { format: "png", width: "tv", update_token: TOKEN } })).status, 400);

  const res = await t.call("POST", "/api/pages/open/export", { body: { format: "png", full: true, scale: 1, update_token: TOKEN } });
  assert.equal(res.status, 200);
  const out = (await res.json()) as { download_url: string; expires_at: string; filename: string; bytes: number; pixel_width: number; cached: boolean; footer: boolean };
  assert.match(out.download_url, /^https:\/\/aired\.test\/p\/open\/png\?t=png-desktop-full-1x-mark\./);
  assert.equal(out.filename, "page-open.png");
  assert.equal(out.pixel_width, 1);
  assert.equal(out.footer, true);
  const expires = Date.parse(out.expires_at) - Date.now();
  assert.ok(expires > 14 * 60_000 && expires <= 15 * 60_000);
  const url = new URL(out.download_url);
  const t2 = url.searchParams.get("t")!;

  const dl = await t.call("GET", `/p/open/png?t=${encodeURIComponent(t2)}`);
  assert.equal(dl.status, 200);
  assert.equal((await bytesOf(dl)).byteLength, out.bytes);
  assert.equal((await t.call("GET", `/p/open/pptx?t=${encodeURIComponent(t2)}`)).status, 410, "a PNG link isn't a PowerPoint link");
  assert.equal((await t.call("GET", `/p/closed/png?t=${encodeURIComponent(t2)}`)).status, 410, "nor another page's");
  const tampered = t2.replace("png-desktop-full-1x-mark", "png-desktop-full-2x-mark");
  assert.equal((await t.call("GET", `/p/open/png?t=${encodeURIComponent(tampered)}`)).status, 410);
  // A PDF link token is never an export link.
  const pdfT = await pdfLinkToken(SECRET, "open", "etagx", { kind: "page", paper: "a4", notes: false, footer: true }, Math.floor(Date.now() / 1000) + 600);
  assert.equal((await t.call("GET", `/p/open/png?t=${encodeURIComponent(pdfT)}`)).status, 410);

  // A link never starts a browser: one for a file that isn't kept is gone.
  const runs = t.browser.runs.length;
  const head = await t.r2.head("pages/open/index.html");
  const unmade = await ef.exportLinkToken(SECRET, "open", head!.etag, { format: "png", deck: false, width: "mobile", full: false, scale: 2, footer: true }, Math.floor(Date.now() / 1000) + 600);
  assert.equal((await t.call("GET", `/p/open/png?t=${encodeURIComponent(unmade)}`)).status, 410);
  assert.equal(t.browser.runs.length, runs);

  await t.r2.put("pages/open/index.html", "<h1>v2</h1>");
  const after = await t.call("GET", `/p/open/png?t=${encodeURIComponent(t2)}`);
  assert.equal(after.status, 410, "an update ends the link");
  assert.match(await after.text(), /changed/);
});

test("format pdf goes through the PDF export and answers its link", async () => {
  const t = await setup({ user: kim });
  // The fake browser has no pdf(): stub one in for this run.
  const launch = t.browser.launch.bind(t.browser);
  t.browser.launch = async () => {
    const b = await launch();
    const page = await b.newPage();
    (page as unknown as { pdf: () => Promise<Uint8Array> }).pdf = async () => new TextEncoder().encode("%PDF-1.7\n<< /Type /Page >>\n%%EOF");
    return { newPage: async () => page, close: async () => {} };
  };
  const res = await t.call("POST", "/api/pages/open/export", { body: { format: "pdf", paper: "a4" } });
  assert.equal(res.status, 200);
  const out = (await res.json()) as { format: string; download_url: string; pages: number; paper: string; content_type: string };
  assert.equal(out.format, "pdf");
  assert.equal(out.content_type, "application/pdf");
  assert.match(out.download_url, /\/p\/open\/pdf\?t=page-a4-mark\./);
  assert.equal(out.pages, 1);
  assert.equal(out.paper, "a4");
});

// --- Limits -------------------------------------------------------------------------------------

test("limits: a spent budget refuses new images with 429 (kept ones still download); the per-minute guard and 'too many browsers' answer 503", async () => {
  const t = await setup({ user: kim });
  await t.call("GET", "/p/open/png");
  await addSpent(t.db as never, DEFAULT_PDF_BUDGET_MS, Date.now(), "pdf");
  const fresh = await t.call("POST", "/api/pages/deck/export", { body: { format: "pptx" } });
  assert.equal(fresh.status, 429);
  assert.equal(((await fresh.json()) as { error: { code: string } }).error.code, "export_budget");
  assert.ok(Number(fresh.headers.get("Retry-After")) > 0);
  assert.equal((await t.call("GET", "/p/open/png")).status, 200, "kept: no browser time");
  assert.equal(t.browser.runs.length, 1);

  const b = await setup({ user: kim, burst: false });
  const busy = await b.call("POST", "/api/pages/open/export", { body: { format: "png" } });
  assert.equal(busy.status, 503);
  assert.equal(((await busy.json()) as { error: { code: string } }).error.code, "export_busy");
  assert.equal(busy.headers.get("Retry-After"), "60");
  assert.equal(await readBudget(b.db as never, "pdf"), null, "nothing charged");
  assert.equal((await b.call("POST", "/api/pages/open/export", { body: { format: "html" } })).status, 200, "text needs no browser, so no guard");

  const c = await setup({ user: kim });
  c.browser.failNext("Unable to create new browser: code: 429: message: Too many browsers");
  const many = await c.call("POST", "/api/pages/open/export", { body: { format: "png" } });
  assert.equal(many.status, 503);
  assert.ok((await readBudget(c.db as never, "pdf:u:7"))!.spentMs < 5_000, "the failed launch gave its reservation back");
});

test("limits: exports share the PDFs' hourly cap per caller", async () => {
  const t = await setup();
  const ip = "203.0.113.90";
  let last = 0;
  for (let i = 0; i < 61; i++) last = (await t.call("GET", "/p/open/source", { ip })).status;
  assert.equal(last, 429);
  assert.equal((await t.call("GET", "/p/open/source", { ip: "203.0.113.91" })).status, 200);
});

test("limits: a deck's render timeout grows with its slides (100 at 2x fit) and stops at three minutes; reservations follow it", () => {
  assert.equal(ef.deckShotTimeoutMs(1, 2, false), 16_300);
  assert.equal(ef.deckShotTimeoutMs(1, 1, false), 15_800);
  assert.equal(ef.deckShotTimeoutMs(ef.MAX_EXPORT_SLIDES, 2, true), 160_000);
  assert.equal(ef.deckShotTimeoutMs(1000, 2, true), 180_000);
});

// --- The pieces -------------------------------------------------------------------------------------

test("zip: stored entries, CRC-32 as zlib computes it, a known length up front, and a changed file ends the stream", async () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new TextEncoder().encode("56789"), crc32(new TextEncoder().encode("1234"))), 0xcbf43926, "it continues across chunks");
  const a = new TextEncoder().encode("hello");
  const big = new Uint8Array(200_000).map((_, i) => i % 251);
  const entries = [
    { name: "a.txt", data: a },
    { name: "dir/ü.bin", size: big.byteLength, crc: crc32(big), open: async () => new Blob([big]).stream() },
    { name: "empty", data: new Uint8Array(0) },
  ];
  const bytes = await zipBytes(entries);
  assert.equal(bytes.byteLength, zipStream(entries).size);
  if (hasPython()) {
    const z = inspect(bytes);
    assert.deepEqual(z.errors, []);
    assert.deepEqual(z.names, ["a.txt", "dir/ü.bin", "empty"]);
  }
  const lying = [{ name: "x", size: 5, crc: 123, open: async () => a }];
  await assert.rejects(zipBytes(lying), /changed/);
  const missing = [{ name: "x", size: 5, crc: 1, open: async () => null }];
  await assert.rejects(zipBytes(missing), /missing/);
  assert.throws(() => zipStream([{ name: "d", data: a }, { name: "d", data: a }]), /duplicate/);
});

test("slide layouts are untrusted: links, colours, fonts and numbers are checked, and anything odd makes the slide a picture", () => {
  assert.deepEqual(parseCssColor("rgb(255, 0, 16)"), { hex: "FF0010", alpha: 1 });
  assert.deepEqual(parseCssColor("rgba(0, 0, 0, 0.5)"), { hex: "000000", alpha: 0.5 });
  assert.equal(parseCssColor("oklch(0.7 0.1 200)"), null);
  assert.equal(parseCssColor("rgb(300, 0, 0)"), null);
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("file:///etc/passwd"), null);
  assert.equal(safeHref("mailto:a@b.c"), "mailto:a@b.c");
  assert.equal(fontName('"Inter Variable", sans-serif'), "Inter Variable");
  assert.equal(fontName("system-ui"), "Arial");
  assert.equal(fontName('x"/><evil'), "Arial");

  assert.equal(parseSlideLayout(SIMPLE_1).simple, true);
  const odd = (patch: Record<string, unknown>) => parseSlideLayout({ ...SIMPLE_1, blocks: [{ ...SIMPLE_1.blocks[0], ...patch }] }).simple;
  assert.equal(odd({ color: "color(display-p3 1 0 0)" }), false);
  assert.equal(odd({ x: Number.NaN }), false);
  assert.equal(odd({ fs: 1e9 }), false);
  assert.equal(odd({ runs: "text" }), false);
  assert.equal(odd({ runs: Array.from({ length: 500 }, () => ({ text: "a", color: "rgb(0, 0, 0)" })) }), false);
  assert.equal(parseSlideLayout({ simple: true, bg: "rgba(0, 0, 0, 0.3)", blocks: [] }).simple, false, "a see-through background needs the picture");
  assert.equal(parseSlideLayout({ ...SIMPLE_1, blocks: Array.from({ length: 61 }, () => SIMPLE_1.blocks[0]) }).simple, false);
  assert.equal(parseSlideLayout(null).simple, false);
  assert.equal(parseSlideLayout("<script>").simple, false);
  const off = parseSlideLayout({ ...SIMPLE_1, blocks: [{ ...SIMPLE_1.blocks[0], x: 1500 }] });
  assert.equal(off.simple === true && off.blocks.length, 0, "text off the slide is left out");
});

test("pptx parts escape every piece of text and drop characters XML can't hold", async () => {
  const layout = parseSlideLayout({ ...SIMPLE_1, blocks: [{ ...SIMPLE_1.blocks[0], runs: [{ text: 'A "quote" <b>&\u0001', color: "rgb(0, 0, 0)" }] }] });
  assert.equal(layout.simple, true);
  const entries = pptxEntries({
    title: "</dc:title><x>",
    slides: [{ image: null, layout: layout as never, title: 'T"<', notes: "line one\n\n<line> two" }, { image: { data: PNG_1X1 }, layout: null, title: null, notes: null }],
    footer: null,
    createdAt: "2026-11-30T00:00:00Z",
  });
  const slide = new TextDecoder().decode((entries.find((e) => e.name === "ppt/slides/slide1.xml") as { data: Uint8Array }).data);
  assert.match(slide, /A &quot;quote&quot; &lt;b&gt;&amp;</);
  assert.doesNotMatch(slide, /\u0001/);
  const core = new TextDecoder().decode((entries.find((e) => e.name === "docProps/core.xml") as { data: Uint8Array }).data);
  assert.match(core, /&lt;\/dc:title&gt;&lt;x&gt;/);
  if (hasPython()) {
    const p = inspect(await zipBytes(entries));
    assert.deepEqual(p.errors, []);
    assert.equal(p.slides!.length, 2);
    assert.match(p.notes!["ppt/notesSlides/notesSlide1.xml"]!, /<line> two/);
  }
});

test("specs and links: every export has one name, read back the same", async () => {
  const specs = [
    { format: "png", deck: false, width: "mobile", full: true, scale: 1, footer: false },
    { format: "png", deck: true, slide: 12, scale: 2, footer: true },
    { format: "zip", scale: 1, footer: true },
    { format: "pptx", mode: "editable", scale: 2, footer: false, notes: true },
    { format: "md", full: false },
    { format: "html" },
  ] as const;
  for (const s of specs) assert.deepEqual(ef.parseSpec(ef.specName(s as never)), s);
  assert.equal(ef.parseSpec("slide-0-2x-mark"), null);
  assert.equal(ef.parseSpec("../../etc"), null);
  const now = Math.floor(Date.now() / 1000);
  const tok = await ef.exportLinkToken(SECRET, "p1", "etag1", specs[1] as never, now + 60);
  assert.deepEqual((await ef.readExportLinkToken(SECRET, "p1", tok, now))?.spec, specs[1]);
  assert.equal(await ef.readExportLinkToken(SECRET, "p2", tok, now), null, "bound to its page");
  assert.equal(await ef.readExportLinkToken(SECRET, "p1", tok, now + 61), null, "expires");
  assert.equal(await ef.readExportLinkToken("another-secret-0123456789abcdef", "p1", tok, now), null);
});

test("the viewer's Download menu: only where viewers may download, the PIN grant on every link, and what fits the page", async () => {
  const now = Math.floor(Date.now() / 1000);
  const page = { id: "p1", pin: null, allowPdf: true, reads: null };
  assert.deepEqual(await ef.viewerDownloadLinks("https://aired.sh", { ...page, allowPdf: false }, { deck: false, markdown: false }, SECRET, now), []);
  assert.deepEqual(await ef.viewerDownloadLinks("https://aired.sh", { ...page, reads: 3 }, { deck: false, markdown: false }, SECRET, now), []);
  const doc = await ef.viewerDownloadLinks("https://aired.sh", page, { deck: false, markdown: true }, SECRET, now);
  assert.deepEqual(doc.map((l) => l.label), ["PDF", "Image (PNG)", "Markdown"]);
  const deck = await ef.viewerDownloadLinks("https://aired.sh", { ...page, pin: PIN_HASH }, { deck: true, markdown: false }, SECRET, now);
  assert.deepEqual(deck.map((l) => l.label), ["PDF", "This slide (PNG)", "All slides (ZIP)", "PowerPoint", "HTML"]);
  for (const l of deck) assert.match(l.href, /[?&]g=\d+\./, `${l.label} carries the grant`);
  assert.equal(deck[1]!.slide, true);

  const html = injectAiredBar("<html><head></head><body>x</body></html>", { origin: "https://aired.sh", id: "p1", title: "T", readCount: 1, downloads: deck });
  assert.match(html, /<details class="__aired-dl">/);
  assert.match(html, /data-aired-slide-link/);
  assert.doesNotMatch(html, /class="__aired-pdf"/, "the menu replaces the lone PDF link");
  const pro = injectAiredBar("<html><head></head><body>x</body></html>", { origin: "https://aired.sh", id: "p1", title: "T", readCount: 1, badge: false, downloads: doc });
  assert.match(pro, /<details class="__aired-dl" id="__aired-pdf">/);
  assert.doesNotMatch(pro, /id="__aired-bar"/);
  const embed = injectAiredBar("<html><head></head><body>x</body></html>", { origin: "https://aired.sh", id: "p1", title: "T", readCount: 1, embed: true, downloads: doc });
  assert.doesNotMatch(embed, /__aired-dl/, "never in an embed");
});

test("servedKind reads a deck and a Markdown page from their stored HTML", async () => {
  const md = buildContent({ markdown: MD_DOC });
  const deck = buildContent({ html: DECK_HTML, deck: true });
  assert.deepEqual(ef.servedKind(md.html), { deck: false, markdown: true });
  assert.deepEqual(ef.servedKind(deck.html), { deck: true, markdown: false });
  assert.deepEqual(ef.servedKind(buildContent({ markdown: MD_DECK }).html), { deck: true, markdown: true });
});

test("the stored HTML prepared for a screenshot: aired's controls hidden, motion at its end, the mark only on free images", () => {
  const out = ef.shotHtml("<html><head></head><body><p>x</p></body></html>", { footer: true, full: false });
  assert.match(out, /<style id="aired-export-css">[\s\S]*aired-deck-ui[\s\S]*animation-duration:1ms/);
  assert.match(out, /<div class="aired-export-mark">Made with aired · aired\.sh<\/div><\/body>/);
  assert.doesNotMatch(ef.shotHtml("<p>x</p>", { footer: false, full: true }), /aired-export-foot"/);
  assert.equal(shotsIn({ browser: fakeBrowser() }), 0);
});

test("a hostile deck can't make the layout huge: an oversized probe answer makes the slide a picture, and an oversized layout file is never read", async () => {
  const huge = { ...SIMPLE_1, blocks: [{ ...SIMPLE_1.blocks[0], runs: [{ text: "x".repeat(300_000), color: "rgb(0, 0, 0)" }] }] };
  const t = await setup({ user: kim, probe: { 1: huge, 3: SIMPLE_3 } });
  const res = await t.call("POST", "/api/pages/deck/export", { body: { format: "pptx", mode: "editable" } });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { editable_slides: number }).editable_slides, 1, "slide 1 came back too big: a picture");
  assert.deepEqual(t.browser.runs[0]!.shots, [1, 2]);
  const key = [...t.r2.objects.keys()].find((k) => k.endsWith("/layout.json"))!;
  assert.ok((t.r2.objects.get(key)!.body.byteLength) < 50_000, "what's kept is small");

  // A layout file over the cap (written by anything) is ignored and drawn again.
  await t.r2.put(key, JSON.stringify(["y".repeat(ef.MAX_LAYOUT_FILE_BYTES + 10)]));
  const again = await t.call("POST", "/api/pages/deck/export", { body: { format: "pptx", mode: "editable" } });
  assert.equal(again.status, 200);
  assert.equal(t.browser.runs.length, 2, "read again from the deck, not the file");
});

test("a deck updated while its slides are drawn: the answer says try again, and nothing is left behind for the old version", async () => {
  const t = await setup({ user: kim });
  t.browser.duringShot(async () => { await t.r2.put("pages/deck/index.html", DECK_HTML.replace("Q3", "Q4")); });
  const res = await t.call("POST", "/api/pages/deck/export", { body: { format: "png", slide: "all" } });
  assert.equal(res.status, 503);
  assert.match(((await res.json()) as { error: { message: string } }).error.message, /changed while exporting/);
  assert.deepEqual([...t.r2.objects.keys()].filter((k) => k.startsWith(ef.exportPrefix("deck"))), []);
});

test("text-heavy decks: every layout read fits one layout.json, so editable PowerPoint is cached; slides past the cap are pictures", async () => {
  // 25 slides, each just under the 256 KB a slide may return: about 5 MB together, over the 4 MB file cap.
  // (The extra field is what a page could pad the probe's answer with; the parser ignores it, the size still counts.)
  const heavy = { ...SIMPLE_1, pad: "w".repeat(200_000) };
  const probe = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [i + 1, heavy]));
  const t = await setup({ user: kim, probe });
  const res = await t.call("POST", "/api/pages/deck25/export", { body: { format: "pptx", mode: "editable" } });
  assert.equal(res.status, 200);
  const out = (await res.json()) as { editable_slides: number; slides: number };
  assert.equal(out.slides, 25);
  assert.ok(out.editable_slides >= 15 && out.editable_slides < 25, `some slides are text, the rest pictures (got ${out.editable_slides})`);
  assert.deepEqual(t.browser.runs[0]!.shots, Array.from({ length: 25 - out.editable_slides }, (_, i) => out.editable_slides + 1 + i), "pictures for the slides past the cap");
  const key = [...t.r2.objects.keys()].find((k) => k.startsWith(ef.exportPrefix("deck25")) && k.endsWith("/layout.json"));
  assert.ok(key !== undefined, "the layout was kept");
  assert.ok(t.r2.objects.get(key)!.body.byteLength <= ef.MAX_LAYOUT_FILE_BYTES);
  const again = await t.call("POST", "/api/pages/deck25/export", { body: { format: "pptx", mode: "editable" } });
  assert.equal(((await again.json()) as { cached: boolean; editable_slides: number }).cached, true);
  assert.equal(t.browser.runs.length, 1, "asked again: no browser");
});

test("a viewer's Markdown keeps only the front matter the page shows; a deck stays a deck", () => {
  assert.equal(ef.publicMarkdown("---\nmarp: true\nauthor: Kim\ntheme: dark\n---\n# A\n\n---\n\n# B\nNote: hi\n", "deck"), "---\ntype: deck\ntheme: dark\n---\n# A\n\n---\n\n# B\n");
  assert.equal(ef.publicMarkdown("---\nsecret: x\n---\n# Doc\n", "doc"), "# Doc\n", "nothing public: no front matter at all");
  assert.equal(ef.publicMarkdown("---\nTitle: Hi\nLang: fr\ndescription: d\n---\nText\n", "doc"), "---\nTitle: Hi\nLang: fr\ndescription: d\n---\nText\n");
  assert.equal(ef.publicMarkdown("# No front matter\n<!-- c -->\n", "doc"), "# No front matter\n");
  // A quoted value that runs onto the next line: what follows may be part of it, so none of it is kept.
  assert.equal(ef.publicMarkdown('---\ntitle: Ok\nprivate: "x\ntitle: leaked"\ntheme: dark\n---\nText\n', "doc"), "---\ntitle: Ok\n---\nText\n");
  assert.equal(ef.publicMarkdown("---\nnote: 'a\ndescription: leaked'\n---\nText\n", "doc"), "Text\n");
  assert.equal(ef.publicMarkdown('---\ntitle: "Q3: plan"\nlang: \'en\'\n---\nText\n', "doc"), '---\ntitle: "Q3: plan"\nlang: \'en\'\n---\nText\n', "closed quotes are fine");
});
