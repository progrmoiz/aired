/**
 * Tables in and out: CSV read from a source (a Google Sheet, a CSV URL),
 * and CSV or XLSX written for a download (the Data panel, any <table> on a
 * page whose owner allows it).
 *
 * XLSX is written here, with no library: a zip (deflated with the
 * platform's CompressionStream when there is one, stored otherwise) of the
 * five small XML files Excel, Numbers, LibreOffice and Google Sheets need.
 * Strings go in as inline strings, which a spreadsheet never runs as a
 * formula; CSV cells that start like a formula get a leading ' (as
 * lib/collect-csv.ts does for viewers' entries).
 *
 * No runtime imports beyond collect-csv's cell, so tests load it directly.
 */


export type Cell = string | number | boolean | null;

// --- CSV in --------------------------------------------------------------------

function delimiterOf(firstLine: string): string {
  const counts = [",", ";", "\t"].map((d) => [d, firstLine.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0]![1] > 0 ? counts[0]![0] : ",";
}

/** RFC 4180 CSV (quotes, "" escapes, CRLF or LF, a BOM) as rows of cells. Comma, semicolon or tab, by the first line. */
export function parseCsv(text: string, maxRows = Infinity): string[][] {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const nl = s.search(/\r?\n/);
  const d = delimiterOf(nl < 0 ? s : s.slice(0, nl));
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === d) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (!(row.length === 1 && row[0] === "")) rows.push(row);
      row = [];
      if (rows.length >= maxRows) return rows;
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
  }
  return rows;
}

/** A CSV cell as a value: plain numbers become numbers ("007" and "1,200" stay text). */
export function csvValue(v: string): Cell {
  if (/^-?(0|[1-9]\d{0,14})(\.\d{1,12})?$/.test(v)) return Number(v);
  return v;
}

/** CSV text as row objects keyed by the header row (blank or repeated headers get a number). */
export function csvToRows(text: string, maxRows = Infinity): Record<string, Cell>[] {
  const table = parseCsv(text, maxRows === Infinity ? Infinity : maxRows + 1);
  if (table.length === 0) return [];
  const seen = new Map<string, number>();
  const head = table[0]!.map((h, i) => {
    const base = h.trim() || `column_${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
  return table.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, csvValue(r[i] ?? "")])));
}

// --- CSV out -------------------------------------------------------------------

function textOf(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/**
 * A text cell for a download: always quoted, so no separator (a comma, or
 * the semicolon some locales split on) inside it starts a new cell, with a
 * leading ' when it starts like a formula after any spaces.
 */
export function csvTextCell(value: string): string {
  const safe = /^\s*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** A header and rows as CSV, CRLF line ends, formula-safe: numbers bare, every text cell quoted. */
export function tableToCsv(columns: string[], rows: unknown[][]): string {
  const line = (cells: unknown[]) => cells.map((c) => (typeof c === "number" || typeof c === "boolean" ? String(c) : c === null || c === undefined ? "" : csvTextCell(textOf(c)))).join(",");
  return [line(columns), ...rows.map(line)].join("\r\n") + "\r\n";
}

/** Row objects as a header (the columns given) and value rows. */
export function rowsToTable(rows: Record<string, unknown>[], columns: string[]): unknown[][] {
  return rows.map((r) => columns.map((c) => r[c] ?? null));
}

// --- XLSX out ------------------------------------------------------------------

const enc = new TextEncoder();

function xml(s: string): string {
  // Characters XML 1.0 can't hold are dropped; the rest escaped.
  return s
    .replace(/[^\u0009\u000a\u000d -퟿-�\u{10000}-\u{10ffff}]/gu, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function colName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function cellXml(ref: string, v: unknown, style: number): string {
  const s = style ? ` s="${style}"` : "";
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number" && Number.isFinite(v)) return `<c r="${ref}"${s}><v>${v}</v></c>`;
  if (typeof v === "boolean") return `<c r="${ref}"${s} t="b"><v>${v ? 1 : 0}</v></c>`;
  const text = textOf(v).slice(0, 32_767); // a cell's limit
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
}

function sheetXml(columns: string[], rows: unknown[][]): string {
  const lines: string[] = [];
  const widths = columns.map((c, i) => Math.min(60, Math.max(8, c.length + 2, ...rows.slice(0, 200).map((r) => textOf(r[i]).length + 1))));
  lines.push(`<row r="1">${columns.map((c, i) => cellXml(`${colName(i)}1`, c, 1)).join("")}</row>`);
  rows.forEach((r, ri) => {
    const n = ri + 2;
    lines.push(`<row r="${n}">${columns.map((_, ci) => cellXml(`${colName(ci)}${n}`, r[ci], 0)).join("")}</row>`);
  });
  const cols = widths.length > 0 ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${cols}<sheetData>${lines.join("")}</sheetData></worksheet>`;
}

/** A sheet name Excel takes: up to 31 characters, none of []:*?/\ . */
export function sheetName(name: string): string {
  return name.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || "Sheet1";
}

function xlsxParts(columns: string[], rows: unknown[][], name: string): Array<[string, string]> {
  return [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheetName(name))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      "xl/styles.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`,
    ],
    ["xl/worksheets/sheet1.xml", sheetXml(columns, rows)],
  ];
}

let crcTable: Uint32Array | null = null;
export function crc32(data: Uint8Array): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate-raw" as ConstructorParameters<typeof CompressionStream>[0]));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/** A zip of these files (UTF-8 names), deflated where that's smaller. */
export async function zip(files: Array<[string, Uint8Array]>): Promise<Uint8Array> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  // 2026-01-01 00:00 in DOS time: the files have no real date, and a fixed one keeps output stable.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const [name, data] of files) {
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const deflated = await deflateRaw(data);
    const useDeflate = deflated !== null && deflated.length < data.length;
    const body = useDeflate ? deflated! : data;
    const method = useDeflate ? 8 : 0;
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** One sheet: a bold, frozen header row, then the rows. */
export async function tableToXlsx(columns: string[], rows: unknown[][], name = "Sheet1"): Promise<Uint8Array> {
  return zip(xlsxParts(columns, rows, name).map(([n, s]) => [n, enc.encode(s)]));
}

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** A file name part from a title or dataset name: letters, digits, - and _. */
export function fileSlug(s: string, fallback = "table"): string {
  const slug = s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return slug || fallback;
}
