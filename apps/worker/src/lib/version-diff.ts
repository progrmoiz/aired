/**
 * What changed between two versions of a page (routes/versions.ts diff,
 * lib/page-versions.ts summaries). No imports, so tests load it directly.
 *
 * Two views of a change:
 * - text: the words a reader sees, block by block (headings, paragraphs,
 *   list items, cells), with the words added and removed inside each
 *   changed block. Scripts, styles and markup are left out.
 * - source: the HTML (or the Markdown a doc was written in), line by line.
 * And a one-line summary in plain words, like "2 sections changed, title
 * changed, 1 image added", kept with each version as it's made.
 *
 * Everything here is bounded, since page HTML is anyone's input: each side
 * is cut off past DIFF_LIMITS.maxBytes (after long data: URIs are shortened),
 * the diff gives up past maxEdits changes or a step budget (Workers' clock
 * doesn't move during CPU work, so the budget counts steps, not time), and
 * the answer stops after maxOutputParts or maxOutputChars. Past a limit the view says
 * "too_large" instead of guessing.
 *
 * The output is plain strings: callers show them as text (React text nodes,
 * terminal output with control characters removed), never as HTML.
 */

export const DIFF_LIMITS = {
  /** Each side, in UTF-16 units, after data: URIs are shortened. */
  maxBytes: 3_000_000,
  /** Visible-text blocks per side. */
  maxBlocks: 20_000,
  /** Tags per side the reader walks; a page denser than this is too large to compare. */
  maxTags: 100_000,
  /** Source lines per side. */
  maxLines: 30_000,
  /** Insertions + deletions one diff may find before it gives up. */
  maxEdits: 1_500,
  /** Words on each side of one changed stretch for a word-level diff; past it the blocks are shown whole. */
  maxWordsPerChange: 4_000,
  /** Inner-loop steps for one whole comparison. */
  budget: 40_000_000,
  /** Blocks and lines in an answer, unchanged runs counted once. */
  maxOutputParts: 4_000,
  /** Characters of page text in one view of an answer; past it the rest is left out (truncated). */
  maxOutputChars: 400_000,
  /** Characters of one shown line or block before it's cut. */
  maxPartChars: 2_000,
  /** Unchanged blocks shown around a change in the text view. */
  textContext: 1,
  /** Unchanged lines shown around a change in the source view. */
  sourceContext: 3,
} as const;

/** Pages longer than this (either side, in characters) get no automatic summary when a version is made. */
export const SUMMARY_MAX_CHARS = 1_000_000;

/**
 * A version's name as stored and shown: one line, trimmed; control,
 * direction-flipping and zero-width characters gone, so a name can't
 * break a line of agent text or reorder what a reader sees. Null when
 * nothing is left. Shown as text everywhere, never as HTML.
 */
export function cleanMessage(message: unknown): string | null {
  if (typeof message !== "string") return null;
  const m = message
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .trim();
  return m === "" ? null : m;
}

// --- Diff engine ----------------------------------------------------------------

/** 0: in both, 1: only in the old side (removed), 2: only in the new side (added). */
type Op = 0 | 1 | 2;
type Budget = { left: number };

class TooLarge extends Error {}

function spend(b: Budget, n: number): void {
  b.left -= n;
  if (b.left < 0) throw new TooLarge("diff budget used up");
}

/**
 * Myers' O((N+M)·D) diff of two sequences of interned ids, after the common
 * start and end are trimmed. Keeps only the diagonals each step reached
 * (about D² numbers), so maxEdits bounds memory as well as time.
 */
function diffIds(a: Int32Array, b: Int32Array, maxEdits: number, budget: Budget): Op[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  spend(budget, pre + suf);
  const A = a.subarray(pre, a.length - suf);
  const B = b.subarray(pre, b.length - suf);
  const mid = myers(A, B, maxEdits, budget);
  const out: Op[] = new Array(pre).fill(0);
  for (const op of mid) out.push(op);
  for (let i = 0; i < suf; i++) out.push(0);
  return out;
}

