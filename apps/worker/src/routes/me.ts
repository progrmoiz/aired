import { Hono } from 'hono';
import type { AppBindings } from '../types.js';
import {
  kvKeys,
  verifyToken,
  generateToken,
  hashToken,
  parseMetadata,
  redactNoreplyEmail,
  normalizeProject,
  UNSORTED_PROJECT,
} from '@aired/core';
import type { PageMetadata } from '@aired/core';
import { requireAuth, requireWebSession } from '../middleware/auth.js';
import { revokeAllSessions } from '../lib/revocation.js';
import { requireCsrfHeader } from '../middleware/csrf.js';
import { rateLimit } from '../middleware/rate-limit.js';
import { TIERS } from '../lib/rate-limit-tiers.js';
import { clearSessionCookie, readSessionCookie, readWorkosSessionCookie, clearWorkosSessionCookie } from '../lib/cookies.js';
import { billingEnabled, getEntitlements, isEntitled, planLimitError } from '../lib/entitlements.js';
import { getCustomerId, getSubscription } from '../lib/billing/store.js';
import { blocksAccountDeletion, deleteAccountRows } from '../lib/billing/forget.js';
import { forgetAccountReceipts } from '../lib/closing-receipt.ts';
import { deleteOwnerKits, ownerLogoKeys } from '../lib/brand-store.ts';
import { deleteSystemsFiles, ownerLiveSystemIds } from '../lib/design-components-store.ts';
import { deleteRemovedVersions, removeOwnerVersionsStatement } from '../lib/page-versions.ts';
import { identityEmails, workosUserIds } from '../lib/users.js';
import { revokeMcpGrants } from './mcp-oauth.js';
import { endWorkosSession, revokeAllWorkosSessions, workosEnabled } from '../lib/workos.js';
import { listActiveSubscriptions } from '../lib/billing/stripe.js';
import { isMissingCustomer } from '../lib/billing/stripe-shapes.js';
import type { StoredSubscription } from '../lib/billing/store.js';
import { AUTH_HEADER } from '@aired/core';
import { addClaimResult, runClaim } from '../lib/claim-decision.js';
import { ANON_MAX_MS, claimClearsExpiry, livePagesMessage, restorable } from '../lib/free-limits.ts';
import type { ClaimBatchResult } from '../lib/claim-decision.js';
import { PREVIEW_HEADERS, previewDecision } from '../lib/page-preview.js';
import { readShotRows, renderShots, type ShotJob } from '../lib/og-render.js';
import { BACKFILL_MAX, SHOT_CONTENT_TYPE, needsBackfill, renderAllowed, tileCacheControl, tileInfo, tileKey, versionFromEtag } from '../lib/og-shot.js';
import { DELETED_TOKEN_HASH, claimedPageIds, releaseClaimsStatement } from '../lib/page-claims.ts';
import { imageVersion, thumbHeaders, thumbKey } from '../lib/thumbnail.ts';
import type { PageThumb } from '@aired/core';

/** The page list's tile: an upload is its own tile (no placeholder); a moment's version names the moment too. */
function tileWithThumb(tile: { v: string; lqip: string } | null, thumb: PageThumb | null): { v: string; lqip: string } | null {
  if (thumb === null) return tile;
  if (thumb.kind === 'upload') return { v: imageVersion('', thumb), lqip: '' };
  return tile === null ? null : { v: imageVersion(tile.v, thumb), lqip: tile.lqip };
}
import type { ClaimRecord } from '../lib/claim-decision.js';
import {
  claimPageRow,
  getPageRow,
  listOwnerPages,
  listOwnerProjects,
  metadataFromRow,
  releaseOwnerPage,
  releaseOwnerPagesStatement,
  releasedRows,
  replacePageToken,
  resolvePage,
  setClaimedExpiry,
  wasReleased,
  type PageRow,
  type ProjectFilter,
} from '../lib/pages-store.ts';
import { loadPage, refreshCache, type LoadedPage } from '../lib/page-write.ts';
import { pageViewCounts, viewCountOf } from '../lib/view-counts.ts';
import { responseCounts } from '../lib/collect-store.ts';
import { apiError } from '../lib/errors.ts';
import { siteOrigin } from '../lib/origin.ts';
import { readShowBadge, saveShowBadge } from '../lib/badge-pref.ts';
import { isOnboardingChoice, readOnboarding, saveOnboarding, type Onboarding } from '../lib/onboarding.ts';
import { asciiLower, formsFor, kindsFor, madeProjects, pinsFor, withMadeProjects } from '../lib/library-store.ts';
import { pendingAccountRevokes, sendRevokes, type PendingRevoke } from '../lib/source-revoke.ts';
import { deleteRoomLockedPages } from '../lib/room-lock.ts';
import { actingWorkspace } from '../lib/workspace-access.ts';
import { groupIdsOf, removeAllMemberships, sharesFor } from '../lib/workspace-store.ts';
import { effectiveLevel } from '../lib/workspace-roles.ts';

const me = new Hono<AppBindings>();

// All /api/me routes require authentication
me.use('*', requireAuth);

// GET /api/me — return current user profile
me.get('/', async (c) => {
  const user = c.get('user')!;

  // createdAt is not embedded in the JWT; read it from KV (single read fallback)
  let createdAt: string | null = null;
  try {
    const raw = await c.env.PAGES_KV.get(kvKeys.user(user.id));
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>)['createdAt'] === 'string'
      ) {
        createdAt = (parsed as Record<string, unknown>)['createdAt'] as string;
      }
    }
  } catch {
    // best-effort — createdAt may be null in response
  }

  // Plan from KV (getEntitlements); billing details from D1, read only when billing is on.
  const [ent, sub, onboarding, showBadge] = await Promise.all([
    getEntitlements(c.env, user.id),
    billingEnabled(c.env) ? readSubscription(c.env.DB, user.id) : Promise.resolve(null),
    readOnboardingSafe(c.env.DB, user.id),
    readShowBadgeSafe(c.env.DB, user.id),
  ]);

  return c.json({
    id: user.id,
    login: user.login,
    email: redactNoreplyEmail(user.email),
    name: user.name,
    createdAt,
    plan: ent.plan,
    limits: { maxBytes: ent.maxBytes, publishTier: ent.publishTier },
    billing: sub
      ? {
          status: sub.status,
          interval: sub.interval,
          renewsAt: sub.currentPeriodEnd,
          cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        }
      : null,
    // null: never asked, so the dashboard asks once. Left out when D1 can't
    // be read, so an outage never puts the question in front of everyone.
    ...(onboarding === undefined ? {} : { onboarding }),
    // Paid accounts choose; a Free page always has the badge. Left out when D1 can't be read.
    ...(ent.paid && showBadge !== undefined ? { showBadge } : {}),
  });
});

