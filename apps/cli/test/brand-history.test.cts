import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { AddressInfo } from 'node:net'
import { diffLines, historyLines, lastChangeLine, type VersionList, type VersionRead } from '../src/lib/brand-history.ts'

const LIST: VersionList = {
  slug: 'acme',
  current: 3,
  keeps: 'the last 5 earlier versions',
  editing: 'page',
  versions: [
    { n: 3, current: true, created_at: '2026-12-04T10:05:00.000Z', by: 'Ana', via: 'CI · GitHub Actions', pipeline: true, message: 'Spring colours', summary: '2 colours changed', restored_from: null },
    { n: 2, current: false, created_at: '2026-12-03T09:00:00.000Z', by: 'Ana', via: 'dashboard', message: null, summary: 'README edited', restored_from: null },
    { n: 1, current: false, created_at: '2026-12-01T09:00:00.000Z', by: 'Ana\u001b[31m', via: 'CLI', message: null, summary: 'First version', restored_from: null },
  ],
}

const READ: VersionRead = {
  version: LIST.versions[0]!,
  system: { name: 'Acme' },
  diff: {
    from: 2,
    to: 3,
    summary: '2 colours changed, 1 added',
    changes: [
      { area: 'colors', name: 'primary', change: 'changed', before: 'light #111111', after: 'light #4f46e5' },
      { area: 'colors', name: 'accent', change: 'added', before: null, after: 'light #ff0000' },
    ],
  },
}

test('aired brand history and diff read as plain lines, with the owner\'s text cleaned', () => {
  // Colour is on when CI is set, so the text is checked with the styling taken
  // off. The control-code check below needs the raw output.
  const plain = (lines: string[]) => stripVTControlCharacters(lines.join('\n'))
  const raw = historyLines(LIST).join('\n')
  const h = plain(historyLines(LIST))
  assert.match(h, /v3 +2026-12-04 10:05 +Ana via CI · GitHub Actions/)
  assert.match(h, /“Spring colours” · 2 colours changed/)
  assert.ok(!raw.includes('\u001b[31m'), 'control codes are taken out')
  assert.match(h, /keeps the last 5 earlier versions/)
  const d = plain(diffLines(READ, 'acme'))
  assert.match(d, /acme: v2 → v3/)
  assert.match(d, /2 colours changed, 1 added/)
  assert.match(d, /~ colors primary +light #111111 → light #4f46e5/)
  assert.match(d, /\+ colors accent +light #ff0000/)
  assert.deepEqual(historyLines({ ...LIST, versions: [] }), ['No versions of acme yet. Every change from now on makes one.'])
  const lc = plain(lastChangeLine({ by: 'Ana', at: '2026-12-04T10:05:00.000Z', via: 'CI', note: null, pipeline: true }, 'page'))
  assert.match(lc, /A pipeline updates this system/)
  assert.match(plain(lastChangeLine(null, 'code')), /kept in code/)
})

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = ''
    req.on('data', (c: Buffer) => { s += c.toString() })
    req.on('end', () => resolve(s))
  })
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

test('aired brand history, diff, restore and set --editing call the version routes', async () => {
  const seen: Array<{ method: string; path: string; body: unknown }> = []
  const server = createServer(async (req, res) => {
    const text = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null })
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url === '/api/design-systems/acme/versions' && req.method === 'GET') return send(200, LIST)
    if (req.url?.startsWith('/api/design-systems/acme/versions/3') && req.method === 'GET') return send(200, READ)
    if (req.url === '/api/design-systems/acme/versions/2/restore' && req.method === 'POST') return send(200, { system: { slug: 'acme' }, restored_from: 2, version: 4, changed: true, notes: [] })
    if (req.url === '/api/design-systems/acme' && req.method === 'PATCH') return send(200, { system: { slug: 'acme', name: 'Acme', tokens: { themes: [], colors: [], roles: {}, type: [], fonts: { heading: 'Inter', body: 'Inter', mono: 'x' }, footer: null }, readme: null, components: [], contrast: [], book_url: 'https://aired.test/ds/x', is_default: false, editing: 'code' }, warnings: [] })
    send(404, { error: { code: 'not_found', message: 'Not found' } })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-brand-history-')), AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1' }
    const h = await cli(['brand', 'history', 'acme'], env)
    assert.equal(h.code, 0, h.stderr)
    assert.equal(JSON.parse(h.stdout).current, 3)
    const d = await cli(['brand', 'diff', 'acme', '3', '1'], env)
    assert.equal(d.code, 0, d.stderr)
    assert.equal(seen.at(-1)!.path, '/api/design-systems/acme/versions/3?from=1')
    const r = await cli(['brand', 'restore', 'acme', '2', '-m', 'Back to spring'], env)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(seen.at(-1)!.body, { message: 'Back to spring' })
    const s = await cli(['brand', 'set', 'acme', '--editing', 'code', '--via', 'CI · deploy'], env)
    assert.equal(s.code, 0, s.stderr)
    assert.deepEqual(seen.at(-1)!.body, { editing: 'code', via: 'CI · deploy' })
    const bad = await cli(['brand', 'set', 'acme', '--editing', 'repo'], env)
    assert.notEqual(bad.code, 0)
    const long = await cli(['brand', 'restore', 'acme', '2', '-m', 'x'.repeat(61)], env)
    assert.notEqual(long.code, 0)
  } finally {
    server.close()
  }
})