function myers(a: Int32Array, b: Int32Array, maxEdits: number, budget: Budget): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return new Array<Op>(m).fill(2);
  if (m === 0) return new Array<Op>(n).fill(1);
  const max = n + m;
  if (Math.abs(n - m) > maxEdits) throw new TooLarge("too many changes");
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d]: v[-(d+1) .. d+1] as it was before step d.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    if (d > maxEdits) throw new TooLarge("too many changes");
    trace.push(v.slice(off - d - 1, off + d + 2));
    spend(budget, d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      const x0 = x;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      if (x > x0) spend(budget, x - x0);
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m);
    }
  }
  throw new TooLarge("no path");
}

function backtrack(trace: Int32Array[], n: number, m: number): Op[] {
  const out: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const t = trace[d]!;
    const at = (k: number) => t[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push(0);
      x--;
      y--;
    }
    if (d > 0) out.push(x === prevX ? 2 : 1);
    x = prevX;
    y = prevY;
  }
  return out.reverse();
}

/** The same string gets the same id on both sides. */
function interner(): (items: string[]) => Int32Array {
  const ids = new Map<string, number>();
  return (items) => {
    const out = new Int32Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const s = items[i]!;
      let id = ids.get(s);
      if (id === undefined) {
        id = ids.size;
        ids.set(s, id);
      }
      out[i] = id;
    }
    return out;
  };
}

// --- Reading a page -------------------------------------------------------------

/** What a page says, as a reader sees it. */
export type PageText = {
  title: string | null;
  /** Visible text, one entry per block, whitespace collapsed. */
  blocks: string[];
  /** Which blocks are headings (h1–h6). */
  headings: boolean[];
  /** Image sources, data: URIs shortened. */
  images: string[];
  /** Link targets. */
  links: string[];
};

