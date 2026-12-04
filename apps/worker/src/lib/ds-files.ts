/**
 * A design system's file store: assets in groups, uploaded fonts, an
 * uploaded cover and extra brand-book sections, laid out the way Claude's
 * design-system format lays them out, so an export drops into it:
 *
 *   assets/<Group>/<file>     images, SVG, video, PDF, Markdown, JSON, CSV, text
 *   fonts/<file>              WOFF2, WOFF, TTF, OTF
 *   sections/<slug>.md        an extra brand-book section, titled by its first `#` heading
 *   cover.<ext>               the cover image above the brand book
 *
 * Rows in D1 `design_system_files` (migration 0049), one per file; the bytes
 * in R2 under `ds/<system id>/<kind>/<sha256>-<random>.<ext>`. A key is made
 * once, for one row, and never written again: a replaced or deleted file's
 * old key is removed after the row stops pointing at it (a future version
 * history can keep old keys instead). Group settings (order, tile size,
 * README) are in `design_system_asset_groups`.
 *
 * Safety. Every file is the account holder's upload and reaches other
 * people's browsers and agents:
 * - paths are relative, '/'-separated, an allow-listed charset, no `..`, no
 *   dot-files, at most 200 characters, under one of the four places above;
 * - the type is read from the file's first bytes, never from its name or the
 *   upload's Content-Type, and the name's extension must agree with it;
 * - SVGs are rebuilt by the logo cleaner (lib/brand-kit.ts sanitizeLogoSvg)
 *   and only ever shown through <img>;
 * - text files must be UTF-8 (JSON must parse);
 * - fonts are checked by their signature and parsed only to read the name
 *   table, with every read bounds-checked and every loop capped;
 * - files are served (routes/design-files.ts) with that fixed type, nosniff,
 *   a sandboxing CSP, and as attachments unless they're images, video or fonts.
 * Every scan of uploaded text is linear.
 *
 * Imports only lib/brand-kit.ts, lib/design-system.ts and lib/design-zip.ts
 * (all pure), so tests load it directly.
 */

import { ownerCol, ownerPair, ownerTag, ownerVal, type KitOwner } from "./kit-owner.ts";
import { extrasProviders, extrasRestorers, keyOwners, keysHeldByVersions } from "./ds-versions.ts";
import { imageSize, opensAsSvg, plainText, sanitizeLogoSvg, type LogoType } from "./brand-kit.ts";
import { tokensCss, type SystemTokens } from "./design-system.ts";
import { crc32 } from "./design-zip.ts";
import type { DesignFileLimits } from "./design-limits.ts";

export type FileKind = "asset" | "font" | "cover" | "section";
export const FILE_KINDS: readonly FileKind[] = ["asset", "font", "cover", "section"];
export const TILES = ["l", "m", "s", "xs"] as const;
export type Tile = (typeof TILES)[number];

export type FileMeta = {
  family?: string;
  weight?: string;
  style?: "normal" | "italic";
  width?: number;
  height?: number;
  title?: string;
};

export type DsFile = {
  systemId: string;
  path: string;
  kind: FileKind;
  group: string | null;
  size: number;
  type: string;
  r2Key: string;
  sha256: string;
  crc32: number;
  meta: FileMeta;
  position: number;
  createdAt: number;
  updatedAt: number;
  createdBy: number | null;
};

export type AssetGroup = { name: string; tile: Tile; readme: string | null; position: number };

/** Section slugs that would collide with a system's own files in an export (README.md, tokens …). */
const RESERVED_SECTIONS = new Set(["readme", "tokens", "manifest", "design-system", "index", "cover", "claude", "agents", "skill", "license"]);
/** File names refused anywhere: toolchain and agent manifests (Claude's format refuses them too). */
const REFUSED_NAMES = new Set(["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bunfig.toml", "tsconfig.json", "deno.json", "claude.md", "agents.md", "skill.md", "node_modules"]);

export const PATH_MAX = 200;
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._ -]{0,99}$/;
const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9_ -]{0,39}$/;
const SECTION_RE = /^([a-z0-9][a-z0-9-]{0,47})\.md$/;

// --- Paths -------------------------------------------------------------------------------

export type PathInfo = { path: string; kind: FileKind; group: string | null; name: string; ext: string; groupReadme: boolean };
export type PathCheck = ({ ok: true } & PathInfo) | { ok: false; error: string };

const extOf = (name: string): string => {
  const at = name.lastIndexOf(".");
  return at <= 0 ? "" : name.slice(at + 1).toLowerCase();
};

/** An asset group's name as aired keeps it, or null: letters, digits, spaces, dashes and underscores, up to 40. */
export function groupName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/\s+/g, " ");
  return GROUP_RE.test(s) && !s.endsWith(" ") ? s : null;
}

/** Whether one path segment is allowed: the charset, no leading dot, no trailing space or dot. */
function segmentOk(s: string): boolean {
  return SEGMENT_RE.test(s) && !s.endsWith(" ") && !s.endsWith(".") && !REFUSED_NAMES.has(s.toLowerCase()) && !/~\d/.test(s);
}

/**
 * A stored file's path, checked, with what it is. The four places:
 * assets/<Group>/<file> (one more folder allowed), fonts/<file>,
 * sections/<slug>.md and cover.<ext>. assets/<Group>/README.md is the
 * group's usage notes (groupReadme), kept with the group, not as a file.
 */
export function checkPath(input: unknown): PathCheck {
  if (typeof input !== "string" || input.length === 0) return { ok: false, error: "The path is empty." };
  if (input.length > PATH_MAX) return { ok: false, error: `The path is over ${PATH_MAX} characters.` };
  if (input.includes("\\")) return { ok: false, error: "Paths use / between folders, not \\." };
  const parts = input.split("/");
  for (const p of parts) {
    if (p === "" || p === "." || p === "..") return { ok: false, error: "The path can't start with /, end with /, or use . or .. as a folder." };
    if (p.startsWith(".")) return { ok: false, error: "Names can't start with a dot." };
    if (!segmentOk(p)) return { ok: false, error: `"${p.slice(0, 60)}" isn't an allowed name: use letters, digits, spaces, dots, dashes and underscores (up to 100 characters, not ending in a space or dot).` };
  }
  const name = parts[parts.length - 1]!;
  const ext = extOf(name);
  const top = parts[0]!;
  if (parts.length === 1) {
    if (/^cover\.(png|jpe?g|webp|gif|svg)$/i.test(name)) return { ok: true, path: input, kind: "cover", group: null, name, ext, groupReadme: false };
    return { ok: false, error: "A file goes in assets/<Group>/, fonts/ or sections/, or is the cover (cover.png, cover.jpg, cover.webp, cover.gif or cover.svg)." };
  }
  if (top === "assets") {
    if (parts.length < 3 || parts.length > 4) return { ok: false, error: "Assets go in a group: assets/<Group>/<file> (one more folder inside a group is fine)." };
    const group = groupName(parts[1]);
    if (group === null || group !== parts[1]) return { ok: false, error: "A group's name is letters, digits, spaces, dashes and underscores, up to 40 characters." };
    const groupReadme = parts.length === 3 && name.toLowerCase() === "readme.md";
    return { ok: true, path: input, kind: "asset", group, name, ext, groupReadme };
  }
  if (top === "fonts") {
    if (parts.length !== 2) return { ok: false, error: "Fonts go straight in fonts/: fonts/<file>." };
    if (!["woff2", "woff", "ttf", "otf"].includes(ext)) return { ok: false, error: "A font file ends in .woff2, .woff, .ttf or .otf." };
    return { ok: true, path: input, kind: "font", group: null, name, ext, groupReadme: false };
  }
  if (top === "sections") {
    const m = parts.length === 2 ? SECTION_RE.exec(name) : null;
    if (m === null) return { ok: false, error: "A section is sections/<name>.md, the name in lowercase letters, digits and dashes." };
    if (RESERVED_SECTIONS.has(m[1]!)) return { ok: false, error: `"${m[1]}" is a name aired keeps for its own files. Pick another.` };
    return { ok: true, path: input, kind: "section", group: null, name, ext, groupReadme: false };
  }
  return { ok: false, error: "A file goes in assets/<Group>/, fonts/ or sections/, or is the cover." };
}

