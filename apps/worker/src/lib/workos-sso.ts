import { siteOrigin } from './origin.ts';

/**
 * WorkOS SSO and Directory Sync (SCIM) for team workspaces, over plain fetch
 * (lib/workos.ts does sign-in the same way). WorkOS proves who someone is
 * at their company's identity provider and relays directory changes; D1
 * stays the source of truth for members, roles and groups.
 *
 * On only when SSO_ENABLED is "1" and the WorkOS keys are set, and per
 * workspace only on the Business plan with the "sso" add-on ("scim" for
 * directory sync). Each customer company's connection costs $125/month at
 * WorkOS, so it's never part of a plan price.
 */

export type SsoEnv = {
  SSO_ENABLED?: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  WORKOS_API_BASE?: string;
  /** Directory Sync webhook signing secret (WorkOS dashboard → Webhooks). */
  WORKOS_WEBHOOK_SECRET?: string;
  SITE_ORIGIN?: string;
};

export function ssoEnabled(env: SsoEnv): boolean {
  return env.SSO_ENABLED === '1' && Boolean(env.WORKOS_CLIENT_ID?.trim()) && Boolean(env.WORKOS_API_KEY?.trim());
}

const base = (env: SsoEnv) => (env.WORKOS_API_BASE ?? 'https://api.workos.com').replace(/\/+$/, '');
const auth = (env: SsoEnv) => ({ Authorization: `Bearer ${env.WORKOS_API_KEY!.trim()}`, 'Content-Type': 'application/json' });

export const ssoRedirectUri = (env: SsoEnv): string => `${siteOrigin(env)}/auth/sso/callback`;

/**
 * A WorkOS organization for a workspace. No domains are given to WorkOS:
 * the same WorkOS environment runs aired's main sign-in, where an
 * organization's verified domains could steer other people's sign-ins.
 * aired checks domains itself (only addresses at the workspace's verified
 * domains are accepted from its SSO). Null on failure.
 */
