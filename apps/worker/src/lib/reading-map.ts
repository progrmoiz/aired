/**
 * The reading map: which sections of a page each viewer reached, and the
 * seconds on each. Pro.
 *
 * In the browser (lib/open-beacon.ts, only when the owner is on Pro and the
 * page isn't a deck): the page's sections are its h1–h3 headings (when it
 * has two or more), else its <section>s (two or more), else viewport-height
 * bands (up to READING_BANDS_MAX). An IntersectionObserver says which
 * section is being read (headings: the last one above a line 30% down the
 * screen; sections: the one across the middle); bands follow the scroll.
 * Visible time is added to that section. The totals ride on the open
 * beacon's own sends (open, each minute, on leaving), as `read`:
 *   { k: "h" | "s" | "b", t: [titles], ms: [ms per section, -1 never reached] }
 * Nothing extra is sent: with Do Not Track or Global Privacy Control the
 * open beacon sends no more than the open, so no reading map either.
 *
 * At the beacon (routes/opens.ts): parsed here in one pass over at most
 * READING_SECTIONS_MAX entries, each title cut before it's cleaned, so the
 * work is linear and capped. Stored as one row per counted open (the open
 * must be in page_opens, same owner, not limited): totals, never events.
 *
 * Titles come from the visitor's browser, so a visitor could send made-up
 * ones. The owner's view prefers the page's own outline, parsed from the
 * stored HTML (parseOutline), whenever visits saw it. Otherwise it takes the
 * outline most visits through recipient links and confirmed emails saw
 * (their tokens can't be forged); with only anonymous visits it keeps the
 * numbers but shows "Section n", never their titles.
 *
 * No runtime imports beyond import-free modules, so tests load it directly.
 */

import { READING_BANDS_MAX, READING_SECTIONS_MAX, READING_TITLE_MAX } from "./alert-limits.ts";
import { parseRecipientKey, type LinkInfo } from "./opens.ts";

export type ReadingKind = "h" | "s" | "b";
export type Reading = { kind: ReadingKind; titles: string[]; ms: number[] };

/** One line, no control or direction characters, at most READING_TITLE_MAX characters. Linear in its (pre-cut) input. */
export function cleanTitle(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v
    .slice(0, READING_TITLE_MAX * 4)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...s];
  return chars.length <= READING_TITLE_MAX ? s : `${chars.slice(0, READING_TITLE_MAX - 1).join("")}…`;
}

/**
 * The beacon's `read` field, checked: null when absent or malformed (the open
 * still counts; only the reading map is skipped). Each time is capped at the
 * load's visible time `totalMs`.
 */
export function parseReading(raw: unknown, totalMs: number): Reading | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kind = r.k;
  if (kind !== "h" && kind !== "s" && kind !== "b") return null;
  const max = kind === "b" ? READING_BANDS_MAX : READING_SECTIONS_MAX;
  if (!Array.isArray(r.ms) || r.ms.length === 0 || r.ms.length > max) return null;
  const titlesRaw = r.t === undefined ? [] : r.t;
  if (!Array.isArray(titlesRaw)) return null;
  if (kind === "b" ? titlesRaw.length !== 0 : titlesRaw.length !== r.ms.length) return null;
  const cap = Math.max(0, Math.floor(totalMs));
  const ms: number[] = [];
  for (const v of r.ms) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < -1) return null;
    ms.push(v < 0 ? -1 : Math.min(Math.round(v), cap));
  }
  const titles: string[] = [];
  for (let i = 0; i < titlesRaw.length; i++) titles.push(cleanTitle(titlesRaw[i]) || `Section ${i + 1}`);
  return { kind, titles, ms };
}

