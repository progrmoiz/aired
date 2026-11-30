/**
 * Reading an uploaded .zip of a site (lib/site-files.ts has the rules).
 *
 * Two passes. The first reads only the central directory: every name, its
 * type, the declared sizes, the file count and whether there's an
 * index.html, so a bad zip is refused before a byte is unpacked. The second
 * unpacks the kept files one at a time and hands each to `sink` (an R2
 * write), so the whole site is never in memory at once.
 *
 * A zip's sizes are claims. Each file is inflated through
 * DecompressionStream fed a few KB at a time, and stopped as soon as its
 * output passes what's left of the file and site limits: a zip bomb is cut
 * off after at most a few MB, whatever its headers say. The CRC and the
 * declared size are checked against what actually came out.
 *
 * Refused outright: encrypted entries, methods other than stored and
 * deflate, ZIP64, symlinks (Unix mode in the external attributes), names
 * that aren't UTF-8, entries whose data runs past the archive or into the
 * central directory, and anything checkSitePath refuses. Every loop is one
 * pass over the archive or an entry, bounded by the plan's limits.
 *
 * Only imports pure modules, so tests load it directly.
 */

import { crc32 } from "./zip.ts";
import { checkSitePath, commonFolder, looksExecutable, siteFileType, type SiteLimitsLike, type SiteProblem, type SkippedFile } from "./site-files.ts";

/** Bytes handed to the inflater at a time: bounds how much one slice can expand to before the cap is checked. */
const SLICE = 4 * 1024;

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** One file the central directory lists and the site keeps. */
type Planned = {
  /** The path in the site, after a shared top folder is taken off. */
  path: string;
  contentType: string;
  method: 0 | 8;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
};

export type ZipPlan = { files: Planned[]; skipped: SkippedFile[]; centralOffset: number };

const fail = (code: string, message: string, path?: string): { ok: false; problem: SiteProblem } => ({
  ok: false,
  problem: { code, message, ...(path !== undefined ? { path } : {}) },
});

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/**
 * The first pass: what the zip holds and whether it may be a site. Nothing
 * is unpacked. Raw entries (folders and junk included) are capped too, so a
 * central directory of a million empty names is refused at once.
 */
