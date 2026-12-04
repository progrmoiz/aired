/**
 * A design system as a ZIP (GET /api/design-systems/:slug/export and the
 * brand book's Files), laid out the way Claude's design-system format reads
 * it, so the ZIP imports as it is: README.md, tokens.json (Claude's grammar,
 * uploaded fonts in type.fonts), tokens.css, manifest.json (manifestVersion
 * 3: namespace, libraries, the component catalogue, assetGroups and the
 * lastChange stamp), the logos under assets/, fonts/, extra sections as
 * top-level .md files, and every component under components/<Comp>/ with
 * <Comp> a JavaScript identifier: preview.html (its `@dsCard` marker on line
 * 1) and README.md. Live components add components/bundle.js (its
 * `@ds-bundle` header on line 1), bundle.css, index.d.ts and React 18.3.1
 * in components/lib/. No design-system.json: Claude's format refuses that
 * path.
 *
 * The archive is written by hand, stored (no compression: the files are
 * small text and images, and it keeps this tiny). Every path in it is made
 * here from fixed names and checked slugs ([a-z0-9-]), never from what the
 * owner typed, so nothing can climb out of the folder it's unpacked into
 * (zipPath refuses anything else as a second wall).
 *
 * No imports beyond the pure design-system modules, so tests load it directly.
 */

import type { LogoRef } from "./brand-kit.ts";
import type { AssetGroup, DsFile } from "./ds-files.ts";
import { componentPreviewHtml, tokensCss, tokensJson, type Component, type SystemTokens } from "./design-system.ts";
import { bundleHeader, cardMarker, readmeSummary } from "./design-components.ts";

let CRC_TABLE: Uint32Array | null = null;

/** CRC-32 (the ZIP one, polynomial 0xEDB88320). */
export function crc32(bytes: Uint8Array): number {
  if (CRC_TABLE === null) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * A path safe in an archive: relative, forward slashes, segments of
 * [A-Za-z0-9._ -] that aren't . or .. and don't start or end with a space,
 * no more than 4 deep. (Spaces: asset groups like "Brand marks".)
 */
export function zipPath(p: string): boolean {
  if (p.length === 0 || p.length > 200 || p.startsWith("/")) return false;
  const parts = p.split("/");
  return parts.length <= 4 && parts.every((s) => s !== "" && s !== "." && s !== ".." && /^[A-Za-z0-9._ -]+$/.test(s) && !s.startsWith(" ") && !s.endsWith(" "));
}

export type ZipEntry = { path: string; data: Uint8Array | string };

/** A stored ZIP of these files. Throws on an unsafe path (zipPath). */
export function buildZip(entries: ZipEntry[], when = new Date()): Uint8Array {
  const enc = new TextEncoder();
  const dosTime = ((when.getUTCHours() & 31) << 11) | ((when.getUTCMinutes() & 63) << 5) | (Math.floor(when.getUTCSeconds() / 2) & 31);
  const dosDate = (((when.getUTCFullYear() - 1980) & 127) << 9) | (((when.getUTCMonth() + 1) & 15) << 5) | (when.getUTCDate() & 31);
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    if (!zipPath(e.path)) throw new Error(`unsafe zip path: ${e.path}`);
    const name = enc.encode(e.path);
    const data = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // stored
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local, data);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Read back a stored ZIP's file names and bytes (tests, and checking an export). */
export function readZip(zip: Uint8Array): Array<{ path: string; data: Uint8Array }> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("not a zip");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out: Array<{ path: string; data: Uint8Array }> = [];
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("bad central directory");
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extra = v.getUint16(p + 30, true);
    const comment = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const path = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    const lName = v.getUint16(local + 26, true);
    const lExtra = v.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    out.push({ path, data: zip.subarray(start, start + size) });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

/** One file of a streamed ZIP: its bytes in hand, or opened when its turn comes (an R2 object). Size and CRC are known up front. */
export type StreamEntry = { path: string; size: number; crc: number; data?: Uint8Array; open?: () => Promise<ReadableStream<Uint8Array> | null> };

/** An in-memory entry as a stream entry. */
export function memEntry(e: ZipEntry): StreamEntry {
  const data = typeof e.data === "string" ? new TextEncoder().encode(e.data) : e.data;
  return { path: e.path, size: data.length, crc: crc32(data), data };
}

/**
 * A stored ZIP written as it's read, so a system's files go from R2 to the
 * reader without the whole archive in memory. Every size and CRC is known
 * before it starts (lib/ds-files.ts keeps each file's CRC), so the headers
 * are plain ones and the total length is known. Throws on an unsafe path;
 * the stream errors if a file's bytes don't match its size.
 */
export function zipStream(entries: StreamEntry[], when = new Date()): { stream: ReadableStream<Uint8Array>; length: number } {
  const enc = new TextEncoder();
  const dosTime = ((when.getUTCHours() & 31) << 11) | ((when.getUTCMinutes() & 63) << 5) | (Math.floor(when.getUTCSeconds() / 2) & 31);
  const dosDate = (((when.getUTCFullYear() - 1980) & 127) << 9) | (((when.getUTCMonth() + 1) & 15) << 5) | (when.getUTCDate() & 31);
  const plan: Array<{ e: StreamEntry; local: Uint8Array }> = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    if (!zipPath(e.path)) throw new Error(`unsafe zip path: ${e.path}`);
    const name = enc.encode(e.path);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, e.crc >>> 0, true);
    lv.setUint32(18, e.size, true);
    lv.setUint32(22, e.size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, e.crc >>> 0, true);
    cv.setUint32(20, e.size, true);
    cv.setUint32(24, e.size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    plan.push({ e, local });
    centrals.push(central);
    offset += local.length + e.size;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  async function* parts(): AsyncGenerator<Uint8Array> {
    for (const { e, local } of plan) {
      yield local;
      if (e.data !== undefined) {
        yield e.data;
        continue;
      }
      const body = e.open === undefined ? null : await e.open();
      if (body === null) throw new Error(`missing file: ${e.path}`);
      let n = 0;
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (n > e.size) throw new Error(`file changed size: ${e.path}`);
        yield value;
      }
      if (n !== e.size) throw new Error(`file changed size: ${e.path}`);
    }
    for (const c of centrals) yield c;
    yield end;
  }
  const it = parts();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await it.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return { stream, length: offset + centralSize + 22 };
}

