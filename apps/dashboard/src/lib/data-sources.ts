// Data sources: aired fetches the owner's app data on a schedule and pushes
// the rows to the page, which reads them with aired.data.get(name). This is
// the dashboard's side of /api/pages/:id/sources (apps/worker/src/routes/sources.ts).
// Not lib/sources.ts: that one is where a view came from.
import { getJson, mutate, readJson } from './api'
import { plural } from './format'

export type SourceKind = 'url' | 'google_sheet' | 'airtable' | 'notion' | 'github' | 'postgres_http' | 'mcp'
export type SourceStatus = 'ok' | 'error' | 'never' | 'running' | 'paused' | 'reconnect'
export type ScheduleKind = 'manual' | '5m' | '15m' | 'hourly' | 'daily' | 'weekly'
export type DataPanel = 'everyone' | 'owner' | 'hidden'

export type Source = {
  id: string
  name: string
  description: string
  kind: SourceKind
  summary: string
  config: Record<string, unknown>
  /** The names of the secrets that are set, never their values. */
  secrets: string[]
  transform: Record<string, unknown> | null
  schedule: string
  schedule_text: string
  stale_after: number | null
  status: SourceStatus
  paused: boolean
  last_run_at: string | null
  last_ok_at: string | null
  last_error: string | null
  note: string | null
  rows: number | null
  bytes: number | null
  duration_ms: number | null
  columns: string[]
  fail_count: number
  next_run_at: string | null
  runs_today: number
  created_at: string | null
  updated_at: string | null
  /** mcp sources: the server and tool, how it signs in, and why aired trusts it only reads. */
  mcp?: {
    server: string
    tool: string
    auth: 'none' | 'token' | 'oauth'
    read_only: { basis: 'server_annotation' | 'owner_confirmed'; confirmed_at?: string | null }
    connection?: { id: string | null; status: string; last_error?: string | null }
  }
  /** Each viewer connects their own account: counts only, never their rows. */
  per_viewer?: { rows_mode: 'private' | 'page'; viewers: { connected: number; ok: number; error: number; reconnect: number; last_run_at: string | null }; connect_path: string }
}

/** A remote MCP server's tool, from POST /api/sources/mcp/tools. */
export type McpTool = {
  name: string
  title: string | null
  description: string
  input_schema: { properties?: Record<string, { description?: string; type?: string }>; required?: string[] } | null
  read_only: 'yes' | 'no' | 'unknown'
}

export type McpConnection = { id: string; server: string; host: string; status: 'pending' | 'ok' | 'reconnect'; waiting: boolean; last_error: string | null }

/**
 * Sign in to an MCP server with OAuth: start it, open the server's consent
 * page in a new tab, and wait (polling) until it comes back. The new tab
 * finishes on aired's own callback, in this browser's session.
 */
export async function connectMcp(server: string, opts: { connection?: string; scope?: string; onWaiting?: () => void } = {}): Promise<{ ok: true; connection: McpConnection } | { ok: false; error: ApiFailure }> {
  // Open the tab first, from the click, so the browser doesn't block it.
  const tab = window.open('about:blank', '_blank')
  const res = await send<{ connection: McpConnection; authorize_url: string; expires_at: string }>('POST', '/api/sources/connections', { server, ...(opts.connection ? { connection: opts.connection } : {}), ...(opts.scope ? { scope: opts.scope } : {}) })
  if (!res.ok) { tab?.close(); return res }
  if (!/^https:\/\//.test(res.data.authorize_url)) { tab?.close(); return { ok: false, error: { message: 'The server’s sign-in page isn’t an https address.', status: 0 } } }
  if (tab) { tab.opener = null; tab.location.href = res.data.authorize_url }
  else window.open(res.data.authorize_url, '_blank', 'noopener')
  opts.onWaiting?.()
  const until = Date.parse(res.data.expires_at)
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000))
    if (Date.now() > until) return { ok: false, error: { message: 'The sign-in link expired. Connect again.', status: 0 } }
    try {
      const c = await getJson<{ connection: McpConnection }>(`/api/sources/connections/${encodeURIComponent(res.data.connection.id)}`)
      if (!c.connection.waiting) {
        if (c.connection.status === 'ok' && c.connection.last_error === null) return { ok: true, connection: c.connection }
        return { ok: false, error: { message: c.connection.last_error ?? 'The sign-in didn’t finish.', status: 0 } }
      }
    } catch {
      // keep waiting; a blip shouldn't end it
    }
  }
}

export type DataSettings = { data_panel: DataPanel; allow_table_download: boolean }

export type SourceLimits = {
  plan: string
  sources_per_page: number
  sources_per_account: number
  schedules: ScheduleKind[]
  refreshes_per_day: number
  max_rows: number
  max_response_bytes: number
  timeout_ms: number
  min_stale_after: number
}

export type SourcesReport = { id: string; url: string; sources: Source[]; settings: DataSettings; limits: SourceLimits; kinds: SourceKind[] }

export type RunResult =
  | { status: 'ok'; rows: number; bytes: number; duration_ms: number; columns: string[]; note?: string }
  | { status: 'error'; error: string; code: string; duration_ms: number }
  | { status: 'skipped'; reason: string }

export type Run = { id: number; trigger: string; started_at: string; duration_ms: number; status: string; rows: number | null; bytes: number | null; error: string | null; note: string | null }

export type TestResult = { ok: true; summary: string; columns: string[]; row_count: number; rows: Record<string, unknown>[]; bytes: number; duration_ms: number; note?: string }

