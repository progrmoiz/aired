import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { addedLines, channelLines, deliveryLines, digestBody, digestLines, parseEventsFlag, readingLines, strip, type Channel, type ReadingReport } from '../src/lib/alerts-format.ts'

const NOW = Date.parse('2026-11-30T12:00:00Z')
const ID = 'ch_Ab12Cd34Ef56Gh78'

const channel = (over: Partial<Channel> = {}): Channel => ({
  id: ID, kind: 'webhook', name: 'CRM', url_hint: 'hooks.example.com/…hook', events: ['page.opened', 'comment.created'], status: 'active', paused_reason: null,
  failures: 0, signed: true, created_at: '2026-11-29T00:00:00Z', last_success_at: '2026-11-30T11:00:00Z', last_failure_at: null, ...over,
})

const reading = (over: Partial<ReadingReport> = {}): ReadingReport => ({
  id: 'pg', days: 30, kind: 'h',
  outline: [{ index: 0, title: 'Intro' }, { index: 1, title: 'Pricing \u001b[31m' }, { index: 2, title: 'Next steps' }],
  visits: 4, other_layouts: 1,
  all: [
    { index: 0, title: 'Intro', reached: 4, reached_pct: 100, seconds: 120, average_seconds: 30 },
    { index: 1, title: 'Pricing \u001b[31m', reached: 2, reached_pct: 50, seconds: 130, average_seconds: 65 },
    { index: 2, title: 'Next steps', reached: 0, reached_pct: 0, seconds: 0, average_seconds: 0 },
  ],
  people: [{ key: 'l:Xk3pQ9aB2cDe', kind: 'link', name: 'Acme \u001b]0;x\u0007– Sarah', visits: 2, last_at: '2026-11-30T11:00:00Z', furthest: 1, sections: [{ index: 0, seconds: 20, reached: true }, { index: 1, seconds: 80, reached: true }, { index: 2, seconds: 0, reached: false }] }],
  ...over,
})

test('aired reading: a bar per section for everyone, a strip per person, no control codes', () => {
  const out = readingLines(reading(), NOW).join('\n')
  assert.match(out, /^Reading map, last 30 days: 4 visits, by headings {2}\(1 visit with another layout left out\)/)
  assert.match(out, / 1 Intro +█{20} 100% {2}avg 30s/)
  assert.match(out, / 2 Pricing \[31m +█{10}░{10} {2}50% {2}avg 1m 5s/)
  assert.match(out, / 3 Next steps +░{20} {3}0%$/m)
  assert.match(out, / {2}▂█· {2}Acme ]0;x– Sarah: 2 visits, reached 2 of 3, last 1h ago/)
  assert.ok(!out.includes('\u001b') && !out.includes('\u0007'))
  assert.match(readingLines(reading({ visits: 0, all: [], people: [], outline: [], kind: null }), NOW).join('\n'), /No reading data in the last 30 days\.[\s\S]*Do Not Track/)
  assert.equal(strip([{ seconds: 0, reached: true }, { seconds: 10, reached: false }]), '▁·')
})

