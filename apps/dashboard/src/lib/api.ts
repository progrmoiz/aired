// The dashboard's view of the aired API. Same endpoints and headers the old
// vanilla dashboard used; nothing here is new on the server.

export type User = {
  id: number
  login: string
  email: string | null
  name: string | null
  createdAt: string | null
  plan: string
  /** Paid accounts: whether they keep the aired badge on their pages. Left out on Free. */
  showBadge?: boolean
  /** The first-run question's answer: null when never asked; left out when the server couldn't read it. */
  onboarding?: { choice: OnboardingChoice; at: number } | null
}

export type OnboardingChoice = 'chat' | 'agent' | 'paste' | 'skip'

export type Page = {
  id: string
  title: string | null
  size: number
  readCount: number
  reads: number | null
  permanent: boolean
  createdAt: string
  expiresAt: string | null
  hasPin: boolean
  /** Who can open it. Older servers leave it out: then hasPin decides. */
  access?: 'public' | 'pin' | 'people'
  project: string | null
  /** The dashboard tile's version and blurred placeholder, once the page has been drawn. */
  tile?: TileInfo | null
  /** Stored responses (aired.collect). Older servers leave it out. */
  responses?: number
  /** When its content or settings last changed. */
  updatedAt?: string
  /** page, doc (Markdown) or deck, from its live version. Older servers leave it out. */
  kind?: 'page' | 'doc' | 'deck'
  /** Whether its HTML uses aired.collect or aired.data; null when not recorded yet. */
  hasForm?: boolean | null
  /** When you pinned it to the top of the dashboard, or null. */
  pinnedAt?: string | null
  /** Which list it came from: a project name or UNSORTED. Set by loadAllPages. */
  group: string
}

/** A page's stored screenshot: `v` keys the image URL (it changes on update), `lqip` is a tiny blurred JPEG data URI. */
export type TileInfo = { v: string; lqip: string }

export type BillingStatus = {
  enabled: boolean
  plan?: string | null
  status?: string | null
  renewsAt?: string | null
  cancelAtPeriodEnd?: boolean
  /** Founding Pro (worker lib/founding.ts): null unless the offer is on with places left. */
  founding?: FoundingOffer | null
}

export type FoundingOffer = { price: number; renews: number; cap: number; left: number; endsAt: string; eligible: boolean }

export type ApiKey = { id: string; name: string; prefix: string; createdAt: number | null; lastUsedAt: number | null }

export const UNSORTED = '__unsorted__'
export const PAGE_CAP = 1000
export const SIGN_IN = '/auth/login?return=/dashboard'

/** POSTs and DELETEs carry the CSRF header the Worker requires. */
/** The team you're working in (lib/workspaces.ts), as the header every call carries. Personal sends nothing. */
export function workspaceHeader(): Record<string, string> {
  try {
    const ws = localStorage.getItem('aired.workspace')
    return ws && ws !== 'personal' ? { 'X-Aired-Workspace': ws } : {}
  } catch {
    return {}
  }
}

export function mutate(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { 'X-Aired-Request': '1', ...workspaceHeader() }
  const init: RequestInit = { method, headers, credentials: 'same-origin' }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return fetch(path, init)
}

export async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', headers: workspaceHeader() })
  if (!res.ok) throw Object.assign(new Error('Request failed: ' + res.status), { status: res.status })
  return res.json() as Promise<T>
}

/**
 * An API error body, flat: the API answers `{ error: { code, message, ...extra } }`
 * (older servers sent `{ error: "<message>", code }`); views read `error` as the
 * message, `code`, and extras such as `limit` at the top level.
 */
export function flatError(data: Record<string, unknown>): Record<string, unknown> {
  const e = data.error
  if (!e || typeof e !== 'object' || Array.isArray(e)) return data
  const { message, ...rest } = e as Record<string, unknown>
  return { ...rest, error: message }
}

/** A response's JSON object, {} when there is none. Error bodies come back flat (flatError). */
export async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const data = await res.json()
    if (!data || typeof data !== 'object') return {}
    return res.ok ? data : flatError(data)
  } catch {
    return {}
  }
}

