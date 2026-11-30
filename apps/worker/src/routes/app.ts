import { Hono } from "hono";
import type { Context } from "hono";
import type { AppBindings } from "../types.js";
import { parseMetadata } from "@aired/core";
import { isRoomLocked } from "../lib/room-lock.ts";
import { siteOrigin } from "../lib/origin.ts";
import { pageBase } from "../lib/pages-origin.ts";
import { getEntitlements } from "../lib/entitlements.ts";
import { loadUserRecord } from "../lib/user-record.ts";
import { isGithubId } from "../lib/user-link.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import {
  appLook,
  appPath,
  ownerNamed,
  publisherName,
  iconVersion,
  installRefusal,
  manifestFor,
  ownIconOf,
  shellCsp,
  shellHtml,
  swRemover,
  swScript,
  validAppId,
  type AppLook,
} from "../lib/app-install.ts";
import { iconLetter, iconPng, pngSize, type IconShape } from "../lib/app-icon.ts";

/**
 * Installable pages (lib/app-install.ts): the manifest, app shell, service
 * worker and icons under /p/:id/. None of them counts a view or reads
 * anything but the page's KV record and its HTML; all of them answer 404
 * for a page that can't be installed (missing, expired, anonymous, PIN,
 * named people, view limit, switch off), except the worker, which then
 * unregisters itself.
 *
 * A light per-caller rate limit (TIERS.app_shell) covers all of them.
 *
 * Only .ts imports (and types), so tests run it with app.request().
 */
const app = new Hono<AppBindings>();
const limited = rateLimit(TIERS.app_shell);
app.use("/p/:id/app", limited);
app.use("/p/:id/manifest.webmanifest", limited);
app.use("/p/:id/sw.js", limited);
app.use("/p/:id/:file{icon-(?:180|192|512)(?:-maskable)?\\.png}", limited);

/** Bumped when swScript changes, so installed copies pick the new one up. */
const SW_VERSION = "1";

type Loaded = { id: string; look: AppLook; html: string; etag: string; ownerId: number };

const notFound = () =>
  new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/** The page when it can be installed now, else null. */
async function load(c: Context<AppBindings>): Promise<Loaded | null> {
  const id = c.req.param("id") ?? "";
  if (!validAppId(id)) return null;
  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  if (raw === null) return null;
  const meta = parseMetadata(raw);
  if (meta === null || meta.id !== id) return null;
  if (installRefusal(meta, Date.now()) !== null) return null;
  // A page locked to data rooms isn't installable: its name and icon would go to anyone with the link.
  if (meta.ownerId !== null && (await isRoomLocked(c.env.DB, id))) return null;
  const obj = await c.env.PAGES_BUCKET.get(`pages/${id}/index.html`);
  if (obj === null) return null;
  const html = await obj.text();
  // Only Pro pages may use their own icon (impersonation: lib/app-install.ts).
  // If the plan can't be read, they get the letter icon.
  const pro = await getEntitlements(c.env, meta.ownerId).then((e) => e.plan === "pro").catch(() => false);
  let look = appLook(html, meta.title, iconLetter, { pro });
  // A title that poses as a brand: the app is named after its owner instead.
  if (look.flagged !== null && meta.ownerId !== null) {
    const owner = await ownerOf(c, meta.ownerId);
    look = ownerNamed(look, owner?.name ?? (owner?.github ? owner.login : null), iconLetter);
  }
  return { id, look, html, etag: obj.etag, ownerId: meta.ownerId! };
}

/** The page's owner, for the install screen and a flagged app's name. Null if unreadable. */
async function ownerOf(c: Context<AppBindings>, ownerId: number): Promise<{ login: string; name: string | null; github: boolean } | null> {
  const rec = await loadUserRecord(c.env.PAGES_KV, ownerId).catch(() => null);
  return rec === null ? null : { login: rec.login, name: rec.name, github: isGithubId(ownerId) };
}

