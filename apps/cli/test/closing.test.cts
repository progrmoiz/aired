import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { closingBody } from '../src/lib/closing-format.ts'

test('aired closing flags: the PUT body, and the mistakes caught before any request', () => {
  assert.deepEqual(closingBody({}), { body: {} })
  assert.deepEqual(closingBody({ cta: 'Book a call', ctaUrl: 'https://cal.com/x' }), { body: { cta: { label: 'Book a call', url: 'https://cal.com/x' } } })
  assert.deepEqual(closingBody({ cta: false }), { body: { cta: null } })
  assert.deepEqual(closingBody({ accept: true, signers: '2' }), { body: { accept: { signers: 2 } } })
  assert.deepEqual(closingBody({ accept: false, lead: true, workEmail: true }), { body: { accept: null, lead: { company: true } } })
  assert.deepEqual(closingBody({ hideAccepted: true }), { body: { accept: { show: false } } })
  assert.match((closingBody({ cta: 'Book' }) as { error: string }).error, /--cta-url/)
  assert.match((closingBody({ cta: 'Book', ctaUrl: 'javascript:alert(1)' }) as { error: string }).error, /https:\/\//)
  assert.match((closingBody({ accept: true, signers: '0' }) as { error: string }).error, /1 to 20/)
})

const SETTINGS = {
  id: 'pg', url: 'https://aired.sh/p/pg',
  closing: { accept: { signers: 1, show: true, label: 'Accept proposal' }, cta: { label: 'Book a call', url: 'https://cal.com/x' }, lead: null },
  plan: { cta: true, accept: true, leads: true }, counts: { acceptances: 1, leads: 0, cta_clicks: 2 }, lead_active: false, upgrade_url: null,
}

async function withFakeApi(run: (url: string, seen: Array<{ method: string; path: string; body: unknown }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; body: unknown }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    const text = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null })
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url === '/api/pages/pg/closing') return send(200, SETTINGS)
    if (req.url === '/api/pages/free/closing') return send(402, { error: { code: 'plan_limit', message: '"Accept" with a typed signature is part of Pro.', upgrade_url: 'https://aired.sh/pricing?ref=accept' } })
    if (req.url === '/api/pages/pg/acceptances' && req.method === 'DELETE') return send(200, { id: 'pg', deleted: 2 })
    if (req.url === '/api/pages/pg/acceptances') return send(200, { id: 'pg', accept: SETTINGS.closing.accept, acceptances: [{ id: 'ac_AAAAAAAAAAAAAAAA', name: 'Dana \u001b[31mClient', email: 'dana@acme.com', signature: 'Dana', version: 'v1', accepted_at: '2026-12-01T10:00:00.000Z', receipt_url: 'x' }] })
    if (req.url === '/api/pages/pg/acceptances/ac_AAAAAAAAAAAAAAAA/receipt') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end('%PDF-1.7 test') }
    if (req.url === '/api/pages/pg/leads') return send(200, { id: 'pg', lead: { company: false }, leads: [{ id: 'ld_AAAAAAAAAAAAAAAA', name: 'Sam', email: 'sam@acme.io', first_seen_at: '2026-12-01T00:00:00Z', visits: 1, opens: 2, total_seconds: 30, cta_clicks: 1 }], csv_url: 'x' })
    if (req.url === '/api/pages/pg/leads.csv') { res.writeHead(200, { 'Content-Type': 'text/csv' }); return res.end('name,email\r\nSam,sam@acme.io\r\n') }
    send(404, { error: { code: 'not_found', message: 'Page not found' } })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen)
  } finally {
    server.close()
  }
}

function cli(args: string[], env: Record<string, string>, cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { cwd, env: { PATH: process.env['PATH'] ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

test('aired closing, acceptances and leads end to end', async () => {
  await withFakeApi(async (url, seen) => {
    const dir = mkdtempSync(join(tmpdir(), 'aired-closing-'))
    const env = { HOME: dir, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1' }
    const show = await cli(['closing', 'pg'], env)
    assert.equal(show.code, 0, show.stderr)
    assert.equal(seen.at(-1)!.method, 'GET', 'no flags: just show, never --no-* defaults')

    const set = await cli(['closing', 'pg', '--cta', 'Book a call', '--cta-url', 'https://cal.com/x', '--accept', '--signers', '2'], env)
    assert.equal(set.code, 0, set.stderr)
    assert.deepEqual(seen.at(-1), { method: 'PUT', path: '/api/pages/pg/closing', body: { cta: { label: 'Book a call', url: 'https://cal.com/x' }, accept: { signers: 2 } } })

    await cli(['closing', 'pg', '--no-lead'], env)
    assert.deepEqual(seen.at(-1)!.body, { lead: null })

    const before = seen.length
    assert.notEqual((await cli(['closing', 'pg', '--cta', 'Book', '--cta-url', 'http://cal.com/x'], env)).code, 0)
    assert.equal(seen.length, before, 'an http link never reaches the API')

    const free = await cli(['closing', 'free', '--accept'], env)
    assert.notEqual(free.code, 0)
    assert.match(free.stderr + free.stdout, /part of Pro/)

    const acc = await cli(['acceptances', 'pg'], { ...env, CI: '' })
    assert.equal(acc.code, 0, acc.stderr)
    const receipt = await cli(['acceptances', 'pg', 'receipt', 'ac_AAAAAAAAAAAAAAAA', '-o', join(dir, 'r.pdf')], env)
    assert.equal(receipt.code, 0, receipt.stderr)
    assert.equal(readFileSync(join(dir, 'r.pdf'), 'utf8'), '%PDF-1.7 test')

    const reset = await cli(['acceptances', 'pg', 'reset'], env)
    assert.equal(reset.code, 0, reset.stderr)
    assert.deepEqual(seen.at(-1)!.method, 'DELETE')
    assert.equal(JSON.parse(reset.stdout).deleted, 2)

    const leads = await cli(['leads', 'pg'], env)
    assert.equal(leads.code, 0, leads.stderr)
    assert.equal(JSON.parse(leads.stdout).leads[0].email, 'sam@acme.io')
    const csv = await cli(['leads', 'pg', '--csv'], env)
    assert.equal(csv.stdout, 'name,email\r\nSam,sam@acme.io\r\n')
  })
})
