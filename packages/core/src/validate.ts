import { MAX_SIZE } from "./constants.js";

export type ValidationResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Validate HTML content for upload.
 * Checks size limit (default MAX_SIZE; the worker passes the caller's plan limit)
 * and presence of relative path references that could break in isolation.
 */
export function validateHtml(html: string, maxBytes: number = MAX_SIZE): ValidationResult {
  const byteSize = new TextEncoder().encode(html).byteLength;
  if (byteSize > maxBytes) {
    return {
      ok: false,
      error: `HTML exceeds maximum size of ${maxBytes / 1024 / 1024}MB (got ${(byteSize / 1024 / 1024).toFixed(2)}MB)`,
    };
  }

  if (html.trim().length === 0) {
    return { ok: false, error: "HTML content is empty" };
  }

  if (hasRelativePaths(html)) {
    return {
      ok: false,
      error:
        "HTML contains relative resource paths (src='./' or href='./') that will not resolve when served. Bundle all assets inline or use absolute URLs.",
    };
  }

  return { ok: true };
}

/**
 * Check whether the HTML references relative paths for external resources.
 * These would break when served from aired.sh since there is no relative context.
 *
 * We check for src/href attributes that start with ./ or ../ but NOT:
 * - data: URIs (inline)
 * - http:// / https:// (absolute)
 * - // (protocol-relative)
 * - # (hash anchors)
 * - bare filenames without directory traversal are fine (they'll 404 but won't break layout)
 */
export function hasRelativePaths(html: string): boolean {
  // Match src or href attributes pointing to relative paths
  const relativePattern = /(?:src|href)\s*=\s*["'](?:\.\.?\/)[^"']*["']/gi;
  return relativePattern.test(html);
}

/**
 * Extract the <title> from an HTML string, or return null.
 *
 * Linear in the page's size: found with indexOf, not a `<title[^>]*>` regex,
 * which rescans to the end of the page for every unclosed "<title" and is
 * quadratic on a crafted page. Its text is what comes before the next "<",
 * as the regex took it.
 */
export function extractTitle(html: string): string | null {
  // ASCII-only lowercase keeps every index the same as in `html`.
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  let i = 0;
  while ((i = lower.indexOf("<title", i)) !== -1) {
    const next = lower.charCodeAt(i + 6);
    i += 6;
    // "<title" followed by a name character is another tag (<titlex>).
    if (!(next === 32 || next === 9 || next === 10 || next === 13 || next === 12 || next === 47 || next === 62)) continue;
    const open = lower.indexOf(">", i);
    if (open === -1) return null;
    const lt = lower.indexOf("<", open + 1);
    // The regex wanted "</title>" right after the text; anything else, try the next <title.
    if (lt === -1) return null;
    if (lower.startsWith("</title>", lt)) return html.slice(open + 1, lt).trim() || null;
    i = lt;
  }
  return null;
}
