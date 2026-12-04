/**
 * Live components: a design system's React components, in the shape Claude's
 * design-system artifacts use, that run in previews and on real pages.
 *
 * A system with live components has a components bundle: ONE classic script
 * (bundle.js) that assigns `window.<Namespace> = {Button, …}` and reads
 * `window.React` / `window.ReactDOM` (React 18), an optional bundle.css and
 * an optional index.d.ts (types as docs: a component's props are read from
 * `<Comp>Props`). Each component has a preview.html (a small full document
 * that renders it), a README (usage notes; its first sentence is the
 * summary), a group, a height and a subtitle. The snippet components
 * (lib/design-system.ts, kind "snippet") stay as they are.
 *
 * This module is pure: it checks what's sent, writes the files Claude's
 * format expects (the `@dsCard` marker, the `@ds-bundle` header), reads props
 * out of index.d.ts, builds the usage snippets, wraps a preview.html in the
 * document aired serves (lib/design-components-store.ts keeps the files,
 * routes/design-components.ts serves them), and holds the small loader that
 * lets a published page mount components by name.
 *
 * Safety. Every file here is the account holder's code. It never runs on an
 * aired origin with that origin's rights:
 * - a preview runs only in a frame with sandbox="allow-scripts" (never
 *   allow-same-origin), under a CSP that also sandboxes it when opened on its
 *   own, loads scripts only from aired's vendor and this system's paths (and
 *   its own inline scripts, by nonce), and can't connect anywhere, frame
 *   anything or post a form;
 * - a published page runs the bundle inside the page's own sandbox
 *   (middleware/security.ts PAGE_CSP), like any script the page has;
 * - files are served with a fixed Content-Type and nosniff.
 * Names are ASCII identifiers (safe as paths, CSS-free, and never a property
 * every object has); group and subtitle are plain text, escaped wherever
 * they're drawn; READMEs go through the Markdown renderer with raw HTML off.
 * Every scan of outside text is linear (indexOf loops, regexes over short,
 * bounded strings).
 *
 * Imports only lib/design-system.ts (pure), so tests load it directly.
 */

import { pickTheme, systemFontsHrefs, tokensCss, type SystemTokens } from "./design-system.ts";

export const LIVE_LIMITS = {
  components: 200,
  jsBytes: 6 * 1024 * 1024,
  cssBytes: 2 * 1024 * 1024,
  dtsBytes: 1.5 * 1024 * 1024,
  previewBytes: 256 * 1024,
  readmeBytes: 64 * 1024,
  groupMax: 40,
  subtitleMax: 200,
  heightMin: 40,
  heightMax: 4000,
  defaultHeight: 120,
  /** Props listed per component; a member's type and doc are cut to these. */
  propsMax: 60,
  propTypeMax: 200,
  propDocMax: 300,
} as const;

/** The React aired serves to previews and pages (apps/web/vendor/react/18.3.1, from the npm packages). */
export const REACT_VERSION = "18.3.1";
export const REACT_BASE = `/vendor/react/${REACT_VERSION}`;
export const REACT_FILES = ["react.production.min.js", "react-dom.production.min.js"] as const;

/** The custom element a page writes to mount a component by name. */
export const ELEMENT_NAME = "aired-component";

// --- Names ---------------------------------------------------------------------------

const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Names a component or namespace can't have: properties every object has, aired's own globals, and folder names Claude's layout keeps. */
const RESERVED = new Set([
  "constructor", "prototype", "__proto__", "hasownproperty", "tostring", "valueof", "isprototypeof", "tolocalestring", "propertyisenumerable",
  "__definegetter__", "__definesetter__", "__lookupgetter__", "__lookupsetter__",
  // components/lib and components/src are Claude's runtime and source folders; bundle and render are words in the API's paths.
  "lib", "src", "bundle", "render",
]);
const RESERVED_NAMESPACES = new Set([
  ...RESERVED,
  "react", "reactdom", "window", "document", "self", "globalthis", "top", "parent", "frames", "location", "navigator", "airedcomponents",
  "object", "function", "array", "string", "number", "boolean", "symbol", "json", "math", "promise", "error", "customelements", "undefined", "null", "nan", "infinity",
]);

/** A component's name: an ASCII JS identifier (its folder name in Claude's layout), not a reserved word. */
export function componentName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  return IDENT.test(s) && !RESERVED.has(s.toLowerCase()) ? s : null;
}

/** A bundle's namespace: `window.<Namespace>`. An ASCII identifier that isn't a global the page or aired needs. */
export function namespaceName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  return IDENT.test(s) && !RESERVED_NAMESPACES.has(s.toLowerCase()) ? s : null;
}

// --- Bundle ----------------------------------------------------------------------------

const enc = new TextEncoder();
const byteLength = (s: string): number => enc.encode(s).length;

/** The `/* @ds-bundle: {...} *\/` header Claude's bundle.js may open with: the namespace and the component order. */
export type BundleHeader = { namespace: string | null; components: string[] };

