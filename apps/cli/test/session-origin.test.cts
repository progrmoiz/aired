import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { originOf, sessionOrigin, sessionUsableFor } from '../src/core/session.ts'
import { readCliSession } from '../../mcp/src/session.ts'

test('a session goes only to the server it was made on', () => {
  const local = { apiOrigin: 'http://localhost:8787' }
  assert.equal(sessionUsableFor(local, 'http://localhost:8787/'), true)
  assert.equal(sessionUsableFor(local, 'http://localhost:8787/api'), true, 'paths on the same origin are fine')
  assert.equal(sessionUsableFor(local, 'https://aired.sh'), false)
  assert.equal(sessionUsableFor({ apiOrigin: 'https://aired.sh' }, 'https://evil.example'), false)
  assert.equal(sessionUsableFor({ apiOrigin: 'https://aired.sh' }, 'https://aired.sh.evil.example'), false)
  assert.equal(sessionUsableFor({ apiOrigin: 'https://aired.sh' }, 'http://aired.sh'), false, 'not over plain http')
  assert.equal(sessionUsableFor({ apiOrigin: 'https://aired.sh' }, 'not a url'), false)
  // Sessions saved before the origin was kept are aired.sh's.
  assert.equal(sessionOrigin({}), 'https://aired.sh')
  assert.equal(sessionUsableFor({}, 'https://aired.sh'), true)
  assert.equal(sessionUsableFor({}, 'http://localhost:8787'), false)
  // --force-session: the escape for local dev.
  assert.equal(sessionUsableFor({}, 'http://localhost:8787', true), true)
  assert.equal(originOf('nope'), null)
})

/** A session file as `aired login` saves it, with a JWT that hasn't expired. */
function homeWithSession(apiOrigin?: string): string {
  const home = mkdtempSync(join(tmpdir(), 'aired-session-'))
  const dir = join(home, '.config', 'aired')
  mkdirSync(dir, { recursive: true })
  const payload = Buffer.from(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.c2ln`
  const session = { jwt, user: { id: 7, login: 'olive', email: null, name: null }, savedAt: new Date().toISOString(), ...(apiOrigin ? { apiOrigin } : {}) }
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ session }))
  return home
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { env: { PATH: process.env['PATH'] ?? '', NO_COLOR: '1', CI: '1', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

async function withServer(run: (url: string, seen: IncomingMessage[]) => Promise<void>): Promise<void> {
  const seen: IncomingMessage[] = []
  const server = createServer((req, res) => {
    seen.push(req)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 7, login: 'olive', email: null, name: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen)
  } finally {
    server.close()
  }
}

test('a command pointed at another server never sends the session, and says why', async () => {
  await withServer(async (url, seen) => {
    const home = homeWithSession('https://aired.sh')
    const r = await cli(['whoami', '--api-url', url], { HOME: home })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stderr, /Not sending your aired session to http:\/\/127\.0\.0\.1:\d+: you signed in on https:\/\/aired\.sh/)
    assert.match(r.stderr, /--force-session/)
    assert.ok(seen.every((req) => req.headers['aired-session'] === undefined), 'no request carried the session')
    // The same through AIRED_API_URL.
    const env = await cli(['whoami'], { HOME: home, AIRED_API_URL: url })
    assert.match(env.stderr, /Not sending your aired session/)
    assert.ok(seen.every((req) => req.headers['aired-session'] === undefined))
    // The session itself is kept, for its own server.
    assert.match(readFileSync(join(home, '.config', 'aired', 'session.json'), 'utf-8'), /"apiOrigin":"https:\/\/aired\.sh"/)
  })
})

test('the server the session was made on gets it, and --force-session sends it elsewhere on purpose', async () => {
  await withServer(async (url, seen) => {
    const mine = homeWithSession(new URL(url).origin)
    await cli(['whoami', '--api-url', url], { HOME: mine })
    assert.ok(seen.some((req) => typeof req.headers['aired-session'] === 'string'), 'its own server gets it')
    seen.length = 0
    const other = homeWithSession('https://aired.sh')
    const forced = await cli(['whoami', '--api-url', url, '--force-session'], { HOME: other })
    assert.doesNotMatch(forced.stderr, /Not sending/)
    assert.ok(seen.some((req) => typeof req.headers['aired-session'] === 'string'), '--force-session sends it')
  })
})

test('logout pointed at another server keeps the session and says where it is', async () => {
  const home = homeWithSession('https://aired.sh')
  const r = await cli(['logout', '--api-url', 'http://127.0.0.1:9'], { HOME: home })
  assert.match(r.stdout, /Signed in on https:\/\/aired\.sh, not here/)
  assert.match(readFileSync(join(home, '.config', 'aired', 'session.json'), 'utf-8'), /"jwt"/)
})

test('login saves the server a session was made on', () => {
  const src = readFileSync(join(__dirname, '..', 'src', 'commands', 'login.ts'), 'utf-8')
  assert.equal((src.match(/saveSession\([^)]*, baseUrl\)/g) ?? []).length, 2)
  assert.doesNotMatch(src, /saveSession\((result|data)\.jwt, (result|data)\.user\)/)
})

test('the stdio MCP server applies the same rule to the CLI session', () => {
  const prev = process.env['HOME']
  try {
    process.env['HOME'] = homeWithSession('https://aired.sh')
    assert.equal(typeof readCliSession('https://aired.sh'), 'string')
    assert.equal(readCliSession('https://evil.example'), null)
    assert.equal(readCliSession('http://localhost:8787'), null)
    process.env['HOME'] = homeWithSession()
    assert.equal(typeof readCliSession('https://aired.sh'), 'string', 'older sessions are aired.sh\'s')
    assert.equal(readCliSession('http://localhost:8787'), null)
    process.env['HOME'] = homeWithSession('http://localhost:8787')
    assert.equal(typeof readCliSession('http://localhost:8787/'), 'string')
  } finally {
    if (prev === undefined) delete process.env['HOME']
    else process.env['HOME'] = prev
  }
})