/**
 * Where a bare file name goes, for callers that send only a name (the CLI,
 * an agent): fonts/ for a font, sections/ for a section, cover.<ext> for the
 * cover, else assets/<group>/ ("Other" when no group is named). A name with
 * a / in it, or cover.<ext>, is taken as the whole path.
 */
export function placePath(name: string, kind: FileKind | null, group: string | null): string {
  if (name.includes("/")) return name;
  // cover.png on its own is already a whole path.
  if ((kind === null || kind === "cover") && /^cover\.(png|jpe?g|webp|gif|svg)$/i.test(name)) return name.replace(/\.jpeg$/i, ".jpg");
  const ext = extOf(name);
  const k = kind ?? (["woff2", "woff", "ttf", "otf"].includes(ext) ? "font" : "asset");
  if (k === "font") return `fonts/${name}`;
  if (k === "section") return `sections/${name.endsWith(".md") ? name : `${name}.md`}`;
  if (k === "cover") return `cover.${ext === "jpeg" ? "jpg" : ext}`;
  return `assets/${group ?? "Other"}/${name}`;
}

/** A path as a URL path: each segment percent-encoded (spaces too). */
export const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/**
 * A URL path's tail back into a stored path, or null: each segment decoded
 * on its own, so an encoded slash can't make a new folder.
 */
export function decodeUrlPath(tail: string): string | null {
  try {
    const parts = tail.split("/").map((s) => decodeURIComponent(s));
    return parts.some((p) => p.includes("/") || p.includes("\\") || p.includes("\u0000")) ? null : parts.join("/");
  } catch {
    return null;
  }
}

// --- Types by their bytes ------------------------------------------------------------------

type Category = "image" | "video" | "pdf" | "text" | "font";
type TypeInfo = { type: string; exts: string[]; category: Category; label: string };

export const FILE_TYPES: Record<string, TypeInfo> = {
  png: { type: "image/png", exts: ["png"], category: "image", label: "PNG" },
  jpeg: { type: "image/jpeg", exts: ["jpg", "jpeg"], category: "image", label: "JPEG" },
  gif: { type: "image/gif", exts: ["gif"], category: "image", label: "GIF" },
  webp: { type: "image/webp", exts: ["webp"], category: "image", label: "WebP" },
  svg: { type: "image/svg+xml", exts: ["svg"], category: "image", label: "SVG" },
  mp4: { type: "video/mp4", exts: ["mp4", "m4v"], category: "video", label: "MP4" },
  webm: { type: "video/webm", exts: ["webm"], category: "video", label: "WebM" },
  pdf: { type: "application/pdf", exts: ["pdf"], category: "pdf", label: "PDF" },
  woff2: { type: "font/woff2", exts: ["woff2"], category: "font", label: "WOFF2" },
  woff: { type: "font/woff", exts: ["woff"], category: "font", label: "WOFF" },
  ttf: { type: "font/ttf", exts: ["ttf"], category: "font", label: "TrueType" },
  otf: { type: "font/otf", exts: ["otf"], category: "font", label: "OpenType" },
  md: { type: "text/markdown", exts: ["md", "markdown"], category: "text", label: "Markdown" },
  json: { type: "application/json", exts: ["json"], category: "text", label: "JSON" },
  csv: { type: "text/csv", exts: ["csv"], category: "text", label: "CSV" },
  txt: { type: "text/plain", exts: ["txt"], category: "text", label: "Text" },
};

const BY_TYPE = new Map(Object.values(FILE_TYPES).map((t) => [t.type, t]));
/** What a stored type is, for drawing and serving: image, video, pdf, text or font. */
export const categoryOf = (type: string): Category | null => BY_TYPE.get(type)?.category ?? null;
export const labelOf = (type: string): string => BY_TYPE.get(type)?.label ?? "File";

const ascii = (b: Uint8Array, at: number, len: number): string => {
  let s = "";
  for (let i = at; i < at + len && i < b.length; i++) s += String.fromCharCode(b[i]!);
  return s;
};

/** MP4 brands (the ftyp box) that are video aired plays: not QuickTime, HEIC or AVIF images. */
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "mmp4", "MSNV"]);

/**
 * The real type of some bytes, by signature; text types by the name's
 * extension, only when the bytes are UTF-8 text. Null when it's none aired takes.
 */
export function sniffFile(b: Uint8Array, ext: string): TypeInfo | null {
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return FILE_TYPES.png!;
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return FILE_TYPES.jpeg!;
  if (b.length >= 10 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return FILE_TYPES.gif!;
  if (b.length >= 16 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return FILE_TYPES.webp!;
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp" && MP4_BRANDS.has(ascii(b, 8, 4))) return FILE_TYPES.mp4!;
  if (b.length >= 32 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 && ascii(b, 0, 64).includes("webm")) return FILE_TYPES.webm!;
  if (b.length >= 8 && ascii(b, 0, 5) === "%PDF-") return FILE_TYPES.pdf!;
  if (b.length >= 12 && ascii(b, 0, 4) === "wOF2") return FILE_TYPES.woff2!;
  if (b.length >= 12 && ascii(b, 0, 4) === "wOFF") return FILE_TYPES.woff!;
  if (b.length >= 12 && ascii(b, 0, 4) === "OTTO") return FILE_TYPES.otf!;
  if (b.length >= 12 && ((b[0] === 0 && b[1] === 1 && b[2] === 0 && b[3] === 0) || ascii(b, 0, 4) === "true")) return FILE_TYPES.ttf!;
  const head = new TextDecoder().decode(b.subarray(0, 4096));
  if (opensAsSvg(head)) return FILE_TYPES.svg!;
  const textType = Object.values(FILE_TYPES).find((t) => t.category === "text" && t.exts.includes(ext));
  if (textType !== undefined && utf8Text(b) !== null) return textType;
  return null;
}

/** The bytes as text when they're valid UTF-8 with no NUL characters, else null. */
export function utf8Text(b: Uint8Array): string | null {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b);
    return s.includes("\u0000") ? null : s.replace(/^﻿/, "");
  } catch {
    return null;
  }
}

function gifSize(b: Uint8Array): { width: number; height: number } | null {
  return b.length < 10 ? null : { width: b[6]! | (b[7]! << 8), height: b[8]! | (b[9]! << 8) };
}

// --- Fonts -------------------------------------------------------------------------------

export type FontInfo = { family?: string; weight?: string; style?: "normal" | "italic" };