/** Every page in every project, following cursors, newest first, capped at PAGE_CAP. */
export async function loadAllPages(): Promise<{ pages: Page[]; projects: string[]; truncated: boolean }> {
  const { projects = [] } = await getJson<{ projects: { name: string; count: number }[] }>('/api/me/projects')
  const names = projects.map((p) => p.name)
  let truncated = false
  // A project made before it has pages has nothing to fetch.
  const filled = projects.filter((p) => p.count > 0).map((p) => p.name)
  const groups = await Promise.all(
    [...filled, UNSORTED].map(async (key) => {
      const rows: Page[] = []
      let cursor: string | null = null
      for (let depth = 0; depth < 60; depth++) {
        const q: string = '/api/me/pages?project=' + encodeURIComponent(key) + '&limit=50' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
        const data: { pages?: Page[]; cursor?: string | null } = await getJson(q)
        for (const p of data.pages ?? []) rows.push({ ...p, group: key })
        cursor = data.cursor ?? null
        if (!cursor || rows.length >= PAGE_CAP) break
      }
      if (cursor) truncated = true
      return rows
    }),
  )
  const seen = new Set<string>()
  const pages: Page[] = []
  for (const p of groups.flat()) {
    if (seen.has(p.id)) continue
    seen.add(p.id)
    pages.push(p)
  }
  pages.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
  if (pages.length > PAGE_CAP) truncated = true
  return { pages: pages.slice(0, PAGE_CAP), projects: names, truncated }
}

/** A page someone else shared with you by name (GET /api/me/shared). */
export type SharedPage = {
  id: string
  url: string
  title: string | null
  kind: 'page' | 'doc' | 'deck'
  /** Their name or login (never their email), or "Someone". */
  owner: { name: string }
  sharedAt: string
  /** When you last opened it. */
  openedAt: string
  updatedAt: string
}

export async function loadShared(): Promise<SharedPage[]> {
  const { pages = [] } = await getJson<{ pages?: SharedPage[] }>('/api/me/shared')
  return pages
}

/** Who shared it: their name or login, as the server gives it. */
export const ownerName = (p: SharedPage) => p.owner?.name || 'Someone'

/** A failed library call's message, for a toast. */
export async function failure(res: Response, fallback: string): Promise<{ message: string; upgradeUrl: string | null }> {
  const data = await readJson(res)
  const upgradeUrl = typeof data.upgrade_url === 'string' && isNavigableUrl(data.upgrade_url) ? data.upgrade_url : null
  if (res.status === 402) return { message: 'This page is too big to copy on the Free plan.', upgradeUrl }
  if (res.status === 429) return { message: 'You’ve published a lot in the last hour. Try again a little later.', upgradeUrl: null }
  return { message: typeof data.error === 'string' && data.error ? data.error : fallback, upgradeUrl }
}

/** Sign-out and account deletion may hand back an AuthKit logout URL. */
export function afterSignOut(data: Record<string, unknown>) {
  // Sign out everywhere / account deletion: WorkOS couldn't be reached to end its other sessions.
  if (typeof data.warning === 'string' && data.warning) window.alert(data.warning)
  const next = typeof data.redirect === 'string' && /^https:\/\/api\.workos\.com\//.test(data.redirect) ? data.redirect : '/'
  window.location.href = next
}

/** Sign out of this browser, then follow the logout redirect (or go home). */
export async function signOut(): Promise<void> {
  try {
    const res = await fetch('/auth/logout', { method: 'POST', headers: { 'X-Aired-Request': '1' }, credentials: 'same-origin' })
    afterSignOut(await readJson(res))
  } catch {
    window.location.href = '/'
  }
}

/** The person's initial for their avatar. */
export const initialOf = (user: User | null) => ((user?.name || user?.login || '').trim().charAt(0) || '·').toUpperCase()

export function isNavigableUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.left = '-9999px'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch { /* nothing else to try */ }
    ta.remove()
  }
}
