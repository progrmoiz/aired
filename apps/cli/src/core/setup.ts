import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join, relative } from 'node:path'

/**
 * `aired setup`: find the AI tools on this computer and add aired's MCP
 * server to each one's config. Everything here is pure or takes a SetupEnv,
 * so it can run against a fake home folder in tests.
 */

export type ToolId = 'claude-code' | 'claude-desktop' | 'cursor' | 'vscode' | 'windsurf' | 'codex' | 'gemini'

/** local: `npx -y aired@latest --mcp` on this computer. hosted: https://aired.sh/mcp/account, signed in through the app. */
export type Transport = 'local' | 'hosted'

export const LOCAL_COMMAND = 'npx'
export const LOCAL_ARGS = ['-y', 'aired@latest', '--mcp']
export const HOSTED_URL = 'https://aired.sh/mcp/account'
/** Claude's "Add custom connector" dialog with aired filled in, the same link aired.sh/connect uses. */
export const CLAUDE_CONNECTOR_LINK =
  'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=aired&connectorUrl=https%3A%2F%2Faired.sh%2Fmcp%2Faccount'
export const SERVER_NAME = 'aired'

export interface SetupEnv {
  home: string
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  /** Full path of a command on PATH, or null. */
  which(bin: string): string | null
  /** Where macOS apps are installed (/Applications). */
  applications: string
}

/** The real computer. */
export function systemEnv(): SetupEnv {
  const env = process.env
  return {
    home: env['HOME'] ?? env['USERPROFILE'] ?? '',
    platform: process.platform,
    env,
    applications: '/Applications',
    which: (bin) => {
      const exts = process.platform === 'win32' ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';') : ['']
      for (const dir of (env['PATH'] ?? '').split(delimiter)) {
        if (dir === '') continue
        for (const ext of exts) {
          const full = join(dir, bin + ext)
          try {
            if (statSync(full).isFile()) return full
          } catch {
            // not here
          }
        }
      }
      return null
    },
  }
}

/** The folder apps keep their settings in: ~/Library/Application Support, %APPDATA%, ~/.config. */
function appData(e: SetupEnv): string {
  if (e.platform === 'darwin') return join(e.home, 'Library', 'Application Support')
  if (e.platform === 'win32') return e.env['APPDATA'] ?? join(e.home, 'AppData', 'Roaming')
  return e.env['XDG_CONFIG_HOME'] ?? join(e.home, '.config')
}

/** How a tool's config file holds MCP servers. */
type ConfigFormat =
  | { kind: 'json'; key: 'mcpServers' | 'servers'; entry: (t: Transport) => Record<string, unknown> }
  | { kind: 'toml' }

export interface ToolDef {
  id: ToolId
  name: string
  /** What aired.sh/connect points each tool at: chat apps sign in on the hosted server, coding tools run it locally and share `aired login`. */
  defaultTransport: Transport
  /** Where it's installed, or null. */
  detect(e: SetupEnv): string | null
  /** The config file aired is added to. */
  configPath(e: SetupEnv): string
  format: ConfigFormat
  /** Transports this tool's config file can take. Claude Desktop's file only runs local servers; hosted ones are added in the app. */
  fileTransports: Transport[]
  /** Its skills folder, when it reads skills. */
  skillsDir?(e: SetupEnv): string
}

const stdio = () => ({ command: LOCAL_COMMAND, args: [...LOCAL_ARGS] })

function firstExisting(paths: string[]): string | null {
  return paths.find((p) => existsSync(p)) ?? null
}

/** A path with the home folder shown as ~. */
export function tilde(e: SetupEnv, path: string): string {
  const rel = relative(e.home, path)
  return e.home !== '' && !rel.startsWith('..') && rel !== path ? join('~', rel) : path
}

