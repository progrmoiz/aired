import type { Context } from "hono";
import type { AppBindings } from "../types.js";

/**
 * Sandbox flags for served pages. `allow-same-origin` is deliberately absent:
 * the page runs in an opaque origin, so its scripts cannot call aired.sh's
 * API with the visitor's session (the cookie is SameSite=Lax and CORS only
 * allows https://aired.sh). Without this, any published page could read a
 * signed-in visitor's account or delete their pages.
 *
 * allow-forms keeps JS `submit` handlers firing (form-action 'none' still
 * blocks real submissions). allow-popups-to-escape-sandbox lets links that
 * open new tabs, like the report link, load normally.
 */
export const PAGE_SANDBOX = [
  "allow-scripts",
  "allow-forms",
  "allow-modals",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-downloads",
  "allow-pointer-lock",
  "allow-presentation",
  "allow-orientation-lock",
].join(" ");

/**
 * CSP header value for served pages.
 * Allows full JS execution while blocking form submissions and framing, and
 * sandboxes the page into its own origin.
 */
export const PAGE_CSP =
  `default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'none'; frame-ancestors 'none'; sandbox ${PAGE_SANDBOX}`;

/**
 * The same, for /embed/:id (lib/embed.ts): any site may frame it. The
 * sandbox stays, so the page can't reach the site framing it, or aired.sh
 * with the visitor's session, any more than at /p/:id.
 */
export const EMBED_CSP = PAGE_CSP.replace("frame-ancestors 'none'", "frame-ancestors *");

/**
 * Hono middleware: add security headers to all responses.
 * Used on viewer routes.
 */
export async function securityHeadersMiddleware(
  c: Context<AppBindings>,
  next: () => Promise<void>,
): Promise<void> {
  await next();
  c.res.headers.set("X-Content-Type-Options", "nosniff");
  c.res.headers.set("X-Frame-Options", "DENY");
  c.res.headers.set("Referrer-Policy", "no-referrer");
}

/**
 * Apply CSP and security headers to an HTML response for a published page.
 *
 * Only pages their owner listed in the public gallery are indexable
 * (lib/gallery.ts: signed-in owner, opted in, no PIN or people, past the
 * wait). Every other page, anonymous ones included, tells search engines not
 * to index it or follow its links. That keeps private work out of search and
 * removes the payoff for backlink spam, which only works if the page ranks
 * and passes link equity from aired.sh.
 *
 * `embed` (GET /embed/:id): framing allowed, and never indexed, since
 * the page itself at /p/:id is the one to find.
 */
export function applyPageHeaders(headers: Headers, opts: { indexable: boolean; embed?: boolean }): void {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", opts.embed === true ? EMBED_CSP : PAGE_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  if (opts.embed !== true) headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  if (!opts.indexable || opts.embed === true) {
    headers.set("X-Robots-Tag", "noindex, nofollow");
  }
}
