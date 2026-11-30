import { createStore } from '../core/store-factory.js'

/**
 * The workspace the CLI acts in (`aired workspace use`), sent to the server
 * as X-Aired-Workspace on every call made with your session. AIRED_WORKSPACE
 * overrides it (and is sent with an API key too); without either, commands
 * act in your personal workspace. An API key acts in its own workspace, so
 * the stored choice isn't sent with one: the server would refuse a mismatch.
 */

export const WORKSPACE_HEADER = 'X-Aired-Workspace'

type Stored = { workspace?: { id: string; name: string } }

function store() {
  return createStore<Stored>('workspace')
}

/** The stored choice, or null for personal. */
export function storedWorkspace(): { id: string; name: string } | null {
  try {
    const w = store().get('workspace')
    return w && typeof w.id === 'string' && w.id !== 'personal' ? w : null
  } catch {
    return null
  }
}

export function saveWorkspace(w: { id: string; name: string } | null): void {
  const s = store()
  if (w === null || w.id === 'personal') s.delete('workspace')
  else s.set('workspace', w)
}

/** What to send in X-Aired-Workspace, if anything. */
export function workspaceHeaderValue(usingApiKey: boolean): string | null {
  const env = process.env['AIRED_WORKSPACE']?.trim()
  if (env !== undefined && env !== '') return env
  if (usingApiKey) return null
  return storedWorkspace()?.id ?? null
}

/** `aired workspace invite` arguments: an email (or --link) and a role. */
export function inviteArgs(email: string | undefined, opts: { role?: string; link?: boolean }): { ok: true; email: string | null; role: string } | { ok: false; error: string } {
  const role = (opts.role ?? 'member').toLowerCase()
  if (!['admin', 'member', 'viewer'].includes(role)) return { ok: false, error: '--role must be admin, member or viewer.' }
  if (opts.link === true) {
    if (email !== undefined) return { ok: false, error: 'Give an email or --link, not both.' }
    return { ok: true, email: null, role }
  }
  if (email === undefined || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) return { ok: false, error: "Give the person's email, or --link for a one-use invite link." }
  return { ok: true, email: email.trim().toLowerCase(), role }
}