export const TOOLS: ToolDef[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    defaultTransport: 'local',
    detect: (e) => (e.which('claude') !== null ? '`claude` on PATH' : firstExisting([join(e.home, '.claude.json'), join(e.home, '.claude')]) ? 'found ~/.claude' : null),
    configPath: (e) => join(e.home, '.claude.json'),
    format: {
      kind: 'json',
      key: 'mcpServers',
      entry: (t) => (t === 'hosted' ? { type: 'http', url: HOSTED_URL } : { type: 'stdio', ...stdio(), env: {} }),
    },
    fileTransports: ['local', 'hosted'],
    skillsDir: (e) => join(e.home, '.claude', 'skills'),
  },
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    defaultTransport: 'hosted',
    detect: (e) => {
      const dir = join(appData(e), 'Claude')
      if (existsSync(dir)) return `found ${tilde(e, dir)}`
      const app = join(e.applications, 'Claude.app')
      if (e.platform === 'darwin' && existsSync(app)) return `found ${app}`
      return null
    },
    configPath: (e) => join(appData(e), 'Claude', 'claude_desktop_config.json'),
    format: { kind: 'json', key: 'mcpServers', entry: () => stdio() },
    fileTransports: ['local'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    defaultTransport: 'local',
    detect: (e) =>
      existsSync(join(e.home, '.cursor'))
        ? 'found ~/.cursor'
        : e.which('cursor') !== null
          ? '`cursor` on PATH'
          : e.platform === 'darwin' && existsSync(join(e.applications, 'Cursor.app'))
            ? `found ${join(e.applications, 'Cursor.app')}`
            : null,
    configPath: (e) => join(e.home, '.cursor', 'mcp.json'),
    format: { kind: 'json', key: 'mcpServers', entry: (t) => (t === 'hosted' ? { url: HOSTED_URL } : stdio()) },
    fileTransports: ['local', 'hosted'],
  },
  {
    id: 'vscode',
    name: 'VS Code (Copilot)',
    defaultTransport: 'local',
    detect: (e) => {
      const dir = join(appData(e), 'Code', 'User')
      if (existsSync(dir)) return `found ${tilde(e, dir)}`
      return e.which('code') !== null ? '`code` on PATH' : null
    },
    configPath: (e) => join(appData(e), 'Code', 'User', 'mcp.json'),
    format: { kind: 'json', key: 'servers', entry: (t) => (t === 'hosted' ? { type: 'http', url: HOSTED_URL } : { type: 'stdio', ...stdio() }) },
    fileTransports: ['local', 'hosted'],
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    defaultTransport: 'local',
    detect: (e) =>
      existsSync(join(e.home, '.codeium', 'windsurf')) ? 'found ~/.codeium/windsurf' : e.which('windsurf') !== null ? '`windsurf` on PATH' : null,
    configPath: (e) => join(e.home, '.codeium', 'windsurf', 'mcp_config.json'),
    format: { kind: 'json', key: 'mcpServers', entry: (t) => (t === 'hosted' ? { serverUrl: HOSTED_URL } : stdio()) },
    fileTransports: ['local', 'hosted'],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    defaultTransport: 'local',
    detect: (e) => (e.which('codex') !== null ? '`codex` on PATH' : existsSync(codexHome(e)) ? `found ${tilde(e, codexHome(e))}` : null),
    configPath: (e) => join(codexHome(e), 'config.toml'),
    format: { kind: 'toml' },
    fileTransports: ['local', 'hosted'],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    defaultTransport: 'local',
    detect: (e) => (e.which('gemini') !== null ? '`gemini` on PATH' : existsSync(join(e.home, '.gemini', 'settings.json')) ? 'found ~/.gemini/settings.json' : null),
    configPath: (e) => join(e.home, '.gemini', 'settings.json'),
    format: { kind: 'json', key: 'mcpServers', entry: (t) => (t === 'hosted' ? { httpUrl: HOSTED_URL } : stdio()) },
    fileTransports: ['local', 'hosted'],
  },
]

