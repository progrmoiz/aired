/**
 * After `aired login`: pages published from this computer before signing
 * in move into the account, without a separate `aired claim --all`. Only
 * pages whose update token is stored here can be claimed (the server checks
 * each token), and claiming hands back new tokens, stored at once so the
 * old ones (which travelled in output and claim links) stop working.
 *
 * Never throws: signing in has already worked, so a failure here only
 * means the pages stay as they were, and `aired claim --all` can retry.
 */

import type { ClaimBatchResult } from './client.js'

type StoredToken = { id: string; token: string; url?: string | null }

/**
 * The stored pages that belong to this server: an update token only ever
 * goes back to the origin its page was published on, so a mistyped or
 * hostile --api-url / AIRED_API_URL can't collect the tokens for pages on
 * aired.sh. Records without a parseable page URL are left out.
 */
export function tokensForServer<T extends StoredToken>(tokens: T[], baseUrl: string): T[] {
  let origin: string
  try {
    origin = new URL(baseUrl).origin
  } catch {
    return []
  }
  return tokens.filter((t) => {
    if (typeof t.token !== 'string' || !t.token.startsWith('at_') || typeof t.url !== 'string') return false
    try {
      return new URL(t.url).origin === origin
    } catch {
      return false
    }
  })
}

/**
 * The stored token for one page, if it may go to this server: the same rule
 * as tokensForServer, for `aired claim <id>`. Never the token on a refusal.
 */
export function tokenForServer(
  id: string,
  record: { token?: unknown; url?: string | null } | null,
  baseUrl: string,
): { ok: true; token: string } | { ok: false; reason: 'missing' } | { ok: false; reason: 'other_server'; pageOrigin: string | null } {
  if (record === null || typeof record.token !== 'string') return { ok: false, reason: 'missing' }
  const [match] = tokensForServer([{ id, token: record.token, url: record.url ?? null }], baseUrl)
  if (match !== undefined) return { ok: true, token: match.token }
  let pageOrigin: string | null = null
  try {
    pageOrigin = typeof record.url === 'string' ? new URL(record.url).origin : null
  } catch {
    pageOrigin = null
  }
  return { ok: false, reason: 'other_server', pageOrigin }
}

export type AutoClaimDeps = {
  /** The server the CLI signed in to. Only its pages are claimed. */
  baseUrl: string
  listTokens: () => StoredToken[]
  replaceToken: (id: string, token: string) => void
  claimBatch: (items: Array<{ id: string; update_token: string }>) => Promise<ClaimBatchResult>
}

export type AutoClaimResult = {
  /** Pages that moved into the account just now. */
  added: number
  /** True when a request failed, so some pages may still be waiting. */
  incomplete: boolean
}

const CHUNK = 100

export async function claimStoredPages(deps: AutoClaimDeps): Promise<AutoClaimResult> {
  let tokens: StoredToken[]
  try {
    tokens = tokensForServer(deps.listTokens(), deps.baseUrl)
  } catch {
    return { added: 0, incomplete: true }
  }
  let added = 0
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const chunk = tokens.slice(i, i + CHUNK)
    let result: ClaimBatchResult
    try {
      result = await deps.claimBatch(chunk.map((t) => ({ id: t.id, update_token: t.token })))
    } catch {
      return { added, incomplete: true }
    }
    // A new token means the page just became the account's; pages it
    // already owned come back without one and aren't counted. Only ids this
    // request sent are taken from the answer.
    const sent = new Set(chunk.map((t) => t.id))
    for (const [id, token] of Object.entries(result.tokens ?? {})) {
      if (!sent.has(id) || typeof token !== 'string' || !token.startsWith('at_')) continue
      try {
        deps.replaceToken(id, token)
        added++
      } catch {
        // The store couldn't be written: the old token is retired, so say so.
        return { added, incomplete: true }
      }
    }
  }
  return { added, incomplete: false }
}
