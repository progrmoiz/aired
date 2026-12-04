import { pageBase } from "../lib/pages-origin.ts";
import { Hono, type Context, type Next } from "hono";
import type { AppBindings } from "../types.js";
import { normalizeProject, type PublishBody } from "@aired/core";
import { publishRateLimit, rateLimit } from "../middleware/rate-limit.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { createFromPublish, pageFor, prepareContent, readJson, type PreparedContent } from "../lib/pages-service.ts";
import { copySet, dropSets, readListing, setOf } from "../lib/site-store.ts";
import { billingEnabled, getEntitlements, upgradeUrl, PRO_MAX_BYTES } from "../lib/entitlements.ts";
import { SITE_LIMITS, type SiteLimits } from "../lib/site-limits.ts";
import { generateId as newPageId } from "@aired/core";
import { readSidecar, type DocSidecar } from "../lib/page-content.ts";
import { TITLE_MAX, parseProject } from "../lib/page-options.ts";
import { loadUserRecord } from "../lib/user-record.ts";
import { getAccessEntries, listAccessEntries, replaceAccessList } from "../lib/access-store.ts";
import { hashPin, isPinHash } from "../lib/pin-hash.js";
import { MOVE_MAX, PROJECTS_MAX, asciiLower, canonicalProject, createProject, kindsFor, movePages, moveProject, pinPage, sharedWith, unpinPage, verifiedEmails } from "../lib/library-store.ts";
import { actingWorkspace } from "../lib/workspace-access.ts";
import { can } from "../lib/workspace-roles.ts";

/**
 * The dashboard's library features, beside the page routes in api.ts and
 * the owner lists in me.ts (D1: lib/library-store.ts):
 * - POST /api/pages/:id/duplicate: a new page with the same content
 *   (duplicate_page, `aired duplicate`).
 * - PUT and DELETE /api/me/pins/:id: pin a page to the top of the dashboard.
 * - POST /api/me/projects: make a project before it has pages.
 * - PATCH and DELETE /api/me/projects/:name: rename a project, or take
 *   every page out of it (pages are never deleted).
 * - POST /api/me/pages/move: move several pages into a project at once.
 * - GET /api/me/shared: "Shared with you", the "only these people" pages the
 *   caller opened with the emailed code and is still on the list of.
 * All of them are for a signed-in caller (session, API key or OAuth).
 */
const library = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

type C = Context<AppBindings>;

async function signedIn(c: C, next: Next): Promise<Response | void> {
  if (c.get("user") === null) {
    return apiError(c, 401, "sign_in_required", "Sign in first (aired login, an API key or the dashboard).");
  }
  await next();
}

const notFound = (c: C) => apiError(c, 404, "not_found", "Page not found");

// --- Duplicate ------------------------------------------------------------------

/** What a duplicate publishes: the page's content as it was published (Markdown, or a deck's HTML with its notes). */
export function duplicateContent(html: string, sidecar: DocSidecar | null): Pick<PublishBody, "html" | "markdown" | "deck"> {
  if (sidecar === null) return { html };
  if (sidecar.format === "markdown") return { markdown: sidecar.source, ...(sidecar.kind === "deck" ? { deck: true } : {}) };
  return { html: sidecar.source, ...(sidecar.kind === "deck" ? { deck: true } : {}) };
}

/** "Copy of …", within the title limit. */
export function copyTitle(title: string | null): string {
  return `Copy of ${title ?? "Untitled page"}`.slice(0, TITLE_MAX);
}

/** Who may open the copy, in the words the API answer and the dashboard's toast use. */
export function sharingNote(access: "public" | "pin" | "people", dropped: { viewLimit: boolean; expiry: boolean }, listCopied = true): string {
  const parts = [
    access === "people"
      ? listCopied
        ? "Copied with the same sharing: only the same people can open it."
        : "Copied as private, but its list of people couldn't be copied, so for now only you can open it. Add people under Share."
      : access === "pin"
        ? "Copied with the same sharing: it needs the same PIN."
        : "Anyone with the link can open it, like the original.",
  ];
  if (dropped.viewLimit) parts.push("The view limit wasn't copied: the copy has none.");
  if (dropped.expiry) parts.push("The expiry wasn't copied: the copy never expires.");
  return parts.join(" ");
}

