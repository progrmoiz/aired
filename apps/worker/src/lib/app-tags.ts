/**
 * Takes the page author's own home-screen tags out of a page as served
 * (routes/viewer.ts): <meta name> apple-mobile-web-app-capable, -title and
 * -status-bar-style, mobile-web-app-capable and application-name, and
 * <link rel> apple-touch-icon, apple-touch-icon-precomposed,
 * apple-touch-startup-image and manifest. Otherwise iPhone "Add to Home
 * Screen" from the page itself makes a full-screen app with whatever name
 * and icon the author chose, past the brand check (lib/app-brand.ts).
 * aired adds its own, checked tags (lib/app-install.ts appHeadTags) after
 * this runs.
 *
 * Parsed with Cloudflare's HTMLRewriter, which tokenises like a browser:
 * `>` inside quoted values, `/` between attributes and a " name=" inside
 * another attribute's value are all read as a browser reads them, and
 * <script>, <style> and <textarea> contents are text, never elements.
 * HTMLRewriter hands attribute values over undecoded, so character
 * references are decoded here (numeric ones, and the named ones a name
 * could hide behind); a name or rel still holding "&" after that is
 * treated as one of these tags, since no real one needs a reference.
 *
 * Outside Workers (node tests) there is no HTMLRewriter: a linear tag scan
 * stands in, close enough for the route tests. test/app-tags.test.ts runs
 * the HTMLRewriter path in workerd.
 *
 * No imports, so tests load it directly.
 */

export const APP_META = new Set([
  "apple-mobile-web-app-capable",
  "apple-mobile-web-app-title",
  "apple-mobile-web-app-status-bar-style",
  "mobile-web-app-capable",
  "application-name",
]);
export const APP_LINK = new Set(["apple-touch-icon", "apple-touch-icon-precomposed", "apple-touch-startup-image", "manifest"]);

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hyphen: "-", dash: "-", minus: "-", period: ".",
  colon: ":", lowbar: "_", sol: "/", tab: "\t", newline: "\n", nobreak: "",
};

/** An attribute value with its character references decoded, as far as these tags need. */
export function decodeRefs(v: string): string {
  return v.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z]{2,10}));?/g, (m, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "�";
    }
    const named = NAMED[name!.toLowerCase()];
    return named ?? m;
  });
}

/** A <meta name> that makes or names a home-screen app (or hides behind a reference we can't read). */
export function isAppMeta(name: string | null): boolean {
  if (name === null) return false;
  const v = decodeRefs(name).trim().toLowerCase();
  return APP_META.has(v) || v.includes("&");
}

/** A <link rel> with an app icon, splash screen or manifest among its tokens. */
export function isAppLink(rel: string | null): boolean {
  if (rel === null) return false;
  const v = decodeRefs(rel).toLowerCase();
  return v.includes("&") || v.split(/[\s\u000c]+/).some((t) => APP_LINK.has(t));
}

type Rewriter = {
  on(selector: string, handlers: { element(el: { getAttribute(n: string): string | null; remove(): void }): void }): Rewriter;
  transform(res: Response): Response;
};
type RewriterClass = new () => Rewriter;

/** The page without its author's home-screen tags. */
export async function stripAuthorAppTags(html: string, Rewriter: RewriterClass | undefined = (globalThis as { HTMLRewriter?: RewriterClass }).HTMLRewriter): Promise<string> {
  if (Rewriter === undefined) return stripByScan(html);
  const res = new Rewriter()
    .on("meta[name]", { element(el) { if (isAppMeta(el.getAttribute("name"))) el.remove(); } })
    .on("link[rel]", { element(el) { if (isAppLink(el.getAttribute("rel"))) el.remove(); } })
    .transform(new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  return res.text();
}

const isTagEnd = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 47 || c === 62;

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`[\\s/]${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

/** The stand-in outside Workers: one linear pass over <meta> and <link> tags. */
function stripByScan(html: string): string {
  const lower = html.toLowerCase();
  const cut: Array<[number, number]> = [];
  for (const name of ["meta", "link"]) {
    const needle = "<" + name;
    let i = 0;
    while ((i = lower.indexOf(needle, i)) !== -1) {
      if (!isTagEnd(lower.charCodeAt(i + needle.length))) { i += needle.length; continue; }
      const end = lower.indexOf(">", i);
      if (end === -1) break;
      const tag = html.slice(i, end + 1);
      if (name === "meta" ? isAppMeta(attr(tag, "name")) : isAppLink(attr(tag, "rel"))) cut.push([i, end + 1]);
      i = end + 1;
    }
  }
  if (cut.length === 0) return html;
  cut.sort((a, b) => a[0] - b[0]);
  let out = "";
  let at = 0;
  for (const [a, b] of cut) {
    out += html.slice(at, a);
    at = b;
  }
  return out + html.slice(at);
}