/** A long data: URI becomes a short stand-in that still tells two different images apart. */
export function shortenDataUris(html: string): string {
  return html.replace(/data:[a-z0-9.+/-]{1,100}(?:;[a-z0-9=.+-]{1,100}){0,8},[^"'\s)<>]{120,}/gi, (uri) => {
    let h = 2166136261;
    for (let i = 0; i < uri.length; i += Math.max(1, Math.floor(uri.length / 16384))) h = Math.imul(h ^ uri.charCodeAt(i), 16777619);
    return `${uri.slice(0, uri.indexOf(",") + 1)}…(${uri.length} chars, #${(h >>> 0).toString(16)})`;
  });
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", times: "×", euro: "€", pound: "£" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z][a-z0-9]{1,8});/gi, (all, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

const squash = (s: string) => decodeEntities(s).replace(/[\s\u00a0]+/g, " ").trim();

/** Elements whose content no reader sees as text: skipped up to their closing tag (or the end, as a browser does). */
const HIDDEN = new Set(["script", "style", "noscript", "template", "svg", "math", "iframe", "object", "canvas", "textarea", "title"]);

/** Tags that start a new block of text. */
const BLOCK_TAGS = new Set(
  "address article aside blockquote body br caption dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr html legend li main nav ol p pre section summary table tbody td tfoot th thead tr ul button label option select".split(" "),
);

/** One attribute of one tag's text, decoded, or null. The tag is short, so this is cheap. */
const ATTR_RE: Record<"src" | "alt" | "href", RegExp> = {
  src: /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
  alt: /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
  href: /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
};

function attr(tag: string, name: "src" | "alt" | "href"): string | null {
  const m = ATTR_RE[name].exec(tag);
  if (m === null) return null;
  const v = squash(m[1] ?? m[2] ?? m[3] ?? "");
  return v === "" ? null : v;
}

/**
 * A page's visible text, title, images and links. One pass over the HTML
 * with indexOf, never a regex across the whole page, so hostile HTML (an
 * unclosed comment or script, thousands of "<" with no ">") stays linear.
 * Throws TooLarge past the size limit.
 */
export function readPage(html: string, budget?: Budget): PageText {
  const src = shortenDataUris(html);
  if (src.length > DIFF_LIMITS.maxBytes) throw new TooLarge("page too large");
  // Only A–Z lowercased, so every offset matches src: a full toLowerCase changes
  // lengths ("İ" becomes two characters) and would shift every tag after it.
  const asciiLower = src.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const blocks: string[] = [];
  const headings: boolean[] = [];
  const images: string[] = [];
  const links: string[] = [];
  let title: string | null = null;
  let text = "";
  let heading = false;
  const flush = () => {
    const t = squash(text);
    if (t !== "") {
      if (blocks.length >= DIFF_LIMITS.maxBlocks) throw new TooLarge("too many blocks");
      blocks.push(t);
      headings.push(heading);
    }
    text = "";
  };
  let i = 0;
  let tags = 0;
  const len = src.length;
  const isNameChar = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 45;
  while (i < len) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      text += src.slice(i);
      break;
    }
    text += src.slice(i, lt);
    if (src.startsWith("<!--", lt)) {
      const close = src.indexOf("-->", lt + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    // The tag's name, read by hand: no regex or slice for every tag.
    const closing = src.charCodeAt(lt + 1) === 47;
    const nameStart = lt + (closing ? 2 : 1);
    const first = src.charCodeAt(nameStart);
    let nameEnd = nameStart;
    if ((first >= 97 && first <= 122) || (first >= 65 && first <= 90)) {
      while (nameEnd < len && nameEnd - nameStart < 31 && isNameChar(src.charCodeAt(nameEnd))) nameEnd++;
    }
    if (nameEnd === nameStart) {
      // "<" that doesn't open a tag ("a < b", "<!doctype", "<?xml"): text, or a declaration to skip.
      if (src[lt + 1] === "!" || src[lt + 1] === "?") {
        const gt = src.indexOf(">", lt);
        if (gt === -1) break;
        i = gt + 1;
      } else {
        text += "<";
        i = lt + 1;
      }
      continue;
    }
    const gt = src.indexOf(">", lt);
    if (gt === -1) break; // an unfinished tag: nothing after it is shown
    if (++tags > DIFF_LIMITS.maxTags) throw new TooLarge("too many tags");
    if (budget !== undefined && (tags & 1023) === 0) spend(budget, 20_000);
    const name = src.slice(nameStart, nameEnd).toLowerCase(); // ASCII letters, digits and "-" only
    i = gt + 1;
    if (!closing && HIDDEN.has(name) && src.charCodeAt(gt - 1) !== 47) {
      const end = asciiLower.indexOf(`</${name}`, i);
      if (name === "title" && title === null) title = squash(src.slice(i, end === -1 ? len : end)) || null;
      if (end === -1) break;
      const endGt = src.indexOf(">", end);
      i = endGt === -1 ? len : endGt + 1;
      continue;
    }
    if (!closing && name === "img") {
      const tag = src.slice(lt, gt + 1);
      if (images.length < 5_000) {
        const s = attr(tag, "src");
        if (s !== null) images.push(s);
      }
      const alt = /alt/i.test(tag) ? attr(tag, "alt") : null;
      if (alt !== null) text += ` [image: ${alt}] `;
      continue;
    }
    if (!closing && name === "a") {
      if (links.length < 5_000) {
        const h = attr(src.slice(lt, gt + 1), "href");
        if (h !== null) links.push(h);
      }
    }
    if (!BLOCK_TAGS.has(name)) continue;
    flush();
    heading = !closing && name.length === 2 && name.charCodeAt(0) === 104 && name.charCodeAt(1) >= 49 && name.charCodeAt(1) <= 54;
  }
  flush();
  return { title, blocks, headings, images, links };
}

// --- Summary --------------------------------------------------------------------

export type ChangeStats = {
  title_changed: boolean;
  blocks_added: number;
  blocks_removed: number;
  blocks_changed: number;
  sections_added: number;
  sections_removed: number;
  sections_changed: number;
  has_headings: boolean;
  words_added: number;
  words_removed: number;
  images_added: number;
  images_removed: number;
  links_added: number;
  links_removed: number;
  /** The HTML differs but the text, title, images and links don't: styles, scripts or markup. */
  only_code: boolean;
  identical: boolean;
};

/** Items in `b` and not in `a`, counted with repeats. */
function multisetAdded(a: string[], b: string[]): number {
  const counts = new Map<string, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  let added = 0;
  for (const x of b) {
    const c = counts.get(x) ?? 0;
    if (c > 0) counts.set(x, c - 1);
    else added++;
  }
  return added;
}

const words = (s: string): string[] => (s === "" ? [] : s.split(" "));

type Hunk = { aStart: number; aEnd: number; bStart: number; bEnd: number };

/** Runs of changes in a list of ops, as index ranges on both sides. */
function hunks(ops: Op[]): Hunk[] {
  const out: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  for (const op of ops) {
    if (op === 0) {
      if (open !== null) {
        out.push(open);
        open = null;
      }
      i++;
      j++;
      continue;
    }
    open ??= { aStart: i, aEnd: i, bStart: j, bEnd: j };
    if (op === 1) open.aEnd = ++i;
    else open.bEnd = ++j;
  }
  if (open !== null) out.push(open);
  return out;
}

/** Which section (0: before the first heading) each block is in. */
function sectionOf(headings: boolean[]): number[] {
  let s = 0;
  return headings.map((h) => (h ? ++s : s));
}

type Compared = { a: PageText; b: PageText; ops: Op[]; stats: ChangeStats };

function compareText(oldHtml: string, newHtml: string, budget: Budget): Compared {
  const a = readPage(oldHtml, budget);
  const b = readPage(newHtml, budget);
  spend(budget, Math.floor((oldHtml.length + newHtml.length) / 64));
  const intern = interner();
  const ops = diffIds(intern(a.blocks), intern(b.blocks), DIFF_LIMITS.maxEdits, budget);
  const secB = sectionOf(b.headings);
  const changedSections = new Set<number>();
  const newSections = new Set<number>();
  let sectionsRemoved = 0;
  let blocksAdded = 0;
  let blocksRemoved = 0;
  let blocksChanged = 0;
  let wordsAdded = 0;
  let wordsRemoved = 0;
  for (const h of hunks(ops)) {
    const removed = h.aEnd - h.aStart;
    const added = h.bEnd - h.bStart;
    const paired = Math.min(removed, added);
    blocksChanged += paired;
    blocksAdded += added - paired;
    blocksRemoved += removed - paired;
    for (let j = h.bStart; j < h.bEnd; j++) {
      changedSections.add(secB[j]!);
      if (b.headings[j]) newSections.add(secB[j]!);
    }
    for (let i = h.aStart; i < h.aEnd; i++) if (a.headings[i]) sectionsRemoved++;
    // A block removed with nothing added in its place changed the section it was in.
    if (added === 0) changedSections.add(h.bStart > 0 ? secB[h.bStart - 1]! : 0);
    const aw = a.blocks.slice(h.aStart, h.aEnd).flatMap(words);
    const bw = b.blocks.slice(h.bStart, h.bEnd).flatMap(words);
    wordsAdded += multisetAdded(aw, bw);
    wordsRemoved += multisetAdded(bw, aw);
  }
  // A heading that was only edited isn't a new section and an old one gone.
  const editedHeadings = Math.min(newSections.size, sectionsRemoved);
  for (const s of newSections) changedSections.delete(s);
  const titleChanged = a.title !== b.title;
  const imagesAdded = multisetAdded(a.images, b.images);
  const imagesRemoved = multisetAdded(b.images, a.images);
  const linksAdded = multisetAdded(a.links, b.links);
  const linksRemoved = multisetAdded(b.links, a.links);
  const textSame = ops.every((o) => o === 0) && !titleChanged && imagesAdded + imagesRemoved + linksAdded + linksRemoved === 0;
  const identical = oldHtml === newHtml;
  const stats: ChangeStats = {
    title_changed: titleChanged,
    blocks_added: blocksAdded,
    blocks_removed: blocksRemoved,
    blocks_changed: blocksChanged,
    sections_added: newSections.size - editedHeadings,
    sections_removed: sectionsRemoved - editedHeadings,
    sections_changed: changedSections.size + editedHeadings,
    has_headings: a.headings.some(Boolean) || b.headings.some(Boolean),
    words_added: wordsAdded,
    words_removed: wordsRemoved,
    images_added: imagesAdded,
    images_removed: imagesRemoved,
    links_added: linksAdded,
    links_removed: linksRemoved,
    only_code: textSame && !identical,
    identical,
  };
  return { a, b, ops, stats };
}

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The stats in a few plain words. */
export function summaryText(s: ChangeStats): string {
  if (s.identical) return "No changes";
  if (s.only_code) return "Only styles or code changed";
  const parts: string[] = [];
  if (s.has_headings) {
    if (s.sections_changed > 0) parts.push(`${n(s.sections_changed, "section")} changed`);
    if (s.sections_added > 0) parts.push(`${n(s.sections_added, "section")} added`);
    if (s.sections_removed > 0) parts.push(`${n(s.sections_removed, "section")} removed`);
  } else {
    if (s.blocks_changed > 0) parts.push(`${n(s.blocks_changed, "paragraph")} changed`);
    if (s.blocks_added > 0) parts.push(`${n(s.blocks_added, "paragraph")} added`);
    if (s.blocks_removed > 0) parts.push(`${n(s.blocks_removed, "paragraph")} removed`);
  }
  if (s.title_changed) parts.push("title changed");
  if (s.images_added > 0) parts.push(`${n(s.images_added, "image")} added`);
  if (s.images_removed > 0) parts.push(`${n(s.images_removed, "image")} removed`);
  if (parts.length < 3 && s.links_added > 0) parts.push(`${n(s.links_added, "link")} added`);
  if (parts.length < 3 && s.links_removed > 0) parts.push(`${n(s.links_removed, "link")} removed`);
  if (parts.length === 0) return "Only styles or code changed";
  const text = parts.join(", ");
  return text[0]!.toUpperCase() + text.slice(1);
}

/** The summary when two versions are past the limits. */
export const TOO_LARGE_SUMMARY = "Large change, too big to compare";

/** A version's automatic summary: what changed from the content it replaced. */
export function summarizeChange(oldHtml: string, newHtml: string): string {
  try {
    return summaryText(compareText(oldHtml, newHtml, { left: DIFF_LIMITS.budget }).stats);
  } catch (err) {
    if (err instanceof TooLarge) return TOO_LARGE_SUMMARY;
    throw err;
  }
}

// --- Full diff ------------------------------------------------------------------

export type WordPart = { op: "=" | "+" | "-"; text: string };
export type TextBlock =
  | { op: "="; text: string; heading: boolean }
  | { op: "skip"; count: number }
  | { op: "change"; parts: WordPart[] };
export type SourceLine = { op: "=" | "+" | "-"; text: string; a: number | null; b: number | null } | { op: "skip"; count: number };

export type TooLargeView = { status: "too_large"; reason: string };
export type TextView = { status: "ok" | "same"; blocks: TextBlock[]; truncated: boolean } | TooLargeView;
export type SourceView = { status: "ok" | "same"; format: "html" | "markdown"; added: number; removed: number; lines: SourceLine[]; truncated: boolean } | TooLargeView;

export type VersionDiff = {
  summary: string | null;
  stats: ChangeStats | null;
  text?: TextView;
  source?: SourceView;
};

const cut = (s: string) => (s.length > DIFF_LIMITS.maxPartChars ? `${s.slice(0, DIFF_LIMITS.maxPartChars)}…` : s);

const tooLarge = (err: unknown): TooLargeView => {
  if (err instanceof TooLarge) return { status: "too_large", reason: "These versions are too large or too different to compare word by word." };
  throw err;
};

/** One changed stretch: the words removed and added, with block breaks kept as "\n". */
function wordParts(removed: string[], added: string[], budget: Budget): WordPart[] {
  const toks = (blocks: string[]) => blocks.flatMap((t, i) => (i === 0 ? words(t) : ["\n", ...words(t)]));
  const a = toks(removed);
  const b = toks(added);
  let ops: Op[] | null = null;
  if (a.length <= DIFF_LIMITS.maxWordsPerChange && b.length <= DIFF_LIMITS.maxWordsPerChange) {
    try {
      const intern = interner();
      ops = diffIds(intern(a), intern(b), DIFF_LIMITS.maxEdits, budget);
    } catch (err) {
      if (!(err instanceof TooLarge) || budget.left <= 0) throw err;
      ops = null;
    }
  }
  const out: WordPart[] = [];
  const push = (op: WordPart["op"], w: string) => {
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.op === op) prev.text += w === "\n" || prev.text.endsWith("\n") ? w : ` ${w}`;
    else out.push({ op, text: w });
  };
  if (ops === null) {
    // Too much to line up word by word: the old blocks, then the new ones.
    if (removed.length > 0) out.push({ op: "-", text: cut(removed.join("\n")) });
    if (added.length > 0) out.push({ op: "+", text: cut(added.join("\n")) });
    return out;
  }
  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op === 0) push("=", b[j++]!), i++;
    else if (op === 1) push("-", a[i++]!);
    else push("+", b[j++]!);
  }
  for (const p of out) p.text = cut(p.text);
  return out;
}

