/**
 * The Team waitlist (pricing study v2): Team isn't built, so the pricing
 * card collects emails from people who want it. Pass mark for the 1–14 Dec
 * test: 5+ teams. Stored in D1 `team_waitlist` (migrations/0038_pricing_v2.sql).
 *
 * - One row per inbox: keyed by emailKey (lib/email-key.ts), which drops a
 *   +tag, Gmail dots and invisible characters.
 * - The answer never says whether an address was already listed: a known and
 *   a new address get the same answer, including when the daily caps are full.
 * - Only the signed-in owner of an address (their account email has the same
 *   key) can link it to their account (user_id) or change its team size.
 *   Rows with user_id are the confirmed ones; the admin count shows them apart.
 * - Limits: the route puts the in-memory limiter in front (TIERS.waitlist, per
 *   network, so a rotating IPv6 /64 is one bucket); here, new rows are capped
 *   per domain (unconfirmed rows only; an owner signed in with the address
 *   always gets through it) and across everyone per day, inside the insert itself.
 * - Deleted with the account (lib/billing/forget.ts), when Team launches, and
 *   after WAITLIST_KEEP_MS (housekeeping, pruneWaitlist).
 *
 * No runtime imports beyond lib/email-key.ts, so tests run the real SQL over node:sqlite.
 */
import { emailDomain, emailKey, normaliseEmail } from './email-key.ts';

export const WAITLIST_PER_DAY = 500;
/** New rows a day for one domain; free mail providers are many people, so they get more. */
export const WAITLIST_PER_DOMAIN_DAY = 20;
export const WAITLIST_PER_FREE_MAIL_DAY = 200;
export const EDITORS_MAX = 1000;
/** Kept for 12 months at most (privacy policy). */
export const WAITLIST_KEEP_MS = 365 * 86_400_000;
const DAY = 86_400_000;

/** Free mail providers: an address here is a person, not a company, in the admin count. */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com', 'outlook.com', 'hotmail.com',
  'hotmail.co.uk', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'pm.me', 'gmx.com', 'gmx.de', 'gmx.net', 'mail.com', 'yandex.com', 'yandex.ru', 'zoho.com',
  'hey.com', 'fastmail.com', 'qq.com', '163.com', '126.com', 'web.de', 'mail.ru', 'tutanota.com', 'duck.com',
]);

export type WaitlistInput = { email: string; key: string; editors: number | null };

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
  const key = emailKey(given);
  if (email === null || key === null) return { ok: false, error: 'Enter a valid email address' };
  let editors: number | null = null;
  if (b.editors !== undefined && b.editors !== null && b.editors !== '') {
    const n = typeof b.editors === 'string' ? Number(b.editors) : b.editors;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > EDITORS_MAX) {
      return { ok: false, error: `editors must be a whole number from 1 to ${EDITORS_MAX}` };
    }
    editors = n;
  }
  return { ok: true, input: { email, key, editors } };
}

/** The signed-in caller, as far as the waitlist cares: their id and their account email's key. */
export type WaitlistCaller = { id: number; emailKey: string | null } | null;

function domainCap(domain: string): number {
  return FREE_MAIL_DOMAINS.has(domain) ? WAITLIST_PER_FREE_MAIL_DAY : WAITLIST_PER_DOMAIN_DAY;
}

/**
 * Add an address. 'full' when today's caps (everyone, or this domain) are
 * reached, checked first and answered the same whether or not the address is
 * already listed. A listed address changes only when the caller owns it:
 * then it's linked to their account and its team size updated.
 */
