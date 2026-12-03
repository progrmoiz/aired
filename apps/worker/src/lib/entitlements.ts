import { COLLECT_LIMITS, type CollectLimits } from './collect-limits.ts';
import { ACCESS_LIMITS, type AccessLimits } from './access-limits.ts';
import { DB_LIMITS, type DbLimits } from './db-limits.ts';
import { OPEN_LIMITS, type OpenLimits } from './open-limits.ts';
import { DESIGN_SYSTEM_LIMITS, type DesignSystemLimits } from './design-limits.ts';
import { SITE_LIMITS, type SiteLimits } from './site-limits.ts';
import { DOC_LIMITS, ROOM_LIMITS, type DocLimits, type RoomLimits } from './doc-limits.ts';
import { CUSTOM_DOMAIN_LIMITS } from './domain-limits.ts';
import { CLOSING_LIMITS, type ClosingLimits } from './closing-limits.ts';
import { ALERT_LIMITS, type AlertLimits } from './alert-limits.ts';

/**
 * 'team': a team workspace's pages (lib/workspace-access.ts), with Pro's
 * limits per editor. Code that asks "is this a paid plan" reads `paid`,
 * never `plan === 'pro'`, so Team gets every Pro feature.
 */
export type Plan = 'free' | 'pro' | 'team';

/** What we keep per user: the Stripe subscription status and when the paid period ends (ISO). */
export type SubscriptionState = { status: string; currentPeriodEnd: string | null };

export type Entitlements = {
  plan: Plan;
  /** Pro or Team: every paid feature. */
  paid: boolean;
  /** Show the "Made with aired" badge on the owner's pages. */
  badge: boolean;
  maxBytes: number;
  /** Rate-limit tier for signed-in publishes (see lib/rate-limit-tiers.ts). */
  publishTier: 'authenticated' | 'pro';
  /** Data layer limits (lib/collect-limits.ts). */
  collect: CollectLimits;
  /** "Only these people" limits (lib/access-limits.ts). */
  access: AccessLimits;
  /** Page data API limits: aired.db, sockets, datasets (lib/db-limits.ts). */
  db: DbLimits;
  /** "See who opened it": recipient links, detail and alerts (lib/open-limits.ts). */
  opens: OpenLimits;
  /** Design systems the account can keep (lib/design-limits.ts). */
  designSystems: DesignSystemLimits;
  /** Pages that never expire the account can keep; null: no limit (lib/free-limits.ts). */
  livePages: number | null;
  /** Live pages with a PIN the account can keep; null: no limit. */
  protectedPages: number | null;
  /** Multi-file sites: files and sizes (lib/site-limits.ts). */
  sites: SiteLimits;
  /** PDF documents: size and pages shown (lib/doc-limits.ts). */
  docs: DocLimits;
  /** Data rooms: how many, and items per room (lib/doc-limits.ts). */
  rooms: RoomLimits;
  /** Custom domains the account can connect (lib/domain-limits.ts). */
  customDomains: number;
  /** Closing tools: Accept, the CTA button, the lead gate (lib/closing-limits.ts). */
  closing: ClosingLimits;
  /** Slack, webhooks, the digest and the reading map (lib/alert-limits.ts). */
  alerts: AlertLimits;
};

/** Free accounts: pages that never expire, and pages with a PIN (pricing study v2, 1 Dec 2026). */
export const FREE_LIVE_PAGES = 25;
export const FREE_PROTECTED_PAGES = 3;

export const FREE_MAX_BYTES = 2 * 1024 * 1024;
export const PRO_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Extra time after current_period_end before Pro ends. It covers a renewal
 * webhook arriving late. A failed renewal is not limited to this: Stripe moves
 * the period end forward when it creates the renewal invoice, so a past_due
 * subscription keeps Pro until Stripe gives up and cancels it (Stripe setting:
 * "cancel the subscription" after the last retry).
 */
export const GRACE_MS = 3 * 24 * 3600 * 1000;

/** The pricing page, tagged with where the person came from. `origin` is siteOrigin(env). */
export function upgradeUrl(origin: string, ref: string): string {
  return `${origin}/pricing?ref=${ref}`;
}

const PAID_STATUSES = new Set(['active', 'trialing', 'past_due']);