export type ExportInput = {
  slug: string;
  tokens: SystemTokens;
  readme: string | null;
  components: Component[];
  logos: Array<{ variant: "light" | "dark"; ref: LogoRef; bytes: Uint8Array }>;
  source: Record<string, unknown> | null;
  updatedAt: number;
  /** The system's file store (lib/ds-files.ts): its index here, the bytes streamed by the caller (storeBinaries). */
  store?: { files: DsFile[]; groups: AssetGroup[]; sections: Array<{ file: DsFile; text: string }>; faces: string };
  /** Who changed it last, how and why (lib/ds-versions.ts LastChange), for manifest.json's lastChange. */
  lastChange?: { by: string | null; at: number; via: string; note: string | null } | null;
  /** React and ReactDOM to pack in components/lib/ when there are live components (routes/design-components.ts). */
  libraries?: Array<{ name: string; version: string; global: string; file: string; text: string }>;
  /** Live components (lib/design-components-store.ts liveExport), or null/absent for none. */
  live?: {
    namespace: string | null;
    js: string | null;
    css: string | null;
    dts: string | null;
    components: Array<{ name: string; group: string; height: number; subtitle: string; preview: string | null; readme: string | null }>;
  } | null;
};

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/svg+xml": "svg" };

/** Every file of a system's export, in a fixed layout. */
export function exportEntries(s: ExportInput): ZipEntry[] {
  const files: ZipEntry[] = [
    { path: "README.md", data: s.readme ?? `# ${s.tokens.name}\n` },
    { path: "tokens.json", data: JSON.stringify(tokensJson(s.tokens, { slug: s.slug, source: s.source }), null, 2) + "\n" },
    { path: "tokens.css", data: tokensCss(s.tokens) },
  ];
  const assets: Record<string, string> = {};
  for (const l of s.logos) {
    const path = `assets/logo-${l.variant}.${EXT[l.ref.type] ?? "bin"}`;
    files.push({ path, data: l.bytes });
    assets[`logo-${l.variant}`] = path;
  }
  const catalogue: Array<{ name: string; group?: string; summary?: string }> = [];
  const live = s.live ?? null;
  // Every component folder is named by a JavaScript identifier, as Claude's format needs: live ones by
  // their own names ("Button"), snippets by their slug in PascalCase ("primary-button" → PrimaryButton),
  // never the same name as another ignoring case (a case-insensitive disk would merge them).
  const used = new Set<string>([...(live?.components ?? []).map((c) => c.name.toLowerCase()), "lib", "src", "cover"]);
  // Uploaded fonts in snippet previews: the export's own fonts/ folder, two levels up.
  const faces = s.store?.faces ? s.store.faces.replace(/url\("fonts\//g, 'url("../../fonts/') : "";
  const uploaded = [...new Set((s.store?.files ?? []).filter((f) => f.kind === "font" && typeof f.meta.family === "string").map((f) => f.meta.family!))];
  for (const c of s.components) {
    const dir = `components/${snippetDir(c.slug, used)}`;
    files.push({ path: `${dir}/preview.html`, data: `<!-- @dsCard group="${c.group.replace(/["<>-]/g, "")}" height=${c.height} -->\n${componentPreviewHtml(s.tokens, c, undefined, { fontFaces: faces, uploaded })}\n` });
    files.push({ path: `${dir}/README.md`, data: `# ${c.name}\n\n${c.usage}\n\n## HTML\n\n\`\`\`html\n${c.html}\n\`\`\`\n\n## CSS\n\n\`\`\`css\n${c.css}\n\`\`\`\n` });
    catalogue.push({ name: dir.slice("components/".length), ...(c.group !== "" ? { group: c.group } : {}), ...(c.usage !== "" ? { summary: c.usage.split(/(?<=[.!?])\s/)[0]!.slice(0, 200) } : {}) });
  }
  const extra = s.store !== undefined ? storeEntries(s, files) : { assetGroups: [] as unknown[] };
  if (live !== null) {
    if (live.js !== null && live.namespace !== null) files.push({ path: "components/bundle.js", data: `${bundleHeader(live.namespace, live.components.map((c) => c.name))}\n${live.js}` });
    if (live.css !== null) files.push({ path: "components/bundle.css", data: live.css });
    if (live.dts !== null) files.push({ path: "components/index.d.ts", data: live.dts });
    for (const c of live.components) {
      const dir = `components/${c.name}`;
      if (c.preview !== null) files.push({ path: `${dir}/preview.html`, data: `${cardMarker(c)}\n${c.preview}` });
      if (c.readme !== null) files.push({ path: `${dir}/README.md`, data: c.readme });
      const summary = readmeSummary(c.readme, c.name);
      catalogue.unshift({ name: c.name, ...(c.group !== "" ? { group: c.group } : {}), ...(summary !== "" ? { summary } : {}) });
    }
  }
  // Live components run on React: pack it, as make.ts does (components/lib/, classic scripts, in order).
  const libraries = live !== null && live.js !== null ? (s.libraries ?? []) : [];
  for (const l of libraries) files.push({ path: l.file, data: l.text });
  // Live ones first, in their own order (unshift above reversed them).
  const liveCount = live?.components.length ?? 0;
  const ordered = [...catalogue.slice(0, liveCount).reverse(), ...catalogue.slice(liveCount)];
  const l = s.lastChange ?? null;
  const manifest = {
    manifestVersion: 3,
    name: s.tokens.name,
    ...(live?.namespace ? { namespace: live.namespace } : {}),
    ...(libraries.length > 0 ? { libraries: libraries.map((x) => ({ name: x.name, version: x.version, global: x.global, file: x.file })) } : {}),
    components: ordered,
    // Claude's lastChange: by (required), via, at, note; plus where it came from.
    lastChange: { by: (l?.by ?? "aired").slice(0, 200), via: (l?.via ?? "aired").slice(0, 120), at: new Date(l?.at ?? s.updatedAt).toISOString(), ...(l?.note ? { note: l.note.replace(/\s+/g, " ").slice(0, 280) } : {}), source: "aired", slug: s.slug },
    assetGroups: extra.assetGroups ?? [],
  };
  void assets;
  files.push({ path: "manifest.json", data: JSON.stringify(manifest, null, 2) + "\n" });
  return files;
}

/** A snippet's folder: its slug as a JavaScript identifier in PascalCase, not one taken (ignoring case). */
function snippetDir(slug: string, used: Set<string>): string {
  let base = slug.split(/[^a-z0-9]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join("") || "Component";
  if (/^[0-9]/.test(base)) base = `C${base}`;
  base = base.slice(0, 60);
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}Html${n === 2 ? "" : n}`;
  used.add(name.toLowerCase());
  return name;
}

/**
 * The file store's part of an export, laid out as Claude's design-system
 * format lays it out: the fonts in tokens.json `type.fonts` ({family, file,
 * weight, style}), each group's README.md under assets/<Group>/, the
 * sections as top-level <slug>.md, and the cover drawn by
 * components/Cover/preview.html. The binaries themselves (assets, fonts,
 * cover) are storeBinaries. Returns the index fields for design-system.json.
 */
function storeEntries(s: ExportInput, files: ZipEntry[]): Record<string, unknown> {
  const store = s.store!;
  const taken = new Set(files.map((f) => f.path.toLowerCase()));
  for (const f of store.files) if (f.kind !== "section") taken.add(f.path.toLowerCase());
  if (store.faces !== "") {
    // tokens.css gets @font-face blocks for the fonts, linked relative to the ZIP's fonts/ folder.
    const at = files.findIndex((f) => f.path === "tokens.css");
    if (at !== -1) {
      const css = String(files[at]!.data);
      const nl = css.indexOf("\n");
      files[at] = { path: "tokens.css", data: nl === -1 ? `${store.faces}\n${css}` : `${css.slice(0, nl + 1)}${store.faces}\n${css.slice(nl + 1)}` };
    }
  }
  const fonts = store.files.filter((f) => f.kind === "font").map((f) => ({ family: f.meta.family ?? "Brand font", file: f.path, weight: f.meta.weight ?? "400", style: f.meta.style ?? "normal" }));
  if (fonts.length > 0) {
    const at = files.findIndex((f) => f.path === "tokens.json");
    if (at !== -1) {
      const tj = JSON.parse(String(files[at]!.data)) as Record<string, unknown>;
      const type = tj.type;
      if (typeof type === "object" && type !== null && !Array.isArray(type)) {
        // Claude's shape: type.fonts[]. Ones the tokens already list (same file) stay as they are.
        const t = type as Record<string, unknown>;
        const have = Array.isArray(t.fonts) ? (t.fonts as Array<Record<string, unknown>>) : [];
        t.fonts = [...have, ...fonts.filter((f) => !have.some((h) => h.file === f.file || h.file === f.file.slice("fonts/".length)))];
      } else {
        // An older tokens.json (type is a list of styles): the files join its font list.
        const list = Array.isArray(tj.fonts) ? (tj.fonts as unknown[]) : [];
        tj.fonts = [...list, ...fonts.map((f) => ({ ...f, source: "file" }))];
      }
      files[at] = { path: "tokens.json", data: JSON.stringify(tj, null, 2) + "\n" };
    }
  }
  const groups = store.groups.filter((g) => store.files.some((f) => f.kind === "asset" && f.group === g.name) || g.readme !== null);
  for (const g of groups) {
    if (g.readme === null || g.readme.trim() === "") continue;
    const path = `assets/${g.name}/README.md`;
    if (zipPath(path) && !taken.has(path.toLowerCase())) { files.push({ path, data: g.readme }); taken.add(path.toLowerCase()); }
  }
  const sections: Array<{ file: string; title: string }> = [];
  for (const { file, text } of store.sections) {
    const path = file.path.slice("sections/".length);
    if (!zipPath(path) || taken.has(path.toLowerCase())) continue;
    files.push({ path, data: text });
    taken.add(path.toLowerCase());
    sections.push({ file: path, title: file.meta.title ?? path.replace(/\.md$/, "") });
  }
  const cover = store.files.find((f) => f.kind === "cover") ?? null;
  if (cover !== null && !taken.has("components/cover/preview.html") && !s.components.some((c) => c.slug === "cover")) {
    files.push({ path: "components/Cover/preview.html", data: `<!-- @dsCard group="Cover" height=320 -->\n<!doctype html><html lang="en"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%}img{display:block;width:100%;height:100%;object-fit:cover}</style></head><body><img src="../../${cover.path}" alt=""></body></html>\n` });
  }
  return {
    assetGroups: groups.map((g) => ({ name: g.name, tile: g.tile, order: store.files.filter((f) => f.kind === "asset" && f.group === g.name).map((f) => f.path) })) as unknown[],
    ...(fonts.length > 0 ? { fonts } : {}),
    ...(sections.length > 0 ? { sections } : {}),
    ...(cover !== null ? { cover: cover.path } : {}),
  };
}

/** The file store's binaries for an export (assets, fonts, the cover), each at its stored path. Sections are text, in exportEntries. */
export const storeBinaries = (files: readonly DsFile[]): DsFile[] => files.filter((f) => f.kind !== "section" && zipPath(f.path));
