/**
 * Where a multi-file site's visitor is sent once the viewer has let them in
 * and counted the view (routes/viewer.ts, routes/site-serve.ts): the site's
 * folder, /p/<id>/, where relative links work; or for a site with a PIN, a
 * list of people, a view limit or a lock to data rooms, the signed folder /p/<id>/~<grant>/
 * (lib/site-grant.ts). Embeds use /embed/<id>/ the same way.
 *
 * Only .ts imports, so tests load it directly.
 */

import { countedMark, grantNeedsNetwork, makeGrant, siteNeedsGrant, type GrantGate, type GrantRoom, type GrantVia } from "./site-grant.ts";
import { networkKey } from "./visitor-key.ts";

/**
 * The network a view-limited site's grant, or a room grant, is tied to: a
 * keyed hash of the visitor's address (lib/visitor-key.ts), never the
 * address itself, and only for those grants. Null for every other grant.
 */
export async function grantNetwork(secret: string, gate: GrantGate, headers: Headers, via: GrantVia | null = null): Promise<string | null> {
  return grantNeedsNetwork(gate, via) ? await networkKey(secret, headers.get("CF-Connecting-IP") ?? "unknown") : null;
}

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
  /** The people list as the gate read it (people-only sites). */
  entries: readonly string[];
  /** The request's headers, for grantNetwork. */
  headers: Headers;
  /** A site locked to data rooms: its lock material and how the visitor came in (lib/site-grant.ts). */
  room?: GrantRoom | null;
  /** The site's folder when it isn't siteFolder(id, embed): a custom domain's /<path>/. */
  folder?: string;
  /** The custom domain the grant is minted on (null on aired's own hosts): it works only there. */
  host?: string | null;
  path: string;
  search: string;
  nowSec: number;
}): Promise<Response> {
  const folder = input.folder ?? siteFolder(input.id, input.embed);
  const headers = new Headers({ "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" });
  const room = input.room ?? null;
  if (siteNeedsGrant(input.gate, room !== null)) {
    const grant = await makeGrant(input.secret, input.id, input.gate, { entries: input.entries, net: await grantNetwork(input.secret, input.gate, input.headers, room?.via ?? null), host: input.host ?? null }, input.nowSec, room);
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
