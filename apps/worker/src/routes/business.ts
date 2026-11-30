import { Hono, type Context } from 'hono';
import type { AppBindings } from '../types.js';
import { generateToken } from '@aired/core';
import { requireAuth } from '../middleware/auth.js';
import { requireCsrfHeader } from '../middleware/csrf.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { apiError } from '../lib/errors.ts';
import { teamPlanEnabled } from '../lib/entitlements.ts';
import { OPEN_DOMAINS } from '../lib/access-list.ts';
import { readJson } from '../lib/pages-service.ts';
import { keyWorkspaceOf, resolveMembership, ssoRequiredError } from '../lib/workspace-access.ts';
import { can, type MemberRole, type Permission } from '../lib/workspace-roles.ts';
import { auditStatement, type Workspace } from '../lib/workspace-store.ts';
import { hasVerifyRecord } from '../lib/dns-verify.ts';
import {
  addDomain,
  addMember,
  auditCsv,
  createSso,
  decideJoinRequest,
  getDomain,
  getSso,
  joinableFor,
  listAudit,
  listDomains,
  listJoinRequests,
  normalizeDomainName,
  recordDomainCheck,
  removeDomain,
  requestToJoin,
  setDirectory,
  directoryEventSkipped,
  recordDirectoryEvent,
  setJoinMode,
  ssoByDirectory,
  ssoByOrganization,
  syncDirectoryGroup,
  syncDirectoryGroupMember,
  syncDirectoryUser,
  updateSso,
  verifyRecord,
  type JoinMode,
} from '../lib/business-store.ts';
import { createOrganization, directoryObjectKey, parseDirectoryEvent, portalLink, ssoEnabled, verifyWebhook } from '../lib/workos-sso.ts';

/**
 * Business features of a team workspace (Phases 12–14):
 *   company domains (verify by DNS TXT; then off / ask to join / join straight away),
 *   join requests, the audit log with CSV export, and SSO + directory sync
 *   through WorkOS, plus WorkOS's Directory Sync webhook.
 *
 * All behind TEAM_PLAN_ENABLED, and per workspace the Business plan
 * (workspaces.plan 'business', set only by billing or the operator). SSO and
 * SCIM also need SSO_ENABLED and the "sso" / "scim" add-on. Domains and SSO
 * are the Owner's; the audit log and join requests are Owners' and Admins'.
 * API keys can't change any of it.
 */
const business = new Hono<AppBindings>();
type C = Context<AppBindings>;

const unavailable = (c: C, err: unknown, what: string) => {
  console.error(`${what} failed`, { err: String(err) });
  return apiError(c, 503, 'unavailable', 'Could not reach the workspace store. Please try again.');
};
const off = (c: C) => apiError(c, 404, 'team_disabled', "Team workspaces aren't open yet.");
const notBusiness = (c: C, ws: Workspace) => apiError(c, 402, 'plan_limit', `${ws.name} needs the Business plan for this.`, { limit: 'business_plan' });
const personRequired = (c: C) => (c.get('via') === 'key' ? apiError(c, 403, 'key_forbidden', "API keys can't manage workspaces. Sign in to do this.") : null);

for (const path of ['/workspaces/joinable', '/workspaces/:ws/domains', '/workspaces/:ws/domains/*', '/workspaces/:ws/join', '/workspaces/:ws/requests', '/workspaces/:ws/requests/*', '/workspaces/:ws/audit', '/workspaces/:ws/audit/*', '/workspaces/:ws/sso', '/workspaces/:ws/sso/*']) {
  business.use(path, requireAuth, rateLimit(TIERS.workspaces));
}

