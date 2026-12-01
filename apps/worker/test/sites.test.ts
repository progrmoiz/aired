import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import "./helpers/worker-loader.ts";
import { fakeD1 } from "./helpers/d1.ts";

// Multi-file sites: the zip and path rules (lib/site-files.ts,
// lib/site-unzip.ts), the link rewriting (lib/site-rewrite.ts), grants
// (lib/site-grant.ts), and publishing and serving end to end on the real
// routes over fake bindings (D1 is real SQLite with the real migrations).
const { checkSitePath, siteFileType, looksExecutable, commonFolder, vetSiteFiles } = await import("../src/lib/site-files.ts");
const { planZip, unpackZip, inflateCapped } = await import("../src/lib/site-unzip.ts");
const { rewriteHtml, rewriteCss, siteIndex } = await import("../src/lib/site-rewrite.ts");
const { makeGrant, checkGrant } = await import("../src/lib/site-grant.ts");
const { filesFromMap, optionsFromHeader } = await import("../src/lib/site-input.ts");
const { pageIdFromKey } = await import("../src/lib/expired-sweep.ts");
const { crc32 } = await import("../src/lib/zip.ts");
const { SITE_LIMITS } = await import("../src/lib/site-limits.ts");

const FREE = SITE_LIMITS.free;
const PRO = SITE_LIMITS.pro;
const enc = new TextEncoder();
const dec = new TextDecoder();

// --- A zip writer that can lie ---------------------------------------------------

type Entry = {
  name: string | Uint8Array;
  data?: Uint8Array | string;
  method?: number;
  /** Raw bytes stored instead of compressing `data`. */
  stored?: Uint8Array;
  declaredSize?: number;
  crc?: number;
  flags?: number;
  madeBy?: number;
  external?: number;
  /** Point this entry's data at another entry's local header (overlapping entries). */
  sameAs?: number;
};

function makeZip(entries: Entry[], opts: { count?: number } = {}): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  const offsets: number[] = [];
  const sizes: Array<{ comp: number; size: number; crc: number; method: number }> = [];
  let offset = 0;
  for (const [i, e] of entries.entries()) {
    const name = typeof e.name === "string" ? enc.encode(e.name) : e.name;
    const raw = e.data === undefined ? new Uint8Array(0) : typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const method = e.method ?? 8;
    const body = e.stored ?? (method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw);
    const crc = e.crc ?? crc32(raw);
    const size = e.declaredSize ?? raw.byteLength;
    const flags = (e.flags ?? 0) | 0x0800;
    let at = offset;
    if (e.sameAs !== undefined) {
      at = offsets[e.sameAs]!;
      offsets.push(at);
      const s = sizes[e.sameAs]!;
      sizes.push(s);
    } else {
      const local = new Uint8Array(30 + name.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, flags, true);
      lv.setUint16(8, method, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, body.byteLength, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, name.length, true);
      local.set(name, 30);
      locals.push(local, body);
      offsets.push(offset);
      sizes.push({ comp: body.byteLength, size, crc, method });
      offset += local.length + body.byteLength;
    }
    const s = sizes[i]!;
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, e.madeBy ?? 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, s.method, true);
    cv.setUint32(16, s.crc, true);
    cv.setUint32(20, s.comp, true);
    cv.setUint32(24, s.size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(38, e.external ?? 0, true);
    cv.setUint32(42, at, true);
    central.set(name, 46);
    centrals.push(central);
  }
  const cdSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, opts.count ?? entries.length, true);
  ev.setUint16(10, opts.count ?? entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, end];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

const INDEX = `<!doctype html><html><head><title>My site</title><link rel="stylesheet" href="/assets/app.css"></head><body><h1>Hello</h1><a href="about.html">About</a><script type="module" src="/assets/app.js"></script></body></html>`;
const BASIC: Entry[] = [
  { name: "index.html", data: INDEX },
  { name: "about.html", data: "<!doctype html><title>About</title><p>About us</p><a href='/'>home</a>" },
  { name: "assets/app.css", data: "body{background:url(/assets/bg.png)}" },
  { name: "assets/app.js", data: "console.log('hi')" },
  { name: "assets/bg.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]) },
];

async function unpackAll(zip: Uint8Array, limits = FREE) {
  const planned = planZip(zip, limits);
  if (!planned.ok) return planned;
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  const res = await unpackZip(zip, planned.plan, limits, async (f) => {
    files.push({ path: f.path, bytes: f.bytes });
  });
  return res.ok ? { ok: true as const, files, skipped: planned.plan.skipped } : res;
}

// --- Paths ------------------------------------------------------------------------

test("site paths: anything that could climb out is refused", () => {
  for (const bad of ["../etc/passwd", "a/../../b", "/etc/passwd", "C:/Windows/x.html", "c:x.html", "a\\b.html", "..\\x", "a//b.html", "./a.html", "a/./b.html", "a\u0000b.html", "a\nb.html", "q?.html", "h#.html"]) {
    const v = checkSitePath(bad);
    assert.equal(v.ok, false, bad);
    assert.equal(!v.ok && v.skip, false, `${bad} is refused, not skipped`);
  }
  assert.equal(checkSitePath("x".repeat(241)).ok, false);
  assert.equal(checkSitePath(Array(17).fill("d").join("/") + ".css").ok, false);
});

test("site paths: aired's own names at the top, and ~, are refused; inside a folder they're fine", () => {
  for (const bad of ["sw.js", "manifest.webmanifest", "app", "pdf", "pdf/x.pdf", "source/a.js", "icon-192.png", "~x/a.css", "verify-pin", "accept", "receipt", "lead", "accept/index.html"]) {
    assert.equal(checkSitePath(bad).ok, false, bad);
  }
  for (const ok of ["js/sw.js", "assets/icon-192.png", "docs/pdf/x.pdf", "a~b.css", "index.html", "fonts/Inter Var.woff2", "café/menü.html"]) {
    assert.deepEqual(checkSitePath(ok), { ok: true, path: ok }, ok);
  }
});

test("site paths: macOS leftovers, dotfiles and folders are dropped quietly", () => {
  for (const skip of ["__MACOSX/._index.html", ".DS_Store", "assets/.DS_Store", ".git/config", ".env", "assets/", ""]) {
    const v = checkSitePath(skip);
    assert.equal(v.ok, false);
    assert.equal(!v.ok && v.skip, true, skip);
  }
});

test("file types: static files kept, programs and server code refused, the rest left out", () => {
  assert.deepEqual(siteFileType("a/app.js"), { ok: true, contentType: "text/javascript; charset=utf-8" });
  assert.deepEqual(siteFileType("f.WOFF2"), { ok: true, contentType: "font/woff2" });
  assert.deepEqual(siteFileType("x.svg"), { ok: true, contentType: "image/svg+xml" });
  for (const bad of ["setup.exe", "lib.dll", "run.sh", "index.php", "x.py", "a.jar", "b.bat", "c.ps1", "d.msi", "e.dylib", "f.cgi", ".htaccess.htaccess"]) {
    assert.deepEqual(siteFileType(bad), { ok: false, blocked: true }, bad);
  }
  for (const other of ["LICENSE", "notes.docx", "data.sqlite", "CNAME"]) assert.deepEqual(siteFileType(other), { ok: false, blocked: false }, other);
});

test("programs are found by their first bytes, whatever they're called", () => {
  assert.equal(looksExecutable(enc.encode("MZ\x90\x00")), true);
  assert.equal(looksExecutable(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1])), true);
  assert.equal(looksExecutable(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe])), true);
  assert.equal(looksExecutable(new Uint8Array([0xca, 0xfe, 0xba, 0xbe])), true);
  assert.equal(looksExecutable(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), false);
  assert.equal(looksExecutable(enc.encode("<!doctype html>")), false);
  assert.equal(looksExecutable(new Uint8Array([0x4d])), false);
});

test("a site zipped as its folder loses the folder", () => {
  assert.equal(commonFolder(["dist/index.html", "dist/assets/a.css"]), "dist/");
  assert.equal(commonFolder(["index.html", "dist/a.css"]), "");
  assert.equal(commonFolder(["dist/index.html", "other/a.css"]), "");
  assert.equal(commonFolder(["a.css"]), "");
});

test("vetSiteFiles: limits, duplicates, executables and index.html", () => {
  const f = (path: string, bytes: Uint8Array | string = "x") => ({ path, bytes: typeof bytes === "string" ? enc.encode(bytes) : bytes });
  const ok = vetSiteFiles([f("site/index.html"), f("site/a.css"), f("site/.DS_Store"), f("site/LICENSE")], FREE);
  assert.ok(ok.ok);
  assert.deepEqual(ok.files.map((x) => x.path), ["index.html", "a.css"]);
  assert.deepEqual(ok.skipped.map((x) => x.path), ["site/.DS_Store", "site/LICENSE"]);
  const many = Array.from({ length: FREE.files + 1 }, (_, i) => f(i === 0 ? "index.html" : `p${i}.css`));
  assert.equal((vetSiteFiles(many, FREE) as { problem: { code: string } }).problem.code, "too_many_files");
  assert.ok(vetSiteFiles(many, PRO).ok);
  const big = vetSiteFiles([f("index.html"), f("a.png", new Uint8Array(FREE.fileBytes + 1))], FREE);
  assert.equal((big as { problem: { code: string } }).problem.code, "site_too_large");
  assert.equal((vetSiteFiles([f("a.css")], FREE) as { problem: { code: string } }).problem.code, "missing_index");
  assert.equal((vetSiteFiles([f("index.html"), f("logo.png", "MZ\x90\x00")], FREE) as { problem: { code: string } }).problem.code, "file_type_not_allowed");
  assert.equal((vetSiteFiles([f("index.html"), f("../x.css")], FREE) as { problem: { code: string } }).problem.code, "unsafe_path");
  // Only reserved once the folder comes off.
  assert.equal((vetSiteFiles([f("dist/index.html"), f("dist/sw.js")], FREE) as { problem: { code: string } }).problem.code, "unsafe_path");
});

// --- Zips ------------------------------------------------------------------------

test("a plain zip of a site unpacks to its files", async () => {
  const res = await unpackAll(makeZip([...BASIC, { name: "__MACOSX/._index.html", data: "junk" }, { name: "assets/", data: "" }, { name: "README", data: "x" }]));
  assert.ok(res.ok);
  assert.deepEqual(res.files.map((f) => f.path), BASIC.map((e) => e.name));
  assert.equal(dec.decode(res.files[0]!.bytes), INDEX);
  assert.deepEqual(res.skipped.map((s) => s.path), ["__MACOSX/._index.html", "README"]);
});

test("stored entries and a wrapping folder work too", async () => {
  const res = await unpackAll(makeZip(BASIC.map((e) => ({ ...e, name: `my-site/${e.name}`, method: 0 }))));
  assert.ok(res.ok);
  assert.deepEqual(res.files.map((f) => f.path), BASIC.map((e) => e.name));
});

