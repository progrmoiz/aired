import { readFileSync } from 'node:fs'
import { clean } from './terminal-text.js'

/**
 * aired source's flags as the API's body (routes/sources.ts), and its list
 * as table rows. No imports beyond node:fs and terminal-text (itself import-free), so tests load it directly.
 */

export type SourceView = {
  id: string
  name: string
  summary: string
  status: string
  rows: number | null
  schedule_text: string
  last_ok_at: string | null
  last_error: string | null
  next_run_at: string | null
  secrets: string[]
  columns: string[]
  mcp?: { warnings?: string[] }
  /** Each viewer connects their own account: the owner sees only counts. */
  per_viewer?: { rows_mode: string; viewers: { connected: number; ok: number; error: number; reconnect: number; last_run_at: string | null } }
}

export const KINDS = ['url', 'google_sheet', 'airtable', 'notion', 'github', 'postgres_http', 'mcp'] as const

export interface SourceFlags {
  name?: string
  kind?: string
  description?: string
  url?: string
  format?: string
  header?: string[]
  param?: string[]
  base?: string
  table?: string
  view?: string
  database?: string
  filter?: string
  repo?: string
  resource?: string
  state?: string
  provider?: string
  sql?: string
  select?: string
  token?: string
  tokenEnv?: string
  secret?: string[]
  secretEnv?: string[]
  transform?: string
  transformFile?: string
  schedule?: string
  at?: string
  day?: string
  staleAfter?: string
  run?: boolean
  test?: boolean
  // mcp
  server?: string
  tool?: string
  args?: string
  argsFile?: string
  result?: string
  oauth?: boolean
  connection?: string
  confirmReadOnly?: boolean
  perViewer?: boolean
  viewerRows?: string
  viewerScope?: string
  listTools?: boolean
}

export const collect = (v: string, prev: string[] = []) => [...prev, v]

/** A --stale-after value (30m, 1h, 1d, or seconds) in seconds; 0 or "off" for never; null if it isn't one. */
export function parseStaleAfter(v: string): number | null {
  if (v === 'off' || v === '0') return 0
  const m = /^(\d+)(s|m|h|d)?$/i.exec(v.trim())
  if (!m) return null
  const n = Number(m[1])
  const unit = (m[2] ?? 's').toLowerCase()
  return n * (unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1)
}

function pair(v: string, sep: string, what: string): [string, string] {
  const i = v.indexOf(sep)
  if (i <= 0) throw new Error(`${what} '${v}' should look like name${sep}value`)
  return [v.slice(0, i).trim(), v.slice(i + sep.length).trim()]
}

function json(v: string, what: string): unknown {
  try {
    return JSON.parse(v)
  } catch {
    throw new Error(`${what} isn't valid JSON`)
  }
}

/** The body for POST /api/sources/mcp/tools: the server and how to sign in to it. */
export function toolsBody(server: string | undefined, f: SourceFlags, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  if (!server) throw new Error('Give the MCP server\'s https address (--server)')
  const b = sourceBody({ ...f, kind: 'mcp', server, tool: f.tool ?? 'list' }, env)
  const config = b.config as Record<string, unknown>
  const body: Record<string, unknown> = { server, auth: config.auth }
  if (config.connection) body.connection = config.connection
  if (b.secrets) body.secrets = b.secrets
  return body
}

export type ToolView = { name: string; title: string | null; description: string; input_schema: { properties?: Record<string, unknown>; required?: string[] } | null; read_only: 'yes' | 'no' | 'unknown' }

/** One table row per tool: read-only first, then what it takes. */
export function toolRows(tools: ToolView[]): Record<string, string>[] {
  const order = { yes: 0, unknown: 1, no: 2 }
  return [...tools]
    .sort((a, b) => order[a.read_only] - order[b.read_only])
    .map((t) => {
      const props = Object.keys(t.input_schema?.properties ?? {})
      const req = new Set(t.input_schema?.required ?? [])
      // Names and descriptions are the remote server's text: no control characters reach the terminal.
      return {
        tool: clean(t.name),
        read_only: t.read_only === 'yes' ? 'yes' : t.read_only === 'no' ? 'no (refused)' : 'unknown (--confirm-read-only)',
        args: clean(props.map((p) => (req.has(p) ? `${p}*` : p)).join(', ')).slice(0, 50),
        description: clean((t.description || t.title || '').replace(/\s+/g, ' ')).slice(0, 70),
      }
    })
}

