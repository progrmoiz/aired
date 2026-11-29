import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  actionable,
  applyChange,
  mergeJsonServer,
  mergeTomlServer,
  parseToolNames,
  planSetup,
  type SetupEnv,
} from '../src/core/setup.ts'

const SKILLS = join(__dirname, '..', 'skills')

function fakeHome(): string {
  return mkdtempSync(join(tmpdir(), 'aired-setup-'))
}

/** A computer with no tools on PATH, so nothing shells out to a real CLI. */
function envFor(home: string, platform: NodeJS.Platform = 'darwin'): SetupEnv {
  return { home, platform, env: {}, which: () => null, applications: join(home, 'Applications') }
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

const CURSOR_FIXTURE = JSON.stringify(
  {
    mcpServers: {
      github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'x' } },
      linear: { url: 'https://mcp.linear.app/sse' },
    },
    otherSetting: true,
  },
  null,
  2,
)

test('mergeJsonServer keeps other servers and settings', () => {
  const r = mergeJsonServer(CURSOR_FIXTURE, 'mcpServers', { command: 'npx', args: ['-y', 'aired@latest', '--mcp'] })
  assert.equal(r.error, null)
  const data = JSON.parse(r.text!)
  assert.deepEqual(Object.keys(data.mcpServers), ['github', 'linear', 'aired'])
  assert.deepEqual(data.mcpServers.github.env, { GITHUB_TOKEN: 'x' })
  assert.equal(data.otherSetting, true)
})

test('mergeJsonServer is a no-op when aired is there, under any name', () => {
  const once = mergeJsonServer(CURSOR_FIXTURE, 'mcpServers', { url: 'https://aired.sh/mcp/account' }).text!
  assert.equal(mergeJsonServer(once, 'mcpServers', { url: 'x' }).text, null)
  const renamed = JSON.stringify({ mcpServers: { publish: { command: 'npx', args: ['aired', '--mcp'] } } })
  assert.deepEqual(mergeJsonServer(renamed, 'mcpServers', {}), { text: null, existing: 'publish', error: null })
  const hosted = JSON.stringify({ servers: { pages: { type: 'http', url: 'https://aired.sh/mcp' } } })
  assert.equal(mergeJsonServer(hosted, 'servers', {}).existing, 'pages')
})

test('mergeJsonServer creates a missing file and a missing key', () => {
  assert.deepEqual(JSON.parse(mergeJsonServer(null, 'servers', { type: 'stdio' }).text!), { servers: { aired: { type: 'stdio' } } })
  assert.deepEqual(JSON.parse(mergeJsonServer('{"theme":"dark"}', 'mcpServers', { a: 1 }).text!), { theme: 'dark', mcpServers: { aired: { a: 1 } } })
})