/** The caller's membership of the path's workspace (404 otherwise), with a permission and, optionally, Business. */
async function member(c: C, permission: Permission | null, opts: { business?: boolean } = {}): Promise<{ ws: Workspace; role: MemberRole } | Response> {
  if (!teamPlanEnabled(c.env)) return off(c);
  const user = c.get('user')!;
  let found;
  try {
    found = await resolveMembership(c.env, c.req.param('ws') ?? '', user.id, c.get('ssoOrg') ?? null);
  } catch (err) {
    return unavailable(c, err, 'workspace lookup');
  }
  if (found === null) return apiError(c, 404, 'workspace_not_found', "No such workspace, or you aren't a member of it.");
  const keyWs = keyWorkspaceOf(c);
  if (keyWs !== undefined && keyWs !== found.workspace.id) return apiError(c, 404, 'workspace_not_found', "No such workspace, or you aren't a member of it.");
  if (found.ssoRequired && keyWs === undefined) return ssoRequiredError(c, found.workspace);
  if (permission !== null && !can(found.role, permission)) return apiError(c, 403, 'role_forbidden', permissionMessage(permission));
  if (opts.business && found.workspace.plan !== 'business') return notBusiness(c, found.workspace);
  return { ws: found.workspace, role: found.role };
}

function permissionMessage(p: Permission): string {
  if (p === 'domains.manage' || p === 'sso.manage') return 'Only Owners can change company domains and sign-in.';
  if (p === 'audit.read') return 'Only Owners and Admins can see the audit log.';
  return 'Only Owners and Admins can do this.';
}

const domainOut = (d: Awaited<ReturnType<typeof listDomains>>[number]) => ({
  domain: d.domain,
  verified: d.verifiedAt !== null,
  verified_at: d.verifiedAt === null ? null : new Date(d.verifiedAt).toISOString(),
  record: verifyRecord(d.domain, d.token),
  join_mode: d.joinMode,
  join_role: d.joinRole,
});

// ---- Domains (Phase 12) ----------------------------------------------------

business.get('/workspaces/:ws/domains', async (c) => {
  const m = await member(c, 'audit.read', { business: true });
  if (m instanceof Response) return m;
  try {
    return c.json({ domains: (await listDomains(c.env.DB, m.ws.id)).map(domainOut) });
  } catch (err) {
    return unavailable(c, err, 'domain list');
  }
});

business.post('/workspaces/:ws/domains', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'domains.manage', { business: true });
  if (m instanceof Response) return m;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const domain = normalizeDomainName((json.body as Record<string, unknown> | null)?.domain);
  if (domain === null) return apiError(c, 400, 'invalid_input', 'Send a domain like acme.com.', { field: 'domain' });
  // A free email provider isn't a company: everyone at gmail.com could join.
  if (OPEN_DOMAINS.has(domain)) return apiError(c, 400, 'invalid_input', `${domain} is a public email provider, not your company's domain.`, { field: 'domain' });
  try {
    if ((await listDomains(c.env.DB, m.ws.id)).length >= 20) return apiError(c, 409, 'domain_limit', 'A workspace can have up to 20 domains.');
    const token = generateToken().slice(3, 35);
    if (!(await addDomain(c.env.DB, m.ws.id, domain, token, c.get('user')!.id, Date.now()))) return apiError(c, 409, 'domain_exists', `${domain} is already on this workspace.`);
    return c.json(domainOut((await getDomain(c.env.DB, m.ws.id, domain))!), 201);
  } catch (err) {
    return unavailable(c, err, 'domain add');
  }
});

const domainParam = (c: C) => normalizeDomainName(c.req.param('domain'));

business.post('/workspaces/:ws/domains/:domain/verify', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'domains.manage', { business: true });
  if (m instanceof Response) return m;
  const domain = domainParam(c);
  try {
    const d = domain === null ? null : await getDomain(c.env.DB, m.ws.id, domain);
    if (d === null) return apiError(c, 404, 'not_found', 'That domain isn\'t on this workspace.');
    const found = await hasVerifyRecord(d.domain, d.token);
    if (found === null) return apiError(c, 503, 'dns_unavailable', "Couldn't look the record up just now. Try again in a minute.");
    const outcome = await recordDomainCheck(c.env.DB, m.ws.id, d.domain, found, c.get('user')!.id, Date.now());
    if (outcome === 'taken') return apiError(c, 409, 'domain_taken', `Another workspace has already verified ${d.domain}.`);
    if (outcome === 'not_found') {
      const r = verifyRecord(d.domain, d.token);
      return apiError(c, 422, 'record_not_found', `No TXT record ${r.name} with ${r.value} yet. DNS changes can take a few minutes.`);
    }
    return c.json(domainOut((await getDomain(c.env.DB, m.ws.id, d.domain))!));
  } catch (err) {
    return unavailable(c, err, 'domain verify');
  }
});

