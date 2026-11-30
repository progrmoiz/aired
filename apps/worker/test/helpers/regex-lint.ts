/**
 * A small static check for regex shapes that backtrack or rescan, used by
 * test/slow-patterns-lint.test.ts. It reads regex literals (/…/flags) and
 * plain-string `new RegExp("…")` arguments out of TypeScript source and
 * flags four shapes:
 *
 *   nested      an unbounded quantifier inside a group that is itself
 *               unbounded: (a+)+, (?:\s*x)*. Not when the group starts with
 *               a required separator its runs can't match: (\.[a-z]+)*
 *   alternation an unbounded group whose alternatives can start with the same
 *               character: (?:"[^"]*"|[^>])*, (a|ab)*
 *   adjacent    two unbounded quantifiers in a row over overlapping
 *               characters, anchors and lookarounds between them ignored:
 *               [^>]*\s*, .+?[ \t#]*$, \s*(?!#)[^"']*
 *   rescan      not anchored (no ^ and no y flag), starts with a literal, and
 *               then an unbounded [^…]*, .* or [\s\S]* that can run over a
 *               later copy of that literal: <title[^>]*>, <script[\s\S]*?</
 *               On a page of repeated unclosed "<title" each start scans to
 *               the end of the input: quadratic.
 *   lookahead   a lookaround holding an unbounded [^…]*, .* or [\s\S]*, in a
 *               regex that isn't anchored at the start: every candidate looks
 *               ahead to the end. \s+(?![^(]*\)), <\/body>(?![\s\S]*<\/body>)
 *
 * Limits (it is a lint, not a proof): it only sees literals and plain-string
 * RegExp arguments, not patterns built from template strings or variables;
 * regex text inside template literals (inline <script>s sent to browsers) is
 * skipped; character sets are compared over ASCII plus a few non-ASCII
 * samples; groups only count by their first character; lookarounds and
 * backreferences are treated loosely; it can't see that an input is capped
 * or already bounded, which is what the allowlist in the test is for. The
 * timing guard (test/slow-patterns.test.ts) is the check that runs the code.
 */

export type RegexLiteral = { source: string; flags: string; line: number };
export type Finding = { rule: "nested" | "alternation" | "adjacent" | "rescan" | "lookahead"; detail: string };