function textView(c: Compared, budget: Budget): TextView {
  if (c.stats.identical || c.ops.every((o) => o === 0)) {
    return { status: "same", blocks: c.b.blocks.length > 0 ? [{ op: "skip", count: c.b.blocks.length }] : [], truncated: false };
  }
  const blocks: TextBlock[] = [];
  const ctx = DIFF_LIMITS.textContext;
  let chars = 0;
  const same = (k: number) => {
    const text = cut(c.b.blocks[k]!);
    chars += text.length;
    blocks.push({ op: "=", text, heading: c.b.headings[k]! });
  };
  /** Unchanged blocks b[from, to): `head` shown after the change before, `tail` before the next one, the rest skipped. */
  const gap = (from: number, to: number, head: number, tail: number) => {
    if (to - from <= head + tail) {
      for (let k = from; k < to; k++) same(k);
      return;
    }
    for (let k = from; k < from + head; k++) same(k);
    blocks.push({ op: "skip", count: to - from - head - tail });
    for (let k = to - tail; k < to; k++) same(k);
  };
  const hs = hunks(c.ops);
  let j = 0;
  for (let h = 0; h < hs.length; h++) {
    const hunk = hs[h]!;
    gap(j, hunk.bStart, h === 0 ? 0 : ctx, ctx);
    const parts = wordParts(c.a.blocks.slice(hunk.aStart, hunk.aEnd), c.b.blocks.slice(hunk.bStart, hunk.bEnd), budget);
    // One huge change is cut at the character limit too.
    let kept = 0;
    while (kept < parts.length && chars < DIFF_LIMITS.maxOutputChars) chars += parts[kept++]!.text.length;
    blocks.push({ op: "change", parts: parts.slice(0, kept) });
    if (kept < parts.length) return { status: "ok", blocks, truncated: true };
    j = hunk.bEnd;
    const full = blocks.length >= DIFF_LIMITS.maxOutputParts || chars >= DIFF_LIMITS.maxOutputChars;
    if (full && h < hs.length - 1) return { status: "ok", blocks, truncated: true };
  }
  gap(j, c.b.blocks.length, ctx, 0);
  return { status: "ok", blocks, truncated: false };
}

