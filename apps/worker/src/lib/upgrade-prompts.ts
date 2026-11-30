/**
 * Upgrade prompts: the "see who opened it: Pro" messages a signed-in Free
 * account sees at a few moments (after publishing, on a page's opens, when it
 * tries to add a recipient link, after `aired publish`), and the funnel that
 * says whether they make anyone pay: shown → clicked → checkout → paid, per
 * place and day. The 30 Nov 2026 pricing study's two-week test.
 *
 * Rules, all enforced here or by the routes that call this:
 * - Only a signed-in account on Free with billing on. Never Pro, never anyone
 *   viewing a page, never a page someone visits.
 * - Each place shows its prompt at most once a UTC day, and not at all for a
 *   week after it's dismissed.
 * - What's stored: the account id, place, event and day (upgrade_prompt_marks,
 *   30 days; the day only, no time), and anonymous totals (upgrade_prompt_counts).
 *   Nothing else.
 *
 * Plans and prices aren't decided here: the copy follows lib/open-limits.ts
 * (Free: first-open email alerts and total opens; Pro: recipient links,
 * per-person time, slides, country, device and every-visit alerts) and the
 * pricing page ($9 a month billed yearly, $12 monthly).
 *
 * No imports, so tests load it directly.
 */

/**
 * Where a prompt can show. `web_publish` is the home page's publish result for a signed-in Free account.
 * `live_pages` and `protected_pages` are the Free plan's page limits (lib/free-limits.ts): the 402 a
 * signed-in Free account gets past them carries the Pro link, and is counted as that place's `shown`.
 */
export const PROMPT_PLACES = ['publish', 'web_publish', 'opens', 'recipient_link', 'cli', 'live_pages', 'protected_pages'] as const;
/** Places a limit shows (the 402 itself), not a nudge: the 402 always carries the Pro link, whatever promptState says. */
export const LIMIT_PLACES = ['live_pages', 'protected_pages'] as const;
export type LimitPlace = (typeof LIMIT_PLACES)[number];
export type PromptPlace = (typeof PROMPT_PLACES)[number];

/** Checkouts and payments with no prompt clicked in the 14 days before them. */
export const DIRECT = 'direct';
export type FunnelPlace = PromptPlace | typeof DIRECT;

/** Events the dashboard and home page send. `alert_on`: turned on "email me when it's opened" from a prompt. */
export const CLIENT_EVENTS = ['shown', 'dismissed', 'clicked', 'alert_on'] as const;
export type ClientEvent = (typeof CLIENT_EVENTS)[number];
/**
 * Events the server records itself: a checkout started, a subscription started (the Stripe
 * webhook), and clicked_anon, a real click on /go/pro from a browser that isn't signed in
 * (kept apart from `clicked`, so it never mixes into the signed-in shown → clicked rate).
 */
export type PromptEvent = ClientEvent | 'checkout' | 'paid' | 'clicked_anon';

/**
 * When an account clicked more than one prompt on its last day with a click, the one
 * credited for a checkout: the closest to the paid feature first. Marks keep the day only.
 */
const ATTRIBUTION_ORDER: readonly PromptPlace[] = ['live_pages', 'protected_pages', 'recipient_link', 'opens', 'publish', 'web_publish', 'cli'];

/** A dismissed prompt stays away this long at that place. */
export const DISMISS_DAYS = 7;
/** A checkout or payment counts for the last prompt clicked this many days before it. */
export const ATTRIBUTION_DAYS = 14;
/** Per-account marks are kept this long (longer than both windows above). */
export const MARKS_KEEP_DAYS = 30;
/** The anonymous totals are kept this long. */
export const COUNTS_KEEP_DAYS = 400;
/** The funnel report reads at most this far back. */
export const FUNNEL_MAX_DAYS = 90;

/** As on the pricing page (apps/web/pricing.html). */
export const PRO_PRICE_LINE = '$9 a month billed yearly, or $12 monthly';

