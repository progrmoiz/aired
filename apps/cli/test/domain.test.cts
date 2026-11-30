import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { domainArgs, domainLines, listLines, type Domain } from '../src/lib/domain-format.ts'

test('aired domain arguments: add, status, remove, list, map, unmap and root', () => {
  assert.deepEqual(domainArgs(['add', 'share.yourco.com']), { ok: true, kind: 'add', hostname: 'share.yourco.com' })
  assert.deepEqual(domainArgs(['add', 'https://share.yourco.com/']), { ok: true, kind: 'add', hostname: 'share.yourco.com' })
  assert.deepEqual(domainArgs(['status', 'share.yourco.com']), { ok: true, kind: 'status', hostname: 'share.yourco.com' })
  assert.deepEqual(domainArgs(['rm', 'share.yourco.com']), { ok: true, kind: 'remove', hostname: 'share.yourco.com' })
  assert.deepEqual(domainArgs(['list']), { ok: true, kind: 'list' })
  assert.deepEqual(domainArgs(['map', 'share.yourco.com', '/Q4-Report', 'abc123']), { ok: true, kind: 'map', hostname: 'share.yourco.com', path: 'q4-report', page: 'abc123' })
  assert.deepEqual(domainArgs(['unmap', 'share.yourco.com', 'q4']), { ok: true, kind: 'unmap', hostname: 'share.yourco.com', path: 'q4' })
  assert.deepEqual(domainArgs(['root', 'share.yourco.com', 'none']), { ok: true, kind: 'root', hostname: 'share.yourco.com', page: null })
  for (const bad of [[], ['add'], ['add', 'share.yourco.com:8443'], ['add', 'share.yourco.com/x'], ['add', 'nodot'], ['map', 'share.yourco.com', 'a/b', 'abc'], ['map', 'share.yourco.com', 'q4', '../x'], ['list', 'x'], ['frobnicate', 'share.yourco.com']]) {
    assert.equal(domainArgs(bad).ok, false, bad.join(' '))
  }
})

const PENDING: Domain = {
  hostname: 'share.yourco.com', status: 'pending', status_text: 'Waiting for DNS.', url: 'https://share.yourco.com',
  records: [
    { type: 'CNAME', name: 'share.yourco.com', value: 'customers.aired.sh', purpose: 'routing' },
    { type: 'TXT', name: '_cf-custom-hostname.share.yourco.com', value: 'uuid-1', purpose: 'ownership' },
  ],
  errors: [], default_page_id: null, paths: [],
}

test('aired domain output: the records while waiting, the paths once live, and what Free sees', () => {
  const waiting = domainLines(PENDING).join('\n')
  assert.match(waiting, /CNAME share\.yourco\.com {2}→ {2}customers\.aired\.sh/)
  assert.match(waiting, /TXT {3}_cf-custom-hostname\.share\.yourco\.com {2}→ {2}uuid-1/)
  assert.match(waiting, /aired domain status share\.yourco\.com/)
  const live = domainLines({ ...PENDING, status: 'active', default_page_id: 'abc', paths: [{ path: 'q4', page_id: 'def', url: 'https://share.yourco.com/q4' }] }).join('\n')
  assert.doesNotMatch(live, /CNAME/)
  assert.match(live, /\/q4 {2}→ {2}def/)
  assert.match(listLines({ enabled: true, limit: 0, cname_target: 'customers.aired.sh', domains: [] }).join('\n'), /Pro/)
  assert.match(listLines({ enabled: false, limit: 1, cname_target: 'customers.aired.sh', domains: [] }).join('\n'), /switched on/)
  // Terminal escapes in what the server sends are cleaned.
  assert.doesNotMatch(domainLines({ ...PENDING, status_text: 'x\u001b[31mred' }).join('\n'), /\u001b/)
})

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { env: { PATH: process.env['PATH'] ?? '', NO_COLOR: '1', CI: '1', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

test('aired domain end to end: each subcommand calls its endpoint with the API key', async () => {
  const seen: Array<{ method: string; path: string; body: string; auth: string | undefined }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d: Buffer) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    seen.push({ method: req.method!, path: req.url!, body: await read(req), auth: req.headers.authorization })
    const send = (status: number, b: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (req.url === '/api/domains' && req.method === 'POST') return send(201, PENDING)
    if (req.url === '/api/domains' && req.method === 'GET') return send(200, { enabled: true, limit: 1, cname_target: 'customers.aired.sh', domains: [PENDING] })
    if (req.url === '/api/domains/share.yourco.com' && req.method === 'GET') return send(200, PENDING)
    if (req.url === '/api/domains/share.yourco.com' && req.method === 'PATCH') return send(200, { ...PENDING, default_page_id: 'abc123' })
    if (req.url === '/api/domains/share.yourco.com' && req.method === 'DELETE') return send(200, { hostname: 'share.yourco.com', removed: true, finished: true })
    if (req.url === '/api/domains/share.yourco.com/paths/q4' && req.method === 'PUT') return send(200, { hostname: 'share.yourco.com', path: 'q4', page_id: 'abc123', url: 'https://share.yourco.com/q4', live: false })
    if (req.url === '/api/domains/share.yourco.com/paths/q4' && req.method === 'DELETE') return send(200, { hostname: 'share.yourco.com', path: 'q4', removed: true })
    send(404, { error: { code: 'not_found', message: 'Not found' } })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const key = 'aired_sk_test_0123456789'
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url, AIRED_API_KEY: key }
    const steps: Array<[string[], string, string, unknown]> = [
      [['domain', 'add', 'share.yourco.com'], 'POST', '/api/domains', { hostname: 'share.yourco.com' }],
      [['domain', 'list'], 'GET', '/api/domains', null],
      [['domain', 'status', 'share.yourco.com'], 'GET', '/api/domains/share.yourco.com', null],
      [['domain', 'map', 'share.yourco.com', 'q4', 'abc123'], 'PUT', '/api/domains/share.yourco.com/paths/q4', { page_id: 'abc123' }],
      [['domain', 'unmap', 'share.yourco.com', 'q4'], 'DELETE', '/api/domains/share.yourco.com/paths/q4', null],
      [['domain', 'root', 'share.yourco.com', 'abc123'], 'PATCH', '/api/domains/share.yourco.com', { default_page_id: 'abc123' }],
      [['domain', 'remove', 'share.yourco.com'], 'DELETE', '/api/domains/share.yourco.com', null],
    ]
    for (const [args, method, path, body] of steps) {
      const r = await cli(args, env)
      assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`)
      const last = seen.at(-1)!
      assert.deepEqual({ method: last.method, path: last.path, body: last.body ? JSON.parse(last.body) : null, auth: last.auth }, { method, path, body, auth: `Bearer ${key}` }, args.join(' '))
    }
    // Signed out: refused before any call.
    const before = seen.length
    const anon = await cli(['domain', 'list'], { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url })
    assert.notEqual(anon.code, 0)
    assert.equal(seen.length, before)
  } finally {
    server.close()
  }
})