/** Source lines; a very long line (minified HTML) is split after each tag so a diff can line it up. */
function sourceLines(s: string): string[] {
  const out: string[] = [];
  for (const line of s.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.length <= 400) out.push(line);
    else for (const piece of line.split(/(?<=>)/)) out.push(piece);
    if (out.length > DIFF_LIMITS.maxLines) throw new TooLarge("too many lines");
  }
  return out;
}

function sourceView(oldSrc: string, newSrc: string, format: "html" | "markdown", budget: Budget): SourceView {
  if (oldSrc === newSrc) return { status: "same", format, added: 0, removed: 0, lines: [], truncated: false };
  const a0 = shortenDataUris(oldSrc);
  const b0 = shortenDataUris(newSrc);
  if (a0.length > DIFF_LIMITS.maxBytes || b0.length > DIFF_LIMITS.maxBytes) throw new TooLarge("source too large");
  const a = sourceLines(a0);
  const b = sourceLines(b0);
  const intern = interner();
  const ops = diffIds(intern(a), intern(b), DIFF_LIMITS.maxEdits, budget);
  const lines: SourceLine[] = [];
  const ctx = DIFF_LIMITS.sourceContext;
  // Which unchanged lines sit near a change.
  const near = new Uint8Array(ops.length);
  for (let k = 0; k < ops.length; k++) {
    if (ops[k] === 0) continue;
    for (let d = Math.max(0, k - ctx); d <= Math.min(ops.length - 1, k + ctx); d++) near[d] = 1;
  }
  let i = 0;
  let j = 0;
  let skipped = 0;
  let added = 0;
  let removed = 0;
  let truncated = false;
  let chars = 0;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k]!;
    if (op === 1) removed++;
    if (op === 2) added++;
    if (truncated) continue;
    if (op === 0 && near[k] === 0) {
      skipped++;
      i++;
      j++;
      continue;
    }
    if (skipped > 0) lines.push({ op: "skip", count: skipped });
    skipped = 0;
    if (op === 0) lines.push({ op: "=", text: cut(b[j]!), a: ++i, b: ++j });
    else if (op === 1) lines.push({ op: "-", text: cut(a[i]!), a: ++i, b: null });
    else lines.push({ op: "+", text: cut(b[j]!), a: null, b: ++j });
    chars += (lines[lines.length - 1] as { text: string }).text.length;
    if (lines.length >= DIFF_LIMITS.maxOutputParts || chars >= DIFF_LIMITS.maxOutputChars) truncated = true;
  }
  if (!truncated && skipped > 0) lines.push({ op: "skip", count: skipped });
  return { status: "ok", format, added, removed, lines, truncated };
}

