import { Hono, type Context, type Next } from "hono";
import type { AppBindings } from "../types.js";
import { normalizeProject, type PublishBody } from "@aired/core";
import { publishRateLimit, rateLimit } from "../middleware/rate-limit.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { createFromPublish, pageFor, prepareContent, readJson } from "../lib/pages-service.ts";
import { readSidecar, type DocSidecar } from "../lib/page-content.ts";
import { TITLE_MAX, parseProject } from "../lib/page-options.ts";
import { loadUserRecord, signedInUser } from "../lib/user-record.ts";
import { readShotRows } from "../lib/og-render.js";
import { tileCacheControl, tileInfo, tileKey, versionFromEtag, SHOT_CONTENT_TYPE } from "../lib/og-shot.js";
import { isSharedWith, kindsFor, moveProject, pinPage, sharedWith, unpinPage, verifiedEntries } from "../lib/library-store.ts";

/**
 * The dashboard's library features, beside the page routes in api.ts and
 * the owner lists in me.ts (D1: lib/library-store.ts):
 * - POST /api/pages/:id/duplicate: a new page with the same content
 *   (duplicate_page, `aired duplicate`).
 * - PUT and DELETE /api/me/pins/:id: pin a page to the top of the dashboard.
 * - PATCH and DELETE /api/me/projects/:name: rename a project, or take
 *   every page out of it (pages are never deleted).
 * - GET /api/me/shared and /api/me/shared/:id/tile: "Shared with you", the
 *   pages whose "only these people" list names the caller's verified email
 *   or its domain.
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

// POST /api/pages/:id/duplicate — a new page with the page's current content,
// titled "Copy of …", in the same project, owned by the caller, with default
// settings (public, no PIN, no view limit, permanent). Views, responses,
// comments, live data, history and the people list stay with the original.
// The caller's own pages only. Counts as a publish: the publish rate limit,
// the plan's size limit and the content filter apply as to any publish.
library.post("/pages/:id/duplicate", requireCsrfHeader, signedIn, publishRateLimit, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return notFound(c);
  const page = await pageFor(c, id, "duplicate");
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id) {
    return apiError(c, 403, "not_owner", "You can only duplicate pages in your own account.");
  }
  const [obj, sidecar] = await Promise.all([c.env.PAGES_BUCKET.get(`pages/${id}/index.html`), readSidecar(c.env.PAGES_BUCKET, id).catch(() => null)]);
  if (obj === null) return notFound(c);
  const data = {
    ...duplicateContent(await obj.text(), sidecar),
    title: copyTitle(page.row.title),
    permanent: true,
    ...(page.row.project !== null ? { project: page.row.project } : {}),
    message: `Duplicate of ${id}`,
  } as PublishBody;
  const prepared = await prepareContent(c, data);
  if (prepared instanceof Response) return prepared;
  const res = await createFromPublish(c, data, prepared, "api_duplicate");
  if (res.status !== 200) return res;
  // The publish answer, plus what the copy is.
  return c.json({ ...((await res.json()) as object), duplicated_from: id, title: prepared.title, project: page.row.project });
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

// PATCH /api/me/projects/:name — rename a project: body { name }. Every one
// of your pages in it moves to the new name; a name you already use merges
// the two. Answers how many pages moved.
library.patch("/me/projects/:name", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const user = c.get("user")!;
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
  let moved: string[];
  try {
    moved = await moveProject(c.env.DB, user.id, from, parsed.project, Date.now());
  } catch (err) {
    console.error("project rename failed", { err });
    return apiError(c, 503, "unavailable", "Could not rename this project. Please try again.");
  }
  if (moved.length === 0) return apiError(c, 404, "not_found", "Project not found");
  return c.json({ from, name: parsed.project, moved: moved.length });
});

// DELETE /api/me/projects/:name — take every one of your pages out of the
// project. The pages stay, with no project; nothing is deleted.
library.delete("/me/projects/:name", requireCsrfHeader, signedIn, rateLimit(TIERS.library), async (c) => {
  const user = c.get("user")!;
  const name = projectParam(c);
  if (name === null) return apiError(c, 404, "not_found", "Project not found");
  let moved: string[];
  try {
    moved = await moveProject(c.env.DB, user.id, name, null, Date.now());
  } catch (err) {
    console.error("project delete failed", { err });
    return apiError(c, 503, "unavailable", "Could not delete this project. Please try again.");
  }
  if (moved.length === 0) return apiError(c, 404, "not_found", "Project not found");
  return c.json({ name, moved: moved.length });
});

// --- Shared with you --------------------------------------------------------------

// GET /api/me/shared — pages other people shared with you by name ("only
// these people" with your verified email, or its domain, on the list): title,
// who shared it, when, and its tile. Never anyone's list.
library.get("/me/shared", signedIn, async (c) => {
  const user = c.get("user")!;
  const now = Date.now();
  let rows: Awaited<ReturnType<typeof sharedWith>>;
  try {
    rows = await sharedWith(c.env.DB, await verifiedEntries(c.env.DB, user.id), user.id, now);
  } catch (err) {
    console.error("shared list failed", { err });
    return apiError(c, 503, "unavailable", "Could not load the pages shared with you. Please try again.");
  }
  const ids = rows.map((r) => r.pageId);
  const [shots, kinds, owners] = await Promise.all([
    readShotRows(c.env.DB, ids).catch(() => new Map()),
    kindsFor(c.env.DB, ids).catch(() => new Map<string, string>()),
    Promise.all([...new Set(rows.map((r) => r.ownerId))].map(async (id) => [id, await loadUserRecord(c.env.PAGES_KV, id).catch(() => null)] as const)),
  ]);
  const ownerOf = new Map(owners);
  const origin = siteOrigin(c.env);
  return c.json({
    pages: rows.map((r) => {
      const rec = ownerOf.get(r.ownerId) ?? null;
      const who = rec === null ? null : signedInUser(rec);
      return {
        id: r.pageId,
        url: `${origin}/p/${r.pageId}`,
        title: r.title,
        kind: kinds.get(r.pageId) ?? "page",
        // Their name; their email only when they have no name, so it isn't shown more widely than needed.
        owner: { name: who?.name ?? null, email: who?.name ? null : (who?.email ?? null), login: who?.login ?? null },
        sharedAt: new Date(r.sharedAt).toISOString(),
        updatedAt: new Date(r.updatedAt).toISOString(),
        tile: tileInfo(shots.get(r.pageId)),
      };
    }),
  });
});

// GET /api/me/shared/:id/tile — the tile of a page shared with you, for the
// "Shared with you" list. 404 unless your verified email or domain is on it.
library.get("/me/shared/:id/tile", signedIn, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return notFound(c);
  try {
    if (!(await isSharedWith(c.env.DB, id, await verifiedEntries(c.env.DB, user.id), user.id, Date.now()))) return notFound(c);
  } catch (err) {
    console.error("shared tile check failed", { id, err });
    return notFound(c);
  }
  const obj = await c.env.PAGES_BUCKET.get(tileKey(id));
  if (obj === null) return notFound(c);
  const version = obj.customMetadata?.html ? versionFromEtag(obj.customMetadata.html) : null;
  const asked = c.req.query("v");
  return new Response(obj.body, {
    headers: {
      "Content-Type": SHOT_CONTENT_TYPE,
      "Cache-Control": tileCacheControl(asked !== undefined && asked === version),
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
});

export { library };
