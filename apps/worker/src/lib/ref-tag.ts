/**
 * Link tags: `?ref=x-launch` on a link we post says which post sent a
 * visitor. Only these channel names count, alone or with a short label after
 * a dash, so a page's own unrelated ?ref= value is never kept. A tag names a
 * post or a page, never a person, and travels only in links: no cookie and no
 * browser storage (apps/web/app.js carries it from link to link).
 *
 *   x-launch          a post on X, labelled by us
 *   badge-<page id>   the aired badge on a public page (lib/aired-bar.ts)
 *   badge, embed      the badge where the page isn't named
 *
 * No imports, so tests load it directly.
 */
const TAG = /^(?:x|reddit|hn|linkedin|youtube|tiktok|instagram|producthunt|discord|github|email|badge|embed|remix)(?:-[A-Za-z0-9_-]{1,40})?$/;

/** The tag, or null when it isn't one of ours. Page ids are case-sensitive, so the case is kept. */
export function refTag(raw: unknown): string | null {
  return typeof raw === 'string' && TAG.test(raw) ? raw : null;
}

/**
 * The tag on a page's badge link: the post that brought the visitor, else the
 * page itself. A page that isn't open to everyone is never named.
 */
export function badgeRef(opts: { pageId: string; isPublic: boolean; visit: string | null }): string {
  if (opts.visit !== null) return opts.visit;
  return opts.isPublic ? (refTag(`badge-${opts.pageId}`) ?? 'badge') : 'badge';
}