// POST /api/pages/:id/duplicate — a new page with the page's current content,
// titled "Copy of …", in the same project, owned by the caller. It keeps who
// may open the original: the same "only these people" list, or the same PIN,
// so a private page never becomes a public copy. The view limit and expiry
// aren't copied (the copy is permanent with no limit), and `sharing` says so.
// Views, responses, comments, live data and history stay with the original;
// comments start off. The caller's own pages only. Counts as a publish: the
// publish rate limit, the plan's size limit and the content filter apply.
library.post("/pages/:id/duplicate", requireCsrfHeader, signedIn, publishRateLimit, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return notFound(c);
  const page = await pageFor(c, id, "duplicate");
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id) {
    return apiError(c, 403, "not_owner", "You can only duplicate pages in your own account.");
  }
  const people = page.row.access === "people";
  let entries: string[] = [];
  try {
    if (people) entries = await listAccessEntries(c.env.DB, id);
  } catch (err) {
    console.error("access list read failed before duplicate", { id, err });
    return apiError(c, 503, "unavailable", "Could not read who can open this page. Please try again.");
  }
  const storedPin = !people ? page.row.pin : null;
  const pinHash = storedPin === null ? null : isPinHash(storedPin) ? storedPin : await hashPin(storedPin);
  const [obj, sidecar] = await Promise.all([c.env.PAGES_BUCKET.get(`pages/${id}/index.html`), readSidecar(c.env.PAGES_BUCKET, id).catch(() => null)]);
  if (obj === null) return notFound(c);
  const sourceHtml = await obj.text();
  const data = {
    ...duplicateContent(sourceHtml, sidecar),
    title: copyTitle(page.row.title),
    permanent: true,
    ...(page.row.project !== null ? { project: page.row.project } : {}),
    message: `Duplicate of ${id}`,
  } as PublishBody;
  // A multi-file site: its files are copied to the new page first (lib/site-store.ts),
  // and its index.html goes up as it is (a site's relative links are what make it one).
  const sourceSet = setOf(obj);
  let prepared: PreparedContent | Response;
  let siteId: string | undefined;
  if (sourceSet !== null) {
    // The copy is a new publish by this caller: it has to fit their plan's sites and page size.
    let found;
    try {
      found = await readListing(c.env.PAGES_BUCKET, id);
    } catch (err) {
      console.error("site listing read failed on duplicate", { id, err: String(err) });
      found = null;
    }
    if (found === null) return apiError(c, 503, "unavailable", "Could not read this site's files. Please try again.");
    const ent = await getEntitlements(c.env, user.id);
    const htmlBytes = new TextEncoder().encode(sourceHtml).byteLength;
    const fits = (l: SiteLimits, maxBytes: number) =>
      found.listing.files.length <= l.files && found.listing.bytes <= l.bytes && found.listing.files.every((f) => f.size <= l.fileBytes) && htmlBytes <= maxBytes;
    if (!fits(ent.sites, ent.maxBytes)) {
      if (ent.plan === "free" && billingEnabled(c.env) && fits(SITE_LIMITS.pro, PRO_MAX_BYTES)) {
        return c.json({ error: "This needs Pro", code: "plan_limit", limit: "site_size", upgrade_url: upgradeUrl(siteOrigin(c.env), "site") }, 402);
      }
      return apiError(c, 413, "site_too_large", "This site is bigger than your plan's sites can be, so it can't be copied.");
    }
    siteId = newPageId();
    let set: string;
    try {
      set = await copySet(c.env.PAGES_BUCKET, id, sourceSet, siteId, Date.now());
    } catch (err) {
      console.error("site copy failed on duplicate", { id, err: String(err) });
      return apiError(c, 503, "unavailable", "Could not copy this site's files. Please try again.");
    }
    prepared = { content: { html: sourceHtml, title: null, kind: "page", sidecar: null }, html: sourceHtml, title: data.title ?? null, ent: null, site: { set } };
  } else {
    prepared = await prepareContent(c, data);
  }
  if (prepared instanceof Response) return prepared;
  // A people page is made "only these people" from the start, so it opens
  // for nobody but its owner until the list is in: never public, even briefly.
  const res = await createFromPublish(c, data, prepared, "api_duplicate", { pinHash, access: people ? "people" : null, ...(siteId !== undefined ? { id: siteId } : {}) });
  if (res.status !== 200) {
    if (siteId !== undefined) await dropSets(c.env.PAGES_BUCKET, siteId, null).catch(() => {});
    return res;
  }
  const body = (await res.json()) as { id: string } & Record<string, unknown>;
  let listCopied = true;
  if (people && entries.length > 0) {
    try {
      await replaceAccessList(c.env.DB, body.id, user.id, entries, Date.now());
    } catch (err) {
      listCopied = false;
      console.error("access list copy failed on duplicate", { id, copy: body.id, err });
    }
  }
  const access = people ? "people" : pinHash !== null ? "pin" : "public";
  const dropped = { viewLimit: page.row.reads !== null, expiry: !page.row.permanent && page.row.expiresAt !== null };
  return c.json({
    ...body,
    duplicated_from: id,
    title: prepared.title,
    project: page.row.project,
    sharing: {
      access,
      view_limit_copied: false,
      expiry_copied: false,
      message: sharingNote(access, dropped, listCopied),
    },
  });
});