export async function joinWaitlist(
  db: D1Database,
  input: WaitlistInput,
  caller: WaitlistCaller,
  now: number,
): Promise<'ok' | 'full'> {
  const domain = emailDomain(input.key);
  const cap = domainCap(domain);
  // The owner of the address, signed in with it: confirmed, so the per-domain
  // cap (which only guards against made-up addresses) doesn't apply to them.
  const owner = caller !== null && caller.emailKey === input.key ? caller.id : null;
  const counts = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM team_waitlist WHERE created_at > ?) AS everyone,
              (SELECT COUNT(*) FROM team_waitlist WHERE domain = ? AND user_id IS NULL AND created_at > ?) AS this_domain`,
    )
    .bind(now - DAY, domain, now - DAY)
    .first<{ everyone: number; this_domain: number }>();
  if (Number(counts?.everyone ?? 0) >= WAITLIST_PER_DAY) return 'full';
  if (owner === null && Number(counts?.this_domain ?? 0) >= cap) return 'full';

  const res = await db
    .prepare(
      `INSERT INTO team_waitlist (email_key, email, domain, user_id, added_by, editors, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM team_waitlist WHERE created_at > ?) < ?
         AND (? = 1 OR (SELECT COUNT(*) FROM team_waitlist WHERE domain = ? AND user_id IS NULL AND created_at > ?) < ?)
       ON CONFLICT (email_key) DO NOTHING`,
    )
    .bind(
      // added_by only for someone else's address: the owner's own row is theirs by user_id.
      input.key, input.email, domain, owner, owner === null ? (caller?.id ?? null) : null, input.editors, now,
      now - DAY, WAITLIST_PER_DAY,
      owner === null ? 0 : 1, domain, now - DAY, cap,
    )
    .run();
  if (Number(res.meta?.changes ?? 0) > 0) return 'ok';
  // Already listed (or a parallel request filled the cap a moment ago): only
  // its owner changes it, and confirming it takes it out of the hands of
  // whoever added it (added_by cleared, so their account deletion leaves it).
  if (owner !== null) {
    await db
      .prepare('UPDATE team_waitlist SET user_id = ?, added_by = NULL, editors = COALESCE(?, editors) WHERE email_key = ?')
      .bind(owner, input.editors, input.key)
      .run();
  }
  return 'ok';
}

export type WaitlistCount = {
  total: number;
  /** Rows whose address is a signed-in account's own email. */
  confirmed: number;
  /** Distinct company domains (not free mail), all rows: may include made-up addresses. */
  companies: number;
  /** Distinct company domains among confirmed rows: the number to trust for "teams". */
  companies_confirmed: number;
  last_7_days: number;
  /** Entries per UTC day, newest first, last 30 days. */
  by_day: Array<{ day: string; n: number }>;
};

/** The admin view: counts only, no addresses. */
export async function countWaitlist(db: D1Database, now: number): Promise<WaitlistCount> {
  const totals = await db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN user_id IS NOT NULL THEN 1 ELSE 0 END) AS confirmed,
              SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS week
       FROM team_waitlist`,
    )
    .bind(now - 7 * DAY)
    .first<{ total: number; confirmed: number | null; week: number | null }>();
  const domains = await db
    .prepare('SELECT domain, MAX(CASE WHEN user_id IS NOT NULL THEN 1 ELSE 0 END) AS confirmed FROM team_waitlist GROUP BY domain')
    .all<{ domain: string; confirmed: number }>();
  const days = await db
    .prepare(
      `SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n
       FROM team_waitlist WHERE created_at > ? GROUP BY day ORDER BY day DESC`,
    )
    .bind(now - 30 * DAY)
    .all<{ day: string; n: number }>();
  const companies = (domains.results ?? []).filter((r) => !FREE_MAIL_DOMAINS.has(r.domain));
  return {
    total: Number(totals?.total ?? 0),
    confirmed: Number(totals?.confirmed ?? 0),
    companies: companies.length,
    companies_confirmed: companies.filter((r) => Number(r.confirmed) === 1).length,
    last_7_days: Number(totals?.week ?? 0),
    by_day: (days.results ?? []).map((r) => ({ day: String(r.day), n: Number(r.n) })),
  };
}

/** Housekeeping: rows past WAITLIST_KEEP_MS. Returns how many went. */
export async function pruneWaitlist(db: D1Database, now: number): Promise<number> {
  const res = await db.prepare('DELETE FROM team_waitlist WHERE created_at < ?').bind(now - WAITLIST_KEEP_MS).run();
  return Number(res.meta?.changes ?? 0);
}
