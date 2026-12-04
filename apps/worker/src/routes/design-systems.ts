import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { generateId } from "@aired/core";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { brandCss, checkLogo, fontsHref, isDark, logoFromBase64, logoUrl, LOGO_VARIANTS, type LogoRef, type LogoVariant } from "../lib/brand-kit.ts";
import { renderMarkdownPage } from "../lib/doc-render.ts";
import {
  DEFAULT_COMPONENTS,
  DEFAULT_README,
  applyTokens,
  checkComponents,
  checkReadme,
  componentPreviewHtml,
  contrastReport,
  defaultTokens,
  pickTheme,
  settingsFor,
  slugify,
  systemFonts,
  systemFontsHrefs,
  typeCss,
  tokensCss,
  tokensJson,
  tokenVarsFor,
  validSlug,
  type SystemTokens,
} from "../lib/design-system.ts";
import {
  brandForPublish,
  copyLogos,
  createSystem,
  deleteOwnerKits,
  deleteSystem,
  freeSlug,
  getSystem,
  listSystems,
  noDefaultChosen,
  removeLogo,
  saveLogo,
  setDefault,
  systemForBook,
  updateSystem,
  type DesignSystem,
  type KitOwner,
} from "../lib/brand-store.ts";
import { importCss, importMarkdown, importUrl, SourceFetchError, tokensJsonChange, type ImportDraft } from "../lib/design-import.ts";
import { exportEntries, memEntry, storeBinaries, zipStream, type StreamEntry } from "../lib/design-zip.ts";
import { copyFiles, fontFaceCss, tokensCssWithFonts } from "../lib/ds-files.ts";
import { EMPTY_STORE, generatedFiles, loadStore, storeOut, tokensCssFor, uploadedFontNames } from "./design-files.ts";
import { bookHtml, bookCspWithScript, PREVIEW_CSP, BOOK_CSP } from "../lib/design-book.ts";
import { bookLive, liveSummary } from "./design-components.ts";
import { copyLive, liveExport } from "../lib/design-components-store.ts";
import { makeNonce } from "../lib/design-components.ts";
import { getEntitlements, planLimitError, billingEnabled } from "../lib/entitlements.js";
import { loadUserRecord } from "../lib/user-record.ts";
import { dohResolver } from "../lib/source-net.ts";
import { ownHosts } from "../lib/source-runner.ts";
// History, the lastChange stamp and "kept in code" (lib/ds-versions.ts, routes/ds-versions.ts).
import {
  changeMeta,
  checkMessage,
  checkVia,
  codeModeRefusal,
  getSystemVersion,
  lastChangeOut,
  recordSafely,
  snapshotComponents,
  snapshotTokens,
  type ChangeMeta,
} from "../lib/ds-versions.ts";

/**
 * Design systems (lib/design-system.ts): several per account, one default.
 *
 *   GET    /api/design-systems                      the list, the default and what agents should do
 *   POST   /api/design-systems                      a new one ({name, slug?, ...tokens, readme?, components?})
 *   POST   /api/design-systems/import               one from CSS, Markdown (DESIGN.md), tokens.json or a website URL
 *   POST   /api/design-systems/default              {slug} makes it the default; {slug: null} chooses "no default"
 *   GET    /api/design-systems/:slug                everything: tokens, README, components, tokens.css, contrast
 *   PATCH  /api/design-systems/:slug                change any part; {new_slug} renames, {share} shares the book
 *   DELETE /api/design-systems/:slug
 *   POST   /api/design-systems/:slug/duplicate
 *   PUT    /api/design-systems/:slug/logo/:variant  a logo (raw body or JSON {data}); DELETE removes it
 *   GET    /api/design-systems/:slug/export         a ZIP: README.md, tokens.json, tokens.css, assets, components
 *   GET    /api/design-systems/:slug/tokens.css
 *   POST   /api/design-systems/:slug/preview        a sample deck or doc drawn in the system (dashboard)
 *
 * The brand book, read-only (lib/design-book.ts), at /ds/<key>, where key is
 * the system's id (its owner, signed in) or its share token (anyone, while
 * shared by link): the page, README.md, tokens.json, tokens.css, export.zip
 * and each component's sandboxed preview.
 *
 * Signed in, any credential: a system is always the caller's own. Plan
 * limits on how many (lib/design-limits.ts) apply when billing is on.
 */
const ds = new Hono<AppBindings>();
type C = Context<AppBindings>;

const UNAVAILABLE = "Could not reach the design system store. Please try again.";
const newId = () => generateId(16);
const newShareToken = () => generateId(24);

const owner = (c: C): KitOwner | null => {
  const u = c.get("user");
  return u === null || u === undefined ? null : { kind: "user", id: u.id };
};
const signIn = (c: C) => apiError(c, 401, "unauthorized", "Sign in to use design systems: they belong to an aired account.");
const accountExists = async (c: C, o: KitOwner): Promise<boolean> => (await loadUserRecord(c.env.PAGES_KV, o.id)) !== null;
const gone = async (c: C, o: KitOwner): Promise<Response> => {
  await deleteOwnerKits(c.env, o).catch((err) => console.error("design system cleanup after account deletion failed", err));
  return signIn(c);
};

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