function codexHome(e: SetupEnv): string {
  return e.env['CODEX_HOME'] ?? join(e.home, '.codex')
}

const TOOL_ALIASES: Record<string, ToolId> = {
  claude: 'claude-code',
  'claude-code': 'claude-code',
  claudecode: 'claude-code',
  desktop: 'claude-desktop',
  'claude-desktop': 'claude-desktop',
  cursor: 'cursor',
  vscode: 'vscode',
  'vs-code': 'vscode',
  code: 'vscode',
  copilot: 'vscode',
  'github-copilot': 'vscode',
  windsurf: 'windsurf',
  codex: 'codex',
  'codex-cli': 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
}

/** Turns `--tool cursor,vscode` (or repeated --tool) into tool ids. Throws on a name it doesn't know. */
export function parseToolNames(values: string[]): ToolId[] {
  const out: ToolId[] = []
  for (const value of values) {
    for (const raw of value.split(',')) {
      const name = raw.trim().toLowerCase()
      if (name === '') continue
      const id = TOOL_ALIASES[name]
      if (id === undefined) {
        throw new Error(`Unknown tool '${raw.trim()}'. Use one of: ${TOOLS.map((t) => t.id).join(', ')}`)
      }
      if (!out.includes(id)) out.push(id)
    }
  }
  return out
}

// ── Config merging ──────────────────────────────────────────────────────────

/** Is this server entry aired's, whatever it's called? */
export function isAiredEntry(value: unknown): boolean {
  const text = JSON.stringify(value ?? '')
  if (/aired\.sh\/mcp/.test(text)) return true
  const v = value as { args?: unknown }
  const args = Array.isArray(v?.args) ? (v.args as unknown[]).map(String) : []
  return args.includes('--mcp') && args.some((a) => /^aired(@.*)?$/.test(a))
}

