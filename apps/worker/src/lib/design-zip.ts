/**
 * A design system as a ZIP (GET /api/design-systems/:slug/export and the
 * brand book's Files): README.md, tokens.json, tokens.css,
 * design-system.json, the logos under assets/, and each component as
 * components/<slug>/preview.html and README.md. Live components follow
 * Claude's layout exactly: components/bundle.js (its `@ds-bundle` header on
 * line 1), components/bundle.css, components/index.d.ts and
 * components/<Comp>/{preview.html (its `@dsCard` marker on line 1), README.md}.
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

/** A path safe in an archive: relative, forward slashes, segments of [A-Za-z0-9._-] that aren't . or .., no more than 4 deep. */
export function zipPath(p: string): boolean {
  if (p.length === 0 || p.length > 200 || p.startsWith("/")) return false;
  const parts = p.split("/");
  return parts.length <= 4 && parts.every((s) => s !== "" && s !== "." && s !== ".." && /^[A-Za-z0-9._-]+$/.test(s));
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

export type ExportInput = {
  slug: string;
  tokens: SystemTokens;
  readme: string | null;
  components: Component[];
  logos: Array<{ variant: "light" | "dark"; ref: LogoRef; bytes: Uint8Array }>;
  source: Record<string, unknown> | null;
  updatedAt: number;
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
  const components: Array<{ name: string; group: string; preview: string; readme: string; kind?: string; summary?: string }> = [];
  const live = s.live ?? null;
  // Live component folders are named by their identifiers ("Button"); a snippet whose slug is the same name
  // ignoring case gets its own folder, so the two never meet on a case-insensitive disk.
  const liveDirs = new Set((live?.components ?? []).map((c) => c.name.toLowerCase()));
  for (const c of s.components) {
    const dir = liveDirs.has(c.slug) ? `components/${c.slug}-html` : `components/${c.slug}`;
    files.push({ path: `${dir}/preview.html`, data: `<!-- @dsCard group="${c.group.replace(/["<>-]/g, "")}" height=${c.height} -->\n${componentPreviewHtml(s.tokens, c)}\n` });
    files.push({ path: `${dir}/README.md`, data: `# ${c.name}\n\n${c.usage}\n\n## HTML\n\n\`\`\`html\n${c.html}\n\`\`\`\n\n## CSS\n\n\`\`\`css\n${c.css}\n\`\`\`\n` });
    components.push({ name: c.name, group: c.group, preview: `${dir}/preview.html`, readme: `${dir}/README.md` });
  }
  if (live !== null) {
    if (live.js !== null && live.namespace !== null) files.push({ path: "components/bundle.js", data: `${bundleHeader(live.namespace, live.components.map((c) => c.name))}\n${live.js}` });
    if (live.css !== null) files.push({ path: "components/bundle.css", data: live.css });
    if (live.dts !== null) files.push({ path: "components/index.d.ts", data: live.dts });
    for (const c of live.components) {
      const dir = `components/${c.name}`;
      if (c.preview !== null) files.push({ path: `${dir}/preview.html`, data: `${cardMarker(c)}\n${c.preview}` });
      if (c.readme !== null) files.push({ path: `${dir}/README.md`, data: c.readme });
      components.push({ name: c.name, kind: "live", group: c.group, summary: readmeSummary(c.readme, c.name), preview: `${dir}/preview.html`, readme: `${dir}/README.md` });
    }
  }
  files.push({
    path: "design-system.json",
    data: JSON.stringify({ title: s.tokens.name, slug: s.slug, generator: "aired", themes: s.tokens.themes, ...(live?.namespace ? { namespace: live.namespace } : {}), assets, components, lastChange: { at: new Date(s.updatedAt).toISOString(), via: "aired" } }, null, 2) + "\n",
  });
  return files;
}
