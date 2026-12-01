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
 * ones. The owner's view uses the outline most visits agree on, counting
 * visits through recipient links and confirmed emails (whose tokens can't
 * be forged) first; titles are cleaned to one line and shown as text.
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
  key: string; kind: "link" | "email"; name: string; visits: number; last_at: string;
  sections: Array<{ index: number; seconds: number; reached: boolean }>; furthest: number;
};
export type ReadingReport = {
  id: string; days: number; kind: ReadingKind | null; outline: Array<{ index: number; title: string }>;
  visits: number; other_layouts: number; all: SectionStat[]; people: PersonReading[];
};

/**
 * The report: the outline most visits agree on (recipient visits first),
 * every visit with that outline summed per section, and the same per
 * recipient. Visits with another outline (the page changed, or made-up
 * titles) are counted in other_layouts, not mixed in.
 */
export function buildReadingReport(input: { id: string; days: number; rows: ReadonlyArray<ReadingRow>; links: ReadonlyArray<LinkInfo> }): ReadingReport {
  const empty: ReadingReport = { id: input.id, days: input.days, kind: null, outline: [], visits: 0, other_layouts: 0, all: [], people: [] };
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
  const best = [...votes.values()].sort((a, b) => b.named - a.named || b.all - a.all || b.newest - a.newest)[0]!;
  const kind = best.row.kind;
  const rows = input.rows.filter((r) => r.key === best.row.key);
  const length = kind === "b" ? Math.min(READING_BANDS_MAX, Math.max(...rows.map((r) => r.ms.length))) : best.row.titles.length;
  const outline = Array.from({ length }, (_, i) => ({ index: i, title: kind === "b" ? `Screen ${i + 1}` : (best.row.titles[i] ?? `Section ${i + 1}`) }));

  const sum = Array.from({ length }, () => ({ reached: 0, ms: 0 }));
  const names = new Map(input.links.map((l) => [l.token, l.name]));
  const people = new Map<string, { kind: "link" | "email"; name: string; visits: number; last: number; ms: number[]; reached: boolean[] }>();
  for (const r of rows) {
    let person = null as null | { kind: "link" | "email"; name: string; visits: number; last: number; ms: number[]; reached: boolean[] };
    const rk = parseRecipientKey(r.recipient);
    if (rk !== null) {
      person = people.get(r.recipient) ?? null;
      if (person === null) {
        person = { kind: rk.kind, name: rk.kind === "email" ? rk.email : (names.get(rk.token) ?? "A recipient link"), visits: 0, last: 0, ms: Array(length).fill(0), reached: Array(length).fill(false) };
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
