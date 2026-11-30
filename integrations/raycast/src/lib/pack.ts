/**
 * Puts a page's local files into the page itself, because aired publishes
 * one HTML file: stylesheets become <style>, scripts become inline
 * <script>, and images, icons and CSS url() files become data: URLs.
 * A smaller cousin of the CLI's packer (apps/cli/src/core/bundler.ts):
 * anything it can't place is reported back as missing.
 *
 * No Raycast imports, so the tests run it with plain Node.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
  ".css": "text/css",
  ".js": "text/javascript",
};

export type Packed = { html: string; entry: string; missing: string[] };

function isExternal(ref: string): boolean {
  return ref === "" || ref.startsWith("#") || ref.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(ref);
}

/** The page to publish for a selected path: the file itself, or a folder's index.html. */
export function entryFor(path: string): string | null {
  try {
    if (statSync(path).isDirectory()) {
      const idx = join(path, "index.html");
      return existsSync(idx) ? idx : null;
    }
    return path;
  } catch {
    return null;
  }
}

/** Packs an HTML file and the files next to it into one HTML string. */
export function packHtml(entry: string): Packed {
  const root = dirname(entry);
  const missing = new Set<string>();

  const local = (fromDir: string, ref: string): string | null => {
    const clean = (ref.trim().split(/[?#]/)[0] ?? "").trim();
    if (isExternal(clean)) return null;
    let decoded = clean;
    try {
      decoded = decodeURI(clean);
    } catch {
      // keep as written
    }
    const file = decoded.startsWith("/") ? join(root, decoded) : resolve(fromDir, decoded);
    const rel = relative(root, file);
    if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(file) || statSync(file).isDirectory()) {
      missing.add(ref.trim());
      return null;
    }
    return file;
  };

  const dataUri = (file: string): string => {
    const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
    return `data:${type};base64,${readFileSync(file).toString("base64")}`;
  };

  const inlineCssUrls = (css: string, fromDir: string): string =>
    css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, _q, ref: string) => {
      const file = local(fromDir, ref);
      return file === null ? m : `url("${dataUri(file)}")`;
    });

  let html = readFileSync(entry, "utf8");

  // <link rel="stylesheet" href="x.css"> → <style>
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const rel = /\brel\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const ref = href ? (href[1] ?? href[2] ?? href[3] ?? "") : "";
    if (rel === "stylesheet") {
      const file = local(root, ref);
      if (file === null) return tag;
      return `<style>${inlineCssUrls(readFileSync(file, "utf8"), dirname(file)).replace(/<\/style/gi, "<\\/style")}</style>`;
    }
    if (rel.includes("icon")) {
      const file = local(root, ref);
      return file === null ? tag : tag.replace(ref, dataUri(file));
    }
    return tag;
  });

  // <script src="x.js"></script> → inline script, keeping type="module" etc.
  html = html.replace(
    /<script\b([^>]*)\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))([^>]*)>\s*<\/script>/gi,
    (tag, pre: string, a, b, c, post: string) => {
      const ref = a ?? b ?? c ?? "";
      const file = local(root, ref);
      if (file === null) return tag;
      const js = readFileSync(file, "utf8").replace(/<\/script/gi, "<\\/script");
      const attrs = `${pre} ${post}`.replace(/\s+/g, " ").trim();
      return `<script${attrs ? " " + attrs : ""}>${js}</script>`;
    },
  );

  // src="..." and poster="..." on images, media and sources → data: URLs
  html = html.replace(/\b(src|poster)\s*=\s*(["'])([^"']+)\2/gi, (m, attr: string, q: string, ref: string) => {
    const file = local(root, ref);
    return file === null ? m : `${attr}=${q}${dataUri(file)}${q}`;
  });

  // url() inside <style> blocks and style="" attributes
  html = html.replace(
    /<style\b([^>]*)>([\s\S]*?)<\/style>/gi,
    (_m, attrs: string, css: string) => `<style${attrs}>${inlineCssUrls(css, root)}</style>`,
  );

  // Plain links to other local pages can't be followed on a one-page link.
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) {
    const ref = m[1] ?? "";
    if (!isExternal(ref) && /\.html?(\?|#|$)/i.test(ref)) missing.add(ref);
  }

  return { html, entry, missing: [...missing] };
}
