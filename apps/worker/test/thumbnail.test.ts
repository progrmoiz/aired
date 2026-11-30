import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync, crc32 } from "node:zlib";
import { setupApi } from "./helpers/api-app.ts";
const { insertPageRow, rowFromMetadata } = await import("../src/lib/pages-store.ts");
const { serializeMetadata, parseMetadata, hashToken, parseThumb } = await import("@aired/core");
const TH = await import("../src/lib/thumbnail.ts");
const { og } = await import("../src/routes/og.ts");
const { renderOgTags } = await import("../src/lib/aired-bar.ts");
const { renderShots } = await import("../src/lib/og-render.ts");

type Json = Record<string, any>;
const json = async (r: Response) => (await r.json()) as Json;
const OWNER = 7;
const TOKEN = "at_update_secret";
const enc = new TextEncoder();
const cat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
const u32 = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const le32 = (n: number) => new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
const has = (hay: Uint8Array, needle: string) => Buffer.from(hay).includes(Buffer.from(needle));

function chunk(name: string, data: Uint8Array): Uint8Array {
  const body = cat(enc.encode(name), data);
  return cat(u32(data.length), body, u32(crc32(body)));
}

/** A real PNG (RGB, filter 0 rows), with text metadata and an EXIF chunk to be stripped. */
function png(w: number, h: number, opts: { trailing?: Uint8Array; noEnd?: boolean; ihdrSecond?: boolean } = {}): Uint8Array {
  const ihdr = chunk("IHDR", cat(u32(w), u32(h), new Uint8Array([8, 2, 0, 0, 0])));
  const raw = new Uint8Array((w * 3 + 1) * h);
  const idat = chunk("IDAT", new Uint8Array(deflateSync(raw)));
  const text = chunk("tEXt", enc.encode("Comment\0GPS 52.5200 13.4050"));
  const exif = chunk("eXIf", enc.encode("MM\0*GPSLatitude"));
  const parts = opts.ihdrSecond ? [text, ihdr] : [ihdr, text];
  return cat(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...parts, exif, idat, ...(opts.noEnd ? [] : [chunk("IEND", new Uint8Array())]), opts.trailing ?? new Uint8Array());
}

/** A JPEG's structure: JFIF, an EXIF APP1 with a location, a comment, a frame header of this size, a scan, EOI. */
function jpeg(w: number, h: number, opts: { noEoi?: boolean; noFrame?: boolean } = {}): Uint8Array {
  const seg = (marker: number, data: Uint8Array) => cat(new Uint8Array([0xff, marker, ((data.length + 2) >> 8) & 255, (data.length + 2) & 255]), data);
  const app0 = seg(0xe0, cat(enc.encode("JFIF\0"), new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0])));
  const app1 = seg(0xe1, cat(enc.encode("Exif\0\0"), enc.encode("GPSLatitude 52.52 GPSLongitude 13.40")));
  const com = seg(0xfe, enc.encode("taken at home"));
  const dqt = seg(0xdb, new Uint8Array(65));
  const sof = seg(0xc0, new Uint8Array([8, (h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255, 1, 1, 0x11, 0]));
  const dht = seg(0xc4, new Uint8Array(20));
  const sos = seg(0xda, new Uint8Array([1, 1, 0, 0, 0x3f, 0]));
  return cat(new Uint8Array([0xff, 0xd8]), app0, app1, com, dqt, ...(opts.noFrame ? [] : [sof]), dht, sos, new Uint8Array([0x12, 0x34, 0x56]), opts.noEoi ? new Uint8Array() : new Uint8Array([0xff, 0xd9]));
}

