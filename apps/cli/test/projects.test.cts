import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { projectsArgs } from '../src/lib/projects-format.ts'

test('aired projects arguments: each verb, and the mistakes caught before any request', () => {
  assert.deepEqual(projectsArgs([]), { ok: true, kind: 'list' })
  assert.deepEqual(projectsArgs(['ls']), { ok: true, kind: 'list' })
  assert.deepEqual(projectsArgs(['new', '  Client work ']), { ok: true, kind: 'new', name: 'Client work' })
  assert.deepEqual(projectsArgs(['add', 'Acme', 'abc', 'def', 'abc']), { ok: true, kind: 'add', name: 'Acme', ids: ['abc', 'def'] })
  assert.deepEqual(projectsArgs(['rename', 'Old', 'New']), { ok: true, kind: 'rename', from: 'Old', to: 'New' })
  assert.deepEqual(projectsArgs(['delete', 'Old']), { ok: true, kind: 'delete', name: 'Old' })
  for (const bad of [['new'], ['new', ' '], ['add', 'Acme'], ['add', 'Acme', 'not an id!'], ['rename', 'Old'], ['delete'], ['frobnicate'], ['list', 'extra']]) {
    assert.equal(projectsArgs(bad).ok, false, bad.join(' '))
  }
  assert.equal(projectsArgs(['add', 'X', ...Array.from({ length: 201 }, (_, i) => `p${i}`)]).ok, false)
})

async function withFakeApi(run: (url: string, seen: Array<{ method: string; path: string; body: unknown }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; body: unknown }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    const text = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null })
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url === '/api/me/projects' && req.method === 'GET') return send(200, { projects: [{ name: 'Acme', count: 2 }, { name: 'Client \u001b[31mBeta', count: 0 }] })
    if (req.url === '/api/me/projects' && req.method === 'POST') return send(201, { name: 'Client work', created: true })
    if (req.url === '/api/me/pages/move') return send(200, { project: 'Acme', moved: [{ id: 'abc', from: null }], skipped: ['zzz'] })
    if (req.url === '/api/me/projects/Old%20one' && req.method === 'PATCH') return send(200, { from: 'Old one', name: 'New', moved: 3 })
    if (req.url === '/api/me/projects/Old%20one' && req.method === 'DELETE') return send(200, { name: 'Old one', moved: 3 })
    send(404, { error: { code: 'not_found', message: 'Project not found' } })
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

test('aired projects end to end: list, new, add, rename, delete', async () => {
  await withFakeApi(async (url, seen) => {
    const env = { HOME: mkdtempSync(join(tmpdir(), 'aired-projects-')), AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1' }

    const list = await cli(['projects'], env)
    assert.equal(list.code, 0, list.stderr)
    // Piped (an agent): JSON.
    assert.deepEqual(JSON.parse(list.stdout).projects[0], { name: 'Acme', count: 2 })

    const made = await cli(['projects', 'new', 'Client work'], env)
    assert.equal(made.code, 0, made.stderr)
    assert.deepEqual(seen.at(-1), { method: 'POST', path: '/api/me/projects', body: { name: 'Client work' } })
    assert.deepEqual(JSON.parse(made.stdout), { name: 'Client work', created: true })

    const moved = await cli(['projects', 'add', 'Acme', 'abc', 'zzz'], env)
    assert.equal(moved.code, 0, moved.stderr)
    assert.deepEqual(seen.at(-1), { method: 'POST', path: '/api/me/pages/move', body: { ids: ['abc', 'zzz'], project: 'Acme' } })
    assert.deepEqual(JSON.parse(moved.stdout).skipped, ['zzz'])

    const renamed = await cli(['projects', 'rename', 'Old one', 'New'], env)
    assert.equal(renamed.code, 0, renamed.stderr)
    assert.deepEqual(seen.at(-1), { method: 'PATCH', path: '/api/me/projects/Old%20one', body: { name: 'New' } })

    const deleted = await cli(['projects', 'delete', 'Old one', '--json'], env)
    assert.equal(deleted.code, 0, deleted.stderr)
    assert.deepEqual(JSON.parse(deleted.stdout), { name: 'Old one', moved: 3 })

    const before = seen.length
    assert.notEqual((await cli(['projects', 'add', 'Acme'], env)).code, 0)
    assert.equal(seen.length, before, 'a mistake never reaches the API')
    const missing = await cli(['projects', 'delete', 'Nope'], env)
    assert.notEqual(missing.code, 0)
    assert.match(missing.stderr + missing.stdout, /Project not found/)
  })
})

test('aired projects needs sign-in', async () => {
  const r = await cli(['projects'], { HOME: mkdtempSync(join(tmpdir(), 'aired-projects-')), AIRED_API_URL: 'http://127.0.0.1:9', NO_COLOR: '1', CI: '1' })
  assert.notEqual(r.code, 0)
  assert.match(r.stderr + r.stdout, /aired login/)
})
