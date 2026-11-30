import { Hono, type Context } from "hono";
import { setOf } from "../lib/site-store.ts";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { getEntitlements } from "../lib/entitlements.js";
import { refreshShot } from "../lib/og-render.js";
import { updatePage, type LoadedPage } from "../lib/page-write.ts";
import { contentFields, kindOf, readSidecar } from "../lib/page-content.ts";
import {
  cleanMessage,
  getVersion,
  listVersions,
  nextVersionNumber,
  readVersionContent,
  recordLiveRow,
  setVersionMessage,
  versionOut,
  type PageVersion,
} from "../lib/page-versions.ts";
import { diffVersions, type DiffSide } from "../lib/version-diff.ts";
import { inlineForeignLogos } from "../lib/transfer-brand.ts";
import { ALWAYS_KEEP, MESSAGE_MAX, retentionText, VERSION_LIMITS } from "../lib/version-limits.ts";
import { authorOf, ownerAccess, pageFor, replaceRefusal, sentUpdateToken } from "../lib/pages-service.ts";

/**
 * Page history, beside the page routes in api.ts (lib/page-versions.ts):
 * - GET  /api/pages/:id/versions              every version kept, newest first, and what the plan keeps
 * - GET  /api/pages/:id/versions/:n           one version, with its HTML (and Markdown or deck source)
 * - PATCH /api/pages/:id/versions/:n          name a version (its message), or clear the name
 * - GET  /api/pages/:id/versions/:a/diff/:b   what changed from version a to version b
 * - POST /api/pages/:id/versions/:n/restore   make version n's content the live one, as a new version
 *
 * Owner means the page's update token or its signed-in owner (session, CLI
 * sign-in, API key or OAuth), as for get_page (ownerAccess); anyone else
 * gets the same refusal whether or not the version exists. A restore
 * replaces the page's content, so a page that has collected responses
 * needs its signed-in owner (replaceRefusal), as for any update.
 */
const versions = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION_N = /^[1-9][0-9]{0,8}$/;

/** The page, once its id is well formed, it exists and the caller is its owner; else the error to answer. */
async function ownedPage(c: Context<AppBindings>, route: string, bodyToken?: unknown): Promise<{ page: LoadedPage; viaToken: boolean } | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const page = await pageFor(c, id, route);
  if (page instanceof Response) return page;
  const access = await ownerAccess(c, page, sentUpdateToken(c, bodyToken));
  if (!access.ok) return apiError(c, access.status, access.code, access.error);
  return { page, viaToken: access.viaToken };
}

/** The version number in the path, or null. */
function versionParam(c: Context<AppBindings>): number | null {
  const n = c.req.param("n") ?? "";
  return VERSION_N.test(n) ? Number(n) : null;
}

/**
 * The page's versions, with the live one first. A page published before
 * history was kept (or whose first row failed) has no live row yet: it's
 * listed from the page row, with the number its first update will give it.
 */
async function versionsOf(c: Context<AppBindings>, page: LoadedPage): Promise<PageVersion[]> {
  const rows = await listVersions(c.env.DB, page.row.id);
  if (rows.some((v) => v.current)) return rows;
  const sidecar = await readSidecar(c.env.PAGES_BUCKET, page.row.id).catch(() => null);
  const live: PageVersion = {
    pageId: page.row.id,
    version: await nextVersionNumber(c.env.DB, page.row.id),
    current: true,
    objectKey: null,
    hasSidecar: sidecar !== null,
    size: page.row.size,
    title: page.row.title,
    kind: kindOf(sidecar),
    actor: "unknown",
    client: null,
    message: null,
    summary: null,
    restoredFrom: null,
    createdAt: null,
    replacedAt: null,
    keepUntil: null,
  };
  return [live, ...rows];
}

const historyUnavailable = (c: Context<AppBindings>) => apiError(c, 503, "unavailable", "Could not read this page's history. Please try again.");

// GET /api/pages/:id/versions — the history: live version first, then the
// kept ones, newest first. No HTML: fetch one version for that.
versions.get("/pages/:id/versions", rateLimit(TIERS.versions), async (c) => {
  const owned = await ownedPage(c, "versions");
  if (owned instanceof Response) return owned;
  const { page } = owned;
  let list: PageVersion[];
  try {
    list = await versionsOf(c, page);
  } catch (err) {
    console.error("versions list failed", { id: page.row.id, err });
    return historyUnavailable(c);
  }
  const plan = (await getEntitlements(c.env, page.row.ownerId)).plan === "pro" ? "pro" : "free";
  const limits = VERSION_LIMITS[plan];
  return c.json({
    id: page.row.id,
    url: `${siteOrigin(c.env)}/p/${page.row.id}`,
    current: list.find((v) => v.current)?.version ?? null,
    versions: list.map(versionOut),
    kept: { plan, versions: limits.versions, days: limits.days, always_keep: ALWAYS_KEEP, summary: `This page keeps ${retentionText(plan)}.` },
  });
});

