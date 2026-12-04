import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { generateId } from "@aired/core";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { checkComponents, sanitizeComponentHtml, validSlug, type Component } from "../lib/design-system.ts";
import { systemByIdUnscoped, updateSystem, type DesignSystem, type KitOwner } from "../lib/brand-store.ts";
import { systemLevel } from "../lib/design-access.ts";
import type { SystemLevel } from "../lib/design-people.ts";
import { codeModeRefusal, recordSafely, type ChangeMeta } from "../lib/ds-versions.ts";
import { accountExists, actor, book, signIn, target } from "./design-target.ts";
import { fontFaceCss, listFonts, uploadedFamilies } from "../lib/ds-files.ts";
import { changeOf, keptInCode } from "./design-systems.ts";
import {
  ELEMENT_NAME,
  LIVE_LIMITS,
  LOADER_CSS,
  REACT_BASE,
  REACT_FILES,
  REACT_VERSION,
  checkBundle,
  checkComponent,
  componentName,
  componentTags,
  failedPreviewHtml,
  loaderScript,
  makeNonce,
  previewHeaderPolicy,
  propsFromDts,
  readmeSummary,
  usageSnippet,
  wrapPreview,
  type Prop,
} from "../lib/design-components.ts";
import {
  fileObject,
  fileType,
  loadBundle,
  loadLive,
  readFile,
  componentsExtras,
  removeBundle,
  rotateServeKey,
  removeComponent,
  saveBundle,
  saveComponent,
  systemForServeKey,
  type FileKind,
  type LiveBundle,
  type LiveComponent,
  type LiveState,
} from "../lib/design-components-store.ts";

/**
 * Live components (lib/design-components.ts): a design system's React
 * components, run in sandboxed previews and mountable on published pages.
 *
 *   GET    /api/design-systems/:slug/components          the bundle, live components (props, usage) and snippets
 *   GET    /api/design-systems/:slug/components/:name    one component, with its preview.html
 *   PUT    /api/design-systems/:slug/components/bundle   {namespace, js, css, dts}: a field sent replaces that file, null removes it
 *   DELETE /api/design-systems/:slug/components/bundle
 *   POST   /api/design-systems/:slug/components/render   {preview_html, theme}: the preview document for unsaved edits (dashboard)
 *   PUT    /api/design-systems/:slug/components/:name    {kind, group, height, subtitle, preview_html, readme} (live), or {kind: "snippet", html, css, usage …}
 *   DELETE /api/design-systems/:slug/components/:name
 *
 * Served (no API shape; lib/design-components.ts says what each holds):
 *   GET /ds/:key/live/:name       a component's preview: the author's preview.html wrapped with React 18,
 *                                 tokens.css, bundle.css and bundle.js, under a CSP that sandboxes it
 *   GET /ds/:key/components.js    React 18 + bundle.js + the <aired-component> loader, for published pages
 *   GET /ds/:key/components.css   the loader's one rule + bundle.css
 *   GET /ds/:key/bundle.js, bundle.css, index.d.ts   the files as stored
 *   GET /vendor/react/18.3.1/*    React and ReactDOM 18.3.1 (UMD, production), from the site's assets
 *
 * Keys: a preview opens by the brand book's key (the system's id for its
 * owner, signed in, or its share token while shared). The files also open
 * by the system's components key, which needs no cookie: preview frames run
 * in an opaque origin, where the browser sends no cookie, and published
 * pages run sandboxed on another origin. Pages published with brand: <slug>
 * get that key's components.js and components.css in <head>
 * (lib/brand-kit.ts injectBrandHtml), shared book or not.
 */
const dc = new Hono<AppBindings>();
type C = Context<AppBindings>;

const UNAVAILABLE = "Could not reach the design system store. Please try again.";
const newServeKey = () => generateId(24);


async function readJson(c: C): Promise<Record<string, unknown> | Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Send a JSON object.", { field: "body" });
  return body as Record<string, unknown>;
}

