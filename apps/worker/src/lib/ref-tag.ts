/**
 * Link tags: `?ref=x-launch` on a link we post says which post sent a
 * visitor. This is only the shape; a tag counts for anything once it's in D1
 * ref_tags (lib/ref-store.ts), so nobody else's label is ever kept. A tag
 * names a post, never a person, and travels only in links: no cookie and no
 * browser storage (apps/web/app.js carries it from link to link).
 *
 * No imports, so tests load it directly.
 */
const TAG = /^(?:x|reddit|hn|linkedin|youtube|tiktok|instagram|producthunt|discord|github|email|badge|embed|remix)(?:-[A-Za-z0-9_-]{1,40})?$/;

/** The tag, or null when it doesn't look like one of ours. */
export function refTag(raw: unknown): string | null {
  return typeof raw === 'string' && TAG.test(raw) ? raw : null;
}
