import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { brandBody, kitLines, readLogoFile, type BrandKit } from '../src/lib/brand-format.ts'

const KIT: BrandKit = {
  id: 'kit1234567890abcd',
  name: 'Acme \u001b[31mCo',
  colors: { primary: '#e11d48', accent: '#f59e0b', background: '#ffffff', text: '#111113', chart: ['#111111'] },
  fonts: { heading: 'Lora', body: 'Inter' },
  footer: '© Acme',
  radius: 8,
  density: 'comfortable',
  logo: { light: { url: 'https://aired.sh/brand/kit1234567890abcd/light?v=abc', type: 'image/svg+xml', bytes: 300, width: null, height: null }, dark: null },
  css: ':root{--brand-primary:#e11d48}',
  fonts_href: 'https://fonts.googleapis.com/css2?family=Lora:wght@400;700&display=swap',
  updated_at: '2026-11-30T00:00:00Z',
}

test('aired brand set: flags become the PUT body; a JSON file goes under them; logo paths are read as base64', () => {
  const read = (p: string) => `B64(${p})`
  assert.deepEqual(brandBody({ name: 'Acme', primary: '#e11d48', chart: '#111, #222 ,', font: 'Inter', footer: '© Acme', radius: '12px', density: 'compact', logo: 'logo.svg', logoDark: false }, null, read), {
    name: 'Acme', primary: '#e11d48', chart: ['#111', '#222'], font: 'Inter', footer: '© Acme', radius: 12, density: 'compact', logo_light: 'B64(logo.svg)', logo_dark: null,
  })
  assert.deepEqual(brandBody({ footer: false }, null, read), { footer: null })
  // A file as `aired brand --json` prints it, with a flag over one colour and one font.
  const body = brandBody({ primary: '#000000', headingFont: 'Lora' }, { name: 'From file', colors: { primary: '#ffffff', accent: '#f59e0b' }, fonts: { heading: 'Inter', body: 'Inter' }, logo_light: 'path/logo.png', logo_dark: 'data:image/png;base64,AAAA', id: 'ignored', css: 'ignored' }, read)
  assert.deepEqual(body, {
    name: 'From file', colors: { accent: '#f59e0b' }, fonts: { body: 'Inter' }, primary: '#000000', heading_font: 'Lora', logo_light: 'B64(path/logo.png)', logo_dark: 'data:image/png;base64,AAAA',
  })
  assert.deepEqual(brandBody({}, null, read), {})
})

