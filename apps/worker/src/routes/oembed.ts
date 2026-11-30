import { pageBase } from "../lib/pages-origin.ts";
import { Hono } from "hono";
import type { AppBindings } from "../types.js";
import { parseMetadata } from "@aired/core";
import { isRoomLocked } from "../lib/room-lock.ts";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { viewWrite } from "../lib/view-write.ts";
import { kindOf, readSidecar, type PageKind } from "../lib/page-content.ts";
import { embedRefusal, oembedResponse, oembedTarget, OEMBED_CACHE_SECONDS, sizeParam } from "../lib/embed.ts";

const oembed = new Hono<AppBindings>();

// GET /api/oembed?url=<page link>&format=json — the oEmbed answer for an
// aired page (oembed.com; lib/embed.ts): a "rich" iframe of /embed/<id>
// that Iframely (Notion), WordPress, Ghost and other consumers paste in.
// Only this site's /p/ and /embed/ links, and only pages that can be
// embedded: a PIN, a list of people, a view limit or the owner's switch
// answers 401 (oEmbed's "private resource") and gives nothing about the
// page away. Never counts a view.
oembed.get("/oembed", async (c) => {
  const url = c.req.query("url");
  const origin = siteOrigin(c.env);
  if (url === undefined || url.trim() === "") {
    return apiError(c, 400, "invalid_input", `Send the page's link as url, like ${origin}/p/<id>`, { field: "url" });
  }
  const format = (c.req.query("format") ?? "json").toLowerCase();
  if (format !== "json") return apiError(c, 501, "format_not_supported", "Only format=json is supported");

  // A link on the pages origin (lib/pages-origin.ts) is the same page.
  const pages = pageBase(c.env, origin);
  const id = oembedTarget(url, origin) ?? (pages !== origin ? oembedTarget(url, pages) : null);
  if (id === null) return apiError(c, 404, "not_found", `Not an aired page link. Send ${origin}/p/<id>.`);

  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const metadata = raw === null ? null : parseMetadata(raw);
  const now = Date.now();
  if (metadata === null || viewWrite(metadata, now).expired) return apiError(c, 404, "not_found", "Page not found");
  const refusal = embedRefusal(metadata, now);
  if (refusal === "expired") return apiError(c, 404, "not_found", "Page not found");
  if (refusal !== null) return apiError(c, 401, "not_embeddable", "This page can't be embedded. Open it on aired instead.");
  // A page locked to data rooms opens only through them: never embedded, its title not given out.
  if (metadata.ownerId !== null && (await isRoomLocked(c.env.DB, id, now))) return apiError(c, 401, "not_embeddable", "This page can't be embedded. Open it on aired instead.");

  let kind: PageKind = "page";
  try {
    kind = kindOf(await readSidecar(c.env.PAGES_BUCKET, id));
  } catch (err) {
    console.error("sidecar read failed", { id, err });
  }

  c.header("Cache-Control", `public, max-age=${OEMBED_CACHE_SECONDS}`);
  c.header("Access-Control-Allow-Origin", "*");
  return c.json(
    oembedResponse({
      origin,
      id,
      title: metadata.title,
      kind,
      maxwidth: sizeParam(c.req.query("maxwidth")),
      maxheight: sizeParam(c.req.query("maxheight")),
    }),
  );
});

export { oembed };