/** Line 1 of a bundle.js read as its header, or null when it has none (or one that isn't readable). */
export function readBundleHeader(js: string): BundleHeader | null {
  const nl = js.indexOf("\n");
  const line = (nl === -1 ? js : js.slice(0, nl)).trim();
  if (line.length > 64 * 1024 || !line.startsWith("/*") || !line.endsWith("*/")) return null;
  const inner = line.slice(2, -2).trim();
  if (!inner.startsWith("@ds-bundle:")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(inner.slice("@ds-bundle:".length).trim());
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const names: string[] = [];
  if (Array.isArray(r.components)) {
    for (const c of r.components.slice(0, LIVE_LIMITS.components)) {
      const n = componentName(typeof c === "string" ? c : typeof c === "object" && c !== null ? (c as Record<string, unknown>).name : null);
      if (n !== null && !names.includes(n)) names.push(n);
    }
  }
  return { namespace: namespaceName(r.namespace), components: names };
}

/** bundle.js without its header line (aired writes a fresh one on export). */
export function stripBundleHeader(js: string): string {
  if (readBundleHeader(js) === null) return js;
  const nl = js.indexOf("\n");
  return nl === -1 ? "" : js.slice(nl + 1);
}

/** The header line aired writes on export: built from checked identifiers only, so nothing in it can end the comment. */
export function bundleHeader(namespace: string, components: string[]): string {
  return `/* @ds-bundle: ${JSON.stringify({ format: 4, namespace, components: components.map((name) => ({ name })) })} */`;
}

export type BundleInput = { namespace?: unknown; js?: unknown; css?: unknown; dts?: unknown };
/** A checked bundle change: a field left out stays as it is; null removes that file. */
export type BundleChange = { namespace: string | null; js: string | null | undefined; css: string | null | undefined; dts: string | null | undefined; headerNames: string[]; warnings: string[] };
export type BundleResult = { ok: true; change: BundleChange } | { ok: false; error: string; field: string };

/** Finds `needle` (lowercase ASCII) in text, ignoring ASCII case, without copying the text: indexOf on each case of its first letter. */
function hasCaseless(text: string, needle: string): boolean {
  const first = [needle[0]!, needle[0]!.toUpperCase()];
  for (const f of first) {
    for (let i = text.indexOf(f); i !== -1; i = text.indexOf(f, i + 1)) {
      if (text.length - i < needle.length) break;
      if (text.slice(i, i + needle.length).toLowerCase() === needle) return true;
    }
  }
  return false;
}

/**
 * A bundle as sent ({namespace, js, css, dts}). bundle.js must be one classic
 * script with no literal `</script` or `<!--` (pages that inline it would end
 * or escape their <script>), bundle.css no `</style`, and each within its cap.
 * A namespace sent wins over the header's.
 */
export function checkBundle(input: BundleInput, current: { namespace: string | null } = { namespace: null }): BundleResult {
  const bad = (field: string, error: string): BundleResult => ({ ok: false, error, field });
  const warnings: string[] = [];
  const text = (v: unknown, field: string, max: number): string | null | undefined | BundleResult => {
    if (v === undefined) return undefined;
    if (v === null || v === "") return null;
    if (typeof v !== "string") return bad(field, `${field} must be the file's text, or null to remove it.`);
    if (v.includes("\u0000")) return bad(field, `${field} has a NUL character; send the file as text.`);
    if (byteLength(v) > max) return bad(field, `${field} is over ${max >= 1024 * 1024 ? `${max / 1024 / 1024} MB` : `${max / 1024} KB`}.`);
    return v.replace(/^\ufeff/, "");
  };
  const js = text(input.js, "js", LIVE_LIMITS.jsBytes);
  if (typeof js === "object" && js !== null) return js;
  const css = text(input.css, "css", LIVE_LIMITS.cssBytes);
  if (typeof css === "object" && css !== null) return css;
  const dts = text(input.dts, "dts", LIVE_LIMITS.dtsBytes);
  if (typeof dts === "object" && dts !== null) return dts;

  let header: BundleHeader | null = null;
  let body: string | null | undefined = js as string | null | undefined;
  if (typeof body === "string") {
    header = readBundleHeader(body);
    body = stripBundleHeader(body);
    if (hasCaseless(body, "</script")) return bad("js", "bundle.js has a literal </script: pages that inline it would end their <script> there. Write it as <\\/script.");
    if (body.includes("<!--")) return bad("js", "bundle.js has a literal <!--: pages that inline it would break. Write it as \\x3C!--.");
    if (/^\s*(import|export)\s/m.test(body.slice(0, 4096))) warnings.push("bundle.js looks like an ES module (import/export). It must be one classic script that assigns window.<Namespace>.");
  }
  if (typeof css === "string" && hasCaseless(css, "</style")) return bad("css", "bundle.css has a literal </style: pages that inline it would end their <style> there.");

  let namespace: string | null = null;
  if (input.namespace !== undefined && input.namespace !== null && input.namespace !== "") {
    namespace = namespaceName(input.namespace);
    if (namespace === null) return bad("namespace", "namespace is a JavaScript name like Acme or AcmeUI (letters, digits and _), and not React, window or another global.");
  } else namespace = header?.namespace ?? current.namespace;
  if (namespace === null && body !== null && body !== undefined) return bad("namespace", "Send namespace: the name bundle.js assigns, as in window.Acme = {Button, …}.");
  if (typeof body === "string" && namespace !== null && !body.includes(namespace)) warnings.push(`bundle.js never mentions ${namespace}; it must assign window.${namespace} = {…}.`);
  return { ok: true, change: { namespace, js: body, css: css as string | null | undefined, dts: dts as string | null | undefined, headerNames: header?.components ?? [], warnings } };
}

// --- Components ------------------------------------------------------------------------

/** What line 1 of a preview.html says: `<!-- @dsCard group="Actions" height=88 subtitle="…" -->`. */
export type CardMarker = { group?: string; height?: number; subtitle?: string; width?: number; floor?: boolean; isStatic?: boolean; page?: boolean };

/** Line 1 of a preview.html read as its card marker, or null. The line is short and capped; one non-backtracking pass over its words. */
export function readCardMarker(doc: string): CardMarker | null {
  const nl = doc.indexOf("\n");
  const line = (nl === -1 ? doc : doc.slice(0, nl)).trim();
  if (line.length > 2000 || !line.startsWith("<!--") || !line.endsWith("-->")) return null;
  const inner = line.slice(4, -3).trim();
  if (!inner.startsWith("@dsCard")) return null;
  const out: CardMarker = {};
  for (const m of inner.slice(7).matchAll(/([A-Za-z]{1,20})(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) {
    const key = m[1]!.toLowerCase();
    const value = m[2] ?? m[3] ?? m[4];
    if (key === "group" && value !== undefined) out.group = value;
    else if (key === "subtitle" && value !== undefined) out.subtitle = value;
    else if (key === "height" && value !== undefined && /^\d{1,5}$/.test(value)) out.height = Number(value);
    else if (key === "width" && value !== undefined && /^\d{1,5}$/.test(value)) out.width = Number(value);
    else if (key === "floor") out.floor = true;
    else if (key === "static") out.isStatic = true;
    else if (key === "page") out.page = true;
  }
  return out;
}

/** A preview.html without its marker line (aired writes a fresh one from the component's group, height and subtitle). */
export function stripCardMarker(doc: string): string {
  if (readCardMarker(doc) === null) return doc;
  const nl = doc.indexOf("\n");
  return nl === -1 ? "" : doc.slice(nl + 1);
}

/** Text safe inside the marker's double-quoted values and an HTML comment: no quotes, angle brackets or dashes that could end it. */
const markerText = (s: string): string => s.replace(/["<>\r\n]/g, "").replace(/-{2,}/g, "-").slice(0, LIVE_LIMITS.subtitleMax);

/** The marker line aired writes on export. */
export function cardMarker(c: { group: string; height: number; subtitle: string }): string {
  const parts = ["@dsCard"];
  if (c.group !== "") parts.push(`group="${markerText(c.group)}"`);
  parts.push(`height=${c.height}`);
  if (c.subtitle !== "") parts.push(`subtitle="${markerText(c.subtitle)}"`);
  return `<!-- ${parts.join(" ")} -->`;
}

/** Elements a preview may not use (Claude's make.ts refuses them too): each embeds another document or hides content. */
const FORBIDDEN_TAGS = ["iframe", "frame", "frameset", "object", "embed", "portal", "noscript", "applet", "base"];

/** The first forbidden element a document opens, or null. One indexOf pass per name over a lowercased copy (≤256 KB). */
export function forbiddenTag(doc: string): string | null {
  const lower = doc.toLowerCase();
  for (const name of FORBIDDEN_TAGS) {
    const open = `<${name}`;
    for (let i = lower.indexOf(open); i !== -1; i = lower.indexOf(open, i + 1)) {
      const next = lower[i + open.length];
      if (next === undefined || next === ">" || next === "/" || next === " " || next === "\n" || next === "\t" || next === "\r" || next === "\f") return name;
    }
  }
  // A <meta http-equiv> could refresh the frame elsewhere or set its own policy.
  for (let i = lower.indexOf("<meta"); i !== -1; i = lower.indexOf("<meta", i + 1)) {
    const near = lower.slice(i, i + 400);
    const end = near.indexOf(">");
    if ((end === -1 ? near : near.slice(0, end)).includes("http-equiv")) return "meta http-equiv";
  }
  return null;
}

export type ComponentInput = { group?: unknown; height?: unknown; subtitle?: unknown; preview_html?: unknown; readme?: unknown };
/** A checked component change; a field left out stays as it is. */
export type ComponentChange = { group?: string; height?: number; subtitle?: string; preview?: string | null; readme?: string | null };
export type ComponentResult = { ok: true; change: ComponentChange } | { ok: false; error: string; field: string };

/** Plain one-line text: control, bidi and zero-width characters go; capped. */
const oneLine = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "").replace(/\s{2,}/g, " ").trim().slice(0, max) : "";

/**
 * A live component as sent. A preview.html's marker line fills group, height
 * and subtitle when they aren't sent; the line itself isn't kept. The
 * preview may not use iframe, frame, object, embed, portal, noscript, base
 * or <meta http-equiv>, and is at most 256 KB; a README at most 64 KB.
 */
export function checkComponent(input: ComponentInput): ComponentResult {
  const bad = (field: string, error: string): ComponentResult => ({ ok: false, error, field });
  const out: ComponentChange = {};
  let marker: CardMarker | null = null;
  if (input.preview_html !== undefined) {
    if (input.preview_html === null || input.preview_html === "") out.preview = null;
    else {
      if (typeof input.preview_html !== "string") return bad("preview_html", "preview_html must be the preview's HTML document as text.");
      const doc = input.preview_html.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
      if (doc.includes("\u0000")) return bad("preview_html", "preview_html has a NUL character.");
      if (byteLength(doc) > LIVE_LIMITS.previewBytes) return bad("preview_html", `preview.html is over ${LIVE_LIMITS.previewBytes / 1024} KB.`);
      const tag = forbiddenTag(doc);
      if (tag !== null) return bad("preview_html", `preview.html can't use <${tag}>: a preview renders one component in its own frame (no iframe, frame, object, embed, portal, noscript, base or meta http-equiv).`);
      marker = readCardMarker(doc);
      out.preview = stripCardMarker(doc);
    }
  }
  if (input.readme !== undefined) {
    if (input.readme === null || input.readme === "") out.readme = null;
    else {
      if (typeof input.readme !== "string") return bad("readme", "readme must be Markdown text.");
      const text = input.readme.replace(/\r\n?/g, "\n").replace(/[\u0000\u202a-\u202e\u2066-\u2069]/g, "");
      if (byteLength(text) > LIVE_LIMITS.readmeBytes) return bad("readme", `The README is over ${LIVE_LIMITS.readmeBytes / 1024} KB.`);
      out.readme = text;
    }
  }
  if (input.group !== undefined) out.group = oneLine(input.group, LIVE_LIMITS.groupMax);
  else if (marker?.group !== undefined) out.group = oneLine(marker.group, LIVE_LIMITS.groupMax);
  if (input.subtitle !== undefined) out.subtitle = oneLine(input.subtitle, LIVE_LIMITS.subtitleMax);
  else if (marker?.subtitle !== undefined) out.subtitle = oneLine(marker.subtitle, LIVE_LIMITS.subtitleMax);
  const h = input.height !== undefined ? input.height : marker?.height;
  if (h !== undefined && h !== null) {
    const n = typeof h === "number" ? h : typeof h === "string" && /^\d{1,5}(px)?$/.test(h.trim()) ? Number.parseInt(h, 10) : Number.NaN;
    if (!Number.isFinite(n) || n < LIVE_LIMITS.heightMin || n > LIVE_LIMITS.heightMax) {
      if (input.height !== undefined) return bad("height", `height is ${LIVE_LIMITS.heightMin} to ${LIVE_LIMITS.heightMax} px.`);
    } else out.height = Math.round(n);
  }
  return { ok: true, change: out };
}

// --- README summary ----------------------------------------------------------------------

/**
 * A README's first sentence, as plain text (Claude's manifest `summary`): a
 * leading `# <Name>` heading is skipped, then the first paragraph's text up to
 * its first full stop, without Markdown marks. At most 200 characters.
 */
export function readmeSummary(readme: string | null, name = ""): string {
  if (readme === null) return "";
  const lines = readme.slice(0, 8192).split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === "") i++;
  if (i < lines.length && /^#{1,6}\s/.test(lines[i]!.trim())) {
    const heading = lines[i]!.trim().replace(/^#{1,6}\s+/, "").trim();
    if (name === "" || heading.toLowerCase() === name.toLowerCase() || /^#\s/.test(lines[i]!.trim())) i++;
  }
  const para: string[] = [];
  for (; i < lines.length; i++) {
    const l = lines[i]!.trim();
    if (l === "") { if (para.length > 0) break; continue; }
    if (para.length === 0 && (/^#{1,6}\s/.test(l) || l.startsWith("```") || l.startsWith("|") || l.startsWith("<"))) continue;
    para.push(l.replace(/^([-*+>]|\d+\.)\s+/, ""));
    if (para.join(" ").length > 600) break;
  }
  const text = para
    .join(" ")
    .replace(/!\[[^\]]{0,200}\]\([^)]{0,500}\)/g, "")
    .replace(/\[([^\]]{0,200})\]\([^)]{0,500}\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const stop = /[.!?](\s|$)/.exec(text);
  const first = stop === null ? text : text.slice(0, stop.index + 1);
  return Array.from(first).length > 200 ? Array.from(first).slice(0, 199).join("").trimEnd() + "…" : first;
}

// --- Props from index.d.ts ---------------------------------------------------------------

export type Prop = { name: string; type: string; optional: boolean; doc: string };

/**
 * The end of a `{ … }` block that starts at `open` (a "{"), skipping strings
 * and comments; -1 if it doesn't close within `max`. `budget.left` counts the
 * characters every call may still read, so a file of unclosed blocks costs
 * one pass, not one per block.
 */
function blockEnd(src: string, open: number, max: number, budget: { left: number }): number {
  let depth = 0;
  const stop = Math.min(src.length, open + max, open + Math.max(0, budget.left));
  const done = (at: number, result: number): number => {
    budget.left -= at - open + 1;
    return result;
  };
  for (let i = open; i < stop; i++) {
    const ch = src[i]!;
    // A comment's end is searched for once; how far that read goes is charged too.
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      budget.left -= (nl === -1 ? src.length : nl) - i;
      if (nl === -1 || nl >= stop) return done(stop, -1);
      i = nl;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const e = src.indexOf("*/", i + 2);
      budget.left -= (e === -1 ? src.length : e) - i;
      if (e === -1 || e >= stop) return done(stop, -1);
      i = e + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < stop && src[j] !== ch) { if (src[j] === "\\") j++; j++; }
      i = j;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return done(i, i); }
  }
  return done(stop, -1);
}

/** One member line of a props body: `/** doc *\/ name?: type`, or `name(args): ret`. */
function member(seg: string, doc: string): Prop | null {
  const s = seg.trim().replace(/^readonly\s+/, "");
  if (s === "" || s.startsWith("[")) return null;
  const m = /^([A-Za-z_$][\w$]{0,63}|"[^"]{1,64}"|'[^']{1,64}')(\?)?\s*([:(])/.exec(s);
  if (m === null) return null;
  const name = m[1]!.replace(/^["']|["']$/g, "");
  let type = m[3] === ":" ? s.slice(m[0].length) : s.slice(m[0].length - 1).replace(/\)\s*:\s*/, ") => ");
  type = type.replace(/\s+/g, " ").trim();
  if (type.length > LIVE_LIMITS.propTypeMax) type = type.slice(0, LIVE_LIMITS.propTypeMax - 1) + "…";
  return { name, type, optional: m[2] === "?", doc: doc.slice(0, LIVE_LIMITS.propDocMax) };
}

/** A JSDoc comment's text, without the stars and tags. */
const docText = (c: string): string =>
  c
    .replace(/^\/\*\*?/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((l) => l.replace(/^\s*\*\s?/, ""))
    .filter((l) => !l.trim().startsWith("@"))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/** The members of one `{ … }` body, split at top-level `;`, `,` and line breaks that start a new member. */
function members(body: string): Prop[] {
  const out: Prop[] = [];
  let depth = 0;
  let seg = "";
  let doc = "";
  let pendingDoc = "";
  const flush = () => {
    const p = member(seg, doc);
    if (p !== null && out.length < LIVE_LIMITS.propsMax && !out.some((o) => o.name === p.name)) out.push(p);
    seg = "";
    doc = "";
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "/" && body[i + 1] === "*") {
      const e = body.indexOf("*/", i + 2);
      const end = e === -1 ? body.length : e + 2;
      if (depth === 0 && seg.trim() === "") pendingDoc = docText(body.slice(i, end));
      i = end - 1;
      continue;
    }
    if (ch === "/" && body[i + 1] === "/") { const nl = body.indexOf("\n", i); i = nl === -1 ? body.length : nl - 1; continue; }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < body.length && body[j] !== ch) { if (body[j] === "\\") j++; j++; }
      seg += body.slice(i, j + 1);
      i = j;
      continue;
    }
    if ("{([<".includes(ch)) depth++;
    else if ("})]>".includes(ch) && !(ch === ">" && body[i - 1] === "=")) depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ";" || ch === ",")) { flush(); continue; }
    if (depth === 0 && ch === "\n") {
      // A new line starts a new member unless the type goes on (| or & or => next, or nothing typed yet).
      let k = i + 1;
      while (k < body.length && (body[k] === " " || body[k] === "\t" || body[k] === "\r")) k++;
      const next = body[k];
      if (seg.includes(":") && next !== "|" && next !== "&" && next !== "=" && next !== "\n" && !seg.trimEnd().endsWith("|") && !seg.trimEnd().endsWith("&") && !seg.trimEnd().endsWith(":")) flush();
      else seg += " ";
      continue;
    }
    if (seg.trim() === "" && ch.trim() !== "") { doc = pendingDoc; pendingDoc = ""; }
    seg += ch;
  }
  if (seg.trim() !== "") flush();
  return out;
}