function logoOut(origin: string, id: string, variant: LogoVariant, ref: LogoRef | null) {
  return ref === null ? null : { url: logoUrl(origin, id, variant, ref)!, type: ref.type, bytes: ref.bytes, width: ref.width, height: ref.height };
}

/** The brand book's link: by id for the owner; by share token for anyone while shared. */
const bookUrl = (origin: string, s: DesignSystem) => `${origin}/ds/${s.id}`;
const shareUrl = (origin: string, s: DesignSystem) => (s.share === "link" && s.shareToken !== null ? `${origin}/ds/${s.shareToken}` : null);

/** A system in a list: who it is, not everything in it. */
export function systemSummary(origin: string, s: DesignSystem) {
  return {
    id: s.id,
    slug: s.slug,
    name: s.tokens.name,
    is_default: s.isDefault,
    themes: s.tokens.themes.map((t) => t.id),
    counts: { colors: s.tokens.colors.length, type_styles: s.tokens.type.length, components: s.components.length },
    has_readme: s.readme !== null && s.readme.trim() !== "",
    logo: { light: logoOut(origin, s.id, "light", s.logo.light), dark: logoOut(origin, s.id, "dark", s.logo.dark) },
    share: s.share,
    book_url: bookUrl(origin, s),
    share_url: shareUrl(origin, s),
    updated_at: new Date(s.updatedAt).toISOString(),
    // History (lib/ds-versions.ts): who changed it last and where it's edited.
    last_change: lastChangeOut(s.lastChange),
    editing: s.editing,
  };
}

/** A system with everything an agent or the dashboard needs. */
export function systemFull(origin: string, s: DesignSystem) {
  const light = logoOut(origin, s.id, "light", s.logo.light);
  const dark = logoOut(origin, s.id, "dark", s.logo.dark);
  const settings = settingsFor(s.tokens);
  const t = s.tokens;
  return {
    ...systemSummary(origin, s),
    tokens: {
      themes: t.themes,
      colors: t.colors,
      roles: t.roles,
      type: t.type,
      families: t.families,
      font_files: t.fontFiles,
      spacing: t.spacing,
      radii: t.radii,
      shadows: t.shadows,
      extras: t.extras,
      notes: t.notes,
      fonts: t.fonts,
      footer: t.footer,
      radius: t.radius,
      density: t.density,
    },
    readme: s.readme,
    components: s.components.map((c) => ({ name: c.name, slug: c.slug, group: c.group, html: c.html, css: c.css, usage: c.usage, height: c.height })),
    tokens_css: tokensCss(t),
    css: brandCss(settings, { light: light?.url ?? null, dark: dark?.url ?? null }),
    // One link for older readers; fonts_hrefs has one per family not on aired's list, so a misspelt name can't stop the rest.
    fonts_href: fontsHref(systemFonts(t), t.fontFiles.map((f) => f.family)),
    fonts_hrefs: systemFontsHrefs(t),
    contrast: contrastReport(t),
    settings,
    source: s.source,
  };
}

/** What an agent should do about defaults, in words (list_design_systems shows it). */
function defaultAdvice(systems: DesignSystem[], noDefault: boolean): { mode: "set" | "unset" | "none"; advice: string } {
  const def = systems.find((s) => s.isDefault);
  if (def !== undefined) return { mode: "set", advice: `Use "${def.slug}" (the default) without asking, unless the person names another.` };
  if (systems.length === 0) return { mode: noDefault ? "none" : "unset", advice: "There are no design systems yet. Use aired's own look, or offer to make one (set_design_system, or import one from the brand's website)." };
  if (noDefault) return { mode: "none", advice: "The owner chose no default: don't apply a design system unless the person names one." };
  return { mode: "unset", advice: `There's no default. Ask the person once which to use (${systems.map((s) => s.slug).join(", ")}), then publish with brand: "<slug>".` };
}

async function limitFor(c: C, o: KitOwner): Promise<number> {
  return (await getEntitlements(c.env, o.id)).designSystems.systems;
}

const limitError = (c: C, limit: number) =>
  billingEnabled(c.env) && limit < 10
    ? c.json({ ...planLimitError("design_systems", siteOrigin(c.env), "design-systems"), message: `Your plan keeps ${limit} design system${limit === 1 ? "" : "s"}. Pro keeps more.` }, 402)
    : apiError(c, 409, "limit_reached", `You have the most design systems your plan keeps (${limit}). Delete one first.`);

/** The parts of a body that change a system, checked: tokens, README, components. */
function applyBody(base: { tokens: SystemTokens; readme: string | null }, b: Record<string, unknown>, uploadedFonts: string[] = []) {
  const theme = typeof b.theme === "string" ? b.theme : undefined;
  // uploadedFonts: the system's uploaded font families (routes/design-files.ts), accepted as font names.
  const opts: NonNullable<Parameters<typeof applyTokens>[2]> & { uploadedFonts?: string[] } = { ...(theme !== undefined ? { theme } : {}), ...(uploadedFonts.length > 0 ? { uploadedFonts } : {}) };
  const tok = applyTokens(base.tokens, b, opts);
  if (!tok.ok) return tok;
  let readme: string | null | undefined;
  if (b.readme !== undefined) {
    if (b.readme === null || b.readme === "") readme = null;
    else {
      const r = checkReadme(b.readme);
      if (!r.ok) return { ok: false as const, error: r.error, field: "readme" };
      readme = r.readme;
    }
  }
  let components: ReturnType<typeof checkComponents> | undefined;
  if (b.components !== undefined) {
    components = checkComponents(b.components);
    if (!components.ok) return components;
  }
  return { ok: true as const, tokens: tok.tokens, warnings: tok.warnings, readme, components: components?.ok ? components.components : undefined };
}

