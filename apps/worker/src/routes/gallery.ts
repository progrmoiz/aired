import { Hono, type Context, type Next } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { log } from "../lib/log.js";
import { siteOrigin } from "../lib/origin.ts";
import { FALLBACK_KEY, keyedHash } from "../lib/visitor-key.ts";
import { visitorNetwork } from "../lib/pin-guess.ts";
import { pageFor, readJson } from "../lib/pages-service.ts";
import { pageViewCounts } from "../lib/view-counts.ts";
import {
  REFUSAL_TEXT,
  REPORT_REASONS,
  decodeGalleryCursor,
  galleryRefusals,
  getEntry,
  heartState,
  listNewest,
  listTrending,
  listedState,
  reportPage,
  setGallery,
  setHeart,
  showsAt,
  type GalleryEntry,
  type ReportReason,
} from "../lib/gallery.ts";
import { galleryPage } from "../lib/gallery-page.ts";
import type { PageRow } from "../lib/pages-store.ts";

/**
 * The public gallery (lib/gallery.ts).
 *
 * galleryApi, under /api (routes/api-table.ts):
 *   GET  /api/pages/:id/gallery     the owner's view: on, listed, why not, hearts
 *   PUT  /api/pages/:id/gallery     {on}: "Show in gallery", signed-in owner only
 *   POST /api/gallery/:id/report    {reason}: the gallery's Report button
 *
 * gallerySite, at the root:
 *   GET  /gallery, /trending        the listings (HTML)
 *   GET  /c/:id/heart               a listed page's hearts and whether this viewer gave one
 *   POST /c/:id/heart               {"on": true|false} as text/plain, from the page's
 *                                   aired bar: a simple CORS request from the page's
 *                                   opaque origin, no cookie
 */
type C = Context<AppBindings>;
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const galleryApi = new Hono<AppBindings>();
export const gallerySite = new Hono<AppBindings>();

const UNAVAILABLE = "The gallery is unavailable right now. Please try again.";

/** The owner's view of one page. */
function ownerView(c: C, row: PageRow, entry: GalleryEntry | null, listed: boolean, views: number, now: number) {
  const refusals = galleryRefusals(row, c.get("user")?.id ?? null, entry);
  const on = entry !== null && entry.onAt !== null && entry.ownerId === row.ownerId;
  const at = on && !listed && refusals.length === 0 ? showsAt(entry!, views, now) : null;
  return {
    gallery: {
      on,
      listed,
      eligible: refusals.length === 0,
      refusals: refusals.map((code) => ({ code, message: REFUSAL_TEXT[code] })),
      shows_at: at === null ? null : new Date(at).toISOString(),
      hidden: entry?.hiddenAt != null,
      hearts: listed ? entry?.hearts ?? 0 : 0,
      url: `${siteOrigin(c.env)}/gallery`,
    },
  };
}

async function ownerPage(c: C): Promise<{ row: PageRow } | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const user = c.get("user");
  if (!user) return apiError(c, 401, "unauthorized", REFUSAL_TEXT.sign_in_required);
  const page = await pageFor(c, id, "gallery");
  if (page instanceof Response) return page;
  // Someone else's page answers as if it didn't exist: the switch is the owner's alone.
  if (page.row.ownerId !== user.id) return apiError(c, 404, "not_found", "Page not found");
  return { row: page.row };
}

async function viewsOf(c: C, id: string): Promise<number> {
  return (await pageViewCounts(c.env.DB, [id])).get(id) ?? 0;
}

