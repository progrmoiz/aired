/**
 * The rules for the files of a multi-file site: which paths are allowed,
 * which file types, and what each is served as. A site is a folder or .zip
 * (index.html plus CSS, JS, images, fonts and other pages) published as one
 * link, served from /p/<id>/<path> (routes/site-serve.ts).
 *
 * Nothing here runs on the server: every file is served as what its name
 * says, with nosniff and the page sandbox. The rules are about not storing
 * what has no business on a static site, and not letting a name climb out
 * of the site's folder in R2 or in anyone's unzip.
 *
 * Every check is a single pass over the name or the first bytes: names come
 * from untrusted zips.
 *
 * No imports, so tests load it directly.
 */

/** Longest path, and deepest folder nesting, a site file may have. */
export const MAX_PATH_LENGTH = 240;
export const MAX_PATH_DEPTH = 16;

/**
 * Top-level names aired already answers under /p/<id>/ (routes/app.ts,
 * exports, PDF, presenter, the PIN form, per-viewer sources, "save as you").
 * A site file there would never be reached, so the upload says so instead.
 */
const RESERVED_TOP = new Set([
  "app",
  "manifest.webmanifest",
  "sw.js",
  "pdf",
  "png",
  "pptx",
  "source",
  "presenter",
  "verify-pin",
  "as-me",
  // Closing tools (routes/closing-viewer.ts): the accept window, receipts and the lead form.
  "accept",
  "receipt",
  "lead",
]);
const RESERVED_ICON = /^icon-(?:180|192|512)(?:-maskable)?\.png$/;

export type PathVerdict =
  | { ok: true; path: string }
  /** Junk an OS or editor leaves (__MACOSX/, .DS_Store, .git/): dropped quietly. */
  | { ok: false; skip: true; reason: string }
  | { ok: false; skip: false; reason: string };

/**
 * A file's path in the site, as the zip or folder names it. Refused: a path
 * that could climb out (`..`, a leading `/`, a drive letter, a backslash),
 * control characters, `?` and `#` (no URL can reach them), empty segments,
 * aired's own names at the top, and anything too long or deep. Dropped:
 * `__MACOSX/` and any segment starting with a dot. A trailing slash (a
 * folder entry) is dropped too.
 */
export function checkSitePath(raw: string): PathVerdict {
  if (raw.length === 0) return { ok: false, skip: true, reason: "empty name" };
  if (raw.length > MAX_PATH_LENGTH) return { ok: false, skip: false, reason: `the path is longer than ${MAX_PATH_LENGTH} characters` };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch < 0x20 || ch === 0x7f) return { ok: false, skip: false, reason: "the path has a control character" };
    if (ch === 0x5c) return { ok: false, skip: false, reason: "the path has a backslash" };
    if (ch === 0x3f || ch === 0x23) return { ok: false, skip: false, reason: "the path has ? or #, which no link can reach" };
  }
  if (raw.charCodeAt(0) === 0x2f) return { ok: false, skip: false, reason: "the path starts with /" };
  if (/^[A-Za-z]:/.test(raw)) return { ok: false, skip: false, reason: "the path starts with a drive letter" };
  if (raw.endsWith("/")) return { ok: false, skip: true, reason: "a folder" };
  const parts = raw.split("/");
  if (parts.length > MAX_PATH_DEPTH) return { ok: false, skip: false, reason: `the path is more than ${MAX_PATH_DEPTH} folders deep` };
  for (const part of parts) {
    if (part === "") return { ok: false, skip: false, reason: "the path has an empty folder name (//)" };
    if (part === "." || part === "..") return { ok: false, skip: false, reason: "the path has . or .. in it" };
  }
  if (parts[0] === "__MACOSX") return { ok: false, skip: true, reason: "macOS zip leftovers" };
  if (parts.some((p) => p.startsWith("."))) return { ok: false, skip: true, reason: "a hidden file" };
  const top = parts[0]!;
  if (top.startsWith("~")) return { ok: false, skip: false, reason: "a top-level name can't start with ~ (aired uses it in links)" };
  if ((parts.length === 1 && (RESERVED_TOP.has(top) || RESERVED_ICON.test(top))) || (parts.length > 1 && RESERVED_TOP.has(top))) {
    return { ok: false, skip: false, reason: `"${top}" at the top of the site is a name aired uses itself; move it into a folder` };
  }
  return { ok: true, path: raw };
}

