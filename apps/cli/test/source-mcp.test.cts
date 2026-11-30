import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sourceBody, toolRows, toolsBody } from '../src/lib/source-flags.ts'

// aired source --kind mcp, aired source tools and aired source connect: the
// flags as the API's body, and the built CLI against a fake aired API.

test('aired source add --kind mcp: server, tool, arguments, result and how it signs in', () => {
  const none = sourceBody({ name: 'issues', kind: 'mcp', server: 'https://mcp.example.com/mcp', tool: 'list_issues', args: '{"team":"ENG"}', result: 'structured' })
  assert.deepEqual(none, { kind: 'mcp', name: 'issues', config: { server: 'https://mcp.example.com/mcp', tool: 'list_issues', arguments: { team: 'ENG' }, result: 'structured', auth: 'none' } })
  const tok = sourceBody({ name: 'i', kind: 'mcp', server: 'https://mcp.example.com/mcp', tool: 't', tokenEnv: 'LIN' }, { LIN: 'lin_api_x' })
  assert.deepEqual(tok.config, { server: 'https://mcp.example.com/mcp', tool: 't', auth: 'token' })
  assert.deepEqual(tok.secrets, { token: 'lin_api_x' })
  const hdr = sourceBody({ name: 'i', kind: 'mcp', server: 'https://mcp.example.com/mcp', tool: 't', header: ['X-Api-Key: k1'] })
  assert.equal((hdr.config as Record<string, unknown>).auth, 'token')
  assert.deepEqual(hdr.secrets, { 'header:X-Api-Key': 'k1' })
  const oauth = sourceBody({ name: 'i', kind: 'mcp', server: 'https://mcp.example.com/mcp', tool: 'search', oauth: true, confirmReadOnly: true })
  assert.deepEqual(oauth.config, { server: 'https://mcp.example.com/mcp', tool: 'search', auth: 'oauth', confirm_read_only: true })
  const con = sourceBody({ name: 'i', kind: 'mcp', server: 'https://mcp.example.com/mcp', tool: 't', connection: 'con_aaaaaaaaaaaa' })
  assert.deepEqual(con.config, { server: 'https://mcp.example.com/mcp', tool: 't', auth: 'oauth', connection: 'con_aaaaaaaaaaaa' })
  const dir = mkdtempSync(join(tmpdir(), 'aired-mcp-'))
  writeFileSync(join(dir, 'args.json'), '{"limit":5}')
  assert.deepEqual((sourceBody({ kind: 'mcp', server: 'https://m.example.com/mcp', tool: 't', argsFile: join(dir, 'args.json') }).config as Record<string, unknown>).arguments, { limit: 5 })
  assert.throws(() => sourceBody({ kind: 'mcp', server: 'https://m.example.com/mcp', tool: 't', args: '{bad' }), /--args/)
  assert.throws(() => sourceBody({ kind: 'mcp', server: 'https://m.example.com/mcp', tool: 't', oauth: true, token: 'x' }), /not both/)
})

test('aired source tools: the body names the server and its sign-in; rows put read-only tools first', () => {
  assert.deepEqual(toolsBody('https://mcp.example.com/mcp', {}), { server: 'https://mcp.example.com/mcp', auth: 'none' })
  assert.deepEqual(toolsBody('https://mcp.example.com/mcp', { oauth: true }), { server: 'https://mcp.example.com/mcp', auth: 'oauth' })
  assert.deepEqual(toolsBody('https://mcp.example.com/mcp', { token: 't' }), { server: 'https://mcp.example.com/mcp', auth: 'token', secrets: { token: 't' } })
  assert.throws(() => toolsBody(undefined, {}), /--server/)
  const rows = toolRows([
    { name: 'delete_issue', title: null, description: 'Deletes', input_schema: null, read_only: 'no' },
    { name: 'search', title: null, description: 'Search  everything', input_schema: { properties: { q: {} } }, read_only: 'unknown' },
    { name: 'list_issues', title: null, description: 'Lists issues', input_schema: { properties: { team: {}, limit: {} }, required: ['team'] }, read_only: 'yes' },
  ])
  assert.deepEqual(rows.map((r) => [r.tool, r.read_only, r.args]), [
    ['list_issues', 'yes', 'team*, limit'],
    ['search', 'unknown (--confirm-read-only)', 'q'],
    ['delete_issue', 'no (refused)', ''],
  ])
  assert.equal(rows[1]!.description, 'Search everything')
})

