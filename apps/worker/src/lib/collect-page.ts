/**
 * What GET /p/:id adds for a page that uses the data layer
 * (lib/collect-runtime.ts usesDataLayer): the window.aired script, with
 * tokens for this viewer on this page (collect's, and the db token that
 * says who the viewer is, lib/viewer-identity.ts), and the viewer cookie
 * when the browser has none yet. Pages without an owner get the script with
 * saving turned off, so their calls fail with sign_in_required instead of
 * throwing. Every other page gets nothing.
 */

import { VIEWER_COOKIE_SECONDS, VIEWER_TOKEN_SECONDS } from "./collect-limits.ts";
import { DB_NAMED_TOKEN_SECONDS, DB_TOKEN_SECONDS } from "./db-limits.ts";
import { collectRuntime, usesDataLayer } from "./collect-runtime.ts";
import { mintViewerToken, newViewerCookie, pageGate, usableSecret, validViewerCookie, viewerCookieHeader, viewerKey } from "./collect-token.ts";
import { airedViewerId, cleanName, emailViewerId, mintDbToken, type Viewer } from "./viewer-identity.ts";

export { VIEWER_COOKIE } from "./collect-token.ts";

export type DataLayerPage = { script: string; setCookie: string | null; dbToken: string | null; viewer: Viewer | null };

/**
 * Who the viewer is known as, beyond a browser: the email an "only these
 * people" page confirmed, or an aired account that chose "save as you" on
 * this page (routes/page-db.ts). null: anonymous.
 */
export type KnownViewer =
  | { kind: "email"; email: string }
  | { kind: "aired"; userId: number; name: string | null; email: string | null }
  | null;

export async function dataLayerFor(opts: {
  secret: string;
  origin: string;
  id: string;
  ownerId: number | null;
  /** The PIN as stored (a hash), or null: the token stops working when it changes. */
  pin: string | null;
  html: string;
  cookie: string | undefined;
  nowMs: number;
  known?: KnownViewer;
  /** Where the page itself opens (lib/pages-origin.ts pageBase). Default: origin. */
  pageOrigin?: string;
}): Promise<DataLayerPage | null> {
  if (!usesDataLayer(opts.html)) return null;
  // No owner (nobody could read the data), or no secret to sign with: saving stays off.
  if (opts.ownerId === null || !usableSecret(opts.secret)) {
    return { script: collectRuntime({ enabled: false, reason: "sign_in_required" }), setCookie: null, dbToken: null, viewer: null };
  }
  const existing = validViewerCookie(opts.cookie);
  const cookie = existing ?? newViewerCookie();
  const anon = await viewerKey(opts.secret, opts.id, cookie);
  const gate = await pageGate(opts.secret, opts.id, opts.pin);
  const nowSec = Math.floor(opts.nowMs / 1000);
  const token = await mintViewerToken(opts.secret, opts.id, anon, nowSec + VIEWER_TOKEN_SECONDS, gate);
  const known = opts.known ?? null;
  let viewer: Viewer;
  if (known?.kind === "email") viewer = { id: await emailViewerId(opts.secret, opts.id, known.email), kind: "email", email: known.email, name: null };
  else if (known?.kind === "aired") viewer = { id: await airedViewerId(opts.secret, opts.id, known.userId), kind: "aired", email: known.email, name: cleanName(known.name), userId: known.userId };
  else viewer = { id: anon, kind: "anonymous", email: null, name: null };
  const dbToken = await mintDbToken(opts.secret, opts.id, viewer, nowSec + (viewer.kind === "anonymous" ? DB_TOKEN_SECONDS : DB_NAMED_TOKEN_SECONDS), gate);
  return {
    script: collectRuntime({ enabled: true, origin: opts.origin, id: opts.id, token, viewer: anon, db: { token: dbToken, viewer }, ...(opts.pageOrigin !== undefined ? { pageOrigin: opts.pageOrigin } : {}) }),
    setCookie: existing === null ? viewerCookieHeader(cookie, VIEWER_COOKIE_SECONDS) : null,
    dbToken,
    viewer,
  };
}