business.patch('/workspaces/:ws/domains/:domain', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'domains.manage', { business: true });
  if (m instanceof Response) return m;
  const domain = domainParam(c);
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const b = (json.body ?? {}) as Record<string, unknown>;
  const mode = b.join_mode;
  const role = b.join_role ?? 'viewer';
  if (mode !== 'off' && mode !== 'request' && mode !== 'auto') return apiError(c, 400, 'invalid_input', 'join_mode must be off, request or auto.', { field: 'join_mode' });
  if (role !== 'viewer' && role !== 'member') return apiError(c, 400, 'invalid_input', 'join_role must be viewer or member.', { field: 'join_role' });
  try {
    if (domain === null || !(await setJoinMode(c.env.DB, m.ws.id, domain, mode as JoinMode, role, c.get('user')!.id, Date.now()))) {
      return apiError(c, 409, 'domain_unverified', 'Verify the domain before letting people join with it.');
    }
    return c.json(domainOut((await getDomain(c.env.DB, m.ws.id, domain))!));
  } catch (err) {
    return unavailable(c, err, 'domain join mode');
  }
});

business.delete('/workspaces/:ws/domains/:domain', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'domains.manage', { business: true });
  if (m instanceof Response) return m;
  const domain = domainParam(c);
  try {
    return domain !== null && (await removeDomain(c.env.DB, m.ws.id, domain, c.get('user')!.id, Date.now())) ? c.json({ ok: true }) : apiError(c, 404, 'not_found', "That domain isn't on this workspace.");
  } catch (err) {
    return unavailable(c, err, 'domain remove');
  }
});

// ---- Joining by domain -----------------------------------------------------

/** How long a verified domain is trusted before a join looks the TXT record up again. */
const RECHECK_MS = 24 * 3600 * 1000;

// GET /api/workspaces/joinable — teams you can join or ask to join with a verified address at their domain.
business.get('/workspaces/joinable', async (c) => {
  if (!teamPlanEnabled(c.env)) return c.json({ workspaces: [] });
  if (c.get('via') === 'key') return c.json({ workspaces: [] });
  try {
    const list = await joinableFor(c.env.DB, c.get('user')!.id);
    return c.json({ workspaces: list.map((j) => ({ id: `ws_${j.workspaceId}`, slug: j.slug, name: j.name, domain: j.domain, mode: j.mode, role: j.role, requested: j.requested })) });
  } catch (err) {
    return unavailable(c, err, 'joinable list');
  }
});