/** An extended WebP (VP8X) with EXIF and XMP chunks to be stripped. */
function webp(w: number, h: number, opts: { badLength?: boolean } = {}): Uint8Array {
  const ck = (name: string, data: Uint8Array) => cat(enc.encode(name), le32(data.length), data, data.length & 1 ? new Uint8Array([0]) : new Uint8Array());
  const vp8x = ck("VP8X", new Uint8Array([0x0c, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255, (h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255]));
  const image = ck("VP8 ", new Uint8Array(30));
  const exif = ck("EXIF", enc.encode("GPSLatitude 52.52"));
  const xmp = ck("XMP ", enc.encode("<x:xmpmeta>secret</x:xmpmeta>"));
  const body = cat(enc.encode("WEBP"), vp8x, image, exif, xmp);
  return cat(enc.encode("RIFF"), le32(body.length + (opts.badLength ? 10 : 0)), body);
}

test("uploads are checked by their bytes: PNG, JPEG and WebP pass with their metadata stripped", () => {
  const p = TH.checkThumb(png(1200, 630));
  assert.ok(p.ok);
  assert.equal(p.type, "image/png");
  assert.deepEqual([p.width, p.height], [1200, 630]);
  assert.ok(!has(p.bytes, "GPS") && !has(p.bytes, "tEXt") && !has(p.bytes, "eXIf"), "text and EXIF chunks gone");
  assert.ok(has(p.bytes, "IDAT") && has(p.bytes, "IEND"));

  const j = TH.checkThumb(jpeg(1600, 900));
  assert.ok(j.ok);
  assert.equal(j.type, "image/jpeg");
  assert.deepEqual([j.width, j.height], [1600, 900]);
  assert.ok(!has(j.bytes, "Exif") && !has(j.bytes, "GPS") && !has(j.bytes, "taken at home"), "EXIF and comments gone");
  assert.ok(has(j.bytes, "JFIF"));
  assert.deepEqual([...j.bytes.subarray(-2)], [0xff, 0xd9]);

  const w = TH.checkThumb(webp(1200, 630));
  assert.ok(w.ok);
  assert.equal(w.type, "image/webp");
  assert.deepEqual([w.width, w.height], [1200, 630]);
  assert.ok(!has(w.bytes, "EXIF") && !has(w.bytes, "XMP ") && !has(w.bytes, "secret"));
  assert.equal(w.bytes[20]! & 0x0c, 0, "the VP8X EXIF and XMP flags are cleared");
  const riff = w.bytes[4]! | (w.bytes[5]! << 8) | (w.bytes[6]! << 16) | (w.bytes[7]! << 24);
  assert.equal(riff + 8, w.bytes.length, "the RIFF length matches the cleaned file");
});

test("uploads that aren't plain images are refused: SVG, HTML, GIF, polyglots, damaged files, wrong sizes", () => {
  const no = (b: Uint8Array) => { const r = TH.checkThumb(b); assert.equal(r.ok, false); return r as { ok: false; status: number; code: string; error: string }; };
  assert.equal(no(enc.encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')).status, 415);
  assert.equal(no(enc.encode("<!doctype html><script>alert(1)</script>")).status, 415);
  assert.equal(no(enc.encode("GIF89a\x01\x00\x01\x00")).status, 415);
  assert.equal(no(new Uint8Array()).status, 422);
  // A PNG with an HTML page after its end (a polyglot), or cut short, or IHDR not first.
  assert.equal(no(png(1200, 630, { trailing: enc.encode("<html><script>alert(1)</script>") })).code, "invalid_image");
  assert.equal(no(png(1200, 630, { noEnd: true })).code, "invalid_image");
  assert.equal(no(png(1200, 630, { ihdrSecond: true })).code, "invalid_image");
  assert.equal(no(jpeg(1200, 630, { noEoi: true })).code, "invalid_image");
  assert.equal(no(jpeg(1200, 630, { noFrame: true })).code, "invalid_image");
  assert.equal(no(webp(1200, 630, { badLength: true })).code, "invalid_image");
  // Sizes: too small, too big a side, too many pixels (a decompression bomb).
  assert.match(no(png(100, 50)).error, /at least 200×100/);
  assert.match(no(png(7000, 300)).error, /6000 pixels a side/);
  assert.match(no(jpeg(6000, 6000)).error, /million pixels/);
  // Over the byte cap.
  const big = cat(png(1200, 630), new Uint8Array(TH.THUMB_LIMITS.maxBytes));
  assert.equal(no(big).status, 413);
});

test("moments: scroll or slide, in range; the version and the script follow", () => {
  assert.deepEqual(TH.parseMoment({ slide: 3 }), { ok: true, scroll: 0, slide: 3 });
  assert.deepEqual(TH.parseMoment({ scroll: 800 }), { ok: true, scroll: 800, slide: null });
  for (const bad of [{}, { slide: 0 }, { slide: 501 }, { slide: 1.5 }, { scroll: -1 }, { scroll: 50_001 }, { scroll: "800" }, { slide: 2, scroll: 100 }]) assert.equal(TH.parseMoment(bad as Json).ok, false, JSON.stringify(bad));
  assert.match(TH.momentScript({ v: "a", kind: "moment", scroll: 0, slide: 4 }), /location\.hash="#\/"\+n/);
  assert.match(TH.momentScript({ v: "a", kind: "moment", scroll: 640, slide: null }), /window\.scrollTo\(0,640\)/);
  assert.equal(TH.imageVersion("abc123def456", null), "abc123def456");
  assert.equal(TH.imageVersion("abc123def456", { v: "zzzzzzzzzzzz", kind: "upload", type: "image/png" }), "uzzzzzzzzzzzz");
  assert.equal(TH.imageVersion("abc123def456", { v: "qqqqqqqqqqqq", kind: "moment", scroll: 0, slide: 2 }), "abc123demqqqqqq");
  // A stored thumbnail is read back strictly.
  assert.equal(parseThumb('{"v":"x","kind":"upload","type":"image/svg+xml"}'), null);
  assert.equal(parseThumb('{"v":"<script>","kind":"upload","type":"image/png"}'), null);
  assert.deepEqual(parseThumb({ v: "abc", kind: "moment", scroll: 10, slide: null }), { v: "abc", kind: "moment", scroll: 10, slide: null });
});

/** R2 that keeps bytes, types and custom metadata. */
function binR2() {
  const objects = new Map<string, { bytes: Uint8Array; meta: Record<string, string>; type?: string; etag: string }>();
  let n = 0;
  const obj = (key: string) => {
    const o = objects.get(key)!;
    return { key, etag: o.etag, customMetadata: o.meta, httpMetadata: { contentType: o.type }, body: o.bytes, async text() { return new TextDecoder().decode(o.bytes); }, async arrayBuffer() { return o.bytes.slice().buffer; } };
  };
  return {
    objects,
    async put(key: string, v: string | Uint8Array, opts: { customMetadata?: Record<string, string>; httpMetadata?: { contentType?: string } } = {}) {
      objects.set(key, { bytes: typeof v === "string" ? enc.encode(v) : new Uint8Array(v), meta: opts.customMetadata ?? {}, type: opts.httpMetadata?.contentType, etag: `etag${++n}` });
      return { key, etag: `etag${n}` };
    },
    async get(key: string) { return objects.has(key) ? obj(key) : null; },
    async head(key: string) { return objects.has(key) ? obj(key) : null; },
    async delete(keys: string | string[]) { for (const k of [keys].flat()) objects.delete(k); },
    async list() { return { objects: [], truncated: false }; },
  };
}

async function setup() {
  const api = setupApi({ routes: (app) => void app.route("/", og as never) });
  const env = api.env as Record<string, any>;
  const r2 = binR2();
  env.PAGES_BUCKET = r2;
  env.SITE_ORIGIN = "https://aired.test";
  const add = async (id: string, over: Record<string, unknown> = {}) => {
    const meta = { id, title: `Page ${id}`, size: 100, tokenHash: await hashToken(TOKEN), pin: null, reads: null, readCount: 0, permanent: true, createdAt: new Date(Date.now() - 1000).toISOString(), expiresAt: null, ownerId: OWNER, project: null, ...over };
    await insertPageRow(env.DB, rowFromMetadata(meta as never, null, Date.now()));
    await env.PAGES_KV.put(`page:${id}`, serializeMetadata(meta as never));
    await r2.put(`pages/${id}/index.html`, "<html><body><section>One</section></body></html>");
  };
  const owner = { "X-Test-User": String(OWNER), "X-Test-Via": "cookie" };
  const upload = (id: string, bytes: Uint8Array, headers: Record<string, string> = owner, type = "image/png") =>
    api.call(`/api/pages/${id}/thumbnail`, { method: "PUT", body: bytes, headers: { "Content-Type": type, ...headers } });
  const kv = async (id: string) => parseMetadata((await env.PAGES_KV.get(`page:${id}`))!)!;
  return { api, env, r2, add, owner, upload, kv };
}

test("upload: stored cleaned under its version, on the row and the KV record, served at /og/:id as an image only", async () => {
  const { api, r2, add, upload, kv } = await setup();
  await add("pub");
  // The Content-Type sent doesn't matter: the bytes decide.
  const res = await upload("pub", png(1200, 630), undefined, "text/html");
  assert.equal(res.status, 200);
  const body = await json(res);
  assert.equal(body.thumbnail.kind, "upload");
  assert.equal(body.thumbnail.type, "image/png");
  assert.equal(body.preview.public, true);
  const stored = r2.objects.get("pages/pub/thumb")!;
  assert.equal(stored.type, "image/png");
  assert.equal(stored.meta.v, body.thumbnail.version);
  assert.ok(!has(stored.bytes, "GPS"));
  const rec = await kv("pub");
  assert.deepEqual(rec.thumb, { v: body.thumbnail.version, kind: "upload", type: "image/png" });

  const img = await api.call(`/og/pub?v=u${body.thumbnail.version}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("Content-Type"), "image/png");
  assert.equal(img.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(img.headers.get("Content-Security-Policy")!, /default-src 'none'; sandbox/);
  assert.equal(img.headers.get("Cache-Control"), "public, max-age=3600", "asked by its own version: cached");
  assert.equal((await api.call("/og/pub?v=old")).headers.get("Cache-Control"), "public, max-age=300");
  // The og:image tag carries the thumbnail's version (cache-busting).
  assert.match(renderOgTags({ origin: "https://aired.test", id: "pub", title: "t", readCount: 0, imageVersion: TH.imageVersion("etagv", rec.thumb) }), new RegExp(`/og/pub\\?v=u${body.thumbnail.version}`));
});

test("gated pages never leak the thumbnail through og:image: PIN, named people and view limits get the card", async () => {
  const { api, add, upload } = await setup();
  await add("pin", { pin: "pbkdf2$x" });
  await add("people", { access: "people" });
  await add("limited", { reads: 10 });
  for (const id of ["pin", "people", "limited"]) {
    const res = await upload(id, png(1200, 630));
    assert.equal(res.status, 200, id);
    const body = await json(res);
    assert.equal(body.preview.public, false, id);
    assert.match(body.preview.note, /title card/);
    const img = await api.call(`/og/${id}?v=u${body.thumbnail.version}`);
    assert.equal(img.headers.get("Content-Type"), "image/svg+xml", `${id}: the card, not the image`);
    const svg = await img.text();
    assert.ok(!svg.includes("PNG"));
    if (id === "pin") assert.ok(!svg.includes("Page pin"), "the PIN page's card hides its title too");
  }
});

test("reset: the upload goes, the row and record say automatic, /og/:id stops serving it", async () => {
  const { api, r2, add, upload, owner, kv } = await setup();
  await add("pub");
  await upload("pub", jpeg(1200, 630));
  const res = await api.call("/api/pages/pub/thumbnail", { method: "DELETE", headers: owner });
  assert.equal(res.status, 200);
  assert.deepEqual((await json(res)).thumbnail, { kind: "auto" });
  assert.equal(r2.objects.has("pages/pub/thumb"), false);
  assert.equal((await kv("pub")).thumb, null);
  assert.equal((await api.call("/og/pub")).headers.get("Content-Type"), "image/svg+xml");
});

test("who may set it: the signed-in owner or the update token; nobody else", async () => {
  const { api, add, upload } = await setup();
  await add("pub");
  assert.equal((await upload("pub", png(1200, 630), { "X-Test-User": "99" })).status, 403);
  assert.equal((await upload("pub", png(1200, 630), {})).status, 401);
  assert.equal((await upload("pub", png(1200, 630), { "X-Update-Token": "at_wrong" })).status, 403);
  assert.equal((await upload("pub", png(1200, 630), { "X-Update-Token": TOKEN })).status, 200);
  assert.equal((await api.post("/api/pages/pub/thumbnail", { slide: 2 }, { "X-Test-User": "99" })).status, 403);
  assert.equal((await api.call("/api/pages/pub/thumbnail", { method: "DELETE", headers: { "X-Test-User": "99" } })).status, 403);
  assert.equal((await api.call("/api/pages/nope/thumbnail", { headers: { "X-Test-User": String(OWNER) } })).status, 404);
  // A refused upload stores nothing.
  const svg = await upload("pub", enc.encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), { "X-Test-User": String(OWNER) }, "image/png");
  assert.equal(svg.status, 415);
  assert.equal((await json(svg)).error.code, "unsupported_media_type");
  // JSON with base64 works too.
  const b64 = Buffer.from(webp(1200, 630)).toString("base64");
  const j = await api.post("/api/pages/pub/thumbnail", { data: `data:image/webp;base64,${b64}` }, { "X-Test-User": String(OWNER) }, "PUT");
  assert.equal(j.status, 200);
  assert.equal((await json(j)).thumbnail.type, "image/webp");
});

test("a moment: saved and kept; only a shot taken at that moment is served", async () => {
  const { api, r2, add, owner, kv } = await setup();
  await add("deck");
  const res = await api.post("/api/pages/deck/thumbnail", { slide: 2 }, owner);
  assert.equal(res.status, 200);
  const body = await json(res);
  assert.equal(body.thumbnail.kind, "moment");
  assert.equal(body.thumbnail.slide, 2);
  assert.equal(body.drawn, false, "no browser here: saved, drawn later");
  assert.match(body.note, /next update/);
  const rec = await kv("deck");
  assert.equal(rec.thumb!.kind, "moment");
  const html = r2.objects.get("pages/deck/index.html")!;
  // A shot from before the moment (automatic) isn't served: the card is.
  await r2.put("pages/deck/shot.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { customMetadata: { html: html.etag } });
  assert.equal((await api.call("/og/deck")).headers.get("Content-Type"), "image/svg+xml");
  // A shot taken at this moment is, with the moment's version.
  await r2.put("pages/deck/shot.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { customMetadata: { html: html.etag, thumb: rec.thumb!.v } });
  const v = TH.imageVersion(html.etag.replace(/[^A-Za-z0-9]/g, "").slice(0, 12), rec.thumb);
  const shot = await api.call(`/og/deck?v=${v}`);
  assert.equal(shot.headers.get("Content-Type"), "image/jpeg");
  assert.equal(shot.headers.get("Cache-Control"), "public, max-age=3600");
  assert.equal((await api.post("/api/pages/deck/thumbnail", { slide: 0 }, owner)).status, 400);
});

test("the screenshotter goes to the moment before it shoots, and skips pages whose upload is the picture", async () => {
  const { env, r2, add } = await setup();
  await add("deck");
  const evaluated: string[] = [];
  const page = {
    on() {}, async setRequestInterception() {}, async setViewport() {}, async goto() {}, async close() {},
    async evaluate(s: string) { evaluated.push(String(s)); return true; },
    async screenshot(o: { encoding?: string }) { return o.encoding === "base64" ? "AAAA" : new Uint8Array([0xff, 0xd8, 0xff, 0xd9]); },
  };
  let launches = 0;
  env.BROWSER = { launch: async () => { launches++; return { newPage: async () => page, close: async () => {} }; } };
  const thumb = { v: "momentv00001", kind: "moment" as const, scroll: 0, slide: 3 };
  env.DB.prepare("UPDATE pages SET thumb = ? WHERE id = 'deck'").bind(JSON.stringify(thumb)).run();
  const html = r2.objects.get("pages/deck/index.html")!;
  const meta = { pin: null, reads: null, size: 100, permanent: true, expiresAt: null, thumb };
  const done = await renderShots(env as never, [{ id: "deck", page: meta, html: "<html></html>", htmlEtag: html.etag }]);
  assert.deepEqual(done, ["deck"]);
  assert.ok(evaluated.some((s) => s.includes('location.hash="#/"+n') && s.includes("var n=3")), "slide 3 shown first");
  assert.equal(r2.objects.get("pages/deck/shot.jpg")!.meta.thumb, "momentv00001", "the picture says which moment it is");
  const upload = { v: "u", kind: "upload" as const, type: "image/png" as const };
  assert.deepEqual(await renderShots(env as never, [{ id: "deck", page: { ...meta, thumb: upload }, html: "x", htmlEtag: html.etag }]), []);
  assert.equal(launches, 1, "an upload never starts a browser");
});

test("deleting a page deletes its uploaded thumbnail too", async () => {
  const { api, r2, add, upload, owner } = await setup();
  await add("pub");
  await upload("pub", png(1200, 630));
  assert.equal(r2.objects.has("pages/pub/thumb"), true);
  assert.equal((await api.call("/api/pages/pub", { method: "DELETE", headers: owner })).status, 200);
  assert.equal(r2.objects.has("pages/pub/thumb"), false);
});