/** The CLI's one line after `aired publish`. Plain ASCII, so a terminal shows it as written. */
export function cliPromptText(): string {
  return `Pro shows who opened it, for how long and which slides (${PRO_PRICE_LINE}).`;
}

/**
 * Whether a GET of /go/pro is a person's click worth counting, from the Fetch Metadata
 * headers browsers send. Never a prefetch or prerender (Sec-Purpose / Purpose). A signed-in
 * click counts only when it didn't come from another site (Sec-Fetch-Site same-origin or
 * none: a link in the dashboard, or one opened from the terminal), so another site can't
 * click for the account. An anonymous click needs Sec-Fetch-User: ?1 (a user activation),
 * which scripts, link scanners and unfurlers don't send.
 */
export function countableClick(h: (name: string) => string | undefined, signedIn: boolean): boolean {
  const purpose = `${h('Sec-Purpose') ?? ''} ${h('Purpose') ?? ''} ${h('X-Purpose') ?? ''}`.toLowerCase();
  if (/prefetch|prerender|preview/.test(purpose)) return false;
  if (signedIn) {
    const site = (h('Sec-Fetch-Site') ?? '').toLowerCase();
    return site === 'same-origin' || site === 'none';
  }
  return h('Sec-Fetch-User') === '?1';
}

/** Where a CLI or home-page "Get Pro" goes: counts the click, then the pricing page. */
export function promptClickUrl(origin: string, place: PromptPlace): string {
  return `${origin}/go/pro?from=${place}`;
}

export function isPromptPlace(v: unknown): v is PromptPlace {
  return typeof v === 'string' && (PROMPT_PLACES as readonly string[]).includes(v);
}

export function isClientEvent(v: unknown): v is ClientEvent {
  return typeof v === 'string' && (CLIENT_EVENTS as readonly string[]).includes(v);
}

const DAY_MS = 86_400_000;
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const daysBack = (ms: number, n: number): string => utcDay(ms - n * DAY_MS);

/**
 * The founding-offer line, off unless the FOUNDING_OFFER var is set (pricing
 * is the owner's call). Plain text, one line, at most 160 characters.
 */
