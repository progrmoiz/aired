import { refTag } from './ref-tag.ts';

/**
 * What link tags (lib/ref-tag.ts) lead to, in D1 (migration 0048):
 * - ref_tags: the tags we made. Anything else in a link is ignored.
 * - ref_visits: opens of published pages through a tagged link, as a total
 *   per tag and day. Not which page, and nothing about the visitor.
 * - users.signup_source: the tag a new account's first sign-in came with.
 *
 * Tags are made and totals read with scripts/sources.mjs. Numbers are a
 * guide: anyone can open a tagged link many times.
 */

/** The link's tag if it's one we made, else null (also when D1 can't say). */
export async function registeredTag(db: D1Database, raw: unknown): Promise<string | null> {
  const tag = refTag(raw);
  if (tag === null) return null;
  try {
    return (await db.prepare('SELECT 1 AS x FROM ref_tags WHERE tag = ?').bind(tag).first()) === null ? null : tag;
  } catch (err) {
    console.error({ event: 'ref_tag_read_failed', error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** One more open today for a registered tag. */
export async function countRefVisit(db: D1Database, tag: string, nowMs: number): Promise<void> {
  await db
    .prepare('INSERT INTO ref_visits (day, tag, visits) VALUES (?, ?, 1) ON CONFLICT (day, tag) DO UPDATE SET visits = visits + 1')
    .bind(new Date(nowMs).toISOString().slice(0, 10), tag)
    .run();
}

/** Never throws: not knowing where a signup came from must not stop it. */
export async function saveSignupSource(db: D1Database, userId: number, raw: string): Promise<void> {
  try {
    const tag = await registeredTag(db, raw);
    if (tag !== null) await db.prepare('UPDATE users SET signup_source = ? WHERE id = ? AND signup_source IS NULL').bind(tag, userId).run();
  } catch (err) {
    console.error({ event: 'signup_source_save_failed', uid: userId, error: err instanceof Error ? err.message : String(err) });
  }
}