async function readOnboardingSafe(db: D1Database, uid: number): Promise<Onboarding | null | undefined> {
  try {
    return await readOnboarding(db, uid);
  } catch (err) {
    console.error({ event: 'me_onboarding_read_failed', uid, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

async function readShowBadgeSafe(db: D1Database, uid: number): Promise<boolean | undefined> {
  try {
    return await readShowBadge(db, uid);
  } catch (err) {
    console.error({ event: 'me_show_badge_read_failed', uid, error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

// PUT /api/me/badge {show} — show the aired badge on a paid account's own
// pages (lib/badge-pref.ts). The website only.
me.put('/badge', requireWebSession, requireCsrfHeader, async (c) => {
  const user = c.get('user')!;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 400, 'invalid_json', 'Invalid JSON body');
  }
  const show = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).show : undefined;
  if (typeof show !== 'boolean') return apiError(c, 400, 'invalid_input', 'show must be true or false', { field: 'show' });
  if (!(await getEntitlements(c.env, user.id)).paid) return c.json(planLimitError('badge', siteOrigin(c.env)), 402);
  try {
    await saveShowBadge(c.env.DB, user, show, Date.now());
    return c.json({ showBadge: show });
  } catch (err) {
    console.error({ event: 'me_show_badge_save_failed', uid: user.id, error: err instanceof Error ? err.message : String(err) });
    return apiError(c, 503, 'unavailable', 'Could not save that. Please try again.');
  }
});

// PUT /api/me/onboarding {choice} — remember the answer to the dashboard's
// "How do you make pages?" question, so it shows once. The website only.
me.put('/onboarding', requireWebSession, requireCsrfHeader, async (c) => {
  const user = c.get('user')!;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 400, 'invalid_json', 'Invalid JSON body');
  }
  const choice = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).choice : undefined;
  if (!isOnboardingChoice(choice)) {
    return apiError(c, 400, 'invalid_input', 'choice must be "chat", "agent", "paste" or "skip"', { field: 'choice' });
  }
  try {
    return c.json({ onboarding: await saveOnboarding(c.env.DB, user, choice, Date.now()) });
  } catch (err) {
    console.error({ event: 'me_onboarding_save_failed', uid: user.id, error: err instanceof Error ? err.message : String(err) });
    return apiError(c, 503, 'unavailable', 'Could not save that. Please try again.');
  }
});

// Best-effort: a D1 failure shows billing as null instead of failing /api/me,
// which the dashboard needs to load at all.
async function readSubscription(db: D1Database, uid: number): Promise<StoredSubscription | null> {
  try {
    return await getSubscription(db, uid);
  } catch (err) {
    console.error({ event: 'me_billing_read_failed', uid, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

// GET /api/me/pages — list pages owned by the authenticated user, from D1
// `pages` (lib/pages-store.ts), newest first.
// Optional ?project=<name> filters to one project; ?project=__unsorted__ lists
// pages with no project (including old records published before tagging existed).
me.get('/pages', async (c) => {
  const user = c.get('user')!;
  // The acting workspace's pages (X-Aired-Workspace, or the key's): yours, or a team's (owner -id).
  const acting = await actingWorkspace(c).catch((err) => {
    console.error('workspace lookup failed while listing pages', { err: String(err) });
    return c.json({ error: 'Could not load your pages. Please try again.' }, 503);
  });
  if (acting instanceof Response) return acting;
  const ownerId = acting.kind === 'team' ? -acting.workspace.id : user.id;

  const rawLimit = parseInt(c.req.query('limit') ?? '20', 10);
  const limit = Math.min(isNaN(rawLimit) || rawLimit <= 0 ? 20 : rawLimit, 50);
  const cursor = c.req.query('cursor') || undefined;
  const projectFilter = c.req.query('project') || undefined;

  let filter: ProjectFilter = { kind: 'all' };
  if (projectFilter !== undefined && projectFilter !== UNSORTED_PROJECT) {
    // Match the read filter to the write-time normalization. A query that can't
    // normalize to a stored value (empty, whitespace, >64 chars) matches nothing.
    const normalized = normalizeProject(projectFilter);
    if (normalized === null) {
      return c.json({ pages: [], cursor: null });
    }
    filter = { kind: 'project', name: normalized };
  } else if (projectFilter === UNSORTED_PROJECT) {
    filter = { kind: 'unsorted' };
  }

  let listed: { rows: PageRow[]; cursor: string | null };
  try {
    listed = await listOwnerPages(c.env.DB, ownerId, filter, cursor, limit, Date.now());
    // In a team, Members and Viewers see the pages they can open: their own,
    // and those shared with the workspace, their groups or them. Owners and Admins see all.
    if (acting.kind === 'team' && acting.role !== 'owner' && acting.role !== 'admin' && listed.rows.length > 0) {
      const [grants, groupIds] = await Promise.all([sharesFor(c.env.DB, listed.rows.map((r) => r.id)), groupIdsOf(c.env.DB, acting.workspace.id, user.id)]);
      const now = Date.now();
      listed = {
        ...listed,
        rows: listed.rows.filter((r) => effectiveLevel({ page: { ownerId: r.ownerId, workspaceId: acting.workspace.id, createdBy: r.createdBy }, userId: user.id, email: user.email, role: acting.role, groupIds, grants: grants.get(r.id) ?? [], now }) !== null),
      };
    }
  } catch (err) {
    console.error('pages list failed', { ownerId, err });
    return c.json({ error: 'Could not load your pages. Please try again.' }, 503);
  }

  // View counts: D1 page_views (lib/view-counts.ts), falling back to the count
  // frozen in the KV record for a page not viewed since. Best-effort: a page
  // whose count can't be read shows 0.
  const readCounts = new Map<string, number>();
  if (listed.rows.length > 0) {
    const ids = listed.rows.map((r) => r.id);
    const [kvCounts, d1Counts] = await Promise.all([
      c.env.PAGES_KV.get(ids.map((id) => kvKeys.page(id))).catch((err) => {
        console.error('view counts lookup failed while listing pages', { ownerId, err });
        return null;
      }),
      pageViewCounts(c.env.DB, ids).catch((err) => {
        console.error('page_views lookup failed while listing pages', { ownerId, err });
        return new Map<string, number>();
      }),
    ]);
    for (const id of ids) {
      const raw = kvCounts?.get(kvKeys.page(id));
      const m = raw === null || raw === undefined ? null : parseMetadata(raw);
      readCounts.set(id, viewCountOf(d1Counts, id, m?.readCount ?? 0));
    }
  }

  // Project only safe public fields — never leak tokenHash or pin to clients.
  const pages: Array<{
    id: string;
    title: string | null;
    size: number;
    readCount: number;
    reads: number | null;
    permanent: boolean;
    createdAt: string;
    /** When its content or settings last changed. */
    updatedAt: string;
    expiresAt: string | null;
    hasPin: boolean;
    /** Who can open it (lib/page-options.ts accessMode). */
    access: "public" | "pin" | "people";
    ownerId: number | null;
    project: string | null;
    /** The dashboard tile's version and blurred placeholder (lib/og-shot.ts), or null. */
    tile: { v: string; lqip: string } | null;
    /** Stored responses (aired.collect), for the dashboard's "Has responses" filter. */
    responses: number;
    /** page, doc or deck, from its live version (lib/library-store.ts). */
    kind: string;
    /** Whether its HTML uses the data layer; null for pages published before this was recorded. */
    hasForm: boolean | null;
    /** When the owner pinned it to the top of the dashboard, or null. */
    pinnedAt: string | null;
  }> = listed.rows.map((r) => {
    const m = metadataFromRow(r, readCounts.get(r.id) ?? 0);
    return {
      id: m.id,
      title: m.title,
      size: m.size,
      readCount: m.readCount,
      reads: m.reads,
      permanent: m.permanent,
      createdAt: m.createdAt,
      updatedAt: new Date(r.updatedAt).toISOString(),
      expiresAt: m.expiresAt,
      hasPin: m.pin !== null,
      access: m.access === "people" ? "people" : m.pin !== null ? "pin" : "public",
      ownerId: m.ownerId,
      project: m.project,
      tile: null,
      responses: 0,
      kind: 'page',
      hasForm: null,
      pinnedAt: null,
    };
  });

  // Tiles: one D1 read for the whole list. Best-effort: on an error the
  // dashboard falls back to live previews.
  if (pages.length > 0) {
    try {
      const rows = await readShotRows(c.env.DB, pages.map((p) => p.id));
      const thumbs = new Map(listed.rows.map((r) => [r.id, r.thumb]));
      for (const p of pages) p.tile = tileWithThumb(tileInfo(rows.get(p.id)), thumbs.get(p.id) ?? null);
    } catch (err) {
      console.error('page_shots lookup failed while listing pages', { ownerId, err });
    }
    // Response counts: one D1 read. Best-effort: on an error every page shows 0.
    try {
      const counts = await responseCounts(c.env.DB, pages.map((p) => p.id));
      for (const p of pages) p.responses = counts.get(p.id) ?? 0;
    } catch (err) {
      console.error('responses lookup failed while listing pages', { ownerId, err });
    }
    // Kind, form marker and pins for the dashboard's filters and Pinned row: one D1 read each. Best-effort.
    const ids = pages.map((p) => p.id);
    const [kinds, forms, pins] = await Promise.all([
      kindsFor(c.env.DB, ids).catch((err) => { console.error('kinds lookup failed while listing pages', { ownerId, err }); return new Map<string, string>(); }),
      formsFor(c.env.DB, ids).catch((err) => { console.error('forms lookup failed while listing pages', { ownerId, err }); return new Map<string, boolean>(); }),
      pinsFor(c.env.DB, ownerId, ids).catch((err) => { console.error('pins lookup failed while listing pages', { ownerId, err }); return new Map<string, number>(); }),
    ]);
    for (const p of pages) {
      p.kind = kinds.get(p.id) ?? 'page';
      p.hasForm = forms.get(p.id) ?? null;
      const at = pins.get(p.id);
      p.pinnedAt = at === undefined ? null : new Date(at).toISOString();
    }
  }

  return c.json({ pages, cursor: listed.cursor });
});

// GET /api/me/projects — distinct projects for the authenticated user, with counts.
// GET /api/me/pages/:id/preview — the owner's page HTML for a dashboard
// preview, as text/plain (lib/page-preview.ts). Doesn't count a view, ask for
// the PIN or apply the view limit. 404 for anyone else; 204 when too big.
me.get('/pages/:id/preview', async (c) => {
  const user = c.get('user')!;
  const id = c.req.param('id');
  const page = await livePage(c.env, id);
  const decision = previewDecision(page === null ? null : pageFacts(page), user.id, false, Date.now());
  if (!decision.ok) {
    return decision.status === 204 ? new Response(null, { status: 204, headers: PREVIEW_HEADERS }) : c.json({ error: 'Page not found' }, 404);
  }
  const obj = await c.env.PAGES_BUCKET.get(`pages/${id}/index.html`);
  if (obj === null) return c.json({ error: 'Page not found' }, 404);
  return new Response(await obj.text(), { status: 200, headers: PREVIEW_HEADERS });
});

/** A live page, or null: missing, expired, deleted, or D1 unreadable (logged). */
async function livePage(env: AppBindings['Bindings'], id: string): Promise<LoadedPage | null> {
  try {
    return await loadPage(env, id);
  } catch (err) {
    console.error('pages lookup failed for an owner route', { id, err });
    return null;
  }
}

/** The page's facts for preview and screenshot rules: the D1 row's owner, the KV record's PIN. */
function pageFacts(page: LoadedPage): PageMetadata {
  return { ...metadataFromRow(page.row, page.kv?.readCount ?? 0), pin: page.kv?.pin ?? page.row.pin };
}

/**
 * The owner's live page record, or null: missing, someone else's, or expired
 * (the same rule as the preview route, via previewDecision).
 */
async function ownedPage(c: { env: AppBindings['Bindings'] }, userId: number, id: string): Promise<PageMetadata | null> {
  const page = await livePage(c.env, id);
  if (page === null) return null;
  const facts = pageFacts(page);
  // A page too big to preview (204) has no tile either.
  return previewDecision(facts, userId, false, Date.now()).ok ? facts : null;
}

// GET /api/me/pages/:id/tile — the owner's dashboard tile, a 1200×800 JPEG
// of the page (lib/og-shot.ts). PIN and view-limited pages have one too:
// only their owner can fetch it, and it's never served at /og/:id. 404 for
// anyone else. Asked for by its version (?v=), it's cached for good.
me.get('/pages/:id/tile', async (c) => {
  const user = c.get('user')!;
  const id = c.req.param('id');
  const facts = await ownedPage(c, user.id, id);
  if (facts === null) return c.json({ error: 'Page not found' }, 404);
  const asked = c.req.query('v');
  // An uploaded thumbnail is the tile (lib/thumbnail.ts).
  const thumb = facts.thumb ?? null;
  if (thumb !== null && thumb.kind === 'upload') {
    const up = await c.env.PAGES_BUCKET.get(thumbKey(id));
    if (up === null) return c.json({ error: 'Page not found' }, 404);
    return new Response(up.body, {
      headers: thumbHeaders(thumb.type, tileCacheControl(asked !== undefined && asked === imageVersion('', thumb) && up.customMetadata?.v === thumb.v), { 'Cross-Origin-Resource-Policy': 'same-origin' }),
    });
  }
  const obj = await c.env.PAGES_BUCKET.get(tileKey(id));
  if (obj === null) return c.json({ error: 'Page not found' }, 404);
  const version = obj.customMetadata?.html ? imageVersion(versionFromEtag(obj.customMetadata.html), thumb) : null;
  return new Response(obj.body, {
    headers: {
      'Content-Type': SHOT_CONTENT_TYPE,
      'Cache-Control': tileCacheControl(asked !== undefined && asked === version),
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
});

// POST /api/me/pages/shots — draw tiles for the owner's pages that have none
// yet (pages from before screenshots, or that missed the budget). The
// dashboard sends the ids it's showing; up to BACKFILL_MAX are drawn in one
// browser, inside the daily budget, and a page that was tried in the last
// day is skipped. Answers with the new tiles, for the dashboard to swap in.
me.post('/pages/shots', requireCsrfHeader, async (c) => {
  const user = c.get('user')!;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const rawIds = (body as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(rawIds)) return c.json({ error: 'ids must be an array' }, 400);
  const ids = [...new Set(rawIds.filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x)))].slice(0, 20);
  if (ids.length === 0) return c.json({ tiles: {} });

  const now = Date.now();
  const rows = await readShotRows(c.env.DB, ids);
  const wanted = ids.filter((id) => needsBackfill(rows.get(id), now));
  const jobs: ShotJob[] = [];
  const thumbs = new Map<string, PageThumb | null>();
  for (const id of wanted) {
    if (jobs.length >= BACKFILL_MAX) break;
    const metadata = await ownedPage(c, user.id, id);
    if (metadata === null || !renderAllowed(metadata, now)) continue;
    thumbs.set(id, metadata.thumb ?? null);
    const obj = await c.env.PAGES_BUCKET.get(`pages/${id}/index.html`);
    if (obj === null) continue;
    jobs.push({ id, page: metadata, html: await obj.text(), htmlEtag: obj.etag });
  }
  const done = await renderShots(c.env, jobs);
  const after = done.length > 0 ? await readShotRows(c.env.DB, done) : new Map();
  const tiles: Record<string, { v: string; lqip: string } | null> = {};
  for (const id of done) tiles[id] = tileWithThumb(tileInfo(after.get(id)), thumbs.get(id) ?? null);
  return c.json({ tiles });
});

me.get('/projects', async (c) => {
  const user = c.get('user')!;
  try {
    const acting = await actingWorkspace(c);
    if (acting instanceof Response) return acting;
    if (acting.kind === 'team' && acting.role !== 'owner' && acting.role !== 'admin') {
      // Members and Viewers: only the projects of pages they can open, so names and counts of others' pages don't show.
      const now = Date.now();
      const { results } = await c.env.DB
        .prepare('SELECT id, project, created_by FROM pages WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND project IS NOT NULL LIMIT 5000')
        .bind(-acting.workspace.id, now)
        .all<{ id: string; project: string; created_by: number | null }>();
      const [grants, groupIds] = await Promise.all([sharesFor(c.env.DB, results.map((r) => r.id).slice(0, 5000)), groupIdsOf(c.env.DB, acting.workspace.id, user.id)]);
      const counts = new Map<string, number>();
      for (const r of results) {
        const level = effectiveLevel({ page: { ownerId: -acting.workspace.id, workspaceId: acting.workspace.id, createdBy: r.created_by }, userId: user.id, email: user.email, role: acting.role, groupIds, grants: grants.get(r.id) ?? [], now });
        if (level !== null) counts.set(r.project, (counts.get(r.project) ?? 0) + 1);
      }
      const counted = [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      // Empty projects someone made on purpose show too: they hold no pages, only a name to publish into.
      // One with live pages this person can't open stays hidden, like those pages.
      const used = new Set(results.map((r) => asciiLower(r.project)));
      const made = (await madeProjects(c.env.DB, -acting.workspace.id)).filter((n) => !used.has(asciiLower(n)));
      return c.json({ projects: withMadeProjects(counted, made) });
    }
    const owner = acting.kind === 'team' ? -acting.workspace.id : user.id;
    const [counted, made] = await Promise.all([listOwnerProjects(c.env.DB, owner, Date.now()), madeProjects(c.env.DB, owner)]);
    return c.json({ projects: withMadeProjects(counted, made) });
  } catch (err) {
    console.error('projects list failed', { ownerId: user.id, err });
    return c.json({ error: 'Could not load your projects. Please try again.' }, 503);
  }
});

// POST /api/me/claim — claim a single page by id + update_token.
// Shares the claim-batch bucket (rl:claim, 5/hour per user).
// A first claim (or a retry of it) returns the page's new update_token, and
// the one sent here stops working. See lib/claim-decision.ts.
me.post('/claim', requireCsrfHeader, rateLimit(TIERS.claim_batch), async (c) => {
  const user = c.get('user')!;

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return c.json({ error: 'Request body must be a JSON object' }, 400);
  }

  const req = body as Record<string, unknown>;
  const { id, update_token } = req;

  if (typeof id !== 'string') {
    return c.json({ error: 'id is required' }, 400);
  }
  if (typeof update_token !== 'string') {
    return c.json({ error: 'update_token is required' }, 400);
  }

  return claimPage(c.env, user.id, id, update_token);
});

// POST /api/me/claim-batch — claim multiple pages
me.post(
  '/claim-batch',
  requireCsrfHeader,
  rateLimit(TIERS.claim_batch),
  async (c) => {
    const user = c.get('user')!;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    const req = body as Record<string, unknown>;
    const { items } = req;

    if (!Array.isArray(items)) {
      return c.json({ error: 'items must be an array' }, 400);
    }

    if (items.length > 100) {
      return c.json({ error: 'Too many items. Maximum is 100.' }, 400);
    }

    const result: ClaimBatchResult = { claimed: [], failed: [], tokens: {} };

    for (const item of items) {
      if (
        typeof item !== 'object' ||
        item === null ||
        Array.isArray(item)
      ) {
        result.failed.push({ id: String((item as Record<string, unknown>)?.['id'] ?? ''), reason: 'claim failed' });
        continue;
      }

      const { id, update_token } = item as Record<string, unknown>;

      if (typeof id !== 'string' || typeof update_token !== 'string') {
        result.failed.push({ id: typeof id === 'string' ? id : '', reason: 'claim failed' });
        continue;
      }

      try {
        const response = await claimPage(c.env, user.id, id, update_token);
        addClaimResult(result, id, await response.json<{ ok?: boolean; update_token?: unknown }>());
      } catch {
        addClaimResult(result, id, {});
      }
    }

    return c.json(result);
  },
);

// POST /api/me/sign-out-everywhere — end every session of this account:
// other browsers, CLI tokens and MCP connections. API keys keep working
// (they're listed and revoked one by one under API keys). Website only.
me.post('/sign-out-everywhere', requireWebSession, requireCsrfHeader, async (c) => {
  const userId = c.get('user')!.id;
  try {
    await revokeAllSessions(c.env.PAGES_KV, userId);
  } catch (err) {
    console.error('Failed to sign out everywhere:', err);
    return c.json({ error: 'Could not sign out everywhere. Please try again.' }, 503);
  }
  clearSessionCookie(c);
  const workosSession = readWorkosSessionCookie(c);
  if (workosSession !== null) clearWorkosSessionCookie(c);
  return c.json({ ok: true, ...(await endEveryWorkosSession(c.env, userId, workosSession)) });
});

export const WORKOS_UNREACHABLE =
  'You’re signed out of aired everywhere, but WorkOS (which aired uses for sign-in) couldn’t be reached to end its sign-in on your other devices. If a device is lost, sign out everywhere again in a few minutes.';

/**
 * Sign out everywhere and account deletion: end every AuthKit session of
 * this account, on every device, or AuthKit would sign a lost device
 * straight back in with a new aired session. aired's own sessions are
 * already retired by then. If WorkOS can't be reached, the reply says so;
 * this browser's session then ends the old way (WorkOS's logout page).
 */
async function endEveryWorkosSession(
  env: AppBindings['Bindings'],
  userId: number,
  thisBrowser: string | null,
  ids?: string[] | null,
): Promise<{ redirect?: string; warning?: string }> {
  if (!workosEnabled(env)) return {};
  // `ids`: already read (account deletion reads them before the rows go; null if that read failed).
  let workosIds: string[] | null = ids === undefined ? null : ids;
  if (ids === undefined) {
    try {
      workosIds = await workosUserIds(env.DB, userId);
    } catch (err) {
      console.error('Failed to read WorkOS identities:', err);
    }
  }
  const all = workosIds === null ? { ok: false } : await revokeAllWorkosSessions(env, workosIds);
  if (all.ok) return {};
  return { warning: WORKOS_UNREACHABLE, ...(thisBrowser !== null ? await endWorkosSession(env, thisBrowser) : {}) };
}

// DELETE /api/me — delete the authenticated user's account
me.delete('/', requireWebSession, requireCsrfHeader, async (c) => {
  const user = c.get('user')!;
  const userId = user.id;
  const jti = c.get('jti');

  // A live Pro subscription would keep charging after the account is gone,
  // so it has to be cancelled first (Manage billing → cancel).
  if (billingEnabled(c.env)) {
    let sub: StoredSubscription | null;
    try {
      sub = await getSubscription(c.env.DB, userId);
    } catch {
      return c.json({ error: 'Could not check your subscription. Please try again.' }, 503);
    }
    const blocked = c.json(
      { error: 'Cancel Pro in Manage billing before deleting your account.', code: 'subscription_active' },
      409,
    );
    if (sub !== null && !sub.cancelAtPeriodEnd && isEntitled(sub, new Date())) return blocked;
    // D1 can lag Stripe: a new purchase or a "renew" in the portal whose
    // webhook hasn't landed yet would slip through, and the delete below
    // removes our only link to the customer. Whenever we know a customer, ask
    // Stripe. A customer Stripe no longer has holds no subscriptions.
    try {
      const customerId = sub?.customerId ?? (await getCustomerId(c.env.DB, userId));
      if (customerId !== null) {
        let live: Awaited<ReturnType<typeof listActiveSubscriptions>> = [];
        try {
          live = await listActiveSubscriptions(c.env, customerId);
        } catch (err) {
          if (!isMissingCustomer(err)) throw err;
        }
        if (blocksAccountDeletion(live)) return blocked;
      }
    } catch {
      return c.json({ error: 'Could not check your subscription. Please try again.' }, 503);
    }
  }

  // A team workspace's primary owner is its billing contact: they hand it
  // over (or delete it) first, so a team is never left without one. Every
  // other membership ends with the account, with its keys and shares.
  try {
    const owned = await c.env.DB
      .prepare('SELECT name FROM workspaces WHERE primary_owner_id = ? AND deleted_at IS NULL LIMIT 1')
      .bind(userId)
      .first<{ name: string }>();
    if (owned !== null) {
      return c.json({ error: `You're the primary owner of ${owned.name}. Transfer it to another Owner or delete it before deleting your account.`, code: 'workspace_owner' }, 409);
    }
    await removeAllMemberships(c.env.DB, userId, Date.now());
  } catch (err) {
    console.error('Failed to end workspace memberships during account deletion:', err);
    return c.json({ error: 'Could not delete your account. Please try again.' }, 503);
  }

  // Billing, sign-in and API key rows in D1 go before anything else, so a
  // failure can be retried with the account intact (and no key outlives the
  // account). Link (Stripe) keeps its own record of each sale.
  // The emails this account signed in with, read before its identities go:
  // their email index entries go too (below) if they still point here.
  let linkedEmails: string[] = [];
  try {
    linkedEmails = await identityEmails(c.env.DB, userId);
  } catch (err) {
    console.error('Failed to read identity emails during account deletion:', err);
  }
  // And its WorkOS user ids, to end their sessions on every device below.
  let linkedWorkosIds: string[] | null = null;
  try {
    linkedWorkosIds = await workosUserIds(c.env.DB, userId);
  } catch (err) {
    console.error('Failed to read WorkOS identities during account deletion:', err);
  }
  // Every other session (other browsers, CLI tokens) and MCP connection of
  // this account stops working, not just the one making this request. First,
  // and fail closed: without the marker those sessions would outlive the
  // account. Writing it again on a retry is harmless.
  try {
    await revokeAllSessions(c.env.PAGES_KV, userId);
  } catch (err) {
    console.error('Failed to set the revocation marker during account deletion:', err);
    return c.json({ error: 'Could not delete your account. Please try again.' }, 503);
  }
  // Its brand kit's logo files, read before the rows go and deleted after.
  let brandLogoKeys: string[] = [];
  try {
    brandLogoKeys = await ownerLogoKeys(c.env.DB, { kind: 'user', id: userId });
  } catch (err) {
    console.error('Failed to read brand kit logos during account deletion:', err);
  }
  // Its design systems' live component files, found by the rows that go in the batch below.
  let liveSystemIds: string[] = [];
  try {
    liveSystemIds = await ownerLiveSystemIds(c.env.DB, { kind: 'user', id: userId });
  } catch (err) {
    console.error('Failed to read design system components during account deletion:', err);
  }
  // Pages locked to data rooms are deleted, not released: their rooms go with
  // the account, and an anonymous page has none to be locked to (lib/room-lock.ts).
  try {
    await deleteRoomLockedPages(c.env, userId, c.executionCtx.waitUntil.bind(c.executionCtx));
  } catch (err) {
    console.error('Failed to delete room-locked pages during account deletion:', err);
    return c.json({ error: 'Could not delete your account. Please try again.' }, 503);
  }
  // The account's pages become anonymous pages in D1 (the source of truth)
  // in the same batch as the account rows: both commit or neither, so a
  // failure leaves the account and its pages as they were, to retry. Their
  // KV records follow after the response.
  let releasedPages: PageRow[];
  // Old pages with no `pages` row yet, released in page_claims in the same batch.
  let claimIds: string[];
  // The account's MCP sign-ins (its own, and viewers' on its pages): read before the
  // batch deletes them, revoked at the provider after the response (lib/source-revoke.ts).
  let revokes: PendingRevoke[] = [];
  try {
    revokes = await pendingAccountRevokes(c.env, userId);
  } catch (err) {
    console.error('Failed to read MCP sign-ins to revoke during account deletion:', err);
  }
  // Receipt PDFs of acceptances on the account's pages (lib/closing-receipt.ts):
  // deleted before the rows. If they can't be, stop here with the rows kept,
  // so a retry finds them: never a receipt file left without its record.
  try {
    await forgetAccountReceipts(c.env.DB, c.env.PAGES_BUCKET, userId);
  } catch (err) {
    console.error('Failed to delete acceptance receipts during account deletion:', err);
    // The marker above already ended every session, this one included.
    clearSessionCookie(c);
    return c.json({ error: 'Could not delete your acceptance receipts. Sign in again and retry.' }, 503);
  }
  try {
    const now = Date.now();
    // The pages' history goes with the account: marked removed before the
    // pages are released (lib/page-versions.ts), its files deleted below.
    const [, released, claims] = await deleteAccountRows(c.env.DB, userId, [
      removeOwnerVersionsStatement(c.env.DB, userId, now),
      releaseOwnerPagesStatement(c.env.DB, userId, now),
      releaseClaimsStatement(c.env.DB, userId),
    ]);
    releasedPages = releasedRows(released, now);
    claimIds = claimedPageIds(claims);
  } catch (err) {
    console.error('Failed to delete account rows during account deletion:', err);
    // The marker above already ended every session, this one included.
    clearSessionCookie(c);
    return c.json({ error: 'Could not delete your account records. Sign in again and retry.' }, 503);
  }
  try {
    await c.env.PAGES_KV.delete(`ent:${userId}`);
  } catch (err) {
    console.error('Failed to delete entitlement during account deletion:', err);
  }
  if (brandLogoKeys.length > 0) {
    try {
      await c.env.PAGES_BUCKET.delete(brandLogoKeys);
    } catch (err) {
      console.error('Failed to delete brand kit logos during account deletion:', err);
    }
  }
  if (liveSystemIds.length > 0) {
    try {
      await deleteSystemsFiles(c.env.PAGES_BUCKET, liveSystemIds);
    } catch (err) {
      console.error('Failed to delete design system component files during account deletion:', err);
    }
  }

  // Step 1: Revoke current JWT by writing revoked_jti to KV
  if (jti !== null) {
    try {
      // Determine exp from the raw token
      const cookieToken = readSessionCookie(c);
      const headerToken = c.req.header(AUTH_HEADER) ?? null;
      const rawToken = cookieToken ?? headerToken;

      let expTtl: number | null = null;
      if (rawToken) {
        try {
          const parts = rawToken.split('.');
          if (parts.length === 3 && parts[1] !== undefined) {
            const payload: unknown = JSON.parse(atob(parts[1]));
            if (
              typeof payload === 'object' &&
              payload !== null &&
              typeof (payload as Record<string, unknown>)['exp'] === 'number'
            ) {
              const exp = (payload as Record<string, unknown>)['exp'] as number;
              const now = Math.floor(Date.now() / 1000);
              expTtl = exp - now;
            }
          }
        } catch {
          // ignore decode errors
        }
      }

      if (expTtl !== null && expTtl > 0) {
        await c.env.PAGES_KV.put(kvKeys.revokedJti(jti), '1', {
          expirationTtl: expTtl,
        });
      } else {
        // Best-effort — write with a 30-day TTL as fallback
        await c.env.PAGES_KV.put(kvKeys.revokedJti(jti), '1', {
          expirationTtl: 30 * 24 * 60 * 60,
        });
      }
    } catch (err) {
      console.error('Failed to revoke jti on account deletion:', err);
    }
  }

  // MCP connections the account approved stop working with it.
  try {
    await revokeMcpGrants(c.env, userId);
  } catch (err) {
    console.error('Failed to revoke MCP grants during account deletion:', err);
  }

  // Step 2: Delete user record and email index entries. An entry is deleted
  // only while it points at this account: another account may hold it now.
  try {
    const userRaw = await c.env.PAGES_KV.get(kvKeys.user(userId));
    await c.env.PAGES_KV.delete(kvKeys.user(userId));
    // A brand kit an in-flight request wrote after the rows went: swept now
    // that the record is gone (a later write sees no account and undoes itself).
    await deleteOwnerKits(c.env, { kind: 'user', id: userId }).catch((err) => console.error('Failed to sweep brand kits during account deletion:', err));

    const emails = new Set(linkedEmails);
    if (userRaw !== null) {
      try {
        const userRecord: unknown = JSON.parse(userRaw);
        if (
          typeof userRecord === 'object' &&
          userRecord !== null &&
          typeof (userRecord as Record<string, unknown>)['email'] === 'string'
        ) {
          emails.add(((userRecord as Record<string, unknown>)['email'] as string).toLowerCase());
        }
      } catch {
        // ignore parse errors
      }
    }
    for (const email of emails) {
      if ((await c.env.PAGES_KV.get(kvKeys.emailIndex(email))) === String(userId)) {
        await c.env.PAGES_KV.delete(kvKeys.emailIndex(email));
      }
    }
  } catch (err) {
    console.error('Failed to delete user record:', err);
  }

  // Step 3: Clear session cookie, and end the account's AuthKit sessions on
  // every device, or AuthKit would sign one straight back in.
  clearSessionCookie(c);
  const workosSession = readWorkosSessionCookie(c);
  if (workosSession !== null) clearWorkosSessionCookie(c);

  // Step 4: Return immediately
  const response = c.json({ ok: true, ...(await endEveryWorkosSession(c.env, userId, workosSession, linkedWorkosIds)) });

  // Step 5: waitUntil — bring the released pages' KV records in line, and
  // delete this account's keys in the retired KV owner and project indexes.
  if (revokes.length > 0) c.executionCtx.waitUntil(sendRevokes(c.env, revokes));
  c.executionCtx.waitUntil(
    (async () => {
      const kv = c.env.PAGES_KV;
      const now = Date.now();
      // The removed versions' files, then their rows; housekeeping does any left over.
      try {
        for (let i = 0; i < 10 && (await deleteRemovedVersions(c.env)) > 0; i++);
      } catch (err) {
        console.error('Failed to delete page versions during account deletion:', err);
      }
      const done = new Set<string>();
      for (const row of releasedPages) {
        done.add(row.id);
        await refreshCache(kv, row, now);
      }

      // Pages from before D1 `pages` that have no row yet are found the old
      // way: page_claims (released in the batch above) and the KV owner
      // index. Each gets its row, is released there, and its KV record
      // follows.
      const releaseLegacy = async (pageId: string) => {
        if (done.has(pageId)) return;
        done.add(pageId);
        try {
          const raw = await kv.get(kvKeys.page(pageId));
          const row = await resolvePage(c.env.DB, pageId, raw === null ? null : parseMetadata(raw), now);
          if (row === null) return;
          if (row.ownerId === userId) await releaseOwnerPage(c.env.DB, pageId, userId, now);
          await refreshCache(kv, { ...row, ownerId: row.ownerId === userId ? null : row.ownerId }, now);
        } catch (err) {
          console.error('Failed to release a page during account deletion:', { pageId, err });
        }
      };
      for (const pageId of claimIds) await releaseLegacy(pageId);

      for (const prefix of [kvKeys.pagesByOwnerPrefix(userId), kvKeys.pagesByOwnerProjectOwnerPrefix(userId)]) {
        let cursor: string | undefined = undefined;
        while (true) {
          let list: KVNamespaceListResult<unknown, string>;
          try {
            list = await kv.list({ prefix, limit: 50, ...(cursor ? { cursor } : {}) });
          } catch (err) {
            console.error('Failed to list an owner index during account deletion sweep:', err);
            break;
          }
          for (const entry of list.keys) {
            const pageId = entry.name.split(':').pop();
            if (pageId !== undefined && prefix === kvKeys.pagesByOwnerPrefix(userId)) await releaseLegacy(pageId);
            try {
              await kv.delete(entry.name);
            } catch (err) {
              console.error('Failed to delete an owner index entry during deletion sweep:', { key: entry.name, err });
            }
          }
          if (list.list_complete) break;
          cursor = list.cursor ?? undefined;
        }
      }

      // Finally, drop the project manifest (also retired).
      try {
        await kv.delete(kvKeys.projectsByOwner(userId));
      } catch (err) {
        console.error('Failed to delete project manifest during deletion sweep:', err);
      }
    })(),
  );

  return response;
});

/**
 * Internal helper: claim a single page for a user.
 * Returns a Hono Response. Both claim and claim-batch call this.
 *
 * The page's D1 row decides who owns it and which token works
 * (lib/claim-decision.ts, lib/pages-store.ts). The KV record is updated
 * after it, best-effort.
 *
 * Keeping a page published without an account clears the 30-day expiry
 * that rule gave it (lib/free-limits.ts claimClearsExpiry), unless a Free
 * account already has its pages that never expire: then it keeps an
 * expiry and the answer says why (`expiry: "kept"`, `note`). Such a page
 * can even be claimed in the 30 days after it expired, and comes back.
 * An expiry its publisher chose shorter stays as it was.
 */
async function claimPage(
  env: { PAGES_KV: KVNamespace; PAGES_BUCKET: R2Bucket; DB: D1Database; BILLING_ENABLED?: string },
  userId: number,
  pageId: string,
  updateToken: string,
): Promise<Response> {
  const denied = () => Response.json({ error: 'claim failed' }, { status: 403 });

  let page: LoadedPage | null;
  const startedAt = Date.now();
  try {
    page = await loadPage(env, pageId);
    if (page === null) {
      // Expired, but still restorable: a 30-day page whose files are kept.
      const gone = await getPageRow(env.DB, pageId);
      // Never a page whose owner deleted their account (released), or one taken down.
      if (
        gone !== null && restorable(gone, startedAt) && claimClearsExpiry(gone) &&
        !(await wasReleased(env.DB, pageId)) && (await env.PAGES_KV.get(`takedown:${pageId}`)) === null &&
        (await env.PAGES_BUCKET.head(`pages/${pageId}/index.html`)) !== null
      ) {
        page = { row: gone, kv: null };
      }
    }
  } catch (err) {
    console.error('pages lookup failed during claim', { pageId, err });
    return Response.json({ error: 'Could not claim this page. Please try again.' }, { status: 503 });
  }
  if (page === null) return denied();
  const { row } = page;

  // The row as a claim record; a deleted or vanished row matches nothing.
  const currentClaim = async (): Promise<ClaimRecord> => {
    const r = await getPageRow(env.DB, pageId);
    if (r === null || r.deletedAt !== null) {
      return { ownerId: r?.ownerId ?? null, tokenHash: DELETED_TOKEN_HASH, prevTokenHash: DELETED_TOKEN_HASH, claimedAt: 0 };
    }
    return { ownerId: r.ownerId, tokenHash: r.tokenHash, prevTokenHash: r.prevTokenHash ?? DELETED_TOKEN_HASH, claimedAt: r.claimedAt ?? 0 };
  };

  const outcome = await runClaim(
    { kvOwnerId: row.ownerId, kvTokenHash: row.tokenHash, userId, now: Date.now() },
    {
      getClaim: currentClaim,
      upsertClaim: (record, checkedHash) => claimPageRow(env.DB, pageId, record, checkedHash),
      replaceClaimToken: (hash) => replacePageToken(env.DB, pageId, userId, hash, Date.now()),
      newToken: generateToken,
      hash: hashToken,
      matches: (hash) => verifyToken(updateToken, hash),
      // D1 already holds the claim, so failures here can't revive the old token.
      mirrorToKv: async () => {
        try {
          const claimed = await getPageRow(env.DB, pageId);
          if (claimed === null) return;
          await refreshCache(env.PAGES_KV, claimed);
        } catch (err) {
          console.error('cache refresh failed during claim', { pageId, userId, err });
        }
      },
    },
  );

  if (!outcome.ok) return denied();

  // The 30-day expiry goes (or, past the Free plan's pages that never
  // expire, stays: a page that had already expired gets 30 days again).
  let kept: { expiry: 'cleared' | 'kept'; note?: string } | null = null;
  let after: PageRow = row;
  if (claimClearsExpiry(row)) {
    try {
      const now = Date.now();
      const ent = await getEntitlements(env, userId);
      const cap = billingEnabled(env) ? ent.livePages : null;
      // Clearing the expiry is held under the cap inside the write: claims at the same moment can't all pass.
      let updated = await setClaimedExpiry(env.DB, pageId, userId, null, now, cap === null ? null : { ownerId: userId, livePages: cap, protectedPages: null });
      let full = false;
      if (updated === null && cap !== null) {
        // At the cap: it keeps an expiry (a page that had already expired gets 30 days again).
        full = true;
        updated = await setClaimedExpiry(env.DB, pageId, userId, row.expiresAt !== null && row.expiresAt > now ? row.expiresAt : now + ANON_MAX_MS, now);
      }
      if (updated !== null) {
        after = updated;
        await refreshCache(env.PAGES_KV, updated, now);
        kept = full ? { expiry: 'kept', note: livePagesMessage(cap!) } : { expiry: 'cleared' };
      }
    } catch (err) {
      // The claim stands; the page keeps its expiry and can be made permanent later.
      console.error('expiry clear failed after claim', { pageId, userId, err: String(err) });
    }
  }
  return Response.json({
    ok: true,
    page: {
      id: row.id,
      title: row.title,
      createdAt: new Date(row.createdAt).toISOString(),
      expiresAt: after.expiresAt === null ? null : new Date(after.expiresAt).toISOString(),
    },
    ...(kept !== null ? kept : {}),
    ...(outcome.token !== null ? { update_token: outcome.token } : {}),
  });
}

export { me };