/** A font family name as aired keeps it, or null: letters, digits, spaces and dashes, up to 60. Safe quoted in CSS. */
export function cleanFamily(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.normalize("NFKC").replace(/[^A-Za-z0-9 -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim();
  return s.length > 0 && /[A-Za-z]/.test(s) ? s : null;
}

/** A CSS font-weight descriptor: one weight 1 to 1000, or a range "100 900". Null when it's neither. */
export function cleanWeight(input: unknown): string | null {
  const s = typeof input === "number" ? String(input) : typeof input === "string" ? input.trim().toLowerCase() : "";
  if (s === "normal" || s === "regular") return "400";
  if (s === "bold") return "700";
  const m = /^(\d{1,4})(?:\s*(?:-|\s)\s*(\d{1,4}))?$/.exec(s);
  if (m === null) return null;
  const a = Number(m[1]);
  const b = m[2] !== undefined ? Number(m[2]) : null;
  if (a < 1 || a > 1000 || (b !== null && (b < 1 || b > 1000 || b < a))) return null;
  return b === null || b === a ? String(a) : `${a} ${b}`;
}

export const cleanStyle = (input: unknown): "normal" | "italic" | null =>
  input === "italic" || input === "oblique" ? "italic" : input === "normal" || input === "regular" ? "normal" : null;

const WEIGHT_WORDS: Array<[string, number]> = [
  ["extralight", 200], ["ultralight", 200], ["semibold", 600], ["demibold", 600], ["extrabold", 800], ["ultrabold", 800],
  ["hairline", 100], ["thin", 100], ["light", 300], ["regular", 400], ["normal", 400], ["book", 400], ["medium", 500],
  ["bold", 700], ["black", 900], ["heavy", 900],
];

/** A guess from a font's file name ("PlayfairDisplay-BoldItalic.woff2" → Playfair Display, 700, italic). */
export function fontInfoFromName(fileName: string): FontInfo {
  const base = fileName.replace(/\.[A-Za-z0-9]+$/, "").replace(/\[[^\]]{0,40}\]/g, "-VF");
  const parts = base.split(/[-_]/).filter((p) => p.trim() !== "");
  const famPart = (parts[0] ?? base).replace(/([a-z])([A-Z])/g, "$1 $2");
  const rest = parts.slice(1).join("").toLowerCase().replace(/\s+/g, "");
  let weight: string | undefined;
  if (rest.includes("vf") || rest.includes("variable")) weight = "100 900";
  else for (const [w, n] of WEIGHT_WORDS) if (rest.includes(w)) { weight = String(n); break; }
  const fam = cleanFamily(famPart);
  return { ...(fam !== null ? { family: fam } : {}), weight: weight ?? "400", style: rest.includes("italic") || rest.includes("oblique") ? "italic" : "normal" };
}

const u16 = (b: Uint8Array, i: number): number => (i + 1 < b.length ? (b[i]! << 8) | b[i + 1]! : 0);
const u32 = (b: Uint8Array, i: number): number => (i + 3 < b.length ? ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0 : 0);
const fixed = (b: Uint8Array, i: number): number => (u32(b, i) | 0) / 65536;

/** The tables a font needs for its name: from an sfnt (TTF/OTF) directly, or from a WOFF (inflated). WOFF2 is Brotli: not read. */
async function fontTables(b: Uint8Array, kind: "sfnt" | "woff"): Promise<Map<string, Uint8Array>> {
  const want = new Set(["name", "OS/2", "fvar"]);
  const out = new Map<string, Uint8Array>();
  if (kind === "sfnt") {
    const n = Math.min(u16(b, 4), 64);
    for (let i = 0; i < n; i++) {
      const at = 12 + i * 16;
      const tag = ascii(b, at, 4);
      if (!want.has(tag)) continue;
      const off = u32(b, at + 8);
      const len = Math.min(u32(b, at + 12), 256 * 1024);
      if (off + len <= b.length) out.set(tag, b.subarray(off, off + len));
    }
    return out;
  }
  const n = Math.min(u16(b, 12), 64);
  for (let i = 0; i < n; i++) {
    const at = 44 + i * 20;
    const tag = ascii(b, at, 4);
    if (!want.has(tag)) continue;
    const off = u32(b, at + 4);
    const comp = u32(b, at + 8);
    const orig = u32(b, at + 12);
    if (off + comp > b.length || orig > 256 * 1024 || comp > orig) continue;
    const raw = b.subarray(off, off + comp);
    if (comp === orig) { out.set(tag, raw); continue; }
    try {
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate"));
      const inflated = new Uint8Array(await new Response(stream).arrayBuffer());
      if (inflated.length === orig) out.set(tag, inflated);
    } catch {
      // A table that doesn't inflate is skipped: the name comes from the file name or the person.
    }
  }
  return out;
}

function nameString(t: Uint8Array, wantId: number): string | null {
  const count = Math.min(u16(t, 2), 512);
  const strings = u16(t, 4);
  let best: { score: number; text: string } | null = null;
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 12;
    const platform = u16(t, at);
    const encoding = u16(t, at + 2);
    const language = u16(t, at + 4);
    const id = u16(t, at + 6);
    const len = Math.min(u16(t, at + 8), 512);
    const off = strings + u16(t, at + 10);
    if (id !== wantId || off + len > t.length) continue;
    let text = "";
    let score = 0;
    if (platform === 3 || platform === 0) {
      for (let j = 0; j + 1 < len; j += 2) text += String.fromCharCode(u16(t, off + j));
      score = platform === 3 && language === 0x409 ? 3 : 2;
    } else if (platform === 1 && encoding === 0) {
      text = ascii(t, off, len);
      score = 1;
    } else continue;
    if (best === null || score > best.score) best = { score, text };
  }
  return best?.text ?? null;
}

/**
 * What a font file says about itself: family (typographic family first),
 * weight (OS/2, or the wght axis's range for a variable font) and style.
 * Empty for WOFF2 and for anything it can't read: the caller falls back to
 * the file name and what the person typed.
 */
export async function readFontInfo(b: Uint8Array, type: string): Promise<FontInfo> {
  if (type === "font/woff2") return {};
  const tables = await fontTables(b, type === "font/woff" ? "woff" : "sfnt");
  const info: FontInfo = {};
  const name = tables.get("name");
  if (name !== undefined) {
    const fam = cleanFamily(nameString(name, 16) ?? nameString(name, 1));
    if (fam !== null) info.family = fam;
    const sub = (nameString(name, 17) ?? nameString(name, 2) ?? "").toLowerCase();
    if (sub.includes("italic") || sub.includes("oblique")) info.style = "italic";
  }
  const os2 = tables.get("OS/2");
  if (os2 !== undefined && os2.length >= 64) {
    const w = cleanWeight(u16(os2, 4));
    if (w !== null) info.weight = w;
    if ((u16(os2, 62) & 1) === 1) info.style = "italic";
  }
  const fvar = tables.get("fvar");
  if (fvar !== undefined) {
    const axesAt = u16(fvar, 4);
    const count = Math.min(u16(fvar, 8), 16);
    const size = u16(fvar, 10) || 20;
    for (let i = 0; i < count; i++) {
      const at = axesAt + i * size;
      if (ascii(fvar, at, 4) !== "wght") continue;
      const w = cleanWeight(`${Math.round(fixed(fvar, at + 4))} ${Math.round(fixed(fvar, at + 12))}`);
      if (w !== null) info.weight = w;
    }
  }
  if (info.style === undefined && (info.family !== undefined || info.weight !== undefined)) info.style = "normal";
  return info;
}

// --- Checking an upload --------------------------------------------------------------------

export type UploadInput = { family?: unknown; weight?: unknown; style?: unknown };
export type UploadCheck =
  | { ok: true; bytes: Uint8Array; type: string; meta: FileMeta }
  | { ok: false; status: 400 | 413 | 415; error: string };

const kb = (n: number) => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 102.4) / 10} MB` : `${Math.ceil(n / 1024)} KB`);

/** A section's title: the text of its first `# ` heading, else null. A line scan, no regex over the document. */
export function sectionTitle(text: string): string | null {
  let at = 0;
  for (let n = 0; n < 2000 && at < text.length; n++) {
    const end = text.indexOf("\n", at);
    const line = (end === -1 ? text.slice(at) : text.slice(at, end)).trim();
    if (line.startsWith("# ")) {
      let t = line.slice(2).trim();
      while (t.endsWith("#")) t = t.slice(0, -1);
      const clean = plainText(t.trim(), 120);
      return clean === "" ? null : clean;
    }
    if (end === -1) break;
    at = end + 1;
  }
  return null;
}

