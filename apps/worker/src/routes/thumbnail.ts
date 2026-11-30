import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { ownerAccess, pageFor, sentUpdateToken } from "../lib/pages-service.ts";
import { metadataFromRow, setPageThumb, type PageRow } from "../lib/pages-store.ts";
import { refreshCache, type LoadedPage } from "../lib/page-write.ts";
import { forgetPictures, renderShots } from "../lib/og-render.js";
import { SHOT_MAX_BYTES, renderAllowed, shotAllowed, versionFromEtag } from "../lib/og-shot.js";
import { logoFromBase64 } from "../lib/brand-kit.ts";
import { checkThumb, imageVersion, newThumbVersion, parseMoment, thumbKey, thumbOut } from "../lib/thumbnail.ts";
import type { PageThumb } from "@aired/core";

/**
 * A page's custom thumbnail (lib/thumbnail.ts): the image its dashboard
 * tile and link preview show.
 *
 *   GET    /api/pages/:id/thumbnail   what it is now, and whether link previews may show it
 *   PUT    /api/pages/:id/thumbnail   upload a PNG, JPEG or WebP: the raw body, or JSON {data: base64 | data: URI}
 *   POST   /api/pages/:id/thumbnail   {scroll} or {slide}: shoot the page at that moment
 *   DELETE /api/pages/:id/thumbnail   back to the automatic screenshot
 *
 * Who: the page's owner (signed in) or its update token, as for every other
 * page setting (lib/page-options.ts pageAccess): a token holder can already
 * change the whole page, so the picture of it is no more.
 */
const thumbnail = new Hono<AppBindings>();
type C = Context<AppBindings>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The page and the caller's right to change it, or the refusal. */
async function owned(c: C, bodyToken?: unknown): Promise<LoadedPage | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return apiError(c, 404, "not_found", "Page not found");
  const page = await pageFor(c, id, "thumbnail");
  if (page instanceof Response) return page;
  const access = await ownerAccess(c, page, sentUpdateToken(c, bodyToken));
  if (!access.ok) return apiError(c, access.status, access.code, access.error);
  return page;
}

/** What every answer says: the thumbnail, the image URLs, and whether link previews show it. */
function answer(c: C, row: PageRow, extra: Record<string, unknown> = {}): Response {
  const meta = metadataFromRow(row, 0);
  const origin = siteOrigin(c.env);
  const publicPreview = shotAllowed(meta, Date.now());
  return c.json({
    thumbnail: thumbOut(row.thumb),
    preview: publicPreview
      ? { public: true, og_image: `${origin}/og/${encodeURIComponent(row.id)}` }
      : {
          public: false,
          og_image: `${origin}/og/${encodeURIComponent(row.id)}`,
          note: "This page has a PIN, a list of people or a view limit, so link previews show a plain title card, never the thumbnail. Only you see it, on your dashboard.",
        },
    ...extra,
  });
}

const UNAVAILABLE = "Could not change the thumbnail. Please try again.";

thumbnail.get("/pages/:id/thumbnail", rateLimit(TIERS.page_options), async (c) => {
  const page = await owned(c);
  if (page instanceof Response) return page;
  return answer(c, page.row);
});