// --- Pins -----------------------------------------------------------------------

// PUT /api/me/pins/:id — pin one of your pages to the top of the dashboard.
library.put("/me/pins/:id", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return notFound(c);
  const now = Date.now();
  try {
    if (!(await pinPage(c.env.DB, user.id, id, now))) return notFound(c);
  } catch (err) {
    console.error("pin failed", { id, err });
    return apiError(c, 503, "unavailable", "Could not pin this page. Please try again.");
  }
  return c.json({ id, pinned: true });
});

// DELETE /api/me/pins/:id — unpin it. Unpinning a page that isn't pinned is fine.
library.delete("/me/pins/:id", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return notFound(c);
  try {
    await unpinPage(c.env.DB, user.id, id);
  } catch (err) {
    console.error("unpin failed", { id, err });
    return apiError(c, 503, "unavailable", "Could not unpin this page. Please try again.");
  }
  return c.json({ id, pinned: false });
});

// --- Projects -------------------------------------------------------------------

/** The project named in the path, as stored, or null when it can't be one. */
function projectParam(c: C): string | null {
  return normalizeProject(c.req.param("name") ?? "");
}

/**
 * Whose projects a rename or delete changes: your own, or, working in a team
 * (X-Aired-Workspace), the team's. A team project holds other people's pages,
 * so only roles that manage every page (Owner, Admin) may rename or delete it.
 */
async function projectOwner(c: C): Promise<number | Response> {
  const acting = await actingWorkspace(c);
  if (acting instanceof Response) return acting;
  if (acting.kind === "personal") return c.get("user")!.id;
  if (!can(acting.role, "pages.manage_all")) {
    return apiError(c, 403, "forbidden", "Only an Owner or Admin can rename or delete a team project. You can still move your own pages.");
  }
  return -acting.workspace.id;
}