const FREE: Entitlements = { plan: 'free', paid: false, badge: true, maxBytes: FREE_MAX_BYTES, publishTier: 'authenticated', collect: COLLECT_LIMITS.free, access: ACCESS_LIMITS.free, db: DB_LIMITS.free, opens: OPEN_LIMITS.free, designSystems: DESIGN_SYSTEM_LIMITS.free, livePages: FREE_LIVE_PAGES, protectedPages: FREE_PROTECTED_PAGES, sites: SITE_LIMITS.free, docs: DOC_LIMITS.free, rooms: ROOM_LIMITS.free, customDomains: CUSTOM_DOMAIN_LIMITS.free, closing: CLOSING_LIMITS.free, alerts: ALERT_LIMITS.free };
const PRO: Entitlements = { plan: 'pro', paid: true, badge: false, maxBytes: PRO_MAX_BYTES, publishTier: 'pro', collect: COLLECT_LIMITS.pro, access: ACCESS_LIMITS.pro, db: DB_LIMITS.pro, opens: OPEN_LIMITS.pro, designSystems: DESIGN_SYSTEM_LIMITS.pro, livePages: null, protectedPages: null, sites: SITE_LIMITS.pro, docs: DOC_LIMITS.pro, rooms: ROOM_LIMITS.pro, customDomains: CUSTOM_DOMAIN_LIMITS.pro, closing: CLOSING_LIMITS.pro, alerts: ALERT_LIMITS.pro };

/** Team: Pro's limits for every editor, no badge. */
const TEAM: Entitlements = { ...PRO, plan: 'team' };

/** Team entitlements, for a team workspace whose plan is active. */
export function teamEntitlements(): Entitlements {
  return { ...TEAM };
}

/** "1" turns on Team workspaces (lib/workspace-access.ts). Off by default: Team sells once 10+ teams join the waitlist. */
export function teamPlanEnabled(env: { TEAM_PLAN_ENABLED?: string }): boolean {
  return env.TEAM_PLAN_ENABLED === '1';
}

export function isEntitled(state: SubscriptionState | null, now: Date): boolean {
  if (!state || !PAID_STATUSES.has(state.status) || !state.currentPeriodEnd) return false;
  const end = Date.parse(state.currentPeriodEnd);
  if (Number.isNaN(end)) return false;
  return now.getTime() < end + GRACE_MS;
}

export function entitlementsFor(state: SubscriptionState | null, now: Date): Entitlements {
  return { ...(isEntitled(state, now) ? PRO : FREE) };
}

/** Body of the 402 a signed-in user gets when a free-plan limit blocks the request. */
export function planLimitError(
  limit: 'badge' | 'page_size' | 'publish_rate' | 'analytics' | 'slide_analytics' | 'responses' | 'live_data' | 'page_db' | 'access_people' | 'access_domains' | 'recipient_links' | 'open_alerts' | 'open_details' | 'design_systems' | 'live_pages' | 'protected_pages' | 'document_size' | 'document_pages' | 'rooms' | 'room_items' | 'room_people' | 'custom_domains' | 'accept' | 'lead_capture' | 'alert_channels' | 'reading_map',
  origin: string,
  ref?: string,
): { error: string; code: 'plan_limit'; limit: string; upgrade_url: string } {
  return {
    error: 'This needs Pro',
    code: 'plan_limit',
    limit,
    upgrade_url: upgradeUrl(origin, ref ?? 'api'),
  };
}

export function billingEnabled(env: { BILLING_ENABLED?: string }): boolean {
  return env.BILLING_ENABLED === '1';
}

/** The slice of Env that getEntitlements reads; structural, so this module imports only the limits config. */
export type EntitlementsEnv = {
  BILLING_ENABLED?: string;
  TEAM_PLAN_ENABLED?: string;
  /** Read only for team workspaces (negative owner ids). */
  DB?: D1Database;
  PAGES_KV: { get(key: string, options: { type: 'json'; cacheTtl?: number }): Promise<unknown> };
};

/**
 * The caller's plan, from the KV projection `ent:<uid>` the billing webhook writes.
 * Free when signed out, when billing is off, or when the record is missing or unreadable.
 */
export async function getEntitlements(env: EntitlementsEnv, uid: number | null): Promise<Entitlements> {
  // A team page's owner is its workspace (-id). Team limits while the
  // workspace is live, its plan active and Team switched on; else Free.
  if (uid !== null && uid < 0) return workspaceEntitlements(env, -uid);
  if (uid === null || !billingEnabled(env)) return entitlementsFor(null, new Date());
  let state: SubscriptionState | null = null;
  try {
    const raw = await env.PAGES_KV.get(`ent:${uid}`, { type: 'json', cacheTtl: 300 });
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const { status, currentPeriodEnd } = raw as Record<string, unknown>;
      if (typeof status === 'string' && (typeof currentPeriodEnd === 'string' || currentPeriodEnd === null)) {
        state = { status, currentPeriodEnd };
      }
    }
  } catch {
    state = null;
  }
  return entitlementsFor(state, new Date());
}

async function workspaceEntitlements(env: EntitlementsEnv, workspaceId: number): Promise<Entitlements> {
  if (!teamPlanEnabled(env) || env.DB === undefined) return entitlementsFor(null, new Date());
  try {
    const row = await env.DB.prepare('SELECT plan FROM workspaces WHERE id = ? AND deleted_at IS NULL').bind(workspaceId).first<{ plan: string }>();
    return row !== null && (row.plan === 'team' || row.plan === 'business') ? teamEntitlements() : entitlementsFor(null, new Date());
  } catch {
    return entitlementsFor(null, new Date());
  }
}
