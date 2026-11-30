/**
 * Where a multi-file site's visitor is sent once the viewer has let them in
 * and counted the view (routes/viewer.ts, routes/site-serve.ts): the site's
 * folder, /p/<id>/, where relative links work; or for a site with a PIN, a
 * list of people or a view limit, the signed folder /p/<id>/~<grant>/
 * (lib/site-grant.ts). Embeds use /embed/<id>/ the same way.
 *
 * Only .ts imports, so tests load it directly.
 */

import { countedMark, makeGrant, siteNeedsGrant, type GrantGate } from "./site-grant.ts";

/** The name of a public site's "already counted" cookie. */
export const countedCookie = (id: string) => `sc_${id}`;

/** A site path as a URL path: each segment encoded, slashes kept. */
export function encodeSitePath(path: string): string {
  return path === "" ? "" : path.split("/").map(encodeURIComponent).join("/");
}

/** The site's folder for this kind of link: /p/<id>/ or /embed/<id>/. */
export const siteFolder = (id: string, embed: boolean) => `/${embed ? "embed" : "p"}/${id}/`;

/**
 * The redirect into the site, for a view just counted: to the signed folder
 * when the page is gated, else to the plain folder with the counted mark.
 * `search` is the request's query (?r= recipient links keep working).
 */
export async function siteRedirect(input: {
  secret: string;
  id: string;
  embed: boolean;
  gate: GrantGate;
  path: string;
  search: string;
  nowSec: number;
}): Promise<Response> {
  const folder = siteFolder(input.id, input.embed);
  const headers = new Headers({ "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" });
  if (siteNeedsGrant(input.gate)) {
    const grant = await makeGrant(input.secret, input.id, input.gate, input.nowSec);
    headers.set("Location", `${folder}~${grant}/${encodeSitePath(input.path)}${input.search}`);
    return new Response(null, { status: 302, headers });
  }
  headers.set("Location", `${folder}${encodeSitePath(input.path)}${input.search}`);
  if (input.secret) {
    headers.append(
      "Set-Cookie",
      `${countedCookie(input.id)}=${await countedMark(input.secret, input.id, input.nowSec)}; Path=${folder}; HttpOnly; Secure; SameSite=Lax; Max-Age=30`,
    );
  }
  return new Response(null, { status: 302, headers });
}