/** What each allowed extension is served as. Anything not here is left out of the site. */
const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
  srt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  apng: "image/apng",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  pdf: "application/pdf",
  wasm: "application/wasm",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  bin: "application/octet-stream",
  riv: "application/octet-stream",
  lottie: "application/zip",
};

/**
 * Programs and server code. A static site never needs them and they're
 * never run here, but a link that hands out an .exe is a malware link, so
 * the whole upload is refused rather than quietly dropping the file.
 */
const BLOCKED = new Set([
  "exe", "dll", "msi", "msp", "com", "scr", "pif", "cpl", "sys", "drv",
  "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "wsf", "wsh", "hta", "lnk", "reg", "inf",
  "sh", "bash", "zsh", "csh", "ksh", "command", "run", "bin.sh",
  "so", "dylib", "app", "dmg", "pkg", "deb", "rpm", "apk", "aab", "ipa", "appimage", "snap", "flatpak",
  "jar", "war", "ear", "class",
  "php", "phtml", "php3", "php4", "php5", "phar", "asp", "aspx", "ashx", "asmx", "jsp", "jspx", "cgi", "pl", "py", "pyc", "rb", "lua",
  "htaccess", "htpasswd",
]);

/** The file's extension, lower case, or "" when it has none. */
export function extensionOf(path: string): string {
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export type TypeVerdict = { ok: true; contentType: string } | { ok: false; blocked: boolean };

/** Whether a path's type may be in a site: served as `contentType`, left out, or (blocked) refusing the upload. */
export function siteFileType(path: string): TypeVerdict {
  const ext = extensionOf(path);
  if (BLOCKED.has(ext)) return { ok: false, blocked: true };
  const type = TYPES[ext];
  return type === undefined ? { ok: false, blocked: false } : { ok: true, contentType: type };
}

/** The content type a stored path is served as (HTML pages go through the viewer instead). */
export function contentTypeOf(path: string): string {
  return TYPES[extensionOf(path)] ?? "application/octet-stream";
}

export function isHtmlPath(path: string): boolean {
  const ext = extensionOf(path);
  return ext === "html" || ext === "htm";
}

/**
 * Whether these first bytes are a program, whatever the file is called:
 * Windows (MZ), Linux (ELF), macOS (Mach-O, fat binaries) and Java class
 * files. Served as an image with nosniff they'd never run, but they have
 * no place on a site either.
 */
export function looksExecutable(head: Uint8Array): boolean {
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return true; // MZ
  if (head.length < 4) return false;
  const b0 = head[0]!, b1 = head[1]!, b2 = head[2]!, b3 = head[3]!;
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return true; // \x7fELF
  const be = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
  const le = ((b3 << 24) | (b2 << 16) | (b1 << 8) | b0) >>> 0;
  const MACHO = [0xfeedface, 0xfeedfacf];
  if (MACHO.includes(be) || MACHO.includes(le)) return true;
  // 0xCAFEBABE is both a Mach-O fat binary and a Java class file.
  if (be === 0xcafebabe || be === 0xcafebabf) return true;
  return false;
}

/**
 * The folder every path shares, when the site was zipped as a folder
 * (dist/index.html, dist/assets/…) and there's no index.html at the top:
 * "dist/". "" when the paths are already at the top, or share nothing.
 */
export function commonFolder(paths: readonly string[]): string {
  if (paths.length === 0 || paths.includes("index.html")) return "";
  const first = paths[0]!;
  const slash = first.indexOf("/");
  if (slash <= 0) return "";
  const prefix = first.slice(0, slash + 1);
  for (const p of paths) if (!p.startsWith(prefix)) return "";
  return prefix;
}

/** A site file ready to store: its path in the site, bytes and served type. */
export type SiteFile = { path: string; bytes: Uint8Array; contentType: string };

export type SiteProblem = { code: string; message: string; path?: string };

/** What was left out of a site and why, for the publish answer. */
export type SkippedFile = { path: string; reason: string };

export type SiteLimitsLike = { files: number; bytes: number; fileBytes: number };

/**
 * The checks every site goes through, however it arrived (zip, form, files
 * map): paths, types, executables, duplicates, the plan's counts and sizes,
 * and an index.html at the top (after a shared folder is taken off).
 * `files` arrive with the names their source gave. Returns the files to
 * store, or the first problem.
 */
export function vetSiteFiles(
  input: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
  limits: SiteLimitsLike,
): { ok: true; files: SiteFile[]; skipped: SkippedFile[]; bytes: number } | { ok: false; problem: SiteProblem } {
  const kept: Array<{ path: string; bytes: Uint8Array; contentType: string }> = [];
  const skipped: SkippedFile[] = [];
  let total = 0;
  for (const f of input) {
    const verdict = checkSitePath(f.path);
    if (!verdict.ok) {
      if (verdict.skip) {
        if (verdict.reason !== "a folder" && verdict.reason !== "empty name") skipped.push({ path: f.path, reason: verdict.reason });
        continue;
      }
      return { ok: false, problem: { code: "unsafe_path", message: `${safeName(f.path)}: ${verdict.reason}.`, path: safeName(f.path) } };
    }
    const type = siteFileType(f.path);
    if (!type.ok) {
      if (type.blocked) return { ok: false, problem: { code: "file_type_not_allowed", message: `${f.path}: programs and server code can't be part of a site.`, path: f.path } };
      skipped.push({ path: f.path, reason: "not a file type a static site uses" });
      continue;
    }
    if (looksExecutable(f.bytes.subarray(0, 8))) {
      return { ok: false, problem: { code: "file_type_not_allowed", message: `${f.path}: this file is a program, whatever it's called.`, path: f.path } };
    }
    if (f.bytes.byteLength > limits.fileBytes) {
      return { ok: false, problem: { code: "site_too_large", message: `${f.path} is ${mb(f.bytes.byteLength)}; one file can be at most ${mb(limits.fileBytes)} on this plan.`, path: f.path } };
    }
    total += f.bytes.byteLength;
    if (total > limits.bytes) return { ok: false, problem: { code: "site_too_large", message: `The site is over ${mb(limits.bytes)}, the most this plan allows.` } };
    kept.push({ path: f.path, bytes: f.bytes, contentType: type.contentType });
    if (kept.length > limits.files) return { ok: false, problem: { code: "too_many_files", message: `The site has more than ${limits.files} files, the most this plan allows.` } };
  }
  const prefix = commonFolder(kept.map((f) => f.path));
  const files = prefix === "" ? kept : kept.map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) return { ok: false, problem: { code: "duplicate_path", message: `${f.path} is in the site twice.`, path: f.path } };
    seen.add(f.path);
  }
  // A path that only became reserved once the shared folder came off (dist/sw.js → sw.js).
  if (prefix !== "") {
    for (const f of files) {
      const verdict = checkSitePath(f.path);
      if (!verdict.ok && !verdict.skip) return { ok: false, problem: { code: "unsafe_path", message: `${f.path}: ${verdict.reason}.`, path: f.path } };
    }
  }
  if (!seen.has("index.html")) {
    return { ok: false, problem: { code: "missing_index", message: "A site needs an index.html at its top (or inside the one folder everything is in)." } };
  }
  return { ok: true, files, skipped, bytes: total };
}

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

/** A name for an error message: printable, and not so long it buries the message. */
function safeName(p: string): string {
  let out = "";
  for (let i = 0; i < p.length && out.length < 120; i++) {
    const ch = p.charCodeAt(i);
    out += ch < 0x20 || ch === 0x7f ? "?" : p[i];
  }
  return out;
}