/** The title a section shows in the book's menu: its first heading, else its name made readable. */
export function sectionLabel(path: string, title: string | undefined): string {
  if (title !== undefined && title !== "") return title;
  const slug = path.replace(/^sections\//, "").replace(/\.md$/, "");
  return slug.slice(0, 1).toUpperCase() + slug.slice(1).replace(/-/g, " ");
}

/**
 * An upload, checked for where it's going: the type by its bytes and
 * agreeing with the name, within the caps, an SVG cleaned, text valid
 * UTF-8, a font's family, weight and style read or given. The bytes
 * returned are what to store.
 */
export async function checkUpload(info: PathInfo, bytes: Uint8Array, limits: DesignFileLimits, input: UploadInput = {}): Promise<UploadCheck> {
  if (bytes.length === 0) return { ok: false, status: 400, error: "The file is empty." };
  if (bytes.length > limits.fileBytes) return { ok: false, status: 413, error: `The file is ${kb(bytes.length)}; the limit is ${kb(limits.fileBytes)} a file.` };
  const t = sniffFile(bytes, info.ext);
  if (t === null) {
    return { ok: false, status: 415, error: "aired takes PNG, JPEG, GIF, WebP, SVG, MP4, WebM, PDF, Markdown, JSON, CSV and plain text as assets, and WOFF2, WOFF, TTF and OTF as fonts. Text must be UTF-8." };
  }
  if (!t.exts.includes(info.ext)) return { ok: false, status: 415, error: `That file is a ${t.label} file, but its name ends in .${info.ext || "(nothing)"}. Name it .${t.exts[0]}.` };
  const allowed: Record<FileKind, Category[]> = { asset: ["image", "video", "pdf", "text"], cover: ["image"], font: ["font"], section: ["text"] };
  if (!allowed[info.kind].includes(t.category)) {
    const where = info.kind === "font" ? "fonts/ takes font files only" : info.kind === "cover" ? "The cover is an image" : info.kind === "section" ? "A section is a Markdown file" : "Fonts go in fonts/, not in assets";
    return { ok: false, status: 415, error: `${where}.` };
  }
  if (info.kind === "section" && t !== FILE_TYPES.md) return { ok: false, status: 415, error: "A section is a Markdown file (.md)." };
  const meta: FileMeta = {};
  let out = bytes;
  if (t === FILE_TYPES.svg) {
    if (bytes.length > limits.svgBytes) return { ok: false, status: 413, error: `The SVG is ${kb(bytes.length)}; SVGs can be at most ${kb(limits.svgBytes)}.` };
    const clean = sanitizeLogoSvg(new TextDecoder().decode(bytes));
    if (clean === null) return { ok: false, status: 415, error: "That SVG couldn't be used: it needs an <svg> root, no DOCTYPE or entities, and no CSS that loads other files." };
    out = new TextEncoder().encode(clean);
  }
  if (t.category === "image") {
    const size = t === FILE_TYPES.gif ? gifSize(out) : imageSize(t.type as LogoType, out);
    if (size !== null && size.width > 0 && size.height > 0) { meta.width = Math.round(size.width); meta.height = Math.round(size.height); }
  }
  if (t.category === "text") {
    const text = utf8Text(bytes);
    if (text === null) return { ok: false, status: 415, error: "Text files must be UTF-8." };
    if (t === FILE_TYPES.json) {
      try {
        JSON.parse(text);
      } catch {
        return { ok: false, status: 400, error: "That JSON file doesn't parse." };
      }
    }
    if (info.kind === "section") {
      if (bytes.length > limits.sectionBytes) return { ok: false, status: 413, error: `A section can be at most ${kb(limits.sectionBytes)}.` };
      const title = sectionTitle(text);
      if (title !== null) meta.title = title;
    }
  }
  if (t.category === "font") {
    if (bytes.length > limits.fontBytes) return { ok: false, status: 413, error: `The font is ${kb(bytes.length)}; fonts can be at most ${kb(limits.fontBytes)}. Subset it, or use WOFF2.` };
    const read = await readFontInfo(bytes, t.type).catch((): FontInfo => ({}));
    const guess = fontInfoFromName(info.name);
    const given = { family: cleanFamily(input.family), weight: cleanWeight(input.weight), style: cleanStyle(input.style) };
    if (input.family !== undefined && input.family !== null && input.family !== "" && given.family === null) return { ok: false, status: 400, error: "The family name is letters, digits, spaces and dashes, up to 60 characters." };
    if (input.weight !== undefined && input.weight !== null && input.weight !== "" && given.weight === null) return { ok: false, status: 400, error: 'The weight is a number from 1 to 1000, or a range like "100 900".' };
    if (input.style !== undefined && input.style !== null && input.style !== "" && given.style === null) return { ok: false, status: 400, error: "The style is normal or italic." };
    const family = given.family ?? read.family ?? guess.family;
    if (family === undefined) return { ok: false, status: 400, error: "Couldn't read the font's family name. Send it (family)." };
    meta.family = family;
    meta.weight = given.weight ?? read.weight ?? guess.weight ?? "400";
    meta.style = given.style ?? read.style ?? guess.style ?? "normal";
  }
  return { ok: true, bytes: out, type: t.type, meta };
}

/** A file sent as base64 or a data: URI, as bytes. Null when it isn't base64; a too-big one is refused before decoding. */
export function bytesFromBase64(input: string, max: number): Uint8Array | "too_big" | null {
  const comma = input.startsWith("data:") ? input.indexOf(",") : -1;
  if (input.startsWith("data:") && (comma === -1 || !input.slice(0, comma).endsWith(";base64"))) return null;
  const b64 = (comma === -1 ? input : input.slice(comma + 1)).replace(/\s+/g, "");
  if (b64 === "" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  if (Math.floor((b64.length * 3) / 4) > max + 3) return "too_big";
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// --- CSS ---------------------------------------------------------------------------------

const FONT_FORMAT: Record<string, string> = { "font/woff2": "woff2", "font/woff": "woff", "font/ttf": "truetype", "font/otf": "opentype" };

/** A font's public link (routes/design-files.ts serves it, with CORS); ?v= names the exact file. "" as the origin gives a site-relative link. */
export function fontUrl(origin: string, systemId: string, f: Pick<DsFile, "path" | "sha256">): string {
  return `${origin}/brand/${systemId}/fonts/${encodeURIComponent(f.path.slice("fonts/".length))}?v=${f.sha256.slice(0, 16)}`;
}

/**
 * The @font-face blocks for a system's uploaded fonts, built only from
 * checked values: a family of letters, digits, spaces and dashes; a weight
 * of digits; normal or italic; a URL of percent-encoded path parts and a
 * hex hash. "" when there are none.
 */
export function fontFaceCss(systemId: string, files: readonly DsFile[], origin: string, links: "aired" | "relative" = "aired"): string {
  if (!/^[A-Za-z0-9]{1,64}$/.test(systemId)) return "";
  // "relative": the export's tokens.css, next to its fonts/ folder.
  const url = (f: DsFile) => (links === "relative" ? `fonts/${encodeURIComponent(f.path.slice("fonts/".length))}` : fontUrl(origin, systemId, f));
  return files
    .filter((f) => f.kind === "font" && FONT_FORMAT[f.type] !== undefined)
    .map((f) => {
      const family = cleanFamily(f.meta.family) ?? "Brand font";
      const weight = cleanWeight(f.meta.weight) ?? "400";
      const style = f.meta.style === "italic" ? "italic" : "normal";
      return `@font-face{font-family:"${family}";src:url("${url(f)}") format("${FONT_FORMAT[f.type]}");font-weight:${weight};font-style:${style};font-display:swap}`;
    })
    .join("\n");
}

/**
 * tokens.css with the system's @font-face blocks after its first line (the
 * header comment). The one place the tokens.css builders get uploaded fonts.
 */
export function tokensCssWithFonts(t: SystemTokens, faces: string): string {
  const css = tokensCss(t);
  if (faces === "") return css;
  const nl = css.indexOf("\n");
  return nl === -1 ? `${faces}\n${css}` : `${css.slice(0, nl + 1)}${faces}\n${css.slice(nl + 1)}`;
}

/** The families a system's uploaded fonts give, each once, as typed. */
export const uploadedFamilies = (files: readonly DsFile[]): string[] => [...new Set(files.filter((f) => f.kind === "font" && typeof f.meta.family === "string").map((f) => f.meta.family!))];

/** The fonts in Claude's tokens.json shape, `type.fonts[]`: {family, file, weight, style}. */
export const claudeFontList = (files: readonly DsFile[]): Array<{ family: string; file: string; weight: string; style: string }> =>
  files.filter((f) => f.kind === "font").map((f) => ({ family: f.meta.family ?? "Brand font", file: f.path, weight: f.meta.weight ?? "400", style: f.meta.style ?? "normal" }));

// --- Storage -----------------------------------------------------------------------------

type Env = { DB: D1Database; PAGES_BUCKET: R2Bucket };

type Row = {
  system_id: string;
  path: string;
  kind: string;
  group_name: string | null;
  size: number;
  type: string;
  r2_key: string;
  sha256: string;
  crc32: number;
  meta: string | null;
  position: number;
  created_at: number;
  updated_at: number;
  created_by: number | null;
};

const COLS = "system_id, path, kind, group_name, size, type, r2_key, sha256, crc32, meta, position, created_at, updated_at, created_by";

function parseMeta(json: string | null): FileMeta {
  if (json === null) return {};
  try {
    const v = JSON.parse(json) as Record<string, unknown>;
    const m: FileMeta = {};
    if (typeof v.family === "string") m.family = v.family;
    if (typeof v.weight === "string") m.weight = v.weight;
    if (v.style === "italic" || v.style === "normal") m.style = v.style;
    if (typeof v.width === "number") m.width = v.width;
    if (typeof v.height === "number") m.height = v.height;
    if (typeof v.title === "string") m.title = v.title;
    return m;
  } catch {
    return {};
  }
}

const fileFromRow = (r: Row): DsFile => ({
  systemId: r.system_id,
  path: r.path,
  kind: (FILE_KINDS as readonly string[]).includes(r.kind) ? (r.kind as FileKind) : "asset",
  group: r.group_name,
  size: r.size,
  type: r.type,
  r2Key: r.r2_key,
  sha256: r.sha256,
  crc32: r.crc32,
  meta: parseMeta(r.meta),
  position: r.position,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  createdBy: r.created_by,
});

/**
 * A system's files: sections in their order, then the rest by path. Callers
 * pass a system they already know the reader may see (the owner's, or one
 * shared by link); `owner` narrows it to that owner's rows too.
 */
export async function listFiles(db: D1Database, systemId: string, owner?: KitOwner): Promise<DsFile[]> {
  const q = owner === undefined
    ? db.prepare(`SELECT ${COLS} FROM design_system_files WHERE system_id = ? ORDER BY kind, position, path LIMIT 5000`).bind(systemId)
    : db.prepare(`SELECT ${COLS} FROM design_system_files WHERE system_id = ? AND ${ownerCol(owner)} = ? ORDER BY kind, position, path LIMIT 5000`).bind(systemId, ownerVal(owner));
  const { results } = await q.all<Row>();
  return results.map(fileFromRow);
}

/** Only a system's fonts (what a publish needs for its @font-face blocks). */
export async function listFonts(db: D1Database, systemId: string): Promise<DsFile[]> {
  const { results } = await db.prepare(`SELECT ${COLS} FROM design_system_files WHERE system_id = ? AND kind = 'font' ORDER BY path LIMIT 200`).bind(systemId).all<Row>();
  return results.map(fileFromRow);
}

export async function getFile(db: D1Database, systemId: string, path: string): Promise<DsFile | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM design_system_files WHERE system_id = ? AND path = ?`).bind(systemId, path).first<Row>();
  return r === null ? null : fileFromRow(r);
}

/** One of the owner's systems still exists and is theirs. */
async function ownsSystem(db: D1Database, owner: KitOwner, systemId: string): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS ok FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).first<{ ok: number }>()) !== null;
}

function randomTag(): string {
  const b = crypto.getRandomValues(new Uint8Array(5));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const EXT_OF_TYPE: Record<string, string> = Object.fromEntries(Object.values(FILE_TYPES).map((t) => [t.type, t.exts[0]!]));

export type SaveInput = { info: PathInfo; bytes: Uint8Array; type: string; meta: FileMeta };
export type SaveResult =
  | { ok: true; file: DsFile; created: boolean }
  | { ok: false; reason: "not_found" | "case_taken" | "files" | "bytes" | "sections" };

/**
 * Store a checked file for one of the owner's systems. The bytes go to R2
 * first under a new key; then one statement writes the row, but only while
 * the system is the owner's and the caps hold (counted without this path,
 * so a replacement counts once), and only if the row still points where it
 * did when this started; then the key it replaced is deleted. Two uploads
 * to one path at once: the one that loses deletes its own bytes and tries
 * again, so no key is left in R2 that no row points at.
 */
export async function saveFile(env: Env, owner: KitOwner, systemId: string, input: SaveInput, limits: DesignFileLimits, now = Date.now(), byUser: number | null = null): Promise<SaveResult> {
  const sha = await sha256Hex(input.bytes);
  const crc = crc32(input.bytes);
  const { info } = input;
  const meta = Object.keys(input.meta).length > 0 ? JSON.stringify(input.meta) : null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const old = await env.DB.prepare("SELECT r2_key FROM design_system_files WHERE system_id = ? AND path = ?").bind(systemId, info.path).first<{ r2_key: string }>();
    const key = `ds/${systemId}/${info.kind}/${sha.slice(0, 32)}-${randomTag()}.${EXT_OF_TYPE[input.type] ?? "bin"}`;
    await env.PAGES_BUCKET.put(key, input.bytes, { httpMetadata: { contentType: input.type }, customMetadata: { owner: ownerTag(owner), system: systemId } });
    let changed = 0;
    try {
      const r = await env.DB.prepare(
        `INSERT INTO design_system_files (system_id, owner_id, workspace_id, path, kind, group_name, size, type, r2_key, sha256, crc32, meta, position, created_at, updated_at, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           (SELECT coalesce(max(position), 0) + 1 FROM design_system_files WHERE system_id = ? AND kind = ?),
           ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?)
           AND (SELECT count(*) FROM design_system_files WHERE system_id = ? AND path <> ?) < ?
           AND (SELECT coalesce(sum(size), 0) FROM design_system_files WHERE system_id = ? AND path <> ?) + ? <= ?
           AND (? <> 'section' OR (SELECT count(*) FROM design_system_files WHERE system_id = ? AND kind = 'section' AND path <> ?) < ?)
         ON CONFLICT (system_id, path) DO UPDATE SET
           size = excluded.size, type = excluded.type, r2_key = excluded.r2_key, sha256 = excluded.sha256, crc32 = excluded.crc32,
           meta = excluded.meta, group_name = excluded.group_name, updated_at = excluded.updated_at, created_by = excluded.created_by
         WHERE design_system_files.r2_key = ?`,
      )
        .bind(
          systemId, ...ownerPair(owner), info.path, info.kind, info.group, input.bytes.length, input.type, key, sha, crc, meta,
          systemId, info.kind,
          now, now, byUser,
          systemId, ownerVal(owner),
          systemId, info.path, limits.files,
          systemId, info.path, input.bytes.length, limits.totalBytes,
          info.kind, systemId, info.path, limits.sections,
          old?.r2_key ?? "",
        )
        .run();
      changed = r.meta?.changes ?? 0;
    } catch (err) {
      await env.PAGES_BUCKET.delete(key).catch(() => {});
      if (/UNIQUE/i.test(String(err))) return { ok: false, reason: "case_taken" };
      throw err;
    }
    if (changed === 0) {
      await env.PAGES_BUCKET.delete(key).catch(() => {});
      if (!(await ownsSystem(env.DB, owner, systemId))) return { ok: false, reason: "not_found" };
      const now2 = await env.DB.prepare("SELECT r2_key FROM design_system_files WHERE system_id = ? AND path = ?").bind(systemId, info.path).first<{ r2_key: string }>();
      if ((now2?.r2_key ?? "") !== (old?.r2_key ?? "")) continue;
      const usage = await env.DB.prepare(
        "SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes, sum(CASE WHEN kind = 'section' THEN 1 ELSE 0 END) AS sections FROM design_system_files WHERE system_id = ? AND path <> ?",
      )
        .bind(systemId, info.path)
        .first<{ n: number; bytes: number; sections: number | null }>();
      if ((usage?.n ?? 0) >= limits.files) return { ok: false, reason: "files" };
      if (info.kind === "section" && (usage?.sections ?? 0) >= limits.sections) return { ok: false, reason: "sections" };
      return { ok: false, reason: "bytes" };
    }
    // The replaced bytes go unless a version still holds them (lib/ds-versions.ts).
    if (old !== null) await releaseKeys(env, owner, systemId, [old.r2_key]);
    const file = await getFile(env.DB, systemId, info.path);
    if (file === null) throw new Error("design system file vanished after save");
    return { ok: true, file, created: old === null };
  }
  throw new Error("the file kept changing during the upload");
}

/** Remove one of the owner's files and its bytes. The removed file, or null when there was none. */
export async function deleteFile(env: Env, owner: KitOwner, systemId: string, path: string): Promise<DsFile | null> {
  const file = await getFile(env.DB, systemId, path);
  if (file === null) return null;
  const r = await env.DB.prepare(`DELETE FROM design_system_files WHERE system_id = ? AND ${ownerCol(owner)} = ? AND path = ? AND r2_key = ?`).bind(systemId, ownerVal(owner), path, file.r2Key).run();
  if ((r.meta?.changes ?? 0) === 0) return null;
  await releaseKeys(env, owner, systemId, [file.r2Key]);
  return file;
}

/** Every other cover of a system goes (a new cover with another extension replaces the old one). */
export async function dropOtherCovers(env: Env, owner: KitOwner, systemId: string, keep: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT path FROM design_system_files WHERE system_id = ? AND ${ownerCol(owner)} = ? AND kind = 'cover' AND path <> ?`).bind(systemId, ownerVal(owner), keep).all<{ path: string }>();
  for (const r of results) await deleteFile(env, owner, systemId, r.path);
}

export type ChangeResult = { ok: true; file: DsFile } | { ok: false; reason: "not_found" | "taken" | "bad_move"; error?: string };

/**
 * Move or rename one of the owner's files (same kind: an asset to another
 * group, a section to another name) and change a font's family, weight or
 * style. The bytes stay where they are: only the row changes.
 */
export async function changeFile(
  env: Env,
  owner: KitOwner,
  systemId: string,
  path: string,
  change: { to?: PathInfo; meta?: FileMeta },
  now = Date.now(),
): Promise<ChangeResult> {
  const file = await getFile(env.DB, systemId, path);
  if (file === null || !(await ownsSystem(env.DB, owner, systemId))) return { ok: false, reason: "not_found" };
  const to = change.to;
  if (to !== undefined && (to.kind !== file.kind || to.groupReadme || (to.ext !== extOf(file.path)))) {
    return { ok: false, reason: "bad_move", error: "A file can move to another group or name of the same kind, keeping its extension." };
  }
  const meta = change.meta !== undefined ? JSON.stringify({ ...file.meta, ...change.meta }) : null;
  try {
    const r = await env.DB.prepare(
      `UPDATE design_system_files SET path = ?, group_name = ?, meta = coalesce(?, meta), updated_at = ? WHERE system_id = ? AND ${ownerCol(owner)} = ? AND path = ?`,
    )
      .bind(to?.path ?? file.path, to !== undefined ? to.group : file.group, meta, now, systemId, ownerVal(owner), path)
      .run();
    if ((r.meta?.changes ?? 0) === 0) return { ok: false, reason: "not_found" };
  } catch (err) {
    if (/UNIQUE|PRIMARY/i.test(String(err))) return { ok: false, reason: "taken" };
    throw err;
  }
  const after = await getFile(env.DB, systemId, to?.path ?? file.path);
  return after === null ? { ok: false, reason: "not_found" } : { ok: true, file: after };
}

/** A section's text (Markdown), or null when its bytes can't be read. */
export async function readText(env: Env, file: DsFile): Promise<string | null> {
  try {
    const obj = await env.PAGES_BUCKET.get(file.r2Key);
    return obj === null ? null : await obj.text();
  } catch {
    return null;
  }
}

/** Every section's text, in order: what the book, the export and agents read. */
export async function sectionTexts(env: Env, files: readonly DsFile[]): Promise<Array<{ file: DsFile; text: string }>> {
  const out: Array<{ file: DsFile; text: string }> = [];
  for (const f of files.filter((x) => x.kind === "section").sort((a, b) => a.position - b.position || a.path.localeCompare(b.path))) {
    const text = await readText(env, f);
    if (text !== null) out.push({ file: f, text });
  }
  return out;
}

/** Put the owner's sections in this order; sections not named keep their order, after these. */
export async function orderSections(env: Env, owner: KitOwner, systemId: string, paths: string[], now = Date.now()): Promise<boolean> {
  if (!(await ownsSystem(env.DB, owner, systemId))) return false;
  const { results } = await env.DB.prepare(`SELECT path FROM design_system_files WHERE system_id = ? AND ${ownerCol(owner)} = ? AND kind = 'section' ORDER BY position, path`).bind(systemId, ownerVal(owner)).all<{ path: string }>();
  const all = results.map((r) => r.path);
  const order = [...paths.filter((p, i) => all.includes(p) && paths.indexOf(p) === i), ...all.filter((p) => !paths.includes(p))];
  if (order.length === 0) return true;
  await env.DB.batch(order.map((p, i) => env.DB.prepare(`UPDATE design_system_files SET position = ?, updated_at = ? WHERE system_id = ? AND ${ownerCol(owner)} = ? AND kind = 'section' AND path = ?`).bind(i + 1, now, systemId, ownerVal(owner), p)));
  return true;
}

// --- Asset groups -------------------------------------------------------------------------

type GroupRow = { name: string; position: number; tile: string; readme: string | null };

export async function listGroups(db: D1Database, systemId: string): Promise<AssetGroup[]> {
  const { results } = await db.prepare("SELECT name, position, tile, readme FROM design_system_asset_groups WHERE system_id = ? ORDER BY position, name LIMIT 200").bind(systemId).all<GroupRow>();
  return results.map((r) => ({ name: r.name, position: r.position, tile: (TILES as readonly string[]).includes(r.tile) ? (r.tile as Tile) : "m", readme: r.readme }));
}

/**
 * Every group to show, in order: the ones with settings first, then any
 * group that has files but no settings yet (at tile m), by name.
 */
export function groupsInOrder(groups: readonly AssetGroup[], files: readonly DsFile[]): AssetGroup[] {
  const out = [...groups].sort((a, b) => a.position - b.position);
  const named = new Set(out.map((g) => g.name.toLowerCase()));
  const extra = [...new Set(files.filter((f) => f.kind === "asset" && f.group !== null).map((f) => f.group!))].filter((g) => !named.has(g.toLowerCase())).sort();
  for (const g of extra) out.push({ name: g, tile: "m", readme: null, position: out.length + 1 });
  return out;
}

export type GroupInput = { name: string; tile: Tile; readme: string | null; from?: string };
export type GroupsResult = { ok: true } | { ok: false; reason: "not_found" | "taken" | "too_long" };

/**
 * Set the owner's asset groups: the list given is the whole list, in order,
 * with each one's tile size and README. A group with `from` is a rename:
 * its files move with it (their bytes stay put). Groups left out lose their
 * settings, not their files.
 */
export async function setGroups(env: Env, owner: KitOwner, systemId: string, groups: GroupInput[], now = Date.now()): Promise<GroupsResult> {
  if (!(await ownsSystem(env.DB, owner, systemId))) return { ok: false, reason: "not_found" };
  const stmts: D1PreparedStatement[] = [];
  for (const g of groups) {
    if (g.from === undefined || g.from === g.name) continue;
    const longest = await env.DB.prepare("SELECT coalesce(max(length(path)), 0) AS n FROM design_system_files WHERE system_id = ? AND kind = 'asset' AND group_name = ?").bind(systemId, g.from).first<{ n: number }>();
    if ((longest?.n ?? 0) - g.from.length + g.name.length > PATH_MAX) return { ok: false, reason: "too_long" };
    const prefix = `assets/${g.from}/`;
    stmts.push(
      env.DB.prepare(
        `UPDATE design_system_files SET path = ? || substr(path, ?), group_name = ?, updated_at = ? WHERE system_id = ? AND ${ownerCol(owner)} = ? AND kind = 'asset' AND group_name = ? AND substr(path, 1, ?) = ?`,
      ).bind(`assets/${g.name}/`, prefix.length + 1, g.name, now, systemId, ownerVal(owner), g.from, prefix.length, prefix),
    );
  }
  stmts.push(env.DB.prepare(`DELETE FROM design_system_asset_groups WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)));
  groups.forEach((g, i) => {
    stmts.push(env.DB.prepare("INSERT INTO design_system_asset_groups (system_id, owner_id, workspace_id, name, position, tile, readme) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(systemId, ...ownerPair(owner), g.name, i + 1, g.tile, g.readme));
  });
  try {
    await env.DB.batch(stmts);
  } catch (err) {
    if (/UNIQUE|PRIMARY/i.test(String(err))) return { ok: false, reason: "taken" };
    throw err;
  }
  return { ok: true };
}

/** Set one group's README (an upload of assets/<Group>/README.md), keeping its place and tile; a new group goes last. */
export async function setGroupReadme(env: Env, owner: KitOwner, systemId: string, group: string, readme: string | null): Promise<boolean> {
  if (!(await ownsSystem(env.DB, owner, systemId))) return false;
  await env.DB.prepare(
    `INSERT INTO design_system_asset_groups (system_id, owner_id, workspace_id, name, position, tile, readme)
     VALUES (?, ?, ?, ?, (SELECT coalesce(max(position), 0) + 1 FROM design_system_asset_groups WHERE system_id = ?), 'm', ?)
     ON CONFLICT (system_id, name) DO UPDATE SET readme = excluded.readme`,
  )
    .bind(systemId, ...ownerPair(owner), group, systemId, readme)
    .run();
  return true;
}

// --- Bytes a version may still hold ---------------------------------------------------------

/**
 * Delete R2 objects a write let go of, except those still listed by a live
 * row (another path may point at the same key after a move) or by any of
 * the system's versions (lib/ds-versions.ts keysHeldByVersions): history
 * keeps them, and version pruning or the housekeeping sweep removes them
 * once nothing needs them.
 */
export async function releaseKeys(env: Env, owner: KitOwner, systemId: string, keys: readonly string[]): Promise<void> {
  const mine = keys.filter((k) => k.startsWith(`ds/${systemId}/`));
  if (mine.length === 0) return;
  let held: Set<string>;
  try {
    held = await keysHeldByVersions(env.DB, owner, systemId);
  } catch {
    return; // Can't tell: keep them; the sweep looks again later.
  }
  const live = await liveFileKeys(env.DB, systemId, mine);
  const gone = mine.filter((k) => !held.has(k) && !live.has(k));
  if (gone.length > 0) await deleteKeys(env.PAGES_BUCKET, gone);
}

/** Which of these keys a live file row of the system still points at. */
export async function liveFileKeys(db: D1Database, systemId: string, keys: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (let i = 0; i < keys.length; i += 90) {
    const chunk = keys.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT r2_key FROM design_system_files WHERE system_id = ? AND r2_key IN (${chunk.map(() => "?").join(", ")})`).bind(systemId, ...chunk).all<{ r2_key: string }>();
    for (const r of results) out.add(r.r2_key);
  }
  return out;
}

/** Everything left under a deleted system's file prefix (at most 100 listings). */
async function sweepFilePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const list = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    if (list.objects.length > 0) await bucket.delete(list.objects.map((o) => o.key)).catch(() => {});
    cursor = list.truncated ? list.cursor : undefined;
    if (cursor === undefined) break;
  }
}

