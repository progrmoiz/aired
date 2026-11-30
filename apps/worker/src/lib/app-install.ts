/**
 * Installable pages: any public page in an account can be added to a home
 * screen or installed from Chrome and Edge, and opens full screen with its
 * own name, icon and colour, even without signal. routes/app.ts serves the
 * pieces; routes/viewer.ts adds the tags to the page.
 *
 * Why there is an app shell. A page runs sandboxed on an opaque origin
 * (middleware/security.ts PAGE_CSP: no allow-same-origin), so its document
 * can't register a service worker, and nothing it does can reach aired.sh's
 * storage. So everything that needs the real origin belongs to aired-owned
 * documents under /p/<id>/, never to the page's own content:
 *
 * - /p/<id>/manifest.webmanifest  the web app manifest (CORS *: the page's
 *   opaque origin fetches it).
 * - /p/<id>/app                    the app shell and the manifest's start_url:
 *   a tiny aired page (no page content). Launched as the installed app it
 *   registers the service worker, then opens /p/<id>. In a browser tab it
 *   offers "Install" and registers nothing until the app is installed.
 * - /p/<id>/sw.js                  the service worker, scope /p/<id>.
 * - /p/<id>/icon-*.png             icons (lib/app-icon.ts).
 *
 * What the service worker does (swScript):
 * - Only GET navigations to exactly /p/<id> and /p/<id>/app. Everything
 *   else passes straight to the network untouched: the API, aired.db,
 *   /c/* calls, PIN and access-gate posts, downloads, other pages.
 *   Requests from the page itself never reach it either: a sandboxed
 *   document on an opaque origin is never a controlled client.
 * - Network first, always: the fresh page when online, live reload and
 *   all. The cached copy is only the fallback, with a small "Offline:
 *   showing the last saved version" note.
 * - It keeps a copy only when the response says so (X-Aired-Offline: 1),
 *   which the viewer route sends only for a public page whose owner left
 *   the switch on, opened by someone it doesn't name (no "save as you",
 *   not the signed-in owner, whose copy holds owner-only tokens).
 *   "keep" means: don't save this one, keep the last. Any other answer (a
 *   PIN prompt, the named-people gate, the switch turned off) deletes the
 *   copy. 404 or 410 (deleted, expired, out of views) deletes it and
 *   unregisters the worker. A copy is never shown past the page's expiry
 *   (X-Aired-Expires).
 * - /p/<id>/sw.js for a page that can't be installed (any more) is a
 *   worker that deletes its cache and unregisters itself, so an update
 *   check cleans up after a page that was gated, switched off or deleted.
 *
 * Only public pages, in an account, without a view limit: a PIN or
 * named-people page is never saved for offline, so nobody who later lacks
 * access can read a copy; a view limit can't be dodged by a saved copy;
 * and anonymous pages, which expire within days and carry no owner, can't
 * be installed at all (an installed app has no address bar).
 *
 * Impersonation (an installed app has no address bar): a title that names
 * a well-known brand or reads like a bank, login or wallet never becomes
 * an app's name (lib/app-brand.ts); the app is named after its owner, or
 * "aired page", with the letter icon. Only Pro pages may use their own
 * icon. The install screen says who published it, that aired hosts it and
 * that it isn't any company's official app, and shows the page's address.
 * Installing is on for pages published from now on and off for pages
 * published before it existed, whose owners never chose it.
 *
 * Its only import is lib/app-brand.ts (which imports spam.ts, import-free),
 * so tests load it directly.
 */

import { impersonationRisk } from "./app-brand.ts";

export type InstallPage = {
  ownerId: number | null;
  pin: string | null;
  access?: "people" | null;
  reads: number | null;
  permanent: boolean;
  expiresAt: string | null;
  /** The owner's switch. Only true is on: pages from before the feature have none, and stay off. */
  installable?: boolean;
};

/** Why a page can't be installed now. */
export type InstallRefusal = "expired" | "anonymous" | "pin" | "people" | "view_limit" | "off";

export function installRefusal(page: InstallPage, nowMs: number): InstallRefusal | null {
  if (!page.permanent && page.expiresAt !== null) {
    const end = Date.parse(page.expiresAt);
    if (!Number.isFinite(end) || end <= nowMs) return "expired";
  }
  if (page.ownerId === null) return "anonymous";
  if (page.access === "people") return "people";
  if (page.pin !== null) return "pin";
  if (page.reads !== null) return "view_limit";
  if (page.installable !== true) return "off";
  return null;
}

/** What each refusal means, for owners (get_page, the dashboard, the CLI). Never shown to visitors. */
export const INSTALL_REFUSAL_TEXT: Record<InstallRefusal, string> = {
  expired: "it has expired",
  anonymous: "it isn't in an account",
  pin: "it needs a PIN",
  people: "only the people on its list can open it",
  view_limit: "it has a view limit",
  off: "installing is turned off for it",
};

/**
 * Page ids: exactly what generateId has always made (10 base62 characters).
 * One length only, so one page's scope (/p/<id>, no trailing slash, to
 * cover the page itself) can never be the start of another page's path.
 */
const ID_RE = /^[0-9A-Za-z]{10}$/;
export const validAppId = (id: string): boolean => ID_RE.test(id);