// GET /api/pages/:id/versions/:n — one version and its HTML, for its owner.
// The HTML is data here, never served as a page: the dashboard shows it in
// a sandboxed frame.
versions.get("/pages/:id/versions/:n", rateLimit(TIERS.versions), async (c) => {
  const owned = await ownedPage(c, "version");
  if (owned instanceof Response) return owned;
  const { page } = owned;
  const n = versionParam(c);
  if (n === null) return apiError(c, 404, "version_not_found", "That isn't a version number.");
  let v: PageVersion | null;
  let content: Awaited<ReturnType<typeof readVersionContent>>;
  try {
    v = (await versionsOf(c, page)).find((x) => x.version === n) ?? null;
    content = v === null ? null : await readVersionContent(c.env.PAGES_BUCKET, v);
  } catch (err) {
    console.error("version read failed", { id: page.row.id, n, err });
    return historyUnavailable(c);
  }
  if (v === null) return apiError(c, 404, "version_not_found", `Version ${n} isn't in this page's history.`);
  if (content === null) return apiError(c, 410, "version_gone", `Version ${n}'s content is no longer stored.`);
  c.header("Cache-Control", "private, no-store");
  return c.json({
    id: page.row.id,
    url: `${siteOrigin(c.env)}/p/${page.row.id}`,
    ...versionOut(v),
    html: content.html,
    format: content.sidecar?.format ?? "html",
    source: content.sidecar?.source ?? content.html,
  });
});

/** A JSON object body (an empty body is {}), or the error to answer. */
async function objectBody(c: Context<AppBindings>): Promise<Record<string, unknown> | Response> {
  const raw = await c.req.text();
  if (raw.length > 16_384) return apiError(c, 413, "too_large", "Request body is too large");
  if (raw.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
    return parsed as Record<string, unknown>;
  } catch {
    return apiError(c, 400, "invalid_json", "Invalid JSON body");
  }
}

const badMessage = (c: Context<AppBindings>) =>
  apiError(c, 400, "invalid_input", `message must be a string of at most ${MESSAGE_MAX} characters`, { field: "message" });

// PATCH /api/pages/:id/versions/:n — name a version, kept or live: its
// message, as if it had been sent with the update. Body:
// { message: string | null, update_token? }; null or "" clears it.
versions.patch("/pages/:id/versions/:n", requireCsrfHeader, rateLimit(TIERS.page_options), async (c) => {
  const body = await objectBody(c);
  if (body instanceof Response) return body;
  if (!("message" in body)) return apiError(c, 400, "invalid_input", "Send message: the version's new name, or null to clear it", { field: "message" });
  if (body.message !== null && (typeof body.message !== "string" || body.message.length > MESSAGE_MAX)) return badMessage(c);
  const owned = await ownedPage(c, "version_name", body.update_token);
  if (owned instanceof Response) return owned;
  const { page } = owned;
  const n = versionParam(c);
  if (n === null) return apiError(c, 404, "version_not_found", "That isn't a version number.");
  const message = cleanMessage(body.message);
  let v: PageVersion | null;
  try {
    let named = await setVersionMessage(c.env.DB, page.row.id, n, message);
    if (!named) {
      // The live version of a page published before history was kept has no row yet: add it, then name it.
      const live = (await versionsOf(c, page))[0];
      if (live !== undefined && live.current && live.version === n && (await getVersion(c.env.DB, page.row.id, n)) === null) {
        await recordLiveRow(c.env.DB, page.row.id, { size: live.size, title: live.title, kind: live.kind });
        named = await setVersionMessage(c.env.DB, page.row.id, n, message);
      }
    }
    v = named ? await getVersion(c.env.DB, page.row.id, n) : null;
  } catch (err) {
    console.error("version name failed", { id: page.row.id, n, err });
    return historyUnavailable(c);
  }
  if (v === null) return apiError(c, 404, "version_not_found", `Version ${n} isn't in this page's history.`);
  return c.json({ id: page.row.id, url: `${siteOrigin(c.env)}/p/${page.row.id}`, ...versionOut(v) });
});

