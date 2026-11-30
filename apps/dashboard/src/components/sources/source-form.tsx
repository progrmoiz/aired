// Add a data source to a page, or change one: what kind it is, where its
// rows come from (settings and secrets per kind), the dataset's name, when
// it refreshes, and an optional transform. "Test connection" fetches the
// rows without saving and shows the first ones. Secrets go in and never come
// back: when editing, a set secret shows as "Set" and stays unless replaced.
import { useState } from 'react'
import { toast } from 'sonner'
import { ChevronDownIcon, DatabaseIcon, FlaskConicalIcon, GitBranchIcon, LinkIcon, ListIcon, NotebookIcon, PlugIcon, PlusIcon, SheetIcon, TableIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Field, NativeSelect, RowsTable } from '@/components/sources/fields'
import { sizeWords, plural } from '@/lib/format'
import {
  KINDS, NAME_RE, SCHEDULES, STALE, WEEKDAYS, connectMcp, durationWords, joinSchedule, localTimeOf, send, sourcesPath, splitSchedule,
  type ApiFailure, type McpTool, type RunResult, type ScheduleKind, type Source, type SourceKind, type SourceLimits, type TestResult,
} from '@/lib/data-sources'
import { cn } from '@/lib/utils'

const KIND_ICON: Record<SourceKind, typeof LinkIcon> = {
  google_sheet: SheetIcon, airtable: TableIcon, notion: NotebookIcon, github: GitBranchIcon, postgres_http: DatabaseIcon, url: LinkIcon, mcp: PlugIcon,
}

const READ_ONLY: Record<McpTool['read_only'], { label: string; className: string }> = {
  yes: { label: 'Read-only', className: 'text-ok' },
  unknown: { label: 'Not marked', className: 'text-warn' },
  no: { label: 'Writes: can’t be used', className: 'text-destructive' },
}

type Param = { id: number; type: 'header' | 'query'; name: string; value: string; existing: boolean }

