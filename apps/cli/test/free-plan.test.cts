import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

// The Free-plan rules as the CLI shows them (the Worker's lib/free-limits.ts):
// a page without an account lasts 30 days, takes no PIN, and can be restored
// with its token; a Free account's limits come back with the Pro link.

type Seen = { method: string; url: string; body: string }

async function withApi(handle: (req: Seen, res: ServerResponse) => void, run: (url: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    const s = { method: req.method ?? '', url: req.url ?? '', body: await read(req) }
    seen.push(s)
    handle(s, res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen)
  } finally {
    server.close()
  }
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'aired-tty-'))
  const preload = join(dir, 'tty.cjs')
  writeFileSync(preload, 'process.stdout.isTTY = true\n')
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, ['-r', preload, bin, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

function home(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'aired-home-'))
  const file = join(dir, 'page.html')
  writeFileSync(file, '<!doctype html><title>Hi</title><h1>Hi</h1>')
  return { dir, file }
}

test('aired publish without an account says it lasts 30 days and how to keep it', async () => {
  await withApi((_req, res) => json(res, 200, {
    id: 'pg', url: 'https://aired.sh/p/pg', update_token: 'at_x', expiresAt: '2026-12-31T00:00:00.000Z', version: 1,
    claim_url: 'https://aired.sh/claim#id=pg&token=at_x', expiry_note: 'Lasts 30 days at most. Sign in free to keep it: open claim_url.',
  }), async (url) => {
    const h = home()
    const out = await cli(['publish', h.file], { HOME: h.dir, AIRED_API_URL: url, NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' })
    assert.equal(out.code, 0, out.stderr)
    assert.match(out.stdout, /Lasts 30 days, sign in free to keep it: npx aired login \(or open https:\/\/aired\.sh\/claim#id=pg&token=at_x\)/)
  })
})

test('aired publish --pin without an account: sign in first, with the command to run', async () => {
  await withApi((_req, res) => json(res, 403, { error: { code: 'sign_in_required', message: "Pages published without an account can't have a password. Sign in first (free: aired login, or an API key), then publish with a PIN.", field: 'pin' } }), async (url) => {
    const h = home()
    const out = await cli(['publish', h.file, '--pin', '4821'], { HOME: h.dir, AIRED_API_URL: url, NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' })
    assert.notEqual(out.code, 0)
    assert.match(out.stderr + out.stdout, /can't have a password\. Sign in first[\s\S]*Run: npx aired login/)
  })
})

test("a Free account's 26th page that never expires: the message, then the Pro link", async () => {
  await withApi((_req, res) => json(res, 402, { error: { code: 'plan_limit', limit: 'live_pages', max: 25, message: 'Your Free plan keeps 25 pages that never expire, and you have 25. Publish this one with an expiry instead (ttl, up to a year).', upgrade_url: 'https://aired.sh/go/pro?from=live_pages' } }), async (url) => {
    const h = home()
    const out = await cli(['publish', h.file], { HOME: h.dir, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' })
    assert.notEqual(out.code, 0)
    assert.match(out.stderr + out.stdout, /keeps 25 pages that never expire[\s\S]*with an expiry instead[\s\S]*Upgrade: https:\/\/aired\.sh\/go\/pro\?from=live_pages/)
  })
})

test('aired restore <id> with no version brings back an expired page by its token', async () => {
  await withApi((req, res) => {
    if (req.method === 'POST' && req.url === '/api/pages/pg/restore') {
      return json(res, 200, { id: 'pg', url: 'https://aired.sh/p/pg', restored: true, expiresAt: '2027-01-30T00:00:00.000Z', claim_url: 'https://aired.sh/claim#id=pg&token=at_x' })
    }
    json(res, 404, { error: { code: 'not_found', message: 'nope' } })
  }, async (url, seen) => {
    const h = home()
    const out = await cli(['restore', 'pg', '--token', 'at_x'], { HOME: h.dir, AIRED_API_URL: url, NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' })
    assert.equal(out.code, 0, out.stderr)
    assert.equal(seen.at(-1)!.url, '/api/pages/pg/restore')
    assert.deepEqual(JSON.parse(seen.at(-1)!.body), { update_token: 'at_x' })
    assert.match(out.stdout, /Restored! https:\/\/aired\.sh\/p\/pg/)
    assert.match(out.stdout, /Lasts 30 days, sign in free to keep it/)

    const none = await cli(['restore', 'other'], { HOME: h.dir, AIRED_API_URL: url, NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' })
    assert.notEqual(none.code, 0)
    assert.match(none.stderr + none.stdout, /No token found for page 'other'/)
  })
})