/** Strips // and /* comments and trailing commas, for reading a JSONC file. Strings are left alone. */
export function stripJsonComments(text: string): string {
  let out = ''
  let i = 0
  let inString = false
  while (i < text.length) {
    const c = text[i]!
    const next = text[i + 1]
    if (inString) {
      out += c
      if (c === '\\') {
        out += next ?? ''
        i += 2
        continue
      }
      if (c === '"') inString = false
      i++
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      i++
    } else if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
    } else {
      out += c
      i++
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

export interface MergeResult {
  /** The new file text when aired was added; null when nothing changes. */
  text: string | null
  /** The name aired is already listed under, when it is. */
  existing: string | null
  /** Why the file can't be changed safely. */
  error: string | null
}

function indentOf(text: string): string {
  const m = /\n([ \t]+)"/.exec(text)
  return m?.[1] ?? '  '
}

/**
 * Adds aired under `key` in a JSON config, keeping every other server and
 * setting. Returns text: null when aired is already there (under any name),
 * so running twice changes nothing. Files with comments are only read: they'd
 * lose the comments if rewritten, so the caller shows what to add by hand.
 */
export function mergeJsonServer(original: string | null, key: string, entry: Record<string, unknown>, name = SERVER_NAME): MergeResult {
  if (original === null || original.trim() === '') {
    return { text: JSON.stringify({ [key]: { [name]: entry } }, null, 2) + '\n', existing: null, error: null }
  }
  let data: unknown
  let strict = true
  try {
    data = JSON.parse(original)
  } catch {
    strict = false
    try {
      data = JSON.parse(stripJsonComments(original))
    } catch {
      return { text: null, existing: null, error: "isn't valid JSON, so it was left alone" }
    }
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { text: null, existing: null, error: "isn't a JSON object, so it was left alone" }
  }
  const obj = data as Record<string, unknown>
  const servers = obj[key]
  if (servers !== undefined && (servers === null || typeof servers !== 'object' || Array.isArray(servers))) {
    return { text: null, existing: null, error: `has a "${key}" that isn't an object, so it was left alone` }
  }
  const list = (servers ?? {}) as Record<string, unknown>
  for (const [serverName, value] of Object.entries(list)) {
    if (serverName === name || isAiredEntry(value)) return { text: null, existing: serverName, error: null }
  }
  if (!strict) return { text: null, existing: null, error: 'has comments, which rewriting would drop, so it was left alone' }
  obj[key] = { ...list, [name]: entry }
  const eol = original.endsWith('\n') ? '\n' : ''
  return { text: JSON.stringify(obj, null, indentOf(original)) + eol, existing: null, error: null }
}

/** The `[mcp_servers.aired]` table for Codex's config.toml. */
export function tomlBlock(t: Transport, name = SERVER_NAME): string {
  if (t === 'hosted') return `[mcp_servers.${name}]\nurl = "${HOSTED_URL}"\n`
  return `[mcp_servers.${name}]\ncommand = "${LOCAL_COMMAND}"\nargs = [${LOCAL_ARGS.map((a) => `"${a}"`).join(', ')}]\n`
}

/**
 * Adds aired to a Codex config.toml by appending its table, which leaves
 * every other line as it was. Nothing changes when an `[mcp_servers.*]`
 * table (or an inline `aired = {...}`) already points at aired.
 */
export function mergeTomlServer(original: string | null, t: Transport, name = SERVER_NAME): MergeResult {
  const text = original ?? ''
  let table: string | null = null
  const bodies = new Map<string, string[]>()
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line)
    if (header !== null) {
      table = header[1]!.trim()
      continue
    }
    if (table === null) continue
    if (table === 'mcp_servers') {
      const inline = /^\s*"?([\w-]+)"?\s*=\s*(.*)$/.exec(line)
      if (inline !== null && (inline[1] === name || /aired\.sh\/mcp|"aired(@[^"]*)?"/.test(inline[2] ?? ''))) {
        return { text: null, existing: inline[1]!, error: null }
      }
      continue
    }
    const sub = /^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([\w-]+))/.exec(table)
    if (sub !== null) {
      const server = sub[1] ?? sub[2] ?? sub[3]!
      bodies.set(server, [...(bodies.get(server) ?? []), line])
    }
  }
  for (const [server, lines] of bodies) {
    const body = lines.join('\n')
    if (server === name || /aired\.sh\/mcp/.test(body) || (/"aired(@[^"]*)?"/.test(body) && /"--mcp"/.test(body))) {
      return { text: null, existing: server, error: null }
    }
  }
  const sep = text === '' ? '' : text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'
  return { text: text + sep + tomlBlock(t, name), existing: null, error: null }
}

// ── Planning ────────────────────────────────────────────────────────────────

export type ChangeAction = 'add' | 'update' | 'skip' | 'manual' | 'error'

export interface Change {
  tool: ToolId
  kind: 'mcp' | 'skill'
  action: ChangeAction
  /** One line in plain words. */
  summary: string
  transport?: Transport
  /** The file this writes. */
  path?: string
  /** The backup made before writing it. */
  backup?: string
  /** The command it runs instead of editing the file itself (Claude Code's `claude mcp add`). */
  command?: string[]
  /** A page to open, for a tool aired can't be added to from here. */
  url?: string
  /** Exactly what's added: the server entry or TOML table. */
  snippet?: string
  /** Skill files copied: [from, to]. */
  files?: Array<[string, string]>
}

export interface ToolPlan {
  id: ToolId
  name: string
  found: boolean
  via: string | null
  changes: Change[]
}

export interface PlanOptions {
  /** Only these tools. Named tools are set up even when they weren't found. */
  only?: ToolId[]
  /** Use this transport for every tool instead of each one's default. */
  transport?: Transport
  /** The skills folder shipped with the CLI (contains aired/SKILL.md), or null to skip skills. */
  skillsSource: string | null
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return null
  }
}