type Draft = {
  kind: SourceKind
  name: string
  description: string
  url: string
  format: 'auto' | 'json' | 'csv'
  base: string
  table: string
  view: string
  database_id: string
  filter: string
  repo: string
  resource: 'stats' | 'issues' | 'releases'
  state: 'open' | 'closed' | 'all'
  provider: 'neon' | 'supabase'
  sql: string
  select: string
  query: string
  token: string
  connection_string: string
  key: string
  params: Param[]
  /** Secrets set on the saved source that the owner removed here. */
  removed: string[]
  schedule: ScheduleKind
  at: string
  day: number
  stale: number | null
  transform: string
  // mcp
  server: string
  tool: string
  args: string
  result: 'auto' | 'structured' | 'json' | 'csv'
  mcpAuth: 'none' | 'token' | 'oauth'
  confirm: boolean
  /** Each viewer connects their own account (pages shared with named people). */
  perViewer: boolean
  viewerRows: 'private' | 'page'
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
let paramId = 0

function draftOf(source: Source | undefined, limits: SourceLimits): Draft {
  const c = source?.config ?? {}
  const sched = source ? splitSchedule(source.schedule) : { schedule: (limits.schedules.includes('daily') ? 'daily' : 'manual') as ScheduleKind, at: '06:00', day: 1 }
  return {
    kind: source?.kind ?? 'google_sheet',
    name: source?.name ?? '',
    description: source?.description ?? '',
    url: str(c.url),
    format: (['auto', 'json', 'csv'].includes(str(c.format)) ? c.format : 'auto') as Draft['format'],
    base: str(c.base),
    table: str(c.table),
    view: str(c.view),
    database_id: str(c.database_id),
    filter: c.filter && typeof c.filter === 'object' ? JSON.stringify(c.filter, null, 2) : '',
    repo: str(c.repo),
    resource: (['stats', 'issues', 'releases'].includes(str(c.resource)) ? c.resource : 'stats') as Draft['resource'],
    state: (['open', 'closed', 'all'].includes(str(c.state)) ? c.state : 'open') as Draft['state'],
    provider: c.provider === 'supabase' ? 'supabase' : 'neon',
    sql: str(c.sql),
    select: str(c.select) || '*',
    query: str(c.query),
    token: '',
    connection_string: '',
    key: '',
    params: (source?.secrets ?? [])
      .filter((s) => s.startsWith('header:') || s.startsWith('query:'))
      .map((s) => ({ id: ++paramId, type: s.startsWith('header:') ? 'header' as const : 'query' as const, name: s.slice(s.indexOf(':') + 1), value: '', existing: true })),
    removed: [],
    schedule: sched.schedule,
    at: sched.at,
    day: sched.day,
    stale: source?.stale_after ?? null,
    transform: source?.transform ? JSON.stringify(source.transform, null, 2) : '',
    server: str(c.server),
    tool: str(c.tool),
    args: c.arguments && typeof c.arguments === 'object' && Object.keys(c.arguments).length > 0 ? JSON.stringify(c.arguments, null, 2) : '',
    result: (['auto', 'structured', 'json', 'csv'].includes(str(c.result)) ? c.result : 'auto') as Draft['result'],
    mcpAuth: c.auth === 'token' || c.auth === 'oauth' ? c.auth : 'none',
    confirm: c.confirm_read_only === true,
    perViewer: c.per_viewer === true,
    viewerRows: c.viewer_rows === 'page' ? 'page' : 'private',
  }
}

type Built = { ok: true; value: Record<string, unknown> } | { ok: false; error: ApiFailure }
const fail = (message: string, field: string): Built => ({ ok: false, error: { message, field, status: 0 } })

function parseJson(text: string, field: string, what: string): Built | null {
  if (!text.trim()) return null
  try {
    const v: unknown = JSON.parse(text)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return fail(`${what} must be a JSON object, like { "fields": ["name"] }.`, field)
    return { ok: true, value: v as Record<string, unknown> }
  } catch {
    return fail(`${what} isn’t valid JSON. Check the quotes and commas.`, field)
  }
}

/** Two configs alike, whatever their key order, with empty values left out. */
function sameConfig(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const norm = (o: Record<string, unknown>) => JSON.stringify(Object.keys(o).filter((k) => o[k] !== undefined && o[k] !== null && o[k] !== '').sort().map((k) => [k, o[k]]))
  return norm(a) === norm(b)
}

function buildConfig(d: Draft, saved?: Record<string, unknown>): Built {
  switch (d.kind) {
    case 'url':
      if (!/^https:\/\//i.test(d.url.trim())) return fail('Write the address with https://, like https://api.example.com/sales.json.', 'config.url')
      return { ok: true, value: { url: d.url.trim(), format: d.format } }
    case 'google_sheet':
      return { ok: true, value: { url: d.url.trim() } }
    case 'airtable':
      return { ok: true, value: { base: d.base.trim(), table: d.table.trim(), ...(d.view.trim() ? { view: d.view.trim() } : {}) } }
    case 'notion': {
      const filter = parseJson(d.filter, 'config.filter', 'The filter')
      if (filter && !filter.ok) return filter
      return { ok: true, value: { database_id: d.database_id.trim(), ...(filter ? { filter: filter.value } : {}) } }
    }
    case 'github':
      return { ok: true, value: { repo: d.repo.trim(), resource: d.resource, ...(d.resource === 'issues' ? { state: d.state } : {}) } }
    case 'postgres_http':
      return d.provider === 'neon'
        // The host comes from the connection string; keep the saved one when that isn't replaced.
        ? { ok: true, value: { provider: 'neon', sql: d.sql.trim(), ...(typeof saved?.host === 'string' && !d.connection_string.trim() ? { host: saved.host } : {}) } }
        : { ok: true, value: { provider: 'supabase', url: d.url.trim(), table: d.table.trim(), select: d.select.trim() || '*', ...(d.query.trim() ? { query: d.query.trim() } : {}) } }
    case 'mcp': {
      if (!/^https:\/\//i.test(d.server.trim())) return fail('Write the server’s address with https://, like https://mcp.linear.app/mcp.', 'config.server')
      if (!d.tool.trim()) return fail('Choose a tool. List the server’s tools to see them.', 'config.tool')
      const args = parseJson(d.args, 'config.arguments', 'The arguments')
      if (args && !args.ok) return args
      const server = d.server.trim()
      const same = saved?.server === server && saved?.tool === d.tool.trim()
      // Each viewer's own sign-in: no connection or confirmation of the owner's.
      if (d.perViewer) {
        return { ok: true, value: { server, tool: d.tool.trim(), arguments: args ? args.value : {}, result: d.result, auth: 'oauth', per_viewer: true, viewer_rows: d.viewerRows, ...(typeof saved?.scope === 'string' ? { scope: saved.scope } : {}) } }
      }
      return {
        ok: true,
        value: {
          server, tool: d.tool.trim(), arguments: args ? args.value : {}, result: d.result, auth: d.mcpAuth,
          // Keep what the server stored when nothing it depends on changed, so an unchanged source isn't "changed".
          ...(d.mcpAuth === 'oauth' && typeof saved?.connection === 'string' && saved?.server === server ? { connection: saved.connection } : {}),
          ...(d.confirm ? { confirm_read_only: true, ...(same && typeof saved?.confirmed_at === 'string' ? { confirmed_at: saved.confirmed_at } : {}) } : {}),
        },
      }
    }
  }
}

/** The secrets to send: typed values replace, removed ones go as null, the rest is left out (kept). */
function buildSecrets(d: Draft): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const k of d.removed) out[k] = null
  if (d.kind === 'airtable' || d.kind === 'notion' || d.kind === 'github') { if (d.token.trim()) out.token = d.token.trim() }
  if (d.kind === 'postgres_http' && d.provider === 'neon' && d.connection_string.trim()) out.connection_string = d.connection_string.trim()
  if (d.kind === 'postgres_http' && d.provider === 'supabase' && d.key.trim()) out.key = d.key.trim()
  if (d.kind === 'mcp' && d.mcpAuth === 'token' && d.token.trim()) out.token = d.token.trim()
  if (d.kind === 'url' || (d.kind === 'mcp' && d.mcpAuth === 'token')) {
    for (const p of d.params) {
      const name = p.name.trim()
      if (name && p.value.trim()) out[`${p.type}:${name}`] = p.value.trim()
    }
  }
  return out
}

type Test = { status: 'idle' } | { status: 'testing' } | { status: 'done'; result: TestResult } | { status: 'error'; message: string }

type Tools =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; tools: McpTool[]; server: string | null }
  | { status: 'error'; message: string; signIn: boolean; scopes?: string }
  | { status: 'connecting' }

