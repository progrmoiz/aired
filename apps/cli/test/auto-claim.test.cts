import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claimStoredPages, type AutoClaimDeps } from '../src/core/auto-claim.ts'

function deps(stored: Record<string, string>, answer: (items: Array<{ id: string; update_token: string }>) => Promise<{ claimed: string[]; failed: Array<{ id: string; reason: string }>; tokens?: Record<string, string> }>) {
  const sent: Array<Array<{ id: string; update_token: string }>> = []
  const d: AutoClaimDeps = {
    listTokens: () => Object.entries(stored).map(([id, token]) => ({ id, token })),
    replaceToken: (id, token) => { stored[id] = token },
    claimBatch: async (items) => { sent.push(items); return answer(items) },
  }
  return { d, sent, stored }
}

test('after login, the pages stored on this computer are claimed and their new tokens kept', async () => {
  const { d, sent, stored } = deps({ a1: 'at_old1', b2: 'at_old2', c3: 'at_owned' }, async () => ({
    claimed: ['a1', 'b2', 'c3'],
    failed: [],
    tokens: { a1: 'at_new1', b2: 'at_new2' }, // c3 was already the account's: no new token
  }))
  assert.deepEqual(await claimStoredPages(d), { added: 2, incomplete: false })
  assert.deepEqual(sent, [[{ id: 'a1', update_token: 'at_old1' }, { id: 'b2', update_token: 'at_old2' }, { id: 'c3', update_token: 'at_owned' }]])
  assert.deepEqual(stored, { a1: 'at_new1', b2: 'at_new2', c3: 'at_owned' })
})

test('only tokens held here are sent, in chunks of 100', async () => {
  const stored: Record<string, string> = { junk: 'not-a-token' }
  for (let i = 0; i < 150; i++) stored[`p${i}`] = `at_${i}`
  const { d, sent } = deps(stored, async (items) => ({ claimed: [], failed: items.map((i) => ({ id: i.id, reason: 'claim failed' })), tokens: {} }))
  assert.deepEqual(await claimStoredPages(d), { added: 0, incomplete: false })
  assert.deepEqual(sent.map((s) => s.length), [100, 50])
  assert.ok(!sent.flat().some((i) => i.id === 'junk'))
})

test('nothing stored: no request; a failed request never throws and says pages may be waiting', async () => {
  const empty = deps({}, async () => { throw new Error('should not be called') })
  assert.deepEqual(await claimStoredPages(empty.d), { added: 0, incomplete: false })
  assert.equal(empty.sent.length, 0)
  const down = deps({ a1: 'at_1' }, async () => { throw new Error('HTTP 429') })
  assert.deepEqual(await claimStoredPages(down.d), { added: 0, incomplete: true })
})
