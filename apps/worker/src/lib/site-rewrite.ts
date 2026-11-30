/**
 * Root-relative links in a site's HTML and CSS, made relative when the site
 * is published.
 *
 * A site lives under its link (/p/<id>/), not at the top of a domain, so
 * `<script src="/assets/app.js">`, which is what Vite, Create React App and
 * most generators write by default, would ask aired.sh itself for
 * /assets/app.js. Rewritten to `assets/app.js` (or `../assets/app.js` from
 * a page in a folder), it reaches the site's own file, under a plain link
 * or the signed one a PIN page uses.
 *
 * Only references to something the site actually has are touched (a file,
 * a folder, or `/` for its top): a link to another page on aired.sh, or
 * anything else outside the site, stays as written. `//cdn…` and full URLs
 * are never touched. JavaScript isn't rewritten; the docs say to build with
 * a relative base (Vite: base: "./") for code that builds URLs itself.
 *
 * HTML: src, href, srcset, poster, data, action, formaction, background,
 * xlink:href and style attributes, and <style> elements. CSS: url(…) and
 * @import. Both scanners are a single pass with indexOf and fixed-length
 * checks: these files are untrusted, and a backtracking regex over them is
 * how parsers here went quadratic before.
 *
 * No imports, so tests load it directly.
 */

/** Paths in the site (files and every folder above them), for deciding what a /path points at. */
export function siteIndex(paths: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    out.add(p);
    let slash = p.indexOf("/");
    while (slash !== -1) {
      out.add(p.slice(0, slash));
      slash = p.indexOf("/", slash + 1);
    }
  }
  return out;
}

/** "../" once per folder the file is in: from "docs/a/b.html", "../../"; from the top, "". */
export function upToRoot(filePath: string): string {
  let depth = 0;
  for (let i = 0; i < filePath.length; i++) if (filePath.charCodeAt(i) === 0x2f) depth++;
  return "../".repeat(depth);
}

const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;

/**
 * The rewritten form of one reference, or null to leave it. `ref` may have
 * leading spaces (kept) and a query or fragment (kept).
 */
export function rewriteRef(ref: string, root: string, has: ReadonlySet<string>): string | null {
  let s = 0;
  while (s < ref.length && isSpace(ref.charCodeAt(s))) s++;
  if (ref.charCodeAt(s) !== 0x2f || ref.charCodeAt(s + 1) === 0x2f || ref.charCodeAt(s + 1) === 0x5c) return null;
  let end = ref.length;
  for (let i = s; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c === 0x3f || c === 0x23) {
      end = i;
      break;
    }
  }
  let target = ref.slice(s + 1, end);
  while (target.endsWith("/")) target = target.slice(0, -1);
  // "/" alone is the site's top: "./" from a top-level page, "../" from one a folder down.
  if (target === "") return ref.slice(0, s) + (root === "" ? "./" : root) + ref.slice(s + 1);
  {
    let decoded: string;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      return null;
    }
    if (!has.has(decoded)) return null;
  }
  return ref.slice(0, s) + root + ref.slice(s + 1);
}

/** url(…) and @import "…" in a stylesheet. */
export function rewriteCss(css: string, filePath: string, has: ReadonlySet<string>, root = upToRoot(filePath)): string {
  const out: string[] = [];
  let last = 0;
  const n = css.length;
  const lowerAt = (i: number) => css.charCodeAt(i) | 0x20;
  for (let i = 0; i < n; i++) {
    const c = css.charCodeAt(i);
    let valueStart = -1;
    let quote = 0;
    if ((c | 0x20) === 0x75 && i + 3 < n && lowerAt(i + 1) === 0x72 && lowerAt(i + 2) === 0x6c && css.charCodeAt(i + 3) === 0x28) {
      // url(
      let j = i + 4;
      while (j < n && isSpace(css.charCodeAt(j))) j++;
      const q = css.charCodeAt(j);
      if (q === 0x22 || q === 0x27) {
        quote = q;
        j++;
      }
      valueStart = j;
      i = j - 1;
    } else if (c === 0x40 && css.startsWith("import", i + 1)) {
      let j = i + 7;
      while (j < n && isSpace(css.charCodeAt(j))) j++;
      const q = css.charCodeAt(j);
      if (q === 0x22 || q === 0x27) {
        quote = q;
        valueStart = j + 1;
        i = j;
      }
    }
    if (valueStart === -1) continue;
    let valueEnd = valueStart;
    if (quote !== 0) {
      const close = css.indexOf(String.fromCharCode(quote), valueStart);
      valueEnd = close === -1 ? n : close;
    } else {
      while (valueEnd < n && css.charCodeAt(valueEnd) !== 0x29 && !isSpace(css.charCodeAt(valueEnd))) valueEnd++;
    }
    const value = css.slice(valueStart, valueEnd);
    const next = rewriteRef(value, root, has);
    if (next !== null) {
      out.push(css.slice(last, valueStart), next);
      last = valueEnd;
    }
    i = Math.max(i, valueEnd - 1);
  }
  if (last === 0) return css;
  out.push(css.slice(last));
  return out.join("");
}