export function planZip(
  zip: Uint8Array,
  limits: SiteLimitsLike,
  /** requireIndex: false for a zip inside a site (a .lottie), which has no index.html. */
  opts: { requireIndex?: boolean } = {},
): { ok: true; plan: ZipPlan } | { ok: false; problem: SiteProblem } {
  if (zip.byteLength < 22) return fail("invalid_zip", "That isn't a zip file.");
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // The end record is in the last 22 + 65,535 bytes (its comment can be that long).
  let eocd = -1;
  const stop = Math.max(0, zip.byteLength - 22 - 0xffff);
  for (let i = zip.byteLength - 22; i >= stop; i--) {
    if (v.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) return fail("invalid_zip", "That isn't a zip file.");
  const disk = v.getUint16(eocd + 4, true);
  const cdDisk = v.getUint16(eocd + 6, true);
  const count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true);
  const cdOffset = v.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0) return fail("invalid_zip", "Split zip archives aren't supported. Zip it again as one file.");
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return fail("invalid_zip", "ZIP64 archives aren't supported. A site this size is over every plan's limit anyway.");
  if (cdOffset + cdSize > eocd) return fail("invalid_zip", "The zip is damaged: its file list runs past its end.");
  const maxEntries = limits.files * 3 + 200;
  if (count > maxEntries) return fail("too_many_files", `The zip has ${count} entries; a site on this plan can have at most ${limits.files} files.`);

  const raw: Array<Planned & { name: string }> = [];
  const skipped: SkippedFile[] = [];
  const cdEnd = cdOffset + cdSize;
  let declared = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > cdEnd || v.getUint32(p, true) !== CENTRAL) return fail("invalid_zip", "The zip is damaged: its file list is cut short.");
    const madeBy = v.getUint16(p + 4, true);
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const compressedSize = v.getUint32(p + 20, true);
    const size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const external = v.getUint32(p + 38, true);
    const localOffset = v.getUint32(p + 42, true);
    const next = p + 46 + nameLen + extraLen + commentLen;
    if (next > cdEnd) return fail("invalid_zip", "The zip is damaged: an entry runs past its file list.");
    let name: string;
    try {
      name = utf8.decode(zip.subarray(p + 46, p + 46 + nameLen));
    } catch {
      return fail("invalid_zip", "A file name in the zip isn't UTF-8. Zip it again with a current zip tool.");
    }
    p = next;
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) return fail("invalid_zip", "ZIP64 archives aren't supported.");
    const verdict = checkSitePath(name);
    if (!verdict.ok) {
      if (verdict.skip) {
        if (verdict.reason !== "a folder" && verdict.reason !== "empty name") skipped.push({ path: printable(name), reason: verdict.reason });
        continue;
      }
      return fail("unsafe_path", `${printable(name)}: ${verdict.reason}.`, printable(name));
    }
    // Unix file mode in the high half of the external attributes: S_IFLNK.
    if (madeBy >>> 8 === 3 && ((external >>> 16) & 0xf000) === 0xa000) return fail("unsafe_path", `${name} is a symlink; a site can only hold real files.`, name);
    if ((flags & 0x0001) !== 0) return fail("invalid_zip", `${name} is encrypted. Zip the site without a password.`, name);
    if (method !== 0 && method !== 8) return fail("invalid_zip", `${name} uses a compression method aired can't read. Zip it again with standard (deflate) compression.`, name);
    const type = siteFileType(name);
    if (!type.ok) {
      if (type.blocked) return fail("file_type_not_allowed", `${name}: programs and server code can't be part of a site.`, name);
      skipped.push({ path: name, reason: "not a file type a static site uses" });
      continue;
    }
    if (method === 0 && compressedSize !== size) return fail("invalid_zip", `The zip is damaged: ${name}'s sizes don't agree.`, name);
    // Deflate adds at most a few bytes per 16 KB block: more compressed data than that can't be an honest file under the limit.
    if (compressedSize > maxCompressed(limits.fileBytes)) return fail("site_too_large", `${name} is bigger than one file can be on this plan.`, name);
    if (size > limits.fileBytes) return fail("site_too_large", `${name} is ${mb(size)}; one file can be at most ${mb(limits.fileBytes)} on this plan.`, name);
    declared += size;
    if (declared > limits.bytes) return fail("site_too_large", `The site is over ${mb(limits.bytes)} unpacked, the most this plan allows.`);
    raw.push({ name, path: name, contentType: type.contentType, method, crc, compressedSize, size, localOffset });
    if (raw.length > limits.files) return fail("too_many_files", `The site has more than ${limits.files} files, the most this plan allows.`);
  }

  // Every kept entry's data in its own place: in order, inside the archive, none overlapping another
  // (overlapping entries are how a small zip makes the inflater read the same bytes over and over).
  const ranges: Array<{ start: number; end: number; name: string }> = [];
  for (const f of raw) {
    const r = dataRange(zip, f, cdOffset);
    if (r === null) return fail("invalid_zip", `The zip is damaged: ${f.name}'s data is out of place.`, f.name);
    ranges.push({ ...r, name: f.name });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]!.start < ranges[i - 1]!.end) return fail("invalid_zip", `The zip is damaged: ${ranges[i]!.name} overlaps another file.`, ranges[i]!.name);
  }

  const prefix = commonFolder(raw.map((f) => f.name));
  const seen = new Set<string>();
  const files: Planned[] = [];
  for (const f of raw) {
    const path = f.name.slice(prefix.length);
    if (prefix !== "") {
      const verdict = checkSitePath(path);
      if (!verdict.ok && !verdict.skip) return fail("unsafe_path", `${path}: ${verdict.reason}.`, path);
    }
    if (seen.has(path)) return fail("duplicate_path", `${path} is in the zip twice.`, path);
    seen.add(path);
    files.push({ path, contentType: f.contentType, method: f.method, crc: f.crc, compressedSize: f.compressedSize, size: f.size, localOffset: f.localOffset });
  }
  if (opts.requireIndex !== false && !seen.has("index.html")) return fail("missing_index", "A site needs an index.html at its top (or inside the one folder everything is in).");
  return { ok: true, plan: { files, skipped, centralOffset: cdOffset } };
}