// --- Whole systems ---------------------------------------------------------------------------

async function deleteKeys(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000)).catch(() => {});
}

/** A deleted system's files: rows and bytes. Called by lib/brand-store.ts deleteSystem. */
export async function deleteSystemFiles(env: Env, owner: KitOwner, systemId: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT r2_key FROM design_system_files WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).all<{ r2_key: string }>();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM design_system_files WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)),
    env.DB.prepare(`DELETE FROM design_system_asset_groups WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)),
  ]);
  await deleteKeys(env.PAGES_BUCKET, results.map((r) => r.r2_key));
  // Bytes only old versions held: the system is gone, so they go too.
  await sweepFilePrefix(env.PAGES_BUCKET, `ds/${systemId}/`);
}

/** Every file of every system an owner has: account deletion (lib/brand-store.ts deleteOwnerKits). */
export async function deleteOwnerFiles(env: Env, owner: KitOwner): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT system_id, r2_key FROM design_system_files WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)).all<{ system_id: string; r2_key: string }>();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM design_system_files WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)),
    env.DB.prepare(`DELETE FROM design_system_asset_groups WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)),
  ]);
  await deleteKeys(env.PAGES_BUCKET, results.map((r) => r.r2_key));
  for (const id of new Set(results.map((r) => r.system_id))) await sweepFilePrefix(env.PAGES_BUCKET, `ds/${id}/`);
}

