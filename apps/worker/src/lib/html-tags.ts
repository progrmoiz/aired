/**
 * Reading tags out of a page's HTML, which anyone can publish, in time
 * linear in the page's size. Tags are found with indexOf, never with a
 * `<name[^>]*>` regex: that rescans to the end of the file for every
 * unclosed "<meta" or "<title", which is quadratic on a crafted page and
 * runs on every view. The page's <title> is extractTitle in @aired/core,
 * which works the same way.
 *
 * No imports, so tests load it directly.
 */

const TAGS_MAX = 400;

const isTagEnd = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 47 || c === 62; // space, tab, LF, CR, FF, / or >

/**
 * ASCII-only lowercase: the same length as the input, so an index found in
 * it is the same index in the original (String#toLowerCase can lengthen
 * some characters, such as U+0130).
 */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/** The opening tags named `name` in `text`, in one pass (at most `max`). */
export function tagsIn(text: string, name: string, max = TAGS_MAX): string[] {
  const lower = asciiLower(text);
  const needle = "<" + name;
  const out: string[] = [];
  let i = 0;
  while (out.length < max && (i = lower.indexOf(needle, i)) !== -1) {
    if (!isTagEnd(lower.charCodeAt(i + needle.length))) { i += needle.length; continue; }
    const end = lower.indexOf(">", i);
    if (end === -1) break;
    out.push(text.slice(i, end + 1));
    i = end + 1;
  }
  return out;
}

/** The text inside the first <name>…</name>, or null. */
export function elementText(text: string, name: string): string | null {
  const lower = asciiLower(text);
  let i = 0;
  while ((i = lower.indexOf("<" + name, i)) !== -1) {
    if (!isTagEnd(lower.charCodeAt(i + name.length + 1))) { i += name.length + 1; continue; }
    const open = lower.indexOf(">", i);
    if (open === -1) return null;
    const close = lower.indexOf("</" + name, open);
    return close === -1 ? null : text.slice(open + 1, close);
  }
  return null;
}

/** An attribute's value in one tag (as tagsIn returns them), or undefined. */
export function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

// --- Edits on a page's HTML, in one pass -------------------------------------------
// The regexes these replace (/<head(?:\s[^>]*)?>/, /<\/body>(?![\s\S]*<\/body>)/,
// /<script[\s\S]*?<\/script>/, /<[^>]*>/) rescan the rest of the page from every
// candidate, so a page of repeated "<head " or "</body>" took seconds per view.

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);
const isWord = (ch: string | undefined) => ch !== undefined && /\w/.test(ch);

/**
 * Where the first `<name>` or `<name …>` opening tag ends (the index after its
 * ">"), as /<name(?:\s[^>]*)?>/i finds it; -1 when there's none.
 */
export function openTagEnd(html: string, name: string): number {
  const lower = asciiLower(html);
  const needle = "<" + name;
  for (let i = 0; (i = lower.indexOf(needle, i)) !== -1; ) {
    const next = lower[i + needle.length];
    if (next === ">") return i + needle.length + 1;
    if (isSpace(next)) {
      const gt = lower.indexOf(">", i);
      // No ">" after this one: no later tag of this name can end either.
      return gt === -1 ? -1 : gt + 1;
    }
    i += needle.length;
  }
  return -1;
}

/** `insert` before the first `close` (e.g. "</head>"), ignoring ASCII case; null when there's none. */
export function beforeFirst(html: string, close: string, insert: string): string | null {
  const at = asciiLower(html).indexOf(close);
  return at === -1 ? null : html.slice(0, at) + insert + html.slice(at);
}

/** `insert` before the last `close` (e.g. "</body>"), ignoring ASCII case; null when there's none. */
export function beforeLast(html: string, close: string, insert: string): string | null {
  const at = asciiLower(html).lastIndexOf(close);
  return at === -1 ? null : html.slice(0, at) + insert + html.slice(at);
}

/**
 * Where the first `</name>` (spaces allowed before ">") at or after `from`
 * ends, or -1. `lower` is asciiLower of the page.
 */
export function closeTagEnd(lower: string, name: string, from: number): { start: number; end: number } | null {
  const needle = "</" + name;
  for (let j = from; (j = lower.indexOf(needle, j)) !== -1; ) {
    let k = j + needle.length;
    while (k < lower.length && isSpace(lower[k])) k++;
    if (lower[k] === ">") return { start: j, end: k + 1 };
    j = k;
  }
  return null;
}

/**
 * Every `<name…>…</name>` element replaced by `replacement`, left to right,
 * as /<(a|b)\b[\s\S]*?<\/\1\s*>/gi replaces them: from each opening tag to
 * the first closing tag of the same name after it. An opening tag with no
 * close after it stays as it is.
 */
export function replaceElements(html: string, names: string | readonly string[], replacement: string): string {
  const lower = asciiLower(html);
  // Names with no closing tag left: later opening tags of theirs can't close either.
  const live = new Set(typeof names === "string" ? [names] : names);
  let out = "";
  let last = 0;
  for (let i = 0; live.size > 0 && (i = lower.indexOf("<", i)) !== -1; ) {
    let name: string | undefined;
    for (const n of live) if (lower.startsWith(n, i + 1) && !isWord(lower[i + 1 + n.length])) { name = n; break; }
    if (name === undefined) { i++; continue; }
    const close = closeTagEnd(lower, name, i + 1 + name.length);
    if (close === null) { live.delete(name); i++; continue; }
    out += html.slice(last, i) + replacement;
    last = i = close.end;
  }
  return last === 0 ? html : out + html.slice(last);
}

/**
 * Every "<…>" replaced by `replacement`, as /<[^>]*>/g (or /<[^>]+>/g with
 * `nonEmpty`) replaces them. A "<" with no ">" after it stays.
 */
export function replaceTags(html: string, replacement: string, nonEmpty = false): string {
  let out = "";
  let last = 0;
  for (let i = 0; (i = html.indexOf("<", i)) !== -1; ) {
    const gt = html.indexOf(">", i + 1);
    if (gt === -1) break;
    // "<>" isn't a tag for /<[^>]+>/; the regex then tries again from the next character.
    if (nonEmpty && gt === i + 1) { i++; continue; }
    // Like the regex, the tag runs to the first ">": a "<" in between is part of it.
    out += html.slice(last, i) + replacement;
    last = i = gt + 1;
  }
  return last === 0 ? html : out + html.slice(last);
}

/** Opening tags `<name…>` (name then a non-word character) replaced, as /<name\b[^>]*>/gi does. */
export function replaceOpenTags(html: string, name: string, replacement: string): string {
  const lower = asciiLower(html);
  const needle = "<" + name;
  let out = "";
  let last = 0;
  for (let i = 0; (i = lower.indexOf(needle, i)) !== -1; ) {
    if (isWord(lower[i + needle.length])) { i += needle.length; continue; }
    const gt = lower.indexOf(">", i + needle.length);
    if (gt === -1) break;
    out += html.slice(last, i) + replacement;
    last = i = gt + 1;
  }
  return last === 0 ? html : out + html.slice(last);
}

export { asciiLower };