/** The system the path names and the caller's level (routes/design-target.ts): read needs view, changes edit. */
async function system(c: C, need: SystemLevel): Promise<{ s: DesignSystem; o: KitOwner } | Response> {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const t = await target(c, a, need);
  return t instanceof Response ? t : { s: t.system, o: t.owner };
}

/** message, via and sync from a JSON body or the query. */
function changeBody(c: C, b: Record<string, unknown> | null): Record<string, unknown> {
  const q = (k: string) => c.req.query(k);
  return { message: b?.message ?? q("message"), via: b?.via ?? q("via"), sync: b?.sync ?? q("sync") };
}

/** A change to a system's components: refused while it's kept in code (unless sync), with who made it and how. */
async function componentChange(c: C, s: DesignSystem, body: Record<string, unknown>): Promise<ChangeMeta | Response> {
  const why = codeModeRefusal(s.editing, body.sync);
  if (why !== null) return keptInCode(c, why);
  return changeOf(c, body);
}

/** Record the change as a version, with the bundle and components as they are now (their files are kept for history). */
async function recordComponents(c: C, o: KitOwner, s: DesignSystem, change: ChangeMeta): Promise<void> {
  await recordSafely(c.env, o, s.id, change, { extras: { components: await componentsExtras(c.env.DB, s.id) } });
}

// --- What callers see ------------------------------------------------------------------------

const fileOut = (f: { hash: string; bytes: number } | null) => (f === null ? null : { hash: f.hash, bytes: f.bytes });

/** One live component as the API, agents and the dashboard see it. `readmeMax` cuts long READMEs in lists. */
export function liveComponentOut(origin: string, bookKey: string, namespace: string | null, c: LiveComponent, props: Prop[], readmeMax = LIVE_LIMITS.readmeBytes) {
  const readme = c.readme ?? "";
  return {
    name: c.name,
    kind: "live" as const,
    group: c.group,
    height: c.height,
    subtitle: c.subtitle,
    summary: readmeSummary(c.readme, c.name),
    readme: readme.length > readmeMax ? readme.slice(0, readmeMax) : readme,
    ...(readme.length > readmeMax ? { readme_truncated: true } : {}),
    props,
    usage: usageSnippet(namespace ?? "YourNamespace", c.name, props),
    has_preview: c.preview !== null,
    preview_url: `${origin}/ds/${bookKey}/live/${c.name}`,
    updated_at: new Date(c.updatedAt).toISOString(),
  };
}

/** How a page loads the components, by the components key (no cookie needed). Null without a bundle.js. */
function loaderOut(origin: string, b: LiveBundle | null) {
  if (b === null || b.js === null) return null;
  const tags = componentTags(origin, b.serveKey);
  return {
    js: tags.js,
    css: tags.css,
    element: ELEMENT_NAME,
    head_html: `<link rel="stylesheet" href="${tags.css}">\n<script src="${tags.js}"></script>`,
    note: `React ${REACT_VERSION} comes with it (window.React, window.ReactDOM), unless the page already has React. Pages published with brand: <slug> get these two tags in <head> by themselves.`,
  };
}

/**
 * A system's live components with props read from its index.d.ts, for the
 * system's owner (GET /api/design-systems/:slug adds it as `live`, and agents
 * read it). Reads index.d.ts from R2 when there is one.
 */
export async function liveSummary(env: { DB: D1Database; PAGES_BUCKET: R2Bucket }, origin: string, s: DesignSystem, readmeMax = 4096) {
  const live = await loadLive(env.DB, s.id);
  return liveOf(env, origin, s.id, live, readmeMax);
}

async function liveOf(env: { DB: D1Database; PAGES_BUCKET: R2Bucket }, origin: string, bookKey: string, live: LiveState, readmeMax: number) {
  const b = live.bundle;
  const dts = b !== null && b.dts !== null ? await readFile(env, b.systemId, "dts", b.dts).catch(() => null) : null;
  const props = propsFromDts(dts);
  return {
    namespace: b?.namespace ?? null,
    bundle: b === null ? null : { js: fileOut(b.js), css: fileOut(b.css), dts: fileOut(b.dts), updated_at: new Date(b.updatedAt).toISOString() },
    loader: loaderOut(origin, b),
    components: live.components.map((c) => liveComponentOut(origin, bookKey, b?.namespace ?? null, c, props.get(c.name) ?? [], readmeMax)),
  };
}

