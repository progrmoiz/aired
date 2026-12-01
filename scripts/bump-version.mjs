#!/usr/bin/env node
// Sets the release version everywhere it's written, or checks that it is.
//
//   node scripts/bump-version.mjs 1.19.0        set an exact version
//   node scripts/bump-version.mjs patch|minor|major
//   node scripts/bump-version.mjs --check 1.19.0   exit 1 unless every spot says 1.19.0
//                                                (the release workflow runs this on the tag)
//
// Setting a version also copies apps/cli/skills into the Claude Code plugin, so
// the plugin's skills match the release. --check fails if they don't.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, staleSkills, syncSkills } from './sync-plugin-skills.mjs'

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const esc = (v) => v.replace(/\./g, '\\.')
const re = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const MCP_VERSION = /(name: "aired",\s*version: ")([^"]+)(",)/

/** Every place the version lives: how to read it and how to set it. */
const SPOTS = [
  json('apps/cli/package.json'),
  json('server.json'),
  json('plugins/aired/.claude-plugin/plugin.json'),
  // The plugin runs this exact npm version, so installing it never pulls a
  // release the plugin wasn't published with.
  pinned('plugins/aired/.claude-plugin/plugin.json', /("aired@)([^"]+)(")/g),
  pinned('plugins/aired/commands/publish.md', /(aired@)(\d[^\s`]*)()/g),
  {
    file: 'apps/worker/src/routes/mcp.ts',
    read: (s) => s.match(MCP_VERSION)?.[2],
    write: (s, v) => s.replace(MCP_VERSION, `$1${v}$3`),
  },
  {
    // The test that pins the three versions above: its title, two plain
    // strings and one regex with escaped dots.
    file: 'apps/worker/test/docs-agent-tools.test.ts',
    read: (s) => {
      const title = s.match(/test\("the CLI, its MCP server and the registry entry say ([^"]+)"/)?.[1]
      const plain = [...s.matchAll(/\)\.version, "([^"]+)"\)/g)].map((m) => m[1])
      const regex = s.match(/version: "((?:\d+\\\.){2}\d+[^"]*)",\//)?.[1]?.replace(/\\\./g, '.')
      const all = [title, ...plain, regex]
      return all.length === 4 && all.every((v) => v !== undefined && v === title) ? title : `mixed (${all.join(', ')})`
    },
    write: (s, v, old) => s
      .replace(new RegExp(re(esc(old)), 'g'), esc(v))
      .replace(new RegExp(`(say |\\.version, ")${re(old)}`, 'g'), `$1${v}`),
  },
]

function json(file) {
  return {
    file,
    read: (s) => JSON.parse(s).version,
    write: (s, v) => s.replace(/("version":\s*")[^"]+(")/, `$1${v}$2`),
  }
}

/** Every `aired@<version>` match of `pattern` in `file`; reads as one version only if they all agree. */
function pinned(file, pattern) {
  return {
    file,
    label: `${file} (aired@ pins)`,
    read: (s) => {
      const all = [...s.matchAll(pattern)].map((m) => m[2])
      if (all.length === 0) return undefined
      return all.every((v) => v === all[0]) ? all[0] : `mixed (${all.join(', ')})`
    },
    // Each pattern has three groups: before, the version, after.
    write: (s, v) => s.replace(pattern, (_m, before, _old, after) => `${before}${v}${after}`),
  }
}

const read = (f) => readFileSync(join(ROOT, f), 'utf8')
const current = () => SPOTS.map((spot) => ({ file: spot.label ?? spot.file, path: spot.file, version: spot.read(read(spot.file)) }))

function next(from, kind) {
  const [maj, min, pat] = from.split('-')[0].split('.').map(Number)
  if (kind === 'major') return `${maj + 1}.0.0`
  if (kind === 'minor') return `${maj}.${min + 1}.0`
  return `${maj}.${min}.${pat + 1}`
}

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

const args = process.argv.slice(2)
if (args[0] === '--check') {
  const want = (args[1] ?? '').replace(/^v/, '')
  if (!SEMVER.test(want)) fail(`Usage: bump-version.mjs --check <version>. Got "${args[1] ?? ''}"`)
  const wrong = current().filter((s) => s.version !== want)
  const stale = staleSkills()
  for (const s of wrong) console.error(`${s.file} says ${s.version ?? '(no version found)'}, expected ${want}`)
  if (stale.length > 0) console.error(`plugins/aired/skills differs from apps/cli/skills: ${stale.join(', ')}`)
  if (wrong.length > 0 || stale.length > 0) fail(`Not ready to release ${want}. Run: node scripts/bump-version.mjs ${want}`)
  console.log(`Every version spot says ${want}, and the plugin's skills match.`)
  process.exit(0)
}

const arg = args[0]
if (!arg) fail('Usage: bump-version.mjs <version|patch|minor|major> | --check <version>')
const now = current()
const from = now[0].version
const missing = now.filter((s) => s.version === undefined)
if (missing.length > 0) fail(`Couldn't find the version in ${missing.map((s) => s.file).join(', ')}`)
const to = ['patch', 'minor', 'major'].includes(arg) ? next(from, arg) : arg.replace(/^v/, '')
if (!SEMVER.test(to)) fail(`"${arg}" isn't a version like 1.19.0, or patch, minor or major`)

for (const spot of SPOTS) {
  const before = read(spot.file)
  const old = spot.read(before)
  const after = spot.write(before, to, old)
  if (spot.read(after) !== to) fail(`Couldn't set the version in ${spot.file}`)
  writeFileSync(join(ROOT, spot.file), after)
  console.log(`${spot.label ?? spot.file}: ${old} → ${to}`)
}
syncSkills()
console.log('plugins/aired/skills: copied from apps/cli/skills')
console.log(`\nNext: commit and push, then push a tag to release (docs/releasing.md):\n  git commit -am "Release ${to}"\n  git push origin main\n  git tag aired-v${to} && git push origin aired-v${to}`)
