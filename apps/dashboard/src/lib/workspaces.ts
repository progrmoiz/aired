// Team workspaces in the dashboard (the worker's routes/workspaces.ts): which
// one you're working in, kept in this browser and sent as X-Aired-Workspace
// with every API call (lib/api.ts), and the calls the Team view and the
// Share dialog make. Personal is the default and sends nothing.
import { getJson, mutate, readJson } from '@/lib/api'

export type Role = 'owner' | 'admin' | 'member' | 'viewer'
export type Level = 'view' | 'comment' | 'edit' | 'full'
export type Workspace = { id: string; kind: 'personal' | 'team'; slug: string; name: string; role: Role; plan: string | null }
export type WorkspaceDetail = Workspace & {
  primary_owner: number
  seats: { editors: number; limit: number; viewers: number }
  price?: { monthly_cents: number; yearly_monthly_cents: number }
  permissions: string[]
}
export type Member = { user_id: number; role: Role; name: string | null; email: string | null; login: string | null; joined_at: string; primary_owner: boolean }
export type Invite = { id: string; kind: 'email' | 'link'; email: string | null; role: Role; expires_at: string }
export type Group = { id: number; name: string; members: number[] }
export type Share = { to: string; type: 'workspace' | 'group' | 'user' | 'guest'; label: string; level: Level; email?: string | null; members?: number; expires_at: string | null }
export type Shares = {
  page: { id: string; title: string | null; workspace: string; workspace_name: string | null }
  your_level: Level
  general_access: 'restricted' | 'pin' | 'link'
  shares: Share[]
}

const KEY = 'aired.workspace'
export const WORKSPACE_HEADER = 'X-Aired-Workspace'

/** The team you're working in (its id), or null for your personal workspace. */
export function currentWorkspace(): string | null {
  try {
    const v = localStorage.getItem(KEY)
    return v && v !== 'personal' ? v : null
  } catch {
    return null
  }
}

export function setCurrentWorkspace(id: string | null): void {
  try {
    if (id === null || id === 'personal') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, id)
  } catch { /* private mode: personal only */ }
}

export const ROLE_NAMES: Record<Role, string> = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' }
export const LEVEL_NAMES: Record<Level, string> = { view: 'Can view', comment: 'Can comment', edit: 'Can edit', full: 'Full access' }

async function ok<T>(res: Response, fallback: string): Promise<T> {
  const data = await readJson(res)
  if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : fallback)
  return data as T
}

export const listWorkspaces = () => getJson<{ workspaces: Workspace[]; team_enabled: boolean }>('/api/workspaces')
export const getWorkspace = (ws: string) => getJson<WorkspaceDetail>(`/api/workspaces/${encodeURIComponent(ws)}`)
export const createWorkspace = async (name: string) => ok<Workspace>(await mutate('POST', '/api/workspaces', { name }), 'Could not create the workspace.')
export const listMembers = (ws: string) => getJson<{ members: Member[] }>(`/api/workspaces/${encodeURIComponent(ws)}/members`)
export const listInvites = (ws: string) => getJson<{ invites: Invite[] }>(`/api/workspaces/${encodeURIComponent(ws)}/invites`)
export const listGroups = (ws: string) => getJson<{ groups: Group[] }>(`/api/workspaces/${encodeURIComponent(ws)}/groups`)
export const changeRole = async (ws: string, userId: number, role: Role) => ok(await mutate('PATCH', `/api/workspaces/${encodeURIComponent(ws)}/members/${userId}`, { role }), 'Could not change the role.')
export const removeMember = async (ws: string, userId: number) => ok(await mutate('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/members/${userId}`), 'Could not remove them.')
export const leaveWorkspace = async (ws: string) => ok(await mutate('POST', `/api/workspaces/${encodeURIComponent(ws)}/leave`, {}), 'Could not leave.')
export const invite = async (ws: string, body: { email?: string; role: Role }) =>
  ok<{ id: string; kind: 'email' | 'link'; url?: string; email?: string }>(await mutate('POST', `/api/workspaces/${encodeURIComponent(ws)}/invites`, body), 'Could not invite.')
export const revokeInvite = async (ws: string, id: string) => ok(await mutate('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/invites/${encodeURIComponent(id)}`), 'Could not revoke it.')
export const createGroup = async (ws: string, name: string) => ok<Group>(await mutate('POST', `/api/workspaces/${encodeURIComponent(ws)}/groups`, { name }), 'Could not make the group.')
export const deleteGroup = async (ws: string, id: number) => ok(await mutate('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/groups/${id}`), 'Could not delete the group.')
export const addToGroup = async (ws: string, id: number, userId: number) => ok(await mutate('POST', `/api/workspaces/${encodeURIComponent(ws)}/groups/${id}/members`, { user_id: userId }), 'Could not add them.')
export const removeFromGroup = async (ws: string, id: number, userId: number) => ok(await mutate('DELETE', `/api/workspaces/${encodeURIComponent(ws)}/groups/${id}/members/${userId}`), 'Could not remove them.')
export const lookupInvite = async (token: string) => ok<{ workspace: string; role: Role; kind: string; email: string | null }>(await mutate('POST', '/api/workspaces/invites/lookup', { token }), 'This invite has been used, revoked or has expired.')
export const acceptInvite = async (token: string) => ok<{ ok: true; workspace?: Workspace }>(await mutate('POST', '/api/workspaces/invites/accept', { token }), 'Could not join.')
export const getShares = (id: string) => getJson<Shares>(`/api/pages/${encodeURIComponent(id)}/shares`)
export const share = async (id: string, to: string, level: Level) => ok(await mutate('POST', `/api/pages/${encodeURIComponent(id)}/shares`, { to, level }), 'Could not share.')
export const unshare = async (id: string, to: string) => ok(await mutate('DELETE', `/api/pages/${encodeURIComponent(id)}/shares`, { to }), 'Could not remove access.')
export const setGeneralAccess = async (id: string, access: 'restricted' | 'link') => ok(await mutate('PUT', `/api/pages/${encodeURIComponent(id)}/general-access`, { access }), 'Could not change who can open it.')

/** The display name of a person in lists. */
export const personName = (m: { name: string | null; email: string | null; login?: string | null }) => m.name || m.email || (m.login ? '@' + m.login : 'Someone')

/** An invite token handed over in the link (#join=…), kept through signing in. */
const JOIN_KEY = 'aired.join'
export function takeJoinToken(): string | null {
  try {
    const m = /^#join=(at_[A-Za-z0-9_-]{20,})$/.exec(window.location.hash)
    if (m) {
      sessionStorage.setItem(JOIN_KEY, m[1]!)
      window.history.replaceState(null, '', window.location.pathname + window.location.search + '#pages')
    }
    return sessionStorage.getItem(JOIN_KEY)
  } catch {
    return null
  }
}
export function clearJoinToken(): void {
  try { sessionStorage.removeItem(JOIN_KEY) } catch { /* ignore */ }
}
