import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { acceptLines, imageType, offerLines, thumbLines, thumbnailArgs, transferArgs, viewLines } from '../src/lib/transfer-format.ts'

const CODE = 'tr_' + 'a'.repeat(43)

test('aired transfer arguments: page ids then one email, or a subcommand', () => {
  assert.deepEqual(transferArgs(['abc123', 'Sam@Client.com']), { ok: true, kind: 'offer', pages: ['abc123'], email: 'sam@client.com' })
  assert.deepEqual(transferArgs(['a1', 'b2', 'a1', 'sam@client.com']), { ok: true, kind: 'offer', pages: ['a1', 'b2'], email: 'sam@client.com' })
  assert.deepEqual(transferArgs(['list']), { ok: true, kind: 'list' })
  assert.deepEqual(transferArgs(['cancel', 'tf_0123456789abcdef']), { ok: true, kind: 'cancel', id: 'tf_0123456789abcdef' })
  assert.deepEqual(transferArgs(['accept', CODE]), { ok: true, kind: 'accept', code: CODE })
  assert.deepEqual(transferArgs(['decline', CODE]), { ok: true, kind: 'decline', code: CODE })
  assert.equal(transferArgs(['abc123']).ok, false, 'no email')
  assert.equal(transferArgs(['sam@client.com']).ok, false, 'no page')
  assert.equal(transferArgs(['abc123', 'sam@client.com\r\nBcc: x@y.z']).ok, false, 'one plain address, no header')
  assert.equal(transferArgs(['abc123', 'Sam <sam@client.com>']).ok, false)
  assert.equal(transferArgs(['../x', 'sam@client.com']).ok, false, 'page ids only')
  assert.equal(transferArgs(['accept', 'tr_short']).ok, false)
  assert.equal(transferArgs(['cancel', 'nope']).ok, false)
  assert.equal(transferArgs([...Array.from({ length: 51 }, (_, i) => `p${i}`), 'sam@client.com']).ok, false)
})

