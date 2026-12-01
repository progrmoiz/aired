import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'

// The Claude Desktop extension (aired.mcpb) always sets AIRED_API_KEY from an
// optional field: blank when it's left empty, and some app versions pass the
// unfilled "${user_config.api_key}" placeholder. Both must publish anonymously.

/** Publishes one page through dist/mcp.cjs and returns the result and the Authorization header the API saw. */
async function publishWithKey(key: string): Promise<{ result: Record<string, any>; auth: string | undefined; calls: number }> {
  let auth: string | undefined
  let calls = 0
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      if (req.url === '/api/publish' && req.method === 'POST') {
        calls++
        auth = req.headers.authorization
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'pg1', url: 'https://aired.sh/p/pg1', update_token: 'at_x', expiresAt: null, kind: 'html' }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const home = mkdtempSync(join(tmpdir(), 'aired-mcp-key-'))
  const child = spawn(process.execPath, [join(__dirname, '..', 'dist', 'mcp.cjs')], { cwd: home, env: { PATH: process.env['PATH'] ?? '', HOME: home, AIRED_API_URL: url, AIRED_API_KEY: key } })
  try {
    let buf = ''
    const waiting = new Map<number, (v: Record<string, any>) => void>()
    child.stdout.on('data', (d) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        try {
          const msg = JSON.parse(line) as { id?: number }
          if (typeof msg.id === 'number') waiting.get(msg.id)?.(msg as Record<string, any>)
        } catch { /* not JSON */ }
      }
    })
    let id = 0
    const rpc = (method: string, params: unknown) => new Promise<Record<string, any>>((r) => { const n = ++id; waiting.set(n, r); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n') })
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const result = await rpc('tools/call', { name: 'publish_html', arguments: { html: '<h1>hi</h1>' } })
    return { result, auth, calls }
  } finally {
    child.kill()
    server.close()
  }
}

const text = (r: Record<string, any>) => JSON.stringify(r['result']?.['content'] ?? r)

test('the local MCP server publishes anonymously when AIRED_API_KEY is blank', async () => {
  for (const key of ['', '   ']) {
    const { result, auth, calls } = await publishWithKey(key)
    assert.equal(calls, 1, `publish reached the API with key ${JSON.stringify(key)}`)
    assert.equal(auth, undefined)
    assert.doesNotMatch(text(result), /must be an aired API key/)
  }
})

test('the local MCP server publishes anonymously when AIRED_API_KEY is the unfilled ${user_config.api_key} placeholder', async () => {
  const { result, auth, calls } = await publishWithKey('${user_config.api_key}')
  assert.equal(calls, 1)
  assert.equal(auth, undefined)
  assert.doesNotMatch(text(result), /must be an aired API key/)
})

test('the local MCP server still refuses a set but malformed AIRED_API_KEY, and sends a good one', async () => {
  const bad = await publishWithKey('not-a-key')
  assert.equal(bad.calls, 0)
  assert.match(text(bad.result), /must be an aired API key/)
  const good = await publishWithKey('aired_sk_test_0123456789')
  assert.equal(good.auth, 'Bearer aired_sk_test_0123456789')
})