/** Run the built CLI against a fake aired API; resolves with stdout, stderr and the exit code. */
function runCli(args: string[], api: string): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((res) => {
    const home = mkdtempSync(join(tmpdir(), 'aired-home-'))
    const child = spawn(process.execPath, [join(__dirname, '..', 'dist', 'cli.cjs'), ...args, '--api-url', api], {
      env: { ...process.env, HOME: home, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', AIRED_NO_UPDATE_CHECK: '1' },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('close', (code) => res({ out, err, code }))
  })
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  let s = ''
  for await (const chunk of req) s += chunk
  return s ? JSON.parse(s) : undefined
}

test('the built CLI: source tools, add --list-tools, add --kind mcp and connect --no-wait call the API as documented', async () => {
  const seen: Array<{ method: string; url: string; body: unknown; auth: string | undefined }> = []
  const server = createServer(async (req, res) => {
    const body = await readBody(req)
    seen.push({ method: req.method!, url: req.url!, body, auth: req.headers.authorization })
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/sources/mcp/tools') {
      res.end(JSON.stringify({ server: { url: 'https://mcp.example.com/mcp', host: 'mcp.example.com', name: 'fake' }, auth: 'none', more: false, tools: [{ name: 'list_issues', title: null, description: 'Lists issues', input_schema: { properties: { team: {} } }, read_only: 'yes' }, { name: 'delete_issue', title: null, description: 'Deletes one', input_schema: null, read_only: 'no' }] }))
    } else if (req.url === '/api/pages/board/sources' && req.method === 'POST') {
      res.statusCode = 201
      res.end(JSON.stringify({ source: { id: 'src_aaaaaaaaaaaa', name: 'issues', summary: 'MCP · mcp.example.com · list_issues', schedule_text: 'Daily at 06:00 UTC' }, run: { status: 'ok', rows: 2, duration_ms: 40 } }))
    } else if (req.url === '/api/sources/connections' && req.method === 'POST') {
      res.statusCode = 201
      res.end(JSON.stringify({ connection: { id: 'con_aaaaaaaaaaaa', server: 'https://mcp.example.com/mcp', host: 'mcp.example.com', status: 'pending', waiting: true, last_error: null }, authorize_url: 'https://auth.example.com/authorize?state=x', expires_at: new Date(Date.now() + 900_000).toISOString() }))
    } else {
      res.statusCode = 404
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'nope' } }))
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const tools = await runCli(['source', 'tools', 'https://mcp.example.com/mcp'], api)
    assert.equal(tools.code, 0, tools.err)
    // Piped, so the CLI answers JSON (its tables are toolRows, above).
    assert.deepEqual(JSON.parse(tools.out).tools.map((t: { name: string; read_only: string }) => [t.name, t.read_only]), [['list_issues', 'yes'], ['delete_issue', 'no']])
    assert.deepEqual(seen.at(-1)!.body, { server: 'https://mcp.example.com/mcp', auth: 'none' })
    assert.equal(seen.at(-1)!.auth, 'Bearer aired_sk_test_0123456789')

    const listed = await runCli(['source', 'add', 'board', '--name', 'issues', '--kind', 'mcp', '--server', 'https://mcp.example.com/mcp', '--list-tools', '--json'], api)
    assert.equal(listed.code, 0, listed.err)
    assert.equal(JSON.parse(listed.out).tools.length, 2)
    assert.equal(seen.at(-1)!.url, '/api/sources/mcp/tools')

    const added = await runCli(['source', 'add', 'board', '--name', 'issues', '--kind', 'mcp', '--server', 'https://mcp.example.com/mcp', '--tool', 'list_issues', '--args', '{"team":"ENG"}', '--schedule', 'daily'], api)
    assert.equal(added.code, 0, added.err)
    assert.equal(JSON.parse(added.out).source.summary, 'MCP · mcp.example.com · list_issues')
    assert.deepEqual(seen.at(-1)!.body, { kind: 'mcp', name: 'issues', config: { server: 'https://mcp.example.com/mcp', tool: 'list_issues', arguments: { team: 'ENG' }, auth: 'none' }, schedule: 'daily' })

    const connect = await runCli(['source', 'connect', 'https://mcp.example.com/mcp', '--no-open', '--no-wait'], api)
    assert.equal(connect.code, 0, connect.err)
    const c = JSON.parse(connect.out)
    assert.equal(c.authorize_url, 'https://auth.example.com/authorize?state=x')
    assert.equal(c.connection.id, 'con_aaaaaaaaaaaa')
    assert.deepEqual(seen.at(-1)!.body, { server: 'https://mcp.example.com/mcp' })
  } finally {
    server.close()
  }
})