export const appPath = (id: string): string => `/p/${id}`;
export const shellPath = (id: string): string => `/p/${id}/app`;
export const manifestPath = (id: string): string => `/p/${id}/manifest.webmanifest`;
export const swPath = (id: string): string => `/p/${id}/sw.js`;
export const cacheName = (id: string): string => `aired-app-${id}`;
/** The install link owners and agents hand out. */
export const appUrl = (origin: string, id: string): string => `${origin}${shellPath(id)}`;

// ─── Reading the page: title and colours ───

/** aired's own colours (DESIGN.md): the background, and the icon tile when a page names none. */
export const AIRED_BG = "#0a0a0b";
export const AIRED_THEME = "#0a0a0b";

const NAMED: Record<string, string> = {
  black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", navy: "#000080",
  gray: "#808080", grey: "#808080", silver: "#c0c0c0", purple: "#800080", teal: "#008080", orange: "#ffa500",
  yellow: "#ffff00", maroon: "#800000", olive: "#808000", lime: "#00ff00", aqua: "#00ffff", fuchsia: "#ff00ff",
  whitesmoke: "#f5f5f5", ghostwhite: "#f8f8ff", snow: "#fffafa", ivory: "#fffff0", beige: "#f5f5dc", linen: "#faf0e6",
  aliceblue: "#f0f8ff", slategray: "#708090", darkslategray: "#2f4f4f", midnightblue: "#191970", indigo: "#4b0082",
};

/** A CSS colour as "#rrggbb", or null. Hex, rgb()/rgba() and a few names; transparent is no colour. */
export function normalizeColor(value: string | undefined | null): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  if (v.length === 0 || v.length > 64) return null;
  let m = /^#([0-9a-f]{3,4})$/.exec(v);
  if (m) return "#" + m[1]!.slice(0, 3).split("").map((c) => c + c).join("");
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
  if (m) return "#" + m[1]!;
  m = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(v);
  if (m) {
    if (m[4] !== undefined) {
      const a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      if (!(a > 0.5)) return null;
    }
    const parts = [m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)));
    return "#" + parts.map((n) => n.toString(16).padStart(2, "0")).join("");
  }
  return NAMED[v] ?? null;
}

// Parsing a page's HTML runs on every public view and on the app routes,
// which anyone can call, so it must stay linear in the page's size: tags are
// found with indexOf, never with a [^>]* regex that rescans to the end of
// the file for every unclosed "<link" (quadratic on a crafted page).

/** How much of a page is read: its head (room for an inline icon), and the start of the document. */
const HEAD_MAX = 384 * 1024;
const DOC_MAX = 256 * 1024;
const STYLE_MAX = 64 * 1024;
const TAGS_MAX = 400;

function headOf(html: string): string {
  const end = html.search(/<\/head>|<body[\s>]/i);
  return html.slice(0, Math.min(end === -1 ? 65536 : end, HEAD_MAX));
}

const isTagEnd = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 47 || c === 62; // space, tab, LF, CR, FF, / or >

/** The opening tags named `name` in `text`, in one pass. */
export function tagsIn(text: string, name: string): string[] {
  const lower = text.toLowerCase();
  const needle = "<" + name;
  const out: string[] = [];
  let i = 0;
  while (out.length < TAGS_MAX && (i = lower.indexOf(needle, i)) !== -1) {
    if (!isTagEnd(lower.charCodeAt(i + needle.length))) { i += needle.length; continue; }
    const end = lower.indexOf(">", i);
    if (end === -1) break;
    out.push(text.slice(i, end + 1));
    i = end + 1;
  }
  return out;
}

/** The text inside the first <name>…</name>, or null. */
function elementText(text: string, name: string): string | null {
  const lower = text.toLowerCase();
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

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** The page's own <meta name="theme-color">: one without a media query first. */
export function themeColorOf(html: string): string | null {
  let withMedia: string | null = null;
  for (const tag of tagsIn(headOf(html), "meta")) {
    if ((attr(tag, "name") ?? "").trim().toLowerCase() !== "theme-color") continue;
    const color = normalizeColor(attr(tag, "content"));
    if (color === null) continue;
    if (attr(tag, "media") === undefined) return color;
    withMedia ??= color;
  }
  return withMedia;
}

/**
 * The page's background: the body's inline style, else the first html,
 * body or :root rule in its <style> blocks that sets one. Only plain
 * colours; a gradient or a variable is no answer.
 */
export function backgroundOf(html: string): string | null {
  const doc = html.slice(0, DOC_MAX);
  const body = tagsIn(doc, "body")[0];
  const inline = body ? attr(body, "style") : undefined;
  const fromDecl = (decls: string): string | null => {
    const m = /(?:^|;|\s)background(?:-color)?\s*:\s*([^;}!]+)/i.exec(decls);
    return m ? normalizeColor(m[1]!.trim().split(/\s+(?![^(]*\))/)[0]) : null;
  };
  if (inline !== undefined) {
    const c = fromDecl(inline);
    if (c !== null) return c;
  }
  // The <style> blocks' text, then each "selectors { declarations }" rule.
  const lower = doc.toLowerCase();
  let styles = "";
  for (let i = 0; styles.length < STYLE_MAX && (i = lower.indexOf("<style", i)) !== -1; ) {
    const open = lower.indexOf(">", i);
    const close = open === -1 ? -1 : lower.indexOf("</style", open);
    if (close === -1) break;
    styles += doc.slice(open + 1, close) + "\n";
    i = close;
  }
  for (const chunk of styles.slice(0, STYLE_MAX).split("}")) {
    const brace = chunk.indexOf("{");
    if (brace === -1) continue;
    const selectors = chunk.slice(0, brace).replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((s) => s.trim().toLowerCase());
    if (!selectors.some((s) => s === "html" || s === "body" || s === ":root")) continue;
    const c = fromDecl(chunk.slice(brace + 1));
    if (c !== null) return c;
  }
  return null;
}