/** A short key for an outline (kind and titles), so visits that saw the same page group together. */
export async function outlineKey(kind: ReadingKind, titles: string[]): Promise<string> {
  if (kind === "b") return "b";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${kind}\n${titles.join("\n")}`)));
  let hex = "";
  for (const b of digest.slice(0, 8)) hex += b.toString(16).padStart(2, "0");
  return `${kind}${hex}`;
}

// --- The page's own outline -----------------------------------------------------------------

/** Bytes of the stored page looked at, and characters read inside one heading. */
export const OUTLINE_SCAN_MAX = 2 * 1024 * 1024;
const HEADING_SCAN_MAX = 4000;
const SKIP_TAGS = new Set(["script", "style", "template", "noscript", "textarea", "title", "svg", "math"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Text of an HTML fragment as textContent would give it: tags dropped (one pass), common entities decoded. */
function textOf(fragment: string): string {
  let out = "";
  let inTag = false;
  for (let i = 0; i < fragment.length; i++) {
    const ch = fragment[i]!;
    if (inTag) { if (ch === ">") inTag = false; continue; }
    if (ch === "<") { inTag = true; continue; }
    out += ch;
  }
  return out.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** An attribute's quoted value in one opening tag (already cut to that tag), or "". */
function attrOf(tag: string, lowTag: string, name: string): string {
  const at = lowTag.indexOf(`${name}=`);
  if (at < 0) return "";
  const q = tag[at + name.length + 1];
  if (q !== '"' && q !== "'") return "";
  const end = tag.indexOf(q, at + name.length + 2);
  return end < 0 ? "" : textOf(tag.slice(at + name.length + 2, end));
}

/** A title the way the beacon makes it: whitespace collapsed, trimmed, cut to the title length, then cleaned. */
const asBeacon = (t: string) => cleanTitle(t.replace(/\s+/g, " ").trim().slice(0, READING_TITLE_MAX));

/**
 * The outline the beacon would find in the page as stored, from the owner's own
 * HTML: h1–h3 headings when there are two or more (aria-label first, as the
 * beacon does), else <section>s (titled by their aria-label or first h1–h4).
 * Null for neither (screen bands, or a page drawn by script).
 *
 * One forward pass over at most OUTLINE_SCAN_MAX characters: each tag is read
 * once, skipped elements (script, style, …) are jumped over, a heading's text
 * is read from at most HEADING_SCAN_MAX characters, and the pass stops once it
 * has READING_SECTIONS_MAX headings. So the work is linear and capped.
 */
export function parseOutline(html: string): { kind: "h" | "s"; titles: string[] } | null {
  const src = html.length > OUTLINE_SCAN_MAX ? html.slice(0, OUTLINE_SCAN_MAX) : html;
  const low = src.toLowerCase();
  const heads: string[] = [];
  const sections: string[] = [];
  let untitled = -1;
  let i = 0;
  while (i < low.length && heads.length < READING_SECTIONS_MAX) {
    const lt = low.indexOf("<", i);
    if (lt < 0) break;
    if (low.startsWith("<!--", lt)) {
      const end = low.indexOf("-->", lt + 4);
      i = end < 0 ? low.length : end + 3;
      continue;
    }
    // A section's title is a heading inside it (the beacon's querySelector), so its end stops the search.
    if (low.startsWith("</section", lt)) untitled = -1;
    let n = lt + 1;
    while (n < low.length && n - lt <= 10 && /[a-z0-9]/.test(low[n]!)) n++;
    const name = low.slice(lt + 1, n);
    const gt = low.indexOf(">", n);
    // No ">" anywhere after this: no more whole tags, so stop (searching again from each later "<" would be quadratic).
    if (gt < 0) break;
    if (name === "") { i = lt + 1; continue; }
    if (SKIP_TAGS.has(name)) {
      const close = low.indexOf(`</${name}`, gt);
      i = close < 0 ? low.length : close + name.length + 2;
      continue;
    }
    const heading = name === "h1" || name === "h2" || name === "h3";
    if (heading || (name === "h4" && untitled >= 0)) {
      const windowEnd = Math.min(low.length, gt + 1 + HEADING_SCAN_MAX);
      const rel = low.slice(gt + 1, windowEnd).indexOf(`</${name}`);
      const innerEnd = rel < 0 ? windowEnd : gt + 1 + rel;
      const text = textOf(src.slice(gt + 1, innerEnd));
      const aria = attrOf(src.slice(lt, gt), low.slice(lt, gt), "aria-label");
      if (heading) heads.push(asBeacon(aria || text));
      if (untitled >= 0) { sections[untitled] = asBeacon(text); untitled = -1; }
      i = rel < 0 ? gt + 1 : innerEnd;
      continue;
    }
    if (name === "section" && sections.length < READING_SECTIONS_MAX) {
      const aria = attrOf(src.slice(lt, gt), low.slice(lt, gt), "aria-label");
      sections.push(asBeacon(aria));
      untitled = aria === "" ? sections.length - 1 : -1;
    }
    i = gt + 1;
  }
  if (heads.length >= 2) return { kind: "h", titles: heads.map((t, k) => t || `Section ${k + 1}`) };
  if (sections.length >= 2) return { kind: "s", titles: sections.map((t, k) => t || `Section ${k + 1}`) };
  return null;
}

// --- Storage ------------------------------------------------------------------------------

/**
 * Write a load's reading totals, only if its open is counted (in page_opens
 * for this owner, not limited). One statement, so a load that was never
 * counted, or whose open was taken back, writes nothing.
 */
export async function saveReading(db: D1Database, o: { pageId: string; loadId: string; ownerId: number; reading: Reading; now: number }): Promise<boolean> {
  const key = await outlineKey(o.reading.kind, o.reading.titles);
  const res = await db
    .prepare(
      `INSERT INTO page_reading (page_id, load_id, owner_id, kind, outline, outline_key, ms, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM page_opens WHERE page_id = ? AND load_id = ? AND owner_id = ? AND limited = 0)
       ON CONFLICT (page_id, load_id) DO UPDATE SET kind = excluded.kind, outline = excluded.outline, outline_key = excluded.outline_key, ms = excluded.ms, updated_at = excluded.updated_at
       WHERE page_reading.owner_id = excluded.owner_id`,
    )
    .bind(o.pageId, o.loadId, o.ownerId, o.reading.kind, JSON.stringify(o.reading.titles), key, JSON.stringify(o.reading.ms), o.now, o.pageId, o.loadId, o.ownerId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export type ReadingRow = { loadId: string; recipient: string; openedAt: number; kind: ReadingKind; titles: string[]; key: string; ms: number[] };

function parseArr<T>(raw: string, ok: (v: unknown) => v is T, max: number): T[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.slice(0, max).filter(ok) : [];
  } catch {
    return [];
  }
}
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A page's reading rows since `since`, with each open's recipient, newest first. */
export async function readingRows(db: D1Database, pageId: string, ownerId: number, since: number, max = 5000): Promise<ReadingRow[]> {
  const res = await db
    .prepare(
      `SELECT r.load_id, o.recipient, o.opened_at, r.kind, r.outline, r.outline_key, r.ms FROM page_reading r
       JOIN page_opens o ON o.page_id = r.page_id AND o.load_id = r.load_id AND o.owner_id = r.owner_id
       WHERE r.page_id = ? AND r.owner_id = ? AND o.opened_at >= ? ORDER BY o.opened_at DESC LIMIT ?`,
    )
    .bind(pageId, ownerId, since, max)
    .all<{ load_id: string; recipient: string; opened_at: number; kind: string; outline: string; outline_key: string; ms: string }>();
  return (res.results ?? []).map((r) => ({
    loadId: r.load_id, recipient: r.recipient, openedAt: r.opened_at, kind: r.kind === "s" ? "s" : r.kind === "b" ? "b" : "h",
    titles: parseArr(r.outline, isStr, READING_SECTIONS_MAX), key: r.outline_key, ms: parseArr(r.ms, isNum, READING_SECTIONS_MAX),
  }));
}

// --- The owner's report ----------------------------------------------------------------------

export type SectionStat = { index: number; title: string; reached: number; reached_pct: number; seconds: number; average_seconds: number };
export type PersonReading = {
  key: string; kind: "link" | "email" | "typed"; name: string; visits: number; last_at: string;
  sections: Array<{ index: number; seconds: number; reached: boolean }>; furthest: number;
};
export type ReadingReport = {
  id: string; days: number; kind: ReadingKind | null; outline: Array<{ index: number; title: string }>;
  /** page: the owner's own HTML; recipients: as recipient-link visitors' browsers saw them; generic: Section n / Screen n. */
  titles_from: "page" | "recipients" | "generic";
  visits: number; other_layouts: number; all: SectionStat[]; people: PersonReading[];
};

/**
 * The report: the outline most visits agree on (recipient visits first),
 * every visit with that outline summed per section, and the same per
 * recipient. Visits with another outline (the page changed, or made-up
 * titles) are counted in other_layouts, not mixed in.
 */
export function buildReadingReport(input: {
  id: string; days: number; rows: ReadonlyArray<ReadingRow>; links: ReadonlyArray<LinkInfo>;
  /** The outline parsed from the owner's stored page (parseOutline) and its outlineKey, when it has one. */
  page?: { kind: "h" | "s"; titles: string[]; key: string } | null;
}): ReadingReport {
  const empty: ReadingReport = { id: input.id, days: input.days, kind: null, outline: [], titles_from: "generic", visits: 0, other_layouts: 0, all: [], people: [] };
  if (input.rows.length === 0) return empty;
  // Votes: [recipient visits, all visits, newest] per outline key.
  const votes = new Map<string, { named: number; all: number; newest: number; row: ReadingRow }>();
  for (const r of input.rows) {
    const v = votes.get(r.key) ?? { named: 0, all: 0, newest: 0, row: r };
    v.all++;
    if (r.recipient !== "") v.named++;
    if (r.openedAt >= v.newest) { v.newest = r.openedAt; v.row = r; }
    votes.set(r.key, v);
  }
  // Which outline: the page's own when visits saw it; else the one most recipient visits saw
  // (their tokens can't be forged); else the most common one, but then with no titles at all,
  // since anyone could have sent them.
  const own = input.page ? votes.get(input.page.key) : undefined;
  const best = own ?? [...votes.values()].sort((a, b) => b.named - a.named || b.all - a.all || b.newest - a.newest)[0]!;
  const kind = best.row.kind;
  const titlesFrom: ReadingReport["titles_from"] = kind === "b" ? "generic" : own !== undefined ? "page" : best.named > 0 ? "recipients" : "generic";
  const titles = own !== undefined ? input.page!.titles : best.row.titles;
  const rows = input.rows.filter((r) => r.key === best.row.key);
  const length = kind === "b" ? Math.min(READING_BANDS_MAX, Math.max(...rows.map((r) => r.ms.length))) : titles.length;
  const outline = Array.from({ length }, (_, i) => ({
    index: i,
    title: kind === "b" ? `Screen ${i + 1}` : titlesFrom === "generic" ? `Section ${i + 1}` : (titles[i] ?? `Section ${i + 1}`),
  }));

  const sum = Array.from({ length }, () => ({ reached: 0, ms: 0 }));
  const names = new Map(input.links.map((l) => [l.token, l.name]));
  const people = new Map<string, { kind: "link" | "email" | "typed"; name: string; visits: number; last: number; ms: number[]; reached: boolean[] }>();
  for (const r of rows) {
    let person = null as null | { kind: "link" | "email" | "typed"; name: string; visits: number; last: number; ms: number[]; reached: boolean[] };
    const rk = parseRecipientKey(r.recipient);
    if (rk !== null) {
      person = people.get(r.recipient) ?? null;
      if (person === null) {
        person = { kind: rk.kind, name: rk.kind === "link" ? (names.get(rk.token) ?? "A recipient link") : rk.email, visits: 0, last: 0, ms: Array(length).fill(0), reached: Array(length).fill(false) };
        people.set(r.recipient, person);
      }
      person.visits++;
      person.last = Math.max(person.last, r.openedAt);
    }
    for (let i = 0; i < length; i++) {
      const v = r.ms[i];
      if (v === undefined || v < 0) continue;
      sum[i]!.reached++;
      sum[i]!.ms += v;
      if (person !== null) { person.ms[i]! += v; person.reached[i] = true; }
    }
  }
  const secs = (ms: number) => Math.round(ms / 1000);
  return {
    id: input.id,
    days: input.days,
    kind,
    outline,
    titles_from: titlesFrom,
    visits: rows.length,
    other_layouts: input.rows.length - rows.length,
    all: outline.map((o, i) => ({
      index: i, title: o.title, reached: sum[i]!.reached, reached_pct: Math.round((sum[i]!.reached / rows.length) * 100),
      seconds: secs(sum[i]!.ms), average_seconds: sum[i]!.reached === 0 ? 0 : secs(sum[i]!.ms / sum[i]!.reached),
    })),
    people: [...people.entries()]
      .map(([key, p]) => ({
        key, kind: p.kind, name: p.name, visits: p.visits, last_at: new Date(p.last).toISOString(),
        sections: p.ms.map((ms, i) => ({ index: i, seconds: secs(ms), reached: p.reached[i]! })),
        furthest: p.reached.lastIndexOf(true),
      }))
      .sort((a, b) => (a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0)),
  };
}
