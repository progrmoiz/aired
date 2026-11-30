import { renderShots, type ShotEnv, type ShotJob } from "./og-render.js";
import { renderAllowed, type ShotPage } from "./og-shot.js";

/** Deferred renders the cron draws per run (one browser, ~12 s of starts). */
export const DUE_SHOTS_PER_RUN = 5;

/**
 * The cron's half of the update throttle (og-render.ts refreshShot): draws
 * the pages whose put-off render is due, from what is stored now. A page
 * that is gone, expired or too big just has its due_at cleared. It lives
 * here, not in og-render.ts, because the renderer itself never reads KV.
 */
export async function runDueShots(
  env: ShotEnv & { PAGES_KV: KVNamespace },
  parse: (raw: string) => ShotPage | null,
  now: number = Date.now(),
): Promise<string[]> {
  const { results } = await env.DB
    .prepare("SELECT id FROM page_shots WHERE due_at IS NOT NULL AND due_at <= ? ORDER BY due_at LIMIT ?")
    .bind(now, DUE_SHOTS_PER_RUN)
    .all<{ id: string }>();
  if (results.length === 0) return [];
  const ids = results.map((r) => r.id);
  // Cleared first: a render that fails waits a day like any other try.
  await env.DB.batch(ids.map((id) => env.DB.prepare("UPDATE page_shots SET due_at = NULL WHERE id = ?").bind(id)));
  const jobs: ShotJob[] = [];
  for (const id of ids) {
    const raw = await env.PAGES_KV.get(`page:${id}`);
    const page = raw === null ? null : parse(raw);
    if (page === null || !renderAllowed(page, now)) continue;
    const obj = await env.PAGES_BUCKET.get(`pages/${id}/index.html`);
    if (obj === null) continue;
    jobs.push({ id, page, html: await obj.text(), htmlEtag: obj.etag });
  }
  return jobs.length === 0 ? [] : renderShots(env, jobs);
}