/** Logos sent inline as base64 (logo_light / logo_dark), checked before anything is written. */
function inlineLogos(b: Record<string, unknown>): { ok: true; logos: Array<[LogoVariant, ReturnType<typeof checkLogo> | null]> } | { ok: false; error: string; field: string } {
  const logos: Array<[LogoVariant, ReturnType<typeof checkLogo> | null]> = [];
  for (const variant of LOGO_VARIANTS) {
    const v = b[`logo_${variant}`];
    if (v === undefined) continue;
    if (v === null || v === "") { logos.push([variant, null]); continue; }
    if (typeof v !== "string") return { ok: false, error: `logo_${variant} must be the image as base64 or a data: URI, or null to remove it.`, field: `logo_${variant}` };
    const bytes = logoFromBase64(v);
    if (bytes === null) return { ok: false, error: `logo_${variant} isn't valid base64 or a data: URI.`, field: `logo_${variant}` };
    const checked = checkLogo(bytes);
    if (!checked.ok) return { ok: false, error: checked.error, field: `logo_${variant}` };
    logos.push([variant, checked]);
  }
  return { ok: true, logos };
}

async function writeLogos(c: C, o: KitOwner, id: string, logos: Array<[LogoVariant, ReturnType<typeof checkLogo> | null]>) {
  for (const [variant, logo] of logos) {
    if (logo === null) await removeLogo(c.env, o, id, variant);
    else if (logo.ok) await saveLogo(c.env, o, id, variant, logo);
  }
}

// --- History, the lastChange stamp and "kept in code" (lib/ds-versions.ts) ----------------

/** Who is changing a system and how, from the request and the body's message and via; a 400 when they're malformed. */
export async function changeOf(c: C, b: Record<string, unknown>, extra: { restoredFrom?: number | null; message?: string | null } = {}): Promise<ChangeMeta | Response> {
  const m = checkMessage(b.message);
  if (!m.ok) return apiError(c, 400, "invalid_input", m.error, { field: "message" });
  const v = checkVia(b.via);
  if (!v.ok) return apiError(c, 400, "invalid_input", v.error, { field: "via" });
  return changeMeta(c.env.DB, {
    user: c.get("user")!,
    authVia: c.get("via"),
    apiKeyId: c.get("apiKeyId"),
    userAgent: c.req.header("User-Agent") ?? null,
    message: m.message ?? extra.message ?? null,
    via: v.via,
    ...(extra.restoredFrom != null ? { restoredFrom: extra.restoredFrom } : {}),
  });
}

/** The 409 a write gets while a system is kept in code (codeModeRefusal's words). */
export const keptInCode = (c: C, why: string) => apiError(c, 409, "kept_in_code", why, { editing: "code" });

/** Body keys that aren't the system's content: a PATCH of only these goes through while it's kept in code. */
const CONTROL_KEYS = new Set(["editing", "share", "make_default", "message", "via", "sync"]);

/** Message, via and sync for a logo upload: from the JSON body, else the query (?message=&via=&sync=1). */
function logoChangeBody(c: C, b: Record<string, unknown> | null): Record<string, unknown> {
  if (b !== null) return { message: b.message, via: b.via, sync: b.sync };
  return { message: c.req.query("message"), via: c.req.query("via"), sync: c.req.query("sync") };
}

/**
 * Create a system for the owner: a free slug, within the plan's limit,
 * then logos and the default if asked. Shared by create, import and duplicate.
 */
async function create(
  c: C,
  o: KitOwner,
  input: { name: string; slug?: unknown; tokens: SystemTokens; readme: string | null; components: DesignSystem["components"]; source?: Record<string, unknown> | null },
): Promise<{ ok: true; system: DesignSystem } | Response> {
  if (input.slug !== undefined && !validSlug(input.slug)) return apiError(c, 400, "invalid_input", "slug must be 1 to 40 lowercase letters, digits and dashes, and not a reserved word (default, none, import …).", { field: "slug" });
  const limit = await limitFor(c, o);
  const want = typeof input.slug === "string" ? input.slug : slugify(input.name);
  for (let attempt = 0; attempt < 3; attempt++) {
    const slug = typeof input.slug === "string" ? want : await freeSlug(c.env.DB, o, want);
    const r = await createSystem(c.env.DB, o, { slug, tokens: input.tokens, readme: input.readme, components: input.components, source: input.source ?? null }, newId, limit);
    if (r.ok) return r;
    if (r.reason === "limit") return limitError(c, limit);
    if (typeof input.slug === "string") return apiError(c, 409, "slug_taken", `You already have a design system called "${input.slug}".`, { field: "slug" });
  }
  return apiError(c, 503, "unavailable", UNAVAILABLE);
}

// --- The list and the default ------------------------------------------------------------

