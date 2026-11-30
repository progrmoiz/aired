import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { inviteArgs } from '../src/lib/workspace-store.ts'

test('aired workspace invite arguments: an email or --link, and a role that exists', () => {
  assert.deepEqual(inviteArgs('Jun@Acme.com', {}), { ok: true, email: 'jun@acme.com', role: 'member' })
  assert.deepEqual(inviteArgs(undefined, { link: true, role: 'viewer' }), { ok: true, email: null, role: 'viewer' })
  assert.equal(inviteArgs('jun@acme.com', { link: true }).ok, false)
  assert.equal(inviteArgs(undefined, {}).ok, false)
  assert.equal(inviteArgs('jun@acme.com', { role: 'owner' }).ok, false, 'Owners are made by promotion, not invite')
  assert.equal(inviteArgs('not-an-email', {}).ok, false)
})

type Seen = { method: string; path: string; body: string; workspace: string | undefined; session: string | undefined; auth: string | undefined }

async function withFakeApi(run: (url: string, seen: Seen[]) => Promise<void>) {
  const seen: Seen[] = []
  const read = (req: IncomingMessage) => new Promise<Buffer>((r) => { const parts: Buffer[] = []; req.on('data', (d: Buffer) => parts.push(d)); req.on('end', () => r(Buffer.concat(parts))) })
  const list = { workspaces: [{ id: 'personal', kind: 'personal', slug: 'personal', name: 'Personal', role: 'owner', plan: null }, { id: 'ws_3', kind: 'team', slug: 'acme', name: 'Acme', role: 'admin', plan: 'team' }], team_enabled: true }
  const server = createServer(async (req, res) => {
    const body = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: body.toString(), workspace: req.headers['x-aired-workspace'] as string | undefined, session: req.headers['aired-session'] as string | undefined, auth: req.headers.authorization })
    const send = (status: number, b: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (req.url === '/api/workspaces' && req.method === 'GET') return send(200, list)
    if (req.url === '/api/workspaces' && req.method === 'POST') return send(201, { id: 'ws_4', kind: 'team', slug: 'new-co', name: 'New Co', role: 'owner', plan: 'team' })
    if (req.url === '/api/workspaces/ws_3/invites' && req.method === 'POST') {
      const b = JSON.parse(body.toString()) as { email?: string; role: string }
      return send(201, b.email ? { id: 'inv_1', kind: 'email', email: b.email, role: b.role } : { id: 'inv_2', kind: 'link', role: b.role, url: 'https://aired.sh/dashboard#join=at_x', expires_at: '2026-12-08T00:00:00Z' })
    }
    if (req.url?.startsWith('/api/me/pages')) return send(200, { pages: [], cursor: null })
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

function homeWithSession(apiOrigin: string): string {
  const home = mkdtempSync(join(tmpdir(), 'aired-ws-'))
  const dir = join(home, '.config', 'aired')
  mkdirSync(dir, { recursive: true })
  const payload = Buffer.from(JSON.stringify({ sub: '7', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
  const session = { jwt: `eyJhbGciOiJIUzI1NiJ9.${payload}.c2ln`, user: { id: 7, login: 'sam', email: null, name: null }, savedAt: new Date().toISOString(), apiOrigin }
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ session }))
  return home
}

test('aired workspace end to end: list, use, then every call carries the workspace; invite; back to personal', async () => {
  await withFakeApi(async (url, seen) => {
    const home = homeWithSession(url)
    const env = { HOME: home, AIRED_API_URL: url }
    const ls = await cli(['workspace', 'list', '--json'], env)
    assert.equal(ls.code, 0, ls.stderr)
    assert.equal(JSON.parse(ls.stdout).current, 'personal')
    assert.equal(seen.at(-1)!.workspace, undefined, 'personal sends no header')

    const nope = await cli(['workspace', 'use', 'globex'], env)
    assert.notEqual(nope.code, 0, 'not a member')

    const use = await cli(['workspace', 'use', 'acme', '--json'], env)
    assert.equal(use.code, 0, use.stderr)
    assert.equal(JSON.parse(use.stdout).current, 'ws_3')

    const list = await cli(['list', '--json'], env)
    assert.equal(list.code, 0, list.stderr)
    assert.equal(seen.at(-1)!.path.startsWith('/api/me/pages'), true)
    assert.equal(seen.at(-1)!.workspace, 'ws_3', 'the page list is the team\'s')

    const inv = await cli(['workspace', 'invite', 'jun@acme.com', '--role', 'viewer', '--json'], env)
    assert.equal(inv.code, 0, inv.stderr)
    assert.deepEqual(JSON.parse(seen.at(-1)!.body), { role: 'viewer', email: 'jun@acme.com' })
    const link = await cli(['workspace', 'invite', '--link'], env)
    assert.equal(link.code, 0, link.stderr)
    assert.match(link.stdout, /#join=at_x/)

    // An API key keeps its own workspace: the stored choice isn't sent with it.
    const withKey = await cli(['list', '--json'], { ...env, AIRED_API_KEY: 'aired_sk_test_0123456789' })
    assert.equal(withKey.code, 0, withKey.stderr)
    // AIRED_WORKSPACE wins for one command.
    await cli(['list', '--json'], { ...env, AIRED_WORKSPACE: 'other' })
    assert.equal(seen.at(-1)!.workspace, 'other')

    const back = await cli(['workspace', 'use', 'personal'], env)
    assert.equal(back.code, 0, back.stderr)
    await cli(['list', '--json'], env)
    assert.equal(seen.at(-1)!.workspace, undefined)

    const create = await cli(['workspace', 'create', 'New Co', '--json'], env)
    assert.equal(create.code, 0, create.stderr)
    assert.deepEqual(JSON.parse(seen.at(-1)!.body), { name: 'New Co' })
  })
})

test('aired workspace create and invite need a signed-in session, not just a key', async () => {
  await withFakeApi(async (url, seen) => {
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-ws-')), AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789' }
    const before = seen.length
    assert.notEqual((await cli(['workspace', 'create', 'X'], env)).code, 0)
    assert.notEqual((await cli(['workspace', 'invite', 'a@b.co', '--workspace', 'acme'], env)).code, 0)
    assert.equal(seen.length, before, 'stopped before the API')
  })
})