test('mergeJsonServer leaves files with comments or bad JSON alone', () => {
  const jsonc = '{\n  // my servers\n  "servers": {\n    "x": { "type": "http", "url": "https://x" },\n  }\n}\n'
  const r = mergeJsonServer(jsonc, 'servers', { type: 'stdio' })
  assert.equal(r.text, null)
  assert.match(r.error!, /comments/)
  // ...but still sees aired in one.
  const withAired = jsonc.replace('https://x', 'https://aired.sh/mcp')
  assert.equal(mergeJsonServer(withAired, 'servers', {}).existing, 'x')
  assert.match(mergeJsonServer('{ nope', 'servers', {}).error!, /valid JSON/)
  assert.match(mergeJsonServer('{"mcpServers": []}', 'mcpServers', {}).error!, /isn't an object/)
})

test('mergeJsonServer keeps the file indent and final newline', () => {
  const tabbed = '{\n\t"mcpServers": {}\n}\n'
  assert.equal(mergeJsonServer(tabbed, 'mcpServers', { a: 1 }).text, '{\n\t"mcpServers": {\n\t\t"aired": {\n\t\t\t"a": 1\n\t\t}\n\t}\n}\n')
})

test('mergeTomlServer appends a table and keeps every line', () => {
  const original = 'model = "gpt-5"\n\n[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github"]\n'
  const r = mergeTomlServer(original, 'local')
  assert.ok(r.text!.startsWith(original))
  assert.match(r.text!, /\n\[mcp_servers\.aired\]\ncommand = "npx"\nargs = \["-y", "aired@latest", "--mcp"\]\n$/)
  assert.equal(mergeTomlServer(r.text, 'local').text, null)
  assert.equal(mergeTomlServer(r.text, 'hosted').existing, 'aired')
})

test('mergeTomlServer finds aired under another name or inline', () => {
  assert.equal(mergeTomlServer('[mcp_servers.pages]\nurl = "https://aired.sh/mcp/account"\n', 'local').existing, 'pages')
  assert.equal(mergeTomlServer('[mcp_servers]\naired = { command = "npx" }\n', 'local').existing, 'aired')
  assert.equal(mergeTomlServer('[mcp_servers."aired".env]\nX = "1"\n', 'local').existing, 'aired')
  assert.equal(mergeTomlServer(null, 'hosted').text, '[mcp_servers.aired]\nurl = "https://aired.sh/mcp/account"\n')
})

test('parseToolNames accepts ids, aliases and commas', () => {
  assert.deepEqual(parseToolNames(['cursor,vscode', 'claude', 'gemini-cli']), ['cursor', 'vscode', 'claude-code', 'gemini'])
  assert.throws(() => parseToolNames(['emacs']), /Unknown tool 'emacs'/)
})

test('setup finds tools by their folders and keeps other servers when applied', () => {
  const home = fakeHome()
  const cursor = join(home, '.cursor', 'mcp.json')
  write(cursor, CURSOR_FIXTURE)
  write(join(home, '.codex', 'config.toml'), 'model = "o3"\n')
  mkdirSync(join(home, '.codeium', 'windsurf'), { recursive: true })
  const e = envFor(home)

  const plans = planSetup(e, { skillsSource: null })
  const found = plans.filter((p) => p.found).map((p) => p.id)
  assert.deepEqual(found, ['cursor', 'windsurf', 'codex'])

  for (const change of actionable(plans)) applyChange(change, e)

  const data = JSON.parse(readFileSync(cursor, 'utf-8'))
  assert.deepEqual(Object.keys(data.mcpServers), ['github', 'linear', 'aired'])
  assert.deepEqual(data.mcpServers.aired, { command: 'npx', args: ['-y', 'aired@latest', '--mcp'] })
  assert.equal(readFileSync(`${cursor}.bak`, 'utf-8'), CURSOR_FIXTURE, 'the original is kept as .bak')
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf-8'), /^model = "o3"\n\n\[mcp_servers\.aired\]/)
  assert.equal(readFileSync(join(home, '.codex', 'config.toml.bak'), 'utf-8'), 'model = "o3"\n')
  // Windsurf had no config file: it's created, and there's nothing to back up.
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.codeium', 'windsurf', 'mcp_config.json'), 'utf-8')).mcpServers.aired.command, 'npx')
  assert.equal(existsSync(join(home, '.codeium', 'windsurf', 'mcp_config.json.bak')), false)
})

test('a second run adds nothing and makes no new backups', () => {
  const home = fakeHome()
  const cursor = join(home, '.cursor', 'mcp.json')
  write(cursor, CURSOR_FIXTURE)
  const e = envFor(home)
  for (const change of actionable(planSetup(e, { skillsSource: null }))) applyChange(change, e)
  const after = readFileSync(cursor, 'utf-8')

  const again = planSetup(e, { skillsSource: null })
  assert.equal(actionable(again).length, 0)
  assert.equal(again.find((p) => p.id === 'cursor')!.changes[0]!.action, 'skip')
  for (const change of again.flatMap((p) => p.changes)) applyChange(change, e)
  assert.equal(readFileSync(cursor, 'utf-8'), after)
  assert.equal((after.match(/"aired"/g) ?? []).length, 1)
  assert.deepEqual(readdirSync(join(home, '.cursor')).sort(), ['mcp.json', 'mcp.json.bak'])
})

test('applying re-reads the file, so a server added after the plan is kept', () => {
  const home = fakeHome()
  const cursor = join(home, '.cursor', 'mcp.json')
  write(cursor, CURSOR_FIXTURE)
  const e = envFor(home)
  const [change] = actionable(planSetup(e, { only: ['cursor'], skillsSource: null }))
  const edited = JSON.parse(CURSOR_FIXTURE)
  edited.mcpServers.sentry = { url: 'https://mcp.sentry.dev/mcp' }
  writeFileSync(cursor, JSON.stringify(edited, null, 2))
  applyChange(change!, e)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(cursor, 'utf-8')).mcpServers), ['github', 'linear', 'sentry', 'aired'])
})