/**
 * Every `<Comp>Props` interface or type in an index.d.ts, by component name:
 * `interface ButtonProps { … }`, `type ButtonProps = { … }` (also
 * `… = Base & { … }`: the first literal body). One pass over the file; each
 * body is read up to 64 KB.
 */
export function propsFromDts(dts: string | null): Map<string, Prop[]> {
  const out = new Map<string, Prop[]>();
  if (dts === null || dts === "") return out;
  const src = dts.slice(0, LIVE_LIMITS.dtsBytes);
  const re = /\b(interface|type)\s+([A-Za-z_][A-Za-z0-9_]{0,80})/g;
  const budget = { left: src.length * 2 + 64 * 1024 };
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const ident = m[2]!;
    if (!ident.endsWith("Props") || ident.length === 5) continue;
    const comp = ident.slice(0, -5);
    if (out.has(comp)) continue;
    const open = src.indexOf("{", m.index + m[0].length);
    if (open === -1 || open - (m.index + m[0].length) > 400) continue;
    // `interface ButtonProps extends Base {` or `type ButtonProps = Base & {`: stop at a ";" before the body (a type without one).
    const semi = src.indexOf(";", m.index + m[0].length);
    if (semi !== -1 && semi < open && m[1] === "type") continue;
    const end = blockEnd(src, open, 64 * 1024, budget);
    if (end === -1) {
      if (budget.left <= 0) break;
      continue;
    }
    out.set(comp, members(src.slice(open + 1, end)));
    re.lastIndex = end;
    if (out.size >= LIVE_LIMITS.components * 2) break;
  }
  return out;
}

