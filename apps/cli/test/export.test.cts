import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { downloadTarget, exportBody, exportSummary, formatFromFile, safeServerFilename } from '../src/lib/export-flags.ts'

test('aired export: --format, or the file name, picks the format', () => {
  assert.deepEqual(exportBody({ format: 'png' }), { body: { format: 'png' } })
  assert.deepEqual(exportBody({ out: 'deck.pptx' }), { body: { format: 'pptx' } })
  assert.deepEqual(exportBody({ out: 'slides.zip' }), { body: { format: 'png', slide: 'all' } })
  assert.deepEqual(exportBody({ format: 'zip' }), { body: { format: 'png', slide: 'all' } })
  assert.deepEqual(exportBody({ format: 'markdown' }), { body: { format: 'md' } })
  assert.deepEqual(exportBody({ out: 'notes.MD' }), { body: { format: 'md' } })
  assert.deepEqual(exportBody({ format: 'pdf', out: 'x.bin' }), { body: { format: 'pdf' } }, '--format wins over the name')
  assert.equal(formatFromFile('-'), null)
  assert.equal(formatFromFile('page.txt'), null)
  assert.match((exportBody({}) as { error: string }).error, /Pick a format/)
  assert.match((exportBody({ format: 'docx' }) as { error: string }).error, /Unknown format 'docx'/)
})

test('aired export: options become the API body, and options for another format are refused', () => {
  assert.deepEqual(exportBody({ format: 'png', slide: '3', scale: '1x' }), { body: { format: 'png', slide: 3, scale: 1 } })
  assert.deepEqual(exportBody({ format: 'png', slide: 'ALL' }), { body: { format: 'png', slide: 'all' } })
  assert.deepEqual(exportBody({ format: 'png', full: true, mobile: true }), { body: { format: 'png', full: true, width: 'mobile' } })
  assert.deepEqual(exportBody({ format: 'pptx', editable: true, notes: true, scale: '2' }), { body: { format: 'pptx', mode: 'editable', notes: true, scale: 2 } })
  assert.deepEqual(exportBody({ format: 'pdf', paper: 'Letter', notes: true }), { body: { format: 'pdf', paper: 'letter', notes: true } })
  assert.match((exportBody({ format: 'png', slide: 'two' }) as { error: string }).error, /Invalid --slide/)
  assert.match((exportBody({ format: 'png', slide: '0' }) as { error: string }).error, /Invalid --slide/)
  assert.match((exportBody({ format: 'png', scale: '3' }) as { error: string }).error, /Invalid --scale/)
  assert.match((exportBody({ format: 'pdf', paper: 'a3' }) as { error: string }).error, /Invalid --paper/)
  assert.match((exportBody({ format: 'md', editable: true }) as { error: string }).error, /--editable is for --format pptx/)
  assert.match((exportBody({ format: 'pptx', slide: '2' }) as { error: string }).error, /--slide is for/)
  assert.match((exportBody({ format: 'png', paper: 'a4' }) as { error: string }).error, /--paper is for/)
  assert.match((exportBody({ format: 'html', notes: true }) as { error: string }).error, /--notes is for/)
})

test('aired export: one line saying what was saved', () => {
  const base = { id: 'p', url: 'u', download_url: 'd', expires_at: 'e', filename: 'f', content_type: 'c', kind: 'deck' as const, cached: false, footer: true }
  assert.equal(exportSummary({ ...base, format: 'png', bytes: 2048, slide: 2, slides: 9, pixel_width: 2560, pixel_height: 1440 }), 'slide 2 of 9, 2560×1440 px, 2 KB')
  assert.equal(exportSummary({ ...base, format: 'zip', bytes: 4096, slides: 9 }), '9 slides as PNGs, 4 KB')
  assert.equal(exportSummary({ ...base, format: 'pptx', bytes: 1024, slides: 9, mode: 'editable', editable_slides: 6, notes: true }), '9 slides, 6 as editable text, with speaker notes, 1 KB')
  assert.equal(exportSummary({ ...base, format: 'pptx', bytes: 1024, slides: 1, mode: 'pictures' }), '1 slide as pictures, 1 KB')
  assert.equal(exportSummary({ ...base, format: 'pdf', bytes: 10, pages: 9 }), '9 pages, one slide per page, 1 KB')
  assert.equal(exportSummary({ ...base, kind: 'page', format: 'md', bytes: 300 }), '1 KB')
})

test('a file name from the server is written only when it is a plain, safe name, and never over a file without --force', () => {
  assert.equal(safeServerFilename('q3-review.pptx'), 'q3-review.pptx')
  assert.equal(safeServerFilename('Report_2.v1.md'), 'Report_2.v1.md')
  for (const bad of ['../evil.pptx', 'a/b.png', '/etc/passwd', '..', '.bashrc', 'x..y.png', 'a\\b.png', 'na me.pdf', '', 'é.pdf', 'x'.repeat(151), 42]) {
    assert.equal(safeServerFilename(bad), null, String(bad))
  }
  const none = () => false
  const all = () => true
  assert.deepEqual(downloadTarget(undefined, 'deck.pptx', false, none), { file: 'deck.pptx' })
  assert.match((downloadTarget(undefined, '../x.pptx', false, none) as { error: string }).error, /unsafe file name/)
  assert.match((downloadTarget(undefined, 'deck.pptx', false, all) as { error: string }).error, /already exists.*--force/)
  assert.deepEqual(downloadTarget(undefined, 'deck.pptx', true, all), { file: 'deck.pptx' })
  assert.deepEqual(downloadTarget('../mine.pptx', '../x.pptx', false, all), { file: '../mine.pptx' }, '-o is the user\'s own choice')
})