export type DiffSide = { html: string; markdown: string | null };

/**
 * What changed from `from` to `to`: the summary and stats, and the text
 * and source views asked for. The source view compares the Markdown when
 * both versions were written in it, else the HTML.
 */
export function diffVersions(from: DiffSide, to: DiffSide, views: { text: boolean; source: boolean } = { text: true, source: true }): VersionDiff {
  const budget: Budget = { left: DIFF_LIMITS.budget };
  let compared: Compared | null = null;
  let textOut: TextView | undefined;
  try {
    compared = compareText(from.html, to.html, budget);
    if (views.text) textOut = textView(compared, budget);
  } catch (err) {
    const v = tooLarge(err);
    if (views.text) textOut = v;
  }
  let sourceOut: SourceView | undefined;
  if (views.source) {
    const md = from.markdown !== null && to.markdown !== null;
    // The source view gets its own budget, so a large text diff doesn't starve it.
    try {
      sourceOut = sourceView(md ? from.markdown! : from.html, md ? to.markdown! : to.html, md ? "markdown" : "html", { left: DIFF_LIMITS.budget });
    } catch (err) {
      sourceOut = tooLarge(err);
    }
  }
  return {
    summary: compared === null ? null : summaryText(compared.stats),
    stats: compared?.stats ?? null,
    ...(textOut !== undefined ? { text: textOut } : {}),
    ...(sourceOut !== undefined ? { source: sourceOut } : {}),
  };
}

