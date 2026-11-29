import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { detectPackageManager, detectProjectBuild, findBuildOutput, missingOutputMessage } from '../src/core/build.ts'
import { ignoredProjectPath } from '../src/core/watch-paths.ts'

/** A project folder made of the given files. Each folder gets a .git so lockfile lookup stops there. */
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'aired-build-'))
  mkdirSync(join(dir, '.git'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}

const pkg = (scripts: Record<string, string>, deps: Record<string, string> = {}, devDeps: Record<string, string> = {}) =>
  JSON.stringify({ name: 'x', scripts, dependencies: deps, devDependencies: devDeps })

test('a folder without a build script is not a project', () => {
  assert.equal(detectProjectBuild(project({ 'index.html': '<p>hi</p>' })), null)
  assert.equal(detectProjectBuild(project({ 'package.json': pkg({ test: 'node --test' }) })), null)
  assert.equal(detectProjectBuild(project({ 'package.json': '{ not json' })), null)
})

test('Vite', () => {
  const b = detectProjectBuild(project({ 'package.json': pkg({ build: 'tsc -b && vite build' }, { react: '^19' }, { vite: '^7' }) }))!
  assert.equal(b.framework, 'vite')
  assert.equal(b.frameworkName, 'Vite')
  assert.deepEqual(b.outDirs, ['dist'])
  assert.deepEqual(b.command, ['npm', 'run', 'build'])
  assert.equal(b.problem, null)
  const custom = detectProjectBuild(
    project({ 'package.json': pkg({ build: 'vite build' }, {}, { vite: '^7' }), 'vite.config.ts': "export default { build: { outDir: './public-build' } }" }),
  )!
  assert.deepEqual(custom.outDirs, ['public-build', 'dist'])
})

test('Create React App builds for the site root', () => {
  const b = detectProjectBuild(project({ 'package.json': pkg({ build: 'react-scripts build' }, { 'react-scripts': '5' }) }))!
  assert.equal(b.framework, 'create-react-app')
  assert.deepEqual(b.outDirs, ['build'])
  assert.equal(b.env['PUBLIC_URL'], '/')
})

test('Next.js: static export works, a server build is refused', () => {
  const exported = detectProjectBuild(
    project({ 'package.json': pkg({ build: 'next build' }, { next: '15' }), 'next.config.mjs': "export default { output: 'export' }" }),
  )!
  assert.equal(exported.framework, 'next')
  assert.equal(exported.problem, null)
  assert.deepEqual(exported.outDirs, ['out'])
  const server = detectProjectBuild(project({ 'package.json': pkg({ build: 'next build' }, { next: '15' }), 'next.config.ts': 'export default {}' }))!
  assert.match(server.problem!, /builds for a server.*output: 'export'/)
})

test('Astro: static works, server output is refused', () => {
  const stat = detectProjectBuild(project({ 'package.json': pkg({ build: 'astro build' }, { astro: '5' }), 'astro.config.mjs': 'export default {}' }))!
  assert.equal(stat.framework, 'astro')
  assert.equal(stat.problem, null)
  assert.deepEqual(stat.outDirs, ['dist', 'dist/client'])
  const ssr = detectProjectBuild(
    project({ 'package.json': pkg({ build: 'astro build' }, { astro: '5', '@astrojs/node': '9' }), 'astro.config.mjs': "export default { output: 'server' }" }),
  )!
  assert.match(ssr.problem!, /renders pages on a server/)
})

test('SvelteKit: adapter-static works, other adapters are refused', () => {
  const stat = detectProjectBuild(
    project({
      'package.json': pkg({ build: 'vite build' }, {}, { '@sveltejs/kit': '2', '@sveltejs/adapter-static': '3', vite: '7' }),
      'svelte.config.js': "import adapter from '@sveltejs/adapter-static'\nexport default { kit: { adapter: adapter({ pages: 'site' }) } }",
    }),
  )!
  assert.equal(stat.framework, 'sveltekit')
  assert.equal(stat.problem, null)
  assert.deepEqual(stat.outDirs, ['site', 'build'])
  const auto = detectProjectBuild(
    project({
      'package.json': pkg({ build: 'vite build' }, {}, { '@sveltejs/kit': '2', '@sveltejs/adapter-auto': '3', vite: '7' }),
      'svelte.config.js': "import adapter from '@sveltejs/adapter-auto'",
    }),
  )!
  assert.match(auto.problem!, /@sveltejs\/adapter-auto, which needs a server/)
})

test('Nuxt needs generate', () => {
  assert.match(detectProjectBuild(project({ 'package.json': pkg({ build: 'nuxt build' }, { nuxt: '3' }) }))!.problem!, /nuxi generate/)
  assert.equal(detectProjectBuild(project({ 'package.json': pkg({ build: 'nuxt generate' }, { nuxt: '3' }) }))!.problem, null)
})

test('any other build script looks in dist, build and out', () => {
  const b = detectProjectBuild(project({ 'package.json': pkg({ build: 'node scripts/build.js' }) }))!
  assert.equal(b.framework, 'other')
  assert.deepEqual(b.outDirs, ['dist', 'build', 'out'])
  assert.match(missingOutputMessage(b), /no index\.html in dist\/, build\/, out\//)
})

test('package manager comes from the lockfile', () => {
  const scripts = { build: 'vite build' }
  assert.equal(detectPackageManager(project({ 'package.json': pkg(scripts), 'pnpm-lock.yaml': '' })), 'pnpm')
  assert.equal(detectPackageManager(project({ 'package.json': pkg(scripts), 'yarn.lock': '' })), 'yarn')
  assert.equal(detectPackageManager(project({ 'package.json': pkg(scripts), 'bun.lockb': '' })), 'bun')
  assert.equal(detectPackageManager(project({ 'package.json': pkg(scripts), 'bun.lock': '' })), 'bun')
  assert.equal(detectPackageManager(project({ 'package.json': pkg(scripts), 'package-lock.json': '{}' })), 'npm')
  assert.equal(detectPackageManager(project({ 'package.json': pkg(scripts) })), 'npm')
  // No lockfile: package.json's packageManager field.
  assert.equal(detectPackageManager(project({ 'package.json': JSON.stringify({ packageManager: 'yarn@4.1.0' }) })), 'yarn')
  // A workspace package uses the root's lockfile.
  const root = project({ 'pnpm-lock.yaml': '', 'apps/web/package.json': pkg(scripts) })
  const b = detectProjectBuild(join(root, 'apps', 'web'))!
  assert.equal(b.packageManager, 'pnpm')
  assert.deepEqual(b.command, ['pnpm', 'run', 'build'])
})

test('dependencies count as installed from a workspace root too', () => {
  const root = project({ 'pnpm-lock.yaml': '', 'apps/web/package.json': pkg({ build: 'vite build' }) })
  assert.equal(detectProjectBuild(join(root, 'apps', 'web'))!.installed, false)
  mkdirSync(join(root, 'node_modules'))
  assert.equal(detectProjectBuild(join(root, 'apps', 'web'))!.installed, true)
})

test('findBuildOutput picks the first output folder with an index.html', () => {
  const dir = project({ 'package.json': pkg({ build: 'x' }), 'dist/app.js': '', 'build/index.html': '<p>built</p>' })
  assert.equal(findBuildOutput(detectProjectBuild(dir)!), join(dir, 'build'))
  assert.equal(findBuildOutput(detectProjectBuild(project({ 'package.json': pkg({ build: 'x' }) }))!), null)
})

test('watching a project ignores its output and cache folders', () => {
  const outDirs = ['dist']
  assert.equal(ignoredProjectPath('dist/assets/index.js', outDirs), true)
  assert.equal(ignoredProjectPath('node_modules/.vite/deps/react.js', outDirs), true)
  assert.equal(ignoredProjectPath('.svelte-kit/output/x.js', outDirs), true)
  assert.equal(ignoredProjectPath('node_modules/.tmp/tsconfig.app.tsbuildinfo', outDirs), true)
  assert.equal(ignoredProjectPath('build/client/index.html', ['build/client']), true)
  assert.equal(ignoredProjectPath('src/App.tsx', outDirs), false)
  assert.equal(ignoredProjectPath('index.html', outDirs), false)
})