// POST /api/me/projects — make a project before it has pages: body { name }.
// A name you already use (any case) answers that project with created false.
// In a team, anyone who can publish there may make one.
library.post("/me/projects", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const body = json.body as Record<string, unknown> | null;
  if (typeof body !== "object" || body === null || Array.isArray(body) || !("name" in body)) {
    return apiError(c, 400, "invalid_input", "Send { \"name\": \"Project name\" }", { field: "name" });
  }
  const parsed = parseProject(body.name);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error.replace(/^project/, "name"), { field: "name" });
  if (parsed.project === null) return apiError(c, 400, "invalid_input", "name can't be empty", { field: "name" });
  const acting = await actingWorkspace(c);
  if (acting instanceof Response) return acting;
  if (acting.kind === "team" && !can(acting.role, "pages.create")) {
    return apiError(c, 403, "forbidden", "Viewers can't make projects in this team.");
  }
  const owner = acting.kind === "personal" ? c.get("user")!.id : -acting.workspace.id;
  try {
    const made = await createProject(c.env.DB, owner, parsed.project, Date.now());
    if (made === null) return apiError(c, 400, "invalid_input", `You can have up to ${PROJECTS_MAX} projects you made yourself. Delete some you don't use first.`, { field: "name" });
    return c.json(made, made.created ? 201 : 200);
  } catch (err) {
    console.error("project create failed", { err });
    return apiError(c, 503, "unavailable", "Could not make this project. Please try again.");
  }
});

// PATCH /api/me/projects/:name — rename a project: body { name }. Every one
// of your pages in it moves to the new name; a name you already use merges
// the two. Answers how many pages moved.
library.patch("/me/projects/:name", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const owner = await projectOwner(c);
  if (owner instanceof Response) return owner;
  const from = projectParam(c);
  if (from === null) return apiError(c, 404, "not_found", "Project not found");
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const body = json.body as Record<string, unknown> | null;
  if (typeof body !== "object" || body === null || Array.isArray(body) || !("name" in body)) {
    return apiError(c, 400, "invalid_input", "Send { \"name\": \"New name\" }", { field: "name" });
  }
  const parsed = parseProject(body.name);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error.replace(/^project/, "name"), { field: "name" });
  if (parsed.project === null) {
    return apiError(c, 400, "invalid_input", "name can't be empty. To take every page out of the project, DELETE it instead.", { field: "name" });
  }
  let result: { moved: string[]; found: boolean };
  let name: string | null;
  try {
    result = await moveProject(c.env.DB, owner, from, parsed.project, Date.now());
    // The name it ended up with: a project you have in another case keeps its spelling.
    name = asciiLower(parsed.project) === asciiLower(from) ? parsed.project : await canonicalProject(c.env.DB, owner, parsed.project);
  } catch (err) {
    console.error("project rename failed", { err });
    return apiError(c, 503, "unavailable", "Could not rename this project. Please try again.");
  }
  if (!result.found) return apiError(c, 404, "not_found", "Project not found");
  return c.json({ from, name, moved: result.moved.length });
});

// DELETE /api/me/projects/:name — take every one of your pages out of the
// project. The pages stay, with no project; nothing is deleted.
library.delete("/me/projects/:name", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const owner = await projectOwner(c);
  if (owner instanceof Response) return owner;
  const name = projectParam(c);
  if (name === null) return apiError(c, 404, "not_found", "Project not found");
  let result: { moved: string[]; found: boolean };
  try {
    result = await moveProject(c.env.DB, owner, name, null, Date.now());
  } catch (err) {
    console.error("project delete failed", { err });
    return apiError(c, 503, "unavailable", "Could not delete this project. Please try again.");
  }
  if (!result.found) return apiError(c, 404, "not_found", "Project not found");
  return c.json({ name, moved: result.moved.length });
});

