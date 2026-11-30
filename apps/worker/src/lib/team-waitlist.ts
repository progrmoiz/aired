/**
 * The Team waitlist (pricing study v2): Team isn't built, so the pricing
 * card collects emails from people who want it. Pass mark for the 1–14 Dec
 * test: 5+ teams. Stored in D1 `team_waitlist` (migrations/0037).
 *
 * - Emails are normalised: trimmed, Unicode NFKC, lowercased. One row per email.
 * - Joining again answers the same as the first time and changes nothing but
 *   a missing account link or team size, so the answer never says whether an
 *   address was already on the list.
 * - Limits: the route puts the in-memory limiter in front (TIERS.waitlist,
 *   per IP, with the REPORT_BURST binding); here, new rows are capped at
 *   WAITLIST_PER_DAY across everyone, inside the insert itself.
 * - Deleted with the account (lib/billing/forget.ts): rows it made while
 *   signed in, and rows for any of its emails.
 *
 * No runtime imports, so tests run the real SQL over node:sqlite.
 */

export const WAITLIST_PER_DAY = 500;
export const EMAIL_MAX = 254;
export const EDITORS_MAX = 1000;

/** Free mail providers: an address here is a person, not a company, in the admin count. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'outlook.com', 'hotmail.com',
  'hotmail.co.uk', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'pm.me', 'gmx.com', 'gmx.de', 'gmx.net', 'mail.com', 'yandex.com', 'yandex.ru', 'zoho.com',
  'hey.com', 'fastmail.com', 'qq.com', '163.com', '126.com', 'web.de', 'mail.ru', 'tutanota.com', 'duck.com',
]);

// One @, a dot in the domain, no spaces or angle brackets. Deliverability isn't checked.
const EMAIL = /^[^\s@<>"',;:()[\]\\]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** An email as we store it (trimmed, NFKC, lowercase), or null when it isn't one. */
export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const email = raw.normalize('NFKC').trim().toLowerCase();
  if (email.length < 3 || email.length > EMAIL_MAX) return null;
  return EMAIL.test(email) ? email : null;
}

export type WaitlistInput = { email: string; editors: number | null };

/**
 * A request body as a waitlist entry, or the reason it's refused. `fallback`
 * is the signed-in account's email, used when the body has none.
 */
export function parseWaitlist(
  body: unknown,
  fallback: string | null,
): { ok: true; input: WaitlistInput } | { ok: false; error: string } | { ok: 'trap' } {
  const b = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (b === null) return { ok: false, error: 'Request body must be a JSON object' };
  // A field people never see: filled in means a bot. Answered as if joined.
  if (typeof b.website === 'string' && b.website.trim() !== '') return { ok: 'trap' };
  const given = b.email === undefined || b.email === null || b.email === '' ? fallback : b.email;
  const email = normaliseEmail(given);
  if (email === null) return { ok: false, error: 'Enter a valid email address' };
  let editors: number | null = null;
  if (b.editors !== undefined && b.editors !== null && b.editors !== '') {
    const n = typeof b.editors === 'string' ? Number(b.editors) : b.editors;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > EDITORS_MAX) {
      return { ok: false, error: `editors must be a whole number from 1 to ${EDITORS_MAX}` };
    }
    editors = n;
  }
  return { ok: true, input: { email, editors } };
}

/**
 * Add an email, or update the row it already has (a missing account link or
 * team size only). A new row is refused once WAITLIST_PER_DAY rows were added
 * in the last day; the check and the insert are one statement.
 * Returns 'full' only when a new row was refused.
 */
export async function joinWaitlist(
  db: D1Database,
  input: WaitlistInput,
  userId: number | null,
  now: number,
): Promise<'ok' | 'full'> {
  const domain = input.email.slice(input.email.lastIndexOf('@') + 1);
  const existing = await db.prepare('SELECT 1 AS x FROM team_waitlist WHERE email = ?').bind(input.email).first();
  if (existing !== null) {
    await db
      .prepare('UPDATE team_waitlist SET user_id = COALESCE(user_id, ?), editors = COALESCE(?, editors) WHERE email = ?')
      .bind(userId, input.editors, input.email)
      .run();
    return 'ok';
  }
  const res = await db
    .prepare(
      `INSERT INTO team_waitlist (email, domain, user_id, editors, created_at)
       SELECT ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM team_waitlist WHERE created_at > ?) < ?
       ON CONFLICT (email) DO UPDATE SET user_id = COALESCE(team_waitlist.user_id, excluded.user_id),
         editors = COALESCE(excluded.editors, team_waitlist.editors)`,
    )
    .bind(input.email, domain, userId, input.editors, now, now - 86_400_000, WAITLIST_PER_DAY)
    .run();
  return Number(res.meta?.changes ?? 0) > 0 ? 'ok' : 'full';
}

export type WaitlistCount = {
  total: number;
  /** Distinct company domains (not free mail): the closest thing to "teams". */
  companies: number;
  signed_in: number;
  last_7_days: number;
  /** Entries per UTC day, newest first, last 30 days. */
  by_day: Array<{ day: string; n: number }>;
};

/** The admin view: counts only, no addresses. */
export async function countWaitlist(db: D1Database, now: number): Promise<WaitlistCount> {
  const totals = await db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN user_id IS NOT NULL THEN 1 ELSE 0 END) AS signed_in,
              SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS week
       FROM team_waitlist`,
    )
    .bind(now - 7 * 86_400_000)
    .first<{ total: number; signed_in: number | null; week: number | null }>();
  const domains = await db.prepare('SELECT DISTINCT domain FROM team_waitlist').all<{ domain: string }>();
  const days = await db
    .prepare(
      `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n
       FROM team_waitlist WHERE created_at > ? GROUP BY day ORDER BY day DESC`,
    )
    .bind(now - 30 * 86_400_000)
    .all<{ day: string; n: number }>();
  return {
    total: Number(totals?.total ?? 0),
    companies: (domains.results ?? []).filter((r) => !FREE_MAIL_DOMAINS.has(r.domain)).length,
    signed_in: Number(totals?.signed_in ?? 0),
    last_7_days: Number(totals?.week ?? 0),
    by_day: (days.results ?? []).map((r) => ({ day: String(r.day), n: Number(r.n) })),
  };
}
