/**
 * The questions behind scripts/usage.mjs, as SQL over D1: who visits aired.sh
 * and from where, how many of those publish, which tools publish, how
 * accounts are made, and who comes back. Reads only.
 *
 * No imports, so tests load it directly.
 */

/** Ids are numbers from the command line and days a checked integer, so both are safe in SQL. */
export function usageQueries(o: { days: number; skip: readonly number[]; nowMs: number }): Record<string, string> {
  if (!Number.isInteger(o.days) || o.days < 1 || o.days > 3650) throw new Error('days must be 1 to 3650');
  if (!o.skip.every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error('skip must be account ids');
  const since = new Date(o.nowMs - (o.days - 1) * 86_400_000).toISOString().slice(0, 10);
  const sinceMs = Date.parse(`${since}T00:00:00Z`);
  const not = (col: string) => (o.skip.length > 0 ? `AND (${col} IS NULL OR ${col} NOT IN (${o.skip.join(', ')}))` : '');
  const site = (by: string) =>
    `SELECT ${by}, SUM(CASE WHEN step = 'visit' THEN n ELSE 0 END) AS visits, SUM(CASE WHEN step = 'publish' THEN n ELSE 0 END) AS published
     FROM site_counts WHERE day >= '${since}' GROUP BY ${by} ORDER BY visits DESC, published DESC LIMIT 40`;
  // Ids below 10^12 are GitHub-era accounts, whose row can be made long after they signed up.
  const newUsers = `FROM users u WHERE u.id >= 1000000000000 AND u.created_at >= '${since}' ${not('u.id')}`;
  return {
    'Visits to aired.sh, by where they came from': site('source'),
    'Visits to aired.sh, by page': site('page'),
    'Pages made, by way in': `SELECT COALESCE(source, '(not recorded)') AS way_in, COUNT(*) AS pages, SUM(owner_id IS NOT NULL) AS in_an_account
       FROM pages WHERE created_at >= ${sinceMs} ${not('owner_id')} GROUP BY 1 ORDER BY pages DESC`,
    'Pages sent by a tool or script, by name': `SELECT COALESCE(agent, '(didn''t say)') AS tool, COUNT(*) AS pages, SUM(owner_id IS NOT NULL) AS in_an_account
       FROM pages WHERE created_at >= ${sinceMs} AND source NOT IN ('home', 'viewer', 'guide', 'web') ${not('owner_id')} GROUP BY 1 ORDER BY pages DESC LIMIT 40`,
    'New accounts, by how they signed up': `SELECT COALESCE(u.signup_via, '(not recorded)') AS signed_up_to, COALESCE(u.signup_source, '') AS link_tag, COUNT(*) AS accounts,
         SUM(EXISTS (SELECT 1 FROM pages p WHERE p.owner_id = u.id)) AS published
       ${newUsers} GROUP BY 1, 2 ORDER BY accounts DESC`,
    'New accounts, by how their first page was made': `SELECT COALESCE((SELECT COALESCE(p.source, '(not recorded)') FROM pages p WHERE p.owner_id = u.id ORDER BY p.created_at LIMIT 1), '(no page yet)') AS first_page, COUNT(*) AS accounts
       ${newUsers} GROUP BY 1 ORDER BY accounts DESC`,
    'Accounts that came back': `SELECT COUNT(*) AS published, COALESCE(SUM(days > 1), 0) AS on_another_day FROM (
         SELECT COUNT(DISTINCT date(created_at / 1000, 'unixepoch')) AS days FROM pages
         WHERE owner_id IS NOT NULL AND created_at >= ${sinceMs} ${not('owner_id')} GROUP BY owner_id)`,
  };
}