thumbnail.put("/pages/:id/thumbnail", rateLimit(TIERS.thumbnail), async (c) => {
  let bytes: Uint8Array | null;
  let bodyToken: unknown;
  const asJson = (c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json");
  // A raw upload's credentials are all in its headers: check them before reading megabytes of body.
  let page: LoadedPage | Response | null = asJson ? null : await owned(c);
  if (page instanceof Response) return page;
  if (asJson) {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      if (err instanceof Error && err.name === "BodyLimitError") throw err;
      return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
    }
    const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    bodyToken = b.update_token;
    bytes = typeof b.data === "string" ? logoFromBase64(b.data) : null;
    if (bytes === null) return apiError(c, 400, "invalid_input", 'Send the image as the raw body, or JSON {"data": "<base64 or data: URI>"}.', { field: "data" });
  } else {
    bytes = new Uint8Array(await c.req.arrayBuffer());
  }
  page ??= await owned(c, bodyToken);
  if (page instanceof Response) return page;
  const checked = checkThumb(bytes);
  if (!checked.ok) return apiError(c, checked.status, checked.code, checked.error);

  const id = page.row.id;
  const thumb: PageThumb = { v: newThumbVersion(), kind: "upload", type: checked.type };
  let row: PageRow | null;
  try {
    // The file first, named by its version: /og/:id serves it only once the row says so.
    await c.env.PAGES_BUCKET.put(thumbKey(id), checked.bytes, { httpMetadata: { contentType: checked.type }, customMetadata: { v: thumb.v } });
    row = await setPageThumb(c.env.DB, id, thumb, Date.now());
  } catch (err) {
    console.error("thumbnail upload failed", { id, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
  if (row === null) return apiError(c, 404, "not_found", "Page not found");
  await refreshCache(c.env.PAGES_KV, row);
  // The automatic pictures aren't needed while the upload is the picture.
  c.executionCtx.waitUntil(forgetPictures(c.env, id).catch((err) => console.error("thumbnail cleanup failed", { id, err: String(err) })));
  console.log({ event: "thumbnail_set", id, kind: "upload", type: checked.type, bytes: checked.bytes.length, width: checked.width, height: checked.height });
  return answer(c, row, { width: checked.width, height: checked.height, bytes: checked.bytes.length });
});

thumbnail.post("/pages/:id/thumbnail", rateLimit(TIERS.thumbnail), async (c) => {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await c.req.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
    body = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
  const moment = parseMoment(body);
  if (!moment.ok) return apiError(c, 400, "invalid_input", moment.error, { field: moment.field });
  const page = await owned(c, body.update_token);
  if (page instanceof Response) return page;
  if (!renderAllowed(metadataFromRow(page.row, 0), Date.now())) {
    return apiError(c, 422, "not_drawable", `This page is too big to screenshot (over ${SHOT_MAX_BYTES / 1024 / 1024} MB of HTML). Upload an image instead.`);
  }
  const id = page.row.id;
  const thumb: PageThumb = { v: newThumbVersion(), kind: "moment", scroll: moment.scroll, slide: moment.slide };
  let row: PageRow | null;
  try {
    row = await setPageThumb(c.env.DB, id, thumb, Date.now());
    if (row !== null) await Promise.all([forgetPictures(c.env, id), c.env.PAGES_BUCKET.delete(thumbKey(id))]);
  } catch (err) {
    console.error("thumbnail moment failed", { id, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
  if (row === null) return apiError(c, 404, "not_found", "Page not found");
  await refreshCache(c.env.PAGES_KV, row);
  // Shot now, so the answer can say it worked; inside the shared daily browser budget.
  const drawn = await drawNow(c, row);
  console.log({ event: "thumbnail_set", id, kind: "moment", slide: moment.slide, scroll: moment.scroll, drawn });
  return answer(c, row, {
    drawn,
    ...(drawn ? { tile_version: drawn } : { note: "Saved. The screenshot couldn't be taken right now (the browser is busy or today's budget is spent); it's taken at this moment on the next update, or when your dashboard shows the page." }),
  });
});

thumbnail.delete("/pages/:id/thumbnail", rateLimit(TIERS.thumbnail), async (c) => {
  const page = await owned(c);
  if (page instanceof Response) return page;
  const id = page.row.id;
  let row: PageRow | null;
  try {
    row = await setPageThumb(c.env.DB, id, null, Date.now());
    if (row !== null) await Promise.all([c.env.PAGES_BUCKET.delete(thumbKey(id)), forgetPictures(c.env, id)]);
  } catch (err) {
    console.error("thumbnail reset failed", { id, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
  if (row === null) return apiError(c, 404, "not_found", "Page not found");
  await refreshCache(c.env.PAGES_KV, row);
  const r = row;
  c.executionCtx.waitUntil(drawNow(c, r).catch(() => false));
  console.log({ event: "thumbnail_reset", id });
  return answer(c, row);
});

/** Draw the page's tile and preview now; the tile's version when it worked, else false. */
async function drawNow(c: C, row: PageRow): Promise<string | false> {
  try {
    const obj = await c.env.PAGES_BUCKET.get(`pages/${row.id}/index.html`);
    if (obj === null) return false;
    const done = await renderShots(c.env, [{ id: row.id, page: metadataFromRow(row, 0), html: await obj.text(), htmlEtag: obj.etag }]);
    return done.includes(row.id) ? imageVersion(versionFromEtag(obj.etag), row.thumb) : false;
  } catch (err) {
    console.error("thumbnail draw failed", { id: row.id, err: String(err) });
    return false;
  }
}

export { thumbnail };