galleryApi.get("/pages/:id/gallery", rateLimit(TIERS.page_options), async (c) => {
  const page = await ownerPage(c);
  if (page instanceof Response) return page;
  const now = Date.now();
  try {
    const [entry, state, views] = await Promise.all([getEntry(c.env.DB, page.row.id), listedState(c.env.DB, page.row.id, now), viewsOf(c, page.row.id)]);
    return c.json(ownerView(c, page.row, entry, state.listed, views, now));
  } catch (err) {
    log("error", "gallery_read_failed", { id: page.row.id, error: String(err) }, c.get("requestId"));
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

galleryApi.put("/pages/:id/gallery", rateLimit(TIERS.page_options), async (c) => {
  const page = await ownerPage(c);
  if (page instanceof Response) return page;
  const parsed = await readJson(c);
  if (parsed instanceof Response) return parsed;
  const on = (parsed.body as { on?: unknown } | null)?.on;
  if (typeof on !== "boolean") return apiError(c, 400, "invalid_input", "Send {\"on\": true} or {\"on\": false}.", { field: "on" });
  const now = Date.now();
  const userId = c.get("user")!.id;
  try {
    const before = await getEntry(c.env.DB, page.row.id);
    if (on) {
      const refusals = galleryRefusals(page.row, userId, before);
      if (refusals.length > 0) {
        return apiError(c, 409, "not_eligible", REFUSAL_TEXT[refusals[0]!], { refusals: refusals.map((code) => ({ code, message: REFUSAL_TEXT[code] })) });
      }
    }
    if (!on && before === null) {
      return c.json(ownerView(c, page.row, null, false, 0, now));
    }
    const entry = await setGallery(c.env.DB, page.row.id, userId, on, now);
    const [state, views] = await Promise.all([listedState(c.env.DB, page.row.id, now), viewsOf(c, page.row.id)]);
    log("info", "gallery_switched", { id: page.row.id, on }, c.get("requestId"));
    return c.json(ownerView(c, page.row, entry, state.listed, views, now));
  } catch (err) {
    log("error", "gallery_write_failed", { id: page.row.id, error: String(err) }, c.get("requestId"));
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** One viewer network's key for this page and purpose: an HMAC, never the address. */
function viewerKey(c: C, purpose: "heart" | "report", id: string): Promise<string> {
  // Without a usable secret (local dev), the same fixed key networkKey falls back to, so limits still hold.
  const secret = typeof c.env.SESSION_SECRET === "string" && c.env.SESSION_SECRET.length >= 16 ? c.env.SESSION_SECRET : FALLBACK_KEY;
  return keyedHash(secret, `gallery-${purpose}`, `${id}|${visitorNetwork(c.req.header("CF-Connecting-IP") ?? "unknown")}`);
}

galleryApi.post("/gallery/:id/report", rateLimit(TIERS.gallery_report), async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const parsed = await readJson(c);
  if (parsed instanceof Response) return parsed;
  const reason = (parsed.body as { reason?: unknown } | null)?.reason;
  if (typeof reason !== "string" || !(REPORT_REASONS as readonly string[]).includes(reason)) {
    return apiError(c, 400, "invalid_input", `reason must be one of: ${REPORT_REASONS.join(", ")}`, { field: "reason" });
  }
  try {
    const entry = await getEntry(c.env.DB, id);
    if (entry === null) return apiError(c, 404, "not_found", "That page isn't in the gallery.");
    const result = await reportPage(c.env.DB, id, await viewerKey(c, "report", id), reason as ReportReason, Date.now());
    log(result.hidden ? "warn" : "info", "gallery_reported", { id, reason, counted: result.counted, hidden: result.hidden }, c.get("requestId"));
    return c.json({ ok: true, message: "Thanks. We'll take a look." });
  } catch (err) {
    log("error", "gallery_report_failed", { id, error: String(err) }, c.get("requestId"));
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// The heart's calls come from the published page's opaque origin: open CORS,
// never credentials, never cached.
async function heartHeaders(c: C, next: Next): Promise<void> {
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
}
gallerySite.use("/c/:id/heart", heartHeaders);

const heartProblem = (c: C, status: 400 | 404 | 413 | 503, code: string, error: string) => c.json({ error, code }, status);

gallerySite.options("/c/:id/heart", (c) => {
  c.header("Access-Control-Allow-Methods", "GET, POST");
  c.header("Access-Control-Allow-Headers", "Content-Type");
  return c.body(null, 204);
});

gallerySite.get("/c/:id/heart", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return heartProblem(c, 404, "not_found", "Page not found");
  try {
    const state = await listedState(c.env.DB, id, Date.now());
    if (!state.listed) return c.json({ listed: false, hearts: 0, mine: false });
    const mine = await heartState(c.env.DB, id, await viewerKey(c, "heart", id));
    return c.json({ listed: true, hearts: mine.hearts, mine: mine.mine });
  } catch (err) {
    log("error", "gallery_heart_read_failed", { id, error: String(err) });
    return heartProblem(c, 503, "unavailable", UNAVAILABLE);
  }
});

gallerySite.post("/c/:id/heart", rateLimit(TIERS.gallery_heart), async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return heartProblem(c, 404, "not_found", "Page not found");
  // A heart is a dozen bytes: refuse anything big before reading it.
  if (Number(c.req.header("Content-Length") ?? 0) > 200) return heartProblem(c, 413, "too_large", "Too large.");
  const text = await c.req.text();
  if (text.length > 200) return heartProblem(c, 413, "too_large", "Too large.");
  let on: unknown;
  try {
    on = (JSON.parse(text) as { on?: unknown } | null)?.on;
  } catch {
    on = undefined;
  }
  if (typeof on !== "boolean") return heartProblem(c, 400, "invalid", 'Send {"on": true} or {"on": false}.');
  try {
    const now = Date.now();
    // Only a listed page takes hearts: none for a page with a PIN, people or a limit, ever.
    const state = await listedState(c.env.DB, id, now);
    if (!state.listed) return heartProblem(c, 404, "not_listed", "This page isn't in the gallery.");
    const result = await setHeart(c.env.DB, id, await viewerKey(c, "heart", id), on, now);
    return c.json({ listed: true, ...result });
  } catch (err) {
    log("error", "gallery_heart_failed", { id, error: String(err) });
    return heartProblem(c, 503, "unavailable", UNAVAILABLE);
  }
});

gallerySite.get("/gallery", async (c) => {
  const now = Date.now();
  const cursor = decodeGalleryCursor(c.req.query("after"));
  try {
    const { items, next } = await listNewest(c.env.DB, now, cursor);
    return c.html(galleryPage({ origin: siteOrigin(c.env), view: "new", items, next, paged: cursor !== null, now }), 200, galleryHeaders(cursor !== null));
  } catch (err) {
    log("error", "gallery_list_failed", { error: String(err) });
    return c.html(galleryPage({ origin: siteOrigin(c.env), view: "new", items: [], next: null, paged: false, now, failed: true }), 503, galleryHeaders(true));
  }
});

gallerySite.get("/trending", async (c) => {
  const now = Date.now();
  try {
    const items = await listTrending(c.env.DB, now);
    return c.html(galleryPage({ origin: siteOrigin(c.env), view: "trending", items, next: null, paged: false, now }), 200, galleryHeaders(false));
  } catch (err) {
    log("error", "gallery_list_failed", { error: String(err), view: "trending" });
    return c.html(galleryPage({ origin: siteOrigin(c.env), view: "trending", items: [], next: null, paged: false, now, failed: true }), 503, galleryHeaders(true));
  }
});

/** A short shared cache: the listings change slowly and are the same for everyone. Later pages aren't indexed. */
function galleryHeaders(noindex: boolean): Record<string, string> {
  return {
    "Cache-Control": "public, max-age=60",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    ...(noindex ? { "X-Robots-Tag": "noindex, follow" } : {}),
  };
}
