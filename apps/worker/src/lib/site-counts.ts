import { registeredTag } from './ref-store.ts';
import { sourceName } from './site-visit.ts';
import { utcDay } from './view-event.ts';

/**
 * Daily totals of visits to aired.sh's own pages and publishes from its forms,
 * in D1 (migration 0054), read by scripts/usage.mjs. One number per day, step,
 * page and source, with nothing about the visitor.
 */

export type SiteStep = 'visit' | 'publish';

/** Source names come from outside: past this many rows in a day, new ones count as 'other'. */
export const MAX_ROWS_A_DAY = 500;

export async function countSite(db: D1Database, v: { step: SiteStep; page: string; source: string }, nowMs: number): Promise<void> {
  await db
    .prepare(
      `WITH v (day, step, page, source) AS (SELECT ?, ?, ?, ?)
       INSERT INTO site_counts (day, step, page, source, n)
       SELECT v.day, v.step, v.page,
         CASE WHEN EXISTS (SELECT 1 FROM site_counts s WHERE s.day = v.day AND s.step = v.step AND s.page = v.page AND s.source = v.source)
                OR (SELECT COUNT(*) FROM site_counts s WHERE s.day = v.day) < ${MAX_ROWS_A_DAY}
              THEN v.source ELSE 'other' END,
         1
       FROM v WHERE true
       ON CONFLICT (day, step, page, source) DO UPDATE SET n = n + 1`,
    )
    .bind(utcDay(nowMs), v.step, v.page, v.source)
    .run();
}

/** The source to count under: one of our link tags first, then the site it came from. */
export async function visitSource(db: D1Database, v: { from?: unknown; utm?: unknown; ref?: unknown }, siteHost: string): Promise<string> {
  const tag = await registeredTag(db, v.ref);
  return tag !== null && v.from !== 'inside' ? `tag:${tag}` : sourceName(v, siteHost);
}