ds.get("/api/design-systems", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  c.header("Cache-Control", "private, no-store");
  try {
    const [systems, noDefault, limit] = await Promise.all([listSystems(c.env.DB, o), noDefaultChosen(c.env.DB, o), limitFor(c, o)]);
    const origin = siteOrigin(c.env);
    const { mode, advice } = defaultAdvice(systems, noDefault);
    return c.json({ systems: systems.map((s) => systemSummary(origin, s)), default: systems.find((s) => s.isDefault)?.slug ?? null, default_mode: mode, advice, limit });
  } catch (err) {
    console.error("design system list failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.post("/api/design-systems/default", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const b = await readJson(c);
  if (b instanceof Response) return b;
  if (b.slug !== null && typeof b.slug !== "string") return apiError(c, 400, "invalid_input", 'Send {"slug": "<slug>"} to make one the default, or {"slug": null} for no default.', { field: "slug" });
  try {
    if (b.slug === null) {
      await setDefault(c.env.DB, o, null);
      return c.json({ ok: true, default: null, default_mode: "none" });
    }
    const s = await getSystem(c.env.DB, o, b.slug);
    if (s === null) return apiError(c, 404, "not_found", `You have no design system called "${b.slug}".`, { field: "slug" });
    await setDefault(c.env.DB, o, s.id);
    return c.json({ ok: true, default: s.slug, default_mode: "set" });
  } catch (err) {
    console.error("design system default failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// --- Create and import -------------------------------------------------------------------

ds.post("/api/design-systems", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const name = typeof b.name === "string" ? b.name : "";
  const base = defaultTokens(name.trim() === "" ? "My brand" : name);
  const starter = b.starter !== false;
  const applied = applyBody({ tokens: base, readme: null }, b);
  if (!applied.ok) return apiError(c, 400, "invalid_input", applied.error, { field: applied.field });
  const logos = inlineLogos(b);
  if (!logos.ok) return apiError(c, 400, "invalid_input", logos.error, { field: logos.field });
  let components = applied.components;
  if (components === undefined) {
    const d = checkComponents(starter ? DEFAULT_COMPONENTS : []);
    components = d.ok ? d.components : [];
  }
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const change = await changeOf(c, b);
    if (change instanceof Response) return change;
    const made = await create(c, o, { name: applied.tokens.name, slug: b.slug, tokens: applied.tokens, readme: applied.readme !== undefined ? applied.readme : starter ? DEFAULT_README : null, components });
    if (made instanceof Response) return made;
    await writeLogos(c, o, made.system.id, logos.logos);
    if (b.make_default === true) await setDefault(c.env.DB, o, made.system.id);
    await recordSafely(c.env, o, made.system.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    const s = (await getSystem(c.env.DB, o, made.system.slug)) ?? made.system;
    return c.json({ system: systemFull(siteOrigin(c.env), s), warnings: applied.warnings, created: true }, 201);
  } catch (err) {
    console.error("design system create failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** Hosts a website import refuses: aired's own (and their subdomains) and every workers.dev address, aired's included. */
export const importHosts = (env: { SITE_ORIGIN?: string }): string[] => [...ownHosts(env), "workers.dev"];

/** What kind of text an import is, from what was said or what it looks like. */
function importKind(b: Record<string, unknown>): "css" | "markdown" | "tokens" | "url" | null {
  const k = typeof b.kind === "string" ? b.kind.toLowerCase() : "";
  if (k === "css" || k === "markdown" || k === "tokens" || k === "url") return k;
  if (k === "md" || k === "design.md") return "markdown";
  if (k === "json" || k === "tokens.json") return "tokens";
  if (typeof b.url === "string") return "url";
  if (typeof b.text !== "string") return null;
  const t = b.text.trimStart();
  if (t.startsWith("{")) return "tokens";
  if (t.startsWith("#") || t.startsWith("---") || t.includes("\n## ")) return "markdown";
  return "css";
}

ds.post("/api/design-systems/import", rateLimit(TIERS.design), rateLimit(TIERS.design_import), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const kind = importKind(b);
  if (kind === null) return apiError(c, 400, "invalid_input", 'Send {"text": "<CSS, Markdown or tokens.json>"} or {"url": "https://…"}.', { field: "text" });
  let draft: ImportDraft;
  try {
    if (kind === "url") {
      if (typeof b.url !== "string" || b.url.length > 2000) return apiError(c, 400, "invalid_input", "url must be an https:// link to the brand's website.", { field: "url" });
      // Never aired itself: its site hosts (and their subdomains, www included) and any workers.dev address.
      draft = await importUrl(b.url, { resolve: dohResolver(), ownHosts: importHosts(c.env) });
    } else {
      if (typeof b.text !== "string" || b.text.trim() === "") return apiError(c, 400, "invalid_input", "text is required: the CSS, Markdown or tokens.json to read.", { field: "text" });
      if (b.text.length > 512 * 1024) return apiError(c, 413, "payload_too_large", "That file is over 512 KB.");
      if (kind === "tokens") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(b.text);
        } catch {
          return apiError(c, 400, "invalid_input", "That isn't valid JSON.", { field: "text" });
        }
        const change = tokensJsonChange(parsed);
        if (change === null) return apiError(c, 400, "invalid_input", 'That JSON has no tokens: expected Claude\'s tokens.json ("color": {"themes", "tokens"}, "type": {"families", "groups"} …), lists like "colors": [{"name", "value", "usage"}], or W3C design tokens ("$value").', { field: "text" });
        draft = { change, readme: null, logo: null, notes: [], source: { kind: "tokens.json" } };
      } else if (kind === "markdown") {
        const m = importMarkdown(b.text);
        draft = { change: m.change, readme: m.readme, logo: null, notes: m.notes, source: { kind: "markdown" } };
      } else {
        const m = importCss(b.text);
        draft = { change: m.change, readme: null, logo: null, notes: m.notes, source: { kind: "css" } };
      }
    }
  } catch (err) {
    if (err instanceof SourceFetchError) return apiError(c, 422, "import_failed", `Couldn't read that website: ${err.message}`, { field: "url" });
    console.error("design system import failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
  // The README goes through the same check as one typed in: a long DESIGN.md is cut at a line under the cap.
  if (draft.readme !== null) {
    let text = draft.readme;
    while (!checkReadme(text).ok && text.length > 0) {
      const cut = text.lastIndexOf("\n", Math.floor(text.length * 0.9));
      text = cut > 0 ? text.slice(0, cut) : text.slice(0, Math.floor(text.length * 0.9));
    }
    const checked = checkReadme(text);
    if (text.length < draft.readme.length) draft.notes.push("The README was cut to 64 KB.");
    draft.readme = checked.ok ? checked.readme : null;
  }
  // A name given wins over one the import found.
  if (typeof b.name === "string" && b.name.trim() !== "") draft.change.name = b.name;
  const nameFound = typeof draft.change.name === "string" && draft.change.name.trim() !== "" ? draft.change.name : "Imported brand";
  // Checked leniently, as Claude's page reads a tokens.json: a bad value is left out alone (and said), never the whole import.
  let tokens = defaultTokens(nameFound);
  const read = applyTokens(tokens, draft.change, { lenient: true });
  if (read.ok) {
    tokens = read.tokens;
    draft.notes.push(...read.warnings.filter((w) => w.startsWith("Left out") || w.startsWith("Renamed")));
  } else draft.notes.push(`Left out the tokens: ${read.error}`);
  const comps = checkComponents(DEFAULT_COMPONENTS);
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const change = await changeOf(c, b);
    if (change instanceof Response) return change;
    const made = await create(c, o, { name: tokens.name, slug: b.slug, tokens, readme: draft.readme ?? DEFAULT_README, components: comps.ok ? comps.components : [], source: draft.source });
    if (made instanceof Response) return made;
    if (draft.logo !== null) {
      await saveLogo(c.env, o, made.system.id, isDark(settingsFor(tokens).colors.background) ? "dark" : "light", draft.logo);
    }
    if (b.make_default === true) await setDefault(c.env.DB, o, made.system.id);
    await recordSafely(c.env, o, made.system.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    const s = (await getSystem(c.env.DB, o, made.system.slug)) ?? made.system;
    const full = systemFull(siteOrigin(c.env), s);
    return c.json({ system: full, notes: draft.notes.slice(0, 20).map((n) => n.slice(0, 300)), warnings: full.contrast.filter((x) => !x.pass).map((x) => `${x.fg} on ${x.bg} in ${x.theme} is ${x.ratio.toFixed(1)}:1`), created: true }, 201);
  } catch (err) {
    console.error("design system import save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// --- One system --------------------------------------------------------------------------

async function mine(c: C, o: KitOwner): Promise<DesignSystem | Response> {
  const slug = c.req.param("slug") ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) return apiError(c, 404, "not_found", "No design system by that name.");
  const s = await getSystem(c.env.DB, o, slug);
  return s ?? apiError(c, 404, "not_found", `You have no design system called "${slug}".`);
}

ds.get("/api/design-systems/:slug", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  c.header("Cache-Control", "private, no-store");
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const origin = siteOrigin(c.env);
    // The file store (routes/design-files.ts): files with links, fonts with their @font-face links, sections' text.
    const store = await loadStore(c.env, s, origin).catch((err) => { console.error("design system files read failed", err); return EMPTY_STORE; });
    // Live components (routes/design-components.ts): the bundle, each component's summary, props and usage.
    const live = await liveSummary(c.env, origin, s).catch((err) => {
      console.error("design system live components read failed", err);
      return null;
    });
    return c.json({ system: { ...systemFull(origin, s), tokens_css: tokensCssWithFonts(s.tokens, store.faces), ...storeOut(origin, s, store), ...(live !== null ? { live } : {}) } });
  } catch (err) {
    console.error("design system read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.patch("/api/design-systems/:slug", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const logos = inlineLogos(b);
  if (!logos.ok) return apiError(c, 400, "invalid_input", logos.error, { field: logos.field });
  if (b.new_slug !== undefined && !validSlug(b.new_slug)) return apiError(c, 400, "invalid_input", "new_slug must be 1 to 40 lowercase letters, digits and dashes, and not a reserved word.", { field: "new_slug" });
  if (b.share !== undefined && b.share !== "private" && b.share !== "link") return apiError(c, 400, "invalid_input", 'share is "private" (only you) or "link" (anyone with the link, read-only).', { field: "share" });
  if (b.editing !== undefined && b.editing !== "page" && b.editing !== "code") return apiError(c, 400, "invalid_input", 'editing is "page" (edited here) or "code" (kept in a repository: read-only here).', { field: "editing" });
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    // Kept in code: content changes need sync: true, unless this turns the mode off.
    if (b.editing !== "page" && Object.keys(b).some((k) => !CONTROL_KEYS.has(k))) {
      const why = codeModeRefusal(s.editing, b.sync);
      if (why !== null) return keptInCode(c, why);
    }
    const change = await changeOf(c, b);
    if (change instanceof Response) return change;
    const applied = applyBody(s, b, await uploadedFontNames(c.env, s.id));
    if (!applied.ok) return apiError(c, 400, "invalid_input", applied.error, { field: applied.field });
    try {
      await updateSystem(c.env.DB, o, s.id, {
        tokens: applied.tokens,
        ...(applied.readme !== undefined ? { readme: applied.readme } : {}),
        ...(applied.components !== undefined ? { components: applied.components } : {}),
        ...(typeof b.new_slug === "string" ? { slug: b.new_slug } : {}),
        // Sharing while already shared keeps the same link. Making it private drops the token,
        // so sharing after that makes a new link and the old one never works again.
        ...(b.share === "link" ? { share: "link" as const, shareToken: s.shareToken ?? newShareToken() } : b.share === "private" ? { share: "private" as const } : {}),
        ...(b.editing === "page" || b.editing === "code" ? { editing: b.editing } : {}),
      });
    } catch (err) {
      if (err instanceof Error && err.message === "slug_taken") return apiError(c, 409, "slug_taken", `You already have a design system called "${String(b.new_slug)}".`, { field: "new_slug" });
      throw err;
    }
    await writeLogos(c, o, s.id, logos.logos);
    if (b.make_default === true) await setDefault(c.env.DB, o, s.id);
    await recordSafely(c.env, o, s.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    const after = await getSystem(c.env.DB, o, typeof b.new_slug === "string" ? b.new_slug : s.slug);
    return c.json({ system: systemFull(siteOrigin(c.env), after ?? s), warnings: applied.warnings });
  } catch (err) {
    console.error("design system update failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.delete("/api/design-systems/:slug", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    await deleteSystem(c.env, o, s.id);
    const systems = await listSystems(c.env.DB, o);
    return c.json({ ok: true, deleted: s.slug, default: systems.find((x) => x.isDefault)?.slug ?? null });
  } catch (err) {
    console.error("design system delete failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.post("/api/design-systems/:slug/duplicate", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const change = await changeOf(c, b, { message: `Copied from ${s.slug}` });
    if (change instanceof Response) return change;
    const name = typeof b.name === "string" && b.name.trim() !== "" ? b.name : `${s.tokens.name} copy`;
    const renamed = applyTokens(s.tokens, { name });
    if (!renamed.ok) return apiError(c, 400, "invalid_input", renamed.error, { field: renamed.field });
    const made = await create(c, o, { name: renamed.tokens.name, slug: b.slug, tokens: renamed.tokens, readme: s.readme, components: s.components, source: s.source });
    if (made instanceof Response) return made;
    await copyLogos(c.env, o, s, made.system.id);
    await copyFiles(c.env, o.id, s.id, made.system.id);
    await copyLive(c.env, o, s.id, made.system.id, newShareToken);
    await recordSafely(c.env, o, made.system.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    const after = (await getSystem(c.env.DB, o, made.system.slug)) ?? made.system;
    return c.json({ system: systemFull(siteOrigin(c.env), after), created: true }, 201);
  } catch (err) {
    console.error("design system duplicate failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

const variantOf = (c: C): LogoVariant | null => {
  const v = c.req.param("variant");
  return v === "light" || v === "dark" ? v : null;
};

ds.put("/api/design-systems/:slug/logo/:variant", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const variant = variantOf(c);
  if (variant === null) return apiError(c, 404, "not_found", "The logo variant is light or dark.");
  let bytes: Uint8Array | null;
  let jsonBody: Record<string, unknown> | null = null;
  if ((c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) {
    const b = await readJson(c);
    if (b instanceof Response) return b;
    jsonBody = b;
    bytes = typeof b.data === "string" ? logoFromBase64(b.data) : null;
    if (bytes === null) return apiError(c, 400, "invalid_input", 'Send the image as the raw body, or JSON {"data": "<base64 or data: URI>"}.', { field: "data" });
  } else bytes = new Uint8Array(await c.req.arrayBuffer());
  const checked = checkLogo(bytes);
  if (!checked.ok) return apiError(c, checked.error.includes("KB") ? 413 : 415, checked.error.includes("KB") ? "payload_too_large" : "unsupported_media_type", checked.error);
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const cb = logoChangeBody(c, jsonBody);
    const why = codeModeRefusal(s.editing, cb.sync);
    if (why !== null) return keptInCode(c, why);
    const change = await changeOf(c, cb);
    if (change instanceof Response) return change;
    const after = await saveLogo(c.env, o, s.id, variant, checked);
    await recordSafely(c.env, o, s.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    return c.json({ system: systemFull(siteOrigin(c.env), (await getSystem(c.env.DB, o, s.slug)) ?? after ?? s) });
  } catch (err) {
    console.error("design system logo save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.delete("/api/design-systems/:slug/logo/:variant", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const variant = variantOf(c);
  if (variant === null) return apiError(c, 404, "not_found", "The logo variant is light or dark.");
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const cb = logoChangeBody(c, null);
    const why = codeModeRefusal(s.editing, cb.sync);
    if (why !== null) return keptInCode(c, why);
    const change = await changeOf(c, cb);
    if (change instanceof Response) return change;
    const removed = await removeLogo(c.env, o, s.id, variant);
    if (removed) await recordSafely(c.env, o, s.id, change);
    const after = await getSystem(c.env.DB, o, s.slug);
    return c.json({ ok: true, removed, system: systemFull(siteOrigin(c.env), after ?? s) });
  } catch (err) {
    console.error("design system logo remove failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** Everything in a system's export, with its logo bytes read from R2. */
async function exportZip(c: C, s: DesignSystem): Promise<Response> {
  const logos: Array<{ variant: "light" | "dark"; ref: LogoRef; bytes: Uint8Array }> = [];
  for (const variant of LOGO_VARIANTS) {
    const ref = s.logo[variant];
    if (ref === null) continue;
    const obj = await c.env.PAGES_BUCKET.get(ref.key);
    if (obj !== null) logos.push({ variant, ref, bytes: new Uint8Array(await obj.arrayBuffer()) });
  }
  // The file store's index and sections go in as text; its binaries stream from R2 (lib/design-zip.ts zipStream).
  const store = await loadStore(c.env, s, "").catch(() => EMPTY_STORE);
  const live = await liveExport(c.env, s.id);
  const mem = exportEntries({
    slug: s.slug, tokens: s.tokens, readme: s.readme, components: s.components, logos, source: s.source, updatedAt: s.updatedAt, live,
    store: { files: store.files, groups: store.groups, sections: store.sections, faces: fontFaceCss(s.id, store.files, "", "relative") },
  });
  const entries: StreamEntry[] = [
    ...mem.map(memEntry),
    ...storeBinaries(store.files).map((f) => ({ path: f.path, size: f.size, crc: f.crc32, open: async () => ((await c.env.PAGES_BUCKET.get(f.r2Key))?.body as ReadableStream<Uint8Array> | undefined) ?? null })),
  ];
  const zip = zipStream(entries);
  return new Response(zip.stream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(zip.length),
      "Content-Disposition": `attachment; filename="${s.slug}-design-system.zip"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

ds.get("/api/design-systems/:slug/export", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    return await exportZip(c, s);
  } catch (err) {
    console.error("design system export failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

const cssResponse = (css: string, cache: string) =>
  new Response(css, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": cache, "X-Content-Type-Options": "nosniff" } });

ds.get("/api/design-systems/:slug/tokens.css", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    return cssResponse(await tokensCssFor(c.env, s, siteOrigin(c.env)), "private, no-store");
  } catch (err) {
    console.error("design system css failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

const PREVIEW_DECK = `# Quarterly update

Q3 2026 · the numbers and what's next

---

## What we shipped

- Checkout in **two steps** instead of five
- A [new dashboard](#) for account managers
- 14 fixes from customer feedback

> "Support tickets halved." — a retail customer
`;

const PREVIEW_DOC = `# Monthly report

Prepared for Acme Co · 1 December 2026

## Summary

Visits grew **18%** on October, mostly from [search](#). Sign-ups followed, up 11%.

| | October | November |
| --- | ---: | ---: |
| Visits | 24,180 | 28,530 |
| Sign-ups | 612 | 680 |

> Next month: the pricing page, where most visitors leave.
`;

/** The dashboard's live preview: a sample deck or doc drawn by the real renderer in the system (with unsaved changes, if sent). */
ds.post("/api/design-systems/:slug/preview", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const draft = applyTokens(s.tokens, typeof b.change === "object" && b.change !== null ? b.change : {});
    if (!draft.ok) return apiError(c, 400, "invalid_input", draft.error, { field: draft.field });
    const saved = await brandForPublish(c.env, o, true, s.slug, typeof b.theme === "string" ? b.theme : null);
    const theme = pickTheme(draft.tokens, typeof b.theme === "string" ? b.theme : null);
    const deck = b.kind !== "doc";
    const page = renderMarkdownPage(deck ? PREVIEW_DECK : PREVIEW_DOC, {
      deck,
      brand: { settings: settingsFor(draft.tokens, theme.id), logo: saved.kind === "ok" ? saved.render.logo : null, fonts: systemFonts(draft.tokens), typeCss: { doc: typeCss(draft.tokens, "doc"), deck: typeCss(draft.tokens, "deck") } },
    });
    return c.json({ html: page.html, warnings: draft.warnings, vars: tokenVarsFor(draft.tokens, theme.id) });
  } catch (err) {
    console.error("design system preview failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// --- The brand book ----------------------------------------------------------------------

const BOOK_KEY = /^[A-Za-z0-9]{8,32}$/;
const bookNotFound = () =>
  new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/** An earlier version a book shows (?v=<n>, the owner only). */
type BookVersion = { n: number; at: number; by: string | null; via: string | null; note: string | null };

async function book(c: C): Promise<{ system: DesignSystem; owner: boolean; key: string; version: BookVersion | null } | Response> {
  const key = c.req.param("key") ?? "";
  if (!BOOK_KEY.test(key)) return bookNotFound();
  try {
    const found = await systemForBook(c.env.DB, key, owner(c));
    if (found === null) return bookNotFound();
    // ?v=<n>: that version of the book, read-only, for the owner only (lib/ds-versions.ts).
    const vq = c.req.query("v");
    if (vq === undefined) return { ...found, key, version: null };
    const viewer = owner(c);
    if (!found.owner || viewer === null || !/^[1-9][0-9]{0,8}$/.test(vq)) return bookNotFound();
    const got = await getSystemVersion(c.env, viewer, found.system.id, Number(vq));
    if (got === null) return bookNotFound();
    const snap = got.snapshot;
    const system: DesignSystem = { ...found.system, slug: snap.slug, tokens: snapshotTokens(snap), readme: snap.readme, components: snapshotComponents(snap), logo: snap.logo, share: snap.share, editing: snap.editing };
    return { system, owner: true, key, version: { n: got.version.n, at: got.version.createdAt, by: got.version.byName, via: got.version.via, note: got.version.message } };
  } catch (err) {
    console.error("brand book read failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

/** Headers every brand book file gets: never cached for others, never indexed, never framed elsewhere. */
function bookHeaders(type: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer", ...extra };
}

ds.get("/ds/:key", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  const s = b.system;
  // The file store (routes/design-files.ts): cover, sections, assets, fonts and the Files list.
  const store = await loadStore(c.env, s, "").catch((err) => { console.error("brand book files read failed", err); return EMPTY_STORE; });
  // Live components (routes/design-components.ts): their previews run in frames that report their height to a small script here.
  const live = await bookLive(c.env, siteOrigin(c.env), s, b.key).catch((err) => {
    console.error("brand book live components read failed", err);
    return null;
  });
  const nonce = live !== null && live.items.length > 0 ? makeNonce() : null;
  const html = bookHtml({
    key: b.key,
    slug: s.slug,
    tokens: s.tokens,
    readme: s.readme,
    components: s.components,
    logo: s.logo,
    systemId: s.id,
    isDefault: b.owner && s.isDefault,
    owner: b.owner,
    share: s.share,
    theme: c.req.query("theme") ?? null,
    updatedAt: s.updatedAt,
    // History (lib/ds-versions.ts): the stamp, "kept in code", and the version shown.
    lastChange: s.lastChange,
    editing: s.editing,
    version: b.version,
    store: { files: store.files, groups: store.groups, sections: store.sections, faces: store.faces, generated: generatedFiles("", b.key, s, store.faces) },
    live,
    scriptNonce: nonce,
  });
  return new Response(html, { headers: bookHeaders("text/html; charset=utf-8", { "Content-Security-Policy": nonce !== null ? bookCspWithScript(nonce) : BOOK_CSP, "X-Frame-Options": "SAMEORIGIN" }) });
});

ds.get("/ds/:key/README.md", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  return new Response(b.system.readme ?? `# ${b.system.tokens.name}\n`, { headers: bookHeaders("text/markdown; charset=utf-8", { "Content-Security-Policy": "default-src 'none'; sandbox" }) });
});

ds.get("/ds/:key/tokens.json", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  return new Response(JSON.stringify(tokensJson(b.system.tokens, { slug: b.system.slug, source: b.system.source }), null, 2), { headers: bookHeaders("application/json; charset=utf-8", { "Content-Security-Policy": "default-src 'none'; sandbox" }) });
});

ds.get("/ds/:key/tokens.css", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  return new Response(await tokensCssFor(c.env, b.system, siteOrigin(c.env)), { headers: bookHeaders("text/css; charset=utf-8") });
});

ds.get("/ds/:key/export.zip", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  try {
    return await exportZip(c, b.system);
  } catch (err) {
    console.error("brand book export failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
});

/**
 * A component's live preview: a document of its own, served with a CSP
 * that sandboxes it (no script, an opaque origin, no forms) and loads only
 * Google Fonts; the brand book frames it with sandbox="" too.
 */
ds.get("/ds/:key/components/:comp/preview", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  const comp = b.system.components.find((x) => x.slug === c.req.param("comp"));
  if (comp === undefined) return bookNotFound();
  return new Response(componentPreviewHtml(b.system.tokens, comp, c.req.query("theme")), {
    headers: bookHeaders("text/html; charset=utf-8", { "Content-Security-Policy": PREVIEW_CSP, "X-Frame-Options": "SAMEORIGIN", "Cross-Origin-Resource-Policy": "same-origin" }),
  });
});

/**
 * A logo as an earlier version kept it (?v=<n>, the owner only): the brand
 * book's Assets section in version view. Served as an image only, like
 * /brand/:kit/:variant: nosniff and a CSP that runs nothing.
 */
ds.get("/ds/:key/logo/:variant", rateLimit(TIERS.design_book), async (c) => {
  const variant = variantOf(c);
  if (variant === null || c.req.query("v") === undefined) return bookNotFound();
  const b = await book(c);
  if (b instanceof Response) return b;
  const ref = b.system.logo[variant];
  if (b.version === null || ref === null) return bookNotFound();
  const obj = await c.env.PAGES_BUCKET.get(ref.key);
  if (obj === null) return bookNotFound();
  return new Response(obj.body as ReadableStream, {
    headers: bookHeaders(ref.type, { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Cross-Origin-Resource-Policy": "same-origin" }),
  });
});

export { ds as designSystems, create as createDesignSystem, systemFull as designSystemFull };
