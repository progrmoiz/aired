import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { alertBody, alertLines, linkLines, reportLines, type OpensReport } from '../src/lib/opens-format.ts'

const NOW = Date.parse('2026-11-30T12:00:00Z')

const report = (over: Partial<OpensReport> = {}): OpensReport => ({
  id: 'pg',
  days: 90,
  plan: { per_recipient: true, time_on_page: true, slides: true, links_per_page: 200, every_visit_alerts: true, recipient_alerts: true },
  totals: {
    opens: 3, visits: 2, recipients: 1, first_opened_at: '2026-11-29T12:00:00Z', last_opened_at: '2026-11-30T11:00:00Z',
    total_seconds: 250, average_visit_seconds: 125, countries: [{ country: 'DE', opens: 2 }], devices: [{ device: 'desktop', opens: 3 }], others: { opens: 1, total_seconds: 10 },
  },
  recipients: [{
    key: 'l:Xk3pQ9aB2cDe', kind: 'link', name: 'Acme \u001b[31m– Sarah', link_id: 'Xk3pQ9aB2cDe', revoked: false, first_opened_at: '2026-11-29T12:00:00Z', last_opened_at: '2026-11-30T11:00:00Z',
    opens: 2, visits: 1, total_seconds: 240, slides: [{ slide: 1, seconds: 100 }, { slide: 2, seconds: 140 }],
    visit_list: [{ started_at: '2026-11-30T10:56:00Z', ended_at: '2026-11-30T11:00:00Z', opens: 2, seconds: 240, country: 'DE', device: 'desktop', slides: [{ slide: 1, seconds: 100 }, { slide: 2, seconds: 140 }], limited: false }],
  }],
  links: [{ id: 'Xk3pQ9aB2cDe', name: 'Acme – Sarah', url: 'https://aired.sh/p/pg?r=Xk3pQ9aB2cDe', created_at: '2026-11-28T00:00:00Z', revoked_at: null, opens: 2, last_opened_at: '2026-11-30T11:00:00Z' }],
  alerts: [{ recipient: null, mode: 'first', digest: false, fired_at: null }],
  alert_email: 'me@example.com',
  upgrade_url: null,
  ...over,
})

