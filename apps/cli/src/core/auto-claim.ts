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

export type AutoClaimDeps = {
  listTokens: () => Array<{ id: string; token: string }>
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
  let tokens: Array<{ id: string; token: string }>
  try {
    tokens = deps.listTokens().filter((t) => typeof t.token === 'string' && t.token.startsWith('at_'))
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
    // already owned come back without one and aren't counted.
    for (const [id, token] of Object.entries(result.tokens ?? {})) {
      if (typeof token !== 'string') continue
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