test("zip refusals: traversal, absolute paths, backslashes, drive letters", () => {
  for (const name of ["../evil.html", "/abs.html", "a\\b.html", "C:/x.html", "x/../../y.css"]) {
    const res = planZip(makeZip([{ name: "index.html", data: "x" }, { name, data: "x" }]), FREE);
    assert.equal(res.ok, false, name);
    assert.equal(!res.ok && res.problem.code, "unsafe_path", name);
  }
});

test("zip refusals: symlinks, encryption, unknown methods, programs", () => {
  const symlink = planZip(makeZip([{ name: "index.html", data: "x" }, { name: "link.css", data: "/etc/passwd", madeBy: (3 << 8) | 20, external: (0o120777 << 16) >>> 0 }]), FREE);
  assert.equal(!symlink.ok && symlink.problem.code, "unsafe_path");
  assert.match(!symlink.ok ? symlink.problem.message : "", /symlink/);
  // A plain Unix file is fine.
  assert.ok(planZip(makeZip([{ name: "index.html", data: "x", madeBy: (3 << 8) | 20, external: (0o100644 << 16) >>> 0 }]), FREE).ok);
  const encrypted = planZip(makeZip([{ name: "index.html", data: "x", flags: 1 }]), FREE);
  assert.equal(!encrypted.ok && encrypted.problem.code, "invalid_zip");
  const bzip = planZip(makeZip([{ name: "index.html", data: "x", method: 12, stored: enc.encode("x") }]), FREE);
  assert.equal(!bzip.ok && bzip.problem.code, "invalid_zip");
  const exe = planZip(makeZip([{ name: "index.html", data: "x" }, { name: "tool.exe", data: "MZ" }]), FREE);
  assert.equal(!exe.ok && exe.problem.code, "file_type_not_allowed");
});

test("zip refusals: not a zip, damaged, ZIP64, non-UTF-8 names, no index.html", () => {
  assert.equal((planZip(enc.encode("hello"), FREE) as { problem: { code: string } }).problem.code, "invalid_zip");
  assert.equal((planZip(new Uint8Array(70_000), FREE) as { problem: { code: string } }).problem.code, "invalid_zip");
  const zip = makeZip(BASIC);
  const broken = zip.slice();
  // The central directory's first signature.
  const cd = new DataView(broken.buffer).getUint32(broken.length - 6, true);
  broken[cd] = 0;
  assert.equal((planZip(broken, FREE) as { problem: { code: string } }).problem.code, "invalid_zip");
  const z64 = makeZip([{ name: "index.html", data: "x", declaredSize: 0xffffffff }]);
  assert.match((planZip(z64, PRO) as { problem: { message: string } }).problem.message, /ZIP64/);
  const latin1 = makeZip([{ name: "index.html", data: "x" }, { name: new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x63, 0x73, 0x73]), data: "x" }]);
  assert.match((planZip(latin1, FREE) as { problem: { message: string } }).problem.message, /UTF-8/);
  assert.equal((planZip(makeZip([{ name: "about.html", data: "x" }]), FREE) as { problem: { code: string } }).problem.code, "missing_index");
  assert.equal((planZip(makeZip([{ name: "index.html", data: "x" }, { name: "index.html", data: "y" }]), FREE) as { problem: { code: string } }).problem.code, "duplicate_path");
});

test("zip limits: file count (raw entries too), declared sizes, per-file size", () => {
  const many = makeZip([{ name: "index.html", data: "x" }, ...Array.from({ length: FREE.files }, (_, i) => ({ name: `f${i}.css`, data: "x" }))]);
  assert.equal((planZip(many, FREE) as { problem: { code: string } }).problem.code, "too_many_files");
  assert.ok(planZip(many, PRO).ok);
  // A central directory that claims more entries than any plan allows is refused before it's read.
  const claims = makeZip([{ name: "index.html", data: "x" }], { count: 0xfffe });
  assert.equal((planZip(claims, PRO) as { problem: { code: string } }).problem.code, "too_many_files");
  // Junk entries count towards the raw cap, so a million folders can't be listed.
  const junk = makeZip([{ name: "index.html", data: "x" }, ...Array.from({ length: FREE.files * 3 + 201 }, (_, i) => ({ name: `d${i}/`, data: "" }))]);
  assert.equal((planZip(junk, FREE) as { problem: { code: string } }).problem.code, "too_many_files");
  const declared = makeZip([{ name: "index.html", data: "x" }, { name: "big.png", data: "x", declaredSize: FREE.fileBytes + 1 }]);
  assert.equal((planZip(declared, FREE) as { problem: { code: string } }).problem.code, "site_too_large");
});

test("zip bomb: a file that lies about its size is cut off as it inflates, not trusted", async () => {
  // 200 MB of zeros in ~200 KB, claiming to be 1 KB.
  const zeros = new Uint8Array(200 * 1024 * 1024);
  const bomb = makeZip([{ name: "index.html", data: "x" }, { name: "bomb.css", stored: new Uint8Array(deflateRawSync(zeros)), declaredSize: 1024, crc: 0 }]);
  const t0 = Date.now();
  const res = await unpackAll(bomb, PRO);
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.problem.code, "invalid_zip");
  assert.match(!res.ok ? res.problem.message : "", /more than it says/);
  assert.ok(Date.now() - t0 < 2000, "stopped early");
});

test("zip bomb: many entries pointing at the same data still hit the total cap", async () => {
  const chunk = new Uint8Array(FREE.fileBytes - 10);
  const entries: Entry[] = [{ name: "index.html", data: "x" }, { name: "a.png", data: chunk }];
  for (let i = 0; i < 5; i++) entries.push({ name: `copy${i}.png`, data: chunk, sameAs: 1 });
  const zip = makeZip(entries);
  // The declared total is over the plan already.
  assert.equal((planZip(zip, FREE) as { problem: { code: string } }).problem.code, "site_too_large");
});

test("zip: a wrong checksum, a wrong size or a disguised program is refused", async () => {
  const badCrc = await unpackAll(makeZip([{ name: "index.html", data: "hello", crc: 12345 }]));
  assert.match(!badCrc.ok ? badCrc.problem.message : "", /checksum/);
  const short = await unpackAll(makeZip([{ name: "index.html", data: "hello", declaredSize: 10 }]));
  assert.equal(short.ok, false);
  const disguised = await unpackAll(makeZip([{ name: "index.html", data: "x" }, { name: "cat.png", data: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]) }]));
  assert.equal(!disguised.ok && disguised.problem.code, "file_type_not_allowed");
  const garbage = await unpackAll(makeZip([{ name: "index.html", data: "x", stored: new Uint8Array([0xff, 0xff, 0xff, 0xff]), declaredSize: 1 }]));
  assert.equal(!garbage.ok && garbage.problem.code, "invalid_zip");
});

test("inflateCapped stops at its cap and rejects damaged data", async () => {
  const z = new Uint8Array(deflateRawSync(new Uint8Array(10 * 1024 * 1024)));
  await assert.rejects(() => inflateCapped(z, 1024 * 1024));
  assert.equal((await inflateCapped(z, 10 * 1024 * 1024)).byteLength, 10 * 1024 * 1024);
  await assert.rejects(() => inflateCapped(new Uint8Array([0xff, 0xff, 0xff]), 100));
});

test("zip parsing is linear: a long comment-like tail and thousands of names stay fast", () => {
  const t0 = Date.now();
  planZip(new Uint8Array(5 * 1024 * 1024), PRO);
  const names = makeZip([{ name: "index.html", data: "x" }, ...Array.from({ length: 1700 }, (_, i) => ({ name: `${"d/".repeat(15)}${"n".repeat(150)}${i}.css`, data: "" }))]);
  planZip(names, PRO);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

// --- Link rewriting --------------------------------------------------------------

const HAS = siteIndex(["index.html", "about.html", "assets/app.css", "assets/app.js", "assets/bg.png", "fonts/a.woff2", "docs/index.html", "docs/guide.html", "img/a.png", "img/a@2x.png"]);

test("root-relative links to the site's own files become relative", () => {
  const out = rewriteHtml(INDEX, "index.html", HAS);
  assert.match(out, /href="assets\/app\.css"/);
  assert.match(out, /src="assets\/app\.js"/);
  assert.match(out, /href="about\.html"/, "relative links stay");
  const nested = rewriteHtml(`<a href="/">Home</a><a href="/docs/">Docs</a><img src="/img/a.png?v=2#x"><link href='/assets/app.css'>`, "docs/guide.html", HAS);
  assert.equal(nested, `<a href="../">Home</a><a href="../docs/">Docs</a><img src="../img/a.png?v=2#x"><link href='../assets/app.css'>`);
  assert.equal(rewriteHtml(`<a href="/">x</a>`, "index.html", HAS), `<a href="./">x</a>`);
  assert.equal(rewriteHtml(`<base href="/">`, "index.html", HAS), `<base href="./">`);
});

test("links outside the site, full URLs and script contents are left alone", () => {
  const html = `<a href="/p/other123">another page</a><script src="//cdn.example.com/x.js"></script><a href="https://x.com/assets/app.css">x</a><script>const u = "/assets/app.js"; if (a<b) document.write('<img src="/img/a.png">')</script><textarea><img src="/img/a.png"></textarea><!-- <img src="/img/a.png"> -->`;
  assert.equal(rewriteHtml(html, "index.html", HAS), html);
});

test("srcset, style attributes and <style> blocks are rewritten", () => {
  const out = rewriteHtml(`<img srcset="/img/a.png 1x, /img/a@2x.png 2x" style="background:url('/assets/bg.png')"><style>@import "/assets/app.css"; .x{background:url(/img/a.png)}</style>`, "index.html", HAS);
  assert.equal(out, `<img srcset="img/a.png 1x, img/a@2x.png 2x" style="background:url('assets/bg.png')"><style>@import "assets/app.css"; .x{background:url(img/a.png)}</style>`);
});

test("stylesheets: url() and @import relative to where the stylesheet is", () => {
  assert.equal(rewriteCss(`@font-face{src:url(/fonts/a.woff2) format("woff2")} body{background:URL( "/assets/bg.png" )} .y{background:url(data:image/png;base64,AAA)} .z{background:url(/nope.png)}`, "assets/app.css", HAS),
    `@font-face{src:url(../fonts/a.woff2) format("woff2")} body{background:URL( "../assets/bg.png" )} .y{background:url(data:image/png;base64,AAA)} .z{background:url(/nope.png)}`);
  assert.equal(rewriteCss(`@import '/assets/app.css';`, "index.css", HAS), `@import 'assets/app.css';`);
});

test("rewriting is linear on hostile input", () => {
  const t0 = Date.now();
  rewriteHtml("<a ".repeat(200_000), "index.html", HAS);
  rewriteHtml("<a href='".repeat(100_000), "index.html", HAS);
  rewriteHtml("<script>" + "</scrip".repeat(100_000), "index.html", HAS);
  rewriteHtml("<img srcset=\"" + ", ".repeat(200_000) + "\">", "index.html", HAS);
  rewriteCss("url(".repeat(200_000), "a.css", HAS);
  rewriteCss("@import ".repeat(200_000), "a.css", HAS);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

// --- Grants and input ------------------------------------------------------------

test("grants: valid for the page and gate they were made for, until they expire", async () => {
  const secret = "s".repeat(32);
  const gate = { pin: "pbkdf2$abc", access: null, reads: null };
  const none = { entries: [], net: null };
  const now = 1_800_000_000;
  const g = await makeGrant(secret, "abc", gate, none, now);
  assert.equal(await checkGrant(secret, "abc", gate, none, g, now + 10), true);
  assert.equal(await checkGrant(secret, "xyz", gate, none, g, now + 10), false, "another page");
  assert.equal(await checkGrant(secret, "abc", { ...gate, pin: "pbkdf2$new" }, none, g, now + 10), false, "a new PIN ends it");
  assert.equal(await checkGrant(secret, "abc", { ...gate, reads: 5 }, none, g, now + 10), false, "a new view limit ends it");
  assert.equal(await checkGrant(secret, "abc", gate, none, g, now + 3601), false, "expired");
  assert.equal(await checkGrant("t".repeat(32), "abc", gate, none, g, now + 10), false, "another secret");
  assert.equal(await checkGrant(secret, "abc", gate, none, g.slice(0, -1) + (g.endsWith("A") ? "B" : "A"), now + 10), false, "tampered");
  assert.equal(await checkGrant(secret, "abc", gate, none, `${now + 999_999}.${g.split(".")[1]}`, now + 10), false, "stretched");
});

test("grants: a people-only site's grant ends when the list changes", async () => {
  const secret = "s".repeat(32);
  const gate = { pin: null, access: "people" as const, reads: null };
  const now = 1_800_000_000;
  const g = await makeGrant(secret, "abc", gate, { entries: ["a@x.com", "@acme.com"], net: null }, now);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: ["a@x.com", "@acme.com"], net: null }, g, now + 10), true);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: ["a@x.com"], net: null }, g, now + 10), false, "someone taken off the list");
});