/**
 * Copy a system's files and group settings to another system of the same
 * owner (Duplicate). Each copy gets its own key under the new system, so
 * deleting one never removes the other's bytes.
 */
export async function copyFiles(env: Env, owner: KitOwner, fromId: string, toId: string, now = Date.now(), from: KitOwner = owner): Promise<void> {
  if (!(await ownsSystem(env.DB, from, fromId)) || !(await ownsSystem(env.DB, owner, toId))) return;
  for (const f of await listFiles(env.DB, fromId, from)) {
    const obj = await env.PAGES_BUCKET.get(f.r2Key);
    if (obj === null) continue;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const key = `ds/${toId}/${f.kind}/${f.sha256.slice(0, 32)}-${randomTag()}.${EXT_OF_TYPE[f.type] ?? "bin"}`;
    await env.PAGES_BUCKET.put(key, bytes, { httpMetadata: { contentType: f.type }, customMetadata: { owner: ownerTag(owner), system: toId } });
    try {
      await env.DB.prepare(
        `INSERT INTO design_system_files (system_id, owner_id, workspace_id, path, kind, group_name, size, type, r2_key, sha256, crc32, meta, position, created_at, updated_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(toId, ...ownerPair(owner), f.path, f.kind, f.group, f.size, f.type, key, f.sha256, f.crc32, Object.keys(f.meta).length > 0 ? JSON.stringify(f.meta) : null, f.position, now, now, f.createdBy)
        .run();
    } catch (err) {
      await env.PAGES_BUCKET.delete(key).catch(() => {});
      if (!/UNIQUE|PRIMARY/i.test(String(err))) throw err;
    }
  }
  await env.DB.prepare(
    `INSERT OR IGNORE INTO design_system_asset_groups (system_id, owner_id, workspace_id, name, position, tile, readme) SELECT ?, ?, ?, name, position, tile, readme FROM design_system_asset_groups WHERE system_id = ? AND ${ownerCol(from)} = ?`,
  )
    .bind(toId, ...ownerPair(owner), fromId, ownerVal(from))
    .run();
}

/** How much of the caps a system uses. */
export async function usageOf(db: D1Database, systemId: string): Promise<{ files: number; bytes: number; sections: number }> {
  const r = await db
    .prepare("SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes, coalesce(sum(CASE WHEN kind = 'section' THEN 1 ELSE 0 END), 0) AS sections FROM design_system_files WHERE system_id = ?")
    .bind(systemId)
    .first<{ n: number; bytes: number; sections: number }>();
  return { files: r?.n ?? 0, bytes: r?.bytes ?? 0, sections: r?.sections ?? 0 };
}

// --- What callers see ------------------------------------------------------------------------

/** A file as the API, the MCP and the CLI see it. `bookKey` is the system's id (the owner's link). */
export function fileOut(origin: string, systemId: string, f: DsFile, shareToken: string | null = null) {
  const path = encodePath(f.path);
  return {
    path: f.path,
    kind: f.kind,
    group: f.group,
    size: f.size,
    type: f.type,
    sha256: f.sha256,
    url: `${origin}/ds/${systemId}/files/${path}?v=${f.sha256.slice(0, 16)}`,
    ...(shareToken !== null ? { share_url: `${origin}/ds/${shareToken}/files/${path}?v=${f.sha256.slice(0, 16)}` } : {}),
    ...(f.kind === "font" ? { font: { family: f.meta.family ?? null, weight: f.meta.weight ?? "400", style: f.meta.style ?? "normal", url: fontUrl(origin, systemId, f) } } : {}),
    ...(f.kind === "section" ? { title: sectionLabel(f.path, f.meta.title) } : {}),
    ...(f.meta.width !== undefined && f.meta.height !== undefined ? { width: f.meta.width, height: f.meta.height } : {}),
    updated_at: new Date(f.updatedAt).toISOString(),
  };
}

export const groupOut = (g: AssetGroup, files: readonly DsFile[]) => ({
  name: g.name,
  tile: g.tile,
  readme: g.readme,
  count: files.filter((f) => f.kind === "asset" && f.group === g.name).length,
});

// --- History (lib/ds-versions.ts) ------------------------------------------------------------
//
// Every version lists the system's files as they were: a manifest of rows
// pointing at R2 keys, which are never written again, so a version can
// always show and restore its own bytes. Keys a version lists are kept
// (releaseKeys) until pruning or the sweep finds nothing needs them.

/** A file as a version keeps it. */
type ManifestEntry = { path: string; kind: FileKind; group: string | null; size: number; type: string; key: string; sha256: string; crc32: number; meta: FileMeta; position: number };
export type FilesExtras = { manifest: ManifestEntry[]; groups: Array<{ name: string; position: number; tile: Tile; readme: string | null }>; keys: string[] };

/** The system's files and groups as a version's `files` part; null when it has none. */
export async function filesExtras(db: D1Database, systemId: string): Promise<FilesExtras | null> {
  const [list, groups] = await Promise.all([listFiles(db, systemId), listGroups(db, systemId)]);
  if (list.length === 0 && groups.length === 0) return null;
  return {
    manifest: list.map((f) => ({ path: f.path, kind: f.kind, group: f.group, size: f.size, type: f.type, key: f.r2Key, sha256: f.sha256, crc32: f.crc32, meta: f.meta, position: f.position })),
    groups: groups.map((g) => ({ name: g.name, position: g.position, tile: g.tile, readme: g.readme })),
    keys: list.map((f) => f.r2Key),
  };
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A version's files and groups, read defensively from its extras (a stored
 * snapshot): only checked paths, known kinds and keys under this system's
 * own prefix.
 */
export function versionFiles(systemId: string, extras: Record<string, unknown>): { files: DsFile[]; groups: AssetGroup[] } {
  const v = extras.files;
  if (!isRec(v)) return { files: [], groups: [] };
  const files: DsFile[] = [];
  for (const m of Array.isArray(v.manifest) ? v.manifest.slice(0, 5000) : []) {
    if (!isRec(m) || typeof m.path !== "string" || typeof m.key !== "string" || !m.key.startsWith(`ds/${systemId}/`)) continue;
    const info = checkPath(m.path);
    if (!info.ok || info.groupReadme) continue;
    files.push({
      systemId,
      path: info.path,
      kind: info.kind,
      group: info.group,
      size: Number(m.size) || 0,
      type: typeof m.type === "string" ? m.type : "application/octet-stream",
      r2Key: m.key,
      sha256: typeof m.sha256 === "string" ? m.sha256 : "",
      crc32: Number(m.crc32) >>> 0,
      meta: parseMeta(isRec(m.meta) ? JSON.stringify(m.meta) : null),
      position: Number(m.position) || 0,
      createdAt: 0,
      updatedAt: 0,
      createdBy: null,
    });
  }
  const groups: AssetGroup[] = [];
  for (const g of Array.isArray(v.groups) ? v.groups.slice(0, 200) : []) {
    if (!isRec(g)) continue;
    const name = groupName(g.name);
    if (name === null) continue;
    groups.push({ name, position: Number(g.position) || groups.length + 1, tile: (TILES as readonly unknown[]).includes(g.tile) ? (g.tile as Tile) : "m", readme: typeof g.readme === "string" ? g.readme : null });
  }
  return { files, groups };
}

/**
 * Put a version's files back (a restore): its rows replace the system's,
 * for every file whose bytes are still stored, and its group settings
 * replace the groups. Keys the live rows let go of are released.
 */
export async function restoreFiles(env: Env, owner: KitOwner, systemId: string, value: unknown, now = Date.now()): Promise<void> {
  if (!(await ownsSystem(env.DB, owner, systemId))) return;
  const want = versionFiles(systemId, { files: value });
  const kept: DsFile[] = [];
  for (let i = 0; i < want.files.length; i += 50) {
    const chunk = want.files.slice(i, i + 50);
    const heads = await Promise.all(chunk.map((f) => env.PAGES_BUCKET.head(f.r2Key).catch(() => null)));
    chunk.forEach((f, j) => { if (heads[j] !== null) kept.push(f); });
  }
  const before = await listFiles(env.DB, systemId, owner);
  const col = ownerCol(owner);
  const val = ownerVal(owner);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(`DELETE FROM design_system_files WHERE system_id = ? AND ${col} = ?`).bind(systemId, val),
    env.DB.prepare(`DELETE FROM design_system_asset_groups WHERE system_id = ? AND ${col} = ?`).bind(systemId, val),
    ...kept.map((f) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO design_system_files (system_id, owner_id, workspace_id, path, kind, group_name, size, type, r2_key, sha256, crc32, meta, position, created_at, updated_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).bind(systemId, ...ownerPair(owner), f.path, f.kind, f.group, f.size, f.type, f.r2Key, f.sha256, f.crc32, Object.keys(f.meta).length > 0 ? JSON.stringify(f.meta) : null, f.position, now, now),
    ),
    ...want.groups.map((g, i) =>
      env.DB.prepare("INSERT OR IGNORE INTO design_system_asset_groups (system_id, owner_id, workspace_id, name, position, tile, readme) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(systemId, ...ownerPair(owner), g.name, i + 1, g.tile, g.readme),
    ),
  ];
  // D1 runs a batch as one transaction; a very large store goes in a few.
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  const now_ = new Set(kept.map((f) => f.r2Key));
  await releaseKeys(env, owner, systemId, before.map((f) => f.r2Key).filter((k) => !now_.has(k)));
}

extrasProviders.set("files", filesExtras);
extrasRestorers.set("files", (env, owner, systemId, value) => restoreFiles(env, owner, systemId, value));
keyOwners.push({
  root: "ds/",
  systemOf: (key) => /^ds\/([A-Za-z0-9]{8,32})\//.exec(key)?.[1] ?? null,
  live: liveFileKeys,
});

