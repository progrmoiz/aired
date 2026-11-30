import type { User } from '@aired/core'
import { createStore } from './store-factory.js'
import { DEFAULT_API_URL } from '../lib/constants.js'

/** `apiOrigin`: the server the session was made on (`aired login`). Sessions from before it was kept are aired.sh's. */
type SessionRecord = { jwt: string; user: User; savedAt: string; apiOrigin?: string }

/** A URL's origin, or null when it isn't one. */
export function originOf(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

/** The server a stored session belongs to. */
export function sessionOrigin(record: { apiOrigin?: string }): string | null {
  return typeof record.apiOrigin === 'string' ? record.apiOrigin : originOf(DEFAULT_API_URL)
}

/**
 * Whether a session may be sent to `baseUrl`: only to the origin it was made
 * on, so a mistyped or hostile --api-url / AIRED_API_URL never receives the
 * session token. `force` (--force-session) sends it anyway, for local dev.
 */
export function sessionUsableFor(record: { apiOrigin?: string }, baseUrl: string, force = false): boolean {
  if (force) return true
  const target = originOf(baseUrl)
  return target !== null && target === sessionOrigin(record)
}

// The command's server, set once before it runs (index.ts). Unset (tests, or
// code that never calls it) checks against the default server.
let target: { baseUrl: string; force: boolean; quiet: boolean } | null = null
let warned = false

export function useSessionFor(baseUrl: string, opts: { force?: boolean; quiet?: boolean } = {}): void {
  target = { baseUrl, force: opts.force === true, quiet: opts.quiet === true }
  warned = false
}

function getConf() {
  return createStore<{ session?: SessionRecord }>('session')
}

export function getSession(): SessionRecord | null {
  try {
    const conf = getConf()
    const record = conf.get('session')
    if (!record) return null
    // Decode JWT exp; if past, clear and return null
    const segments = record.jwt.split('.')
    if (segments.length !== 3) { clearSession(); return null }
    const payload = JSON.parse(Buffer.from(segments[1]!, 'base64url').toString('utf-8')) as Record<string, unknown>
    if (typeof payload['exp'] === 'number' && payload['exp'] * 1000 < Date.now()) {
      clearSession()
      return null
    }
    const baseUrl = target?.baseUrl ?? DEFAULT_API_URL
    if (!sessionUsableFor(record, baseUrl, target?.force)) {
      // Withheld, not deleted: the session still works against its own server.
      if (!warned && target?.quiet !== true) {
        warned = true
        process.stderr.write(
          `Not sending your aired session to ${originOf(baseUrl) ?? baseUrl}: you signed in on ${sessionOrigin(record)}. ` +
            `Run \`aired login\` there, or pass --force-session to send it anyway.\n`,
        )
      }
      return null
    }
    return record
  } catch {
    return null // never throw
  }
}

/** Save a session with the server it was made on (only ever sent back there). */
export function saveSession(jwt: string, user: User, baseUrl: string): void {
  const conf = getConf()
  const apiOrigin = originOf(baseUrl)
  conf.set('session', { jwt, user, savedAt: new Date().toISOString(), ...(apiOrigin !== null ? { apiOrigin } : {}) })
}

/** The origin of the stored session, whichever server the command is for; null when signed out. */
export function storedSessionOrigin(): string | null {
  try {
    const record = getConf().get('session')
    return record ? sessionOrigin(record) : null
  } catch {
    return null
  }
}

export function clearSession(): void {
  const conf = getConf()
  conf.delete('session')
}

export function getSessionPath(): string {
  return getConf().path
}
