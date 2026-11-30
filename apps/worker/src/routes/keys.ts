import { Hono } from 'hono';
import type { AppBindings } from '../types.js';
import { apiKeyDisplayPrefix, generateApiKey, generateId, hashToHex } from '@aired/core';
import { requireWebSession } from '../middleware/auth.js';
import { requireCsrfHeader } from '../middleware/csrf.js';
import { insertKey, listKeys, MAX_ACTIVE_KEYS, normalizeKeyName, revokeKey } from '../lib/api-keys.js';
import { actingWorkspace } from '../lib/workspace-access.ts';
import { can } from '../lib/workspace-roles.ts';

/**
 * /api/me/keys: create, list and revoke API keys. A signed-in session only:
 * only the website's session can mint or revoke keys (requireWebSession), not
 * a key, a CLI token or a connected app.
 */
const keys = new Hono<AppBindings>();
keys.use('*', requireWebSession);
// Responses can carry a new key: never store them anywhere.
keys.use('*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

const unavailable = 'Could not reach the key store. Please try again.';

// GET /api/me/keys — active keys, newest first. Never the key itself.
// In a team workspace (X-Aired-Workspace), the keys scoped to that team.
keys.get('/', async (c) => {
  try {
    const acting = await actingWorkspace(c);
    if (acting instanceof Response) return acting;
    const ws = acting.kind === 'team' ? acting.workspace.id : null;
    return c.json({ keys: await listKeys(c.env.DB, c.get('user')!.id, ws), max: MAX_ACTIVE_KEYS, workspace: ws === null ? 'personal' : `ws_${ws}` });
  } catch (err) {
    console.error('API key list failed', err);
    return c.json({ error: unavailable }, 503);
  }
});

// POST /api/me/keys {name} — returns the key once.
keys.post('/', requireCsrfHeader, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const name = normalizeKeyName((body as { name?: unknown } | null)?.name);
  if (name === null) return c.json({ error: 'Give the key a name of 1 to 60 characters.' }, 400);

  // A key made in a team workspace acts only there (lib/workspace-access.ts).
  // Editors only: a Viewer can't publish, so has no use for a team key.
  let acting: Awaited<ReturnType<typeof actingWorkspace>>;
  try {
    acting = await actingWorkspace(c);
  } catch (err) {
    console.error('workspace lookup failed', err);
    return c.json({ error: unavailable }, 503);
  }
  if (acting instanceof Response) return acting;
  if (acting.kind === 'team' && !can(acting.role, 'pages.create')) {
    return c.json({ error: `Viewers can't make API keys in ${acting.workspace.name}.`, code: 'role_forbidden' }, 403);
  }
  const key = generateApiKey();
  const row = {
    workspaceId: acting.kind === 'team' ? acting.workspace.id : null,
    id: `key_${generateId(16)}`,
    userId: c.get('user')!.id,
    name,
    prefix: apiKeyDisplayPrefix(key),
    keyHash: await hashToHex(key),
    createdAt: Date.now(),
  };
  let stored: boolean;
  try {
    stored = await insertKey(c.env.DB, row);
  } catch (err) {
    console.error('API key create failed', err);
    return c.json({ error: unavailable }, 503);
  }
  if (!stored) {
    return c.json({ error: `You can have up to ${MAX_ACTIVE_KEYS} keys. Revoke one first.`, code: 'key_limit' }, 409);
  }
  return c.json({ id: row.id, name, prefix: row.prefix, createdAt: row.createdAt, key, workspace: row.workspaceId === null ? 'personal' : `ws_${row.workspaceId}` }, 201);
});

// DELETE /api/me/keys/:id — revoke. Takes effect on the next request.
keys.delete('/:id', requireCsrfHeader, async (c) => {
  try {
    const ok = await revokeKey(c.env.DB, c.get('user')!.id, c.req.param('id') ?? '', Date.now());
    return ok ? c.json({ ok: true }) : c.json({ error: 'No such key' }, 404);
  } catch (err) {
    console.error('API key revoke failed', err);
    return c.json({ error: unavailable }, 503);
  }
});

export { keys };
