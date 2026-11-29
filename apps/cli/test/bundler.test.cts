import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { bundleDirectory, inspectOutput } from '../src/core/bundler.ts'

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'aired-bundle-'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

const SPRITE = '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="github-icon" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></symbol></svg>'
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'

/** What `vite build` writes with the default base '/'. */
const VITE_DIST = {
  'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="modulepreload" href="/assets/vendor-1a2b.js">
    <link rel="manifest" href="/manifest.json">
    <title>app</title>
    <script type="module" crossorigin src="/assets/index-CwOd.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-Dyky.css">
    <script src="https://cdn.example.com/lib@1.0.0/lib.min.js"></script>
  </head>
  <body>
    <div id="root"></div>
    <svg><use href="/icons.svg#github-icon"></use></svg>
  </body>
</html>`,
  'favicon.svg': LOGO,
  'icons.svg': SPRITE,
  'manifest.json': '{"name":"app"}',
  'assets/vendor-1a2b.js': 'export const v = 1',
  'assets/index-CwOd.js': 'const logo=`/assets/react-CHdo.svg`,hero="/assets/hero.png";const icon={href:`/icons.svg#github-icon`};const api="/api/data";console.log("</script>")',
  'assets/index-Dyky.css': '@font-face{font-family:X;src:url(/assets/font-1.woff2) format("woff2")}body{background:url("./bg.png")}.a{background:url(https://cdn.example.com/x.png)}',
  'assets/react-CHdo.svg': LOGO,
  'assets/hero.png': 'PNGDATA',
  'assets/font-1.woff2': 'WOFF2',
  'assets/bg.png': 'BG',
}

test('a Vite build becomes one page with nothing left to fetch from the folder', async () => {
  const html = await bundleDirectory(folder(VITE_DIST))
  assert.match(html, /^<!doctype html>\n/i, 'the doctype is kept')
  assert.doesNotMatch(html, /["'`(]\/assets\//, 'no /assets/ path is left')
  assert.doesNotMatch(html, /href="\/favicon\.svg"/)
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;base64,/)
  assert.doesNotMatch(html, /modulepreload|manifest/, 'preload and manifest links are dropped')
  assert.match(html, /<script type="module" crossorigin="">/)
  assert.match(html, /const logo=`data:image\/svg\+xml;base64,/)
  assert.match(html, /hero="data:image\/png;base64,/)
  assert.match(html, /const api="\/api\/data"/, 'a path that is not a file is left alone')
  assert.match(html, /<\\\/script>/, 'a </script> inside the code is escaped')
  assert.match(html, /src:\s*url\("data:font\/woff2;base64,V09GRjI="\)/, 'fonts from /assets are inlined')
  assert.match(html, /background:\s*url\("data:image\/png;base64,Qkc="\)/, 'CSS images relative to the CSS file are inlined')
  assert.match(html, /url\(https:\/\/cdn\.example\.com\/x\.png\)/)
  assert.match(html, /<script src="https:\/\/cdn\.example\.com\/lib@1\.0\.0\/lib\.min\.js"><\/script>/, 'a CDN script keeps its src')
  // The sprite: in the page once, and both uses point at the symbol.
  assert.equal((html.match(/<symbol id="github-icon"/g) ?? []).length, 1)
  assert.match(html, /<body>\s*<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" aria-hidden="true"/)
  assert.match(html, /<use href="#github-icon">/)
  assert.match(html, /href:`#github-icon`/)
})

test('a plain folder still bundles as before', async () => {
  const html = await bundleDirectory(
    folder({
      'index.html': '<html><head><link rel="stylesheet" href="style.css"></head><body><img src="img/a.png"><script src="app.js?v=2"></script></body></html>',
      'style.css': 'p{color:red}',
      'img/a.png': 'A',
      'app.js': 'console.log(1)',
    }),
  )
  assert.match(html, /<style>p \{\n  color: red;\n\}<\/style>|<style>p\{color:red\}<\/style>/)
  assert.match(html, /<img src="data:image\/png;base64,QQ=="/)
  assert.match(html, /<script>console\.log\(1\)<\/script>/)
})

test('a missing local script is left as a tag instead of failing the bundle', async () => {
  const html = await bundleDirectory(folder({ 'index.html': '<html><body><script src="/gone.js"></script></body></html>' }))
  assert.match(html, /<script src="\/gone\.js"><\/script>/)
})

test('files outside the folder are never read', async () => {
  const parent = folder({ 'secret.txt': 'SECRET', 'site/index.html': '<html><body><img src="../secret.txt"><script>const a="/../secret.txt"</script></body></html>' })
  const html = await bundleDirectory(join(parent, 'site'))
  assert.doesNotMatch(html, /U0VDUkVU/)
})

test('inspectOutput reports extra pages and chunks loaded later', async () => {
  const dir = folder({
    'index.html': '<html><head><script type="module" src="/assets/index.js"></script></head></html>',
    'about.html': '',
    '404.html': '',
    'assets/index.js': '',
    'assets/Settings-3f.js': '',
  })
  assert.deepEqual(await inspectOutput(dir), { otherPages: ['about.html'], lazyScripts: ['assets/Settings-3f.js'] })
  assert.deepEqual(await inspectOutput(folder(VITE_DIST)), { otherPages: [], lazyScripts: ['assets/vendor-1a2b.js'] })
})