export function SourceForm({ pageId, limits, source, onSaved, onCancel }: {
  pageId: string; limits: SourceLimits; source?: Source; onSaved: (s: Source, run: RunResult | null) => void; onCancel?: () => void
}) {
  const editing = source !== undefined
  const [d, setD] = useState<Draft>(() => draftOf(source, limits))
  const [test, setTest] = useState<Test>({ status: 'idle' })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<ApiFailure | null>(null)
  const [advanced, setAdvanced] = useState(() => Boolean(source?.transform))
  const [tools, setTools] = useState<Tools>({ status: 'idle' })
  const [scope, setScope] = useState('')
  // The owner's "this tool only reads" is for one server, tool and arguments: changing any of them asks again.
  const setMcp = <K extends 'server' | 'tool' | 'args'>(k: K, v: Draft[K]) => { set(k, v); set('confirm', false) }
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => { setD((cur) => ({ ...cur, [k]: v })); setError(null) }
  const bad = (field: string) => (error?.field === field ? true : undefined)
  const isSet = (name: string) => editing && source.secrets.includes(name) && !d.removed.includes(name)
  const id = (k: string) => `src-${source?.id ?? 'new'}-${k}`
  const free = limits.plan !== 'pro'

  function collect(): { config: Record<string, unknown>; secrets: Record<string, string | null>; transform: Record<string, unknown> | null } | null {
    const config = buildConfig(d, source?.config)
    if (!config.ok) { setError(config.error); return null }
    const transform = parseJson(d.transform, 'transform', 'The transform')
    if (transform && !transform.ok) { setError(transform.error); setAdvanced(true); return null }
    return { config: config.value, secrets: buildSecrets(d), transform: transform ? transform.value : null }
  }

  async function listTools(auth = d.mcpAuth) {
    if (!/^https:\/\//i.test(d.server.trim())) { setError({ message: 'Write the server’s address with https://, like https://mcp.linear.app/mcp.', field: 'config.server', status: 0 }); return }
    setTools({ status: 'loading' })
    const secrets = auth === 'token' ? buildSecrets({ ...d, mcpAuth: 'token' }) : {}
    const body = { server: d.server.trim(), auth, ...(Object.keys(secrets).length ? { secrets } : {}), ...(editing ? { page_id: pageId, source_id: source.id } : {}) }
    const res = await send<{ server: { name: string | null }; tools: McpTool[] }>('POST', '/api/sources/mcp/tools', body)
    if (res.ok) setTools({ status: 'done', tools: res.data.tools, server: res.data.server.name })
    else setTools({ status: 'error', message: res.error.message, signIn: res.error.code === 'auth_required' || res.error.code === 'reconnect' || res.error.code === 'connect_required' })
  }

  async function connect() {
    setTools({ status: 'connecting' })
    const res = await connectMcp(d.server.trim(), { ...(typeof source?.mcp?.connection?.id === 'string' ? { connection: source.mcp.connection.id } : {}), ...(scope.trim() ? { scope: scope.trim() } : {}) })
    if (!res.ok) {
      if (res.error.code === 'no_auth_needed') { set('mcpAuth', 'none'); await listTools('none'); return }
      if (res.error.code === 'scope_required') { setScope(''); setTools({ status: 'error', message: res.error.message, signIn: true, scopes: res.error.scopes_offered ?? '' }); return }
      setTools({ status: 'error', message: res.error.message, signIn: true })
      return
    }
    toast.success(`Connected ${res.connection.host}`)
    set('mcpAuth', 'oauth')
    await listTools('oauth')
  }

  async function runTest() {
    const got = collect()
    if (!got) return
    setTest({ status: 'testing' })
    const body: Record<string, unknown> = { kind: d.kind, config: got.config, ...(Object.keys(got.secrets).length ? { secrets: got.secrets } : {}), transform: got.transform, ...(editing ? { source_id: source.id } : {}) }
    const res = await send<TestResult>('POST', sourcesPath(pageId, '/test'), body)
    if (res.ok) setTest({ status: 'done', result: res.data })
    else if (res.error.code === 'source_failed' || res.error.code === 'not_read_only' || res.error.code === 'reconnect' || res.error.code === 'auth_required') setTest({ status: 'error', message: res.error.message })
    else { setTest({ status: 'idle' }); setError(res.error) }
  }

  async function save() {
    if (!editing && !NAME_RE.test(d.name)) {
      setError({ message: 'Name the dataset with a–z, 0–9 and _, starting with a letter, like sales or open_issues.', field: 'name', status: 0 })
      return
    }
    const got = collect()
    if (!got) return
    const perViewer = d.kind === 'mcp' && d.perViewer
    const timing = perViewer ? { schedule: 'manual' } : { schedule: d.schedule, ...(d.schedule === 'daily' || d.schedule === 'weekly' ? { at: d.at } : {}), ...(d.schedule === 'weekly' ? { day: d.day } : {}) }
    let body: Record<string, unknown>
    if (!editing) {
      body = {
        name: d.name, kind: d.kind, ...(d.description.trim() ? { description: d.description.trim() } : {}),
        config: got.config, ...(Object.keys(got.secrets).length ? { secrets: got.secrets } : {}),
        ...(got.transform ? { transform: got.transform } : {}), ...timing, ...(d.stale !== null ? { stale_after: d.stale } : {}),
      }
    } else {
      // Only what changed, so an unchanged source keeps its schedule and history.
      body = {}
      if (d.description.trim() !== source.description) body.description = d.description.trim()
      const configChanged = !sameConfig(got.config, source.config)
      const secretsChanged = Object.keys(got.secrets).length > 0
      const transformChanged = JSON.stringify(got.transform) !== JSON.stringify(source.transform ?? null)
      if (configChanged || secretsChanged) body.config = got.config
      if (secretsChanged) body.secrets = got.secrets
      if (transformChanged) body.transform = got.transform
      if (!perViewer && joinSchedule(d.schedule, d.at, d.day) !== source.schedule) Object.assign(body, timing)
      if (d.stale !== source.stale_after) body.stale_after = d.stale
      if (Object.keys(body).length === 0) { onCancel?.(); return }
      if ((configChanged || secretsChanged || transformChanged) && !perViewer) body.run = true
    }
    setSaving(true)
    setError(null)
    const res = editing
      ? await send<{ source: Source; run: RunResult | null }>('PATCH', sourcesPath(pageId, `/${encodeURIComponent(source.id)}`), body)
      : await send<{ source: Source | null; run: RunResult | null }>('POST', sourcesPath(pageId), body)
    setSaving(false)
    if (!res.ok) {
      setError(res.error)
      if (res.error.status === 402) toast.error(res.error.message, { action: { label: 'See Pro', onClick: () => { window.location.hash = '#billing' } } })
      return
    }
    if (!res.data.source) { setError({ message: 'Saved, but it didn’t come back. Reload the page.', status: 0 }); return }
    onSaved(res.data.source, res.data.run)
  }

  const removeSecret = (name: string) => setD((cur) => ({ ...cur, removed: [...new Set([...cur.removed, name])] }))
  const keepSecret = (name: string) => setD((cur) => ({ ...cur, removed: cur.removed.filter((x) => x !== name) }))
  const secretPlaceholder = (name: string, example: string) => (isSet(name) ? 'Set — leave blank to keep' : example)

  const tokenField = (label: string, hint: string, optional = false) => (
    <Field id={id('token')} label={label} optional={optional} hint={<>
      {hint}
      {optional && isSet('token') && <> <button type="button" className="text-foreground underline-offset-4 hover:underline" onClick={() => removeSecret('token')}>Remove the token</button></>}
      {d.removed.includes('token') && <> Removed when you save. <button type="button" className="text-foreground underline-offset-4 hover:underline" onClick={() => keepSecret('token')}>Keep it</button></>}
    </>}>
      <Input id={id('token')} type="password" autoComplete="new-password" spellCheck={false} value={d.token} onChange={(e) => set('token', e.target.value)}
        placeholder={secretPlaceholder('token', optional ? 'ghp_…' : 'pat…')} aria-invalid={bad('secrets.token')} />
    </Field>
  )

  return (
    <div className="flex min-w-0 flex-col">
      {!editing && (
        <div className="border-b border-border px-5 py-4">
          <p className="text-sm font-medium" id={id('kind-label')}>Where the rows come from</p>
          <div role="radiogroup" aria-labelledby={id('kind-label')} className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {KINDS.map((k) => {
              const on = d.kind === k.key
              const Icon = KIND_ICON[k.key]
              return (
                <button key={k.key} type="button" role="radio" aria-checked={on} onClick={() => { set('kind', k.key); setTest({ status: 'idle' }) }}
                  className={cn(
                    'flex min-w-0 items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    on ? 'border-foreground/60 bg-tint' : 'border-input hover:bg-tint/60',
                  )}>
                  <span className={cn('mt-0.5 hidden size-7 shrink-0 place-items-center rounded-md border border-input sm:grid', on ? 'text-foreground' : 'text-muted-foreground')}><Icon className="size-4" /></span>
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">{k.label}</span>
                    <span className="block text-xs text-subtle">{k.detail}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      <div className="grid gap-4 border-b border-border px-5 py-4">
        {d.kind === 'google_sheet' && (
          <Field id={id('url')} label="Sheet link" hint="Share it so anyone with the link can view, or publish it to the web. Copy the link with the tab you want open.">
            <Input id={id('url')} value={d.url} onChange={(e) => set('url', e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/…" spellCheck={false} aria-invalid={bad('config.url')} />
          </Field>
        )}

        {d.kind === 'airtable' && (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field id={id('base')} label="Base id" hint="In the base’s link: airtable.com/app…">
                <Input id={id('base')} value={d.base} onChange={(e) => set('base', e.target.value)} placeholder="appX1y2Z3a4B5c6D7" spellCheck={false} aria-invalid={bad('config.base')} />
              </Field>
              <Field id={id('table')} label="Table">
                <Input id={id('table')} value={d.table} onChange={(e) => set('table', e.target.value)} placeholder="Sales" aria-invalid={bad('config.table')} />
              </Field>
              <Field id={id('view')} label="View" optional>
                <Input id={id('view')} value={d.view} onChange={(e) => set('view', e.target.value)} placeholder="Grid view" aria-invalid={bad('config.view')} />
              </Field>
            </div>
            {tokenField('Personal access token', 'Needs data.records:read on this base. Stored encrypted.')}
          </>
        )}

        {d.kind === 'notion' && (
          <>
            <Field id={id('db')} label="Database" hint="Its link or id. Share the database with your integration first.">
              <Input id={id('db')} value={d.database_id} onChange={(e) => set('database_id', e.target.value)} placeholder="https://www.notion.so/…" spellCheck={false} aria-invalid={bad('config.database_id')} />
            </Field>
            <Field id={id('filter')} label="Filter" optional hint="A Notion filter object, as JSON.">
              <Textarea id={id('filter')} value={d.filter} onChange={(e) => set('filter', e.target.value)} className="font-mono text-[13px] md:text-[13px]" rows={3} spellCheck={false}
                placeholder={'{ "property": "Status", "status": { "equals": "Done" } }'} aria-invalid={bad('config.filter')} />
            </Field>
            {tokenField('Integration token', 'An internal integration token. Stored encrypted.')}
          </>
        )}

        {d.kind === 'github' && (
          <>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field id={id('repo')} label="Repository" className="sm:col-span-1">
                <Input id={id('repo')} value={d.repo} onChange={(e) => set('repo', e.target.value)} placeholder="owner/name" spellCheck={false} aria-invalid={bad('config.repo')} />
              </Field>
              <Field id={id('resource')} label="What to fetch">
                <NativeSelect id={id('resource')} value={d.resource} onChange={(e) => set('resource', e.target.value as Draft['resource'])} aria-invalid={bad('config.resource')}>
                  <option value="stats">Stats (stars, forks, issues)</option>
                  <option value="issues">Issues</option>
                  <option value="releases">Releases</option>
                </NativeSelect>
              </Field>
              {d.resource === 'issues' && (
                <Field id={id('state')} label="Which issues">
                  <NativeSelect id={id('state')} value={d.state} onChange={(e) => set('state', e.target.value as Draft['state'])} aria-invalid={bad('config.state')}>
                    <option value="open">Open</option>
                    <option value="closed">Closed</option>
                    <option value="all">All</option>
                  </NativeSelect>
                </Field>
              )}
            </div>
            {tokenField('Token', 'Only for private repositories, or to fetch more often. Stored encrypted.', true)}
          </>
        )}

        {d.kind === 'postgres_http' && (
          <>
            <div className="grid gap-1.5">
              <span className="text-sm font-medium" id={id('provider')}>Database</span>
              <ToggleGroup aria-labelledby={id('provider')} variant="segment" spacing={1} value={[d.provider]} onValueChange={(v: unknown[]) => { if (v.length) set('provider', v[0] as Draft['provider']) }} className="w-full max-w-72 rounded-xl bg-tint p-1">
                <ToggleGroupItem value="neon">Neon</ToggleGroupItem>
                <ToggleGroupItem value="supabase">Supabase</ToggleGroupItem>
              </ToggleGroup>
            </div>
            {d.provider === 'neon' ? (
              <>
                <Field id={id('sql')} label="Query" hint="One read-only SELECT. Its columns become the dataset’s.">
                  <Textarea id={id('sql')} value={d.sql} onChange={(e) => set('sql', e.target.value)} className="font-mono text-[13px] md:text-[13px]" rows={4} spellCheck={false}
                    placeholder="SELECT region, sum(total) AS total FROM orders GROUP BY region" aria-invalid={bad('config.sql')} />
                </Field>
                <Field id={id('conn')} label="Connection string" hint="Use a role that can only read. Stored encrypted.">
                  <Input id={id('conn')} type="password" autoComplete="new-password" spellCheck={false} value={d.connection_string} onChange={(e) => set('connection_string', e.target.value)}
                    placeholder={secretPlaceholder('connection_string', 'postgresql://reader:…@ep-….neon.tech/neondb')} aria-invalid={bad('secrets.connection_string')} />
                </Field>
              </>
            ) : (
              <>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field id={id('url')} label="Project URL">
                    <Input id={id('url')} value={d.url} onChange={(e) => set('url', e.target.value)} placeholder="https://abcdefghijklmnopqrst.supabase.co" spellCheck={false} aria-invalid={bad('config.url')} />
                  </Field>
                  <Field id={id('table')} label="Table or view">
                    <Input id={id('table')} value={d.table} onChange={(e) => set('table', e.target.value)} placeholder="orders" spellCheck={false} aria-invalid={bad('config.table')} />
                  </Field>
                  <Field id={id('select')} label="Columns" hint="A PostgREST select list. * is every column.">
                    <Input id={id('select')} value={d.select} onChange={(e) => set('select', e.target.value)} placeholder="id,region,total" spellCheck={false} className="font-mono text-[13px] md:text-[13px]" aria-invalid={bad('config.select')} />
                  </Field>
                  <Field id={id('query')} label="Filters" optional hint="PostgREST filters and order.">
                    <Input id={id('query')} value={d.query} onChange={(e) => set('query', e.target.value)} placeholder="status=eq.open&order=created_at.desc" spellCheck={false} className="font-mono text-[13px] md:text-[13px]" aria-invalid={bad('config.query')} />
                  </Field>
                </div>
                <Field id={id('key')} label="API key" hint="The anon key, or a read-only role’s key. Row level security applies. Stored encrypted.">
                  <Input id={id('key')} type="password" autoComplete="new-password" spellCheck={false} value={d.key} onChange={(e) => set('key', e.target.value)}
                    placeholder={secretPlaceholder('key', 'eyJhbGciOi…')} aria-invalid={bad('secrets.key')} />
                </Field>
              </>
            )}
          </>
        )}

        {d.kind === 'url' && (
          <>
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
              <Field id={id('url')} label="Address" hint="https only. Keys go below, not in the address.">
                <Input id={id('url')} value={d.url} onChange={(e) => set('url', e.target.value)} placeholder="https://api.example.com/sales.json" spellCheck={false} aria-invalid={bad('config.url')} />
              </Field>
              <Field id={id('format')} label="Format">
                <NativeSelect id={id('format')} value={d.format} onChange={(e) => set('format', e.target.value as Draft['format'])} aria-invalid={bad('config.format')}>
                  <option value="auto">Detect</option>
                  <option value="json">JSON</option>
                  <option value="csv">CSV</option>
                </NativeSelect>
              </Field>
            </div>
            <div className="grid gap-2">
              <p className="text-sm font-medium">Secret headers and parameters <span className="font-normal text-subtle">· optional</span></p>
              {d.params.map((p) => {
                const full = `${p.type}:${p.name}`
                const gone = p.existing && d.removed.includes(full)
                return (
                  <div key={p.id} className={cn('grid grid-cols-[8.5rem_minmax(0,1fr)_auto] gap-2 sm:grid-cols-[8.5rem_minmax(0,12rem)_minmax(0,1fr)_auto]', gone && 'opacity-50')}>
                    <NativeSelect aria-label="Kind" value={p.type} disabled={p.existing}
                      onChange={(e) => set('params', d.params.map((x) => (x.id === p.id ? { ...x, type: e.target.value as Param['type'] } : x)))}>
                      <option value="header">Header</option>
                      <option value="query">Query param</option>
                    </NativeSelect>
                    <Input aria-label="Name" value={p.name} disabled={p.existing} placeholder={p.type === 'header' ? 'Authorization' : 'api_key'} spellCheck={false}
                      className="font-mono text-[13px] md:text-[13px]" onChange={(e) => set('params', d.params.map((x) => (x.id === p.id ? { ...x, name: e.target.value } : x)))} />
                    <Input aria-label="Value" type="password" autoComplete="new-password" spellCheck={false} value={p.value} disabled={gone}
                      placeholder={p.existing ? 'Set — leave blank to keep' : p.type === 'header' ? 'Bearer sk_…' : 'value'}
                      className="col-span-3 row-start-2 sm:col-span-1 sm:row-start-auto"
                      onChange={(e) => set('params', d.params.map((x) => (x.id === p.id ? { ...x, value: e.target.value } : x)))} />
                    <Button type="button" variant="ghost" size="icon" aria-label={gone ? `Keep ${p.name}` : `Remove ${p.name || 'this row'}`} className="col-start-3 row-start-1 sm:col-start-auto"
                      onClick={() => {
                        if (p.existing) { if (gone) keepSecret(full); else removeSecret(full) }
                        else set('params', d.params.filter((x) => x.id !== p.id))
                      }}>
                      {gone ? <PlusIcon /> : <XIcon />}
                    </Button>
                  </div>
                )
              })}
              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" variant="outline" size="sm" onClick={() => set('params', [...d.params, { id: ++paramId, type: 'header', name: '', value: '', existing: false }])}>
                  <PlusIcon />Add a header or parameter
                </Button>
                <p className="text-xs text-subtle">Stored encrypted. Never shown again, here or on the page.</p>
              </div>
            </div>
          </>
        )}

        {d.kind === 'mcp' && (
          <>
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
              <Field id={id('server')} label="Server address" hint="Its Streamable HTTP address, often ending in /mcp. aired calls it as you, on its server: viewers never sign in to it.">
                <Input id={id('server')} value={d.server} onChange={(e) => { setMcp('server', e.target.value); setTools({ status: 'idle' }) }} placeholder="https://mcp.linear.app/mcp" spellCheck={false} aria-invalid={bad('config.server')} />
              </Field>
              <Button type="button" variant="outline" onClick={() => listTools()} disabled={tools.status === 'loading' || tools.status === 'connecting'} aria-busy={tools.status === 'loading' || undefined} className="sm:mb-[1.375rem]">
                <ListIcon />{tools.status === 'loading' ? 'Listing…' : 'List tools'}
              </Button>
            </div>
            <div className="grid gap-1.5">
              <span className="text-sm font-medium" id={id('auth')}>Sign in</span>
              <ToggleGroup aria-labelledby={id('auth')} variant="segment" spacing={1} value={[d.mcpAuth]} onValueChange={(v: unknown[]) => { if (v.length) { set('mcpAuth', v[0] as Draft['mcpAuth']); setTools({ status: 'idle' }) } }} className="w-full max-w-96 rounded-xl bg-tint p-1">
                <ToggleGroupItem value="none">None</ToggleGroupItem>
                <ToggleGroupItem value="oauth">OAuth</ToggleGroupItem>
                <ToggleGroupItem value="token">Token</ToggleGroupItem>
              </ToggleGroup>
            </div>
            {d.mcpAuth === 'token' && tokenField('Token', 'Sent as Authorization: Bearer, only to this server. Or use a header below. Stored encrypted.', d.params.length > 0)}
            {d.mcpAuth === 'token' && (
              <div className="grid gap-2">
                {d.params.filter((p) => p.type === 'header').map((p) => {
                  const full = `header:${p.name}`
                  const gone = p.existing && d.removed.includes(full)
                  return (
                    <div key={p.id} className={cn('grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] gap-2', gone && 'opacity-50')}>
                      <Input aria-label="Header name" value={p.name} disabled={p.existing} placeholder="X-Api-Key" spellCheck={false} className="font-mono text-[13px] md:text-[13px]"
                        onChange={(e) => set('params', d.params.map((x) => (x.id === p.id ? { ...x, name: e.target.value } : x)))} />
                      <Input aria-label="Header value" type="password" autoComplete="new-password" spellCheck={false} value={p.value} disabled={gone} placeholder={p.existing ? 'Set — leave blank to keep' : 'value'}
                        onChange={(e) => set('params', d.params.map((x) => (x.id === p.id ? { ...x, value: e.target.value } : x)))} />
                      <Button type="button" variant="ghost" size="icon" aria-label={gone ? `Keep ${p.name}` : `Remove ${p.name || 'this header'}`}
                        onClick={() => { if (p.existing) { if (gone) keepSecret(full); else removeSecret(full) } else set('params', d.params.filter((x) => x.id !== p.id)) }}>
                        {gone ? <PlusIcon /> : <XIcon />}
                      </Button>
                    </div>
                  )
                })}
                <div><Button type="button" variant="outline" size="sm" onClick={() => set('params', [...d.params, { id: ++paramId, type: 'header', name: '', value: '', existing: false }])}><PlusIcon />Add a header</Button></div>
              </div>
            )}
            {d.mcpAuth === 'oauth' && (
              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" variant="outline" size="sm" onClick={connect} disabled={tools.status === 'connecting' || !d.server.trim()} aria-busy={tools.status === 'connecting' || undefined}>
                  <PlugIcon />{tools.status === 'connecting' ? 'Waiting for you to approve…' : source?.status === 'reconnect' ? 'Reconnect' : 'Connect'}
                </Button>
                <p className="text-xs text-subtle">
                  {source?.mcp?.connection?.status === 'ok' ? 'Connected. ' : ''}Opens the server’s sign-in in a new tab. aired keeps the sign-in encrypted and refreshes it.
                </p>
              </div>
            )}

            {tools.status === 'error' && (
              <div className="grid gap-2" role="alert">
                <p className="text-[13px] break-words text-destructive">{tools.message}</p>
                {tools.signIn && d.mcpAuth !== 'token' && tools.scopes !== undefined && (
                  <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
                    <Field id={id('scope')} label="Scopes to allow" hint="Space-separated. Give aired the least it needs to read.">
                      <Input id={id('scope')} value={scope} onChange={(e) => setScope(e.target.value)} placeholder={tools.scopes || 'read'} spellCheck={false} className="font-mono text-[13px] md:text-[13px]" />
                    </Field>
                    <Button type="button" size="sm" onClick={connect} disabled={!scope.trim()} className="sm:mb-[1.375rem]"><PlugIcon />Connect with these scopes</Button>
                  </div>
                )}
                {tools.signIn && d.mcpAuth !== 'token' && tools.scopes === undefined && (
                  <div><Button type="button" size="sm" onClick={connect}><PlugIcon />Connect with OAuth</Button></div>
                )}
              </div>
            )}
            {tools.status === 'done' && (
              <div className="grid gap-1.5">
                <p className="text-sm font-medium" id={id('tools')}>{tools.server ? `${tools.server}’s tools` : 'Tools'} <span className="font-normal text-subtle">· aired only calls tools that read</span></p>
                {tools.tools.length === 0 && <p className="text-sm text-muted-foreground">This server lists no tools.</p>}
                <div role="radiogroup" aria-labelledby={id('tools')} className="grid max-h-72 gap-1 overflow-y-auto rounded-lg border border-input p-1">
                  {tools.tools.map((t) => {
                    const on = d.tool === t.name
                    const usable = t.read_only !== 'no'
                    const r = READ_ONLY[t.read_only]
                    return (
                      <button key={t.name} type="button" role="radio" aria-checked={on} disabled={!usable}
                        onClick={() => { if (t.name !== d.tool) setMcp('tool', t.name) }}
                        className={cn('grid gap-0.5 rounded-md px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring', on ? 'bg-tint' : 'hover:bg-tint/60', !usable && 'cursor-not-allowed opacity-60')}>
                        <span className="flex flex-wrap items-center gap-2"><span className="font-mono text-[13px]">{t.name}</span><span className={cn('text-xs', r.className)}>{r.label}</span></span>
                        {t.description && <span className="line-clamp-2 text-xs text-subtle">{t.description}</span>}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_9rem]">
              <Field id={id('tool')} label="Tool">
                <Input id={id('tool')} value={d.tool} onChange={(e) => setMcp('tool', e.target.value)} placeholder="list_issues" spellCheck={false} className="font-mono text-[13px] md:text-[13px]" aria-invalid={bad('config.tool')} />
              </Field>
              <Field id={id('result')} label="Rows from">
                <NativeSelect id={id('result')} value={d.result} onChange={(e) => set('result', e.target.value as Draft['result'])} aria-invalid={bad('config.result')}>
                  <option value="auto">Detect</option>
                  <option value="structured">Structured</option>
                  <option value="json">Text as JSON</option>
                  <option value="csv">Text as CSV</option>
                </NativeSelect>
              </Field>
            </div>
            {(() => {
              const t = tools.status === 'done' ? tools.tools.find((x) => x.name === d.tool) : undefined
              const props = Object.entries(t?.input_schema?.properties ?? {})
              const req = new Set(t?.input_schema?.required ?? [])
              return (
                <Field id={id('args')} label="Arguments" optional hint={props.length > 0
                  ? <>It takes {props.map(([k, v], i) => <span key={k}>{i > 0 && ', '}<code className="font-mono">{k}</code>{req.has(k) ? ' (required)' : ''}{v?.description ? ` — ${v.description.slice(0, 80).replace(/\.$/, '')}` : ''}</span>)}.</>
                  : 'JSON, sent to the tool on every refresh.'}>
                  <Textarea id={id('args')} value={d.args} onChange={(e) => setMcp('args', e.target.value)} className="font-mono text-[13px] md:text-[13px]" rows={3} spellCheck={false}
                    placeholder={'{ "team": "ENG", "limit": 50 }'} aria-invalid={bad('config.arguments')} />
                </Field>
              )
            })()}
            {(() => {
              const t = tools.status === 'done' ? tools.tools.find((x) => x.name === d.tool) : undefined
              const unknown = t ? t.read_only === 'unknown' : d.confirm || source?.mcp?.read_only.basis === 'owner_confirmed'
              if (!unknown) return null
              return (
                <label className="flex items-start gap-2.5 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2.5 text-sm">
                  <input type="checkbox" className="mt-0.5 size-4 accent-current" checked={d.confirm} onChange={(e) => set('confirm', e.target.checked)} aria-invalid={bad('config.confirm_read_only')} />
                  <span><b className="font-medium">This tool only reads.</b> <span className="text-muted-foreground">The server doesn’t say. aired calls it on a schedule only if you confirm, and the page’s Data panel shows that you did.</span></span>
                </label>
              )
            })()}
            <div className="grid gap-2 rounded-lg border border-input px-3 py-2.5 text-sm">
              <label className="flex items-start gap-2.5">
                <input type="checkbox" className="mt-0.5 size-4 accent-current" checked={d.perViewer} onChange={(e) => set('perViewer', e.target.checked)} aria-invalid={bad('config.per_viewer')} />
                <span><b className="font-medium">Each viewer connects their own account.</b> <span className="text-muted-foreground">On a page shared with named people, each person signs in to this server themselves and sees only their own rows. You see how many connected, never their data. Only tools the server marks read-only run; no schedule.{editing && source?.config.per_viewer === true ? ' Changing the server, tool, arguments, transform or who sees the rows disconnects everyone.' : ''}</span></span>
              </label>
              {d.perViewer && (
                <Field id={id('viewer-rows')} label="Who sees a viewer’s rows">
                  <NativeSelect id={id('viewer-rows')} value={d.viewerRows} onChange={(e) => set('viewerRows', e.target.value as Draft['viewerRows'])} aria-invalid={bad('config.viewer_rows')}>
                    <option value="private">Only them, on aired’s own page (the page’s code never gets them)</option>
                    <option value="page">Them, and the page’s code, to chart them (viewers are told)</option>
                  </NativeSelect>
                </Field>
              )}
            </div>
          </>
        )}
      </div>

      <div className="grid gap-4 border-b border-border px-5 py-4 sm:grid-cols-2">
        <Field id={id('name')} label="Dataset name" hint={editing
          ? 'The page reads it by this name, so it can’t change.'
          : <>The page reads it with <code className="font-mono">aired.data.get("{NAME_RE.test(d.name) ? d.name : 'sales'}")</code>. a–z, 0–9 and _.</>}>
          <Input id={id('name')} value={d.name} disabled={editing} maxLength={40} placeholder="sales" spellCheck={false} autoCapitalize="off"
            className="font-mono text-[13px] md:text-[13px]" onChange={(e) => set('name', e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} aria-invalid={bad('name')} />
        </Field>
        <Field id={id('desc')} label="Description" optional hint="Shows in the page’s Data panel.">
          <Input id={id('desc')} value={d.description} maxLength={200} onChange={(e) => set('description', e.target.value)} placeholder="Sales by region, from the team sheet" aria-invalid={bad('description')} />
        </Field>
      </div>

      <div className="grid gap-4 border-b border-border px-5 py-4">
        <div className="grid gap-2">
          <span className="text-sm font-medium" id={id('sched')}>Refresh</span>
          <ToggleGroup aria-labelledby={id('sched')} variant="pill" spacing={1.5} value={[d.schedule]} onValueChange={(v: unknown[]) => { if (v.length) set('schedule', v[0] as ScheduleKind) }} className="flex-wrap">
            {SCHEDULES.map((s) => {
              const allowed = limits.schedules.includes(s.key)
              return (
                <ToggleGroupItem key={s.key} value={s.key} disabled={!allowed} title={allowed ? undefined : 'Needs Pro'}>
                  {s.label}{!allowed && <span className="text-[11px] text-subtle">Pro</span>}
                </ToggleGroupItem>
              )
            })}
          </ToggleGroup>
          {(d.schedule === 'daily' || d.schedule === 'weekly') && (
            <div className="flex flex-wrap items-center gap-2">
              {d.schedule === 'weekly' && (
                <NativeSelect aria-label="Day" value={String(d.day)} onChange={(e) => set('day', Number(e.target.value))} className="w-36">
                  {WEEKDAYS.map((w, i) => <option key={w} value={i}>{w}</option>)}
                </NativeSelect>
              )}
              <span className="text-sm text-muted-foreground">at</span>
              <Input aria-label="Time, UTC" type="time" step={60} value={d.at} onChange={(e) => set('at', e.target.value || '06:00')} className="w-32 dark:[color-scheme:dark]" aria-invalid={bad('schedule')} />
              <span className="text-sm text-muted-foreground">UTC{localTimeOf(d.at) && <span className="text-subtle"> · {localTimeOf(d.at)} your time</span>}</span>
            </div>
          )}
          {free && <p className="text-xs text-subtle">Free sources refresh daily, weekly or when you refresh them. <a href="#billing" className="text-foreground underline-offset-4 hover:underline">Pro refreshes every 5 minutes</a>.</p>}
        </div>

        <div className="grid gap-2">
          <span className="text-sm font-medium" id={id('stale')}>Refresh when opened if older than</span>
          <ToggleGroup aria-labelledby={id('stale')} variant="pill" spacing={1.5} value={[STALE.find((s) => s.seconds === d.stale)?.key ?? 'off']}
            onValueChange={(v: unknown[]) => { if (v.length) set('stale', STALE.find((s) => s.key === v[0])?.seconds ?? null) }} className="flex-wrap">
            {STALE.map((s) => {
              const allowed = s.seconds === null || s.seconds >= limits.min_stale_after
              return (
                <ToggleGroupItem key={s.key} value={s.key} disabled={!allowed} title={allowed ? undefined : 'Needs Pro'}>
                  {s.label}{!allowed && <span className="text-[11px] text-subtle">Pro</span>}
                </ToggleGroupItem>
              )
            })}
          </ToggleGroup>
          <p className="text-xs text-subtle">When someone opens the page and the rows are older than this, aired fetches fresh ones first.</p>
        </div>
      </div>

      <Collapsible open={advanced} onOpenChange={setAdvanced} className="border-b border-border">
        <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          <span>Reshape the rows <span className="text-subtle">· advanced</span></span>
          <ChevronDownIcon className={cn('size-4 transition-transform', advanced && 'rotate-180')} />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="grid gap-1.5 px-5 pb-4">
            <label htmlFor={id('transform')} className="sr-only">Transform</label>
            <Textarea id={id('transform')} value={d.transform} onChange={(e) => set('transform', e.target.value)} rows={5} spellCheck={false} className="font-mono text-[13px] md:text-[13px]"
              placeholder={'{\n  "filter": [{ "field": "status", "op": "eq", "value": "won" }],\n  "group": { "by": ["region"], "aggregates": [{ "op": "sum", "field": "total", "as": "total" }] },\n  "sort": [{ "field": "total", "dir": "desc" }]\n}'}
              aria-invalid={bad('transform')} />
            <p className="text-xs text-subtle">
              Optional JSON with <code className="font-mono">root</code>, <code className="font-mono">filter</code>, <code className="font-mono">group</code>, <code className="font-mono">fields</code>, <code className="font-mono">rename</code>, <code className="font-mono">sort</code> and <code className="font-mono">limit</code>, applied after each fetch. <a href="/docs#live-data-sources" className="text-foreground underline-offset-4 hover:underline">How it works</a>
            </p>
          </div>
        </CollapsibleContent>
      </Collapsible>

      {test.status === 'done' && (
        <div className="border-b border-border">
          <p className="px-5 pt-3 pb-2 text-xs text-muted-foreground">
            <span className="text-ok">Connected.</span> {plural(test.result.row_count, 'row')} · {plural(test.result.columns.length, 'column')} · {durationWords(test.result.duration_ms)} · {sizeWords(test.result.bytes)}
            {test.result.rows.length < test.result.row_count && <span className="text-subtle"> · first {test.result.rows.length} shown</span>}
          </p>
          {test.result.note && <p className="px-5 pb-2 text-xs text-warn">{test.result.note}</p>}
          <RowsTable columns={test.result.columns} rows={test.result.rows} />
        </div>
      )}
      {test.status === 'error' && (
        <div className="border-b border-border px-5 py-3" role="alert">
          <p className="text-sm font-medium text-destructive">Couldn’t fetch the rows</p>
          <p className="mt-0.5 text-[13px] break-words text-destructive">{test.message}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 px-5 py-3">
        <Button onClick={save} disabled={saving} aria-busy={saving || undefined}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Save source'}</Button>
        <Button variant="outline" onClick={runTest} disabled={test.status === 'testing' || saving} aria-busy={test.status === 'testing' || undefined}>
          <FlaskConicalIcon />{test.status === 'testing' ? 'Testing…' : 'Test connection'}
        </Button>
        {onCancel && !saving && <Button variant="ghost" onClick={onCancel}>Cancel</Button>}
        {error && <p className="w-full text-[13px] break-words text-destructive" role="alert">{error.message}</p>}
      </div>
    </div>
  )
}