/** The page's <title>, else the stored title, else a plain name. */
export function appTitle(html: string, stored: string | null): string {
  const own = elementText(html.slice(0, DOC_MAX), "title") ?? "";
  const raw = own.replace(/\s+/g, " ").trim() || (stored ?? "").trim() || "aired page";
  return decodeEntities(raw);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** At most `max` characters (whole code points), cut at a word when it can be. */
export function clipName(s: string, max: number): string {
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  const cut = chars.slice(0, max).join("");
  const space = cut.lastIndexOf(" ");
  return (space >= Math.floor(max / 2) ? cut.slice(0, space) : cut).trim();
}

/** Longest name and short name in the manifest. */
export const NAME_MAX = 45;
export const SHORT_NAME_MAX = 12;
/** Longest data: icon a page may supply for itself. */
export const OWN_ICON_MAX_BYTES = 256 * 1024;

/**
 * A square PNG the page gives itself, inline (<link rel="apple-touch-icon"
 * or "icon" href="data:image/png;base64,…">), at least 192px: used as its
 * app icon. Remote icons are never fetched, and nothing but a real PNG is
 * ever served (the route checks the bytes).
 */
export function ownIconOf(html: string): Uint8Array | null {
  const ref = ownIconRef(html);
  if (ref === null) return null;
  try {
    const bytes = Uint8Array.from(atob(ref.b64), (c) => c.charCodeAt(0));
    return pngDims(bytes) !== null ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * The page's inline icon without decoding all of it (the viewer reads this
 * on every view): its base64, checked to be a square PNG of 192px or more
 * from its first bytes, and a short hash that changes with its bytes.
 */
export function ownIconRef(html: string): { b64: string; hash: string } | null {
  for (const tag of tagsIn(headOf(html), "link")) {
    const rel = (attr(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("icon") && !rel.includes("apple-touch-icon")) continue;
    const href = (attr(tag, "href") ?? "").trim();
    const prefix = "data:image/png;base64,";
    if (href.slice(0, prefix.length).toLowerCase() !== prefix) continue;
    const b64 = href.slice(prefix.length).replace(/\s+/g, "");
    if (b64.length > (OWN_ICON_MAX_BYTES * 4) / 3 + 8 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) continue;
    let head: Uint8Array;
    try {
      head = Uint8Array.from(atob(b64.slice(0, 32)), (c) => c.charCodeAt(0));
    } catch {
      continue;
    }
    const size = pngDims(head);
    if (size !== null && size.width === size.height && size.width >= 192) return { b64, hash: fnv1a(b64) };
  }
  return null;
}

/** FNV-1a, 32 bits, as 8 hex characters: enough to tell icon versions apart. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function pngDims(b: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 24 || sig.some((x, i) => b[i] !== x)) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/** Everything the manifest, icons and tags need from a page. */
export type AppLook = {
  name: string;
  shortName: string;
  /** The browser chrome and icon tile colour. */
  theme: string;
  /** The splash screen colour. */
  background: string;
  /** The letter on the icon, or null for aired's mark. */
  letter: string | null;
  /** A hash of the page's own PNG icon (ownIconRef), or null when it has none or may not use it (not Pro). */
  ownIcon: string | null;
  /** Why the page's title can't be the app's name (lib/app-brand.ts), or null. */
  flagged: string | null;
};

/** The app name a flagged page gets when its owner has no usable display name. */
export const NEUTRAL_NAME = "aired page";


/**
 * `pro`: the page may use its own icon. A flagged title (impersonationRisk)
 * gives a neutral name and the letter icon whatever the plan; callers swap
 * in the owner's name with ownerNamed.
 */
export function appLook(html: string, storedTitle: string | null, letterOf: (t: string) => string | null, opts: { pro?: boolean } = {}): AppLook {
  const title = appTitle(html, storedTitle);
  const background = backgroundOf(html);
  const theme = themeColorOf(html) ?? background ?? AIRED_THEME;
  // aired's own fallback name (a page with no title) isn't posing as anyone.
  const flagged = title === NEUTRAL_NAME ? null : impersonationRisk(title);
  const name = flagged === null ? title : NEUTRAL_NAME;
  // A flagged page doesn't keep its colours either: a brand's blue tile is half the disguise.
  return {
    name: clipName(name, NAME_MAX),
    shortName: clipName(name, SHORT_NAME_MAX),
    theme: flagged === null ? theme : AIRED_THEME,
    background: flagged === null ? background ?? theme : AIRED_BG,
    letter: letterOf(name),
    ownIcon: flagged === null && opts.pro === true ? ownIconRef(html)?.hash ?? null : null,
    flagged,
  };
}

/** A flagged page's app named after its owner, when the owner's name is itself safe to show. */
export function ownerNamed(look: AppLook, ownerName: string | null, letterOf: (t: string) => string | null): AppLook {
  if (look.flagged === null || ownerName === null) return look;
  const name = ownerName.replace(/\s+/g, " ").trim();
  if (name === "" || impersonationRisk(name) !== null) return look;
  return { ...look, name: clipName(name, NAME_MAX), shortName: clipName(name, SHORT_NAME_MAX), letter: letterOf(name) };
}

/**
 * Who published a page, as the install screen says it: a GitHub account's
 * public handle, else the account's display name, else nothing. Never a
 * login made from an email address, and never a name that itself poses as
 * a brand.
 */
export function publisherName(owner: { login: string; name: string | null; github: boolean } | null): string | null {
  if (owner === null) return null;
  if (owner.github && /^[A-Za-z0-9-]{1,39}$/.test(owner.login) && impersonationRisk(owner.login) === null) return `@${owner.login}`;
  const name = (owner.name ?? "").replace(/\s+/g, " ").trim();
  return name !== "" && name.length <= 80 && impersonationRisk(name) === null ? name : null;
}

/** Changes whenever the icon would: letter, colour, own icon. */
export function iconVersion(look: AppLook): string {
  return `${look.letter ?? "_"}${look.theme.slice(1)}${look.ownIcon !== null ? look.ownIcon : ""}`;
}

/** The web app manifest for one page. Scope and start_url never reach past /p/<id>. */
export function manifestFor(id: string, look: AppLook): Record<string, unknown> {
  const v = encodeURIComponent(iconVersion(look));
  const icon = (size: number, purpose: string) => ({
    src: `/p/${id}/icon-${size}${purpose === "maskable" ? "-maskable" : ""}.png?v=${v}`,
    sizes: `${size}x${size}`,
    type: "image/png",
    purpose,
  });
  return {
    id: shellPath(id),
    name: look.name,
    short_name: look.shortName,
    start_url: shellPath(id),
    scope: appPath(id),
    display: "standalone",
    theme_color: look.theme,
    background_color: look.background,
    icons: [icon(192, "any"), icon(512, "any"), icon(192, "maskable"), icon(512, "maskable")],
    prefer_related_applications: false,
  };
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The tags an installable page gets in its <head>: the manifest (CORS: the
 * page's origin is opaque, so no credentials go with it) and iOS's own
 * tags. A page's own theme-color and icons stay as they are and win.
 *
 * Chrome ignores a manifest on an opaque-origin document (checked in
 * Chrome: Page.getAppManifest fails there, while /p/<id>/app installs with
 * no errors), so installing goes through the shell. The tags still give an
 * iPhone "Add to Home Screen" from the page its name, icon and full screen
 * (but no offline copy: the worker is only registered from the shell).
 */
export function appHeadTags(origin: string, id: string, look: AppLook, html: string, opts: { pro?: boolean } = {}): string {
  const v = encodeURIComponent(iconVersion(look));
  const head = headOf(html);
  const tags = [`<link rel="manifest" href="${origin}${manifestPath(id)}" crossorigin="anonymous" />`];
  const metas = tagsIn(head, "meta");
  if (!metas.some((t) => (attr(t, "name") ?? "").trim().toLowerCase() === "theme-color")) tags.push(`<meta name="theme-color" content="${look.theme}" />`);
  // Full screen from the page itself only when its name and icon are ours
  // to vouch for: not a flagged title, and no icon of its own unless Pro
  // (iOS would use the page's apple-touch-icon over ours).
  const links = tagsIn(head, "link");
  const ownTouchIcon = links.some((t) => (attr(t, "rel") ?? "").toLowerCase().split(/\s+/).includes("apple-touch-icon"));
  if (look.flagged !== null || (ownTouchIcon && opts.pro !== true)) return `\n  <!-- aired app -->${tags.map((t) => `\n  ${t}`).join("")}\n`;
  tags.push(
    `<meta name="mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-status-bar-style" content="${look.theme === "#000000" || isDark(look.theme) ? "black-translucent" : "default"}" />`,
    `<meta name="apple-mobile-web-app-title" content="${escapeAttr(look.shortName)}" />`,
  );
  if (!ownTouchIcon) tags.push(`<link rel="apple-touch-icon" href="${origin}/p/${id}/icon-180.png?v=${v}" />`);
  return `\n  <!-- aired app -->${tags.map((t) => `\n  ${t}`).join("")}\n`;
}

function isDark(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

/** <meta name> values that make a page a home-screen app or name it, on iOS and Chrome. */
const APP_META = new Set(["apple-mobile-web-app-capable", "apple-mobile-web-app-title", "apple-mobile-web-app-status-bar-style", "mobile-web-app-capable", "application-name"]);
/** <link rel> values that give a page an app icon, splash screen or manifest. */
const APP_LINK = new Set(["apple-touch-icon", "apple-touch-icon-precomposed", "apple-touch-startup-image", "manifest"]);

/**
 * Takes the page author's own home-screen tags out of the page as served:
 * apple-mobile-web-app-capable and -title, mobile-web-app-capable,
 * application-name, apple-touch-icon (and -precomposed, startup images)
 * and manifest links. Otherwise iPhone "Add to Home Screen" from the page
 * itself makes a full-screen app with whatever name and icon the author
 * chose, past the brand check. aired adds its own, checked ones
 * (appHeadTags). One linear pass; everything else is left byte for byte.
 * A page script could still add such tags at run time: standaloneNotice
 * covers that.
 */
export function stripAuthorAppTags(html: string): string {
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
      const drop = name === "meta"
        ? APP_META.has((attr(tag, "name") ?? "").trim().toLowerCase())
        : (attr(tag, "rel") ?? "").toLowerCase().split(/\s+/).some((r) => APP_LINK.has(r));
      if (drop) cut.push([i, end + 1]);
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

/**
 * A short note when a page opens as a home-screen app (display-mode
 * standalone): "Hosted on aired · not an official app of any company ·
 * aired.sh/p/<id>", for four seconds, at the bottom. aired's own script,
 * before the page's, in a closed shadow root. For every page, since
 * a page script could still make itself installable at run time.
 */
export function standaloneNotice(origin: string, id: string): string {
  const where = JSON.stringify(`${origin.replace(/^https?:\/\//, "")}${appPath(id)}`).replace(/</g, "\\u003c");
  return `<script>(function(){try{var s=(window.matchMedia&&matchMedia('(display-mode: standalone)').matches)||navigator.standalone===true;if(!s)return;function show(){var h=document.createElement('div');h.setAttribute('style','all:initial;position:fixed;left:50%;bottom:calc(52px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:2147483647;pointer-events:none');var r=h.attachShadow?h.attachShadow({mode:'closed'}):h;var d=document.createElement('div');d.setAttribute('style','font:500 12px/1.35 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:#ededef;background:rgba(22,22,26,.92);padding:8px 12px;border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.25);text-align:center;max-width:86vw');d.textContent='Hosted on aired \\u00b7 not an official app of any company \\u00b7 '+${where};r.appendChild(d);document.documentElement.appendChild(h);setTimeout(function(){h.remove()},4000)}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',show);else show()}catch(e){}})();</script>`;
}

/** The headers that tell the service worker what it may keep of a page response. */
export type OfflineMark = "store" | "keep" | "drop";

/**
 * Whether this response of a page may be saved for offline: only when the
 * page can be installed, and the HTML names nobody (no "save as you", no
 * listed email, not the signed-in owner). A personal view of an
 * installable page keeps the last saved copy; anything else drops it.
 */
export function offlineMark(input: { refusal: InstallRefusal | null; embed: boolean; personal: boolean }): OfflineMark {
  if (input.refusal !== null || input.embed) return "drop";
  return input.personal ? "keep" : "store";
}

export function applyOfflineHeaders(headers: Headers, mark: OfflineMark, expiresAt: string | null): void {
  if (mark === "drop") return;
  headers.set("X-Aired-Offline", mark === "store" ? "1" : "keep");
  if (expiresAt !== null) {
    const ms = Date.parse(expiresAt);
    if (Number.isFinite(ms)) headers.set("X-Aired-Expires", String(ms));
  }
}

// ─── The badge's "Install app" link ───

/**
 * A small "Install app" link for the badge's hover row, shown only where
 * installing works (iOS Safari, Chromium browsers) and not inside the app
 * itself. It opens the app shell, which offers the browser's own prompt.
 */
export function installHint(origin: string, id: string): string {
  return `<a href="${origin}${shellPath(id)}" target="_blank" rel="noopener" class="__aired-app" hidden>Install app</a><script>(function(){try{var a=document.currentScript.previousElementSibling;var ua=navigator.userAgent;var standalone=(window.matchMedia&&matchMedia('(display-mode: standalone)').matches)||navigator.standalone===true;var ios=/iPhone|iPad|iPod/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1);var chromium=/Chrome\\/|CriOS|Edg\\//.test(ua)&&!/Firefox|FxiOS/.test(ua);if(!standalone&&(ios||chromium)){a.hidden=false;var s=a.previousElementSibling;if(s&&s.classList.contains('__aired-sep-app'))s.hidden=false}}catch(e){}})();</script>`;
}

// ─── The app shell ───

/**
 * The shell at /p/<id>/app: aired's own markup, the escaped title and
 * nothing of the page. Installed (display-mode standalone), it registers the
 * worker and opens the page at once. In a browser tab it says how to
 * install: the browser's own prompt where there is one, the Share-sheet
 * steps on iOS, and a link to the page.
 */
export function shellHtml(opts: { id: string; look: AppLook; nonce: string; origin: string; publisher: string | null }): string {
  const { id, look, nonce, origin } = opts;
  const pageHref = `${origin}${appPath(id)}`;
  const pageText = pageHref.replace(/^https?:\/\//, "");
  const v = encodeURIComponent(iconVersion(look));
  const dark = isDark(look.background);
  const fg = dark ? "#ededef" : "#0a0a0b";
  const muted = dark ? "rgba(237,237,239,.64)" : "rgba(10,10,11,.62)";
  const cfg = JSON.stringify({ page: appPath(id), sw: swPath(id), scope: appPath(id) }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="robots" content="noindex" />
<title>${escapeHtml(look.name)}</title>
<link rel="manifest" href="${manifestPath(id)}" />
<link rel="icon" href="/p/${id}/icon-192.png?v=${v}" />
<link rel="apple-touch-icon" href="/p/${id}/icon-180.png?v=${v}" />
<link rel="canonical" href="${origin}${appPath(id)}" />
<meta name="theme-color" content="${look.theme}" />
<meta name="mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="${dark ? "black-translucent" : "default"}" />
<meta name="apple-mobile-web-app-title" content="${escapeAttr(look.shortName)}" />
<style nonce="${nonce}">
  *{box-sizing:border-box;margin:0}
  html,body{height:100%}
  body{display:flex;align-items:center;justify-content:center;padding:24px;background:${look.background};color:${fg};font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;-webkit-font-smoothing:antialiased}
  main{max-width:340px;width:100%;text-align:center}
  img{width:88px;height:88px;border-radius:20px;display:block;margin:0 auto 18px;box-shadow:0 0 0 1px ${dark ? "rgba(255,255,255,.22)" : "rgba(10,10,11,.14)"}}
  h1{font-size:20px;font-weight:600;line-height:1.3;margin-bottom:6px;overflow-wrap:anywhere}
  p{color:${muted};font-size:14px;margin-bottom:18px}
  button,a.open{display:block;width:100%;padding:12px;border-radius:10px;font:600 15px/1.2 inherit;cursor:pointer;text-decoration:none;border:0}
  button{background:${fg};color:${look.background};margin-bottom:10px}
  a.open{color:${fg};border:1px solid ${dark ? "rgba(255,255,255,.18)" : "rgba(10,10,11,.16)"}}
  button:focus-visible,a.open:focus-visible{outline:2px solid #7c6aef;outline-offset:2px}
  [hidden]{display:none!important}
  .steps{text-align:left;font-size:14px;color:${fg};margin:0 0 18px;padding-left:20px}
  .steps li{margin:4px 0}
  .who{margin-top:22px;padding-top:14px;border-top:1px solid ${dark ? "rgba(255,255,255,.14)" : "rgba(10,10,11,.12)"}}
  .who p{font-size:12.5px;margin:0 0 4px;color:${muted}}
  .who b{color:${fg};font-weight:600}
  .who a{color:${fg};overflow-wrap:anywhere}
</style>
</head>
<body>
<main>
  <img src="/p/${id}/icon-192.png?v=${v}" alt="" width="88" height="88" />
  <h1>${escapeHtml(look.name)}</h1>
  <p id="lead">Opening…</p>
  <div id="install" hidden>
    <button id="go" type="button" hidden>Install app</button>
    <ol class="steps" id="ios" hidden><li>Tap <b>Share</b> in Safari's toolbar.</li><li>Choose <b>Add to Home Screen</b>.</li></ol>
    <a class="open" href="${appPath(id)}">Open the page</a>
  </div>
  <div class="who">
    <p>Published by <b>${escapeHtml(opts.publisher ?? "an aired account")}</b></p>
    <p>Hosted on aired. This is not an official app of any company.</p>
    <p><a href="${escapeAttr(pageHref)}">${escapeHtml(pageText)}</a></p>
  </div>
</main>
<script nonce="${nonce}">
(function(){
  var C = ${cfg};
  var standalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
  function open(){ location.replace(C.page); }
  var sw = 'serviceWorker' in navigator ? navigator.serviceWorker : null;
  // The worker is registered only by the installed app (or right after an
  // install), never by a visit in a browser tab, so a page can't make its
  // visitors store copies they never asked for. A worker already there is
  // re-checked, so one for a page that can't be installed any more goes.
  function register(){
    if (!sw) return Promise.resolve();
    return sw.register(C.sw, { scope: C.scope }).then(function(reg){
      reg.update().catch(function(){});
      // Wait (briefly) for the worker, so the page's first load is saved.
      return Promise.race([sw.ready, new Promise(function(r){ setTimeout(r, 2500); })]);
    }).catch(function(){});
  }
  if (standalone) { register().then(open, open); return; }
  if (sw) sw.getRegistration(C.scope).then(function(r){ if (r) r.update().catch(function(){}); }).catch(function(){});
  var lead = document.getElementById('lead');
  var ua = navigator.userAgent;
  var ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  lead.textContent = ios ? 'Add it to your Home Screen to open it like an app, even offline.' : 'Install it to open it like an app, even offline.';
  document.getElementById('install').hidden = false;
  if (ios) document.getElementById('ios').hidden = false;
  var prompt = null, go = document.getElementById('go');
  addEventListener('beforeinstallprompt', function(e){ e.preventDefault(); prompt = e; go.hidden = false; });
  addEventListener('appinstalled', function(){ register(); go.hidden = true; lead.textContent = 'Installed. Open it from your apps.'; });
  go.addEventListener('click', function(){ if (!prompt) return; prompt.prompt(); prompt.userChoice.finally(function(){ prompt = null; go.hidden = true; }); });
  if (!ios) setTimeout(function(){ if (!prompt) lead.textContent = 'Use your browser\\u2019s Install app or Add to Home Screen option to open it like an app, even offline.'; }, 1500);
})();
</script>
</body>
</html>`;
}

/** The shell's CSP: its own nonce'd script and style, same-origin images, manifest and worker. */
export function shellCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

// ─── The service worker ───

/** Caps on what one page's worker keeps: the page, and the scripts and styles it links. */
export const OFFLINE_LIMITS = {
  /** Largest page HTML kept. */
  pageBytes: 5 * 1024 * 1024,
  /** At most this many linked scripts and stylesheets. */
  assets: 16,
  /** Largest single script or stylesheet. */
  assetBytes: 2 * 1024 * 1024,
  /** All of them together. */
  assetTotalBytes: 8 * 1024 * 1024,
} as const;

export const OFFLINE_NOTE = "Offline: showing the last saved version";

/**
 * The worker for one page. Offline it serves the last saved copy with the
 * page's own headers (the CSP sandbox stays) and the note; scripts and
 * stylesheets the page links over http(s) are inlined from the cache, since
 * the sandboxed page's own requests never come through the worker.
 */
export function swScript(id: string, version: string): string {
  const C = JSON.stringify({
    id, page: appPath(id), shell: shellPath(id), cache: cacheName(id), version, note: OFFLINE_NOTE, limits: OFFLINE_LIMITS,
  }).replace(/</g, "\\u003c");
  return `// aired: the offline copy of ${appPath(id)} (lib/app-install.ts). Only this page, only navigations.
"use strict";
const C = ${C};
const PAGE_KEY = new URL(C.page, self.location.origin).href;
const SHELL_KEY = new URL(C.shell, self.location.origin).href;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    // The shell isn't a view of the page, so it's saved now; the page is
    // saved the first time it opens through this worker.
    try {
      const res = await fetch(SHELL_KEY, { credentials: "omit", cache: "no-store", redirect: "manual" });
      if (res.ok && res.headers.get("X-Aired-Offline") === "1") await (await caches.open(C.cache)).put(SHELL_KEY, res);
    } catch (_) {}
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // No navigation preload: the worker ignores most navigations in its
    // scope (downloads, other pages whose id starts with this one), and an
    // unused preload makes the browser fetch them twice.
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.disable(); } catch (_) {} }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.mode !== "navigate") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === C.page) event.respondWith(serve(event, PAGE_KEY, true));
  else if (url.pathname === C.shell) event.respondWith(serve(event, SHELL_KEY, false));
  // Anything else (other pages, downloads, the API) is not ours.
});

async function serve(event, key, isPage) {
  let res;
  try {
    res = await fetch(event.request);
  } catch (_) {
    return offline(key, isPage);
  }
  if (res.status === 404 || res.status === 410) {
    // Deleted, expired or out of views: forget it all.
    event.waitUntil(forget());
    return res;
  }
  // An error answer (a 5xx, a gate that's down) is shown as it is: only a
  // request that never reached the network falls back to the saved copy.
  if (res.type === "basic" && res.ok) {
    const mark = res.headers.get("X-Aired-Offline");
    if (mark === "1") event.waitUntil(store(key, res.clone(), isPage).catch(() => {}));
    else if (mark !== "keep") event.waitUntil(drop());
  } else if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) {
    // Sent somewhere else (a gate, a sign-in) or refused: not the saved page any more.
    event.waitUntil(drop());
  }
  return res;
}

async function forget() {
  await caches.delete(C.cache);
  await self.registration.unregister();
}

async function drop() {
  const cache = await caches.open(C.cache);
  for (const req of await cache.keys()) await cache.delete(req);
}

function linkedAssets(html) {
  const out = [];
  const tags = html.match(/<script\\b[^>]*\\bsrc\\s*=[^>]*>|<link\\b[^>]*>/gi) || [];
  for (const tag of tags) {
    if (/\\bintegrity\\s*=/i.test(tag)) continue;
    let href;
    if (/^<script/i.test(tag)) {
      if (/\\btype\\s*=\\s*["']?module/i.test(tag)) continue;
      href = attr(tag, "src");
    } else {
      if (!/\\brel\\s*=\\s*["']?stylesheet/i.test(tag)) continue;
      href = attr(tag, "href");
    }
    if (!href) continue;
    let u;
    try { u = new URL(href.replace(/&amp;/g, "&"), PAGE_KEY); } catch (_) { continue; }
    if (u.protocol !== "https:" && u.protocol !== "http:") continue;
    if (u.origin === self.location.origin) continue;
    if (!out.includes(u.href)) out.push(u.href);
    if (out.length >= C.limits.assets) break;
  }
  return out;
}

function attr(tag, name) {
  const m = tag.match(new RegExp("\\\\s" + name + "\\\\s*=\\\\s*(?:\\"([^\\"]*)\\"|'([^']*)'|([^\\\\s\\"'>]+))", "i"));
  return m ? (m[1] || m[2] || m[3]) : undefined;
}

// Reads a body in chunks and gives up (cancelling the rest) as soon as it
// passes the cap, so a body with no declared size can't be buffered whole.
// The cancel isn't awaited: on a clone it only settles once the page's own
// copy of the body is done too.
async function readCapped(res, max) {
  const len = Number(res.headers.get("Content-Length") || "0");
  if (len > max) { if (res.body) res.body.cancel().catch(() => {}); return null; }
  if (!res.body) return new ArrayBuffer(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out.buffer;
}

async function store(key, res, isPage) {
  const body = await readCapped(res, C.limits.pageBytes);
  if (body === null) return;
  const headers = new Headers(res.headers);
  // Never keep a copy that would open outside its sandbox.
  if (isPage && !/sandbox/i.test(headers.get("Content-Security-Policy") || "")) return;
  headers.set("X-Aired-Saved-At", String(Date.now()));
  const cache = await caches.open(C.cache);
  await cache.put(key, new Response(body, { status: 200, headers }));
  if (!isPage) return;
  // The scripts and stylesheets it links, new ones only, within the caps;
  // ones it no longer links go.
  const html = new TextDecoder().decode(body);
  const wanted = linkedAssets(html);
  for (const req of await cache.keys()) {
    if (req.url !== PAGE_KEY && req.url !== SHELL_KEY && !wanted.includes(req.url)) await cache.delete(req);
  }
  let total = 0;
  for (const u of wanted) {
    const have = await cache.match(u);
    if (have) { total += Number(have.headers.get("X-Aired-Bytes") || "0"); continue; }
    if (total >= C.limits.assetTotalBytes) break;
    try {
      const r = await fetch(u, { mode: "cors", credentials: "omit", redirect: "follow" });
      if (!r.ok) continue;
      const buf = await readCapped(r, Math.min(C.limits.assetBytes, C.limits.assetTotalBytes - total));
      if (buf === null) continue;
      total += buf.byteLength;
      await cache.put(u, new Response(buf, { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Aired-Bytes": String(buf.byteLength) } }));
    } catch (_) {}
  }
}

async function offline(key, isPage) {
  const cache = await caches.open(C.cache);
  const saved = await cache.match(key);
  const expires = saved ? Number(saved.headers.get("X-Aired-Expires") || "0") : 0;
  if (saved && expires > 0 && Date.now() >= expires) {
    await forget();
    return note("This page has expired.");
  }
  if (!saved) return note(isPage ? "You're offline, and this page hasn't been saved on this device yet." : "You're offline.");
  if (!isPage) return saved;
  let html = await saved.text();
  // Inline the saved scripts and stylesheets in place of their tags.
  const parts = [];
  const re = /<script\\b[^>]*\\bsrc\\s*=[^>]*>\\s*<\\/script>|<link\\b[^>]*>/gi;
  let last = 0, m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const isScript = /^<script/i.test(tag);
    const href = isScript ? attr(tag, "src") : (/\\brel\\s*=\\s*["']?stylesheet/i.test(tag) ? attr(tag, "href") : undefined);
    if (!href || /\\bintegrity\\s*=/i.test(tag) || (isScript && /\\btype\\s*=\\s*["']?module/i.test(tag))) continue;
    let u;
    try { u = new URL(href.replace(/&amp;/g, "&"), PAGE_KEY).href; } catch (_) { continue; }
    const hit = await cache.match(u);
    if (!hit) continue;
    const text = await hit.text();
    parts.push(html.slice(last, m.index));
    parts.push(isScript ? "<script>" + text.replace(/<\\/script/gi, "<\\\\/script") + "\\n</script>" : "<style>" + text.replace(/<\\/style/gi, "<\\\\/style") + "</style>");
    last = m.index + tag.length;
  }
  parts.push(html.slice(last));
  html = parts.join("");
  const banner = '<div id="__aired-offline" role="status" style="all:initial;position:fixed;top:calc(10px + env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:2147483647;padding:7px 12px;border-radius:999px;background:rgba(22,22,26,.92);color:#ededef;font:500 12px/1.2 -apple-system,BlinkMacSystemFont,\\'Segoe UI\\',system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.25);white-space:nowrap;cursor:pointer" onclick="this.remove()">' + C.note + '</div>';
  html = /<\\/body>/i.test(html) ? html.replace(/<\\/body>/i, banner + "</body>") : html + banner;
  const headers = new Headers(saved.headers);
  headers.delete("Content-Length");
  headers.set("Cache-Control", "no-store");
  return new Response(html, { status: 200, headers });
}

function note(text) {
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title>' +
    '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0b;color:#ededef;font:15px/1.5 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;text-align:center;padding:24px">' +
    '<p>' + text + '</p></body>';
  return new Response(html, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Cache-Control": "no-store" } });
}
`;
}

/**
 * The worker for a page that can't be installed (any more): it deletes the
 * page's saved copy and unregisters itself. Served at /p/<id>/sw.js so the
 * browser's update check cleans up after a page that was gated, switched
 * off or deleted, even if it's never opened again.
 */
export function swRemover(id: string): string {
  const cache = JSON.stringify(cacheName(id));
  return `// aired: ${appPath(id)} can't be installed now, so its saved copy goes (lib/app-install.ts).
"use strict";
self.addEventListener("install", (event) => { event.waitUntil(self.skipWaiting()); });
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await caches.delete(${cache});
    await self.registration.unregister();
  })());
});
`;
}