/** Regex literals and `new RegExp("…")` string arguments in TypeScript source. */
export function regexLiterals(code: string): RegexLiteral[] {
  const out: RegexLiteral[] = [];
  let line = 1;
  let prevSignificant = ""; // last non-space token character, to tell a regex from division
  let prevWord = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "\n") { line++; continue; }
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    // Comments
    if (ch === "/" && code[i + 1] === "/") { while (i < code.length && code[i] !== "\n") i++; i--; continue; }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const stop = end === -1 ? code.length : end + 2;
      for (let k = i; k < stop; k++) if (code[k] === "\n") line++;
      i = stop - 1;
      continue;
    }
    // Strings
    if (ch === '"' || ch === "'") {
      const start = i;
      let k = i + 1;
      for (; k < code.length && code[k] !== ch; k++) if (code[k] === "\\") k++;
      const text = code.slice(start + 1, k);
      // new RegExp("…"): the string is the pattern.
      const before = code.slice(Math.max(0, start - 30), start);
      const m = /new\s+RegExp\(\s*$/.exec(before);
      if (m !== null) {
        let source: string;
        try { source = JSON.parse(`"${text.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`) as string; } catch { source = text; }
        const flagsMatch = /^\s*,\s*["']([a-z]*)["']/.exec(code.slice(k + 1, k + 40));
        out.push({ source, flags: flagsMatch?.[1] ?? "", line });
      }
      i = k;
      prevSignificant = ch;
      prevWord = "";
      continue;
    }
    // Template literals: skipped whole (nested ${} included), see the limits above.
    if (ch === "`") {
      let depth = 0;
      let k = i + 1;
      for (; k < code.length; k++) {
        const c = code[k]!;
        if (c === "\n") line++;
        if (c === "\\") { k++; continue; }
        if (depth === 0 && c === "`") break;
        if (c === "$" && code[k + 1] === "{") { depth++; k++; continue; }
        if (depth > 0 && c === "}") depth--;
      }
      i = k;
      prevSignificant = "`";
      prevWord = "";
      continue;
    }
    // A regex literal where an expression can start.
    if (ch === "/" && (/[(,=:[!&|?{};+\-*%<>~^]/.test(prevSignificant) || prevSignificant === "" || ["return", "typeof", "case", "in", "of", "void", "yield", "await"].includes(prevWord))) {
      let k = i + 1;
      let inClass = false;
      for (; k < code.length; k++) {
        const c = code[k]!;
        if (c === "\\") { k++; continue; }
        if (c === "\n") break;
        if (inClass) { if (c === "]") inClass = false; continue; }
        if (c === "[") inClass = true;
        else if (c === "/") break;
      }
      if (code[k] === "/") {
        let f = k + 1;
        while (f < code.length && /[a-z]/.test(code[f]!)) f++;
        out.push({ source: code.slice(i + 1, k), flags: code.slice(k + 1, f), line });
        i = f - 1;
        prevSignificant = ")";
        prevWord = "";
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let k = i;
      while (k < code.length && /[A-Za-z0-9_$]/.test(code[k]!)) k++;
      prevWord = code.slice(i, k);
      prevSignificant = "a";
      i = k - 1;
      continue;
    }
    prevSignificant = ch;
    prevWord = "";
  }
  return out;
}

// --- A tiny regex parser -------------------------------------------------------------

type Quant = { min: number; max: number } | null;
type Item =
  | { kind: "atom"; text: string; quant: Quant }
  | { kind: "group"; alts: Item[][]; look: boolean; quant: Quant };

function parseQuant(src: string, i: number): { quant: Quant; next: number } {
  const c = src[i];
  let q: Quant = null;
  let next = i;
  if (c === "*") { q = { min: 0, max: Infinity }; next = i + 1; }
  else if (c === "+") { q = { min: 1, max: Infinity }; next = i + 1; }
  else if (c === "?") { q = { min: 0, max: 1 }; next = i + 1; }
  else if (c === "{") {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i));
    if (m !== null) {
      const min = Number(m[1]);
      q = { min, max: m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]) };
      next = i + m[0].length;
    }
  }
  if (q !== null && src[next] === "?") next++; // lazy
  return { quant: q, next };
}

function parseAlts(src: string, i: number): { alts: Item[][]; next: number } {
  const alts: Item[][] = [[]];
  while (i < src.length) {
    const c = src[i]!;
    if (c === ")") return { alts, next: i + 1 };
    if (c === "|") { alts.push([]); i++; continue; }
    let item: Item;
    if (c === "(") {
      let j = i + 1;
      let look = false;
      if (src[j] === "?") {
        if (src[j + 1] === ":") j += 2;
        else if (src[j + 1] === "=" || src[j + 1] === "!") { j += 2; look = true; }
        else if (src[j + 1] === "<" && (src[j + 2] === "=" || src[j + 2] === "!")) { j += 3; look = true; }
        else if (src[j + 1] === "<") { j = src.indexOf(">", j) + 1; }
      }
      const inner = parseAlts(src, j);
      item = { kind: "group", alts: inner.alts, look, quant: null };
      i = inner.next;
    } else if (c === "[") {
      let j = i + 1;
      if (src[j] === "^") j++;
      if (src[j] === "]") j++;
      for (; j < src.length && src[j] !== "]"; j++) if (src[j] === "\\") j++;
      item = { kind: "atom", text: src.slice(i, j + 1), quant: null };
      i = j + 1;
    } else if (c === "\\") {
      // \p{…}, \u{…}, \xHH, \uHHHH, or one escaped character
      const m = /^\\(?:[pP]\{[^}]*\}|u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|c[A-Za-z]|.)/.exec(src.slice(i));
      const text = m === null ? "\\" : m[0];
      item = { kind: "atom", text, quant: null };
      i += text.length;
    } else {
      item = { kind: "atom", text: c, quant: null };
      i++;
    }
    const q = parseQuant(src, i);
    item.quant = q.quant;
    i = q.next;
    alts[alts.length - 1]!.push(item);
  }
  return { alts, next: i };
}