const URL_ATTRS = new Set(["src", "href", "poster", "data", "action", "formaction", "background", "xlink:href"]);

/** Elements whose content is raw text: nothing inside them is a tag. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "plaintext"]);

const isNameChar = (c: number) =>
  (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x5f || c === 0x3a;

/** Every candidate URL in a srcset, rewritten. */
function rewriteSrcset(value: string, root: string, has: ReadonlySet<string>): string | null {
  const out: string[] = [];
  let last = 0;
  let i = 0;
  const n = value.length;
  while (i < n) {
    while (i < n && (isSpace(value.charCodeAt(i)) || value.charCodeAt(i) === 0x2c)) i++;
    const start = i;
    while (i < n && !isSpace(value.charCodeAt(i))) i++;
    // A URL may end in commas that separate it from the next candidate.
    let end = i;
    while (end > start && value.charCodeAt(end - 1) === 0x2c) end--;
    if (end > start) {
      const next = rewriteRef(value.slice(start, end), root, has);
      if (next !== null) {
        out.push(value.slice(last, start), next);
        last = end;
      }
    }
    // Skip the descriptors up to the next comma.
    if (end === i) {
      while (i < n && value.charCodeAt(i) !== 0x2c) i++;
    }
  }
  if (last === 0) return null;
  out.push(value.slice(last));
  return out.join("");
}

/** The index of `</name` from `from` on, any case; -1 when there's none. */
function closingTag(html: string, name: string, from: number): number {
  let i = from;
  for (;;) {
    const at = html.indexOf("</", i);
    if (at === -1) return -1;
    let ok = true;
    for (let k = 0; k < name.length; k++) {
      if ((html.charCodeAt(at + 2 + k) | 0x20) !== name.charCodeAt(k)) {
        ok = false;
        break;
      }
    }
    if (ok && !isNameChar(html.charCodeAt(at + 2 + name.length))) return at;
    i = at + 2;
  }
}

/** Root-relative references in an HTML page made relative to where the page is in the site. */
export function rewriteHtml(html: string, filePath: string, has: ReadonlySet<string>): string {
  const root = upToRoot(filePath);
  const out: string[] = [];
  let last = 0;
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    const c1 = html.charCodeAt(lt + 1);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (c1 === 0x21 || c1 === 0x3f || c1 === 0x2f) {
      const end = html.indexOf(">", lt + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    let j = lt + 1;
    while (j < n && isNameChar(html.charCodeAt(j))) j++;
    if (j === lt + 1) {
      i = lt + 1;
      continue;
    }
    const tag = html.slice(lt + 1, j).toLowerCase();
    // Attributes, to the end of the tag.
    let k = j;
    let tagEnd = n;
    while (k < n) {
      const c = html.charCodeAt(k);
      if (c === 0x3e) {
        tagEnd = k;
        break;
      }
      if (isSpace(c) || c === 0x2f) {
        k++;
        continue;
      }
      const nameStart = k;
      while (k < n) {
        const d = html.charCodeAt(k);
        if (isSpace(d) || d === 0x3d || d === 0x3e || d === 0x2f) break;
        k++;
      }
      if (k === nameStart) {
        k++;
        continue;
      }
      const attr = html.slice(nameStart, k).toLowerCase();
      let m = k;
      while (m < n && isSpace(html.charCodeAt(m))) m++;
      if (html.charCodeAt(m) !== 0x3d) {
        k = m;
        continue;
      }
      m++;
      while (m < n && isSpace(html.charCodeAt(m))) m++;
      let vStart: number;
      let vEnd: number;
      const q = html.charCodeAt(m);
      if (q === 0x22 || q === 0x27) {
        vStart = m + 1;
        const close = html.indexOf(q === 0x22 ? '"' : "'", vStart);
        vEnd = close === -1 ? n : close;
        k = close === -1 ? n : close + 1;
      } else {
        vStart = m;
        vEnd = m;
        while (vEnd < n && !isSpace(html.charCodeAt(vEnd)) && html.charCodeAt(vEnd) !== 0x3e) vEnd++;
        k = vEnd;
      }
      const value = html.slice(vStart, vEnd);
      let next: string | null = null;
      if (URL_ATTRS.has(attr)) next = rewriteRef(value, root, has);
      else if (attr === "srcset" || attr === "imagesrcset") next = rewriteSrcset(value, root, has);
      else if (attr === "style") {
        const css = rewriteCss(value, filePath, has, root);
        next = css === value ? null : css;
      }
      if (next !== null) {
        out.push(html.slice(last, vStart), next);
        last = vEnd;
      }
    }
    i = tagEnd === n ? n : tagEnd + 1;
    if (RAW_TEXT.has(tag) && i < n) {
      const close = closingTag(html, tag, i);
      const contentEnd = close === -1 ? n : close;
      if (tag === "style") {
        const css = html.slice(i, contentEnd);
        const next = rewriteCss(css, filePath, has, root);
        if (next !== css) {
          out.push(html.slice(last, i), next);
          last = contentEnd;
        }
      }
      i = contentEnd;
    }
  }
  if (last === 0) return html;
  out.push(html.slice(last));
  return out.join("");
}