/** The most compressed data a file of `fileBytes` can honestly be: deflate's worst case, plus a little. */
export function maxCompressed(fileBytes: number): number {
  return fileBytes + Math.ceil(fileBytes / 16384) * 5 + 1024;
}

/** Where an entry's data starts and ends, from its local header; null when it's out of bounds. */
function dataRange(zip: Uint8Array, f: Pick<Planned, "localOffset" | "compressedSize">, centralOffset: number): { start: number; end: number } | null {
  if (f.localOffset + 30 > centralOffset) return null;
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  if (v.getUint32(f.localOffset, true) !== LOCAL) return null;
  const start = f.localOffset + 30 + v.getUint16(f.localOffset + 26, true) + v.getUint16(f.localOffset + 28, true);
  const end = start + f.compressedSize;
  return end > centralOffset ? null : { start, end };
}

/** Thrown inside inflate when the output passes its cap. */
class OverCap extends Error {}

/**
 * Raw deflate data, inflated a slice at a time; stops with OverCap as soon
 * as the output passes `cap` bytes, and throws on damaged data.
 */
export async function inflateCapped(data: Uint8Array, cap: number): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let stopped = false;
  const feed = (async () => {
    for (let i = 0; i < data.byteLength && !stopped; i += SLICE) {
      await writer.ready;
      if (stopped) return;
      await writer.write(data.subarray(i, Math.min(i + SLICE, data.byteLength)));
    }
    if (!stopped) await writer.close();
  })().catch(() => {});
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) throw new OverCap();
      chunks.push(value);
    }
  } catch (err) {
    stopped = true;
    await reader.cancel().catch(() => {});
    await writer.abort().catch(() => {});
    await feed;
    throw err;
  }
  await feed;
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export type UnzippedFile = { path: string; bytes: Uint8Array; contentType: string };

/**
 * The second pass: each planned file unpacked, checked (size, CRC, not a
 * program) and passed to `sink`, in order. The first problem stops it;
 * files already handed to the sink are the caller's to clean up.
 */
export async function unpackZip(
  zip: Uint8Array,
  plan: ZipPlan,
  limits: SiteLimitsLike,
  sink: (file: UnzippedFile) => Promise<void>,
): Promise<{ ok: true; bytes: number } | { ok: false; problem: SiteProblem }> {
  let total = 0;
  for (const f of plan.files) {
    const range = dataRange(zip, f, plan.centralOffset);
    if (range === null) return fail("invalid_zip", `The zip is damaged: ${f.path}'s data is out of place.`, f.path);
    const data = zip.subarray(range.start, range.end);
    const room = Math.min(limits.fileBytes, limits.bytes - total);
    let bytes: Uint8Array;
    if (f.method === 0) {
      bytes = data;
    } else {
      try {
        // One byte past what's declared is enough to know the claim was false.
        bytes = await inflateCapped(data, Math.min(room, f.size + 1));
      } catch (err) {
        if (err instanceof OverCap) {
          return f.size + 1 <= room
            ? fail("invalid_zip", `The zip is damaged: ${f.path} unpacks to more than it says.`, f.path)
            : fail("site_too_large", `${f.path} unpacks to more than this plan allows.`, f.path);
        }
        return fail("invalid_zip", `The zip is damaged: ${f.path} can't be unpacked.`, f.path);
      }
    }
    if (bytes.byteLength !== f.size) return fail("invalid_zip", `The zip is damaged: ${f.path} isn't the size it says.`, f.path);
    if (crc32(bytes) !== f.crc >>> 0) return fail("invalid_zip", `The zip is damaged: ${f.path} doesn't match its checksum.`, f.path);
    if (looksExecutable(bytes.subarray(0, 8))) return fail("file_type_not_allowed", `${f.path}: this file is a program, whatever it's called.`, f.path);
    total += bytes.byteLength;
    if (total > limits.bytes) return fail("site_too_large", `The site is over ${mb(limits.bytes)} unpacked, the most this plan allows.`);
    await sink({ path: f.path, bytes, contentType: f.contentType });
  }
  return { ok: true, bytes: total };
}

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

function printable(p: string): string {
  let out = "";
  for (let i = 0; i < p.length && out.length < 120; i++) {
    const ch = p.charCodeAt(i);
    out += ch < 0x20 || ch === 0x7f ? "?" : p[i];
  }
  return out;
}
