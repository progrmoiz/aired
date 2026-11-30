/**
 * A small ZIP writer for exports: the slide images of a deck (.zip) and
 * PowerPoint files (.pptx, which are ZIP packages). No imports, so tests
 * load it directly.
 *
 * Every entry is stored, not compressed: the big parts are PNGs, which are
 * compressed already, and stored entries let the whole archive's length,
 * and every offset in it, be known before a byte is sent. So a deck's
 * images stream from R2 one at a time into the response (a Worker has
 * 128 MB; a 2x deck can be bigger than that) with a real Content-Length.
 *
 * An entry is either bytes in hand, or a file whose size and CRC-32 were
 * noted when it was written (R2 custom metadata) and whose bytes are opened
 * only when the stream reaches it. Those are checked as they pass: a file
 * that changed since its size and CRC were read ends the stream with an
 * error rather than send a broken archive.
 *
 * No ZIP64: refused past 4 GB or 65,535 entries, far beyond what an export
 * can hold. Names are UTF-8 (general purpose flag bit 11).
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (the ZIP and PNG one). Pass the previous value to continue over more bytes. */
export function crc32(bytes: Uint8Array, prev = 0): number {
  let c = (prev ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Bytes in hand. */
export type ZipBytes = { name: string; data: Uint8Array };
/** A file opened when the stream gets to it, whose size and CRC are known now. */
export type ZipLazy = { name: string; size: number; crc: number; open: () => Promise<ReadableStream<Uint8Array> | Uint8Array | null> };
export type ZipEntry = ZipBytes | ZipLazy;

const enc = new TextEncoder();
const MAX_U32 = 0xffffffff;

/** 1 Jan 2026, 00:00, in DOS form: fixed, so the same files make the same archive. */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

type Planned = { entry: ZipEntry; name: Uint8Array; size: number; crc: number; offset: number };

function plan(entries: ZipEntry[]): { files: Planned[]; centralOffset: number; centralSize: number; total: number } {
  if (entries.length > 0xffff) throw new Error("too many zip entries");
  const seen = new Set<string>();
  const files: Planned[] = [];
  let offset = 0;
  for (const entry of entries) {
    if (seen.has(entry.name)) throw new Error(`duplicate zip entry ${entry.name}`);
    seen.add(entry.name);
    const name = enc.encode(entry.name);
    const size = "data" in entry ? entry.data.byteLength : entry.size;
    const crc = "data" in entry ? crc32(entry.data) : entry.crc >>> 0;
    if (!Number.isInteger(size) || size < 0) throw new Error(`bad size for ${entry.name}`);
    files.push({ entry, name, size, crc, offset });
    offset += 30 + name.byteLength + size;
  }
  const centralOffset = offset;
  const centralSize = files.reduce((n, f) => n + 46 + f.name.byteLength, 0);
  const total = centralOffset + centralSize + 22;
  if (total > MAX_U32) throw new Error("zip too large");
  return { files, centralOffset, centralSize, total };
}

function localHeader(f: Planned): Uint8Array {
  const b = new Uint8Array(30 + f.name.byteLength);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 20, true); // version needed: 2.0
  v.setUint16(6, 0x0800, true); // UTF-8 names
  v.setUint16(8, 0, true); // stored
  v.setUint16(10, DOS_TIME, true);
  v.setUint16(12, DOS_DATE, true);
  v.setUint32(14, f.crc, true);
  v.setUint32(18, f.size, true);
  v.setUint32(22, f.size, true);
  v.setUint16(26, f.name.byteLength, true);
  v.setUint16(28, 0, true);
  b.set(f.name, 30);
  return b;
}

function centralDirectory(files: Planned[], centralOffset: number, centralSize: number): Uint8Array {
  const b = new Uint8Array(centralSize + 22);
  const v = new DataView(b.buffer);
  let p = 0;
  for (const f of files) {
    v.setUint32(p, 0x02014b50, true);
    v.setUint16(p + 4, 20, true); // made by: 2.0, MS-DOS
    v.setUint16(p + 6, 20, true);
    v.setUint16(p + 8, 0x0800, true);
    v.setUint16(p + 10, 0, true);
    v.setUint16(p + 12, DOS_TIME, true);
    v.setUint16(p + 14, DOS_DATE, true);
    v.setUint32(p + 16, f.crc, true);
    v.setUint32(p + 20, f.size, true);
    v.setUint32(p + 24, f.size, true);
    v.setUint16(p + 28, f.name.byteLength, true);
    // extra, comment, disk, internal attributes: 0
    v.setUint32(p + 38, 0, true); // external attributes
    v.setUint32(p + 42, f.offset, true);
    b.set(f.name, p + 46);
    p += 46 + f.name.byteLength;
  }
  v.setUint32(p, 0x06054b50, true);
  v.setUint16(p + 8, files.length, true);
  v.setUint16(p + 10, files.length, true);
  v.setUint32(p + 12, centralSize, true);
  v.setUint32(p + 16, centralOffset, true);
  return b;
}

/** The archive's length in bytes, for Content-Length. */
export function zipSize(entries: ZipEntry[]): number {
  return plan(entries).total;
}

/** The whole archive in memory (small archives: tests, PowerPoint files without big images). */
export async function zipBytes(entries: ZipEntry[]): Promise<Uint8Array> {
  const stream = zipStream(entries);
  const out = new Uint8Array(stream.size);
  let p = 0;
  const reader = stream.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.set(value, p);
    p += value.byteLength;
  }
  if (p !== out.byteLength) throw new Error("zip came out short");
  return out;
}

/**
 * The archive as a stream, and its length. Lazy entries are opened one at
 * a time, in order, and checked against the size and CRC they promised.
 */
export function zipStream(entries: ZipEntry[]): { body: ReadableStream<Uint8Array>; size: number } {
  const { files, centralOffset, centralSize, total } = plan(entries);
  let i = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let seen = 0;
  let crc = 0;
  const check = (f: Planned) => {
    if (seen !== f.size || crc !== f.crc) throw new Error(`${f.entry.name} changed while the archive was being sent`);
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (reader !== null) {
          const f = files[i]!;
          const { done, value } = await reader.read();
          if (!done) {
            seen += value.byteLength;
            if (seen > f.size) throw new Error(`${f.entry.name} changed while the archive was being sent`);
            crc = crc32(value, crc);
            controller.enqueue(value);
            return;
          }
          check(f);
          reader = null;
          i++;
        }
        if (i >= files.length) {
          controller.enqueue(centralDirectory(files, centralOffset, centralSize));
          controller.close();
          return;
        }
        const f = files[i]!;
        controller.enqueue(localHeader(f));
        if ("data" in f.entry) {
          if (f.entry.data.byteLength > 0) controller.enqueue(f.entry.data);
          i++;
          return;
        }
        const opened = await f.entry.open();
        if (opened === null) throw new Error(`${f.entry.name} is missing`);
        if (opened instanceof Uint8Array) {
          seen = opened.byteLength;
          crc = crc32(opened);
          check(f);
          if (opened.byteLength > 0) controller.enqueue(opened);
          i++;
          return;
        }
        reader = opened.getReader();
        seen = 0;
        crc = 0;
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      reader?.cancel().catch(() => {});
    },
  });
  return { body, size: total };
}
