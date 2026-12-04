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
  systemByIdUnscoped,
  systemByShareToken,
  systemsByIds,
  updateSystem,
  type DesignSystem,
  type KitOwner,
  type Share,
} from "../lib/brand-store.ts";
import { importCss, importMarkdown, importUrl, SourceFetchError, tokensJsonChange, type ImportDraft } from "../lib/design-import.ts";
import { exportEntries, memEntry, storeBinaries, zipStream, type StreamEntry } from "../lib/design-zip.ts";
import { copyFiles, fontFaceCss, tokensCssWithFonts } from "../lib/ds-files.ts";
import { EMPTY_STORE, generatedFiles, loadStore, storeOut, tokensCssFor, uploadedFontNames } from "./design-files.ts";
import { bookHtml, PREVIEW_CSP } from "../lib/design-book.ts";
import { bookLive, liveSummary } from "./design-components.ts";
import { copyLive, liveExport } from "../lib/design-components-store.ts";
import { designActor, systemLevel, type DesignActor } from "../lib/design-access.ts";
import {
  PEOPLE_PER_REQUEST,
  PEOPLE_PER_SYSTEM,
  addPeople,
  bookViews,
  countBookView,
  levelAtLeast,
  listPeople,
  parsePersonRole,
  peopleCount,
  removePerson,
  setPersonRole,
  systemsSharedWith,
  type PersonRole,
  type SystemLevel,
} from "../lib/design-people.ts";
import {
  DS_REPLIES_PER_THREAD,
  DS_THREADS_PER_SYSTEM,
  THREAD_ID,
  deleteDsThread,
  dsCommentCounts,
  dsOpenCounts,
  dsThreadOut,
  getDsThread,
  insertDsReply,
  insertDsThread,
  listDsThreads,
  newReplyId,
  newThreadId,
  parseDsAnchor,
  parseDsStatus,
  setDsResolved,
  type DsAuthor,
} from "../lib/design-comments.ts";
import { askPrompts, bookCsp, newBookNonce, type BookPeople } from "../lib/design-book-people.ts";
import { BOOK_JS } from "../lib/design-book-script.ts";
import { COMMENT_WRITE_LIMITS, SPAM_COMMENT, commentIsSpam, parseBody, parseViewer } from "../lib/comments.ts";
import { isEmail, normalizeDomain, normalizeEmail, OPEN_DOMAINS } from "../lib/access-list.ts";
import { designSystemCommentEmail, designSystemSharedEmail, emailSenderFor } from "../lib/email-sender.ts";
import { reserveEmailSend } from "../lib/workspace-store.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { networkKey } from "../lib/visitor-key.ts";
import { requireCsrfHeader } from "../middleware/csrf.ts";
import { later } from "../lib/alert-events.ts";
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

const signIn = (c: C) => apiError(c, 401, "unauthorized", "Sign in to use design systems: they belong to an aired account.");

/**
 * Who's asking and whose systems they work with: the person, or the team
 * the request acts in (lib/design-access.ts). Signed out answers 401.
 */
async function actor(c: C): Promise<DesignActor | Response> {
  const a = await designActor(c);
  return a === null ? signIn(c) : a;
}

/** The signed-in caller's account still exists (deleting it removes their systems; a write racing it is undone by gone()). */
const accountExists = async (c: C, _o?: KitOwner): Promise<boolean> => {
  const uid = c.get("user")?.id;
  return uid !== undefined && (await loadUserRecord(c.env.PAGES_KV, uid)) !== null;
};
const gone = async (c: C, o: KitOwner): Promise<Response> => {
  if (o.kind === "user" && o.id === c.get("user")?.id) await deleteOwnerKits(c.env, o).catch((err) => console.error("design system cleanup after account deletion failed", err));
  return signIn(c);
};

/** What a level can't do, in words. */
function levelError(c: C, have: SystemLevel, need: SystemLevel): Response {
  if (need === "admin") return apiError(c, 403, "role_forbidden", have === "edit" ? "Only the owner (or a team's Owners and Admins) can do that: share it, choose the default, rename or delete it." : "You can view this design system but not change it.");
  return apiError(c, 403, "role_forbidden", "You can view this design system but not change it. Ask its owner to make you an editor.");
}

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