/** The first `<file>.bak` (then .bak.2, .bak.3, ...) that doesn't exist yet: an older backup is never overwritten. */
export function backupPath(path: string): string {
  if (!existsSync(`${path}.bak`)) return `${path}.bak`
  for (let i = 2; ; i++) if (!existsSync(`${path}.bak.${i}`)) return `${path}.bak.${i}`
}

function describeTransport(t: Transport): string {
  return t === 'hosted' ? HOSTED_URL : `${LOCAL_COMMAND} ${LOCAL_ARGS.join(' ')}`
}

function claudeCommand(t: Transport): string[] {
  return t === 'hosted'
    ? ['claude', 'mcp', 'add', '--scope', 'user', '--transport', 'http', SERVER_NAME, HOSTED_URL]
    : ['claude', 'mcp', 'add', '--scope', 'user', SERVER_NAME, '--', LOCAL_COMMAND, ...LOCAL_ARGS]
}

function mcpChange(tool: ToolDef, e: SetupEnv, transport: Transport): Change {
  const path = tool.configPath(e)
  const shown = tilde(e, path)
  if (!tool.fileTransports.includes(transport)) {
    // Claude Desktop: hosted servers are added in the app, as aired.sh/connect shows.
    return {
      tool: tool.id,
      kind: 'mcp',
      action: 'manual',
      transport,
      url: CLAUDE_CONNECTOR_LINK,
      summary: `Add aired as a connector in Claude: open the link, check it says ${HOSTED_URL}, click Add, then sign in. It works in Claude on the web, desktop and phone.`,
    }
  }
  const original = readOrNull(path)
  const merged =
    tool.format.kind === 'toml' ? mergeTomlServer(original, transport) : mergeJsonServer(original, tool.format.key, tool.format.entry(transport))
  const snippet =
    tool.format.kind === 'toml'
      ? tomlBlock(transport)
      : `"${tool.format.key}": { "${SERVER_NAME}": ${JSON.stringify(tool.format.entry(transport))} }`
  if (merged.existing !== null) {
    return { tool: tool.id, kind: 'mcp', action: 'skip', transport, path, summary: `aired is already in ${shown} (as "${merged.existing}")` }
  }
  if (merged.error !== null || merged.text === null) {
    return { tool: tool.id, kind: 'mcp', action: 'error', transport, path, snippet, summary: `${shown} ${merged.error ?? 'could not be read'}. Add this by hand: ${snippet}` }
  }
  const change: Change = {
    tool: tool.id,
    kind: 'mcp',
    action: 'add',
    transport,
    path,
    snippet,
    summary: `Add aired (${describeTransport(transport)}) to ${shown}`,
  }
  if (original !== null) change.backup = backupPath(path)
  // Claude Code keeps ~/.claude.json open and rewrites it, so its own CLI makes the change when it's there.
  if (tool.id === 'claude-code' && e.which('claude') !== null) change.command = claudeCommand(transport)
  return change
}

function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, base))
    else if (entry.isFile()) out.push(relative(base, full))
  }
  return out.sort()
}

/** The skills shipped with the CLI: folders in `source` with a SKILL.md. */
export function listSkills(source: string): string[] {
  try {
    return readdirSync(source, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(source, d.name, 'SKILL.md')))
      .map((d) => d.name)
      .sort()
  } catch {
    return []
  }
}

