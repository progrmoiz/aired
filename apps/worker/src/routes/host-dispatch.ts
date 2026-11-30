import type { Env } from "../types.js";
import { customHostOf, serveCustomHost } from "./custom-host.ts";
import { isPagesHost, movedPageLocation, pagesHostDecision, pagesHostWhileOff, permanentRedirect } from "../lib/pages-origin.ts";

type AppFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

/**
 * Which part of the Worker answers a request, by its host (index.ts):
 *   - the pages origin (PAGES_ORIGIN, lib/pages-origin.ts): only page routes,
 *     with aired's credentials stripped; anything else goes to aired.sh.
 *   - an owner's custom domain (routes/custom-host.ts): only their pages.
 *   - aired.sh: the site; old page links redirect to the pages origin when it's on.
 */
export function dispatch(req: Request, env: Env, ctx: ExecutionContext, appFetch: AppFetch): Response | Promise<Response> {
  if (isPagesHost(req, env)) {
    const d = pagesHostDecision(req, env);
    if (d.kind === "serve") return appFetch(d.request, env, ctx);
    if (d.kind === "redirect") return new Response(null, { status: 302, headers: { Location: d.location, "Cache-Control": "no-store" } });
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  // aired.page while PAGES_ORIGIN is off (never set, or turned off after links went out): back to aired.sh.
  const off = pagesHostWhileOff(req, env);
  if (off !== null) return new Response(null, { status: 302, headers: { Location: off, "Cache-Control": "no-store" } });
  if (customHostOf(req, env) !== null) return serveCustomHost(req, env, ctx);
  const moved = movedPageLocation(req, env);
  if (moved !== null) return permanentRedirect(moved);
  return appFetch(req, env, ctx);
}