/** A system in a list: who it is, not everything in it. `ref` (ds_<id>) names it for anyone with access, whoever owns it. */
export function systemSummary(origin: string, s: DesignSystem) {
  return {
    id: s.id,
    ref: `ds_${s.id}`,
    slug: s.slug,
    name: s.tokens.name,
    is_default: s.isDefault,
    themes: s.tokens.themes.map((t) => t.id),
    counts: { colors: s.tokens.colors.length, type_styles: s.tokens.type.length, components: s.components.length },
    has_readme: s.readme !== null && s.readme.trim() !== "",
    logo: { light: logoOut(origin, s.id, "light", s.logo.light), dark: logoOut(origin, s.id, "dark", s.logo.dark) },
    share: s.share,
    link_comments: s.linkComments,
    owner: s.owner.kind === "user" ? { kind: "person" as const } : { kind: "workspace" as const, id: `ws_${s.owner.id}` },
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

/** How many systems the owner's plan keeps: a person's own plan, or a team workspace's (Team keeps Pro's). */
async function limitFor(c: C, o: KitOwner): Promise<number> {
  return (await getEntitlements(c.env, o.kind === "user" ? o.id : -o.id)).designSystems.systems;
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

/**
 * Systems shared with the caller by email (lib/design-people.ts), not their
 * own and not the acting team's: the "Shared with you" list. A team API key
 * never reaches them.
 */
async function sharedWithCaller(c: C, a: DesignActor): Promise<Array<{ system: DesignSystem; role: PersonRole }>> {
  if (c.get("via") === "key" && (c.get("keyWorkspace") ?? 0) !== 0) return [];
  const found = await systemsSharedWith(c.env.DB, c.get("user")?.email ?? null);
  if (found.length === 0) return [];
  const role = new Map(found.map((f) => [f.systemId, f.role]));
  const systems = await systemsByIds(c.env.DB, found.map((f) => f.systemId));
  const mine = (s: DesignSystem) => (s.owner.kind === "user" && s.owner.id === a.userId) || (s.owner.kind === a.owner.kind && s.owner.id === a.owner.id);
  return systems.filter((s) => !mine(s)).map((s) => ({ system: s, role: role.get(s.id) ?? "viewer" }));
}

ds.get("/api/design-systems", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const o = a.owner;
  c.header("Cache-Control", "private, no-store");
  try {
    const [systems, noDefault, limit, shared] = await Promise.all([listSystems(c.env.DB, o), noDefaultChosen(c.env.DB, o), limitFor(c, o), sharedWithCaller(c, a)]);
    const origin = siteOrigin(c.env);
    const { mode, advice } = defaultAdvice(systems, noDefault);
    const open = await dsOpenCounts(c.env.DB, [...systems.map((s) => s.id), ...shared.map((x) => x.system.id)]);
    return c.json({
      systems: systems.map((s) => ({ ...systemSummary(origin, s), comments_open: open.get(s.id) ?? 0 })),
      default: systems.find((s) => s.isDefault)?.slug ?? null,
      default_mode: mode,
      // Whose default it is: a team's (Claude calls it the organization's default) or the person's own.
      default_scope: o.kind === "workspace" ? "workspace" : "person",
      advice,
      limit,
      workspace: a.workspace === null ? null : { id: `ws_${a.workspace.id}`, slug: a.workspace.slug, name: a.workspace.name, role: a.role },
      can: { create: levelAtLeast(a.level, "edit"), set_default: a.level === "admin" },
      shared: shared.map((x) => ({ ...systemSummary(origin, x.system), is_default: false, role: x.role, comments_open: open.get(x.system.id) ?? 0, book_url: bookUrl(origin, x.system) })),
    });
  } catch (err) {
    console.error("design system list failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.post("/api/design-systems/default", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const o = a.owner;
  if (a.level !== "admin") return apiError(c, 403, "role_forbidden", `Only Owners and Admins choose ${a.workspace?.name ?? "the team"}'s default design system.`);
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

/** Making a system in the acting owner needs edit there (a team's Viewers can't). */
const createForbidden = (c: C, a: DesignActor): Response | null =>
  levelAtLeast(a.level, "edit") ? null : apiError(c, 403, "role_forbidden", `Viewers can't make design systems in ${a.workspace?.name ?? "this team"}. Ask an admin for a Member seat.`);

ds.post("/api/design-systems", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const o = a.owner;
  const denied = createForbidden(c, a);
  if (denied !== null) return denied;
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
    if (b.make_default === true && a.level === "admin") await setDefault(c.env.DB, o, made.system.id);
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
  const a = await actor(c);
  if (a instanceof Response) return a;
  const o = a.owner;
  const denied = createForbidden(c, a);
  if (denied !== null) return denied;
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
    if (b.make_default === true && a.level === "admin") await setDefault(c.env.DB, o, made.system.id);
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

/** A `ds_<id>` reference: a system by id, for anyone with access to it (people it's shared with, a team's members). */
const REF = /^ds_([A-Za-z0-9]{8,32})$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

type Target = { system: DesignSystem; level: SystemLevel; owner: KitOwner };

/**
 * The system the path names, and the caller's level on it, if at least
 * `need`. A slug is looked up in the acting owner's systems (the person's,
 * or the team's), with the caller's level there; a ds_<id> reference finds
 * any system and checks access to it (lib/design-access.ts systemLevel).
 * No access answers 404, like a missing one; too little answers 403. Writes
 * then go through the system's own owner, so every query stays scoped.
 */
async function target(c: C, a: DesignActor, need: SystemLevel): Promise<Target | Response> {
  const raw = c.req.param("slug") ?? "";
  const ref = REF.exec(raw);
  if (ref !== null) {
    const s = await systemByIdUnscoped(c.env.DB, ref[1]!);
    const level = s === null ? null : await systemLevel(c, s);
    if (s === null || level === null) return apiError(c, 404, "not_found", "No design system by that reference, or it isn't shared with you.");
    if (!levelAtLeast(level, need)) return levelError(c, level, need);
    return { system: s, level, owner: s.owner };
  }
  if (!SLUG.test(raw)) return apiError(c, 404, "not_found", "No design system by that name.");
  const s = await getSystem(c.env.DB, a.owner, raw);
  if (s === null) return apiError(c, 404, "not_found", a.workspace !== null ? `${a.workspace.name} has no design system called "${raw}".` : `You have no design system called "${raw}".`);
  if (!levelAtLeast(a.level, need)) return levelError(c, a.level, need);
  return { system: s, level: a.level, owner: s.owner };
}

ds.get("/api/design-systems/:slug", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  c.header("Cache-Control", "private, no-store");
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    const s = t.system;
    const canEdit = levelAtLeast(t.level, "edit");
    const origin = siteOrigin(c.env);
    // The file store (routes/design-files.ts): files with links, fonts with their @font-face links, sections' text.
    const store = await loadStore(c.env, s, origin).catch((err) => { console.error("design system files read failed", err); return EMPTY_STORE; });
    // Live components (routes/design-components.ts): the bundle, each component's summary, props and usage.
    const live = await liveSummary(c.env, origin, s).catch((err) => {
      console.error("design system live components read failed", err);
      return null;
    });
    const [views, comments] = canEdit ? await Promise.all([bookViews(c.env.DB, s.id, Date.now()), dsCommentCounts(c.env.DB, s.id)]) : [null, null];
    return c.json({
      system: { ...systemFull(origin, s), tokens_css: tokensCssWithFonts(s.tokens, store.faces), ...storeOut(origin, s, store), ...(live !== null ? { live } : {}) },
      access: { level: t.level, can_edit: canEdit, can_admin: t.level === "admin" },
      ...(canEdit ? { stats: { views_30d: views, comments } } : {}),
    });
  } catch (err) {
    console.error("design system read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.patch("/api/design-systems/:slug", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const logos = inlineLogos(b);
  if (!logos.ok) return apiError(c, 400, "invalid_input", logos.error, { field: logos.field });
  if (b.new_slug !== undefined && !validSlug(b.new_slug)) return apiError(c, 400, "invalid_input", "new_slug must be 1 to 40 lowercase letters, digits and dashes, and not a reserved word.", { field: "new_slug" });
  if (b.share !== undefined && b.share !== "private" && b.share !== "people" && b.share !== "link") return apiError(c, 400, "invalid_input", 'share is "private" (only you, or your team), "people" (also the people you invited) or "link" (also anyone with the link, read-only).', { field: "share" });
  if (b.link_comments !== undefined && typeof b.link_comments !== "boolean") return apiError(c, 400, "invalid_input", "link_comments is true (anyone with the link can comment) or false.", { field: "link_comments" });
  if (b.editing !== undefined && b.editing !== "page" && b.editing !== "code") return apiError(c, 400, "invalid_input", 'editing is "page" (edited here) or "code" (kept in a repository: read-only here).', { field: "editing" });
  // Sharing, the default, the slug and where it's edited are the owner's (a team's Owners and Admins); editors change what's in it.
  const adminOnly = b.share !== undefined || b.link_comments !== undefined || b.make_default === true || b.new_slug !== undefined || b.editing !== undefined;
  try {
    const t = await target(c, a, adminOnly ? "admin" : "edit");
    if (t instanceof Response) return t;
    const s = t.system;
    const o = t.owner;
    if (!(await accountExists(c, o))) return signIn(c);
    // Kept in code: content changes need sync: true, unless this turns the mode off.
    if (b.editing !== "page" && Object.keys(b).some((k) => !CONTROL_KEYS.has(k))) {
      const why = codeModeRefusal(s.editing, b.sync);
      if (why !== null) return keptInCode(c, why);
    }
    const change = await changeOf(c, b);
    if (change instanceof Response) return change;
    // "people" with nobody on the list is just private.
    if (b.share === "people" && (await peopleCount(c.env.DB, s.id)) === 0) b.share = "private";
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
        ...(b.share === "link" ? { share: "link" as const, shareToken: s.shareToken ?? newShareToken() } : b.share === "private" || b.share === "people" ? { share: b.share as Share } : {}),
        ...(typeof b.link_comments === "boolean" ? { linkComments: b.link_comments } : {}),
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
  const a = await actor(c);
  if (a instanceof Response) return a;
  try {
    const t = await target(c, a, "admin");
    if (t instanceof Response) return t;
    const s = t.system;
    const o = t.owner;
    await deleteSystem(c.env, o, s.id);
    const systems = await listSystems(c.env.DB, o);
    return c.json({ ok: true, deleted: s.slug, default: systems.find((x) => x.isDefault)?.slug ?? null });
  } catch (err) {
    console.error("design system delete failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.post("/api/design-systems/:slug/duplicate", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  // The copy goes to the acting owner (the person, or the team), so making it needs edit there.
  const o = a.owner;
  const denied = createForbidden(c, a);
  if (denied !== null) return denied;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const t = await target(c, a, "edit");
    if (t instanceof Response) return t;
    const s = t.system;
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
  const a = await actor(c);
  if (a instanceof Response) return a;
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
    if (!(await accountExists(c))) return signIn(c);
    const t = await target(c, a, "edit");
    if (t instanceof Response) return t;
    const s = t.system;
    const o = t.owner;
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
  const a = await actor(c);
  if (a instanceof Response) return a;
  const variant = variantOf(c);
  if (variant === null) return apiError(c, 404, "not_found", "The logo variant is light or dark.");
  try {
    const t = await target(c, a, "edit");
    if (t instanceof Response) return t;
    const s = t.system;
    const o = t.owner;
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
  const a = await actor(c);
  if (a instanceof Response) return a;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return await exportZip(c, t.system);
  } catch (err) {
    console.error("design system export failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

const cssResponse = (css: string, cache: string) =>
  new Response(css, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": cache, "X-Content-Type-Options": "nosniff" } });

ds.get("/api/design-systems/:slug/tokens.css", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return cssResponse(await tokensCssFor(c.env, t.system, siteOrigin(c.env)), "private, no-store");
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
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    const s = t.system;
    const o = t.owner;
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

/** An earlier version a book shows (?v=<n>, for people who can edit the system). */
type BookVersion = { n: number; at: number; by: string | null; via: string | null; note: string | null };

/**
 * The system a book key opens, and who's looking:
 *   - a share token (while shared by link): anyone, read-only; a signed-in
 *     caller with more (the owner, a team member, an invited person) keeps it;
 *   - the system's id: only someone with access (lib/design-access.ts), signed in.
 * `owner` is admin (the owner, a team's Owners and Admins). Anything else
 * answers 404, like a missing book. `signInPage`: a signed-out visit by id
 * gets a page asking them to sign in instead (whatever the key, so it
 * doesn't tell whether the book exists). `?v=<n>` shows that version,
 * read-only, to people who can edit it (lib/ds-versions.ts); anyone else
 * gets a 404.
 */
export type BookAccess = { system: DesignSystem; owner: boolean; key: string; level: SystemLevel | null; viaLink: boolean; version: BookVersion | null };

async function book(c: C, opts: { signInPage?: boolean } = {}): Promise<BookAccess | Response> {
  const key = c.req.param("key") ?? "";
  if (!BOOK_KEY.test(key)) return bookNotFound();
  const user = c.get("user");
  try {
    let found: Omit<BookAccess, "version">;
    const shared = await systemByShareToken(c.env.DB, key);
    if (shared !== null) {
      const level = user === null || user === undefined ? null : await systemLevel(c, shared);
      found = { system: shared, owner: level === "admin", key, level, viaLink: true };
    } else {
      if (user === null || user === undefined) return opts.signInPage === true ? bookSignIn(key) : bookNotFound();
      const s = await systemByIdUnscoped(c.env.DB, key);
      const level = s === null ? null : await systemLevel(c, s);
      if (s === null || level === null) return bookNotFound();
      found = { system: s, owner: level === "admin", key, level, viaLink: false };
    }
    const vq = c.req.query("v");
    if (vq === undefined) return { ...found, version: null };
    if (!levelAtLeast(found.level, "edit") || !/^[1-9][0-9]{0,8}$/.test(vq)) return bookNotFound();
    const got = await getSystemVersion(c.env, found.system.owner, found.system.id, Number(vq));
    if (got === null) return bookNotFound();
    const snap = got.snapshot;
    const system: DesignSystem = { ...found.system, slug: snap.slug, tokens: snapshotTokens(snap), readme: snap.readme, components: snapshotComponents(snap), logo: snap.logo, share: snap.share, editing: snap.editing };
    return { ...found, system, version: { n: got.version.n, at: got.version.createdAt, by: got.version.byName, via: got.version.via, note: got.version.message } };
  } catch (err) {
    console.error("brand book read failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

/** A signed-out visit to a book by id: sign in (an email code works) and come back. */
function bookSignIn(key: string): Response {
  const back = `/auth/login?return=${encodeURIComponent(`/ds/${key}`)}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Sign in · aired</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f7f7f8;color:#111113}@media (prefers-color-scheme:dark){body{background:#0a0a0b;color:#ededef}.card{background:#111113!important;border-color:#26262a!important}}
.card{max-width:380px;margin:16px;padding:28px;background:#fff;border:1px solid #e4e4e7;border-radius:14px}h1{font-size:19px;margin:0 0 8px}p{margin:0 0 18px;color:#5b5b63}a.btn{display:inline-block;padding:9px 16px;border-radius:9px;background:#1971c2;color:#fff;text-decoration:none;font-weight:500}</style></head>
<body><main class="card"><h1>Sign in to open this design system</h1><p>It was shared with specific people. Sign in to aired with the email it was shared with. An email code works; you don't need a password.</p><a class="btn" href="${back}">Sign in</a></main></body></html>`;
  return new Response(html, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
}

/** Headers every brand book file gets: never cached for others, never indexed, never framed elsewhere. */
function bookHeaders(type: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer", ...extra };
}

ds.get("/ds/:key", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c, { signInPage: true });
  if (b instanceof Response) return b;
  const s = b.system;
  // The file store (routes/design-files.ts): cover, sections, assets, fonts and the Files list.
  const store = await loadStore(c.env, s, "").catch((err) => { console.error("brand book files read failed", err); return EMPTY_STORE; });
  // Live components (routes/design-components.ts): their previews run in frames that report their height to the book's script.
  const live = await bookLive(c.env, siteOrigin(c.env), s, b.key).catch((err) => {
    console.error("brand book live components read failed", err);
    return null;
  });
  const origin = new URL(c.req.url).origin;
  let threads: ReturnType<typeof dsThreadOut>[] = [];
  try {
    threads = (await listDsThreads(c.env.DB, s.id, "all")).map((t) => dsThreadOut(t.thread, t.replies, levelAtLeast(b.level, "edit")));
  } catch (err) {
    console.error("brand book comments read failed", err);
  }
  const canEdit = levelAtLeast(b.level, "edit");
  // One nonce for the page's scripts: the people script and, with live previews, the frame script (one CSP, bookCsp).
  const nonce = newBookNonce();
  const people: BookPeople = {
    nonce,
    key: b.key,
    level: b.level,
    viaLink: b.viaLink,
    signedIn: c.get("user") !== null && c.get("user") !== undefined,
    linkComments: s.linkComments,
    threads,
    ask: askPrompts({
      name: s.tokens.name,
      // The owner and a team name it by slug; invited people by its ds_ reference (the slug is the owner's).
      ref: b.level !== null && (b.level === "admin" || s.owner.kind === "workspace" || (s.owner.kind === "user" && s.owner.id === c.get("user")?.id)) ? s.slug : `ds_${s.id}`,
      bookUrl: `${origin}/ds/${b.key}`,
      share: s.share,
      member: b.level !== null,
    }),
  };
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
    scriptNonce: live !== null && live.items.length > 0 ? nonce : null,
    people,
    editHref: canEdit && !b.owner ? `/dashboard#brand/ds_${s.id}` : null,
  });
  // Views from people who can edit it (the owner, a team's Members and Admins, invited editors) aren't counted.
  if (!canEdit && b.version === null) later(c, countBookView(c.env.DB, s.id, Date.now()));
  return new Response(html, { headers: bookHeaders("text/html; charset=utf-8", { "Content-Security-Policy": bookCsp(nonce, `${origin}/ds/${b.key}/comments/`), "X-Frame-Options": "SAMEORIGIN" }) });
});

/** The book's one script (lib/design-book-script.ts): the same for every book, allowed by each page's nonce. */
ds.get("/ds/assets/book.js", (c) =>
  new Response(BOOK_JS, {
    headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" },
  }),
);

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


// --- Sharing with people (lib/design-people.ts) --------------------------------------
//
//   GET    /api/design-systems/:slug/people   who it's shared with, the mode and the link (edit)
//   POST   /api/design-systems/:slug/people   {emails, role?, notify?}: share with people and @domains (admin)
//   PATCH  /api/design-systems/:slug/people   {email, role}: change someone's role (admin)
//   DELETE /api/design-systems/:slug/people   {email}: take someone off; their access ends at once (admin)
//
// Invite emails go out only from the website (a cookie session), at most
// EMAILS_PER_SENDER_PER_DAY a day, like page shares; an API key, the CLI or
// an AI app adds the people and says to send them the link.

function peopleOut(origin: string, s: DesignSystem, people: Awaited<ReturnType<typeof listPeople>>) {
  return {
    share: s.share,
    link_comments: s.linkComments,
    share_url: shareUrl(origin, s),
    book_url: bookUrl(origin, s),
    people: people.map((p) => ({ email: p.email, role: p.role, invited_at: new Date(p.createdAt).toISOString() })),
    limit: PEOPLE_PER_SYSTEM,
  };
}

/** Emails and @domains from a string ("a@x.com, @client.com") or a list, checked like "only these people" lists. */
function parseEntries(v: unknown): { ok: true; entries: string[] } | { ok: false; error: string } {
  const raw = typeof v === "string" ? v.split(/[\s,;]+/) : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
  if (raw === null) return { ok: false, error: 'emails is a list of addresses (or "@client.com" for everyone there), or one string of them.' };
  const out = new Set<string>();
  for (const r of raw) {
    const t = r.trim();
    if (t === "") continue;
    if (t.startsWith("@")) {
      const d = normalizeDomain(t);
      if (d === null) return { ok: false, error: `${t.slice(0, 80)} isn't a domain. Write it like @client.com` };
      if (OPEN_DOMAINS.has(d)) return { ok: false, error: `@${d} would let anyone with an address there in. List the people instead.` };
      out.add(`@${d}`);
    } else {
      const e = normalizeEmail(t);
      if (!isEmail(e)) return { ok: false, error: `${t.slice(0, 80)} isn't an email address.` };
      out.add(e);
    }
  }
  if (out.size === 0) return { ok: false, error: "Add at least one email address." };
  if (out.size > PEOPLE_PER_REQUEST) return { ok: false, error: `Add at most ${PEOPLE_PER_REQUEST} at a time.` };
  return { ok: true, entries: [...out] };
}

/** One entry from a body's `email`: an address or "@domain", normalized. */
function oneEntry(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.startsWith("@")) {
    const d = normalizeDomain(t);
    return d === null ? null : `@${d}`;
  }
  const e = normalizeEmail(t);
  return isEmail(e) ? e : null;
}

ds.get("/api/design-systems/:slug/people", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  c.header("Cache-Control", "private, no-store");
  try {
    const t = await target(c, a, "edit");
    if (t instanceof Response) return t;
    return c.json(peopleOut(siteOrigin(c.env), t.system, await listPeople(c.env.DB, t.system.id)));
  } catch (err) {
    console.error("design system people read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.post("/api/design-systems/:slug/people", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const parsed = parseEntries(b.emails ?? b.email);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: "emails" });
  const role: PersonRole | null = b.role === undefined ? "viewer" : parsePersonRole(b.role);
  if (role === null) return apiError(c, 400, "invalid_input", 'role is "viewer" (opens the brand book and comments) or "editor" (also changes it).', { field: "role" });
  try {
    const t = await target(c, a, "admin");
    if (t instanceof Response) return t;
    const s = t.system;
    const now = Date.now();
    const result = await addPeople(c.env.DB, s.id, parsed.entries.map((email) => ({ email, role })), a.userId, now);
    if (result.added.length === 0 && result.changed.length === 0) return apiError(c, 409, "limit_reached", `A design system can be shared with at most ${PEOPLE_PER_SYSTEM} people and domains. Remove someone first.`);
    // Adding people to a private system shares it with them.
    if (s.share === "private") await updateSystem(c.env.DB, t.owner, s.id, { share: "people" }, now);
    const origin = siteOrigin(c.env);
    const emailed: string[] = [];
    const notEmailed: string[] = [];
    const sender = emailSenderFor(c.env);
    const fromWebsite = c.get("via") === "cookie";
    for (const email of result.added) {
      if (email.startsWith("@")) continue;
      if (b.notify === false || !fromWebsite || sender === null || !(await reserveEmailSend(c.env.DB, a.userId, "share", now))) { notEmailed.push(email); continue; }
      emailed.push(email);
      later(c, sender.send(designSystemSharedEmail({ to: email, system: s.tokens.name, role, link: bookUrl(origin, s) })));
    }
    const after = (await systemByIdUnscoped(c.env.DB, s.id)) ?? s;
    return c.json({
      ...peopleOut(origin, after, await listPeople(c.env.DB, s.id)),
      added: result.added,
      changed: result.changed,
      not_added: result.full,
      emailed,
      not_emailed: notEmailed,
      ...(notEmailed.length > 0 ? { message: `No email went to ${notEmailed.join(", ")}. Send them the link: ${bookUrl(origin, s)} (they sign in with that address).` } : {}),
    });
  } catch (err) {
    console.error("design system share failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.patch("/api/design-systems/:slug/people", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const email = oneEntry(b.email);
  if (email === null) return apiError(c, 400, "invalid_input", "email is the address (or @domain) to change.", { field: "email" });
  const role = parsePersonRole(b.role);
  if (role === null) return apiError(c, 400, "invalid_input", 'role is "viewer" or "editor".', { field: "role" });
  try {
    const t = await target(c, a, "admin");
    if (t instanceof Response) return t;
    if (!(await setPersonRole(c.env.DB, t.system.id, email, role))) return apiError(c, 404, "not_found", `${email} isn't on this design system's list.`, { field: "email" });
    return c.json(peopleOut(siteOrigin(c.env), t.system, await listPeople(c.env.DB, t.system.id)));
  } catch (err) {
    console.error("design system role change failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

ds.delete("/api/design-systems/:slug/people", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  const email = oneEntry(b.email);
  if (email === null) return apiError(c, 400, "invalid_input", "email is the address (or @domain) to remove.", { field: "email" });
  try {
    const t = await target(c, a, "admin");
    if (t instanceof Response) return t;
    const s = t.system;
    if (!(await removePerson(c.env.DB, s.id, email))) return apiError(c, 404, "not_found", `${email} isn't on this design system's list.`, { field: "email" });
    // The last person gone from a "people" system leaves it private.
    if (s.share === "people" && (await peopleCount(c.env.DB, s.id)) === 0) await updateSystem(c.env.DB, t.owner, s.id, { share: "private" });
    const after = (await systemByIdUnscoped(c.env.DB, s.id)) ?? s;
    return c.json({ ...peopleOut(siteOrigin(c.env), after, await listPeople(c.env.DB, s.id)), removed: email });
  } catch (err) {
    console.error("design system unshare failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// --- Comments (lib/design-comments.ts) ------------------------------------------------
//
// For agents and the CLI (signed in, any credential), by slug or ds_ reference:
//   GET    /api/design-systems/:slug/comments?status=open|resolved|all   (view)
//   POST   /api/design-systems/:slug/comments                 {body, anchor?: {section, name?}} (view)
//   POST   /api/design-systems/:slug/comments/:thread/replies {body} (view)
//   POST   /api/design-systems/:slug/comments/:thread/resolve {resolved?: true|false} (edit)
//   DELETE /api/design-systems/:slug/comments/:thread          (admin)
// For the brand book's script, by book key (a share token or the id), JSON
// with the X-Aired-Request header:
//   GET  /ds/:key/comments/list
//   POST /ds/:key/comments/new|reply|resolve|delete

const threadNotFound = (c: C) => apiError(c, 404, "not_found", "Comment not found.");

/** Who's writing: the caller's account when they have a level; else a link visitor's name and email. */
function authorFor(c: C, level: SystemLevel | null, b: Record<string, unknown>): DsAuthor | Response {
  const user = c.get("user");
  if (level !== null && user !== null && user !== undefined) return { userId: user.id, name: user.name ?? `@${user.login}` };
  const who = parseViewer(b.name, b.email);
  if (!who.ok) return apiError(c, 400, "invalid_input", who.error, { field: who.field });
  return { userId: null, name: who.name, email: who.email };
}

/** Write limits for comments, per network and per system, the same as page comments'. */
async function underCommentLimits(c: C, systemId: string, now: number): Promise<boolean> {
  const net = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  return (
    (await takeDurableSlot(c.env.DB, `dscm:np:${systemId}:${net}`, COMMENT_WRITE_LIMITS.networkPage, now)) &&
    (await takeDurableSlot(c.env.DB, `dscm:n:${net}`, COMMENT_WRITE_LIMITS.network, now)) &&
    (await takeDurableSlot(c.env.DB, `dscm:s:${systemId}`, COMMENT_WRITE_LIMITS.page, now))
  );
}

const SECTION_NAMES: Record<string, string> = { overview: "Overview", colors: "Colors", typography: "Typography", spacing: "Spacing", radius: "Corner radius", shadows: "Shadows", components: "Components", assets: "Assets", files: "Files" };

/**
 * Tell the system's owner (a team's primary owner) about a comment someone
 * else left: at most one email per system every 15 minutes, saying where,
 * not what. Never for the owner's (or an admin's) own comments.
 */
async function notifyOwner(c: C, s: DesignSystem, section: string, reply: boolean, now: number): Promise<void> {
  const sender = emailSenderFor(c.env);
  if (sender === null) return;
  let uid: number | null = s.owner.kind === "user" ? s.owner.id : null;
  if (s.owner.kind === "workspace") {
    const w = await c.env.DB.prepare("SELECT primary_owner_id FROM workspaces WHERE id = ? AND deleted_at IS NULL").bind(s.owner.id).first<{ primary_owner_id: number }>();
    uid = w?.primary_owner_id ?? null;
  }
  if (uid === null) return;
  const rec = await loadUserRecord(c.env.PAGES_KV, uid);
  const to = rec?.email ?? null;
  if (to === null || !isEmail(normalizeEmail(to)) || to.endsWith("noreply.github.com")) return;
  if (!(await takeDurableSlot(c.env.DB, `dsnotify:${s.id}`, { limit: 1, windowSeconds: 15 * 60 }, now))) return;
  await sender.send(designSystemCommentEmail({ to, system: s.tokens.name, where: SECTION_NAMES[section] ?? section, link: bookUrl(siteOrigin(c.env), s), reply }));
}

type CommentWrite =
  | { kind: "new"; anchor: unknown; body: unknown }
  | { kind: "reply"; thread: unknown; body: unknown };

/** A new thread or reply, by anyone who may post (canPost), checked and limited. */
async function writeComment(c: C, s: DesignSystem, level: SystemLevel | null, canPost: boolean, w: CommentWrite, b: Record<string, unknown>): Promise<Response> {
  if (!canPost) return apiError(c, 403, "comments_closed", "Only the owner, their team and people it's shared with can comment here.");
  const body = parseBody(w.body);
  if (!body.ok) return apiError(c, 400, "invalid_input", body.error, { field: body.field });
  const author = authorFor(c, level, b);
  if (author instanceof Response) return author;
  if (commentIsSpam(body.body, author.name ?? "")) return apiError(c, 400, "spam", SPAM_COMMENT);
  const now = Date.now();
  if (!(await underCommentLimits(c, s.id, now))) return apiError(c, 429, "rate_limited", "Too many comments from here. Try again later.");
  const full = levelAtLeast(level, "edit");
  if (w.kind === "new") {
    const anchor = parseDsAnchor(w.anchor);
    if (!anchor.ok) return apiError(c, 400, "invalid_input", anchor.error, { field: anchor.field });
    const t = await insertDsThread(c.env.DB, { id: newThreadId(), systemId: s.id, anchor: anchor.anchor, author, body: body.body, now }, DS_THREADS_PER_SYSTEM);
    if (t === null) return apiError(c, 409, "limit_reached", `This design system has ${DS_THREADS_PER_SYSTEM} comments, the most it can hold. Resolve and delete some first.`);
    if (level !== "admin") later(c, notifyOwner(c, s, anchor.anchor.section, false, now));
    return c.json({ thread: dsThreadOut(t, [], full) }, 201);
  }
  const tid = typeof w.thread === "string" ? w.thread : "";
  if (!THREAD_ID.test(tid)) return threadNotFound(c);
  const thread = await getDsThread(c.env.DB, s.id, tid);
  if (thread === null) return threadNotFound(c);
  const r = await insertDsReply(c.env.DB, { id: newReplyId(), threadId: tid, systemId: s.id, author, body: body.body, now }, DS_REPLIES_PER_THREAD);
  if (r === null) return apiError(c, 409, "limit_reached", `This thread has ${DS_REPLIES_PER_THREAD} replies, the most it can hold.`);
  if (level !== "admin") later(c, notifyOwner(c, s, thread.section, true, now));
  const after = (await listDsThreads(c.env.DB, s.id, "all")).find((x) => x.thread.id === tid);
  return c.json({ reply: { id: r.id, body: r.body, created_at: new Date(r.createdAt).toISOString() }, thread: after ? dsThreadOut(after.thread, after.replies, full) : null }, 201);
}

async function resolveComment(c: C, s: DesignSystem, level: SystemLevel | null, thread: unknown, resolved: boolean): Promise<Response> {
  if (!levelAtLeast(level, "edit")) return apiError(c, 403, "role_forbidden", "Only people who can edit this design system can resolve comments.");
  const tid = typeof thread === "string" ? thread : "";
  if (!THREAD_ID.test(tid)) return threadNotFound(c);
  const t = await setDsResolved(c.env.DB, s.id, tid, resolved ? { userId: c.get("user")!.id, now: Date.now() } : null);
  if (t === null) return threadNotFound(c);
  const after = (await listDsThreads(c.env.DB, s.id, "all")).find((x) => x.thread.id === tid);
  return c.json({ thread: after ? dsThreadOut(after.thread, after.replies, true) : dsThreadOut(t, [], true) });
}

async function deleteComment(c: C, s: DesignSystem, level: SystemLevel | null, thread: unknown): Promise<Response> {
  if (level !== "admin") return apiError(c, 403, "role_forbidden", "Only the owner (or a team's Owners and Admins) can delete comments.");
  const tid = typeof thread === "string" ? thread : "";
  if (!THREAD_ID.test(tid) || !(await deleteDsThread(c.env.DB, s.id, tid))) return threadNotFound(c);
  return c.json({ ok: true, deleted: tid });
}

async function listComments(c: C, s: DesignSystem, level: SystemLevel | null, statusRaw: string | undefined): Promise<Response> {
  const status = parseDsStatus(statusRaw);
  if (status === null) return apiError(c, 400, "invalid_input", "status is open, resolved or all.", { field: "status" });
  c.header("Cache-Control", "private, no-store");
  const [threads, counts] = await Promise.all([listDsThreads(c.env.DB, s.id, status), dsCommentCounts(c.env.DB, s.id)]);
  return c.json({ slug: s.slug, ref: `ds_${s.id}`, name: s.tokens.name, status, counts, threads: threads.map((t) => dsThreadOut(t.thread, t.replies, levelAtLeast(level, "edit"))) });
}

const commentsFailed = (c: C, err: unknown) => {
  console.error("design system comments failed", err);
  return apiError(c, 503, "unavailable", UNAVAILABLE);
};

ds.get("/api/design-systems/:slug/comments", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return await listComments(c, t.system, t.level, c.req.query("status"));
  } catch (err) {
    return commentsFailed(c, err);
  }
});

ds.post("/api/design-systems/:slug/comments", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return await writeComment(c, t.system, t.level, true, { kind: "new", anchor: b.anchor, body: b.body }, b);
  } catch (err) {
    return commentsFailed(c, err);
  }
});

ds.post("/api/design-systems/:slug/comments/:thread/replies", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return await writeComment(c, t.system, t.level, true, { kind: "reply", thread: c.req.param("thread"), body: b.body }, b);
  } catch (err) {
    return commentsFailed(c, err);
  }
});

ds.post("/api/design-systems/:slug/comments/:thread/resolve", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const b = await readJson(c);
  if (b instanceof Response) return b;
  if (b.resolved !== undefined && typeof b.resolved !== "boolean") return apiError(c, 400, "invalid_input", "resolved is true (resolve) or false (reopen).", { field: "resolved" });
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return await resolveComment(c, t.system, t.level, c.req.param("thread"), b.resolved !== false);
  } catch (err) {
    return commentsFailed(c, err);
  }
});

ds.delete("/api/design-systems/:slug/comments/:thread", rateLimit(TIERS.design), async (c) => {
  const a = await actor(c);
  if (a instanceof Response) return a;
  try {
    const t = await target(c, a, "view");
    if (t instanceof Response) return t;
    return await deleteComment(c, t.system, t.level, c.req.param("thread"));
  } catch (err) {
    return commentsFailed(c, err);
  }
});

/** The book script's JSON body: JSON only (a cross-site form can't send it without a CORS preflight), up to 16 KB. */
async function bookJson(c: C): Promise<Record<string, unknown> | Response> {
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return apiError(c, 415, "unsupported_media_type", "Send JSON.");
  const text = await c.req.text();
  if (text.length > 16 * 1024) return apiError(c, 413, "payload_too_large", "That comment is too long.");
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return apiError(c, 400, "invalid_json", "Send a JSON object.");
}

const bookCanPost = (b: BookAccess): boolean => b.level !== null || (b.viaLink && b.system.linkComments);

ds.get("/ds/:key/comments/list", rateLimit(TIERS.design_book), async (c) => {
  const b = await book(c);
  if (b instanceof Response) return b;
  try {
    return await listComments(c, b.system, b.level, "all");
  } catch (err) {
    return commentsFailed(c, err);
  }
});

ds.post("/ds/:key/comments/:action", rateLimit(TIERS.design_book), requireCsrfHeader, async (c) => {
  const action = c.req.param("action");
  if (action !== "new" && action !== "reply" && action !== "resolve" && action !== "delete") return bookNotFound();
  const b = await book(c);
  if (b instanceof Response) return b;
  const body = await bookJson(c);
  if (body instanceof Response) return body;
  try {
    if (action === "new") return await writeComment(c, b.system, b.level, bookCanPost(b), { kind: "new", anchor: body.anchor, body: body.body }, body);
    if (action === "reply") return await writeComment(c, b.system, b.level, bookCanPost(b), { kind: "reply", thread: body.thread, body: body.body }, body);
    if (action === "resolve") return await resolveComment(c, b.system, b.level, body.thread, body.resolved !== false);
    return await deleteComment(c, b.system, b.level, body.thread);
  } catch (err) {
    return commentsFailed(c, err);
  }
});

export { ds as designSystems, create as createDesignSystem, systemFull as designSystemFull };
