/**
 * What link tags (lib/ref-tag.ts) lead to, in D1 (migration 0048):
 * - ref_visits: opens of a published page through a tagged link, as a total
 *   per tag, page and day. Nothing about the visitor.
 * - users.signup_source: the tag a new account's first sign-in came with.
 *
 * Read with scripts/sources.mjs. Only type imports, so tests run this against
 * the real migrations.
 */

/** New tag and page pairs counted per day. The tag is public input: this bounds what junk links can add. */
export const MAX_NEW_ROWS_PER_DAY = 500;

export async function countRefVisit(db: D1Database, tag: string, pageId: string, nowMs: number): Promise<void> {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  await db
    .prepare(
      `INSERT INTO ref_visits (day, tag, page_id, visits)
       SELECT ?, ?, ?, 1
       WHERE EXISTS (SELECT 1 FROM ref_visits WHERE day = ? AND tag = ? AND page_id = ?)
          OR (SELECT COUNT(*) FROM ref_visits WHERE day = ?) < ?
       ON CONFLICT (day, tag, page_id) DO UPDATE SET visits = visits + 1`,
    )
    .bind(day, tag, pageId, day, tag, pageId, day, MAX_NEW_ROWS_PER_DAY)
    .run();
}

/** Never throws: not knowing where a signup came from must not stop it. */
export async function saveSignupSource(db: D1Database, userId: number, tag: string): Promise<void> {
  try {
    await db.prepare('UPDATE users SET signup_source = ? WHERE id = ? AND signup_source IS NULL').bind(tag, userId).run();
  } catch (err) {
    console.error({ event: 'signup_source_save_failed', uid: userId, error: err instanceof Error ? err.message : String(err) });
  }
}