/** The API body for add (or test) from the flags: the kind's config and secrets kept apart. */
export function sourceBody(f: SourceFlags, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const kind = f.kind ?? 'url'
  if (!(KINDS as readonly string[]).includes(kind)) throw new Error(`--kind is one of ${KINDS.join(', ')}`)
  const config: Record<string, unknown> = {}
  const secrets: Record<string, string> = {}
  const token = f.tokenEnv !== undefined ? env[f.tokenEnv] : f.token
  if (f.tokenEnv !== undefined && !token) throw new Error(`$${f.tokenEnv} is empty`)
  for (const h of f.header ?? []) {
    const [k, v] = pair(h, ':', '--header')
    secrets[`header:${k}`] = v
  }
  for (const p of f.param ?? []) {
    const [k, v] = pair(p, '=', '--param')
    secrets[`query:${k}`] = v
  }
  for (const s of f.secret ?? []) {
    const [k, v] = pair(s, '=', '--secret')
    secrets[k] = v
  }
  for (const s of f.secretEnv ?? []) {
    const [k, name] = pair(s, '=', '--secret-env')
    const v = env[name]
    if (!v) throw new Error(`$${name} is empty`)
    secrets[k] = v
  }
  switch (kind) {
    case 'url':
      config.url = f.url
      if (f.format) config.format = f.format
      break
    case 'google_sheet':
      config.url = f.url
      break
    case 'airtable':
      Object.assign(config, { base: f.base, table: f.table, ...(f.view ? { view: f.view } : {}) })
      if (token) secrets.token = token
      break
    case 'notion':
      config.database_id = f.database
      if (f.filter) config.filter = json(f.filter, '--filter')
      if (token) secrets.token = token
      break
    case 'github':
      Object.assign(config, { repo: f.repo, resource: f.resource ?? 'stats', ...(f.state ? { state: f.state } : {}) })
      if (token) secrets.token = token
      break
    case 'mcp': {
      config.server = f.server ?? f.url
      config.tool = f.tool
      if (f.argsFile !== undefined) config.arguments = json(readFileSync(f.argsFile, 'utf8'), '--args-file')
      else if (f.args !== undefined) config.arguments = json(f.args, '--args')
      if (f.result) config.result = f.result
      if (token) secrets.token = token
      const tokenAuth = Object.keys(secrets).some((k) => k === 'token' || k.startsWith('header:'))
      if ((f.oauth || f.connection) && tokenAuth) throw new Error('Use --oauth (a connection) or a token/--header, not both')
      if (f.oauth || f.connection) {
        config.auth = 'oauth'
        if (f.connection) config.connection = f.connection
      } else config.auth = tokenAuth ? 'token' : 'none'
      if (f.confirmReadOnly) config.confirm_read_only = true
      // Each viewer connects their own account (a page shared with named people only).
      if (f.perViewer) {
        if (tokenAuth || f.connection || f.confirmReadOnly) throw new Error('--per-viewer uses each viewer\'s own sign-in: no token, --connection or --confirm-read-only')
        config.auth = 'oauth'
        config.per_viewer = true
        if (f.viewerRows) {
          if (f.viewerRows !== 'private' && f.viewerRows !== 'page') throw new Error("--viewer-rows is private (only aired's own page shows a viewer's rows) or page (the page's code gets them too)")
          config.viewer_rows = f.viewerRows
        }
        if (f.viewerScope) config.scope = f.viewerScope
      } else if (f.viewerRows || f.viewerScope) throw new Error('--viewer-rows and --viewer-scope go with --per-viewer')
      break
    }
    case 'postgres_http':
      config.provider = f.provider
      if (f.provider === 'supabase') {
        Object.assign(config, { url: f.url, table: f.table, ...(f.select ? { select: f.select } : {}), ...(f.filter ? { query: f.filter } : {}) })
        if (token) secrets.key = token
      } else {
        config.sql = f.sql
        if (token) secrets.connection_string = token
      }
      break
  }
  const body: Record<string, unknown> = { kind, config }
  if (f.name !== undefined) body.name = f.name
  if (f.description !== undefined) body.description = f.description
  if (Object.keys(secrets).length > 0) body.secrets = secrets
  if (f.transformFile !== undefined) body.transform = json(readFileSync(f.transformFile, 'utf8'), '--transform-file')
  else if (f.transform !== undefined) body.transform = json(f.transform, '--transform')
  if (f.schedule !== undefined) body.schedule = f.schedule
  if (f.at !== undefined) body.at = f.at
  if (f.day !== undefined) body.day = f.day
  if (f.staleAfter !== undefined) {
    const s = parseStaleAfter(f.staleAfter)
    if (s === null) throw new Error(`--stale-after '${f.staleAfter}' should be like 30m, 1h or 1d (or off)`)
    body.stale_after = s === 0 ? null : s
  }
  if (f.run === false) body.run = false
  return body
}

function ago(iso: string | null): string {
  if (iso === null) return 'never'
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (s < 90) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

/** One table row per source. */
export function sourceRows(list: SourceView[]): Record<string, string>[] {
  return list.map((s) => ({
    name: s.name,
    id: s.id,
    from: clean(s.summary),
    status: s.status === 'error' ? `error: ${clean(s.last_error ?? '').slice(0, 60)}` : s.status,
    rows: s.per_viewer ? `${s.per_viewer.viewers.connected} viewer${s.per_viewer.viewers.connected === 1 ? '' : 's'}` : s.rows === null ? '' : String(s.rows),
    updated: s.per_viewer ? ago(s.per_viewer.viewers.last_run_at) : ago(s.last_ok_at),
    schedule: s.schedule_text,
  }))
}