// POST /api/workspaces/:ws/join — join (auto) or ask to join (request), with a verified address at a verified domain.
business.post('/workspaces/:ws/join', requireCsrfHeader, async (c) => {
  if (!teamPlanEnabled(c.env)) return off(c);
  const refused = personRequired(c);
  if (refused) return refused;
  const user = c.get('user')!;
  const ref = (c.req.param('ws') ?? '').toLowerCase();
  const now = Date.now();
  try {
    const match = (await joinableFor(c.env.DB, user.id)).find((j) => `ws_${j.workspaceId}` === ref || j.slug === ref);
    // Not joinable looks the same as no such workspace.
    if (match === undefined) return apiError(c, 404, 'workspace_not_found', "No such workspace, or your verified email can't join it.");
    const plan = await c.env.DB.prepare('SELECT plan FROM workspaces WHERE id = ?').bind(match.workspaceId).first<{ plan: string }>();
    if (plan?.plan !== 'business') return apiError(c, 404, 'workspace_not_found', "No such workspace, or your verified email can't join it.");
    // A domain trusted a day ago is looked up again: one that's been let go stops letting people in.
    const d = await getDomain(c.env.DB, match.workspaceId, match.domain);
    if (d !== null && (d.lastCheckedAt === null || now - d.lastCheckedAt > RECHECK_MS)) {
      const found = await hasVerifyRecord(d.domain, d.token);
      if (found === null) return apiError(c, 503, 'dns_unavailable', "Couldn't check the company's domain just now. Try again in a minute.");
      if ((await recordDomainCheck(c.env.DB, match.workspaceId, d.domain, found, null, now)) !== 'verified') {
        return apiError(c, 404, 'workspace_not_found', "No such workspace, or your verified email can't join it.");
      }
    }
    if (match.mode === 'auto') {
      const added = await addMember(c.env.DB, match.workspaceId, user.id, match.role, 'domain', null, now);
      if (added === 'seats') return apiError(c, 402, 'seat_limit', `${match.name} has no free editor seats. Ask an admin.`, { limit: 'seats' });
      return c.json({ ok: true, joined: true, workspace: { id: `ws_${match.workspaceId}`, slug: match.slug, name: match.name, role: match.role } });
    }
    await requestToJoin(c.env.DB, match.workspaceId, user.id, match.email, now);
    return c.json({ ok: true, joined: false, requested: true });
  } catch (err) {
    return unavailable(c, err, 'join');
  }
});

business.get('/workspaces/:ws/requests', async (c) => {
  const m = await member(c, 'members.manage', { business: true });
  if (m instanceof Response) return m;
  try {
    return c.json({ requests: (await listJoinRequests(c.env.DB, m.ws.id)).map((r) => ({ user_id: r.userId, email: r.email, name: r.name, requested_at: new Date(r.createdAt).toISOString() })) });
  } catch (err) {
    return unavailable(c, err, 'request list');
  }
});

business.post('/workspaces/:ws/requests/:userId', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'members.manage', { business: true });
  if (m instanceof Response) return m;
  const uid = Number(c.req.param('userId'));
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const b = (json.body ?? {}) as Record<string, unknown>;
  if (typeof b.approve !== 'boolean') return apiError(c, 400, 'invalid_input', 'Send approve: true or false.', { field: 'approve' });
  const role = b.role ?? 'viewer';
  if (role !== 'viewer' && role !== 'member') return apiError(c, 400, 'invalid_input', 'role must be viewer or member.', { field: 'role' });
  if (!Number.isSafeInteger(uid) || uid <= 0) return apiError(c, 404, 'not_found', 'No such request.');
  try {
    const res = await decideJoinRequest(c.env.DB, m.ws.id, uid, b.approve, role as MemberRole, c.get('user')!.id, Date.now());
    if (res === 'not_found') return apiError(c, 404, 'not_found', 'No such open request.');
    if (res === 'seats') return apiError(c, 402, 'seat_limit', 'Every editor seat is taken. Approve them as a Viewer, or add a seat.', { limit: 'seats' });
    return c.json({ ok: true });
  } catch (err) {
    return unavailable(c, err, 'request decision');
  }
});

// ---- Audit log (Phase 14) --------------------------------------------------

function auditQuery(c: C): { before?: number; limit: number; action?: string; since?: number; until?: number } | Response {
  const q = (k: string) => c.req.query(k);
  const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));
  const before = num(q('before'));
  const limit = Math.min(Math.max(num(q('limit')) ?? 50, 1), 200);
  const action = q('action') || undefined;
  const since = q('since') ? Date.parse(q('since')!) : undefined;
  const until = q('until') ? Date.parse(q('until')!) : undefined;
  if ((before !== undefined && !Number.isSafeInteger(before)) || !Number.isFinite(limit)) return apiError(c, 400, 'invalid_input', 'before and limit are numbers.');
  if (action !== undefined && !/^[a-z_.]{1,60}$/.test(action)) return apiError(c, 400, 'invalid_input', 'action is like member.removed or member.', { field: 'action' });
  if ((since !== undefined && Number.isNaN(since)) || (until !== undefined && Number.isNaN(until))) return apiError(c, 400, 'invalid_input', 'since and until are ISO dates.');
  return { before, limit: Math.floor(limit), action, since, until };
}