test('aired thumbnail arguments: one of a file, --slide, --scroll or --reset; never SVG', () => {
  assert.deepEqual(thumbnailArgs('cover.png', {}), { ok: true, kind: 'upload', file: 'cover.png' })
  assert.deepEqual(thumbnailArgs(undefined, { slide: '3' }), { ok: true, kind: 'moment', body: { slide: 3 } })
  assert.deepEqual(thumbnailArgs(undefined, { scroll: '800' }), { ok: true, kind: 'moment', body: { scroll: 800 } })
  assert.deepEqual(thumbnailArgs(undefined, { reset: true }), { ok: true, kind: 'reset' })
  assert.deepEqual(thumbnailArgs(undefined, {}), { ok: true, kind: 'show' })
  assert.equal(thumbnailArgs('logo.svg', {}).ok, false)
  assert.equal(thumbnailArgs('a.png', { slide: '2' }).ok, false)
  assert.equal(thumbnailArgs(undefined, { slide: '0' }).ok, false)
  assert.equal(thumbnailArgs(undefined, { scroll: '-5' }).ok, false)
  assert.equal(imageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
  assert.equal(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(imageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')), null)
})

test('what aired transfer and aired thumbnail print; titles reach the terminal without control codes', () => {
  const offer = { id: 'tf_0123456789abcdef', email: 'sam@client.com', status: 'pending', pages: [{ id: 'a1', title: 'Q4 \u001b[31mplan' }], created_at: '2026-11-30T00:00:00Z', expires_at: '2026-12-07T00:00:00Z', decided_at: null }
  const lines = offerLines(offer).join('\n')
  assert.match(lines, /tf_0123456789abcdef {2}pending {2}→ sam@client\.com {2}\(open until 2026-12-07\)/)
  assert.ok(!lines.includes('\u001b'))
  const accepted = acceptLines({ ok: true, pages: [{ id: 'a1', title: 'Q4', moved: true, url: 'https://aired.sh/p/a1' }, { id: 'b2', title: null, moved: false, url: 'https://aired.sh/p/b2' }], reconnect: [{ page: 'a1', source: 'src_1', name: 'sales', kind: 'airtable' }] }).join('\n')
  assert.match(accepted, /1 page is in your account now/)
  assert.match(accepted, /Not moved .*: b2/)
  assert.match(accepted, /paused.*\n {2}a1 {2}sales \(airtable\)/)
  const view = viewLines({ transfer: { id: 'tf_x', status: 'pending', email: 'me@x.com', expires_at: '2026-12-07T00:00:00Z', from: { name: 'Kim', email: 'kim@agency.com' } }, pages: [{ id: 'a1', title: 'Big', size: 9e6, available: true, fits: false }], blocked: { message: 'Your plan holds pages up to 2.0 MB' } }).join('\n')
  assert.match(view, /From Kim \(kim@agency\.com\)/)
  assert.match(view, /too big for your plan/)
  assert.match(thumbLines({ thumbnail: { kind: 'moment', slide: 3 }, preview: { public: true, og_image: 'https://aired.sh/og/a1' } }).join('\n'), /Thumbnail: slide 3\nLink previews: https:\/\/aired\.sh\/og\/a1/)
  assert.match(thumbLines({ thumbnail: { kind: 'upload', type: 'image/png' }, preview: { public: false, og_image: 'x', note: 'This page has a PIN' }, width: 1200, height: 630 }).join('\n'), /your image \(1200×630\)\nLink previews show a title card: This page has a PIN/)
})

type Seen = { method: string; path: string; body: string; type: string | undefined; auth: string | undefined; session: string | undefined; token: string | undefined }

async function withFakeApi(run: (url: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = []
  const read = (req: IncomingMessage) => new Promise<Buffer>((r) => { const parts: Buffer[] = []; req.on('data', (d: Buffer) => parts.push(d)); req.on('end', () => r(Buffer.concat(parts))) })
  const offer = { id: 'tf_0123456789abcdef', email: 'sam@client.com', status: 'pending', pages: [{ id: 'pg', title: 'Report' }], created_at: '2026-11-30T00:00:00Z', expires_at: '2026-12-07T00:00:00Z', decided_at: null }
  const thumb = { thumbnail: { kind: 'upload', type: 'image/png', version: 'abc' }, preview: { public: true, og_image: 'https://aired.sh/og/pg' }, width: 1200, height: 630 }
  const server = createServer(async (req, res) => {
    const body = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: body.toString('latin1'), type: req.headers['content-type'], auth: req.headers.authorization, session: req.headers['aired-session'] as string | undefined, token: req.headers['x-update-token'] as string | undefined })
    const send = (status: number, b: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (req.url === '/api/transfers' && req.method === 'POST') return send(201, { transfer: offer, message: 'Offer sent to sam@client.com.' })
    if (req.url === '/api/transfers' && req.method === 'GET') return send(200, { transfers: [offer] })
    if (req.url === `/api/transfers/${offer.id}` && req.method === 'DELETE') return send(200, { ok: true, transfer: { ...offer, status: 'cancelled' } })
    if (req.url === '/api/transfers/accept') {
      if (req.headers.authorization) return send(403, { error: { code: 'accept_in_person', message: "API keys can't accept" } })
      return send(200, { ok: true, transfer: { id: offer.id, status: 'accepted' }, pages: [{ id: 'pg', title: 'Report', moved: true, url: 'https://aired.sh/p/pg' }], reconnect: [] })
    }
    if (req.url === '/api/transfers/decline') return send(200, { ok: true, message: 'Declined. The pages stay with the sender.' })
    if (req.url === '/api/pages/pg/thumbnail' && req.method === 'PUT') return send(200, thumb)
    if (req.url === '/api/pages/pg/thumbnail' && req.method === 'POST') return send(200, { ...thumb, thumbnail: { kind: 'moment', slide: 2, version: 'x' }, drawn: 'v1' })
    if (req.url === '/api/pages/pg/thumbnail' && req.method === 'DELETE') return send(200, { ...thumb, thumbnail: { kind: 'auto' } })
    send(404, { error: { code: 'not_found', message: 'Not found' } })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen)
  } finally {
    server.close()
  }
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { env: { PATH: process.env['PATH'] ?? '', NO_COLOR: '1', CI: '1', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

/** A home with a CLI session saved for this server, as `aired login` leaves it. */
function homeWithSession(apiOrigin: string): string {
  const home = mkdtempSync(join(tmpdir(), 'aired-transfer-'))
  const dir = join(home, '.config', 'aired')
  mkdirSync(dir, { recursive: true })
  const payload = Buffer.from(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  const session = { jwt: `eyJhbGciOiJIUzI1NiJ9.${payload}.c2ln`, user: { id: 7, login: 'sam', email: null, name: null }, savedAt: new Date().toISOString(), apiOrigin }
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ session }))
  return home
}

test('aired transfer end to end: offer, list and cancel as the owner; accept sends the session, never the API key', async () => {
  await withFakeApi(async (url, seen) => {
    const key = 'aired_sk_test_0123456789'
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url, AIRED_API_KEY: key }
    const offer = await cli(['transfer', 'pg', 'Sam@Client.com'], env)
    assert.equal(offer.code, 0, offer.stderr)
    assert.equal(JSON.parse(offer.stdout).transfer.id, 'tf_0123456789abcdef')
    assert.deepEqual({ ...seen.at(-1)!, body: JSON.parse(seen.at(-1)!.body) }, { method: 'POST', path: '/api/transfers', body: { pages: ['pg'], email: 'sam@client.com' }, type: 'application/json', auth: `Bearer ${key}`, session: undefined, token: undefined })

    const list = await cli(['transfer', 'list'], env)
    assert.equal(list.code, 0, list.stderr)
    assert.equal(JSON.parse(list.stdout).transfers[0].status, 'pending')
    const cancel = await cli(['transfer', 'cancel', 'tf_0123456789abcdef'], env)
    assert.equal(cancel.code, 0, cancel.stderr)
    assert.equal(seen.at(-1)!.method, 'DELETE')

    // With only an API key, accept stops before the API: keys can't accept.
    const before = seen.length
    const keyOnly = await cli(['transfer', 'accept', CODE], env)
    assert.notEqual(keyOnly.code, 0)
    assert.match(keyOnly.stderr + keyOnly.stdout, /needs 'aired login'/)
    assert.equal(seen.length, before)

    // Signed in (and a key in the environment too): the session goes, the key doesn't.
    const home = homeWithSession(new URL(url).origin)
    const accept = await cli(['transfer', 'accept', CODE], { ...env, HOME: home })
    assert.equal(accept.code, 0, accept.stderr)
    const sent = seen.at(-1)!
    assert.equal(sent.path, '/api/transfers/accept')
    assert.equal(sent.auth, undefined, 'never the API key')
    assert.ok(sent.session?.startsWith('eyJ'), 'the CLI session')
    assert.deepEqual(JSON.parse(sent.body), { code: CODE })
    assert.equal(JSON.parse(accept.stdout).pages[0].moved, true)

    const decline = await cli(['transfer', 'decline', CODE], { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url })
    assert.equal(decline.code, 0, decline.stderr)

    const beforeBad = seen.length
    assert.notEqual((await cli(['transfer', 'pg', 'not-an-email'], env)).code, 0)
    assert.notEqual((await cli(['transfer', 'pg', 'x@y.co\nBcc: z@w.co'], env)).code, 0)
    assert.equal(seen.length, beforeBad, 'bad arguments never reach the API')
    const anon = await cli(['transfer', 'pg', 'sam@client.com'], { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url })
    assert.notEqual(anon.code, 0)
    assert.match(anon.stderr + anon.stdout, /update token can't transfer it/)
  })
})

test('aired thumbnail end to end: the image as the raw body with its real type, --slide, --reset', async () => {
  await withFakeApi(async (url, seen) => {
    const home = mkdtempSync(join(tmpdir(), 'aired-home-'))
    const env = { HOME: home, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789' }
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
    const file = join(home, 'cover.jpg') // a misleading name: the bytes decide the type
    writeFileSync(file, png)
    const up = await cli(['thumbnail', 'pg', file], env)
    assert.equal(up.code, 0, up.stderr)
    const put = seen.at(-1)!
    assert.equal(put.method, 'PUT')
    assert.equal(put.type, 'image/png')
    assert.deepEqual(Buffer.from(put.body, 'latin1'), Buffer.from(png))

    const slide = await cli(['thumbnail', 'pg', '--slide', '2'], env)
    assert.equal(slide.code, 0, slide.stderr)
    assert.deepEqual(JSON.parse(seen.at(-1)!.body), { slide: 2 })
    const reset = await cli(['thumbnail', 'pg', '--reset'], env)
    assert.equal(reset.code, 0, reset.stderr)
    assert.equal(seen.at(-1)!.method, 'DELETE')

    const svg = join(home, 'x.svg')
    writeFileSync(svg, '<svg/>')
    const before = seen.length
    assert.notEqual((await cli(['thumbnail', 'pg', svg], env)).code, 0)
    const text = join(home, 'notes.png')
    writeFileSync(text, 'hello')
    assert.notEqual((await cli(['thumbnail', 'pg', text], env)).code, 0)
    assert.equal(seen.length, before, 'SVG and non-images never reach the API')
  })
})

test('aired transfer shows when a held offer can be accepted, and that the pages run the sender\'s code', () => {
  const later = new Date(Date.now() + 86_400_000).toISOString()
  const held = offerLines({ id: 'tf_0123456789abcdef', email: 'sam@client.com', status: 'pending', pages: [{ id: 'a1', title: 'Q4' }], created_at: '2026-11-30T00:00:00Z', expires_at: '2026-12-07T00:00:00Z', decided_at: null, available_at: later }).join('\n')
  assert.match(held, /can be accepted from .* UTC; cancel before then if you didn't make it/)
  const view = viewLines({ transfer: { id: 'tf_x', status: 'pending', email: 'me@x.com', expires_at: '2026-12-07T00:00:00Z', from: { name: null, email: 'kim@agency.com' }, available_at: later }, pages: [{ id: 'a1', title: 'Q4', size: 10, available: true, fits: true }], warning: 'These pages were written by the sender.' }).join('\n')
  assert.match(view, /It can be accepted from .* UTC/)
  assert.match(view, /written by the sender/)
  assert.match(acceptLines({ ok: true, pages: [{ id: 'a1', title: 'Q4', moved: true, url: 'u' }], reconnect: [] }).join('\n'), /written by the sender/)
})