const unbounded = (q: Quant) => q !== null && q.max === Infinity;
const ANCHOR = new Set(["^", "$", "\\b", "\\B"]);

// Character sets over a sample alphabet: ASCII, and a few non-ASCII characters.
const SAMPLE = [...Array.from({ length: 128 }, (_, n) => String.fromCharCode(n)), "é", "İ", " ", " ", "中", "😀"];

function charSet(atom: string, flags: string): Set<string> | null {
  if (ANCHOR.has(atom) || /^\\\d$/.test(atom)) return null;
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${atom})$`, flags.replace(/[gy]/g, "") + (flags.includes("u") || flags.includes("v") ? "" : ""));
  } catch {
    return null;
  }
  const s = new Set<string>();
  for (const c of SAMPLE) if (re.test(c)) s.add(c);
  return s;
}

/** The characters an item can start with (null when it can be empty or is an anchor/lookaround). */
function firstSet(item: Item, flags: string): Set<string> | null {
  if (item.kind === "atom") return charSet(item.text, flags);
  if (item.look) return null;
  const all = new Set<string>();
  for (const alt of item.alts) {
    const first = alt.find((x) => !(x.kind === "atom" && ANCHOR.has(x.text)));
    if (first === undefined) return null;
    const s = firstSet(first, flags);
    if (s === null) return null;
    for (const c of s) all.add(c);
  }
  return all;
}

const overlaps = (a: Set<string> | null, b: Set<string> | null) => a !== null && b !== null && [...a].some((c) => b.has(c));
const hasUnbounded = (items: Item[]): boolean => items.some((x) => unbounded(x.quant) || (x.kind === "group" && x.alts.some(hasUnbounded)));
/** A "runs over almost anything" atom: [^…], ., [\s\S], \S, \W, \D. */
const isBroad = (x: Item) => x.kind === "atom" && (/^\[\^/.test(x.text) || x.text === "." || /^\[\\s\\S\]$|^\[\\S\\s\]$|^\[\\w\\W\]$|^\[\\d\\D\]$/.test(x.text) || /^\\[SWD]$/.test(x.text));

type Atom = Extract<Item, { kind: "atom" }>;
/** The atoms an item starts (or ends) with, looking into groups that aren't repeated or lookarounds. */
function edge(item: Item, side: "first" | "last"): Atom[] {
  if (item.kind === "atom") return [item];
  if (item.look || item.quant !== null) return [];
  return item.alts.flatMap((alt) => {
    const x = side === "first" ? alt[0] : alt[alt.length - 1];
    return x === undefined ? [] : edge(x, side);
  });
}

/**
 * A repeated group that starts with a required character none of its inner
 * runs can match, as in (\.[a-z0-9-]+)* or ( [^ ]+)*: each repeat begins at
 * a separator, so there's one way to split the text and no backtracking blowup.
 */
function separated(group: Extract<Item, { kind: "group" }>, flags: string): boolean {
  if (group.alts.length !== 1) return false;
  const [head, ...rest] = group.alts[0]!;
  if (head === undefined || head.kind !== "atom" || head.quant !== null) return false;
  const sep = charSet(head.text, flags);
  if (sep === null) return false;
  const runs = (items: Item[]): Atom[] => items.flatMap((x) => (x.kind === "group" ? x.alts.flatMap(runs) : unbounded(x.quant) ? [x] : []));
  return runs(rest).every((r) => !overlaps(charSet(r.text, flags), sep));
}

const broadRun = (items: Item[]): boolean => items.some((x) => (unbounded(x.quant) && isBroad(x)) || (x.kind === "group" && x.alts.some(broadRun)));

function walk(alts: Item[][], flags: string, findings: Finding[], src: string, anchoredStart: boolean): void {
  for (const seq of alts) {
    for (let k = 0; k < seq.length; k++) {
      const x = seq[k]!;
      if (x.kind === "group") {
        if (unbounded(x.quant) && !x.look) {
          if (x.alts.some(hasUnbounded) && !separated(x, flags)) findings.push({ rule: "nested", detail: `a group repeated without bound holds another unbounded repeat` });
          const firsts = x.alts.map((alt) => (alt[0] === undefined ? null : firstSet(alt[0], flags)));
          for (let a = 0; a < firsts.length; a++) {
            for (let b = a + 1; b < firsts.length; b++) {
              if (overlaps(firsts[a]!, firsts[b]!)) { findings.push({ rule: "alternation", detail: `alternatives ${a + 1} and ${b + 1} of a repeated group can start with the same character` }); a = b = firsts.length; }
            }
          }
        }
        if (x.look && !anchoredStart && x.alts.some(broadRun)) findings.push({ rule: "lookahead", detail: `a lookaround scans an unbounded run from every candidate position` });
        walk(x.alts, flags, findings, src, anchoredStart);
      }
      // The next item that consumes characters: anchors and lookarounds between
      // two runs don't stop them trading characters (\s*(?!#)[^"']*).
      let y: Item | undefined;
      for (let n = k + 1; n < seq.length; n++) {
        const c = seq[n]!;
        if ((c.kind === "group" && c.look) || (c.kind === "atom" && ANCHOR.has(c.text))) continue;
        y = c;
        break;
      }
      if (y === undefined) continue;
      // The last repeat of x (looking into plain groups) against the first of y.
      pairs: for (const tx of edge(x, "last")) {
        for (const hy of edge(y, "first")) {
          if (unbounded(tx.quant) && unbounded(hy.quant) && (isBroad(tx) || isBroad(hy)) && overlaps(charSet(tx.text, flags), charSet(hy.text, flags))) {
            findings.push({ rule: "adjacent", detail: `${tx.text}${tx.quant!.min === 0 ? "*" : "+"} then ${hy.text}${hy.quant!.min === 0 ? "*" : "+"} can split the same run of characters many ways` });
            break pairs;
          }
        }
      }
    }
  }
}

/** The risky shapes in one regex. */
export function lintRegex(source: string, flags: string): Finding[] {
  const findings: Finding[] = [];
  let parsed: Item[][];
  try {
    parsed = parseAlts(source, 0).alts;
  } catch {
    return findings;
  }
  // Anchored at the start of the input (not of each line): tried once, so a lookahead there is linear.
  const anchoredStart = parsed.length === 1 && parsed[0]![0]?.kind === "atom" && parsed[0]![0].text === "^" && !flags.includes("m");
  walk(parsed, flags, findings, source, anchoredStart || flags.includes("y"));
  // rescan: unanchored, a literal prefix, then a broad unbounded run that can cross a later copy of it.
  if (!flags.includes("y") && parsed.length === 1) {
    const seq = parsed[0]!;
    if (!(seq[0]?.kind === "atom" && seq[0].text === "^")) {
      let lit = "";
      let k = 0;
      for (; k < seq.length; k++) {
        const x = seq[k]!;
        if (x.kind !== "atom" || x.quant !== null) break;
        const single = /^\\[\\/.*+?()[\]{}|^$<>-]$/.test(x.text) ? x.text[1]! : x.text.length === 1 && !/[.^$]/.test(x.text) ? x.text : null;
        if (single === null) break;
        lit += single;
      }
      if (lit.length >= 2) {
        const first = flags.includes("i") ? new Set([lit[0]!.toLowerCase(), lit[0]!.toUpperCase()]) : new Set([lit[0]!]);
        const runs = (items: Item[]): Atom | undefined => {
          for (const x of items) {
            if (x.kind === "atom" && unbounded(x.quant) && isBroad(x) && overlaps(charSet(x.text, flags), first)) return x;
            if (x.kind === "group" && !x.look) for (const alt of x.alts) { const r = runs(alt); if (r) return r; }
          }
          return undefined;
        };
        const x = runs(seq.slice(k));
        if (x !== undefined) findings.push({ rule: "rescan", detail: `unanchored "${lit}" then ${x.text}${x.quant!.min === 0 ? "*" : "+"}, which runs over later "${lit}"s` });
      }
    }
  }
  return findings;
}