// GET /api/workspaces/:ws/audit — newest first; ?action=member (a prefix) or member.removed, ?since, ?until, ?before=<id> for the next page.
business.get('/workspaces/:ws/audit', async (c) => {
  const m = await member(c, 'audit.read', { business: true });
  if (m instanceof Response) return m;
  const q = auditQuery(c);
  if (q instanceof Response) return q;
  try {
    const page = await listAudit(c.env.DB, m.ws.id, q);
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      events: page.events.map((e) => ({ id: e.id, at: new Date(e.at).toISOString(), actor: e.actorId === null || e.actorId === 0 ? { kind: 'system' } : { kind: 'user', id: e.actorId, name: e.actorName }, action: e.action, target: e.targetType === null ? null : { type: e.targetType, id: e.targetId }, detail: e.detail })),
      next: page.next,
    });
  } catch (err) {
    return unavailable(c, err, 'audit list');
  }
});

/** Rows one CSV export holds at most. */
const EXPORT_MAX = 10_000;

// GET /api/workspaces/:ws/audit/export — the same filters, as CSV, up to 10,000 rows.
business.get('/workspaces/:ws/audit/export', async (c) => {
  const m = await member(c, 'audit.read', { business: true });
  if (m instanceof Response) return m;
  const q = auditQuery(c);
  if (q instanceof Response) return q;
  try {
    const events = [];
    let before = q.before;
    while (events.length < EXPORT_MAX) {
      const page = await listAudit(c.env.DB, m.ws.id, { ...q, before, limit: 200 });
      events.push(...page.events);
      if (page.next === null) break;
      before = page.next;
    }
    return new Response(auditCsv(events.slice(0, EXPORT_MAX)), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="aired-audit-${m.ws.slug}.csv"`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    return unavailable(c, err, 'audit export');
  }
});

// ---- SSO and SCIM (Phase 13) -----------------------------------------------

/** SSO needs the switch, WorkOS, Business and the add-on; SCIM the "scim" add-on as well. */
function ssoRefusal(c: C, ws: Workspace, need: 'sso' | 'scim'): Response | null {
  if (!ssoEnabled(c.env)) return apiError(c, 404, 'sso_disabled', "Company sign-in isn't available on this server yet.");
  if (ws.plan !== 'business') return notBusiness(c, ws);
  if (!ws.addons.includes('sso') || (need === 'scim' && !ws.addons.includes('scim'))) {
    return apiError(c, 402, 'plan_limit', need === 'sso' ? 'Company sign-in (SSO) is an add-on to Business. Talk to us to add it.' : 'Directory sync (SCIM) is an add-on. Talk to us to add it.', { limit: need === 'sso' ? 'sso_addon' : 'scim_addon' });
  }
  return null;
}

business.get('/workspaces/:ws/sso', async (c) => {
  const m = await member(c, 'audit.read');
  if (m instanceof Response) return m;
  try {
    const sso = await getSso(c.env.DB, m.ws.id);
    return c.json({
      available: ssoEnabled(c.env) && m.ws.plan === 'business' && m.ws.addons.includes('sso'),
      scim_available: ssoEnabled(c.env) && m.ws.plan === 'business' && m.ws.addons.includes('scim'),
      configured: sso !== null,
      enforce: sso?.enforce ?? false,
      default_role: sso?.defaultRole ?? 'viewer',
      jit: sso?.jit ?? true,
      directory_connected: sso?.directoryId != null,
      sign_in_url: `/auth/sso/start?workspace=${encodeURIComponent(m.ws.slug)}`,
    });
  } catch (err) {
    return unavailable(c, err, 'sso read');
  }
});

// POST /api/workspaces/:ws/sso/portal {intent: "sso" | "dsync"} — a one-time link for the company's IT person to connect their identity provider or directory.
business.post('/workspaces/:ws/sso/portal', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'sso.manage');
  if (m instanceof Response) return m;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const intent = (json.body as Record<string, unknown> | null)?.intent ?? 'sso';
  if (intent !== 'sso' && intent !== 'dsync') return apiError(c, 400, 'invalid_input', 'intent must be sso or dsync.', { field: 'intent' });
  const no = ssoRefusal(c, m.ws, intent === 'sso' ? 'sso' : 'scim');
  if (no) return no;
  try {
    let sso = await getSso(c.env.DB, m.ws.id);
    if (sso === null) {
      // SSO profiles are only trusted for the workspace's own verified domains.
      const verified = (await listDomains(c.env.DB, m.ws.id)).filter((d) => d.verifiedAt !== null).map((d) => d.domain);
      if (verified.length === 0) return apiError(c, 409, 'domain_required', 'Verify your company domain first: company sign-in only accepts addresses at it.');
      const org = await createOrganization(c.env, m.ws.name);
      if (org === null) return apiError(c, 502, 'workos_unavailable', "Couldn't set up company sign-in with WorkOS just now. Try again.");
      await createSso(c.env.DB, m.ws.id, org, c.get('user')!.id, Date.now());
      sso = await getSso(c.env.DB, m.ws.id);
    }
    const link = await portalLink(c.env, sso!.organizationId, intent);
    if (link === null) return apiError(c, 502, 'workos_unavailable', "Couldn't open WorkOS's setup page just now. Try again.");
    c.header('Cache-Control', 'no-store');
    return c.json({ url: link });
  } catch (err) {
    return unavailable(c, err, 'sso portal');
  }
});

// PATCH /api/workspaces/:ws/sso {enforce?, default_role?, jit?}
business.patch('/workspaces/:ws/sso', requireCsrfHeader, async (c) => {
  const refused = personRequired(c);
  if (refused) return refused;
  const m = await member(c, 'sso.manage');
  if (m instanceof Response) return m;
  const no = ssoRefusal(c, m.ws, 'sso');
  if (no) return no;
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const b = (json.body ?? {}) as Record<string, unknown>;
  const change: { enforce?: boolean; defaultRole?: 'viewer' | 'member'; jit?: boolean } = {};
  if (b.enforce !== undefined) { if (typeof b.enforce !== 'boolean') return apiError(c, 400, 'invalid_input', 'enforce is true or false.', { field: 'enforce' }); change.enforce = b.enforce; }
  if (b.jit !== undefined) { if (typeof b.jit !== 'boolean') return apiError(c, 400, 'invalid_input', 'jit is true or false.', { field: 'jit' }); change.jit = b.jit; }
  if (b.default_role !== undefined) { if (b.default_role !== 'viewer' && b.default_role !== 'member') return apiError(c, 400, 'invalid_input', 'default_role is viewer or member.', { field: 'default_role' }); change.defaultRole = b.default_role; }
  if (b.revoke_team_keys !== undefined && typeof b.revoke_team_keys !== 'boolean') return apiError(c, 400, 'invalid_input', 'revoke_team_keys is true or false.', { field: 'revoke_team_keys' });
  try {
    if ((await getSso(c.env.DB, m.ws.id)) === null) return apiError(c, 409, 'sso_not_configured', 'Set up company sign-in first.');
    const now = Date.now();
    await updateSso(c.env.DB, m.ws.id, change, c.get('user')!.id, now);
    // API keys don't go through SSO: turning Require SSO on says how many team
    // keys there are, and revokes them all when asked.
    let revoked = 0;
    if (change.enforce === true && b.revoke_team_keys === true) {
      const res = await c.env.DB.prepare('UPDATE api_keys SET revoked_at = ? WHERE workspace_id = ? AND revoked_at IS NULL').bind(now, String(m.ws.id)).run();
      revoked = res.meta.changes;
      await auditStatement(c.env.DB, { workspaceId: m.ws.id, at: now, actorId: c.get('user')!.id, action: 'token.revoked_all', detail: { count: revoked, why: 'require_sso' } }).run();
    }
    const left = await c.env.DB.prepare('SELECT count(*) AS n FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL').bind(String(m.ws.id)).first<{ n: number }>();
    return c.json({ ok: true, team_keys: left?.n ?? 0, ...(revoked > 0 ? { revoked_keys: revoked } : {}) });
  } catch (err) {
    return unavailable(c, err, 'sso settings');
  }
});

// POST /api/workos/webhook — WorkOS Directory Sync events, signed with WORKOS_WEBHOOK_SECRET.
business.post('/workos/webhook', async (c) => {
  const secret = c.env.WORKOS_WEBHOOK_SECRET ?? '';
  if (!teamPlanEnabled(c.env) || !ssoEnabled(c.env) || secret === '') return c.json({ error: 'Not found' }, 404);
  const body = await c.req.text();
  if (body.length > 256 * 1024 || !(await verifyWebhook(secret, c.req.header('WorkOS-Signature'), body))) return c.json({ error: 'Bad signature' }, 401);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return c.json({ error: 'Bad body' }, 400);
  }
  const evt = parseDirectoryEvent(parsed);
  const now = Date.now();
  if (evt.kind === 'ignore') return c.json({ ok: true });
  // A replayed event, or one older than what was already applied to the same
  // user, group or membership: skipped. Recorded only once it's applied, so a
  // failed apply leaves nothing behind and WorkOS's retry applies it.
  const claim = { id: evt.eventId, at: evt.eventAt, directoryId: evt.directoryId, objectKey: directoryObjectKey(evt) };
  try {
    if (await directoryEventSkipped(c.env.DB, claim)) return c.json({ ok: true, skipped: true });
  } catch (err) {
    console.error('directory event check failed', { err: String(err) });
    return c.json({ error: 'Try again' }, 500);
  }
  try {
    if (evt.kind === 'directory') {
      const sso = await ssoByOrganization(c.env.DB, evt.organizationId);
      if (sso !== null) await setDirectory(c.env.DB, sso.workspaceId, evt.active ? evt.directoryId : null, now);
    } else {
      const sso = await ssoByDirectory(c.env.DB, evt.directoryId);
      if (sso === null) return c.json({ ok: true });
      // Only while the workspace still has Business and the SCIM add-on (not recorded: it may come back).
      const ws = await c.env.DB.prepare('SELECT plan, addons FROM workspaces WHERE id = ? AND deleted_at IS NULL').bind(sso.workspaceId).first<{ plan: string; addons: string | null }>();
      if (ws === null || ws.plan !== 'business' || !(ws.addons ?? '').includes('"scim"')) return c.json({ ok: true, skipped: true });
      if (evt.kind === 'user') await syncDirectoryUser(c.env.DB, sso, { directoryUserId: evt.userId, email: evt.email, active: evt.active }, now);
      else if (evt.kind === 'group') await syncDirectoryGroup(c.env.DB, sso.workspaceId, { id: evt.groupId, name: evt.name, deleted: evt.deleted }, now);
      else await syncDirectoryGroupMember(c.env.DB, sso.workspaceId, evt.groupId, evt.userId, evt.added, now);
    }
  } catch (err) {
    console.error('directory sync failed', { err: String(err) });
    // 500: WorkOS retries; nothing was recorded, so the retry applies it.
    return c.json({ error: 'Try again' }, 500);
  }
  try {
    await recordDirectoryEvent(c.env.DB, claim, now);
  } catch (err) {
    // Applied but not recorded: a retry applies it again, which the sync tolerates.
    console.error('directory event record failed', { err: String(err) });
  }
  return c.json({ ok: true });
});

export { business };