test('aired webhooks: channel lines, the secret shown once, deliveries, events', () => {
  const list = channelLines([channel(), channel({ id: 'ch_Zz12Cd34Ef56Gh78', kind: 'slack', name: '#sales\u001b[2J', status: 'paused', paused_reason: 'HTTP 410', failures: 15, last_success_at: null })], NOW).join('\n')
  assert.match(list, new RegExp(`^${ID} {2}webhook {2}CRM {2}active\\n {2}hooks\\.example\\.com/…hook {2}page\\.opened, comment\\.created\\n {2}last delivered 1h ago`))
  assert.match(list, /ch_Zz12Cd34Ef56Gh78 {2}slack {4}#sales\[2J {2}paused \(HTTP 410\)[\s\S]*nothing delivered yet, 15 failures in a row/)
  assert.ok(!list.includes('\u001b'))
  assert.match(channelLines([], NOW)[0]!, /aired webhooks add/)
  const added = addedLines(channel({ secret: 'whsec_abc' })).join('\n')
  assert.match(added, /Signing secret \(shown once, store it now\):\n {2}whsec_abc/)
  assert.match(added, /X-Aired-Signature: t=<unix seconds>,v1=/)
  assert.ok(!addedLines(channel({ kind: 'slack' })).join('\n').includes('secret'))
  assert.match(addedLines(channel({ status: 'paused', paused_reason: 'Waiting for you to confirm it on the aired website.' })).join('\n'), /confirm it on the aired website/)
  assert.match(deliveryLines([{ event_id: 'evt_1', event: 'page.opened', attempt: 2, ok: false, status: 500, error: 'Server error', ms: 120, at: '2026-11-30T10:56:00Z' }])[0]!, /^2026-11-30 10:56 UTC {2}page\.opened {2}attempt 2 {2}failed 500 Server error {2}120ms$/)
  assert.deepEqual(parseEventsFlag('page.opened, comment.created,page.opened'), { events: ['page.opened', 'comment.created'] })
  assert.deepEqual(parseEventsFlag(undefined), {})
  assert.match((parseEventsFlag('page.viewed') as { error: string }).error, /'page\.viewed' isn't one/)
})

test('aired digest: the PUT body, with this machine\'s time zone when turning it on', () => {
  assert.deepEqual(digestBody('daily', { hour: '8' }, 'Europe/London'), { body: { frequency: 'daily', hour: 8, timezone: 'Europe/London' } })
  assert.deepEqual(digestBody('weekly', { weekday: 'monday', tz: 'Asia/Karachi' }, 'Europe/London'), { body: { frequency: 'weekly', weekday: 1, timezone: 'Asia/Karachi' } })
  assert.deepEqual(digestBody('weekly', { weekday: '0' }, undefined), { body: { frequency: 'weekly', weekday: 0 } })
  assert.deepEqual(digestBody('off', {}, 'Europe/London'), { body: { frequency: 'off' } })
  assert.match((digestBody('hourly', {}, undefined) as { error: string }).error, /daily, weekly or off/)
  assert.match((digestBody('daily', { hour: '24' }, undefined) as { error: string }).error, /0 to 23/)
  assert.match((digestBody('weekly', { weekday: 'funday' }, undefined) as { error: string }).error, /0 \(Sunday\) to 6/)
  assert.deepEqual(digestLines({ frequency: 'weekly', hour: 8, weekday: 1, timezone: 'Europe/London', next_at: '2026-12-07T08:00:00Z', last_sent_at: null, email: 'me@example.com' }), ['Digest: weekly on Monday at 08:00 (Europe/London) → me@example.com', 'Next: 2026-12-07 08:00 UTC'])
  assert.match(digestLines({ frequency: 'off', hour: 8, weekday: 1, timezone: 'UTC', next_at: null, last_sent_at: null, email: null })[0]!, /off\. Turn it on with: aired digest daily/)
})

type Seen = { method: string; path: string; body: unknown; auth: string | undefined }

async function withFakeApi(run: (url: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    const text = await read(req)
    const body = text ? JSON.parse(text) : null
    seen.push({ method: req.method!, path: req.url!, body, auth: req.headers.authorization })
    const send = (status: number, b: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (req.url === '/api/me/alerts' && req.method === 'GET') return send(200, { channels: [channel()], digest: {}, events: ['page.opened'], plan: { channels: 10, digest: true, digest_names: true, reading_map: true }, upgrade_url: null })
    if (req.url === '/api/me/alerts/channels' && req.method === 'POST') {
      if (body.url.includes('free')) return send(402, { error: { code: 'plan_limit', message: 'Slack and webhook alerts are part of Pro. The digest email is free: turn it on in Settings.', limit: 'alert_channels', upgrade_url: 'https://aired.sh/pricing?ref=alerts' } })
      return send(201, { ...channel({ kind: body.kind, name: body.name ?? 'x', events: body.events ?? ['page.opened'] }), ...(body.kind === 'webhook' ? { secret: 'whsec_test_secret' } : {}) })
    }
    if (req.url === `/api/me/alerts/channels/${ID}` && req.method === 'PATCH') return send(200, channel({ status: body.status }))
    if (req.url === `/api/me/alerts/channels/${ID}` && req.method === 'DELETE') return send(200, { id: ID, deleted: true })
    if (req.url === `/api/me/alerts/channels/${ID}/test`) return send(200, { id: ID, ok: true, status: 200, error: null, ms: 80 })
    if (req.url === `/api/me/alerts/channels/${ID}/secret`) return send(200, { ...channel(), secret: 'whsec_rotated' })
    if (req.url === `/api/me/alerts/channels/${ID}/deliveries`) return send(200, { id: ID, deliveries: [] })
    if (req.url === '/api/me/digest') return send(200, { frequency: req.method === 'PUT' ? body.frequency : 'off', hour: 8, weekday: 1, timezone: 'UTC', next_at: null, last_sent_at: null, email: 'me@example.com' })
    if (req.url?.startsWith('/api/pages/pg/reading')) return send(200, reading())
    if (req.url?.startsWith('/api/pages/free/reading')) return send(402, { error: { code: 'plan_limit', message: 'The reading map is part of Pro.', limit: 'reading_map', upgrade_url: 'https://aired.sh/pricing?ref=reading-map' } })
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

test('aired webhooks, slack, digest and reading end to end: what they send, with the API key', async () => {
  await withFakeApi(async (url, seen) => {
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-home-')), AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1', TZ: 'Europe/Berlin' }

    const add = await cli(['webhooks', 'add', 'https://hooks.example.com/hook', '--events', 'page.opened,comment.created', '--name', 'CRM'], env)
    assert.equal(add.code, 0, add.stderr)
    assert.equal(JSON.parse(add.stdout).secret, 'whsec_test_secret')
    assert.deepEqual(seen.at(-1), { method: 'POST', path: '/api/me/alerts/channels', body: { kind: 'webhook', url: 'https://hooks.example.com/hook', events: ['page.opened', 'comment.created'], name: 'CRM' }, auth: 'Bearer aired_sk_test_0123456789' })

    const slack = await cli(['slack', 'https://hooks.slack.com/services/T000/B000/XXXX', '--name', '#sales'], env)
    assert.equal(slack.code, 0, slack.stderr)
    assert.deepEqual(seen.at(-1)!.body, { kind: 'slack', url: 'https://hooks.slack.com/services/T000/B000/XXXX', name: '#sales' })

    const list = await cli(['webhooks'], env)
    assert.equal(list.code, 0, list.stderr)
    assert.equal(JSON.parse(list.stdout).channels[0].id, ID)

    for (const [action, method, path, body] of [
      ['pause', 'PATCH', `/api/me/alerts/channels/${ID}`, { status: 'paused' }],
      ['resume', 'PATCH', `/api/me/alerts/channels/${ID}`, { status: 'active' }],
      ['test', 'POST', `/api/me/alerts/channels/${ID}/test`, null],
      ['rotate', 'POST', `/api/me/alerts/channels/${ID}/secret`, null],
      ['deliveries', 'GET', `/api/me/alerts/channels/${ID}/deliveries`, null],
      ['rm', 'DELETE', `/api/me/alerts/channels/${ID}`, null],
    ] as const) {
      const r = await cli(['webhooks', action, ID], env)
      assert.equal(r.code, 0, `${action}: ${r.stderr}`)
      assert.deepEqual({ method: seen.at(-1)!.method, path: seen.at(-1)!.path, body: seen.at(-1)!.body }, { method, path, body }, action)
    }

    const on = await cli(['digest', 'weekly', '--hour', '9', '--weekday', 'fri'], env)
    assert.equal(on.code, 0, on.stderr)
    assert.deepEqual(seen.at(-1), { method: 'PUT', path: '/api/me/digest', body: { frequency: 'weekly', hour: 9, weekday: 5, timezone: 'Europe/Berlin' }, auth: 'Bearer aired_sk_test_0123456789' })
    const show = await cli(['digest'], env)
    assert.equal(show.code, 0, show.stderr)
    assert.equal(seen.at(-1)!.method, 'GET')

    const map = await cli(['reading', 'pg', '--days', '90'], env)
    assert.equal(map.code, 0, map.stderr)
    assert.equal(seen.at(-1)!.path, '/api/pages/pg/reading?days=90')
    assert.equal(JSON.parse(map.stdout).visits, 4)

    // Free: the upgrade link, and for channels a pointer to the free digest.
    const freeHook = await cli(['webhooks', 'add', 'https://free.example.com/hook'], env)
    assert.notEqual(freeHook.code, 0)
    assert.match(freeHook.stderr, /part of Pro\.[\s\S]*aired digest daily\. Upgrade: https:\/\/aired\.sh\/pricing\?ref=alerts/)
    const freeMap = await cli(['reading', 'free'], env)
    assert.notEqual(freeMap.code, 0)
    assert.match(freeMap.stderr, /The reading map is part of Pro\. Upgrade: https:\/\/aired\.sh\/pricing\?ref=reading-map/)

    // Bad input never reaches the API.
    const before = seen.length
    assert.notEqual((await cli(['webhooks', 'rm', 'nope'], env)).code, 0)
    assert.notEqual((await cli(['webhooks', 'explode', ID], env)).code, 0)
    assert.notEqual((await cli(['webhooks', 'add', 'https://x.example.com', '--events', 'page.viewed'], env)).code, 0)
    assert.notEqual((await cli(['digest', 'hourly'], env)).code, 0)
    assert.notEqual((await cli(['reading', 'pg', '--days', '5'], env)).code, 0)
    assert.equal(seen.length, before, 'bad input never reaches the API')

    const missing = await cli(['webhooks', 'test', 'ch_Zz99Cd34Ef56Gh78'], env)
    assert.notEqual(missing.code, 0)
    assert.match(missing.stderr, /Alert channel 'ch_Zz99Cd34Ef56Gh78' not found in your account/)
  })
})