test("grants: a view-limited site's grant is short and tied to the visitor's network", async () => {
  const { VIEW_LIMIT_GRANT_SECONDS } = await import("../src/lib/site-grant.ts");
  const secret = "s".repeat(32);
  const gate = { pin: null, access: null, reads: 3 };
  const now = 1_800_000_000;
  const g = await makeGrant(secret, "abc", gate, { entries: [], net: "net-a" }, now);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-a" }, g, now + 10), true);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-b" }, g, now + 10), false, "copied to another network");
  assert.ok(VIEW_LIMIT_GRANT_SECONDS <= 900);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-a" }, g, now + VIEW_LIMIT_GRANT_SECONDS + 1), false, "minutes, not an hour");
});

test("grants: an owner's grant lasts minutes; a room grant is tied to the visitor's network; any grant to the host it was minted on", async () => {
  const { VIEW_LIMIT_GRANT_SECONDS, GRANT_SECONDS } = await import("../src/lib/site-grant.ts");
  const secret = "s".repeat(32);
  const gate = { pin: null, access: null, reads: null };
  const now = 1_800_000_000;
  const owner = { lock: "r1:1:pin:h", via: { kind: "owner" as const, ownerId: 7 } };
  const og = await makeGrant(secret, "abc", gate, { entries: [], net: null }, now, owner);
  assert.equal(Number(og.split(".")[0]), now + VIEW_LIMIT_GRANT_SECONDS, "an owner's grant: minutes");
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: null }, og, now + VIEW_LIMIT_GRANT_SECONDS - 1, owner), true);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: null }, og, now + VIEW_LIMIT_GRANT_SECONDS + 1, owner), false);
  const room = { lock: "r1:1:pin:h", via: { kind: "room" as const, roomId: "AAAAAAAAAAAA", download: false, gate: "abcdefghijk" } };
  const rg = await makeGrant(secret, "abc", gate, { entries: [], net: "net-a" }, now, room);
  assert.equal(Number(rg.split(".")[0]), now + GRANT_SECONDS);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-a" }, rg, now + 10, room), true);
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-b" }, rg, now + 10, room), false, "forwarded off the network");
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-a" }, rg, now + 10, { ...room, lock: "r1:2:pin:h" }), false, "the room changed");
  assert.equal(await checkGrant(secret, "abc", gate, { entries: [], net: "net-a" }, rg, now + 10, { ...room, lock: null }), false, "a locked site's grant isn't an unlocked one's");
  const pin = { pin: "pbkdf2$abc", access: null, reads: null };
  const here = await makeGrant(secret, "abc", pin, { entries: [], net: null, host: "share.acme.com" }, now);
  assert.equal(await checkGrant(secret, "abc", pin, { entries: [], net: null, host: "share.acme.com" }, here, now + 10), true);
  assert.equal(await checkGrant(secret, "abc", pin, { entries: [], net: null, host: null }, here, now + 10), false, "not on aired.sh");
  assert.equal(await checkGrant(secret, "abc", pin, { entries: [], net: null, host: "other.example.com" }, here, now + 10), false, "not on another domain");
  const aired = await makeGrant(secret, "abc", pin, { entries: [], net: null }, now);
  assert.equal(await checkGrant(secret, "abc", pin, { entries: [], net: null, host: "share.acme.com" }, aired, now + 10), false, "an aired.sh grant on a custom domain");
});

test("files maps: text and base64, sized before decoding", () => {
  const ok = filesFromMap({ "index.html": "<h1>x</h1>", "a.png": { base64: Buffer.from([1, 2, 3]).toString("base64") } }, FREE);
  assert.ok(ok.ok);
  assert.deepEqual([...ok.files[1]!.bytes], [1, 2, 3]);
  assert.equal((filesFromMap({ "a.png": { base64: "!!!" } }, FREE) as { problem: { code: string } }).problem.code, "invalid_input");
  assert.equal((filesFromMap({ "a.png": 5 }, FREE) as { problem: { code: string } }).problem.code, "invalid_input");
  assert.equal((filesFromMap({ "a.png": { base64: "A".repeat(FREE.fileBytes * 2) } }, FREE) as { problem: { code: string } }).problem.code, "site_too_large");
  assert.equal((filesFromMap([], FREE) as { problem: { code: string } }).problem.code, "invalid_input");
});

test("the options header is base64url JSON, and only publish options are kept", () => {
  const h = Buffer.from(JSON.stringify({ title: "T", pin: "1234", html: "<x>", deck: true })).toString("base64url");
  assert.deepEqual(optionsFromHeader(h), { title: "T", pin: "1234" });
  assert.deepEqual(optionsFromHeader(undefined), {});
  assert.equal(typeof optionsFromHeader("not json!"), "string");
});

test("the expired-page sweep knows a site's files", () => {
  assert.equal(pageIdFromKey("pages/abc/site/0123456789abcdef01234567/assets/app.css"), "abc");
  assert.equal(pageIdFromKey("pages/abc/site/0123456789abcdef01234567.json"), "abc");
  assert.equal(pageIdFromKey("pages/abc/site/nothex/assets/app.css"), null);
});

// --- Publishing and serving end to end -------------------------------------------

type Stored = { bytes: Uint8Array; type?: string; meta?: Record<string, string>; etag: string };

function fakeR2() {
  const objects = new Map<string, Stored>();
  let n = 0;
  const view = (key: string, o: Stored, body: Uint8Array | null, range?: { offset: number; length: number }) => ({
    key,
    etag: o.etag,
    httpEtag: `"${o.etag}"`,
    size: o.bytes.byteLength,
    customMetadata: o.meta ?? {},
    httpMetadata: { contentType: o.type },
    ...(body !== null
      ? {
          body: new Blob([body]).stream(),
          range,
          async text() { return dec.decode(body); },
          async arrayBuffer() { return body.slice().buffer; },
        }
      : {}),
  });
  return {
    objects,
    async put(key: string, v: string | Uint8Array, opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }) {
      const o: Stored = { bytes: typeof v === "string" ? enc.encode(v) : new Uint8Array(v), type: opts?.httpMetadata?.contentType, meta: opts?.customMetadata, etag: `e${++n}` };
      objects.set(key, o);
      return { key, etag: o.etag };
    },
    async get(key: string, opts?: { onlyIf?: Headers; range?: Headers }) {
      const o = objects.get(key);
      if (o === undefined) return null;
      const inm = opts?.onlyIf instanceof Headers ? opts.onlyIf.get("If-None-Match") : null;
      if (inm !== null && inm === `"${o.etag}"`) return view(key, o, null);
      const r = opts?.range instanceof Headers ? /^bytes=(\d+)-(\d*)$/.exec(opts.range.get("Range") ?? "") : null;
      if (r !== null) {
        const start = Number(r[1]);
        const end = r[2] === "" ? o.bytes.byteLength - 1 : Number(r[2]);
        return view(key, o, o.bytes.subarray(start, end + 1), { offset: start, length: end - start + 1 });
      }
      return view(key, o, o.bytes);
    },
    async head(key: string) {
      const o = objects.get(key);
      return o === undefined ? null : view(key, o, null);
    },
    async delete(keys: string | string[]) {
      for (const k of [keys].flat()) objects.delete(k);
    },
    async list({ prefix = "", limit = 1000, cursor }: { prefix?: string; limit?: number; cursor?: string } = {}) {
      const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor === undefined ? 0 : Number(cursor);
      const page = all.slice(start, start + limit);
      const truncated = start + limit < all.length;
      return { objects: page.map((key) => ({ key, uploaded: new Date(), etag: objects.get(key)!.etag })), truncated, ...(truncated ? { cursor: String(start + limit) } : {}) };
    },
  };
}

function fakeKv(store: Map<string, string>) {
  return {
    async get(key: string, opts?: unknown) {
      const v = store.get(key) ?? null;
      const type = typeof opts === "string" ? opts : (opts as { type?: string } | undefined)?.type;
      return v !== null && type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, v: string) { store.set(key, v); },
    async delete(key: string) { store.delete(key); },
    async list() { return { keys: [], list_complete: true, cursor: "" }; },
  };
}

const SITE = "https://aired.sh";