// POST /api/me/pages/move — body { ids: [...], project: "Name" | null }.
// Moves up to MOVE_MAX of your pages into a project (a new name makes a new
// project; null takes them out of theirs). In a team, Owners and Admins move
// any of the team's pages and everyone else only the pages they published.
// Answers what moved, with where each page was, so the dashboard can undo;
// ids that aren't yours, or are gone, are listed as skipped. Links never change.
library.post("/me/pages/move", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const user = c.get("user")!;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const body = json.body as Record<string, unknown> | null;
  if (typeof body !== "object" || body === null || Array.isArray(body) || !Array.isArray(body.ids) || !("project" in body)) {
    return apiError(c, 400, "invalid_input", "Send { \"ids\": [\"page id\", …], \"project\": \"Name\" } (project null takes them out of their project)", { field: "ids" });
  }
  const ids = [...new Set(body.ids)];
  if (ids.length === 0 || ids.length > MOVE_MAX || !ids.every((id): id is string => typeof id === "string" && PAGE_ID.test(id))) {
    return apiError(c, 400, "invalid_input", `ids must be 1 to ${MOVE_MAX} page ids`, { field: "ids" });
  }
  const parsed = parseProject(body.project);
  if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: "project" });
  const acting = await actingWorkspace(c);
  if (acting instanceof Response) return acting;
  if (acting.kind === "team" && !can(acting.role, "pages.create")) {
    return apiError(c, 403, "forbidden", "Viewers can't move pages in this team.");
  }
  const owner = acting.kind === "personal" ? user.id : -acting.workspace.id;
  const onlyMine = acting.kind === "team" && !can(acting.role, "pages.manage_all") ? user.id : null;
  let moved: Array<{ id: string; from: string | null }>;
  let project: string | null;
  try {
    project = await canonicalProject(c.env.DB, owner, parsed.project);
    moved = await movePages(c.env.DB, owner, ids, project, Date.now(), onlyMine);
  } catch (err) {
    console.error("bulk move failed", { err });
    return apiError(c, 503, "unavailable", "Could not move these pages. Please try again.");
  }
  const done = new Set(moved.map((m) => m.id));
  return c.json({ project, moved, skipped: ids.filter((id) => !done.has(id)) });
});

// --- Shared with you --------------------------------------------------------------

// GET /api/me/shared — pages other people shared with you by name that you
// have opened with the emailed code ("only these people", your verified
// email or its domain still on the list): title, who shared it (name or
// login, never their email), when. No screenshots: a page's own gate asks
// for a fresh code each time, and an access cookie isn't sent here. Never
// anyone's list.
library.get("/me/shared", signedIn, rateLimit(TIERS.shared_list), async (c) => {
  const user = c.get("user")!;
  const now = Date.now();
  let rows: Awaited<ReturnType<typeof sharedWith>>;
  try {
    rows = await sharedWith(c.env.DB, await verifiedEmails(c.env.DB, user.id), user.id, now);
  } catch (err) {
    console.error("shared list failed", { err });
    return apiError(c, 503, "unavailable", "Could not load the pages shared with you. Please try again.");
  }
  const ids = rows.map((r) => r.pageId);
  const [kinds, owners] = await Promise.all([
    kindsFor(c.env.DB, ids).catch(() => new Map<string, string>()),
    Promise.all([...new Set(rows.map((r) => r.ownerId))].map(async (id) => [id, await loadUserRecord(c.env.PAGES_KV, id).catch(() => null)] as const)),
  ]);
  const ownerOf = new Map(owners);
  const origin = pageBase(c.env, siteOrigin(c.env));
  return c.json({
    pages: rows.map((r) => {
      const rec = ownerOf.get(r.ownerId) ?? null;
      return {
        id: r.pageId,
        url: `${origin}/p/${r.pageId}`,
        title: r.title,
        kind: kinds.get(r.pageId) ?? "page",
        owner: { name: rec?.name || rec?.login || "Someone" },
        sharedAt: new Date(r.sharedAt).toISOString(),
        openedAt: new Date(r.openedAt).toISOString(),
        updatedAt: new Date(r.updatedAt).toISOString(),
      };
    }),
  });
});

export { library };