test('aired opens: totals, then each recipient with visits, time and slides; names reach the terminal without control codes', () => {
  const out = reportLines(report(), NOW).join('\n')
  assert.match(out, /^3 opens, 2 visits in the last 90 days {2}\(first 1d ago, last 1h ago\)/)
  assert.match(out, /On screen 4m 10s in all, 2m 5s a visit/)
  assert.match(out, /Acme \[31m– Sarah \(Xk3pQ9aB2cDe\): 2 opens, 1 visit, 4m 0s, last 1h ago/)
  assert.match(out, /2026-11-30 10:56 UTC {2}4m 0s {2}DE, desktop {2}slides 1 \(100s\), 2 \(140s\)/)
  assert.match(out, /Through the plain link: 1 open/)
  assert.match(out, /Alert: first open of the page → me@example\.com/)
  assert.ok(!out.includes('\u001b'))
})

test('aired opens on Free: totals and a pointer to Pro, never who', () => {
  const out = reportLines(report({ recipients: null, upgrade_url: 'https://aired.sh/pricing?ref=opens', totals: { ...report().totals, total_seconds: null, countries: null, devices: null } }), NOW).join('\n')
  assert.match(out, /part of Pro \(1 recipient opened it\)\. Upgrade: https:\/\/aired\.sh\/pricing\?ref=opens/)
  assert.ok(!out.includes('Sarah'))
  assert.ok(!out.includes('On screen'))
})

test('aired links and aired alerts: lines and the PUT body', () => {
  assert.match(linkLines(report().links, NOW).join('\n'), /^Xk3pQ9aB2cDe {2}Acme – Sarah {2}2 opens, last 1h ago\n {2}https:\/\/aired\.sh\/p\/pg\?r=Xk3pQ9aB2cDe$/)
  assert.match(linkLines([], NOW)[0]!, /aired links <id> add/)
  assert.match(linkLines([{ ...report().links[0]!, revoked_at: '2026-11-30T00:00:00Z', opens: null }], NOW)[0]!, /\(turned off\)\n/)
  assert.deepEqual(alertBody('every', { digest: true, link: 'Xk3pQ9aB2cDe' }), { body: { mode: 'every', digest: true, recipient: 'Xk3pQ9aB2cDe' } })
  assert.deepEqual(alertBody('off', {}), { body: { mode: 'off' } })
  assert.deepEqual(alertBody('first', { email: 'sam@client.com' }), { body: { mode: 'first', recipient: 'sam@client.com' } })
  assert.match((alertBody('loud', {}) as { error: string }).error, /off, first or every/)
  assert.match((alertBody('first', { link: 'bad' }) as { error: string }).error, /isn't a recipient link id/)
  assert.match((alertBody('first', { link: 'Xk3pQ9aB2cDe', email: 'a@b.co' }) as { error: string }).error, /not both/)
  assert.deepEqual(alertLines([{ recipient: 'l:Xk3pQ9aB2cDe', mode: 'every', digest: true, fired_at: null }], null), ['Alert: every visit of link Xk3pQ9aB2cDe, hourly digest'])
  assert.match(alertLines([], null)[0]!, /off/)
})

async function withFakeApi(run: (url: string, seen: Array<{ method: string; path: string; body: unknown; auth: string | undefined }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; body: unknown; auth: string | undefined }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const link = { id: 'Xk3pQ9aB2cDe', name: 'Acme – Sarah', url: 'https://aired.sh/p/pg?r=Xk3pQ9aB2cDe', created_at: '2026-11-30T00:00:00Z', revoked_at: null }
  const server = createServer(async (req, res) => {
    const text = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null, auth: req.headers.authorization })
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url === '/api/pages/pg/links' && req.method === 'POST') return send(201, { ...link, name: (JSON.parse(text) as { name: string }).name })
    if (req.url === '/api/pages/free/links' && req.method === 'POST') return send(402, { error: { code: 'plan_limit', message: 'Recipient links are part of Pro.', limit: 'recipient_links', upgrade_url: 'https://aired.sh/pricing?ref=recipient-links' } })
    if (req.url === `/api/pages/pg/links/${link.id}` && req.method === 'DELETE') return send(200, { ...link, revoked_at: '2026-11-30T12:00:00Z' })
    if (req.url === '/api/pages/pg/alerts' && req.method === 'PUT') return send(200, { id: 'pg', alerts: [{ recipient: `l:${link.id}`, mode: 'every', digest: true, fired_at: null }], alert_email: 'me@example.com' })
    if (req.url?.startsWith('/api/pages/pg/opens') && req.method === 'GET') return send(200, report())
    if (req.url === '/api/pages/nope/opens') return send(404, { error: { code: 'not_found', message: 'Page not found' } })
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
    execFile(process.execPath, [bin, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

test('aired links, opens and alerts end to end: what they send, with the API key', async () => {
  await withFakeApi(async (url, seen) => {
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1' }
    const add = await cli(['links', 'pg', 'add', 'Acme', '–', 'Sarah'], env)
    assert.equal(add.code, 0, add.stderr)
    assert.equal(JSON.parse(add.stdout).url, 'https://aired.sh/p/pg?r=Xk3pQ9aB2cDe')
    assert.deepEqual(seen.at(-1), { method: 'POST', path: '/api/pages/pg/links', body: { name: 'Acme – Sarah' }, auth: 'Bearer aired_sk_test_0123456789' })

    const list = await cli(['links', 'pg'], env)
    assert.equal(list.code, 0, list.stderr)
    assert.equal(JSON.parse(list.stdout).links[0].id, 'Xk3pQ9aB2cDe')

    const rm = await cli(['links', 'pg', 'rm', 'Xk3pQ9aB2cDe'], env)
    assert.equal(rm.code, 0, rm.stderr)
    assert.ok(JSON.parse(rm.stdout).revoked_at)
    assert.equal(seen.at(-1)!.method, 'DELETE')

    const alert = await cli(['alerts', 'pg', 'every', '--digest', '--link', 'Xk3pQ9aB2cDe'], env)
    assert.equal(alert.code, 0, alert.stderr)
    assert.deepEqual(seen.at(-1)!.body, { mode: 'every', digest: true, recipient: 'Xk3pQ9aB2cDe' })

    const opens = await cli(['opens', 'pg', '--days', '30'], env)
    assert.equal(opens.code, 0, opens.stderr)
    assert.equal(seen.at(-1)!.path, '/api/pages/pg/opens?days=30')
    assert.equal(JSON.parse(opens.stdout).totals.opens, 3)

    const free = await cli(['links', 'free', 'add', 'Bob'], env)
    assert.notEqual(free.code, 0)
    assert.match(free.stderr + free.stdout, /Free includes 1 recipient link per page, and this page has it\. With Pro each person gets their own link, and you see when they opened it, for how long and which slides\. Pro is \$9 a month billed yearly, or \$12 monthly: https:\/\/aired\.sh\/pricing\?ref=recipient-links/)
    const missing = await cli(['opens', 'nope'], env)
    assert.notEqual(missing.code, 0)
    assert.match(missing.stderr + missing.stdout, /Page 'nope' not found in your account/)
    const before = seen.length
    const badLink = await cli(['links', 'pg', 'rm', 'nope'], env)
    assert.notEqual(badLink.code, 0)
    assert.equal(seen.length, before, 'a bad link id never reaches the API')
    assert.notEqual((await cli(['opens', 'pg', '--days', '5'], env)).code, 0)
  })
})
