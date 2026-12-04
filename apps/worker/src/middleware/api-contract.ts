import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppBindings } from "../types.js";
import { apiErrorShape, withErrorCodes } from "./error-codes.ts";
import { requireCsrfHeader } from "./csrf.js";
import { apiError } from "../lib/errors.ts";
import { BODY_LIMIT_BYTES, PAGE_BODY_LIMIT_BYTES } from "../lib/input-limits.ts";
import { THUMB_LIMITS } from "../lib/thumbnail.ts";
import { SITE_BODY_LIMIT_BYTES } from "../lib/site-limits.ts";
import { DOC_MAX_BYTES } from "../lib/doc-limits.ts";
import { LIVE_LIMITS } from "../lib/design-components.ts";

/** Paths whose bodies carry page HTML. */
const PAGE_BODY = /^\/(api\/publish|api\/pages\/[^/]+(?:\/data)?|mcp(\/account)?)$/;

/** A custom thumbnail upload (routes/thumbnail.ts): an image, raw or as base64 in JSON. */
const THUMB_BODY = /^\/api\/pages\/[^/]+\/thumbnail$/;
const THUMB_BODY_LIMIT_BYTES = Math.ceil((THUMB_LIMITS.maxBytes * 4) / 3) + 64 * 1024;

/** A multi-file site upload (routes/sites.ts): a zip up to Pro's site limit. */
const SITE_BODY = /^\/api\/(?:sites|pages\/[^/]+\/site)$/;
/** A PDF upload (routes/documents.ts): the largest plan's file, plus room for a multipart wrapper. */
const DOC_BODY = /^\/api\/documents(?:\/[^/]+)?$/;
const DOC_BODY_LIMIT_BYTES = DOC_MAX_BYTES + 1024 * 1024;

/** A design system file upload (routes/design-files.ts): up to 15 MB raw, or as base64 in JSON. */
const DS_FILE_BODY = /^\/api\/design-systems\/[^/]+\/files\/.+$/;
const DS_FILE_BODY_LIMIT_BYTES = Math.ceil((15 * 1024 * 1024 * 4) / 3) + 64 * 1024;

/** A design system's components bundle (routes/design-components.ts): bundle.js, bundle.css and index.d.ts as JSON strings, with room for escapes. */
const DS_BUNDLE_BODY = /^\/api\/design-systems\/[^/]+\/components\/bundle$/;
const DS_BUNDLE_LIMIT_BYTES = Math.ceil((LIVE_LIMITS.jsBytes + LIVE_LIMITS.cssBytes + LIVE_LIMITS.dtsBytes) * 1.25) + 64 * 1024;

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

const tooLarge = (max: number) => (c: Context) =>
  apiError(c, 413, "payload_too_large", `Request body too large: the limit is ${Math.floor(max / 1_000_000)} MB.`);
const pageBodyLimit = bodyLimit({ maxSize: PAGE_BODY_LIMIT_BYTES, onError: tooLarge(PAGE_BODY_LIMIT_BYTES) });
const smallBodyLimit = bodyLimit({ maxSize: BODY_LIMIT_BYTES, onError: tooLarge(BODY_LIMIT_BYTES) });
const docBodyLimit = bodyLimit({ maxSize: DOC_BODY_LIMIT_BYTES, onError: tooLarge(DOC_BODY_LIMIT_BYTES) });
const thumbBodyLimit = bodyLimit({ maxSize: THUMB_BODY_LIMIT_BYTES, onError: tooLarge(THUMB_BODY_LIMIT_BYTES) });
const siteBodyLimit = bodyLimit({ maxSize: SITE_BODY_LIMIT_BYTES, onError: tooLarge(SITE_BODY_LIMIT_BYTES) });
const dsFileBodyLimit = bodyLimit({ maxSize: DS_FILE_BODY_LIMIT_BYTES, onError: tooLarge(DS_FILE_BODY_LIMIT_BYTES) });
const bundleBodyLimit = bodyLimit({ maxSize: DS_BUNDLE_LIMIT_BYTES, onError: tooLarge(DS_BUNDLE_LIMIT_BYTES) });

/**
 * The rules every API request follows, whatever route answers it, with the
 * caller's auth middleware in its place. index.ts passes authMiddleware; the
 * HTTP tests pass a stand-in.
 *
 * - Every JSON error under /api is `{ error: { code, message } }`, flat
 *   `{ error, code }` for older CLIs (lib/errors.ts); /auth's stay flat with
 *   a `code`. Both wrap auth, so its own errors (a revoked API key's 401)
 *   follow the same rule.
 * - Bodies are capped before any route reads them: page HTML (publish, PUT,
 *   MCP) gets room for the Pro size limit as JSON; every other /api, /auth
 *   and /oauth request, and every write anywhere else (the PIN form, the
 *   consent form, the data layer), 1 MB (lib/input-limits.ts). The plan's
 *   own size limit and the data layer's 16 KB still apply after.
 * - CSRF: a signed-in browser's state-changing request under /api or /auth
 *   must send X-Aired-Request: 1 (middleware/csrf.ts). Calls without the
 *   session cookie (CLI, agents, API keys, Stripe) are unaffected. Some
 *   routes also name it themselves; this covers every route, publish and
 *   report included.
 *
 * JSON 404s and 405s for unknown /api paths and methods are the app's
 * notFound handler (index.ts), apiNotFound below.
 */
export function applyApiContract(app: Hono<AppBindings>, auth: MiddlewareHandler<AppBindings>): void {
  app.use("/api/*", apiErrorShape);
  app.use("/auth/*", withErrorCodes);
  app.use("*", auth);
  app.use("*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (PAGE_BODY.test(path)) return pageBodyLimit(c, next);
    if (THUMB_BODY.test(path)) return thumbBodyLimit(c, next);
    if (SITE_BODY.test(path)) return siteBodyLimit(c, next);
    if (DOC_BODY.test(path)) return docBodyLimit(c, next);
    if (DS_FILE_BODY.test(path)) return dsFileBodyLimit(c, next);
    if (DS_BUNDLE_BODY.test(path)) return bundleBodyLimit(c, next);
    if (path.startsWith("/api/") || path.startsWith("/auth/") || path.startsWith("/oauth/") || !READS.has(c.req.method)) {
      return smallBodyLimit(c, next);
    }
    await next();
  });
  app.use("/api/*", requireCsrfHeader);
  app.use("/auth/*", requireCsrfHeader);
}

/**
 * The JSON answer for an /api (or /oauth) path no route took: 405 with an
 * Allow header when some route takes the path with another method
 * (`allowedMethods`, routes/api-table.ts in index.ts), else 404. Null for any other path, which gets the
 * site's HTML 404.
 */
export function apiNotFound(c: Context, allowedMethods: (path: string) => string[] = () => []): Response | null {
  const path = new URL(c.req.url).pathname;
  if (path === "/api" || path.startsWith("/api/")) {
    const method = c.req.method;
    const allowed = allowedMethods(path);
    if (allowed.length > 0 && !allowed.includes(method === "HEAD" ? "GET" : method)) {
      c.header("Allow", allowed.join(", "));
      return apiError(c, 405, "method_not_allowed", `${method} isn't allowed on ${path}. Use ${allowed.join(" or ")}.`);
    }
    return apiError(c, 404, "not_found", `No API route matches ${method} ${path}.`);
  }
  if (path.startsWith("/oauth/")) return apiError(c, 404, "not_found", "Not found");
  return null;
}