/** The built CLI against a fake API: what it sends, and the file it writes. */
async function withFakeApi(run: (url: string, seen: Array<{ method: string; path: string; body: unknown; auth: string | undefined }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; body: unknown; auth: string | undefined }> = []
  const read = (req: IncomingMessage) => new Promise<string>((r) => { let s = ''; req.on('data', (d) => (s += d)); req.on('end', () => r(s)) })
  const server = createServer(async (req, res) => {
    const text = await read(req)
    seen.push({ method: req.method!, path: req.url!, body: text ? JSON.parse(text) : null, auth: req.headers.authorization })
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    if (req.method === 'POST' && (req.url === '/api/pages/evil1/export' || req.url === '/api/pages/evil1/pdf')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'evil1', url: `${origin}/p/evil1`, format: 'pptx', download_url: `${origin}/p/deck1/pptx?t=abc`, expires_at: '2026-11-30T12:00:00Z', filename: '../evil.pptx', content_type: 'x', bytes: 7, kind: 'deck', cached: true, footer: false, pages: 1, paper: null, notes: false }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/pages/deck1/export') {
      const body = JSON.parse(text) as { format: string }
      if (body.format === 'html') {
        res.writeHead(422, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_a_deck', message: 'PowerPoint is for decks.' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'deck1', url: `${origin}/p/deck1`, format: 'pptx', download_url: `${origin}/p/deck1/pptx?t=abc`, expires_at: '2026-11-30T12:00:00Z', filename: 'q3-review.pptx', content_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', bytes: 7, kind: 'deck', cached: false, footer: true, slides: 3, mode: 'editable', editable_slides: 2, notes: false, scale: 2 }))
      return
    }
    if (req.method === 'GET' && req.url === '/p/deck1/pptx?t=abc') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end('PK-file')
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen)
  } finally {
    server.close()
  }
}

function cli(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const bin = join(__dirname, '..', 'dist', 'cli.cjs')
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, ...args], { cwd, env: { PATH: process.env['PATH'] ?? '', ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
    })
  })
}

test('aired export end to end: posts the options with the API key, downloads the link, saves the file', async () => {
  await withFakeApi(async (url, seen) => {
    const home = mkdtempSync(join(tmpdir(), 'aired-home-'))
    const dir = mkdtempSync(join(tmpdir(), 'aired-out-'))
    const env = { HOME: home, AIRED_API_URL: url, AIRED_API_KEY: 'aired_sk_test_0123456789', NO_COLOR: '1', CI: '1' }
    const r = await cli(['export', 'deck1', '-o', 'deck.pptx', '--editable'], env, dir)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(readFileSync(join(dir, 'deck.pptx'), 'utf-8'), 'PK-file')
    const saved = JSON.parse(r.stdout) as { file: string; editable_slides: number }
    assert.equal(saved.file, 'deck.pptx', 'piped output is JSON')
    assert.equal(saved.editable_slides, 2)
    const post = seen.find((s) => s.method === 'POST')!
    assert.deepEqual(post.body, { format: 'pptx', mode: 'editable' })
    assert.equal(post.auth, 'Bearer aired_sk_test_0123456789')

    const json = await cli(['export', 'deck1', '--format', 'pptx', '--json'], env, dir)
    assert.equal(json.code, 0, json.stderr)
    assert.equal(JSON.parse(json.stdout).file, 'q3-review.pptx', 'the server names the file when -o is left out')
    assert.ok(existsSync(join(dir, 'q3-review.pptx')))

    const again = await cli(['export', 'deck1', '--format', 'pptx'], env, dir)
    assert.notEqual(again.code, 0, 'the server-named file exists now')
    assert.match(again.stderr + again.stdout, /already exists\. Pass --force/)
    assert.equal((await cli(['export', 'deck1', '--format', 'pptx', '--force'], env, dir)).code, 0)

    for (const cmd of [['export', 'evil1', '--format', 'pptx'], ['pdf', 'evil1']]) {
      const evil = await cli(cmd, env, dir)
      assert.notEqual(evil.code, 0, cmd.join(' '))
      assert.match(evil.stderr + evil.stdout, /unsafe file name/)
    }
    assert.equal(existsSync(join(dir, '..', 'evil.pptx')), false, 'nothing written outside the folder')

    const refused = await cli(['export', 'deck1', '--format', 'html'], env, dir)
    assert.notEqual(refused.code, 0)
    assert.match(refused.stderr + refused.stdout, /PowerPoint is for decks/)

    const bad = await cli(['export', 'deck1', '--format', 'md', '--slide', '2'], env, dir)
    assert.notEqual(bad.code, 0)
    assert.match(bad.stderr + bad.stdout, /--slide is for/)
    assert.equal(seen.filter((s) => s.method === 'POST' && s.path.startsWith('/api/pages/deck1/')).length, 5, 'a bad flag never reaches the API')
  })
})

test('aired export without a token or sign-in says how to get one', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aired-home-'))
  const r = await cli(['export', 'nobody', '--format', 'png'], { HOME: home, AIRED_API_URL: 'http://127.0.0.1:9', NO_COLOR: '1', CI: '1' }, home)
  assert.notEqual(r.code, 0)
  assert.match(r.stderr + r.stdout, /No token found for page 'nobody'/)
})
