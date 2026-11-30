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
