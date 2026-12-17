/**
 * Where a sign-in may send the browser afterwards. A fixed list plus page
 * links and the CLI device page, so a crafted return= can't redirect off-site.
 * No imports, so tests load it directly.
 */

// Valid return paths for post-login redirect
const ALLOWED_RETURN_PATHS = [
  '/dashboard',
  '/dashboard?keep=1', // the publish form's "sign in free to keep it" (lib/signup-via.ts)
  '/',
  '/pricing', // the Founding Pro button (apps/web/app.js)
  '/upgrade',
  '/upgrade?interval=year',
  '/upgrade?interval=month',
  '/claim',
  '/device',
];
const ALLOWED_RETURN_PREFIX = '/p/';
/** /device?code=ABCD-EFGH (the CLI device page with its code filled in). */
const DEVICE_RETURN = /^\/device\?code=[A-Z0-9-]{1,16}$/;
/** /authorize?… (an MCP client's OAuth request, resumed after signing in). Same path, URL-safe query. */
const AUTHORIZE_RETURN = /^\/authorize\?[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]{1,4000}$/;

/** /connect/mcp/finish?t=… (an MCP server's sign-in, finished once the owner is signed in to aired; routes/source-connect.ts). */
const CONNECT_FINISH_RETURN = /^\/connect\/mcp\/finish\?t=[A-Za-z0-9_-]{43}$/;

/** /ds/<key> (a brand book shared with specific people: they sign in, then come back to it). */
const BOOK_RETURN = /^\/ds\/[A-Za-z0-9]{8,32}$/;

/** /dashboard?template=<name> (aired.sh/templates' "Use this template", resumed after signing in). */
export const TEMPLATE_RETURN = /^\/dashboard\?template=[a-z0-9-]{1,40}$/;

export function isAllowedReturn(path: string): boolean {
  return ALLOWED_RETURN_PATHS.includes(path) || TEMPLATE_RETURN.test(path) || path.startsWith(ALLOWED_RETURN_PREFIX) || DEVICE_RETURN.test(path) || AUTHORIZE_RETURN.test(path) || CONNECT_FINISH_RETURN.test(path) || BOOK_RETURN.test(path);
}