/**
 * Page text made safe to sit between diff marks: a backslash goes before
 * every backslash and every mark ({+ +} [- -]), so page text can't forge a
 * change or make an addition read as a removal.
 */
export function escapeMarks(s: string): string {
  let out = s.replace(/\\/g, "\\\\");
  // Twice: marks that overlap ("{+}") leave one behind after the first pass; a backslash never makes a new one.
  for (let i = 0; i < 2; i++) out = out.replace(/\{\+|\+\}|\[-|-\]/g, (m) => `${m[0]}\\${m[1]}`);
  return out;
}

/**
 * A diff as plain text, for an agent or a terminal: removed words in
 * [-…-], added ones in {+…+}, unchanged stretches shortened. Marks inside
 * page text are escaped (escapeMarks).
 */
export function diffAsText(d: VersionDiff, opts: { source?: boolean; maxChars?: number } = {}): string {
  const max = opts.maxChars ?? 12_000;
  const lines: string[] = [];
  if (!opts.source && d.text !== undefined) {
    if (d.text.status === "too_large") lines.push(d.text.reason);
    else if (d.text.status === "same") lines.push("The visible text is the same.");
    else {
      for (const b of d.text.blocks) {
        if (b.op === "skip") lines.push(`… ${n(b.count, "unchanged block")} …`);
        else if (b.op === "=") lines.push(escapeMarks(b.text));
        else lines.push(b.parts.map((p) => (p.op === "=" ? escapeMarks(p.text) : p.op === "+" ? `{+${escapeMarks(p.text)}+}` : `[-${escapeMarks(p.text)}-]`)).join(" "));
      }
      if (d.text.truncated) lines.push("… (more changes not shown)");
    }
  }
  if (opts.source && d.source !== undefined) {
    if (d.source.status === "too_large") lines.push(d.source.reason);
    else if (d.source.status === "same") lines.push("The source is the same.");
    else {
      for (const l of d.source.lines) lines.push(l.op === "skip" ? `@@ ${n(l.count, "unchanged line")} @@` : `${l.op === "=" ? " " : l.op} ${l.text}`);
      if (d.source.truncated) lines.push("… (more changes not shown)");
    }
  }
  const out = lines.join("\n");
  return out.length > max ? `${out.slice(0, max)}\n… (cut at ${max} characters)` : out;
}
