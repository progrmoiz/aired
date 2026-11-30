import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimStoredPages, tokenForServer, tokensForServer, type AutoClaimDeps } from '../src/core/auto-claim.ts'

const BASE = 'https://aired.sh'
const url = (id: string, origin = BASE) => `${origin}/p/${id}`

type Answer = { claimed: string[]; failed: Array<{ id: string; reason: string }>; tokens?: Record<string, string> }

function deps(stored: Record<string, { token: string; url?: string }>, answer: (items: Array<{ id: string; update_token: string }>) => Promise<Answer>, baseUrl = BASE) {
  const sent: Array<Array<{ id: string; update_token: string }>> = []
  const d: AutoClaimDeps = {
    baseUrl,
    listTokens: () => Object.entries(stored).map(([id, r]) => ({ id, token: r.token, url: r.url })),
    replaceToken: (id, token) => { stored[id] = { ...stored[id]!, token } },
    claimBatch: async (items) => { sent.push(items); return answer(items) },
  }
  return { d, sent, stored }
}

test('after login, the pages stored on this computer are claimed and their new tokens kept', async () => {
  const { d, sent, stored } = deps({ a1: { token: 'at_old1', url: url('a1') }, b2: { token: 'at_old2', url: url('b2') }, c3: { token: 'at_owned', url: url('c3') } }, async () => ({
    claimed: ['a1', 'b2', 'c3'],
    failed: [],
    tokens: { a1: 'at_new1', b2: 'at_new2' }, // c3 was already the account's: no new token
  }))
  assert.deepEqual(await claimStoredPages(d), { added: 2, incomplete: false })
  assert.deepEqual(sent, [[{ id: 'a1', update_token: 'at_old1' }, { id: 'b2', update_token: 'at_old2' }, { id: 'c3', update_token: 'at_owned' }]])
  assert.deepEqual(Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, v.token])), { a1: 'at_new1', b2: 'at_new2', c3: 'at_owned' })
})

test('tokens only go to the server their page was published on', async () => {
  const stored = {
    prod: { token: 'at_prod', url: url('prod') },
    local: { token: 'at_local', url: url('local', 'http://localhost:8787') },
    nourl: { token: 'at_nourl' },
    badurl: { token: 'at_bad', url: 'not a url' },
  }
  // Signed in to some other server (a typo or a hostile AIRED_API_URL): aired.sh pages stay home.
  const evil = deps(stored, async () => ({ claimed: [], failed: [], tokens: {} }), 'https://evil.example')
  assert.deepEqual(await claimStoredPages(evil.d), { added: 0, incomplete: false })
  assert.equal(evil.sent.length, 0, 'nothing sent at all')
  const local = deps({ ...stored }, async () => ({ claimed: [], failed: [], tokens: {} }), 'http://localhost:8787')
  await claimStoredPages(local.d)
  assert.deepEqual(local.sent.flat().map((i) => i.id), ['local'])
  assert.deepEqual(tokensForServer(Object.entries(stored).map(([id, r]) => ({ id, ...r })), BASE).map((t) => t.id), ['prod'])
  assert.deepEqual(tokensForServer([{ id: 'x', token: 'at_x', url: url('x') }], 'not a url'), [])
})

test('only ids that were sent are taken from the answer', async () => {
  const { d, stored } = deps({ a1: { token: 'at_1', url: url('a1') }, other: { token: 'at_keep', url: url('other', 'http://localhost:8787') } }, async () => ({
    claimed: ['a1', 'other'],
    failed: [],
    tokens: { a1: 'at_new', other: 'at_hijack', ghost: 'at_ghost' },
  }))
  assert.deepEqual(await claimStoredPages(d), { added: 1, incomplete: false })
  assert.equal(stored.other.token, 'at_keep', 'a token the server wasn\'t asked about is never replaced')
  assert.ok(!('ghost' in stored))
})

test('only tokens held here are sent, in chunks of 100', async () => {
  const stored: Record<string, { token: string; url?: string }> = { junk: { token: 'not-a-token', url: url('junk') } }
  for (let i = 0; i < 150; i++) stored[`p${i}`] = { token: `at_${i}`, url: url(`p${i}`) }
  const { d, sent } = deps(stored, async (items) => ({ claimed: [], failed: items.map((i) => ({ id: i.id, reason: 'claim failed' })), tokens: {} }))
  assert.deepEqual(await claimStoredPages(d), { added: 0, incomplete: false })
  assert.deepEqual(sent.map((s) => s.length), [100, 50])
  assert.ok(!sent.flat().some((i) => i.id === 'junk'))
})

test('nothing stored: no request; a failed request never throws and says pages may be waiting', async () => {
  const empty = deps({}, async () => { throw new Error('should not be called') })
  assert.deepEqual(await claimStoredPages(empty.d), { added: 0, incomplete: false })
  assert.equal(empty.sent.length, 0)
  const down = deps({ a1: { token: 'at_1', url: url('a1') } }, async () => { throw new Error('HTTP 429') })
  assert.deepEqual(await claimStoredPages(down.d), { added: 0, incomplete: true })
})

test('aired claim --all uses the same rules', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'commands', 'claim.ts'), 'utf8')
  assert.match(src, /const tokens = tokensForServer\(listTokens\(\), baseUrl\)/)
  assert.match(src, /if \(sent\.has\(claimedId\) && typeof newToken === 'string' && newToken\.startsWith\('at_'\)\) replaceToken\(claimedId, newToken\)/)
})

test('aired claim <id>: the token only goes to the server its page was published on', () => {
  const rec = (token: string, u?: string | null) => ({ token, url: u ?? null })
  assert.deepEqual(tokenForServer('p1', rec('at_p1', url('p1')), BASE), { ok: true, token: 'at_p1' })
  // A hostile or mistyped --api-url / AIRED_API_URL gets nothing, and the answer never carries the token.
  const away = tokenForServer('p1', rec('at_p1', url('p1')), 'https://evil.example')
  assert.deepEqual(away, { ok: false, reason: 'other_server', pageOrigin: BASE })
  assert.ok(!JSON.stringify(away).includes('at_p1'))
  assert.deepEqual(tokenForServer('p1', rec('at_p1', url('p1')), 'https://aired.sh.evil.example'), { ok: false, reason: 'other_server', pageOrigin: BASE })
  assert.deepEqual(tokenForServer('p1', rec('at_p1', url('p1')), 'not a url'), { ok: false, reason: 'other_server', pageOrigin: BASE })
  // A local dev page goes to the local server only.
  assert.equal(tokenForServer('l', rec('at_l', url('l', 'http://localhost:8787')), 'http://localhost:8787').ok, true)
  assert.equal(tokenForServer('l', rec('at_l', url('l', 'http://localhost:8787')), BASE).ok, false)
  // No stored address, or no token: nothing is sent.
  assert.deepEqual(tokenForServer('n', rec('at_n'), BASE), { ok: false, reason: 'other_server', pageOrigin: null })
  assert.deepEqual(tokenForServer('m', null, BASE), { ok: false, reason: 'missing' })
})

test('the claim command checks the page origin before sending a single token', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'commands', 'claim.ts'), 'utf8')
  const check = src.indexOf('tokenForServer(id, getRecord(id), baseUrl)')
  const send = src.indexOf('claimPage(baseUrl, session.jwt, id, token)')
  assert.ok(check > 0 && check < send, `${check} ${send}`)
  assert.doesNotMatch(src, /getToken\(id\)/)
})