/** What the brand book's Components section needs (lib/design-book.ts BookLive), for a reader opening it by `bookKey`. */
export async function bookLive(env: { DB: D1Database; PAGES_BUCKET: R2Bucket }, origin: string, s: DesignSystem, bookKey: string, version?: LiveState) {
  const live = version ?? (await loadLive(env.DB, s.id));
  if (live.components.length === 0 && live.bundle === null) return null;
  const out = await liveOf(env, origin, bookKey, live, LIVE_LIMITS.readmeBytes);
  // An earlier version (the book's ?v view): its list, README and props, but no live previews or loader, which run today's bundle.
  if (version !== undefined) {
    return { namespace: out.namespace, loader: null, items: out.components.map((c) => ({ name: c.name, group: c.group, height: c.height, subtitle: c.subtitle, readme: c.readme, props: c.props, usage: c.usage, hasPreview: false })) };
  }
  // The owner sees the components key's links; a visitor sees the share link's (they stop when sharing does).
  const viaShare = s.shareToken !== null && bookKey === s.shareToken;
  const loader = out.loader === null ? null : viaShare ? { ...out.loader, js: `${origin}/ds/${bookKey}/components.js`, css: `${origin}/ds/${bookKey}/components.css` } : out.loader;
  return {
    namespace: out.namespace,
    loader: loader === null ? null : { js: loader.js, css: loader.css },
    items: out.components.map((c) => ({ name: c.name, group: c.group, height: c.height, subtitle: c.subtitle, readme: c.readme, props: c.props, usage: c.usage, hasPreview: c.has_preview })),
  };
}

// --- The API ---------------------------------------------------------------------------------

