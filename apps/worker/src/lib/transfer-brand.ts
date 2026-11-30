import { logoDataUri, sniffLogo } from "./brand-kit.ts";
import { logoObject } from "./brand-store.ts";
import { loadPage, updatePage, type PageEnv } from "./page-write.ts";
import { readSidecar } from "./page-content.ts";
import { siteOrigin } from "./origin.ts";

/**
 * A transferred page's design-system logo (lib/transfer.ts). An HTML page
 * published with a design system links its logo at /brand/<kit>/<variant>
 * (lib/page-content.ts), and that kit stays with the previous owner, who
 * could later swap the image for something else on a page that's no longer
 * theirs. On accept, each link to a kit of the previous owner is replaced
 * by the logo itself, as a data: URI, in a new version of the page (so
 * History keeps the old one). A logo that's gone becomes a blank image.
 * Markdown docs and decks already carry their logo inline.
 */

const TRANSPARENT = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** Links to aired's brand logos in a page, on aired's own hosts: [whole link, kit id, variant]. */
export function brandLogoLinks(html: string, origin: string): Array<{ link: string; kit: string; variant: "light" | "dark" }> {
  const hosts = new Set(["aired.sh", "www.aired.sh"]);
  try {
    hosts.add(new URL(origin).host);
  } catch {
    // the default hosts only
  }
  const out: Array<{ link: string; kit: string; variant: "light" | "dark" }> = [];
  const re = /https?:\/\/([A-Za-z0-9.:-]{1,253})\/brand\/([A-Za-z0-9]{8,32})\/(light|dark)(?:\?v=[A-Za-z0-9_-]{0,64})?/g;
  for (const m of html.matchAll(re)) {
    if (!hosts.has(m[1]!)) continue;
    out.push({ link: m[0], kit: m[2]!, variant: m[3] as "light" | "dark" });
  }
  return out;
}

/**
 * The page's HTML with every logo link to a design system its owner doesn't
 * own replaced by the logo itself (a data: URI; a blank image when the logo
 * is gone). Links to the owner's own systems, and to systems that no longer
 * exist, are left as they are. Null when nothing changed.
 */
export async function inlineForeignLogos(env: Pick<PageEnv, "DB" | "PAGES_BUCKET"> & { SITE_ORIGIN?: string }, html: string, ownerId: number | null): Promise<string | null> {
  if (ownerId === null) return null;
  const links = brandLogoLinks(html, siteOrigin(env));
  if (links.length === 0) return null;
  const kits = [...new Set(links.map((l) => l.kit))];
  const { results } = await env.DB
    .prepare(`SELECT id, owner_id FROM brand_kits WHERE id IN (${kits.map(() => "?").join(", ")})`)
    .bind(...kits)
    .all<{ id: string; owner_id: number | null }>();
  const foreign = new Set(results.filter((r: { owner_id: number | null }) => r.owner_id !== ownerId).map((r: { id: string }) => r.id));
  if (foreign.size === 0) return null;
  const inline = new Map<string, string>();
  for (const l of links) {
    if (!foreign.has(l.kit) || inline.has(`${l.kit}/${l.variant}`)) continue;
    const found = await logoObject(env, l.kit, l.variant);
    let uri = TRANSPARENT;
    if (found !== null) {
      const bytes = new Uint8Array(await new Response(found.body as BodyInit).arrayBuffer());
      const type = sniffLogo(bytes);
      if (type !== null) uri = logoDataUri(type, bytes);
    }
    inline.set(`${l.kit}/${l.variant}`, uri);
  }
  let next = html;
  for (const l of links) {
    const uri = inline.get(`${l.kit}/${l.variant}`);
    if (uri !== undefined) next = next.split(l.link).join(uri);
  }
  return next === html ? null : next;
}

/**
 * After a transfer: the previous owner's design-system logos copied into the
 * page (the new owner owns none of their systems), as a new version. True
 * when the page changed. A restore of an older version does the same
 * (routes/versions.ts), so History can't bring the old links back.
 */
export async function detachBrandLogos(env: PageEnv & { SITE_ORIGIN?: string }, pageId: string): Promise<boolean> {
  const page = await loadPage(env, pageId);
  if (page === null) return false;
  const obj = await env.PAGES_BUCKET.get(`pages/${pageId}/index.html`);
  if (obj === null) return false;
  const next = await inlineForeignLogos(env, await obj.text(), page.row.ownerId);
  if (next === null) return false;
  await updatePage(env, page, next, page.row.title, Date.now(), await readSidecar(env.PAGES_BUCKET, pageId), {
    actor: "owner",
    client: null,
    message: "Design system logo copied into the page when it changed owner",
  });
  return true;
}