test('logo files over 100 KB are refused before they are read', () => {
  let read = false
  assert.throws(() => readLogoFile('big.png', () => { read = true; return Buffer.from('') }, () => 150 * 1024), /150 KB; logos can be at most 100 KB/)
  assert.equal(read, false)
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
  assert.equal(readLogoFile('ok.svg', () => svg, () => svg.length), svg.toString('base64'))
  assert.throws(() => readLogoFile('fake.png', () => Buffer.from('secret'), () => 6), /isn't a PNG, JPEG, WebP or SVG/)
  assert.throws(() => readLogoFile('/home/me/.ssh/id_rsa', () => { read = true; return Buffer.from('') }, () => 6), /must be a \.png/)
  assert.equal(read, false)
  assert.throws(() => readLogoFile('missing.png', () => Buffer.from(''), () => { throw new Error('ENOENT') }), /Can't read the logo file missing\.png/)
})

test('aired brand: the kit for the terminal, with the owner\'s text cleaned of control codes', () => {
  const out = kitLines(KIT).join('\n')
  assert.match(out, /Acme \[31mCo/)
  assert.ok(!out.includes('\u001b[31m'))
  assert.match(out, /Lora \(headings\), Inter \(body\)/)
  assert.match(out, /aired deck\.md --brand/)
  assert.match(kitLines(null).join('\n'), /No brand kit yet/)
})

async function withFakeApi(run: (url: string, seen: Array<{ method: string; path: string; body: unknown; auth: string | undefined }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; body: unknown; auth: string | undefined }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    const text = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null, auth: req.headers.authorization })
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.url === '/api/brand' && req.method === 'GET') return send(200, { kit: KIT })
    if (req.url === '/api/brand' && req.method === 'PUT') {
      const b = JSON.parse(text) as Record<string, unknown>
      if (b.primary === 'red') return send(400, { error: { code: 'invalid_input', message: 'primary must be a hex colour like #4f46e5 or #fff.', field: 'primary' } })
      return send(200, { kit: KIT, warnings: ['Text on background is 1.2:1'], created: true })
    }
    if (req.url === '/api/brand' && req.method === 'DELETE') return send(200, { ok: true, cleared: true })
    if (req.url === '/api/publish' && req.method === 'POST') return send(200, { id: 'pg1', url: 'https://aired.sh/p/pg1', update_token: 'at_x', expiresAt: null, kind: 'doc', brand: { applied: true, kit: 'Acme' } })
    send(404, { error: { code: 'not_found', message: 'Not found' } })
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

test('aired brand end to end: show, set from flags and a logo file, clear needs --yes, and --brand on publish', async () => {
  await withFakeApi(async (url, seen) => {
    const dir = mkdtempSync(join(tmpdir(), 'aired-brand-'))
    const env = { HOME: dir, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1' }
    const show = await cli(['brand'], env)
    assert.equal(show.code, 0, show.stderr)
    assert.equal(JSON.parse(show.stdout).kit.id, KIT.id)

    writeFileSync(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    const set = await cli(['brand', 'set', '--name', 'Acme', '--primary', '#e11d48', '--font', 'Inter', '--logo', join(dir, 'logo.svg'), '--no-footer'], env)
    assert.equal(set.code, 0, set.stderr)
    const sent = seen.at(-1)!
    assert.equal(sent.method, 'PUT')
    assert.equal(sent.auth, 'Bearer aired_sk_test_0123456789')
    assert.deepEqual(sent.body, { name: 'Acme', primary: '#e11d48', font: 'Inter', footer: null, logo_light: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') })
    assert.equal(JSON.parse(set.stdout).created, true)

    writeFileSync(join(dir, 'brand.json'), JSON.stringify({ kit: { name: 'File', colors: { primary: '#111111' } } }))
    assert.equal((await cli(['brand', 'set', join(dir, 'brand.json')], env)).code, 0)
    assert.deepEqual(seen.at(-1)!.body, { name: 'File', colors: { primary: '#111111' } })

    const bad = await cli(['brand', 'set', '--primary', 'red'], env)
    assert.notEqual(bad.code, 0)
    assert.match(bad.stderr + bad.stdout, /hex colour/)
    const before = seen.length
    assert.notEqual((await cli(['brand', 'set'], env)).code, 0, 'nothing to set')
    assert.notEqual((await cli(['brand', 'clear'], env)).code, 0, 'clear needs --yes')
    assert.equal(seen.length, before)
    const clear = await cli(['brand', 'clear', '--yes'], env)
    assert.equal(clear.code, 0, clear.stderr)
    assert.equal(seen.at(-1)!.method, 'DELETE')

    writeFileSync(join(dir, 'doc.md'), '# Hi')
    const pub = await cli([join(dir, 'doc.md'), '--brand', '--no-project'], env)
    assert.equal(pub.code, 0, pub.stderr)
    assert.equal((seen.at(-1)!.body as Record<string, unknown>).brand, true)
    assert.deepEqual(JSON.parse(pub.stdout).brand, { applied: true, kit: 'Acme' })
    // Without --brand, nothing is sent for it.
    await cli([join(dir, 'doc.md'), '--no-project'], env)
    assert.equal((seen.at(-1)!.body as Record<string, unknown>).brand, undefined)
  })
})

test('aired new --brand writes a template that opts in by itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aired-new-'))
  const env = { HOME: dir, NO_COLOR: '1', CI: '1' }
  assert.equal((await cli(['new', 'deck', '--brand'], env, dir)).code, 0)
  assert.match(readFileSync(join(dir, 'deck.md'), 'utf8'), /^---\nbrand: true\ntype: deck\n/)
  assert.equal((await cli(['new', 'one-pager', '--brand'], env, dir)).code, 0)
  const html = readFileSync(join(dir, 'one-pager.html'), 'utf8')
  assert.match(html, /<head>\n<meta name="aired-brand" content="fonts">/)
  assert.match(html, /var\(--brand-primary, /)
  assert.equal((await cli(['new', 'report'], env, dir)).code, 0)
  assert.ok(!readFileSync(join(dir, 'report.md'), 'utf8').includes('brand: true'))
})

/** The bundled stdio MCP server (dist/mcp.cjs), spoken to as raw JSON-RPC lines. */
async function stdioMcp(env: Record<string, string>, calls: Array<{ name: string; arguments: Record<string, unknown> }>, cwd?: string): Promise<Array<Record<string, any>>> {
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [join(__dirname, '..', 'dist', 'mcp.cjs')], { cwd: cwd ?? env['HOME'], env: { PATH: process.env['PATH'] ?? '', ...env } })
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
  const out: Array<Record<string, any>> = []
  out.push(await rpc('tools/list', {}))
  for (const c of calls) out.push(await rpc('tools/call', c))
  child.kill()
  return out
}

test('the local MCP server: get_brand_kit and set_brand_kit, a logo from a file path, brand on publish_html', async () => {
  await withFakeApi(async (url, seen) => {
    const dir = mkdtempSync(join(tmpdir(), 'aired-mcp-brand-'))
    writeFileSync(join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    const env = { HOME: dir, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789' }
    const [list, got, set, pub] = await stdioMcp(env, [
      { name: 'get_brand_kit', arguments: {} },
      { name: 'set_brand_kit', arguments: { primary: '#e11d48', logo_light: join(dir, 'logo.svg') } },
      { name: 'publish_html', arguments: { markdown: '# Hi', brand: true } },
    ])
    const names = (list!.result.tools as Array<{ name: string }>).map((t) => t.name)
    assert.ok(names.includes('get_brand_kit') && names.includes('set_brand_kit'))
    assert.equal(got!.result.structuredContent.kit.id, KIT.id)
    assert.match(got!.result.content[0].text, /--brand-primary/)
    assert.ok(!set!.result.isError, JSON.stringify(set))
    const put = seen.find((s) => s.method === 'PUT')!
    assert.deepEqual(put.body, { primary: '#e11d48', logo_light: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64') })
    assert.equal((seen.find((s) => s.path === '/api/publish')!.body as Record<string, unknown>).brand, true)
    assert.match(pub!.result.content[0].text, /Brand kit applied: "Acme"/)
  })
})

test('the local MCP server never sends a non-image file as a logo', async () => {
  await withFakeApi(async (url, seen) => {
    const dir = mkdtempSync(join(tmpdir(), 'aired-mcp-secret-'))
    writeFileSync(join(dir, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n')
    writeFileSync(join(dir, 'fake.png'), 'not really a png, a secret')
    const env = { HOME: dir, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789' }
    const [, a, b] = await stdioMcp(env, [
      { name: 'set_brand_kit', arguments: { logo_light: join(dir, 'id_rsa') } },
      { name: 'set_brand_kit', arguments: { logo_dark: join(dir, 'fake.png') } },
    ])
    assert.equal(a!.result.isError, true)
    assert.match(a!.result.content[0].text, /\.png, \.jpg, \.webp or \.svg/)
    assert.equal(b!.result.isError, true)
    assert.match(b!.result.content[0].text, /isn't a PNG, JPEG, WebP or SVG/)
    assert.equal(seen.filter((s) => s.method === 'PUT').length, 0, 'nothing was sent')
  })
})

test('the CLI image check is a plain scan: hostile comment runs finish at once', () => {
  const t0 = Date.now()
  assert.throws(() => readLogoFile('x.svg', () => Buffer.from('<!---->'.repeat(2000) + 'x'), () => 14001), /isn't a PNG, JPEG, WebP or SVG/)
  assert.ok(Date.now() - t0 < 200)
  const svg = Buffer.from('<?xml version="1.0"?><!-- a --><svg/>')
  assert.equal(readLogoFile('ok.svg', () => svg, () => svg.length), svg.toString('base64'))
})

test('the local MCP server reads a logo file only from inside the folder it runs in', async () => {
  await withFakeApi(async (url, seen) => {
    const project = mkdtempSync(join(tmpdir(), 'aired-project-'))
    const elsewhere = mkdtempSync(join(tmpdir(), 'aired-elsewhere-'))
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    writeFileSync(join(elsewhere, 'screenshot.svg'), svg)
    writeFileSync(join(project, 'logo.svg'), svg)
    const { symlinkSync } = await import('node:fs')
    symlinkSync(join(elsewhere, 'screenshot.svg'), join(project, 'link.svg'))
    const env = { HOME: project, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789' }
    const [, outside, viaLink, inside] = await stdioMcp(env, [
      { name: 'set_brand_kit', arguments: { logo_light: join(elsewhere, 'screenshot.svg') } },
      { name: 'set_brand_kit', arguments: { logo_light: join(project, 'link.svg') } },
      { name: 'set_brand_kit', arguments: { logo_light: 'logo.svg' } },
    ], project)
    assert.equal(outside!.result.isError, true)
    assert.match(outside!.result.content[0].text, /must be inside .* \(the folder the aired MCP server runs in\)/)
    assert.equal(viaLink!.result.isError, true, 'a link that leaves the folder is refused too')
    assert.ok(!inside!.result.isError, JSON.stringify(inside))
    assert.equal(seen.filter((s) => s.method === 'PUT').length, 1)
  })
})