dc.get("/api/design-systems/:slug/components", rateLimit(TIERS.design), async (c) => {
  c.header("Cache-Control", "private, no-store");
  try {
    const t = await system(c, "view");
    if (t instanceof Response) return t;
    const { s } = t;
    const origin = siteOrigin(c.env);
    const live = await liveOf(c.env, origin, s.id, await loadLive(c.env.DB, s.id), LIVE_LIMITS.readmeBytes);
    return c.json({ slug: s.slug, ...live, snippets: s.components.map((x) => ({ ...x, kind: "snippet" as const })), limits: { components: LIVE_LIMITS.components, js_bytes: LIVE_LIMITS.jsBytes, css_bytes: LIVE_LIMITS.cssBytes, dts_bytes: LIVE_LIMITS.dtsBytes, preview_bytes: LIVE_LIMITS.previewBytes, readme_bytes: LIVE_LIMITS.readmeBytes } });
  } catch (err) {
    console.error("design system components read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dc.put("/api/design-systems/:slug/components/bundle", rateLimit(TIERS.design), async (c) => {
  const b = await readJson(c);
  if (b instanceof Response) return b;
  if (b.js === undefined && b.css === undefined && b.dts === undefined && b.namespace === undefined) return apiError(c, 400, "invalid_input", 'Send {"namespace": "Acme", "js": "<bundle.js>", "css": "<bundle.css>", "dts": "<index.d.ts>"}; any of them.', { field: "body" });
  try {
    if (!(await accountExists(c))) return signIn(c);
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await componentChange(c, s, changeBody(c, b));
    if (change instanceof Response) return change;
    const cur = await loadBundle(c.env.DB, s.id);
    const checked = checkBundle(b, { namespace: cur?.namespace ?? null });
    if (!checked.ok) return apiError(c, checked.error.includes(" MB") || checked.error.includes(" KB") ? 413 : 400, checked.error.includes(" MB") || checked.error.includes(" KB") ? "payload_too_large" : "invalid_input", checked.error, { field: checked.field });
    const saved = await saveBundle(c.env, o, s.id, checked.change, newServeKey);
    if (!saved.ok) return apiError(c, 400, "invalid_input", "Send namespace: the name bundle.js assigns, as in window.Acme = {Button, …}.", { field: "namespace" });
    await recordComponents(c, o, s, change);
    const warnings = [...checked.change.warnings];
    const live = await liveOf(c.env, siteOrigin(c.env), s.id, await loadLive(c.env.DB, s.id), 4096);
    const missing = checked.change.headerNames.filter((n) => !live.components.some((x) => x.name === n));
    if (missing.length > 0) warnings.push(`bundle.js names components with no preview yet: ${missing.slice(0, 20).join(", ")}. Add each with PUT /api/design-systems/${s.slug}/components/<Name>.`);
    return c.json({ ...live, warnings });
  } catch (err) {
    console.error("design system bundle save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dc.delete("/api/design-systems/:slug/components/bundle", rateLimit(TIERS.design), async (c) => {
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await componentChange(c, s, changeBody(c, null));
    if (change instanceof Response) return change;
    const removed = await removeBundle(c.env, o, s.id);
    if (removed) await recordComponents(c, o, s, change);
    return c.json({ ok: true, removed });
  } catch (err) {
    console.error("design system bundle remove failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** The preview document for a draft the dashboard hasn't saved: the frame draws it from srcdoc with sandbox="allow-scripts", under the policy written into it. */
dc.post("/api/design-systems/:slug/components/render", rateLimit(TIERS.design), async (c) => {
  const b = await readJson(c);
  if (b instanceof Response) return b;
  if (typeof b.preview_html !== "string" || b.preview_html.trim() === "") return apiError(c, 400, "invalid_input", "Send preview_html: the preview document to draw.", { field: "preview_html" });
  const checked = checkComponent({ preview_html: b.preview_html });
  if (!checked.ok) return apiError(c, 400, "invalid_input", checked.error, { field: checked.field });
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s } = t;
    const bundle = await loadBundle(c.env.DB, s.id);
    const fonts = await listFonts(c.env.DB, s.id).catch(() => []);
    const html = wrapPreview({
      doc: checked.change.preview ?? "",
      tokens: s.tokens,
      theme: typeof b.theme === "string" ? b.theme : null,
      origin: siteOrigin(c.env),
      assetKey: bundle?.serveKey ?? s.id,
      bundle: bundle === null ? null : { namespace: bundle.namespace, jsHash: bundle.js?.hash ?? null, cssHash: bundle.css?.hash ?? null },
      nonce: makeNonce(),
      fontFaces: fontFaceCss(s.id, fonts, siteOrigin(c.env)),
      uploaded: uploadedFamilies(fonts),
    });
    c.header("Cache-Control", "private, no-store");
    return c.json({ html });
  } catch (err) {
    console.error("design system component render failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** One live component with its preview.html (the editor opens it), or a snippet by name. */
dc.get("/api/design-systems/:slug/components/:name", rateLimit(TIERS.design), async (c) => {
  c.header("Cache-Control", "private, no-store");
  const raw = decodeURIComponent(c.req.param("name") ?? "");
  try {
    const t = await system(c, "view");
    if (t instanceof Response) return t;
    const { s } = t;
    const name = componentName(raw);
    if (name !== null) {
      const live = await loadLive(c.env.DB, s.id);
      const comp = live.components.find((x) => x.name === name);
      if (comp !== undefined) {
        const b = live.bundle;
        const [doc, dts] = await Promise.all([readFile(c.env, s.id, "html", comp.preview), b !== null && b.dts !== null ? readFile(c.env, s.id, "dts", b.dts).catch(() => null) : null]);
        return c.json({ ...liveComponentOut(siteOrigin(c.env), s.id, b?.namespace ?? null, comp, propsFromDts(dts).get(name) ?? []), preview_html: doc ?? "" });
      }
    }
    const snip = s.components.find((x) => x.name === raw || x.slug === raw.toLowerCase());
    if (snip !== undefined) return c.json({ ...snip, kind: "snippet" as const });
    return apiError(c, 404, "not_found", `There's no component called "${raw.slice(0, 64)}" in ${s.slug}.`);
  } catch (err) {
    console.error("design system component read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** A snippet component (kind "snippet"), made or changed by name in the system's snippet list. */
async function putSnippet(c: C, o: KitOwner, s: DesignSystem, name: string, b: Record<string, unknown>, change: ChangeMeta): Promise<Response> {
  const list: Array<Record<string, unknown>> = s.components.map((x) => ({ name: x.name, group: x.group, html: x.html, css: x.css, usage: x.usage, height: x.height }));
  const at = s.components.findIndex((x) => x.name === name || x.slug === name.toLowerCase());
  const base = at === -1 ? { name, group: "", html: "", css: "", usage: "", height: 120 } : list[at]!;
  const next = { ...base, name: typeof b.name === "string" && b.name.trim() !== "" ? b.name : base.name };
  for (const k of ["group", "html", "css", "usage", "height"] as const) if (b[k] !== undefined) (next as Record<string, unknown>)[k] = b[k];
  if (at === -1) list.push(next);
  else list[at] = next;
  const checked = checkComponents(list);
  if (!checked.ok) return apiError(c, 400, "invalid_input", checked.error, { field: checked.field });
  await updateSystem(c.env.DB, o, s.id, { components: checked.components });
  await recordSafely(c.env, o, s.id, change);
  const after = checked.components.find((x) => x.name === next.name) as Component | undefined;
  return c.json({ component: after === undefined ? null : { ...after, kind: "snippet" as const, html: sanitizeComponentHtml(after.html) }, created: at === -1, warnings: [] }, at === -1 ? 201 : 200);
}

dc.put("/api/design-systems/:slug/components/:name", rateLimit(TIERS.design), async (c) => {
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const raw = c.req.param("name") ?? "";
  const kind = b.kind === "snippet" ? "snippet" : b.kind === undefined || b.kind === "live" ? (b.kind === undefined && b.html !== undefined && b.preview_html === undefined ? "snippet" : "live") : null;
  if (kind === null) return apiError(c, 400, "invalid_input", 'kind is "live" (a React component with a preview.html) or "snippet" (HTML + CSS).', { field: "kind" });
  try {
    if (!(await accountExists(c))) return signIn(c);
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await componentChange(c, s, changeBody(c, b));
    if (change instanceof Response) return change;
    if (kind === "snippet") {
      if (raw.length === 0 || raw.length > 40) return apiError(c, 400, "invalid_input", "A snippet's name is 1 to 40 characters.", { field: "name" });
      return await putSnippet(c, o, s, decodeURIComponent(raw), b, change);
    }
    const name = componentName(raw);
    if (name === null) return apiError(c, 400, "invalid_input", "A live component's name is a JavaScript name like Button or StatTile (letters, digits and _, up to 64), as in window.<Namespace>.<Name>; not lib, src, bundle or render.", { field: "name" });
    const checked = checkComponent(b);
    if (!checked.ok) return apiError(c, checked.error.includes(" KB") ? 413 : 400, checked.error.includes(" KB") ? "payload_too_large" : "invalid_input", checked.error, { field: checked.field });
    const saved = await saveComponent(c.env, o, s.id, name, checked.change);
    if (!saved.ok) {
      return saved.reason === "limit"
        ? apiError(c, 409, "limit_reached", `A design system has at most ${LIVE_LIMITS.components} live components. Remove one first.`)
        : apiError(c, 409, "name_taken", `There's already a component whose name differs from ${name} only in case.`, { field: "name" });
    }
    await recordComponents(c, o, s, change);
    const bundle = await loadBundle(c.env.DB, s.id);
    const dts = bundle !== null && bundle.dts !== null ? await readFile(c.env, s.id, "dts", bundle.dts).catch(() => null) : null;
    const warnings: string[] = [];
    if (bundle === null || bundle.js === null) warnings.push(`There's no bundle.js yet, so the preview has nothing to draw. Upload one with PUT /api/design-systems/${s.slug}/components/bundle.`);
    if (saved.component.preview === null) warnings.push("No preview.html yet: the brand book shows this component without a live preview.");
    const out = liveComponentOut(siteOrigin(c.env), s.id, bundle?.namespace ?? null, saved.component, propsFromDts(dts).get(name) ?? []);
    return c.json({ component: out, created: saved.created, warnings }, saved.created ? 201 : 200);
  } catch (err) {
    console.error("design system component save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dc.delete("/api/design-systems/:slug/components/:name", rateLimit(TIERS.design), async (c) => {
  const raw = decodeURIComponent(c.req.param("name") ?? "");
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    const change = await componentChange(c, s, changeBody(c, null));
    if (change instanceof Response) return change;
    const name = componentName(raw);
    if (name !== null && (await removeComponent(c.env, o, s.id, name))) {
      await recordComponents(c, o, s, change);
      return c.json({ ok: true, removed: name, kind: "live" });
    }
    const at = s.components.findIndex((x) => x.name === raw || x.slug === raw.toLowerCase());
    if (at !== -1) {
      await updateSystem(c.env.DB, o, s.id, { components: s.components.filter((_, i) => i !== at) });
      await recordSafely(c.env, o, s.id, change);
      return c.json({ ok: true, removed: s.components[at]!.name, kind: "snippet" });
    }
    return apiError(c, 404, "not_found", `There's no component called "${raw.slice(0, 64)}" in ${s.slug}.`);
  } catch (err) {
    console.error("design system component remove failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/**
 * A new components key: components.js and components.css links made with
 * the old one stop working at once (published pages get the new key when
 * they're published again). Also done when the system's sharing turns
 * private (routes/design-systems.ts). Needs edit.
 */
dc.post("/api/design-systems/:slug/components/key", rateLimit(TIERS.design), async (c) => {
  try {
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
    if (!(await rotateServeKey(c.env.DB, o, s.id, newServeKey))) return apiError(c, 404, "not_found", "This design system has no components bundle yet, so there's no link to change.");
    const live = await liveOf(c.env, siteOrigin(c.env), s.id, await loadLive(c.env.DB, s.id), 4096);
    return c.json({ ok: true, loader: live.loader });
  } catch (err) {
    console.error("design system components key rotate failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// --- Serving ---------------------------------------------------------------------------------

const KEY = /^[A-Za-z0-9]{8,32}$/;

function plain(status: number, text: string): Response {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

/** The system a files key opens: its share token (while shared), its components key, or its id for its owner. */
async function filesSystem(c: C, key: string): Promise<{ systemId: string; via: "share" | "serve" | "owner" } | null> {
  if (!KEY.test(key)) return null;
  const shared = await c.env.DB.prepare("SELECT id FROM brand_kits WHERE share_token = ? AND share = 'link'").bind(key).first<{ id: string }>();
  if (shared !== null) return { systemId: shared.id, via: "share" };
  const serve = await systemForServeKey(c.env.DB, key);
  if (serve !== null) return { ...serve, via: "serve" };
  // By the system's id: anyone signed in who may open it (the owner, their team, people it's shared with).
  if (c.get("user") === null || c.get("user") === undefined) return null;
  const own = await systemByIdUnscoped(c.env.DB, key);
  return own === null || (await systemLevel(c, own)) === null ? null : { systemId: own.id, via: "owner" };
}

/** Headers for a component file: a fixed type, never sniffed, readable by sandboxed frames and pages on other origins. */
function fileHeaders(type: string, via: "share" | "serve" | "owner", immutable: boolean): Record<string, string> {
  return {
    "Content-Type": type,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "cross-origin",
    "X-Robots-Tag": "noindex, nofollow",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    ...(via !== "owner" ? { "Access-Control-Allow-Origin": "*" } : {}),
    "Cache-Control": via === "owner" ? "private, no-store" : immutable ? "public, max-age=31536000, immutable" : via === "serve" ? "public, max-age=300" : "private, max-age=60",
  };
}

const RAW_FILES: Record<string, { kind: FileKind; field: "js" | "css" | "dts"; type: string }> = {
  "bundle.js": { kind: "js", field: "js", type: fileType("js") },
  "bundle.css": { kind: "css", field: "css", type: fileType("css") },
  "index.d.ts": { kind: "dts", field: "dts", type: fileType("dts") },
};

for (const [file, f] of Object.entries(RAW_FILES)) {
  dc.get(`/ds/:key/${file}`, rateLimit(TIERS.design_assets), async (c) => {
    try {
      const found = await filesSystem(c, c.req.param("key") ?? "");
      if (found === null) return plain(404, "Not found");
      const b = await loadBundle(c.env.DB, found.systemId);
      const ref = b?.[f.field] ?? null;
      const obj = await fileObject(c.env, found.systemId, f.kind, ref);
      if (obj === null || ref === null) return plain(404, "Not found");
      const v = c.req.query("v");
      return new Response(obj.body, { headers: { ...fileHeaders(f.type, found.via, v === ref.hash), ETag: `"${ref.hash}"` } });
    } catch (err) {
      console.error("design system file read failed", err);
      return plain(503, "Unavailable");
    }
  });
}

/** React and ReactDOM 18.3.1 as text, read from the site's assets once per isolate. */
const vendorCache = new Map<string, string>();
async function vendorText(c: C, file: (typeof REACT_FILES)[number]): Promise<string | null> {
  const hit = vendorCache.get(file);
  if (hit !== undefined) return hit;
  if (!c.env.ASSETS) return null;
  const res = await c.env.ASSETS.fetch(new Request(new URL(`${REACT_BASE}/${file}`, c.req.url).toString()));
  if (!res.ok) return null;
  const text = await res.text();
  vendorCache.set(file, text);
  return text;
}

/** React and ReactDOM as an export packs them (components/lib/, Claude's `libraries`); none when the site's assets can't be read. */
export async function exportLibraries(c: C): Promise<Array<{ name: string; version: string; global: string; file: string; text: string }>> {
  const [react, dom] = await Promise.all([vendorText(c, REACT_FILES[0]).catch(() => null), vendorText(c, REACT_FILES[1]).catch(() => null)]);
  if (react === null || dom === null) return [];
  return [
    { name: "react", version: REACT_VERSION, global: "React", file: `components/lib/${REACT_FILES[0]}`, text: react },
    { name: "react-dom", version: REACT_VERSION, global: "ReactDOM", file: `components/lib/${REACT_FILES[1]}`, text: dom },
  ];
}

/**
 * React wrapped so it sets window.React (and window.ReactDOM) even on a page
 * with an AMD or CommonJS loader, and leaves a React the page already has.
 */
const guardedVendor = (global: "React" | "ReactDOM", text: string): string => `if(!window.${global}){(function(define,module,exports){\n${text}\n})();}\n`;

dc.get("/ds/:key/components.js", rateLimit(TIERS.design_assets), async (c) => {
  try {
    const found = await filesSystem(c, c.req.param("key") ?? "");
    if (found === null) return plain(404, "Not found");
    const live = await loadLive(c.env.DB, found.systemId);
    const b = live.bundle;
    if (b === null || b.js === null) return plain(404, "This design system has no components bundle yet.");
    const etag = `"${b.js.hash.slice(0, 24)}-${live.components.map((x) => x.name).join(",").length}-${REACT_VERSION}-1"`;
    const headers = { ...fileHeaders(fileType("js"), found.via, false), ETag: etag };
    if (c.req.header("If-None-Match") === etag) return new Response(null, { status: 304, headers });
    const [react, dom, bundle] = await Promise.all([vendorText(c, REACT_FILES[0]), vendorText(c, REACT_FILES[1]), readFile(c.env, found.systemId, "js", b.js)]);
    if (bundle === null) return plain(404, "Not found");
    const names = live.components.map((x) => x.name);
    const parts = [
      `/* ${b.namespace} components, served by aired. React ${REACT_VERSION} (MIT, Meta Platforms, Inc. and affiliates) is included unless the page already has React. */\n`,
      react !== null ? guardedVendor("React", react) : "/* React could not be loaded */\n",
      dom !== null ? guardedVendor("ReactDOM", dom) : "",
      bundle,
      "\n;",
      loaderScript(b.namespace, names),
    ];
    return new Response(parts.join(""), { headers });
  } catch (err) {
    console.error("design system components.js failed", err);
    return plain(503, "Unavailable");
  }
});

dc.get("/ds/:key/components.css", rateLimit(TIERS.design_assets), async (c) => {
  try {
    const found = await filesSystem(c, c.req.param("key") ?? "");
    if (found === null) return plain(404, "Not found");
    const b = await loadBundle(c.env.DB, found.systemId);
    if (b === null) return plain(404, "Not found");
    const css = b.css !== null ? ((await readFile(c.env, found.systemId, "css", b.css)) ?? "") : "";
    return new Response(LOADER_CSS + css, { headers: { ...fileHeaders(fileType("css"), found.via, false), ETag: `"${b.css?.hash.slice(0, 24) ?? "none"}-1"` } });
  } catch (err) {
    console.error("design system components.css failed", err);
    return plain(503, "Unavailable");
  }
});

/** A preview that can't be drawn: the static failed state, sandboxed like any preview. */
function failedPreview(status: number): Response {
  return new Response(failedPreviewHtml(), {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "X-Frame-Options": "SAMEORIGIN" },
  });
}

dc.get("/ds/:key/live/:name", rateLimit(TIERS.design_assets), async (c) => {
  const key = c.req.param("key") ?? "";
  const name = componentName(c.req.param("name"));
  if (!KEY.test(key) || name === null) return failedPreview(404);
  try {
    const found = await book(c, { versions: false });
    if (found instanceof Response) return failedPreview(found.status === 503 ? 503 : 404);
    const s = found.system;
    const live = await loadLive(c.env.DB, s.id);
    const comp = live.components.find((x) => x.name === name);
    if (comp === undefined || comp.preview === null) return failedPreview(404);
    const doc = await readFile(c.env, s.id, "html", comp.preview);
    if (doc === null) return failedPreview(404);
    const b = live.bundle;
    // Files load without a cookie: by the share token when that's how the book was opened, else by the components key.
    const assetKey = s.shareToken !== null && key === s.shareToken ? key : (b?.serveKey ?? key);
    const origin = siteOrigin(c.env);
    const nonce = makeNonce();
    const fonts = await listFonts(c.env.DB, s.id).catch(() => []);
    const html = wrapPreview({ doc, tokens: s.tokens, theme: c.req.query("theme") ?? null, origin, assetKey, bundle: b === null ? null : { namespace: b.namespace, jsHash: b.js?.hash ?? null, cssHash: b.css?.hash ?? null }, nonce, fontFaces: fontFaceCss(s.id, fonts, origin), uploaded: uploadedFamilies(fonts) });
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": previewHeaderPolicy(origin, assetKey, nonce),
        "X-Frame-Options": "SAMEORIGIN",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  } catch (err) {
    console.error("design system preview failed", err);
    return failedPreview(503);
  }
});

const VENDOR_FILES = new Set<string>([...REACT_FILES, "LICENSE.txt"]);

/** React 18.3.1, from the site's assets (apps/web/vendor/react), readable by sandboxed previews and pages on any origin. */
dc.get(`${REACT_BASE}/:file`, async (c) => {
  const file = c.req.param("file") ?? "";
  if (!VENDOR_FILES.has(file) || !c.env.ASSETS) return plain(404, "Not found");
  const res = await c.env.ASSETS.fetch(new Request(new URL(`${REACT_BASE}/${file}`, c.req.url).toString()));
  if (!res.ok) return plain(404, "Not found");
  return new Response(res.body, {
    headers: {
      "Content-Type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/plain; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Content-Type-Options": "nosniff",
      // A versioned path: it never changes.
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
});

export { dc as designComponents };