// --- Usage snippets ---------------------------------------------------------------------

/** A sample value for a prop from its type: the first string literal of a union, else a placeholder by kind. Null when none fits. */
function sample(p: Prop): string | number | boolean | null {
  const lit = /^\s*(?:\|\s*)?(["'])([^"'\\]{0,40})\1/.exec(p.type);
  if (lit !== null) return lit[2]!;
  const t = p.type.replace(/\s+/g, "");
  if (t === "string") return p.name === "href" ? "#" : p.name.toLowerCase().includes("label") || p.name === "title" ? "Label" : "Text";
  if (t === "number") return 0;
  if (t === "boolean") return true;
  return null;
}

/** A JSX attribute value. */
const jsxValue = (v: string | number | boolean): string => (typeof v === "string" ? JSON.stringify(v) : `{${String(v)}}`);
/** Text safe inside an HTML single-quoted attribute. */
const attrSingle = (s: string): string => s.replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type Usage = { react: string; element: string };

/**
 * How to use one component, ready to copy: React (with the namespace) and the
 * no-build custom element. Required props get a sample value, and one
 * optional union prop shows its first value; `children` becomes the text.
 */
export function usageSnippet(namespace: string, name: string, props: Prop[]): Usage {
  const attrs: Array<[string, string | number | boolean]> = [];
  let children = false;
  for (const p of props) {
    if (p.name === "children") { children = true; continue; }
    if (!/^[A-Za-z_$][\w$]*$/.test(p.name) || /^on[A-Z]/.test(p.name) || p.name === "className" || p.name === "style" || p.name === "ref" || p.name === "key") continue;
    const v = sample(p);
    if (v === null) continue;
    // Required props always; one optional union prop (a variant, a size) shows its first value.
    const union = /^\s*(\|\s*)?["']/.test(p.type);
    if (!p.optional || (union && !attrs.some(([k]) => props.find((q) => q.name === k)?.optional))) attrs.push([p.name, v]);
    if (attrs.length >= 3) break;
  }
  const text = children || props.length === 0 ? name.replace(/([a-z])([A-Z])/g, "$1 $2") : "";
  const jsxAttrs = attrs.map(([k, v]) => ` ${k}=${jsxValue(v)}`).join("");
  const jsx = text !== "" ? `<${name}${jsxAttrs}>${text}</${name}>` : `<${name}${jsxAttrs} />`;
  const react = `const { ${name} } = window.${namespace};\n// with React 18 (window.React, window.ReactDOM):\nReactDOM.createRoot(document.getElementById("root")).render(${jsx});`;
  const propsJson = attrs.length > 0 ? ` props='${attrSingle(JSON.stringify(Object.fromEntries(attrs)))}'` : "";
  const element = `<${ELEMENT_NAME} name="${name}"${propsJson}>${text}</${ELEMENT_NAME}>`;
  return { react, element };
}

// --- The preview document ----------------------------------------------------------------

/** A random nonce for one response's scripts. */
export function makeNonce(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/[+/=]/g, (c) => (c === "+" ? "-" : c === "/" ? "_" : ""));
}

export type PreviewWrap = {
  /** The author's preview.html (without its marker). */
  doc: string;
  tokens: SystemTokens;
  theme?: string | null;
  /** aired's origin, like https://aired.sh: React and the system's files load from it by absolute URL (the frame's own origin is opaque). */
  origin: string;
  /** The book key the system's files load by without a cookie: its share token, or its components key. */
  assetKey: string;
  bundle: { namespace: string; jsHash: string | null; cssHash: string | null } | null;
  nonce: string;
  /** @font-face blocks for the system's uploaded fonts (lib/ds-files.ts fontFaceCss, absolute links to aired). */
  fontFaces?: string;
  /** Those families' names, so Google Fonts is never asked for them. */
  uploaded?: readonly string[];
};

/** The policy a preview runs under, without the parts only a header can carry (frame-ancestors, sandbox). */
export function previewPolicy(origin: string, assetKey: string, nonce: string): string {
  const assets = `${origin}/ds/${assetKey}/`;
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${origin}${REACT_BASE}/ ${assets}`,
    `style-src 'unsafe-inline' ${assets} https://fonts.googleapis.com`,
    `font-src https://fonts.gstatic.com ${origin}/ds/ ${origin}/brand/ data:`,
    `img-src 'self' ${origin}/ds/ ${origin}/brand/ data:`,
    "media-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "manifest-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** The header policy: the same, never framed outside aired, and sandboxed with scripts but never same-origin, even when opened on its own. */
export const previewHeaderPolicy = (origin: string, assetKey: string, nonce: string): string =>
  `${previewPolicy(origin, assetKey, nonce)}; frame-ancestors 'self'; sandbox allow-scripts`;

/** Where a tag that opens at `lt` ends (its ">"), skipping quoted attribute values; -1 when it doesn't. */
function tagEnd(src: string, lt: number): number {
  let quote = "";
  for (let j = lt + 1; j < src.length; j++) {
    const ch = src[j]!;
    if (quote !== "") { if (ch === quote) quote = ""; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return j;
  }
  return -1;
}

/** The first `<name …>` tag in a lowercased copy: where it opens and ends. */
function findOpenTag(src: string, lower: string, name: string, from = 0): { start: number; end: number } | null {
  const open = `<${name}`;
  for (let i = lower.indexOf(open, from); i !== -1; i = lower.indexOf(open, i + 1)) {
    const next = lower[i + open.length];
    if (next !== ">" && next !== "/" && next !== " " && next !== "\n" && next !== "\t" && next !== "\r" && next !== "\f") continue;
    const end = tagEnd(src, i);
    return end === -1 ? null : { start: i, end: end + 1 };
  }
  return null;
}

/** Every `<script` in the text given its nonce, so the author's own inline scripts run under the policy. One indexOf pass. */
export function nonceScripts(html: string, nonce: string): string {
  const lower = html.toLowerCase();
  const parts: string[] = [];
  let at = 0;
  for (let i = lower.indexOf("<script"); i !== -1; i = lower.indexOf("<script", i + 7)) {
    const next = lower[i + 7];
    if (next !== ">" && next !== " " && next !== "\n" && next !== "\t" && next !== "\r" && next !== "/" && next !== "\f") continue;
    parts.push(html.slice(at, i + 7), ` nonce="${nonce}"`);
    at = i + 7;
  }
  parts.push(html.slice(at));
  return parts.join("");
}

/** The author's document split into what goes in <head>, the <body> tag's attributes, and what goes in <body>. */
export function splitDocument(doc: string): { head: string; bodyAttrs: string; body: string } {
  const lower = doc.toLowerCase();
  const head = findOpenTag(doc, lower, "head");
  const headClose = head === null ? -1 : lower.indexOf("</head", head.end);
  const body = findOpenTag(doc, lower, "body", headClose === -1 ? 0 : headClose);
  let headInner = "";
  let rest: string;
  let bodyAttrs = "";
  if (head !== null && headClose !== -1) headInner = doc.slice(head.end, headClose);
  if (body !== null) {
    bodyAttrs = doc.slice(body.start + 5, body.end - 1).replace(/\/\s*$/, "").trim();
    const close = lower.lastIndexOf("</body");
    rest = doc.slice(body.end, close > body.end ? close : doc.length);
  } else {
    const after = headClose !== -1 ? lower.indexOf(">", headClose) + 1 : 0;
    rest = doc.slice(after);
    // No <body>: drop a doctype and <html> wrapper if they're there.
    const rl = rest.toLowerCase();
    const dt = rl.indexOf("<!doctype");
    if (dt !== -1 && rl.slice(0, dt).trim() === "") rest = rest.slice(rl.indexOf(">", dt) + 1);
    const html = findOpenTag(rest, rest.toLowerCase(), "html");
    if (html !== null && rest.slice(0, html.start).trim() === "") rest = rest.slice(html.end);
  }
  const closeHtml = rest.toLowerCase().lastIndexOf("</html");
  if (closeHtml !== -1 && rest.slice(closeHtml).indexOf(">") !== -1 && rest.slice(rest.indexOf(">", closeHtml) + 1).trim() === "") rest = rest.slice(0, closeHtml);
  return { head: headInner, bodyAttrs, body: rest };
}

const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The script aired puts first in every preview: it says when the component
 * failed to load (an error before the page finished loading, or a namespace
 * that never appeared) by drawing a static "Preview failed to load" and
 * telling the frame's parent; it reports the document's height so the row
 * grows to fit; and it swaps data-theme when the parent asks. It reads
 * nothing from the parent but a theme id it checks.
 */
export function previewRuntime(namespace: string | null): string {
  return `(function(){
var NS=${JSON.stringify(namespace)},failed=false,loaded=false,last=0;
function post(m){m.airedPreview=1;try{parent.postMessage(m,"*")}catch(e){}}
function draw(){var b=document.body;if(!b)return;while(b.firstChild)b.removeChild(b.firstChild);var d=document.createElement("div");d.className="aired-preview-failed";d.textContent="Preview failed to load";b.appendChild(d)}
function fail(){if(failed)return;failed=true;if(document.body)draw();else document.addEventListener("DOMContentLoaded",draw);post({failed:true})}
addEventListener("error",function(){if(!loaded)fail()},true);
function size(){if(failed||!document.body)return;var h=Math.ceil(document.body.getBoundingClientRect().height);if(h!==last){last=h;post({h:h})}}
addEventListener("load",function(){loaded=true;if(NS!==null&&(typeof window[NS]!=="object"||window[NS]===null))fail();size();if(typeof ResizeObserver==="function"&&document.body)new ResizeObserver(size).observe(document.body)});
addEventListener("message",function(e){if(e.source!==parent)return;var t=e.data&&e.data.airedTheme;if(typeof t==="string"&&/^[a-z0-9][a-z0-9-]{0,23}$/.test(t))document.documentElement.setAttribute("data-theme",t)});
})();`;
}

const PREVIEW_BASE_CSS =
  "html,body{margin:0;background:var(--color-background,#fff);color:var(--color-text,#111);font-family:var(--font-body,system-ui,sans-serif)}" +
  "body{padding:16px;box-sizing:border-box;display:flow-root}" +
  ".aired-preview-failed{display:flex;align-items:center;justify-content:center;min-height:56px;font:13px/1.4 system-ui,sans-serif;color:#6b6b73;border:1px dashed #c8c8cf;border-radius:8px}";

/**
 * A component's preview as aired serves it: React 18 and the system's
 * tokens.css, bundle.css and bundle.js loaded first, `data-theme` on <html>,
 * then the author's head and body. Built as a new document (the author's
 * <html> and <head> tags aren't kept) so nothing of theirs comes before the
 * policy, which is also written as a <meta> for frames drawn from srcdoc.
 */
export function wrapPreview(w: PreviewWrap): string {
  const theme = pickTheme(w.tokens, w.theme ?? null);
  const fonts = systemFontsHrefs(w.tokens, { uploaded: w.uploaded ?? [] });
  const assets = `${w.origin}/ds/${w.assetKey}`;
  const n = w.nonce;
  const parts = [
    `<!doctype html><html lang="en" data-theme="${escAttr(theme.id)}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${escAttr(previewPolicy(w.origin, w.assetKey, n))}">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">`,
    fonts.map((h) => `<link rel="stylesheet" href="${escAttr(h)}">`).join(""),
    `<style>${tokensCss(w.tokens, { fontFaces: w.fontFaces ?? "" })}${PREVIEW_BASE_CSS}</style>`,
    w.bundle?.cssHash ? `<link rel="stylesheet" href="${escAttr(`${assets}/bundle.css?v=${w.bundle.cssHash}`)}">` : "",
    `<script nonce="${n}">${previewRuntime(w.bundle?.jsHash ? w.bundle.namespace : null)}</script>`,
    `<script nonce="${n}" src="${escAttr(`${w.origin}${REACT_BASE}/${REACT_FILES[0]}`)}"></script>`,
    `<script nonce="${n}" src="${escAttr(`${w.origin}${REACT_BASE}/${REACT_FILES[1]}`)}"></script>`,
    w.bundle?.jsHash ? `<script nonce="${n}" src="${escAttr(`${assets}/bundle.js?v=${w.bundle.jsHash}`)}"></script>` : "",
  ];
  const split = splitDocument(w.doc);
  parts.push(nonceScripts(split.head, n), `</head><body${split.bodyAttrs !== "" ? " " + split.bodyAttrs : ""}>`, nonceScripts(split.body, n), "</body></html>");
  return parts.join("");
}

/** What a preview frame shows when there's nothing to run (a missing component, or a store that can't be read). */
export function failedPreviewHtml(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${PREVIEW_BASE_CSS}</style></head><body><div class="aired-preview-failed">Preview failed to load</div></body></html>`;
}

// --- The page loader ---------------------------------------------------------------------

/**
 * What a published page loads after React and the bundle (components.js): a
 * small registry and the `<aired-component name="Button" props='{…}'>`
 * custom element, so a page with no build step can mount a component by
 * name. The name must be one of the namespace's own components; props are
 * JSON; the element's text becomes `children` when props has none. While the
 * page is still loading, an element waits for DOMContentLoaded (its text
 * isn't parsed yet when the browser first connects it); after that, for the
 * end of the current task (innerHTML and the like finish adding its text).
 */
export function loaderScript(namespace: string, names: string[]): string {
  return `/* aired components loader: <${ELEMENT_NAME} name="…" props='{…}'> */
(function(){
var NS=${JSON.stringify(namespace)},lib=window[NS],R=window.React,D=window.ReactDOM;
function get(name){return lib&&typeof name==="string"&&Object.prototype.hasOwnProperty.call(lib,name)?lib[name]:null}
function mount(el,name,props){var C=get(name);if(!C||!R||!D){console.warn("aired: no component called "+name+" in window."+NS);return null}
var root=el.__airedRoot||(el.__airedRoot=D.createRoot(el));root.render(R.createElement(C,props||{}));return root}
window.AiredComponents={namespace:NS,names:${JSON.stringify(names)},get:get,mount:mount};
if(typeof customElements==="undefined"||customElements.get(${JSON.stringify(ELEMENT_NAME)}))return;
class El extends HTMLElement{
static get observedAttributes(){return["name","props"]}
connectedCallback(){var el=this,go=function(){if(el.isConnected)el.__airedStart()};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",go,{once:true});else Promise.resolve().then(go)}
__airedStart(){if(this.__airedText===undefined)this.__airedText=this.textContent;this.__airedDraw()}
attributeChangedCallback(){if(this.__airedRoot)this.__airedDraw()}
disconnectedCallback(){var el=this;setTimeout(function(){if(!el.isConnected&&el.__airedRoot){el.__airedRoot.unmount();el.__airedRoot=null}},0)}
__airedDraw(){var p={},raw=this.getAttribute("props");if(raw){try{var v=JSON.parse(raw);if(v&&typeof v==="object"&&!Array.isArray(v))p=v}catch(e){console.warn("aired: props on <${ELEMENT_NAME}> must be JSON")}}
if(p.children===undefined&&this.__airedText&&this.__airedText.trim()!=="")p.children=this.__airedText.trim();
if(!this.__airedRoot){while(this.firstChild)this.removeChild(this.firstChild)}
mount(this,this.getAttribute("name"),p)}}
customElements.define(${JSON.stringify(ELEMENT_NAME)},El);
})();
`;
}

/** components.css: the custom element takes no box of its own, then bundle.css. */
export const LOADER_CSS = `${ELEMENT_NAME}{display:contents}\n`;

/** The <head> tags a page published with the system gets (lib/brand-kit.ts injectBrandHtml), by its components key. */
export function componentTags(origin: string, serveKey: string): { css: string; js: string } {
  return { css: `${origin}/ds/${serveKey}/components.css`, js: `${origin}/ds/${serveKey}/components.js` };
}