test('an older .bak is never overwritten', () => {
  const home = fakeHome()
  const cursor = join(home, '.cursor', 'mcp.json')
  write(cursor, '{}')
  write(`${cursor}.bak`, 'older backup')
  const e = envFor(home)
  for (const change of actionable(planSetup(e, { skillsSource: null }))) applyChange(change, e)
  assert.equal(readFileSync(`${cursor}.bak`, 'utf-8'), 'older backup')
  assert.equal(readFileSync(`${cursor}.bak.2`, 'utf-8'), '{}')
})

test('Claude Desktop gets the connector link by default and a config entry with --transport local', () => {
  const home = fakeHome()
  const desktop = join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  write(desktop, JSON.stringify({ mcpServers: { fs: { command: 'npx', args: ['fs'] } } }))
  const e = envFor(home)
  const hosted = planSetup(e, { only: ['claude-desktop'], skillsSource: null })[0]!.changes[0]!
  assert.equal(hosted.action, 'manual')
  assert.match(hosted.url!, /connectorUrl=https%3A%2F%2Faired\.sh%2Fmcp%2Faccount/)
  assert.equal(applyChange(hosted, e), hosted)
  assert.equal(JSON.parse(readFileSync(desktop, 'utf-8')).mcpServers.aired, undefined)

  const local = planSetup(e, { only: ['claude-desktop'], transport: 'local', skillsSource: null })[0]!.changes[0]!
  assert.equal(local.action, 'add')
  applyChange(local, e)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(desktop, 'utf-8')).mcpServers), ['fs', 'aired'])
})

test('hosted transport writes each tool its own URL key', () => {
  const home = fakeHome()
  const e = envFor(home)
  const only = ['cursor', 'vscode', 'windsurf', 'gemini', 'claude-code'] as const
  for (const change of actionable(planSetup(e, { only: [...only], transport: 'hosted', skillsSource: null }))) applyChange(change, e)
  const read = (p: string) => JSON.parse(readFileSync(join(home, p), 'utf-8'))
  assert.deepEqual(read('.cursor/mcp.json').mcpServers.aired, { url: 'https://aired.sh/mcp/account' })
  assert.deepEqual(read('Library/Application Support/Code/User/mcp.json').servers.aired, { type: 'http', url: 'https://aired.sh/mcp/account' })
  assert.deepEqual(read('.codeium/windsurf/mcp_config.json').mcpServers.aired, { serverUrl: 'https://aired.sh/mcp/account' })
  assert.deepEqual(read('.gemini/settings.json').mcpServers.aired, { httpUrl: 'https://aired.sh/mcp/account' })
  assert.deepEqual(read('.claude.json').mcpServers.aired, { type: 'http', url: 'https://aired.sh/mcp/account' })
})

test('Claude Code uses `claude mcp add` when the CLI is on PATH', () => {
  const home = fakeHome()
  write(join(home, '.claude.json'), '{"numStartups": 3}')
  const e: SetupEnv = { ...envFor(home), which: (bin) => (bin === 'claude' ? '/usr/local/bin/claude' : null) }
  const change = planSetup(e, { only: ['claude-code'], skillsSource: null })[0]!.changes[0]!
  assert.deepEqual(change.command, ['claude', 'mcp', 'add', '--scope', 'user', 'aired', '--', 'npx', '-y', 'aired@latest', '--mcp'])
})