function skillChanges(tool: ToolDef, e: SetupEnv, source: string): Change[] {
  const target = tool.skillsDir!(e)
  const changes: Change[] = []
  for (const skill of listSkills(source)) {
    const to = join(target, skill)
    const shown = tilde(e, to)
    let linked = false
    try {
      linked = lstatSync(to).isSymbolicLink()
    } catch {
      linked = false
    }
    if (linked) {
      changes.push({ tool: tool.id, kind: 'skill', action: 'skip', path: to, summary: `Skill ${skill}: ${shown} is a link (installed with \`npx skills add\`), left as it is` })
      continue
    }
    const files: Array<[string, string]> = []
    for (const rel of walkFiles(join(source, skill))) {
      const from = join(source, skill, rel)
      const dest = join(to, rel)
      if (readOrNull(dest) !== readFileSync(from, 'utf-8')) files.push([from, dest])
    }
    if (files.length === 0) {
      changes.push({ tool: tool.id, kind: 'skill', action: 'skip', path: to, summary: `Skill ${skill} is up to date in ${shown}` })
    } else if (existsSync(to)) {
      changes.push({ tool: tool.id, kind: 'skill', action: 'update', path: to, files, summary: `Update skill ${skill} in ${shown} (${files.length} file${files.length === 1 ? '' : 's'}; old ones kept as .bak)` })
    } else {
      changes.push({ tool: tool.id, kind: 'skill', action: 'add', path: to, files, summary: `Install skill ${skill} to ${shown}` })
    }
  }
  return changes
}

/** What setup would do for each tool. Reads files; changes nothing. */
export function planSetup(e: SetupEnv, options: PlanOptions): ToolPlan[] {
  const plans: ToolPlan[] = []
  for (const tool of TOOLS) {
    if (options.only !== undefined && options.only.length > 0 && !options.only.includes(tool.id)) continue
    const via = tool.detect(e)
    const asked = options.only?.includes(tool.id) === true
    const plan: ToolPlan = { id: tool.id, name: tool.name, found: via !== null, via, changes: [] }
    if (via !== null || asked) {
      plan.changes.push(mcpChange(tool, e, options.transport ?? tool.defaultTransport))
      if (tool.skillsDir !== undefined && options.skillsSource !== null) plan.changes.push(...skillChanges(tool, e, options.skillsSource))
    }
    plans.push(plan)
  }
  return plans
}

/** Changes that do something (add, update, or a link to open). */
export function actionable(plans: ToolPlan[]): Change[] {
  return plans.flatMap((p) => p.changes).filter((c) => c.action === 'add' || c.action === 'update' || c.action === 'manual')
}

// ── Applying ────────────────────────────────────────────────────────────────

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.aired-tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

/**
 * Makes one change. The config is read again first, so a server added since
 * the plan isn't lost and aired isn't added twice; the old file is copied to
 * its .bak before anything is written. `manual` changes are left to the caller.
 */
export function applyChange(change: Change, e: SetupEnv): Change {
  if (change.action !== 'add' && change.action !== 'update') return change
  if (change.kind === 'skill') {
    for (const [from, to] of change.files ?? []) {
      mkdirSync(dirname(to), { recursive: true })
      if (existsSync(to)) copyFileSync(to, backupPath(to))
      copyFileSync(from, to)
    }
    return change
  }
  const tool = TOOLS.find((t) => t.id === change.tool)!
  const fresh = mcpChange(tool, e, change.transport ?? tool.defaultTransport)
  if (fresh.action !== 'add') return fresh
  const path = fresh.path!
  if (existsSync(path)) {
    fresh.backup = backupPath(path)
    copyFileSync(path, fresh.backup)
  }
  if (fresh.command !== undefined) {
    const [bin, ...args] = fresh.command
    const run = spawnSync(bin!, args, { encoding: 'utf-8', shell: e.platform === 'win32' })
    if (run.status !== 0) {
      return { ...fresh, action: 'error', summary: `\`${fresh.command.join(' ')}\` failed: ${(run.stderr || run.stdout || String(run.error ?? '')).trim()}` }
    }
    return fresh
  }
  const original = readOrNull(path)
  const merged =
    tool.format.kind === 'toml'
      ? mergeTomlServer(original, fresh.transport!)
      : mergeJsonServer(original, tool.format.key, tool.format.entry(fresh.transport!))
  if (merged.text === null) return { ...fresh, action: 'error', summary: `${path} changed while setting up; run again` }
  writeAtomic(path, merged.text)
  return fresh
}
