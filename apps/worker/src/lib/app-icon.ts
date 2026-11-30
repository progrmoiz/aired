/**
 * App icons for installable pages (lib/app-install.ts, routes/app.ts): the
 * first letter or digit of the page's title on its theme colour, drawn here
 * as a PNG. No image library and no fonts: each glyph is a few strokes
 * (lines and arcs), rasterised with anti-aliased round caps, and encoded
 * with the platform's CompressionStream. A title with no letter or digit
 * (all emoji, say) gets aired's signal mark instead.
 *
 * Three shapes:
 * - "any": a rounded square with transparent corners, for launchers that
 *   show icons as they are (desktop Chrome and Edge).
 * - "maskable": full bleed, glyph inside the central safe zone, for
 *   Android, which crops it to its own shape.
 * - "apple": full bleed square, for iOS's home screen (it rounds it itself).
 *
 * No imports, so tests load it directly.
 */

export type IconShape = "any" | "maskable" | "apple";
type Pt = [number, number];
/** A stroke: points in glyph units (cap height 1, y down) and an optional width. */
type Stroke = { pts: Pt[]; w?: number };

const DEG = Math.PI / 180;

/** Points along an ellipse arc, angles in degrees, math orientation (y up), drawn in y-down space. */
function arc(cx: number, cy: number, rx: number, ry: number, a0: number, a1: number): Pt[] {
  const n = Math.max(8, Math.ceil(Math.abs(a1 - a0) / 6));
  const out: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const t = (a0 + ((a1 - a0) * i) / n) * DEG;
    out.push([cx + rx * Math.cos(t), cy - ry * Math.sin(t)]);
  }
  return out;
}
const L = (...pts: Pt[]): Stroke => ({ pts });
const A = (...parts: Pt[][]): Stroke => ({ pts: parts.flat() });

