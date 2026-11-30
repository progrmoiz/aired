import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { collectSite, gitignoreRule, isZipPath, zipFiles, zipFolder } from '../src/core/site-zip.ts'

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'aired-site-'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

/** The names and contents in a zip, read back by its central directory. */
function readZip(zip: Uint8Array): Record<string, string> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const end = zip.length - 22
  assert.equal(v.getUint32(end, true), 0x06054b50)
  const count = v.getUint16(end + 10, true)
  let p = v.getUint32(end + 16, true)
  const out: Record<string, string> = {}
  for (let i = 0; i < count; i++) {
    assert.equal(v.getUint32(p, true), 0x02014b50)
    const method = v.getUint16(p + 10, true)
    const comp = v.getUint32(p + 20, true)
    const nameLen = v.getUint16(p + 28, true)
    const local = v.getUint32(p + 42, true)
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen))
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
    const body = zip.subarray(start, start + comp)
    out[name] = new TextDecoder().decode(method === 8 ? inflateRawSync(body) : body)
    p += 46 + nameLen
  }
  return out
}

test('a folder becomes a site: every file, minus dotfiles, node_modules and what .gitignore ignores', async () => {
  const dir = folder({
    'index.html': '<h1>hi</h1>',
    'about.html': '<p>about</p>',
    'assets/app.css': 'body{}',
    'assets/app.js': 'x()',
    '.env': 'SECRET=1',
    '.git/config': '[core]',
    'assets/.DS_Store': 'junk',
    'node_modules/x/index.js': 'module',
    'drafts/wip.html': 'wip',
    'debug.log': 'log',
    'keep.log': 'keep',
    '.gitignore': 'drafts/\n*.log\n!keep.log\n# comment\n',
    'docs/.gitignore': 'private.md\n',
    'docs/private.md': 'p',
    'docs/guide.md': 'g',
  })
  const site = await collectSite(dir)
  assert.deepEqual(site.files.map((f) => f.path), ['about.html', 'assets/app.css', 'assets/app.js', 'docs/guide.md', 'index.html', 'keep.log'])
  const zipped = await zipFolder(dir)
  assert.equal(zipped.files, 6)
  const back = readZip(zipped.zip)
  assert.equal(back['index.html'], '<h1>hi</h1>')
  assert.equal(back['assets/app.css'], 'body{}')
  assert.equal(back['.env'], undefined)
})

test('symlinks are left out and reported', async () => {
  const dir = folder({ 'index.html': 'x', 'real.css': 'y' })
  symlinkSync(join(dir, 'real.css'), join(dir, 'link.css'))
  const zipped = await zipFolder(dir)
  assert.deepEqual(zipped.symlinks, ['link.css'])
  assert.deepEqual(Object.keys(readZip(zipped.zip)).sort(), ['index.html', 'real.css'])
})

test('a folder without index.html at its top is refused with a plain reason', async () => {
  const dir = folder({ 'site/index.html': 'x' })
  await assert.rejects(() => zipFolder(dir), /no index\.html at the top/)
})

test('the same files make the same zip, so watch can tell nothing changed', async () => {
  const files = [{ path: 'index.html', data: new TextEncoder().encode('<h1>same</h1>'.repeat(50)) }]
  assert.deepEqual(zipFiles(files), zipFiles(files))
  // Text is deflated; already-compressed bytes that wouldn't shrink are stored.
  const big = readZip(zipFiles(files))
  assert.equal(big['index.html'], '<h1>same</h1>'.repeat(50))
})

test('gitignore rules: anchors, folders, globs and negation', () => {
  const m = (line: string, path: string, base = '') => gitignoreRule(line, base)?.re.test(path) ?? false
  assert.equal(m('*.log', 'a/b/c.log'), true)
  assert.equal(m('/build', 'build'), true)
  assert.equal(m('/build', 'src/build'), false)
  assert.equal(m('docs/*.md', 'docs/a.md'), true)
  assert.equal(m('docs/*.md', 'x/docs/a.md'), false)
  assert.equal(m('**/temp', 'a/b/temp'), true)
  assert.equal(m('a/**/z', 'a/b/c/z'), true)
  assert.equal(m('secret.txt', 'secret.txt', 'docs'), false)
  assert.equal(m('secret.txt', 'docs/secret.txt', 'docs'), true)
  assert.equal(gitignoreRule('!keep.log', '')?.negate, true)
  assert.equal(gitignoreRule('dist/', '')?.dirOnly, true)
  assert.equal(gitignoreRule('# x', ''), null)
  assert.equal(gitignoreRule('   ', ''), null)
})