export function foundingOffer(env: { FOUNDING_OFFER?: string }): string | null {
  const raw = (env.FOUNDING_OFFER ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return raw === '' ? null : raw.slice(0, 160);
}

export type PlaceState = { show: boolean; shownToday: boolean; dismissedUntil: string | null };

/**
 * Which places may show their prompt to this account now: not shown today
 * (UTC), not dismissed in the last DISMISS_DAYS days. The caller has already
 * checked the account is on Free with billing on.
 */
export async function promptState(db: D1Database, uid: number, nowMs: number): Promise<Record<PromptPlace, PlaceState>> {
  const today = utcDay(nowMs);
  const { results } = await db
    .prepare(`SELECT place, event, MAX(day) AS day FROM upgrade_prompt_marks
              WHERE user_id = ? AND event IN ('shown', 'dismissed') AND day >= ? GROUP BY place, event`)
    .bind(uid, daysBack(nowMs, DISMISS_DAYS - 1))
    .all<{ place: string; event: string; day: string }>();
  const out = {} as Record<PromptPlace, PlaceState>;
  for (const place of PROMPT_PLACES) {
    const shown = results.find((r) => r.place === place && r.event === 'shown')?.day ?? null;
    const dismissed = results.find((r) => r.place === place && r.event === 'dismissed')?.day ?? null;
    const shownToday = shown === today;
    const dismissedUntil = dismissed === null ? null : utcDay(Date.parse(dismissed + 'T00:00:00Z') + DISMISS_DAYS * DAY_MS);
    out[place] = { show: !shownToday && dismissedUntil === null, shownToday, dismissedUntil };
  }
  return out;
}

async function bump(db: D1Database, day: string, place: string, event: string): Promise<void> {
  await db
    .prepare(`INSERT INTO upgrade_prompt_counts (day, place, event, n) VALUES (?, ?, ?, 1)
              ON CONFLICT (day, place, event) DO UPDATE SET n = n + 1`)
    .bind(day, place, event)
    .run();
}

/**
 * Record one event for a signed-in account. It counts once per account,
 * place, event and day; true when this was the first that day.
 */
export async function recordMark(db: D1Database, uid: number, place: FunnelPlace, event: PromptEvent, nowMs: number): Promise<boolean> {
  const day = utcDay(nowMs);
  const res = await db
    .prepare('INSERT OR IGNORE INTO upgrade_prompt_marks (user_id, place, event, day) VALUES (?, ?, ?, ?)')
    .bind(uid, place, event, day)
    .run();
  if ((res.meta?.changes ?? 0) === 0) return false;
  await bump(db, day, place, event);
  return true;
}

/**
 * A signed-in Free account hit a page limit (lib/free-limits.ts): the 402 it gets is that
 * place's prompt. Counts it as shown (once a day per account, like every place) and answers
 * the counted Pro link to put in the error. Never throws: the refusal goes out either way.
 */
export async function limitPrompt(db: D1Database, uid: number, place: LimitPlace, origin: string, nowMs: number): Promise<string> {
  try {
    await recordMark(db, uid, place, 'shown', nowMs);
  } catch (err) {
    console.error({ event: 'upgrade_funnel_write_failed', step: place, error: String(err) });
  }
  return promptClickUrl(origin, place);
}

/** A real click on /go/pro from a browser that isn't signed in: counted as clicked_anon, with nothing about who. */
export async function recordAnonymousClick(db: D1Database, place: PromptPlace, nowMs: number): Promise<void> {
  await bump(db, utcDay(nowMs), place, 'clicked_anon');
}

/**
 * The place of the last prompt this account clicked in the last ATTRIBUTION_DAYS days, or
 * 'direct'. The latest day wins; within a day, ATTRIBUTION_ORDER.
 */
export async function attributedPlace(db: D1Database, uid: number, nowMs: number): Promise<FunnelPlace> {
  const rank = `CASE place ${ATTRIBUTION_ORDER.map((p, i) => `WHEN '${p}' THEN ${i}`).join(' ')} ELSE ${ATTRIBUTION_ORDER.length} END`;
  const row = await db
    .prepare(`SELECT place FROM upgrade_prompt_marks WHERE user_id = ? AND event = 'clicked' AND day >= ?
              ORDER BY day DESC, ${rank} LIMIT 1`)
    .bind(uid, daysBack(nowMs, ATTRIBUTION_DAYS))
    .first<{ place: string }>();
  return row !== null && isPromptPlace(row.place) ? row.place : DIRECT;
}

/** A checkout started (POST /api/billing/checkout or GET /upgrade). Never throws: billing goes on. */
export async function noteCheckout(db: D1Database, uid: number, nowMs: number): Promise<void> {
  try {
    await recordMark(db, uid, await attributedPlace(db, uid, nowMs), 'checkout', nowMs);
  } catch (err) {
    console.error({ event: 'upgrade_funnel_write_failed', step: 'checkout', error: String(err) });
  }
}

/** A Pro subscription started: the account went from not entitled to entitled. Never throws. */
export async function notePaid(db: D1Database, uid: number, nowMs: number): Promise<void> {
  try {
    await recordMark(db, uid, await attributedPlace(db, uid, nowMs), 'paid', nowMs);
  } catch (err) {
    console.error({ event: 'upgrade_funnel_write_failed', step: 'paid', error: String(err) });
  }
}

export type FunnelRow = {
  place: FunnelPlace;
  shown: number;
  dismissed: number;
  clicked: number;
  /** Real clicks on /go/pro (CLI line, home page) from browsers that aren't signed in. Not in click_rate. */
  clicked_anon: number;
  alert_on: number;
  checkout: number;
  paid: number;
  /** clicked / shown (signed-in accounts only), 0 to 1, or null with nothing shown. */
  click_rate: number | null;
};

export type Funnel = {
  days: number;
  from: string;
  to: string;
  places: FunnelRow[];
  totals: Omit<FunnelRow, 'place'>;
  /** One row per UTC day and place with anything recorded, oldest first. */
  by_day: Array<{ day: string } & Omit<FunnelRow, 'click_rate'>>;
  /** Pages published to an account in the window (any plan, deleted ones included): the denominator for alert opt-ins. */
  signed_in_publishes: number;
};

const EVENT_KEYS = ['shown', 'dismissed', 'clicked', 'clicked_anon', 'alert_on', 'checkout', 'paid'] as const;
type Counts = Record<(typeof EVENT_KEYS)[number], number>;
const zero = (): Counts => ({ shown: 0, dismissed: 0, clicked: 0, clicked_anon: 0, alert_on: 0, checkout: 0, paid: 0 });
const rate = (c: Counts) => (c.shown > 0 ? Math.round((c.clicked / c.shown) * 1000) / 1000 : null);

export function parseFunnelDays(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return 14;
  if (!/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= FUNNEL_MAX_DAYS ? n : null;
}

/** The funnel per place over the last `days` UTC days, today included. */
export async function loadFunnel(db: D1Database, days: number, nowMs: number): Promise<Funnel> {
  const from = daysBack(nowMs, days - 1);
  const to = utcDay(nowMs);
  const { results } = await db
    .prepare('SELECT day, place, event, n FROM upgrade_prompt_counts WHERE day >= ? AND day <= ? ORDER BY day, place')
    .bind(from, to)
    .all<{ day: string; place: string; event: string; n: number }>();
  const places = new Map<string, Counts>();
  const byDay = new Map<string, Counts>();
  const totals = zero();
  for (const r of results) {
    if (!(EVENT_KEYS as readonly string[]).includes(r.event)) continue;
    const e = r.event as keyof Counts;
    const n = Number(r.n) || 0;
    const p = places.get(r.place) ?? zero();
    p[e] += n;
    places.set(r.place, p);
    const k = `${r.day}|${r.place}`;
    const d = byDay.get(k) ?? zero();
    d[e] += n;
    byDay.set(k, d);
    totals[e] += n;
  }
  const order: string[] = [...PROMPT_PLACES, DIRECT];
  const publishes = await db
    .prepare('SELECT COUNT(*) AS n FROM pages WHERE owner_id IS NOT NULL AND created_at >= ?')
    .bind(Date.parse(from + 'T00:00:00Z'))
    .first<{ n: number }>();
  return {
    days,
    from,
    to,
    places: order.map((place) => {
      const c = places.get(place) ?? zero();
      return { place: place as FunnelPlace, ...c, click_rate: rate(c) };
    }),
    totals: { ...totals, click_rate: rate(totals) },
    by_day: [...byDay.entries()].map(([k, c]) => {
      const [day, place] = k.split('|') as [string, string];
      return { day, place: place as FunnelPlace, ...c };
    }),
    signed_in_publishes: Number(publishes?.n ?? 0),
  };
}

/** Hourly housekeeping: marks after MARKS_KEEP_DAYS, totals after COUNTS_KEEP_DAYS. */
export async function prunePromptData(db: D1Database, nowMs: number): Promise<number> {
  const a = await db.prepare('DELETE FROM upgrade_prompt_marks WHERE day < ?').bind(daysBack(nowMs, MARKS_KEEP_DAYS)).run();
  const b = await db.prepare('DELETE FROM upgrade_prompt_counts WHERE day < ?').bind(daysBack(nowMs, COUNTS_KEEP_DAYS)).run();
  return (a.meta?.changes ?? 0) + (b.meta?.changes ?? 0);
}