// GET /api/pages/:id/versions/:a/diff/:b — what changed from version a to
// version b (either order; a = b compares a version with itself): a
// summary, counts, the visible text word by word and the source line by
// line (lib/version-diff.ts). ?view=text or ?view=source for one of them.
// The page content is only ever data here: plain strings, never HTML to
// render. Bounded: past the limits a view says "too_large".
versions.get("/pages/:id/versions/:a/diff/:b", rateLimit(TIERS.versions), async (c) => {
  const owned = await ownedPage(c, "version_diff");
  if (owned instanceof Response) return owned;
  const { page } = owned;
  const a = c.req.param("a") ?? "";
  const b = c.req.param("b") ?? "";
  if (!VERSION_N.test(a) || !VERSION_N.test(b)) return apiError(c, 404, "version_not_found", "That isn't a version number.");
  const view = c.req.query("view") ?? "all";
  if (view !== "all" && view !== "text" && view !== "source") return apiError(c, 400, "invalid_input", "view must be text, source or all", { field: "view" });
  let from: PageVersion | undefined;
  let to: PageVersion | undefined;
  let contents: Array<Awaited<ReturnType<typeof readVersionContent>>> = [];
  try {
    const list = await versionsOf(c, page);
    from = list.find((x) => x.version === Number(a));
    to = list.find((x) => x.version === Number(b));
    if (from !== undefined && to !== undefined) contents = await Promise.all([readVersionContent(c.env.PAGES_BUCKET, from), readVersionContent(c.env.PAGES_BUCKET, to)]);
  } catch (err) {
    console.error("version diff read failed", { id: page.row.id, a, b, err });
    return historyUnavailable(c);
  }
  const missing = from === undefined ? a : to === undefined ? b : null;
  if (missing !== null) return apiError(c, 404, "version_not_found", `Version ${missing} isn't in this page's history.`);
  const gone = contents[0] === null ? a : contents[1] === null ? b : null;
  if (gone !== null) return apiError(c, 410, "version_gone", `Version ${gone}'s content is no longer stored.`);
  const side = (x: NonNullable<(typeof contents)[number]>): DiffSide => ({ html: x.html, markdown: x.sidecar?.format === "markdown" ? x.sidecar.source : null });
  const diff = diffVersions(side(contents[0]!), side(contents[1]!), { text: view !== "source", source: view !== "text" });
  c.header("Cache-Control", "private, no-store");
  return c.json({
    id: page.row.id,
    url: `${siteOrigin(c.env)}/p/${page.row.id}`,
    from: versionOut(from!),
    to: versionOut(to!),
    ...diff,
  });
});

// POST /api/pages/:id/versions/:n/restore — version n's content goes live
// again as a new version (history is never rewritten). Body, optional:
// { update_token?, message? }.
versions.post("/pages/:id/versions/:n/restore", requireCsrfHeader, rateLimit(TIERS.page_options), async (c) => {
  const body = await objectBody(c);
  if (body instanceof Response) return body;
  if (body.message !== undefined && body.message !== null && (typeof body.message !== "string" || body.message.length > MESSAGE_MAX)) return badMessage(c);
  const message = typeof body.message === "string" ? body.message : undefined;

  const owned = await ownedPage(c, "restore", body.update_token);
  if (owned instanceof Response) return owned;
  const { page, viaToken } = owned;
  const n = versionParam(c);
  if (n === null) return apiError(c, 404, "version_not_found", "That isn't a version number.");
  // A page with collected responses: its signed-in owner only, as for PUT.
  const refusal = await replaceRefusal(c, page);
  if (refusal !== null) return refusal;

  let v: PageVersion | null;
  let content: Awaited<ReturnType<typeof readVersionContent>>;
  try {
    v = await getVersion(c.env.DB, page.row.id, n);
    content = v === null || v.current ? null : await readVersionContent(c.env.PAGES_BUCKET, v);
  } catch (err) {
    console.error("version read failed before restore", { id: page.row.id, n, err });
    return historyUnavailable(c);
  }
  if (v === null) return apiError(c, 404, "version_not_found", `Version ${n} isn't in this page's history.`);
  if (v.current) return apiError(c, 409, "already_current", `Version ${n} is already the live version.`);
  if (content === null) return apiError(c, 410, "version_gone", `Version ${n}'s content is no longer stored.`);

  const id = page.row.id;
  const author = authorOf(c, viaToken, message, n);
  // A version from before the page changed owner may link the previous owner's
  // design-system logo: it comes back with the logo copied in (lib/transfer-brand.ts).
  let html = content.html;
  try {
    html = (await inlineForeignLogos(c.env, html, page.row.ownerId)) ?? html;
  } catch (err) {
    console.error("restore logo copy failed", { id, n, err: String(err) });
    return historyUnavailable(c);
  }
  // A multi-file site keeps its current files: the version brings back its index.html (lib/site-store.ts).
  const liveSet = setOf(await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`).catch(() => null));
  const { metadata, expiresAt, htmlEtag, version } = await updatePage(c.env, page, html, v.title, Date.now(), content.sidecar, author, liveSet !== null ? { set: liveSet } : null);
  c.executionCtx.waitUntil(refreshShot(c.env, id, metadata, html, htmlEtag, { replacing: true }));
  const origin = siteOrigin(c.env);
  return c.json({
    id,
    url: `${origin}/p/${id}`,
    version,
    restored_from: n,
    expiresAt,
    ...contentFields(origin, id, content.sidecar),
  });
});

export { versions };