/** A geometric stroke font: A–Z and 0–9, cap height 1. */
const GLYPHS: Record<string, Stroke[]> = {
  A: [L([0, 1], [0.32, 0], [0.64, 1]), L([0.11, 0.66], [0.53, 0.66])],
  B: [A([[0, 0.5], [0, 0], [0.3, 0]], arc(0.3, 0.25, 0.25, 0.25, 90, -90), [[0, 0.5], [0.34, 0.5]], arc(0.34, 0.75, 0.25, 0.25, 90, -90), [[0, 1], [0, 0.5]])],
  C: [A(arc(0.36, 0.5, 0.36, 0.5, 42, 318))],
  D: [A([[0.22, 0], [0, 0], [0, 1], [0.22, 1]], arc(0.22, 0.5, 0.38, 0.5, -90, 90))],
  E: [L([0.54, 0], [0, 0], [0, 1], [0.54, 1]), L([0, 0.5], [0.44, 0.5])],
  F: [L([0.54, 0], [0, 0], [0, 1]), L([0, 0.5], [0.44, 0.5])],
  G: [A(arc(0.36, 0.5, 0.36, 0.5, 42, 360), [[0.72, 0.5], [0.4, 0.5]])],
  H: [L([0, 0], [0, 1]), L([0.58, 0], [0.58, 1]), L([0, 0.5], [0.58, 0.5])],
  I: [L([0, 0], [0, 1])],
  J: [A([[0.46, 0], [0.46, 0.72]], arc(0.23, 0.72, 0.23, 0.28, 0, -180))],
  K: [L([0, 0], [0, 1]), L([0.56, 0], [0, 0.62]), L([0.2, 0.42], [0.6, 1])],
  L: [L([0, 0], [0, 1], [0.5, 1])],
  M: [L([0, 1], [0, 0], [0.36, 0.72], [0.72, 0], [0.72, 1])],
  N: [L([0, 1], [0, 0], [0.6, 1], [0.6, 0])],
  O: [A(arc(0.38, 0.5, 0.38, 0.5, 0, 360))],
  P: [A([[0, 1], [0, 0], [0.32, 0]], arc(0.32, 0.27, 0.27, 0.27, 90, -90), [[0.32, 0.54], [0, 0.54]])],
  Q: [A(arc(0.38, 0.5, 0.38, 0.5, 0, 360)), L([0.46, 0.7], [0.78, 1.04])],
  R: [A([[0, 1], [0, 0], [0.32, 0]], arc(0.32, 0.27, 0.27, 0.27, 90, -90), [[0.32, 0.54], [0, 0.54]]), L([0.3, 0.54], [0.6, 1])],
  S: [A(arc(0.29, 0.26, 0.27, 0.26, 25, 270), arc(0.29, 0.76, 0.3, 0.24, 90, -205))],
  T: [L([0, 0], [0.62, 0]), L([0.31, 0], [0.31, 1])],
  U: [A([[0, 0], [0, 0.68]], arc(0.3, 0.68, 0.3, 0.32, 180, 360), [[0.6, 0.68], [0.6, 0]])],
  V: [L([0, 0], [0.31, 1], [0.62, 0])],
  W: [L([0, 0], [0.19, 1], [0.4, 0.3], [0.61, 1], [0.8, 0])],
  X: [L([0, 0], [0.58, 1]), L([0.58, 0], [0, 1])],
  Y: [L([0, 0], [0.31, 0.52], [0.62, 0]), L([0.31, 0.52], [0.31, 1])],
  Z: [L([0, 0], [0.58, 0], [0, 1], [0.58, 1])],
  "0": [A(arc(0.31, 0.5, 0.31, 0.5, 0, 360))],
  "1": [L([0.06, 0.2], [0.3, 0], [0.3, 1])],
  "2": [A(arc(0.29, 0.28, 0.28, 0.28, 160, -35), [[0, 1], [0.58, 1]])],
  "3": [A(arc(0.28, 0.25, 0.25, 0.25, 150, -90), arc(0.28, 0.74, 0.27, 0.26, 90, -150))],
  "4": [L([0.46, 1], [0.46, 0], [0, 0.68], [0.62, 0.68])],
  "5": [A([[0.54, 0], [0.06, 0], [0.02, 0.45]], arc(0.29, 0.67, 0.34, 0.33, 140, -150))],
  "6": [A([[0.48, 0], [0.06, 0.56]], arc(0.31, 0.69, 0.31, 0.31, 155, -205))],
  "7": [L([0, 0], [0.58, 0], [0.18, 1])],
  "8": [A(arc(0.3, 0.25, 0.24, 0.25, 0, 360)), A(arc(0.3, 0.74, 0.28, 0.26, 0, 360))],
  "9": [A(arc(0.31, 0.31, 0.31, 0.31, -25, 335), [[0.6, 0.4], [0.16, 1]])],
};

/** aired's signal mark (the badge's icon), in glyph units: a dot and two arcs. */
const MARK: Stroke[] = [
  { pts: [[0.28, 0.85]], w: 0.25 },
  { pts: arc(0.28, 0.85, 0.36, 0.36, 90, 0), w: 0.11 },
  { pts: arc(0.28, 0.85, 0.62, 0.62, 90, 0), w: 0.11 },
];

/**
 * The character an icon shows: the first letter or digit of the title,
 * accents dropped and upper-cased, or null for the signal mark.
 */
export function iconLetter(title: string | null | undefined): string | null {
  const plain = (title ?? "").normalize("NFKD");
  for (const ch of plain) {
    const up = ch.toUpperCase();
    if (up.length === 1 && GLYPHS[up] !== undefined) return up;
  }
  return null;
}