test('isZipPath', () => {
  assert.equal(isZipPath('site.zip'), true)
  assert.equal(isZipPath('SITE.ZIP'), true)
  assert.equal(isZipPath('site.html'), false)
})

test('secrets and project config stay out by default; source maps come in with includeMaps', async () => {
  const dir = folder({
    'index.html': 'x',
    'app.js': 'x',
    'app.js.map': '{}',
    'package.json': '{}',
    'pnpm-lock.yaml': 'x',
    'server.key': 'k',
    'cert.pem': 'p',
    'db.sql': 'x',
    'my-secrets.json': '{}',
    'credentials.json': '{}',
    'service-account-prod.json': '{}',
    'data/users.sqlite': 'x',
  })
  const site = await collectSite(dir)
  assert.deepEqual(site.files.map((f) => f.path), ['app.js', 'index.html'])
  assert.deepEqual(site.secretLike.sort(), ['app.js.map', 'cert.pem', 'credentials.json', 'data/users.sqlite', 'db.sql', 'my-secrets.json', 'package.json', 'pnpm-lock.yaml', 'server.key', 'service-account-prod.json'])
  const withMaps = await collectSite(dir, { includeMaps: true })
  assert.ok(withMaps.files.some((f) => f.path === 'app.js.map'))
})

test('git ignores apply from the repository root down, with .git/info/exclude', async () => {
  const repo = folder({
    '.git/info/exclude': 'local-notes.html\n',
    '.gitignore': '*.draft.html\nsite/private/\n',
    'site/.gitignore': 'tmp/\n',
    'site/index.html': 'x',
    'site/plan.draft.html': 'draft',
    'site/local-notes.html': 'notes',
    'site/private/a.html': 'p',
    'site/tmp/b.html': 't',
    'site/ok/c.html': 'c',
  })
  const site = await collectSite(join(repo, 'site'))
  assert.deepEqual(site.files.map((f) => f.path), ['index.html', 'ok/c.html'])
})

test('a build output git ignores as a whole is published as it is', async () => {
  const repo = folder({
    '.git/HEAD': 'ref',
    '.gitignore': 'dist\n*.log\n',
    'dist/index.html': 'x',
    'dist/assets/app.js': 'y',
    'dist/debug.log': 'z',
  })
  const site = await collectSite(join(repo, 'dist'))
  assert.deepEqual(site.files.map((f) => f.path), ['assets/app.js', 'debug.log', 'index.html'])
})

test('unreferencedFiles follows pages, stylesheets and scripts from index.html', async () => {
  const { unreferencedFiles } = await import('../src/core/site-zip.ts')
  const e = new TextEncoder()
  const f = (path: string, text: string) => ({ path, data: e.encode(text) })
  const files = [
    f('index.html', '<link rel=stylesheet href="css/app.css"><script type="module" src="./js/main.js"></script><a href="about">About</a><img srcset="img/a.png 1x, img/b.png 2x">'),
    f('about.html', '<a href="../docs/">docs</a>'),
    f('docs/index.html', '<p>docs</p>'),
    f('css/app.css', '@font-face{src:url(../fonts/f.woff2)} @import "extra.css";'),
    f('css/extra.css', ''),
    f('fonts/f.woff2', ''),
    f('js/main.js', "import { x } from './dep.js'; fetch('../data/list.json')"),
    f('js/dep.js', ''),
    f('data/list.json', '[]'),
    f('img/a.png', ''),
    f('img/b.png', ''),
    f('favicon.ico', ''),
    f('notes/todo.txt', 'private'),
    f('drafts/old.html', 'old'),
  ]
  assert.deepEqual(unreferencedFiles(files), ['notes/todo.txt', 'drafts/old.html'])
})

test('a folder that is not a build output with loose files is refused without a terminal, unless --yes', async () => {
  const { guardSite } = await import('../src/lib/site-format.ts')
  const dir = folder({ 'index.html': '<a href="a.html">a</a>', 'a.html': 'a', 'notes.txt': 'private' })
  const site = await zipFolder(dir)
  assert.deepEqual(site.unreferenced, ['notes.txt'])
  await assert.rejects(() => guardSite(site, dir, { build: false, yes: false, json: true }), /nothing in index\.html links to \(notes\.txt\).*--yes/)
  assert.equal(await guardSite(site, dir, { build: false, yes: true, json: true }), true)
  assert.equal(await guardSite(site, dir, { build: true, yes: false, json: true }), true, 'a build output goes up as it is')
  const tidy = await zipFolder(folder({ 'index.html': '<a href="a.html">a</a>', 'a.html': 'a' }))
  assert.equal(await guardSite(tidy, dir, { build: false, yes: false, json: true }), true)
})