/** A failed call, flat: the message to show and, when the API names one, the field. */
export type ApiFailure = { message: string; field?: string; code?: string; status: number; scopes_offered?: string }

export const sourcesPath = (pageId: string, rest = '') => `/api/pages/${encodeURIComponent(pageId)}/sources${rest}`

/** Send a write; the parsed body on success, an ApiFailure otherwise. */
export async function send<T>(method: string, path: string, body?: unknown): Promise<{ ok: true; data: T } | { ok: false; error: ApiFailure }> {
  try {
    const res = await mutate(method, path, body)
    const data = await readJson(res)
    if (!res.ok) {
      return {
        ok: false,
        error: {
          message: typeof data.error === 'string' ? data.error : 'Could not do that. Try again.',
          field: typeof data.field === 'string' ? data.field : undefined,
          code: typeof data.code === 'string' ? data.code : undefined,
          status: res.status,
          ...(typeof data.scopes_offered === 'string' ? { scopes_offered: data.scopes_offered } : {}),
        },
      }
    }
    return { ok: true, data: data as T }
  } catch {
    return { ok: false, error: { message: 'Could not reach aired. Check your connection and try again.', status: 0 } }
  }
}

export const KINDS: { key: SourceKind; label: string; detail: string }[] = [
  { key: 'google_sheet', label: 'Google Sheet', detail: 'A sheet shared by link' },
  { key: 'airtable', label: 'Airtable', detail: 'A table or a view' },
  { key: 'notion', label: 'Notion', detail: 'A database' },
  { key: 'github', label: 'GitHub', detail: 'Stats, issues or releases' },
  { key: 'postgres_http', label: 'Postgres', detail: 'Neon or Supabase' },
  { key: 'url', label: 'Web address', detail: 'Any JSON or CSV link' },
  { key: 'mcp', label: 'MCP server', detail: 'A read-only tool, like Linear' },
]

export const kindLabel = (k: string) => KINDS.find((x) => x.key === k)?.label ?? k

export const SCHEDULES: { key: ScheduleKind; label: string }[] = [
  { key: 'manual', label: 'Only when I refresh' },
  { key: '5m', label: 'Every 5 min' },
  { key: '15m', label: 'Every 15 min' },
  { key: 'hourly', label: 'Hourly' },
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
]

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Off, or refresh when the page is opened and the rows are older than this. */
export const STALE: { key: string; label: string; seconds: number | null }[] = [
  { key: 'off', label: 'Off', seconds: null },
  { key: '5m', label: '5 min', seconds: 300 },
  { key: '15m', label: '15 min', seconds: 900 },
  { key: '1h', label: '1 hour', seconds: 3600 },
  { key: '6h', label: '6 hours', seconds: 21600 },
  { key: '1d', label: '1 day', seconds: 86400 },
]

export const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/

/** "daily@09:00" → { schedule: daily, at: 09:00 }; "weekly@1@09:00" → day 1 too. */
export function splitSchedule(s: string): { schedule: ScheduleKind; at: string; day: number } {
  const parts = s.split('@')
  const kind = (SCHEDULES.some((x) => x.key === parts[0]) ? parts[0] : 'manual') as ScheduleKind
  if (kind === 'daily') return { schedule: kind, at: parts[1] ?? '06:00', day: 1 }
  if (kind === 'weekly') return { schedule: kind, at: parts[2] ?? '06:00', day: Number(parts[1] ?? 1) }
  return { schedule: kind, at: '06:00', day: 1 }
}

/** The stored string the API keeps, to tell whether a schedule changed. */
export function joinSchedule(schedule: ScheduleKind, at: string, day: number): string {
  if (schedule === 'daily') return `daily@${at}`
  if (schedule === 'weekly') return `weekly@${day}@${at}`
  return schedule
}

/** A UTC "HH:MM" in the viewer's own time, like "2:00 PM". Empty when it's the same zone. */
export function localTimeOf(at: string): string {
  const [h, m] = at.split(':').map(Number)
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) return ''
  const d = new Date()
  d.setUTCHours(h, m, 0, 0)
  if (d.getTimezoneOffset() === 0) return ''
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

/** "in 5 minutes", "in 3 hours", "tomorrow"-ish: a future time in words. */
export function untilWords(iso: string | null | undefined): string {
  if (!iso) return ''
  const diff = Math.floor((new Date(iso).getTime() - Date.now()) / 1000)
  if (Number.isNaN(diff)) return ''
  if (diff < 60) return 'in under a minute'
  if (diff < 3600) return 'in ' + plural(Math.round(diff / 60), 'minute')
  if (diff < 86400) return 'in ' + plural(Math.round(diff / 3600), 'hour')
  return 'in ' + plural(Math.round(diff / 86400), 'day')
}

export function durationWords(ms: number | null | undefined): string {
  if (typeof ms !== 'number') return ''
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`
}

/** A secret's name as people read it: header:Authorization → Authorization, "header". */
export function secretParts(name: string): { name: string; kind: string } {
  if (name.startsWith('header:')) return { name: name.slice(7), kind: 'header' }
  if (name.startsWith('query:')) return { name: name.slice(6), kind: 'parameter' }
  if (name === 'connection_string') return { name: 'connection string', kind: '' }
  return { name, kind: '' }
}

export const TRIGGERS: Record<string, string> = { cron: 'Schedule', manual: 'Refresh', open: 'Page opened', create: 'Added' }