test('skills install into ~/.claude/skills, then are up to date, and a linked skill is left alone', () => {
  const home = fakeHome()
  mkdirSync(join(home, '.claude'), { recursive: true })
  const e = envFor(home)
  const first = planSetup(e, { only: ['claude-code'], skillsSource: SKILLS })[0]!.changes.filter((c) => c.kind === 'skill')
  assert.ok(first.length >= 5)
  assert.ok(first.every((c) => c.action === 'add'))
  for (const c of first) applyChange(c, e)
  assert.equal(readFileSync(join(home, '.claude', 'skills', 'aired', 'SKILL.md'), 'utf-8'), readFileSync(join(SKILLS, 'aired', 'SKILL.md'), 'utf-8'))
  assert.ok(existsSync(join(home, '.claude', 'skills', 'aired', 'references', 'cli.md')))

  const second = planSetup(e, { only: ['claude-code'], skillsSource: SKILLS })[0]!.changes.filter((c) => c.kind === 'skill')
  assert.ok(second.every((c) => c.action === 'skip'))

  // An edited skill file is updated, with the old one kept.
  const edited = join(home, '.claude', 'skills', 'aired-slides', 'SKILL.md')
  writeFileSync(edited, 'old')
  const third = planSetup(e, { only: ['claude-code'], skillsSource: SKILLS })[0]!.changes.find((c) => c.path?.endsWith('aired-slides'))!
  assert.equal(third.action, 'update')
  applyChange(third, e)
  assert.equal(readFileSync(`${edited}.bak`, 'utf-8'), 'old')

  const linkedHome = fakeHome()
  mkdirSync(join(linkedHome, '.claude', 'skills'), { recursive: true })
  symlinkSync(join(SKILLS, 'aired'), join(linkedHome, '.claude', 'skills', 'aired'))
  const linked = planSetup(envFor(linkedHome), { only: ['claude-code'], skillsSource: SKILLS })[0]!.changes.find((c) => c.path?.endsWith(join('skills', 'aired')))!
  assert.equal(linked.action, 'skip')
})

test('aired setup --dry-run prints the changes and writes nothing', () => {
  const home = fakeHome()
  const cursor = join(home, '.cursor', 'mcp.json')
  write(cursor, CURSOR_FIXTURE)
  mkdirSync(join(home, '.claude'), { recursive: true })
  const before = statSync(cursor).mtimeMs
  // aired's own state folder (~/.config/aired) doesn't count: it isn't a tool's config.
  const listing = () =>
    spawnSync('find', [home], { encoding: 'utf-8' })
      .stdout.split('\n')
      .filter((p) => !/\/\.config(\/aired)?$|\/\.config\/aired\//.test(p))
      .sort()
      .join('\n')
  const filesBefore = listing()

  // The built CLI (npm test builds it first): the source imports @aired/core, which only loads as ESM.
  const run = spawnSync(process.execPath, [join(__dirname, '..', 'dist', 'cli.cjs'), 'setup', '--dry-run', '--json'], {
    encoding: 'utf-8',
    // Only node's own folder on PATH: no real claude/codex/gemini CLI gets found or run.
    env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, NODE_OPTIONS: '' },
  })
  assert.equal(run.status, 0, run.stderr)
  const out = JSON.parse(run.stdout)
  assert.equal(out.dry_run, true)
  const cursorPlan = out.tools.find((t: { id: string }) => t.id === 'cursor')
  assert.equal(cursorPlan.changes[0].action, 'add')
  assert.match(cursorPlan.changes[0].snippet, /"aired"/)
  assert.ok(out.tools.find((t: { id: string }) => t.id === 'claude-code').changes.some((c: { kind: string }) => c.kind === 'skill'))

  assert.equal(readFileSync(cursor, 'utf-8'), CURSOR_FIXTURE)
  assert.equal(statSync(cursor).mtimeMs, before)
  assert.equal(listing(), filesBefore, 'no file was created')
})