// GET /p/:id/manifest.webmanifest — fetched by the page's opaque origin
// without credentials, hence CORS *. Nothing in it is private: the page is
// public, and it's the title and colours anyone opening it sees.
app.get("/p/:id/manifest.webmanifest", async (c) => {
  const page = await load(c);
  if (page === null) return withCors(notFound());
  return withCors(
    new Response(JSON.stringify(manifestFor(page.id, page.look)), {
      headers: {
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    }),
  );
});

// GET /p/:id/app — the app shell and start_url. A page that can't be
// installed sends people to the page itself, where its gate or 404 is.
app.get("/p/:id/app", async (c) => {
  const id = c.req.param("id") ?? "";
  const page = await load(c);
  if (page === null) {
    if (!validAppId(id)) return notFound();
    return new Response(null, { status: 302, headers: { Location: appPath(id), "Cache-Control": "no-store" } });
  }
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const publisher = publisherName(await ownerOf(c, page.ownerId));
  return new Response(shellHtml({ id, look: page.look, nonce, origin: pageBase(c.env, siteOrigin(c.env)), publisher }), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": shellCsp(nonce),
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
      "Cache-Control": "no-cache",
      // The worker keeps the shell, so the installed app opens offline.
      "X-Aired-Offline": "1",
    },
  });
});

// GET /p/:id/sw.js — the page's worker, scope /p/:id (not just /p/:id/,
// so it covers the page itself; it only ever answers for /p/:id and
// /p/:id/app). For a page that can't be installed, a worker that clears
// the saved copy and unregisters. Always re-checked: no-cache.
app.get("/p/:id/sw.js", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!validAppId(id)) return notFound();
  const page = await load(c);
  return new Response(page === null ? swRemover(id) : swScript(id, SW_VERSION), {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Service-Worker-Allowed": appPath(id),
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      // The worker fetches only same-origin pages and the http(s) scripts
      // and styles the page links (for the offline copy).
      "Content-Security-Policy": "default-src 'none'; connect-src 'self' https: http:",
    },
  });
});

// GET /p/:id/icon-<size>[-maskable].png?v= — the page's own square PNG
// when it has one (lib/app-install.ts ownIconOf), else its letter on its
// colour (lib/app-icon.ts). Rendered once per version and kept in the
// edge cache; a ?v= that isn't the current one is redirected to it, so
// made-up versions can't make it draw again and again.
app.get("/p/:id/:file{icon-(?:180|192|512)(?:-maskable)?\\.png}", async (c) => {
  const file = c.req.param("file");
  const m = /^icon-(180|192|512)(-maskable)?\.png$/.exec(file);
  if (m === null) return notFound();
  const size = Number(m[1]);
  const shape: IconShape = m[2] ? "maskable" : size === 180 ? "apple" : "any";
  const page = await load(c);
  if (page === null) return notFound();
  const version = iconVersion(page.look);
  const url = new URL(c.req.url);
  if (url.searchParams.get("v") !== version) {
    return new Response(null, { status: 302, headers: { Location: `/p/${page.id}/${file}?v=${encodeURIComponent(version)}`, "Cache-Control": "no-store" } });
  }
  const headers = { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800, immutable", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" };

  // The page's own icon, as given, when "any" and it's big enough.
  if (shape !== "maskable" && page.look.ownIcon !== null) {
    const own = ownIconOf(page.html);
    if (own !== null && pngSize(own) !== null) return new Response(own, { headers });
  }

  const cache = typeof caches === "undefined" ? null : (caches as unknown as { default: Cache }).default;
  const key = new Request(`${siteOrigin(c.env)}/p/${page.id}/${file}?v=${encodeURIComponent(version)}`);
  if (cache !== null) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) return hit;
  }
  const png = await iconPng({ size, color: page.look.theme, letter: page.look.letter, shape });
  const res = new Response(png, { headers });
  if (cache !== null) c.executionCtx.waitUntil(cache.put(key, res.clone()).catch(() => {}));
  return res;
});

function withCors(res: Response): Response {
  res.headers.set("Access-Control-Allow-Origin", "*");
  return res;
}

export { app as appRoutes };