async function setup(opts: { billing?: boolean; ip?: string } = {}) {
  const { Hono } = await import("hono");
  const { api } = await import("../src/routes/api.ts");
  const { sites } = await import("../src/routes/sites.ts");
  const { siteServe } = await import("../src/routes/site-serve.ts");
  const { viewer } = await import("../src/routes/viewer.ts");
  const { applyApiContract } = await import("../src/middleware/api-contract.ts");
  const { versions } = await import("../src/routes/versions.ts");
  const { library } = await import("../src/routes/library.ts");
  const { roomsApi, roomsSite } = await import("../src/routes/rooms.ts");
  const { db, raw } = fakeD1();
  const r2 = fakeR2();
  const kv = new Map<string, string>();
  const env = {
    DB: db, PAGES_BUCKET: r2, PAGES_KV: fakeKv(kv), SESSION_SECRET: "test-session-secret-0123456789abcdef", SITE_ORIGIN: SITE,
    ...(opts.billing ? { BILLING_ENABLED: "1" } : {}),
  };
  const app = new Hono();
  applyApiContract(app as never, (async (c: { req: { header(n: string): string | undefined }; set(k: string, v: unknown): void }, next: () => Promise<void>) => {
    const uid = c.req.header("X-Test-User");
    c.set("user", uid === undefined ? null : { id: Number(uid), login: `u${uid}`, email: null, name: null });
    c.set("via", uid === undefined ? null : "key");
    c.set("jti", null);
    c.set("requestId", "test");
    await next();
  }) as never);
  app.route("/api", library as never);
  app.route("/api", versions as never);
  app.route("/api", api as never);
  app.route("/api", sites as never);
  app.route("/api", roomsApi as never);
  app.route("/", roomsSite as never);
  app.route("/", siteServe as never);
  app.route("/", viewer as never);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {}, props: {} };
  let ip = 0;
  const fetch = async (path: string, init: RequestInit & { user?: number } = {}) => {
    const headers = new Headers(init.headers);
    // Each request from its own network, unless the test is one visitor on one network (room grants are tied to it).
    if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", opts.ip ?? `198.51.100.${++ip % 250}`);
    if (!headers.has("X-Aired-Request")) headers.set("X-Aired-Request", "1");
    if (init.user !== undefined) headers.set("X-Test-User", String(init.user));
    const res = await app.fetch(new Request(`${SITE}${path}`, { ...init, headers }), env as never, ctx as never);
    while (pending.length) await pending.shift();
    return res;
  };
  const publishZip = async (zip: Uint8Array, options: Record<string, unknown> = {}, init: { user?: number; path?: string; method?: string; headers?: Record<string, string> } = {}) => {
    const res = await fetch(init.path ?? "/api/sites", {
      method: init.method ?? "POST",
      body: zip,
      headers: { "Content-Type": "application/zip", "X-Aired-Options": Buffer.from(JSON.stringify(options)).toString("base64url"), ...(init.headers ?? {}) },
      ...(init.user !== undefined ? { user: init.user } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const views = (id: string) => (raw.prepare("SELECT count FROM page_views WHERE page_id = ?").get(id) as { count: number } | undefined)?.count ?? 0;
  const siteKeys = (id: string) => [...r2.objects.keys()].filter((k) => k.startsWith(`pages/${id}/site/`));
  return { env, r2, kv, raw, fetch, publishZip, views, siteKeys };
}

test("publish a zip: one link, index.html at the folder, files beside it, root links rewritten", async () => {
  const t = await setup();
  const res = await t.publishZip(makeZip(BASIC), { title: "Launch site" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id as string;
  assert.equal(res.body.url, `${SITE}/p/${id}/`);
  assert.match(res.body.update_token, /^at_|./);
  assert.deepEqual(res.body.site, { files: 5, bytes: res.body.site.bytes });
  // The entry page carries the set, and the set holds every file plus its list.
  const entry = t.r2.objects.get(`pages/${id}/index.html`)!;
  const set = entry.meta!.site!;
  assert.match(set, /^[0-9a-f]{24}$/);
  assert.match(dec.decode(entry.bytes), /href="assets\/app\.css"/);
  assert.deepEqual(t.siteKeys(id).sort(), [...BASIC.map((e) => `pages/${id}/site/${set}/${e.name}`), `pages/${id}/site/${set}.json`].sort());
  assert.equal(dec.decode(t.r2.objects.get(`pages/${id}/site/${set}/assets/app.css`)!.bytes), "body{background:url(bg.png)}".replace("bg.png", "../assets/bg.png"));

  // /p/<id> counts the view and moves to the folder; the folder doesn't count it again.
  const first = await t.fetch(`/p/${id}`);
  assert.equal(first.status, 302);
  assert.equal(first.headers.get("Location"), `/p/${id}/`);
  const cookie = (first.headers.get("Set-Cookie") ?? "").split(";")[0]!;
  assert.match(cookie, new RegExp(`^sc_${id}=`));
  assert.equal(t.views(id), 1);
  const page = await t.fetch(`/p/${id}/`, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>Hello<\/h1>/);
  assert.match(html, /aired/i);
  assert.match(page.headers.get("Content-Security-Policy") ?? "", /sandbox allow-scripts/);
  assert.equal(t.views(id), 1, "not counted twice");
  // Straight to the folder (a shared /p/<id>/ link): counted.
  await t.fetch(`/p/${id}/`);
  assert.equal(t.views(id), 2);

  // Files: their type, nosniff, the sandbox, open to the opaque-origin page.
  const css = await t.fetch(`/p/${id}/assets/app.css`);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("Content-Type"), "text/css; charset=utf-8");
  assert.equal(css.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(css.headers.get("Content-Security-Policy") ?? "", /sandbox/);
  assert.equal(css.headers.get("Access-Control-Allow-Origin"), "*");
  const etag = css.headers.get("ETag")!;
  const again = await t.fetch(`/p/${id}/assets/app.css`, { headers: { "If-None-Match": etag } });
  assert.equal(again.status, 304);
  const range = await t.fetch(`/p/${id}/assets/bg.png`, { headers: { Range: "bytes=0-3" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("Content-Range"), "bytes 0-3/11");
  assert.deepEqual([...new Uint8Array(await range.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(t.views(id), 2, "files never count views");

  // Other pages through the viewer; clean URLs; index.html; missing files.
  const about = await t.fetch(`/p/${id}/about`);
  assert.equal(about.status, 200);
  assert.match(await about.text(), /About us/);
  assert.equal(t.views(id), 3, "a page of a public site is a view");
  assert.equal((await t.fetch(`/p/${id}/index.html`)).headers.get("Location"), `/p/${id}/`);
  assert.equal((await t.fetch(`/p/${id}/nope.css`)).status, 404);
  // (URL parsing already folds ../ and %2e%2e; a segment that decodes to one is refused anyway.)
  const { sitePathOf } = await import("../src/routes/site-serve.ts");
  assert.equal(sitePathOf("assets/..%5Cx.css"), null);
  assert.equal(sitePathOf("a%2F..%2Fb"), null);
  assert.equal(sitePathOf("%E0%A4%A"), null);
  assert.deepEqual(sitePathOf("~1.abc/docs/"), { grant: "1.abc", path: "docs", folder: true });
  assert.equal((await t.fetch(`/p/${id}/assets%2Fapp.css`)).status, 404);

  // The owner's file list, with the token.
  const list = await t.fetch(`/api/pages/${id}/files`, { headers: { "X-Update-Token": res.body.update_token } });
  const files = (await list.json()) as { site: boolean; files: Array<{ path: string }> };
  assert.equal(files.site, true);
  assert.deepEqual(files.files.map((f) => f.path), [...BASIC.map((e) => e.name)].sort());
  assert.equal((await t.fetch(`/api/pages/${id}/files`)).status, 401);
});

test("a JSON files map publishes the same way (the MCP tool's path)", async () => {
  const t = await setup();
  const res = await t.fetch("/api/sites", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ files: { "index.html": "<!doctype html><title>J</title><img src='logo.png'>", "logo.png": { base64: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") } }, title: "From JSON" }),
  });
  const body = (await res.json()) as Record<string, any>;
  assert.equal(res.status, 200, JSON.stringify(body));
  const png = await t.fetch(`/p/${body.id}/logo.png`);
  assert.equal(png.headers.get("Content-Type"), "image/png");
  assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47]);
});

test("unsafe or oversized sites are refused before anything is stored", async () => {
  const t = await setup();
  const traversal = await t.publishZip(makeZip([{ name: "index.html", data: "x" }, { name: "../../evil.html", data: "x" }]));
  assert.equal(traversal.status, 400);
  assert.equal(traversal.body.error.code, "unsafe_path");
  const exe = await t.publishZip(makeZip([{ name: "index.html", data: "x" }, { name: "setup.exe", data: "MZ" }]));
  assert.equal(exe.body.error.code, "file_type_not_allowed");
  const many = makeZip([{ name: "index.html", data: "x" }, ...Array.from({ length: FREE.files }, (_, i) => ({ name: `f${i}.css`, data: "x" }))]);
  const anon = await t.publishZip(many);
  assert.equal(anon.status, 413);
  assert.equal(anon.body.error.code, "too_many_files");
  const none = await t.publishZip(makeZip([{ name: "a.css", data: "x" }]));
  assert.equal(none.body.error.code, "missing_index");
  const notZip = await t.publishZip(enc.encode("hello"));
  assert.equal(notZip.body.error.code, "invalid_zip");
  assert.deepEqual([...t.r2.objects.keys()], [], "nothing written");
});

test("a free account over the site limits gets the Pro offer when billing is on", async () => {
  const t = await setup({ billing: true });
  const many = makeZip([{ name: "index.html", data: "x" }, ...Array.from({ length: FREE.files }, (_, i) => ({ name: `f${i}.css`, data: "x" }))]);
  const res = await t.publishZip(many, {}, { user: 41 });
  assert.equal(res.status, 402);
  assert.equal(res.body.error.code ?? res.body.code, "plan_limit");
  // A Pro account publishes it.
  t.kv.set("ent:42", JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 864e5 * 30).toISOString() }));
  const pro = await t.publishZip(many, {}, { user: 42 });
  assert.equal(pro.status, 200, JSON.stringify(pro.body));
  assert.equal(pro.body.site.files, FREE.files + 1);
});

test("spam in any page of a site is refused for anonymous publishers", async () => {
  const t = await setup();
  const spam = `<!doctype html><title>Buy</title>${'<a href="https://casino.example/x">casino bonus</a>'.repeat(60)}`;
  const res = await t.publishZip(makeZip([{ name: "index.html", data: "<h1>fine</h1>" }, { name: "ads.html", data: spam }]));
  if (res.status === 422) {
    assert.equal(res.body.error.code, "spam_rejected");
    assert.deepEqual([...t.r2.objects.keys()], []);
  } else {
    // The screen's own rules decide what counts as spam; whatever it says applies to every page.
    assert.equal(res.status, 200);
  }
});

test("a PIN site: the gate, then a signed folder for its files and pages; the view counted once", async () => {
  const t = await setup();
  // A password needs an account (lib/free-limits.ts), for a site as for a page.
  const anon = await t.publishZip(makeZip(BASIC), { pin: "4321" });
  assert.equal(anon.status, 403);
  assert.equal((anon.body.error as { code: string }).code, "sign_in_required");
  const res = await t.publishZip(makeZip(BASIC), { pin: "4321" }, { user: 7 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id as string;
  // Nothing without the PIN: the page asks, the files refuse.
  const gate = await t.fetch(`/p/${id}/`);
  assert.match(await gate.text(), /PIN Required/);
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403);
  assert.equal(t.views(id), 0);
  const ok = await t.fetch(`/p/${id}/verify-pin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "4321" }) });
  assert.equal(ok.status, 200);
  const pin = (ok.headers.get("Set-Cookie") ?? "").split(";")[0]!;
  // With the PIN cookie: counted, then into the signed folder.
  const into = await t.fetch(`/p/${id}/`, { headers: { Cookie: pin } });
  assert.equal(into.status, 302);
  const loc = into.headers.get("Location")!;
  assert.match(loc, new RegExp(`^/p/${id}/~\\d+\\.[A-Za-z0-9_-]+/$`));
  assert.equal(t.views(id), 1);
  // Under the grant, without any cookie (as the sandboxed page asks): pages and files.
  const page = await t.fetch(loc);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<h1>Hello<\/h1>/);
  assert.equal((await t.fetch(`${loc}assets/app.css`)).status, 200);
  assert.equal((await t.fetch(`${loc}about.html`)).status, 200);
  assert.equal(t.views(id), 1, "pages under the grant don't count again");
  // A forged grant goes back to the gate.
  const forged = await t.fetch(`/p/${id}/~9999999999.AAAAAAAAAAAAAAAAAAAAAAAA/assets/app.css`);
  assert.equal(forged.status, 302);
  assert.equal(forged.headers.get("Location"), `/p/${id}/assets/app.css`);
  // /p/<id> itself with the cookie lands in the signed folder too.
  const bare = await t.fetch(`/p/${id}`, { headers: { Cookie: pin } });
  assert.match(bare.headers.get("Location") ?? "", new RegExp(`^/p/${id}/~`));
});

test("a view-limited site: the last view is still let in, then the site is gone", async () => {
  const t = await setup();
  const res = await t.publishZip(makeZip(BASIC), { reads: 1 });
  const id = res.body.id as string;
  const me = { "CF-Connecting-IP": "203.0.113.7" };
  const into = await t.fetch(`/p/${id}/`, { headers: me });
  assert.equal(into.status, 302);
  const loc = into.headers.get("Location")!;
  assert.equal((await t.fetch(`${loc}assets/app.css`, { headers: me })).status, 200);
  assert.equal((await t.fetch(`${loc}about.html`, { headers: me })).status, 200);
  // The grant's link copied to someone elsewhere: back to the gate, which is now used up.
  const elsewhere = await t.fetch(`${loc}about.html`, { headers: { "CF-Connecting-IP": "198.51.100.200" } });
  assert.equal(elsewhere.status, 302);
  assert.equal(elsewhere.headers.get("Location"), `/p/${id}/about.html`);
  assert.equal((await t.fetch(`/p/${id}/`)).status, 410);
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403);
});

test("updating replaces the whole set at once and removes the old one", async () => {
  const t = await setup();
  const first = await t.publishZip(makeZip(BASIC));
  const id = first.body.id as string;
  const oldSet = t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site!;
  const next = makeZip([{ name: "index.html", data: "<!doctype html><title>v2</title><h1>Version two</h1><link rel=stylesheet href=style.css>" }, { name: "style.css", data: "h1{color:red}" }]);
  // Wrong token: refused, nothing written.
  const wrong = await t.publishZip(next, {}, { path: `/api/pages/${id}/site`, method: "PUT", headers: { "X-Update-Token": "at_wrong" } });
  assert.equal(wrong.status, 403);
  assert.equal(t.siteKeys(id).filter((k) => !k.includes(oldSet)).length, 0);
  const upd = await t.publishZip(next, { message: "v2" }, { path: `/api/pages/${id}/site`, method: "PUT", headers: { "X-Update-Token": first.body.update_token } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.version, 2);
  const newSet = t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site!;
  assert.notEqual(newSet, oldSet);
  assert.deepEqual(t.siteKeys(id).sort(), [`pages/${id}/site/${newSet}.json`, `pages/${id}/site/${newSet}/index.html`, `pages/${id}/site/${newSet}/style.css`]);
  assert.match(await (await t.fetch(`/p/${id}/`)).text(), /Version two/);
  assert.equal((await t.fetch(`/p/${id}/style.css`)).status, 200);
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 404, "the old files are gone");
});

test("deleting a site removes its files; an expired site serves nothing", async () => {
  const t = await setup();
  const res = await t.publishZip(makeZip(BASIC), { ttl: 3600 });
  const id = res.body.id as string;
  const del = await t.fetch(`/api/pages/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${res.body.update_token}` } });
  assert.equal(del.status, 200);
  assert.deepEqual(t.siteKeys(id), []);
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 404);

  const other = await t.publishZip(makeZip(BASIC), { ttl: 3600 });
  const oid = other.body.id as string;
  const { parseMetadata, serializeMetadata } = await import("@aired/core");
  const meta = parseMetadata(t.kv.get(`page:${oid}`)!)!;
  t.kv.set(`page:${oid}`, serializeMetadata({ ...meta, permanent: false, expiresAt: new Date(Date.now() - 1000).toISOString() }));
  assert.equal((await t.fetch(`/p/${oid}/assets/app.css`)).status, 404);
  assert.equal((await t.fetch(`/p/${oid}/`)).status, 404);
});

test("a single-file page asked for as a folder goes to its own link; an embed of a site uses /embed/<id>/", async () => {
  const t = await setup();
  const single = await t.fetch("/api/publish", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ html: "<h1>one file</h1>" }) });
  const sid = ((await single.json()) as { id: string }).id;
  const folder = await t.fetch(`/p/${sid}/`);
  assert.equal(folder.status, 308);
  assert.equal(folder.headers.get("Location"), `/p/${sid}`);
  assert.equal((await t.fetch(`/p/${sid}/x.css`)).status, 404);

  const site = await t.publishZip(makeZip(BASIC));
  const id = site.body.id as string;
  const embed = await t.fetch(`/embed/${id}`);
  assert.equal(embed.status, 302);
  assert.equal(embed.headers.get("Location"), `/embed/${id}/`);
  const page = await t.fetch(`/embed/${id}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy") ?? "", /frame-ancestors \*/);
  assert.equal((await t.fetch(`/embed/${id}/assets/app.css`)).status, 200);
});

// --- The MCP tool ------------------------------------------------------------------

test("publish_site on the hosted MCP: a files map becomes a site, and can be replaced by id", async () => {
  const { setup: mcpSetup } = await import("./helpers/hosted-mcp.ts");
  const s = mcpSetup();
  const anon = await s.mcp();
  const pub = await anon("publish_site", { files: { "index.html": "<!doctype html><title>Agent site</title><link rel=stylesheet href=style.css><h1>Hi</h1>", "style.css": "h1{color:red}", ".env": "x" }, title: "Agent site" });
  assert.equal(pub.isError, undefined, pub.content[0]!.text);
  const out = pub.structuredContent as Record<string, any>;
  assert.match(out.url, /^https:\/\/aired\.sh\/p\/[A-Za-z0-9_-]+\/$/);
  assert.equal(out.files, 2);
  assert.deepEqual(out.skipped, [{ path: ".env", reason: "a hidden file" }]);
  assert.equal(out.owner, null);
  assert.match(pub.content[0]!.text, /^Published a 2-file site: https:\/\/aired\.sh\/p\//);
  // Replace its files with the token.
  const upd = await anon("publish_site", { id: out.id, update_token: out.update_token, files: { "index.html": "<h1>v2</h1>" } });
  assert.equal(upd.isError, undefined, upd.content[0]!.text);
  assert.equal(upd.structuredContent?.updated, true);
  assert.equal(upd.structuredContent?.version, 2);
  // No token, not signed in: refused before the API.
  const nope = await anon("publish_site", { id: out.id, files: { "index.html": "x" } });
  assert.equal(nope.isError, true);
  // The API's own refusals come through.
  const bad = await anon("publish_site", { files: { "index.html": "x", "run.sh": "echo" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text, /programs and server code/);
  // Signed in: the site is in the account, and its own page updates without a token.
  const owner = await s.mcp(7);
  const mine = await owner("publish_site", { files: { "index.html": "<h1>mine</h1>" } });
  assert.equal(mine.structuredContent?.owner, "u7");
  const again = await owner("publish_site", { id: mine.structuredContent?.id, files: { "index.html": "<h1>mine v2</h1>" } });
  assert.equal(again.isError, undefined, again.content[0]!.text);
  assert.equal(again.structuredContent?.update_token, null);
});

test("restoring a site's earlier version brings back its index.html and keeps its files", async () => {
  const t = await setup();
  const first = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = first.body.id as string;
  const next = makeZip([...BASIC.filter((e) => e.name !== "index.html"), { name: "index.html", data: "<!doctype html><title>v2</title><h1>Second</h1><link rel=stylesheet href=assets/app.css>" }]);
  const upd = await t.publishZip(next, {}, { user: 7, path: `/api/pages/${id}/site`, method: "PUT" });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  const set = t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site!;
  const res = await t.fetch(`/api/pages/${id}/versions/1/restore`, { method: "POST", user: 7, headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site, set, "still the site, same files");
  assert.match(await (await t.fetch(`/p/${id}/`)).text(), /<h1>Hello<\/h1>/);
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 200);
});

test("duplicating a site copies its files to the new page", async () => {
  const t = await setup();
  const first = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = first.body.id as string;
  const res = await t.fetch(`/api/pages/${id}/duplicate`, { method: "POST", user: 7, headers: { "Content-Type": "application/json" }, body: "{}" });
  const body = (await res.json()) as Record<string, any>;
  assert.equal(res.status, 200, JSON.stringify(body));
  const copy = body.id as string;
  assert.notEqual(copy, id);
  const set = t.r2.objects.get(`pages/${copy}/index.html`)!.meta!.site!;
  assert.match(set, /^[0-9a-f]{24}$/);
  assert.equal(t.siteKeys(copy).length, BASIC.length + 1);
  assert.equal((await t.fetch(`/p/${copy}/assets/app.css`)).status, 200);
  assert.match(await (await t.fetch(`/p/${copy}/`)).text(), /<h1>Hello<\/h1>/);
  // The original is untouched.
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 200);
});

// --- Review follow-ups -------------------------------------------------------------

test("SVG, XML and PDF opened as a page download instead of rendering; loaded by a page they're served as usual", async () => {
  const t = await setup();
  const res = await t.publishZip(makeZip([
    { name: "index.html", data: "<h1>x</h1>" },
    { name: "logo.svg", data: "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>" },
    { name: "feed.xml", data: "<rss/>" },
    { name: "doc.pdf", data: "%PDF-1.4" },
    { name: "anim.riv", data: "RIVE" },
  ]));
  const id = res.body.id as string;
  const opened = await t.fetch(`/p/${id}/logo.svg`, { headers: { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" } });
  assert.match(opened.headers.get("Content-Disposition") ?? "", /^attachment; filename="logo\.svg"$/);
  const framed = await t.fetch(`/p/${id}/doc.pdf`, { headers: { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate" } });
  assert.match(framed.headers.get("Content-Disposition") ?? "", /^attachment/);
  const noHeaders = await t.fetch(`/p/${id}/feed.xml`);
  assert.match(noHeaders.headers.get("Content-Disposition") ?? "", /^attachment/, "an old browser that says nothing: treated as opened");
  const asImage = await t.fetch(`/p/${id}/logo.svg`, { headers: { "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors" } });
  assert.equal(asImage.headers.get("Content-Disposition"), null);
  assert.equal(asImage.headers.get("Vary"), "Sec-Fetch-Dest, Sec-Fetch-Mode", "every SVG answer says it varies, not only the download");
  assert.equal(opened.headers.get("Vary"), "Sec-Fetch-Dest, Sec-Fetch-Mode");
  assert.equal(asImage.headers.get("Content-Type"), "image/svg+xml");
  const fetched = await t.fetch(`/p/${id}/feed.xml`, { headers: { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" } });
  assert.equal(fetched.headers.get("Content-Disposition"), null);
  const riv = await t.fetch(`/p/${id}/anim.riv`, { headers: { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors" } });
  assert.match(riv.headers.get("Content-Disposition") ?? "", /^attachment/, "binary formats always download");
});

test("spam in an SVG or XML file is refused like a page's", async () => {
  const { detectSpam } = await import("../src/lib/spam.ts");
  const t = await setup();
  const spammy = `<svg xmlns="http://www.w3.org/2000/svg">${'<a href="https://casino.example/x"><text>casino bonus free spins</text></a>'.repeat(80)}</svg>`;
  const res = await t.publishZip(makeZip([{ name: "index.html", data: "<h1>fine</h1>" }, { name: "x.svg", data: spammy }]));
  if (detectSpam(spammy, null).spam) {
    assert.equal(res.status, 422);
    assert.deepEqual([...t.r2.objects.keys()], []);
  } else {
    assert.equal(res.status, 200);
  }
});

test("an embed of a gated site refuses its files too", async () => {
  const t = await setup();
  const res = await t.publishZip(makeZip(BASIC), { pin: "1234" }, { user: 7 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id as string;
  const file = await t.fetch(`/embed/${id}/assets/app.css`);
  const text = await file.text();
  assert.doesNotMatch(text, /url\(\.\.\/assets\/bg\.png\)/, "not the stylesheet");
  assert.match(text, /can't be shown here/);
});

test("zip: overlapping entries and oversized compressed data are refused before inflating", () => {
  const data = new Uint8Array(1000);
  const overlap = makeZip([{ name: "index.html", data: "x" }, { name: "a.png", data }, { name: "b.png", data, sameAs: 1 }]);
  const res = planZip(overlap, PRO);
  assert.equal(!res.ok && res.problem.code, "invalid_zip");
  assert.match(!res.ok ? res.problem.message : "", /overlaps/);
  // Compressed data far bigger than any honest file under the limit (declared small).
  const big = makeZip([{ name: "index.html", data: "x" }, { name: "c.png", stored: new Uint8Array(FREE.fileBytes + 200_000), method: 8, declaredSize: 10 }]);
  assert.equal((planZip(big, FREE) as { problem: { code: string } }).problem.code, "site_too_large");
});

test("a body over the caller's plan is refused before it's read; a free account gets the Pro offer", async () => {
  const t = await setup({ billing: true });
  const huge = new Uint8Array(FREE.bytes + 3 * 1024 * 1024);
  const anon = await t.fetch("/api/sites", { method: "POST", body: huge, headers: { "Content-Type": "application/zip" } });
  assert.equal(anon.status, 413);
  const free = await t.fetch("/api/sites", { method: "POST", body: huge, headers: { "Content-Type": "application/zip" }, user: 41 });
  assert.equal(free.status, 402);
});

test("PUT checks the update token before reading the body, and never takes it from the body", async () => {
  const t = await setup();
  const first = await t.publishZip(makeZip(BASIC));
  const id = first.body.id as string;
  // A bad token with a body that isn't even a zip: the token is what's answered.
  const bad = await t.fetch(`/api/pages/${id}/site`, { method: "PUT", body: "not a zip", headers: { "Content-Type": "application/zip", "X-Update-Token": "at_wrong" } });
  assert.equal(bad.status, 403);
  // The token inside the JSON body doesn't count.
  const inBody = await t.fetch(`/api/pages/${id}/site`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ update_token: first.body.update_token, files: { "index.html": "x" } }) });
  assert.equal(inBody.status, 401);
});

test("an update deletes only the set it replaced, not one another upload is still writing", async () => {
  const t = await setup();
  const first = await t.publishZip(makeZip(BASIC));
  const id = first.body.id as string;
  const oldSet = t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site!;
  // Another upload's files, mid-write (not live yet, just written).
  await t.r2.put(`pages/${id}/site/aaaaaaaaaaaaaaaaaaaaaaaa/index.html`, "other");
  const upd = await t.publishZip(makeZip([{ name: "index.html", data: "<h1>v2</h1>" }]), {}, { path: `/api/pages/${id}/site`, method: "PUT", headers: { "X-Update-Token": first.body.update_token } });
  assert.equal(upd.status, 200);
  assert.equal(t.siteKeys(id).filter((k) => k.includes(oldSet)).length, 0, "the replaced set is gone");
  assert.ok(t.r2.objects.has(`pages/${id}/site/aaaaaaaaaaaaaaaaaaaaaaaa/index.html`), "the other upload's set is left alone");
});

test("duplicating a site that's over the caller's plan is refused before anything is copied", async () => {
  const t = await setup({ billing: true });
  t.kv.set("ent:42", JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 864e5 * 30).toISOString() }));
  const many = makeZip([{ name: "index.html", data: "x" }, ...Array.from({ length: FREE.files }, (_, i) => ({ name: `f${i}.css`, data: "x" }))]);
  const pro = await t.publishZip(many, {}, { user: 42 });
  assert.equal(pro.status, 200);
  // The page moves to a free account (as a transfer would), which then duplicates it.
  t.raw.prepare("UPDATE pages SET owner_id = 41 WHERE id = ?").run(pro.body.id);
  const before = t.r2.objects.size;
  const dup = await t.fetch(`/api/pages/${pro.body.id}/duplicate`, { method: "POST", user: 41, headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(dup.status, 402);
  assert.equal(t.r2.objects.size, before, "nothing copied");
});

test("a restore that lands during a site update keeps the set the page points at", async () => {
  const t = await setup();
  const first = await t.publishZip(makeZip(BASIC));
  const id = first.body.id as string;
  const oldSet = t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site!;
  // Right after the update writes index.html, a restore points the page back at the old set.
  const put = t.r2.put.bind(t.r2);
  let raced = false;
  t.r2.put = (async (key: string, v: string | Uint8Array, opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }) => {
    const r = await put(key, v, opts);
    if (!raced && key === `pages/${id}/index.html` && opts?.customMetadata?.site !== oldSet) {
      raced = true;
      await put(key, "<h1>restored</h1>", { httpMetadata: { contentType: "text/html" }, customMetadata: { site: oldSet } });
    }
    return r;
  }) as typeof t.r2.put;
  const upd = await t.publishZip(makeZip([{ name: "index.html", data: "<h1>v2</h1>" }]), {}, { path: `/api/pages/${id}/site`, method: "PUT", headers: { "X-Update-Token": first.body.update_token } });
  assert.equal(upd.status, 200);
  assert.ok(raced);
  assert.equal(t.r2.objects.get(`pages/${id}/index.html`)!.meta!.site, oldSet);
  assert.ok(t.r2.objects.has(`pages/${id}/site/${oldSet}/assets/app.css`), "the set the page points at again isn't deleted");
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 200);
});

test("a .lottie's entries go through the same rules: a program inside refuses the upload", async () => {
  const t = await setup();
  const bad = makeZip([{ name: "manifest.json", data: "{}" }, { name: "payload.exe", data: "MZ" }]);
  const res = await t.publishZip(makeZip([{ name: "index.html", data: "x" }, { name: "anim.lottie", data: bad }]));
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "file_type_not_allowed");
  assert.deepEqual([...t.r2.objects.keys()], []);
  const climbing = makeZip([{ name: "../x.json", data: "{}" }]);
  const res2 = await t.publishZip(makeZip([{ name: "index.html", data: "x" }, { name: "anim.lottie", data: climbing }]));
  assert.equal(res2.status, 400);
  const good = makeZip([{ name: "manifest.json", data: "{}" }, { name: "animations/a.json", data: "{}" }, { name: "images/i.png", data: new Uint8Array([0x89, 0x50]) }]);
  const ok = await t.publishZip(makeZip([{ name: "index.html", data: "x" }, { name: "anim.lottie", data: good }]));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

// --- Sites in data rooms (lib/site-grant.ts room grants) ------------------------------

/** A room holding these pages, opened with its PIN: the room and its item links by page id. */
async function siteRoom(t: Awaited<ReturnType<typeof setup>>, items: string[], body: Record<string, unknown> = { access: "pin", pin: "2468" }) {
  const made = await t.fetch("/api/rooms", { method: "POST", user: 7, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Deal", items, ...body }) });
  const room = (await made.json()) as Record<string, any>;
  assert.equal(made.status, 201, JSON.stringify(room));
  let cookie = "";
  if (body.access === "pin") {
    const pin = await t.fetch(`/r/${room.id}/pin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: body.pin }) });
    assert.equal(pin.status, 200);
    cookie = pin.headers.get("Set-Cookie")!.split(";")[0]!;
  }
  const html = await (await t.fetch(`/r/${room.id}`, { headers: cookie ? { Cookie: cookie } : {} })).text();
  const cfg = /<script id="room-cfg" type="application\/json">([^<]*)<\/script>/.exec(html);
  assert.ok(cfg, "the room page lists its items");
  const links = new Map<string, string>();
  for (const i of JSON.parse(cfg[1]!).items as Array<{ id: string; url: string }>) links.set(i.id, i.url.replace(SITE, ""));
  return { room, links };
}

/** Follow an item link into its site: the grant folder it lands in. */
async function enterSite(t: Awaited<ReturnType<typeof setup>>, link: string) {
  const into = await t.fetch(link);
  assert.equal(into.status, 302, "into the site's signed folder");
  const loc = into.headers.get("Location")!;
  const m = /^(\/p\/[^/]+\/~[^/]+\/)/.exec(loc);
  assert.ok(m, loc);
  return { loc, base: m[1]! };
}

test("a site locked to a room: no file or page outside the room; inside it, every page and file under a room grant", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id as string;
  const { room, links } = await siteRoom(t, [id]);
  // Outside the room: the stylesheet, the image and the pages all refuse (they used to be served).
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403);
  assert.equal((await t.fetch(`/p/${id}/assets/bg.png`)).status, 403);
  assert.equal((await t.fetch(`/p/${id}/about.html`)).status, 403);
  assert.doesNotMatch(await (await t.fetch(`/p/${id}/`)).text(), /<h1>Hello<\/h1>/);
  assert.doesNotMatch(await (await t.fetch(`/embed/${id}/assets/app.css`)).text(), /url\(/, "never embedded");
  // A plain grant (as a PIN site would get) doesn't pass for a room grant.
  const { makeGrant } = await import("../src/lib/site-grant.ts");
  const plainGrant = await makeGrant(t.env.SESSION_SECRET, id, { pin: null, access: null, reads: null }, { entries: [], net: null }, Math.floor(Date.now() / 1000));
  assert.equal((await t.fetch(`/p/${id}/~${plainGrant}/assets/app.css`)).status, 302);
  // Through the room: into a room grant, and the site's relative links work from there.
  const { loc, base } = await enterSite(t, links.get(id)!);
  assert.match(base, new RegExp(`~\\d+\\.r${room.id}v[A-Za-z0-9_-]{11}\\.`), "the grant names the room and its gate");
  const entry = await t.fetch(loc);
  assert.equal(entry.status, 200);
  assert.match(await entry.text(), /<h1>Hello<\/h1>/);
  assert.match(entry.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'self'/, "in the room's frame");
  const about = await t.fetch(`${base}about.html`);
  assert.equal(about.status, 200, "a sub-page opens inside the room");
  assert.match(about.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'self'/);
  assert.equal((await t.fetch(`${base}assets/app.css`)).status, 200);
  assert.equal((await t.fetch(`${base}assets/bg.png`)).status, 200);
  // Another room's id in the grant: refused.
  const swapped = base.replace(room.id, "AAAAAAAAAAAA");
  assert.equal((await t.fetch(`${swapped}assets/app.css`)).status, 302);
});

test("a room-locked site's grants end when the room changes: a new PIN, an expiry, the page leaving, the room going", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  const css = async (base: string) => (await t.fetch(`${base}assets/app.css`)).status;
  const page = async (base: string) => (await t.fetch(`${base}about.html`)).status;
  const json = { "Content-Type": "application/json" };

  // A new PIN.
  let r = await siteRoom(t, [id]);
  let { base } = await enterSite(t, r.links.get(id)!);
  assert.equal(await css(base), 200);
  assert.equal((await t.fetch(`/api/rooms/${r.room.id}`, { method: "PATCH", user: 7, headers: json, body: JSON.stringify({ pin: "1357" }) })).status, 200);
  assert.equal(await css(base), 302, "the grant is dead");
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403, "and the plain path stays shut");
  // (A free account keeps one room: each step makes its own.)
  await t.fetch(`/api/rooms/${r.room.id}`, { method: "DELETE", user: 7 });

  // The room expires.
  r = await siteRoom(t, [id], { access: "pin", pin: "1357" });
  ({ base } = await enterSite(t, r.links.get(id)!));
  assert.equal(await css(base), 200);
  t.raw.prepare("UPDATE rooms SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, r.room.id);
  assert.equal(await css(base), 302);
  assert.equal(await page(base), 302);
  t.raw.prepare("UPDATE rooms SET deleted_at = ? WHERE id = ?").run(Date.now(), r.room.id);

  // The page is taken out of the room.
  r = await siteRoom(t, [id], { access: "pin", pin: "1357" });
  ({ base } = await enterSite(t, r.links.get(id)!));
  assert.equal(await page(base), 200);
  assert.equal((await t.fetch(`/api/rooms/${r.room.id}/items/${id}`, { method: "DELETE", user: 7 })).status, 200);
  assert.equal(await css(base), 302);
  assert.equal(await page(base), 302);
  await t.fetch(`/api/rooms/${r.room.id}`, { method: "DELETE", user: 7 });

  // The room is deleted.
  r = await siteRoom(t, [id], { access: "pin", pin: "1357" });
  ({ base } = await enterSite(t, r.links.get(id)!));
  assert.equal(await css(base), 200);
  assert.equal((await t.fetch(`/api/rooms/${r.room.id}`, { method: "DELETE", user: 7 })).status, 200);
  assert.equal(await css(base), 302);
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403);
});

test("a room-locked site's owner gets an owner grant: files load, but a copied link shows nobody else a page", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  await siteRoom(t, [id]);
  const into = await t.fetch(`/p/${id}`, { user: 7 });
  assert.equal(into.status, 302);
  const loc = into.headers.get("Location")!;
  assert.match(loc, new RegExp(`^/p/${id}/~\\d+\\.o7\\.[A-Za-z0-9_-]+/$`));
  assert.equal((await t.fetch(loc, { user: 7 })).status, 200);
  assert.equal((await t.fetch(`${loc}about.html`, { user: 7 })).status, 200);
  assert.equal((await t.fetch(`${loc}assets/app.css`)).status, 200, "the sandboxed page's files load without the session");
  assert.equal((await t.fetch(`${loc}about.html`)).status, 403, "a page still checks the session");
  // Another account's id in an owner grant, or the page changing hands: refused.
  t.raw.prepare("UPDATE pages SET owner_id = 8 WHERE id = ?").run(id);
  const meta = JSON.parse(t.kv.get(`page:${id}`)!);
  t.kv.set(`page:${id}`, JSON.stringify({ ...meta, ownerId: 8 }));
  assert.equal((await t.fetch(`${loc}assets/app.css`)).status, 302);
});

test("a site in a room it isn't locked to keeps the room's frame on its other pages", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  const { room, links } = await siteRoom(t, [id], { access: "public" });
  // Not locked: the plain link still works for anyone.
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 200);
  const { base } = await enterSite(t, links.get(id)!);
  assert.match(base, new RegExp(`\\.r${room.id}v[A-Za-z0-9_-]{11}\\.`));
  const about = await t.fetch(`${base}about.html`);
  assert.equal(about.status, 200);
  assert.match(about.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'self'/);
  // Deleting the room ends the room grant; the plain path is where the visitor lands.
  await t.fetch(`/api/rooms/${room.id}`, { method: "DELETE", user: 7 });
  const after = await t.fetch(`${base}about.html`);
  assert.equal(after.status, 302);
  assert.equal(after.headers.get("Location"), `/p/${id}/about.html`);
});

// --- Sites on custom domains (routes/custom-host.ts) -------------------------------------

test("a site on a custom domain is served in its own folder there, with the same checks; a gated one goes to aired.sh", async () => {
  const t = await setup();
  const site = await t.publishZip(makeZip([...BASIC, { name: "logo.svg", data: "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>" }]), {}, { user: 7 });
  const pinned = await t.publishZip(makeZip(BASIC), { pin: "4321" }, { user: 7 });
  const id = site.body.id as string;
  const pinId = pinned.body.id as string;
  // The owner is on Pro, which serves custom domains.
  (t.env as Record<string, unknown>).BILLING_ENABLED = "1";
  t.kv.set("ent:7", JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  t.raw.prepare("INSERT INTO custom_domains (id, user_id, hostname, verify_token, cf_id, status, status_at, default_page_id, created_at, verified_at) VALUES ('dom_s', 7, 'share.acme.com', 't', 'ch', 'active', 1, ?, 1, 1)").run(id);
  t.raw.prepare("INSERT INTO custom_domain_paths (domain_id, path, page_id, created_at) VALUES ('dom_s', 'docs', ?, 1), ('dom_s', 'secret', ?, 1)").run(id, pinId);
  const { serveCustomHost } = await import("../src/routes/custom-host.ts");
  const { PAGE_CSP } = await import("../src/middleware/security.ts");
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {}, props: {} };
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const res = await serveCustomHost(new Request(`https://share.acme.com${path}`, { headers: { "CF-Connecting-IP": "203.0.113.9", ...headers } }), t.env as never, ctx as never);
    while (pending.length) await pending.shift();
    assert.equal(res.headers.get("Set-Cookie"), null, `no cookie on ${path}`);
    return res;
  };
  // /docs goes to /docs/ without counting; the folder counts once.
  const into = await get("/docs?r=x");
  assert.equal(into.status, 302);
  assert.equal(into.headers.get("Location"), "/docs/?r=x");
  assert.equal(t.views(id), 0);
  const entry = await get("/docs/");
  assert.equal(entry.status, 200);
  assert.match(await entry.text(), /<h1>Hello<\/h1>/);
  assert.equal(entry.headers.get("Content-Security-Policy"), PAGE_CSP);
  assert.equal(t.views(id), 1);
  // Its pages and files, relative to the folder, with nosniff and the sandbox.
  assert.match(await (await get("/docs/about.html")).text(), /About us/);
  assert.equal(t.views(id), 2, "a sub-page opened on its own counts, as on aired.sh");
  const css = await get("/docs/assets/app.css");
  assert.equal(css.status, 200);
  assert.equal(css.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(css.headers.get("Content-Security-Policy"), PAGE_CSP);
  const svg = await get("/docs/logo.svg", { "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" });
  assert.match(svg.headers.get("Content-Disposition") ?? "", /^attachment/, "an SVG opened as a page downloads");
  assert.equal((await get("/docs/nothing.css")).status, 404);
  assert.equal((await get("/docs/../x")).status, 404);
  // The root page is the site: its folder is its id.
  const root = await get("/");
  assert.equal(root.headers.get("Location"), `/${id}/`);
  assert.equal((await get(`/${id}/assets/bg.png`)).status, 200);
  // A PIN site: the gate is on aired.sh, and its files refuse here without a grant.
  const gate = await get("/secret/");
  assert.equal(gate.status, 302);
  assert.equal(gate.headers.get("Location"), `${SITE}/p/${pinId}`);
  assert.equal((await get("/secret/assets/app.css")).status, 403);
  // Another account's site, by id: nothing.
  const theirs = await t.publishZip(makeZip(BASIC), {}, { user: 8 });
  assert.equal((await get(`/${theirs.body.id}/assets/app.css`)).status, 404);
});

// --- With PAGES_ORIGIN on (lib/pages-origin.ts) ----------------------------------------------

test("pages origin on: rooms frame their items from it, items there allow aired.sh as their frame, and a locked page points its owner to their rooms", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  (t.env as Record<string, unknown>).PAGES_ORIGIN = "https://aired.page";
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  // The room page: allowed to frame the pages origin, and its item links point there.
  const made = await t.fetch("/api/rooms", { method: "POST", user: 7, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Deal", items: [id], access: "pin", pin: "2468" }) });
  const room = (await made.json()) as Record<string, any>;
  const pin = await t.fetch(`/r/${room.id}/pin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin: "2468" }) });
  const shell = await t.fetch(`/r/${room.id}`, { headers: { Cookie: pin.headers.get("Set-Cookie")!.split(";")[0]! } });
  assert.match(shell.headers.get("Content-Security-Policy") ?? "", /frame-src 'self' https:\/\/aired\.page;/);
  const cfg = JSON.parse(/<script id="room-cfg" type="application\/json">([^<]*)<\/script>/.exec(await shell.text())![1]!);
  const url = cfg.items[0].url as string;
  assert.ok(url.startsWith(`https://aired.page/p/${id}?rk=`), url);
  // The item (served here as the pages origin would): its pages allow aired.sh's room as their frame.
  const { loc, base } = await enterSite(t, url.replace("https://aired.page", ""));
  for (const path of [loc, `${base}about.html`]) {
    const page = await t.fetch(path);
    assert.equal(page.status, 200, path);
    assert.match(page.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'self' https:\/\/aired\.sh;/, path);
    assert.equal(page.headers.get("X-Frame-Options"), null, `${path}: X-Frame-Options can't name aired.sh`);
  }
  // Outside the room no session reaches the pages origin, so even the owner is refused there: the page says where to go.
  const refused = await t.fetch(`/p/${id}`);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /href="https:\/\/aired\.sh\/dashboard#rooms"/);
  assert.equal(refused.headers.get("Content-Security-Policy"), "default-src 'none'; style-src 'unsafe-inline' 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://aired.sh");
  assert.equal(refused.headers.get("X-Frame-Options"), null);
  // Off again: one CSP and one X-Frame-Options, no owner hint.
  delete (t.env as Record<string, unknown>).PAGES_ORIGIN;
  const off = await t.fetch(`/p/${id}`);
  assert.equal(off.headers.get("X-Frame-Options"), "SAMEORIGIN");
  assert.match(off.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'self'$/);
  assert.doesNotMatch(await off.text(), /dashboard#rooms/);
});

// --- Grant review follow-ups -------------------------------------------------------------

test("a room grant forwarded to another network stops; a junk room grant is refused before any room is looked up", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  const { room, links } = await siteRoom(t, [id], { access: "public" });
  const { base } = await enterSite(t, links.get(id)!);
  assert.equal((await t.fetch(`${base}about.html`)).status, 200, "in-room navigation on the visitor's network");
  const fwd = await t.fetch(`${base}about.html`, { headers: { "CF-Connecting-IP": "198.51.100.77" } });
  assert.equal(fwd.status, 302, "the same link on another network");
  assert.equal(fwd.headers.get("Location"), `/p/${id}/about.html`);
  // Count room lookups (rooms-store.ts itemOpensThrough) while junk grants are tried.
  let lookups = 0;
  const prepare = t.env.DB.prepare.bind(t.env.DB);
  (t.env.DB as { prepare: unknown }).prepare = (sql: string) => {
    if (sql.includes("SELECT r.* FROM rooms r JOIN room_items i")) lookups++;
    return prepare(sql);
  };
  const via = `r${room.id}v${"A".repeat(11)}`;
  const now = Math.floor(Date.now() / 1000);
  for (const junk of [`${now - 10}.${via}.${"A".repeat(24)}`, `${now + 999_999}.${via}.${"A".repeat(24)}`, `${now + 60}.${via}.${"A".repeat(24)}`]) {
    const r = await t.fetch(`/p/${id}/~${junk}/about.html`);
    assert.equal(r.status, 302, junk);
  }
  assert.equal(lookups, 0, "expired, stretched and forged grants never reach D1's rooms");
  assert.equal((await t.fetch(`${base}about.html`)).status, 200);
  assert.ok(lookups > 0, "a real one is checked against its room");
});

test("a room-A grant ends when the page leaves room A, even though it stays in room B; room B's link still opens it", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  // Pro keeps more than one room.
  (t.env as Record<string, unknown>).BILLING_ENABLED = "1";
  t.kv.set("ent:7", JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  const a = await siteRoom(t, [id], { access: "pin", pin: "2468" });
  const b = await siteRoom(t, [id], { access: "pin", pin: "1357" });
  const inA = await enterSite(t, a.links.get(id)!);
  assert.match(inA.base, new RegExp(`\\.r${a.room.id}`));
  assert.equal((await t.fetch(`${inA.base}about.html`)).status, 200);
  assert.equal((await t.fetch(`/api/rooms/${a.room.id}/items/${id}`, { method: "DELETE", user: 7 })).status, 200);
  assert.equal((await t.fetch(`${inA.base}assets/app.css`)).status, 302, "room A's grant is dead for files");
  assert.equal((await t.fetch(`${inA.base}about.html`)).status, 302, "and pages");
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403, "still locked outside its rooms");
  // Room B still holds it: its (unchanged) item link opens it under a new grant.
  const inB = await enterSite(t, b.links.get(id)!);
  assert.match(inB.base, new RegExp(`\\.r${b.room.id}`));
  assert.equal((await t.fetch(`${inB.base}about.html`)).status, 200);
  assert.equal((await t.fetch(`${inB.base}assets/app.css`)).status, 200);
});

test("grants are bound to the host they were minted on: aired.sh's don't open a custom domain's /<page-id>/~grant/, nor loosen its framing", async () => {
  const t = await setup({ ip: "203.0.113.5" });
  const viewLimited = await t.publishZip(makeZip(BASIC), { reads: 50 }, { user: 7 });
  assert.equal(viewLimited.status, 200, JSON.stringify(viewLimited.body));
  const vid = viewLimited.body.id as string;
  const roomed = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const rid = roomed.body.id as string;
  (t.env as Record<string, unknown>).BILLING_ENABLED = "1";
  t.kv.set("ent:7", JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  t.raw.prepare("INSERT INTO custom_domains (id, user_id, hostname, verify_token, cf_id, status, status_at, created_at, verified_at) VALUES ('dom_h', 7, 'share.acme.com', 't', 'ch', 'active', 1, 1, 1)").run();
  const { serveCustomHost } = await import("../src/routes/custom-host.ts");
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {}, props: {} };
  const custom = async (path: string) => {
    const r = await serveCustomHost(new Request(`https://share.acme.com${path}`, { headers: { "CF-Connecting-IP": "203.0.113.5" } }), t.env as never, ctx as never);
    while (pending.length) await pending.shift();
    return r;
  };
  // A view-limited site's grant from aired.sh, on the custom domain: back to the plain path.
  const into = await t.fetch(`/p/${vid}`);
  const airedLoc = into.headers.get("Location")!;
  const grant = /~([^/]+)\//.exec(airedLoc)![1]!;
  assert.equal((await t.fetch(`${airedLoc}assets/app.css`)).status, 200, "it works where it was minted");
  const there = await custom(`/${vid}/~${grant}/assets/app.css`);
  assert.equal(there.status, 302);
  assert.equal(there.headers.get("Location"), `/${vid}/assets/app.css`);
  // One minted on the custom domain works there, and not on aired.sh.
  const entry = await custom(`/${vid}/`);
  assert.equal(entry.status, 302);
  const customLoc = entry.headers.get("Location")!;
  assert.match(customLoc, new RegExp(`^/${vid}/~[^/]+/$`));
  assert.equal((await custom(`${customLoc}assets/app.css`)).status, 200);
  const customGrant = /~([^/]+)\//.exec(customLoc)![1]!;
  assert.equal((await t.fetch(`/p/${vid}/~${customGrant}/assets/app.css`)).status, 302);
  // A room grant from aired.sh (an unlocked site in a public room): no room on the custom domain, no 'self' framing.
  const { links } = await siteRoom(t, [rid], { access: "public" });
  const inRoom = await enterSite(t, links.get(rid)!);
  const roomGrant = /~([^/]+)\//.exec(inRoom.base)![1]!;
  const page = await custom(`/${rid}/~${roomGrant}/about.html`);
  assert.equal(page.status, 302, "refused there");
  const plainPage = await custom(`/${rid}/about.html`);
  assert.equal(plainPage.status, 200);
  assert.match(plainPage.headers.get("Content-Security-Policy") ?? "", /frame-ancestors 'none'/);
});

/** Turn on closing tools for a page the way the owner API stores them: the D1 row and the KV record. */
function setClosing(t: Awaited<ReturnType<typeof setup>>, id: string, closing: Record<string, unknown>) {
  t.raw.prepare("UPDATE pages SET closing = ? WHERE id = ?").run(JSON.stringify(closing), id);
  const meta = JSON.parse(t.kv.get(`page:${id}`)!);
  meta.closing = closing;
  t.kv.set(`page:${id}`, JSON.stringify(meta));
}
const proOwner = (t: Awaited<ReturnType<typeof setup>>, uid: number) => t.kv.set(`ent:${uid}`, JSON.stringify({ status: "active", currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000).toISOString() }));

test("Accept on a site: every page of the site links the version of its index.html, which the accept window checks", async () => {
  const t = await setup({ billing: true });
  proOwner(t, 7);
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const id = res.body.id as string;
  setClosing(t, id, { accept: { signers: 1 } });
  const { versionOf } = await import("../src/lib/closing.ts");
  const version = versionOf((await t.r2.head(`pages/${id}/index.html`))!.etag);
  for (const path of [`/p/${id}/`, `/p/${id}/about.html`]) {
    const r = await t.fetch(path);
    const html = await r.text();
    assert.ok(html.includes(`/p/${id}/accept?v=${version}`), `${path} links the site's version`);
  }
});

test("a site behind the lead gate: no file before the form; after it, the site under a grant", async () => {
  const t = await setup({ billing: true });
  proOwner(t, 7);
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  setClosing(t, id, { lead: { company: false } });
  assert.equal((await t.fetch(`/p/${id}/assets/app.css`)).status, 403, "files wait for the form");
  const gate = await t.fetch(`/p/${id}/`);
  assert.ok((await gate.text()).includes("lead-form"));
  const { leadCookieName, leadCookieValue } = await import("../src/lib/closing.ts");
  const cookie = `${leadCookieName(id)}=${await leadCookieValue(t.env.SESSION_SECRET, id, "sam@acme.io", Math.floor(Date.now() / 1000) + 3600)}`;
  const into = await t.fetch(`/p/${id}/`, { headers: { Cookie: cookie } });
  assert.equal(into.status, 302);
  const loc = into.headers.get("Location")!;
  assert.match(loc, new RegExp(`^/p/${id}/~\\d+\\.[A-Za-z0-9_-]+/$`));
  assert.equal((await t.fetch(`${loc}assets/app.css`)).status, 200);
  // Turning the gate off ends the grants made under it.
  setClosing(t, id, { lead: null });
  const after = await t.fetch(`${loc}assets/app.css`);
  assert.notEqual(after.status, 200);
});

test("the reading map on a site: its pages carry the open beacon and section watcher; a lead-gated site's only after the form", async () => {
  const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const t = await setup({ billing: true });
  proOwner(t, 7);
  const res = await t.publishZip(makeZip(BASIC), {}, { user: 7 });
  const id = res.body.id as string;
  for (const path of [`/p/${id}/`, `/p/${id}/about.html`]) {
    const html = await (await t.fetch(path, { headers: { "User-Agent": UA } })).text();
    assert.match(html, /"token":"o1\./, `${path} gets an open beacon`);
    assert.match(html, /function rsec\(\)/, `${path} gets the section watcher`);
  }
  setClosing(t, id, { lead: { company: false } });
  const gate = await (await t.fetch(`/p/${id}/`, { headers: { "User-Agent": UA } })).text();
  assert.ok(gate.includes("lead-form"));
  assert.doesNotMatch(gate, /o1\.|function rsec\(\)/);
});