export async function createOrganization(env: SsoEnv, name: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetcher(`${base(env)}/organizations`, {
      method: 'POST',
      headers: auth(env),
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const id = ((await res.json()) as { id?: unknown }).id;
    return typeof id === 'string' && /^org_[A-Za-z0-9]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** A one-time Admin Portal link where the company's IT person sets up SSO ("sso") or SCIM ("dsync"). */
export async function portalLink(env: SsoEnv, organizationId: string, intent: 'sso' | 'dsync', fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetcher(`${base(env)}/portal/generate_link`, {
      method: 'POST',
      headers: auth(env),
      body: JSON.stringify({ organization: organizationId, intent, return_url: `${siteOrigin(env)}/dashboard#team` }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const link = ((await res.json()) as { link?: unknown }).link;
    return typeof link === 'string' && link.startsWith('https://') ? link : null;
  } catch {
    return null;
  }
}

/** Where to send the browser to sign in through the organization's identity provider. */
export function ssoAuthorizeUrl(env: SsoEnv, organizationId: string, state: string): string {
  const url = new URL(`${base(env)}/sso/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', env.WORKOS_CLIENT_ID!.trim());
  url.searchParams.set('redirect_uri', ssoRedirectUri(env));
  url.searchParams.set('organization', organizationId);
  url.searchParams.set('state', state);
  return url.toString();
}

export type SsoProfile = { id: string; email: string; organizationId: string; connectionId: string; firstName: string | null; lastName: string | null };

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function parseSsoProfile(data: unknown): SsoProfile | null {
  const p = ((data ?? {}) as { profile?: Record<string, unknown> }).profile;
  if (!p) return null;
  const id = str(p.id), email = str(p.email), organizationId = str(p.organization_id), connectionId = str(p.connection_id);
  if (!id || !email || !organizationId || !connectionId) return null;
  return { id, email: email.toLowerCase(), organizationId, connectionId, firstName: str(p.first_name), lastName: str(p.last_name) };
}

/** Exchange the SSO callback's code for the person's profile at their company. */
export async function ssoProfile(env: SsoEnv, code: string, fetcher: typeof fetch = fetch): Promise<SsoProfile | null> {
  try {
    const res = await fetcher(`${base(env)}/sso/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.WORKOS_CLIENT_ID!.trim(), client_secret: env.WORKOS_API_KEY!.trim(), grant_type: 'authorization_code', code }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return parseSsoProfile(await res.json());
  } catch {
    return null;
  }
}

/** How old a webhook may be: older ones (a replay) are refused. */
export const WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Check a WorkOS webhook's `WorkOS-Signature: t=<ms>, v1=<hex>` header: an
 * HMAC-SHA256 of `${t}.${body}` with the webhook secret, compared in
 * constant time, no older than five minutes.
 */
export async function verifyWebhook(secret: string, header: string | undefined, body: string, now = Date.now()): Promise<boolean> {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=', 2) as [string, string]));
  const t = Number(parts.t);
  const sig = parts.v1;
  if (!Number.isFinite(t) || typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Math.abs(now - t) > WEBHOOK_TOLERANCE_MS) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${parts.t}.${body}`)));
  const want = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/** Every event aired acts on carries WorkOS's event id and time, for replays and late arrivals. */
export type EventMeta = { eventId: string; eventAt: number };
export type DirectoryEvent =
  | ({ kind: 'user'; directoryId: string; userId: string; email: string; active: boolean } & EventMeta)
  | ({ kind: 'group'; directoryId: string; groupId: string; name: string; deleted: boolean } & EventMeta)
  | ({ kind: 'membership'; directoryId: string; groupId: string; userId: string; added: boolean } & EventMeta)
  | ({ kind: 'directory'; directoryId: string; organizationId: string; active: boolean } & EventMeta)
  | { kind: 'ignore' };

/** The key a directory object's newest-event time is kept under. */
export function directoryObjectKey(e: Exclude<DirectoryEvent, { kind: 'ignore' }>): string {
  if (e.kind === 'user') return `user:${e.userId}`;
  if (e.kind === 'group') return `group:${e.groupId}`;
  if (e.kind === 'membership') return `member:${e.groupId}:${e.userId}`;
  return 'directory';
}

/** The directory events aired acts on, from a verified webhook body. */
export function parseDirectoryEvent(body: unknown): DirectoryEvent {
  const parsed = parseDirectoryEventData(body);
  if (parsed.kind === 'ignore') return parsed;
  const b = (body ?? {}) as { id?: unknown; created_at?: unknown };
  const eventId = str(b.id);
  const eventAt = typeof b.created_at === 'string' ? Date.parse(b.created_at) : NaN;
  // Without an id and a time it can't be checked for replays or order: ignored.
  if (eventId === null || !/^[A-Za-z0-9_]{1,100}$/.test(eventId) || !Number.isFinite(eventAt)) return { kind: 'ignore' };
  return { ...parsed, eventId, eventAt } as DirectoryEvent;
}

type Unstamped = { kind: 'user'; directoryId: string; userId: string; email: string; active: boolean }
  | { kind: 'group'; directoryId: string; groupId: string; name: string; deleted: boolean }
  | { kind: 'membership'; directoryId: string; groupId: string; userId: string; added: boolean }
  | { kind: 'directory'; directoryId: string; organizationId: string; active: boolean }
  | { kind: 'ignore' };

function parseDirectoryEventData(body: unknown): Unstamped {
  const b = (body ?? {}) as { event?: unknown; data?: Record<string, unknown> };
  const event = typeof b.event === 'string' ? b.event : '';
  const d = b.data ?? {};
  const directoryId = str(d.directory_id);
  if (event === 'dsync.user.created' || event === 'dsync.user.updated' || event === 'dsync.user.deleted') {
    const userId = str(d.id);
    const emails = Array.isArray(d.emails) ? (d.emails as Array<Record<string, unknown>>) : [];
    const email = str(d.email) ?? str(emails.find((e) => e.primary === true)?.value) ?? str(emails[0]?.value);
    if (!directoryId || !userId || !email) return { kind: 'ignore' };
    return { kind: 'user', directoryId, userId, email: email.toLowerCase(), active: event !== 'dsync.user.deleted' && d.state === 'active' };
  }
  if (event === 'dsync.group.created' || event === 'dsync.group.updated' || event === 'dsync.group.deleted') {
    const groupId = str(d.id);
    if (!directoryId || !groupId) return { kind: 'ignore' };
    return { kind: 'group', directoryId, groupId, name: str(d.name) ?? 'Directory group', deleted: event === 'dsync.group.deleted' };
  }
  if (event === 'dsync.group.user_added' || event === 'dsync.group.user_removed') {
    const group = (d.group ?? {}) as Record<string, unknown>;
    const user = (d.user ?? {}) as Record<string, unknown>;
    const groupId = str(group.id), userId = str(user.id);
    if (!directoryId || !groupId || !userId) return { kind: 'ignore' };
    return { kind: 'membership', directoryId, groupId, userId, added: event === 'dsync.group.user_added' };
  }
  if (event === 'dsync.activated' || event === 'dsync.deleted') {
    const id = str(d.id), org = str(d.organization_id);
    if (!id || !org) return { kind: 'ignore' };
    return { kind: 'directory', directoryId: id, organizationId: org, active: event === 'dsync.activated' };
  }
  return { kind: 'ignore' };
}