/** "#rrggbb" to [r, g, b]; anything else is aired's background. */
export function rgbOf(hex: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (m === null) return [10, 10, 11];
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** WCAG relative luminance of an sRGB colour, 0 (black) to 1 (white). */
export function luminance([r, g, b]: [number, number, number]): number {
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Icon sizes the routes serve: the manifest's 192 and 512, and iOS's 180. */
export const ICON_SIZES = [180, 192, 512] as const;
export type IconSize = (typeof ICON_SIZES)[number];

/**
 * The icon's pixels, RGBA. The glyph is white on dark colours and near
 * black on light ones, so it always reads.
 */
export function renderIcon(opts: { size: number; color: string; letter: string | null; shape: IconShape }): Uint8Array {
  const { size, shape } = opts;
  const bg = rgbOf(opts.color);
  const fg: [number, number, number] = luminance(bg) > 0.45 ? [17, 17, 19] : [255, 255, 255];
  const strokes = opts.letter === null ? MARK : GLYPHS[opts.letter] ?? MARK;

  // Glyph box: the letter's height as a share of the icon. Maskable keeps
  // it inside the central 80% circle Android may crop to.
  const share = shape === "maskable" ? 0.38 : shape === "apple" ? 0.48 : 0.5;
  const scale = size * share;
  const baseWidth = opts.letter === null ? 0.12 : 0.15; // stroke width in glyph units
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of strokes) {
    const pad = (s.w ?? baseWidth) / 2;
    for (const [x, y] of s.pts) {
      minX = Math.min(minX, x - pad); maxX = Math.max(maxX, x + pad);
      minY = Math.min(minY, y - pad); maxY = Math.max(maxY, y + pad);
    }
  }
  const offX = size / 2 - ((minX + maxX) / 2) * scale;
  const offY = size / 2 - ((minY + maxY) / 2) * scale;

  // Coverage of the glyph, union of every stroke segment (max per pixel).
  const cover = new Float32Array(size * size);
  for (const s of strokes) {
    const hw = ((s.w ?? baseWidth) * scale) / 2;
    const pts = s.pts.map(([x, y]) => [offX + x * scale, offY + y * scale] as Pt);
    const segs: Array<[Pt, Pt]> = pts.length === 1 ? [[pts[0]!, pts[0]!]] : pts.slice(1).map((p, i) => [pts[i]!, p]);
    for (const [a, b] of segs) {
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - hw - 1));
      const x1 = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0]) + hw + 1));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - hw - 1));
      const y1 = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1]) + hw + 1));
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const len2 = dx * dx + dy * dy;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5, py = y + 0.5;
          let t = len2 === 0 ? 0 : ((px - a[0]) * dx + (py - a[1]) * dy) / len2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = px - (a[0] + t * dx), ey = py - (a[1] + t * dy);
          const c = hw + 0.5 - Math.sqrt(ex * ex + ey * ey);
          if (c > 0) {
            const i = y * size + x;
            const v = c > 1 ? 1 : c;
            if (v > cover[i]!) cover[i] = v;
          }
        }
      }
    }
  }

  // The tile: rounded corners for "any", full bleed otherwise.
  const radius = shape === "any" ? size * 0.22 : 0;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let alpha = 1;
      if (radius > 0) {
        const cx = x + 0.5 < radius ? radius : x + 0.5 > size - radius ? size - radius : x + 0.5;
        const cy = y + 0.5 < radius ? radius : y + 0.5 > size - radius ? size - radius : y + 0.5;
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        alpha = Math.max(0, Math.min(1, radius - d + 0.5));
      }
      const i = y * size + x;
      const c = cover[i]!;
      const o = i * 4;
      out[o] = Math.round(bg[0] + (fg[0] - bg[0]) * c);
      out[o + 1] = Math.round(bg[1] + (fg[1] - bg[1]) * c);
      out[o + 2] = Math.round(bg[2] + (fg[2] - bg[2]) * c);
      out[o + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

// ─── PNG encoding ───

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** RGBA pixels (width × height) as a PNG file. */
export async function encodePng(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", await deflate(raw)),
    chunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The PNG for an icon. */
export async function iconPng(opts: { size: number; color: string; letter: string | null; shape: IconShape }): Promise<Uint8Array> {
  return encodePng(renderIcon(opts), opts.size, opts.size);
}

/** Width and height of a PNG, or null if the bytes aren't one. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || sig.some((b, i) => bytes[i] !== b)) return null;
  if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== "IHDR") return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}
