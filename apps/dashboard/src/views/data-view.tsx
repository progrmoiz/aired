// #data/<page id>: the page's database (aired.db). Its collections with their
// rows, the rules (an editor with starting points), JSON and CSV export,
// clearing, and the datasets data sources wrote. Responses from
// aired.collect stay on their own view, linked from here.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeftIcon, DatabaseIcon, DownloadIcon, ExternalLinkIcon, InboxIcon, LockIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { CopyRow, LoadError, ViewHeader } from '@/components/common'
import type { PagesState } from '@/App'
import { getJson, mutate, readJson } from '@/lib/api'
import { plural, relativeAge, sizeWords } from '@/lib/format'
import { cn } from '@/lib/utils'

type Who = 'owner' | 'viewer' | 'self' | 'none'
type Rule = { read: Who; write: Who; private?: boolean }
type Rules = Record<string, Rule>
type Overview = {
  id: string
  url: string
  title: string | null
  on: boolean
  rules: Rules
  usage: { rows: number; bytes: number; version: number }
  limits: { rows: number; stored_bytes: number; rules: number; row_bytes: number }
  collections: Array<{ collection: string; rule: string | null; private: boolean; rows: number; bytes: number; updated_at: string }>
  datasets: Array<{ name: string; version: number; size: number; rows: number | null; updated_at: string }>
}
type Row = {
  collection: string
  id: string
  data: unknown
  author: { id: string; kind: string; name: string | null; email: string | null }
  editor?: { id: string; kind: string; name: string | null; email: string | null }
  private?: boolean
  created_at: string
  updated_at: string
}
type RowsReport = { collection: string; private: boolean; total: number; rows: Row[]; cursor: string | null }
type State = { status: 'loading' } | { status: 'missing' } | { status: 'error' } | { status: 'ready'; data: Overview }

const WHO: Who[] = ['viewer', 'self', 'owner', 'none']
const WHO_WORDS: Record<Who, string> = { viewer: 'Anyone with the page', self: 'Only the author', owner: 'Only you', none: 'Nobody' }
const MAX_COLUMNS = 6

/** Starting points for the rules editor. */
const PRESETS: Array<{ label: string; rules: Rules }> = [
  { label: 'Poll', rules: { 'votes/{viewer}': { read: 'viewer', write: 'self' } } },
  { label: 'Shared list', rules: { tasks: { read: 'viewer', write: 'viewer' } } },
  { label: 'Per-person', rules: { 'me/*': { read: 'self', write: 'self' } } },
  { label: 'Results only you post', rules: { results: { read: 'viewer', write: 'owner' } } },
]

const ASK_AI = 'Make this page save to aired.db so many people can use it at once, and tell me which rules to set.'

export function DataView({ pageId, pages }: { pageId: string; pages: PagesState }) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [selected, setSelected] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<string | null | false>(false)
  const page = pages.status === 'ready' ? pages.pages.find((p) => p.id === pageId) : undefined
  const base = `/api/pages/${encodeURIComponent(pageId)}`

  const load = useCallback(() => {
    if (!pageId) return
    getJson<Overview>(`${base}/db`)
      .then((data) => {
        setState({ status: 'ready', data })
        setSelected((s) => (s !== null && data.collections.some((c) => c.collection === s) ? s : data.collections[0]?.collection ?? null))
      })
      .catch((err: { status?: number }) => setState({ status: err.status === 404 ? 'missing' : 'error' }))
  }, [pageId, base])
  useEffect(load, [load])

  const data = state.status === 'ready' ? state.data : null
  const title = page?.title || data?.title || 'Untitled page'

  async function clear(collection: string | null) {
    const res = await mutate('DELETE', `${base}/db`, collection === null ? { all: true } : { collection })
    if (!res.ok) { toast.error(String((await readJson(res)).error ?? 'Could not clear')); return false }
    const body = (await readJson(res)) as { deleted?: number }
    toast.success(`Deleted ${plural(body.deleted ?? 0, 'row')}`)
    load()
    return true
  }

  if (!pageId) {
    return (
      <div className="grid gap-5">
        <ViewHeader title="Data" description="Open a page’s menu and pick Data." />
      </div>
    )
  }

  const description = (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <a href="#pages" className="inline-flex items-center gap-1.5 hover:text-foreground"><ArrowLeftIcon className="size-3.5" />All your pages</a>
      <a href={`/p/${pageId}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 font-mono text-[13px] hover:text-foreground">
        {window.location.host}/p/{pageId}<ExternalLinkIcon className="size-3.5" />
      </a>
      <a href={`#responses/${pageId}`} className="inline-flex items-center gap-1.5 hover:text-foreground"><InboxIcon className="size-3.5" />Responses</a>
    </span>
  )

  const action = data && data.usage.rows > 0 && (
    <div className="flex flex-wrap items-center gap-2">
      <a href={`${base}/db/export?format=json`} download className={buttonVariants({ variant: 'outline', size: 'lg' })}><DownloadIcon />Export all (JSON)</a>
      <Button variant="outline" size="lg" onClick={() => setConfirm(null)}><Trash2Icon />Clear all</Button>
    </div>
  )

  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader title={title} description={description} action={action} />
      {state.status === 'loading' && <div className="grid gap-5" aria-busy="true" aria-label="Loading data"><Skeleton className="h-24 rounded-xl" /><Skeleton className="h-80 rounded-xl" /></div>}
      {state.status === 'missing' && (
        <Card className="flex-row flex-wrap items-center justify-between gap-3 px-5 py-4">
          <p className="text-sm text-muted-foreground">This page isn’t in your account.</p>
          <a href="#pages" className={buttonVariants({ variant: 'outline' })}>See all your pages</a>
        </Card>
      )}
      {state.status === 'error' && <LoadError what="the page’s data" onRetry={load} />}
      {data && (
        <>
          <Summary data={data} />
          {data.collections.length > 0 && (
            <div className="grid min-w-0 gap-3">
              <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Collections">
                {data.collections.map((c) => (
                  <Button key={c.collection} role="tab" aria-selected={selected === c.collection} variant="outline" size="sm"
                    className={cn('rounded-full', selected === c.collection ? 'border-foreground/40 text-foreground' : 'text-muted-foreground')}
                    onClick={() => setSelected(c.collection)}>
                    {c.private && <LockIcon className="size-3" />}{c.collection}<span className="tabular-nums text-subtle">{c.rows.toLocaleString()}</span>
                  </Button>
                ))}
              </div>
              {selected && <Collection key={`${selected}:${data.usage.version}`} base={base} collection={selected} onClear={() => setConfirm(selected)} onChanged={load} />}
            </div>
          )}
          <RulesEditor base={base} data={data} onSaved={load} />
          {data.datasets.length > 0 && <Datasets base={base} data={data} onChanged={load} />}
          {!data.on && data.collections.length === 0 && <HowTo />}
          <p className="text-xs text-subtle">Rows are what visitors wrote on the page. Rules are checked on aired’s server; the page itself can never act as you. Deleting the page deletes its data.</p>
        </>
      )}
      <AlertDialog open={confirm !== false} onOpenChange={(o) => { if (!o) setConfirm(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === null ? 'Clear every collection?' : `Clear ${confirm || ''}?`}</AlertDialogTitle>
            <AlertDialogDescription>Every row goes, for you and for everyone using the page. This can’t be undone. Export first if you want a copy.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="destructive" className="bg-destructive text-background hover:bg-destructive/85 dark:bg-destructive dark:hover:bg-destructive/85"
              onClick={async () => { if (confirm !== false && (await clear(confirm))) setConfirm(false) }}>Clear</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function Summary({ data }: { data: Overview }) {
  const share = data.limits.rows > 0 ? Math.min(100, Math.round((data.usage.rows / data.limits.rows) * 100)) : 0
  const last = data.collections.map((c) => c.updated_at).sort().pop()
  return (
    <Card className="gap-0 py-0">
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 px-5 py-4 lg:grid-cols-4">
        <Kpi label="Database" value={data.on ? 'On' : 'Off'} sub={data.on ? plural(Object.keys(data.rules).length, 'rule') : 'Set rules to turn it on'} />
        <Kpi label="Rows" value={data.usage.rows.toLocaleString()} sub={`of ${data.limits.rows.toLocaleString()} allowed`} bar={share} />
        <Kpi label="Size" value={sizeWords(data.usage.bytes) || '0 B'} sub={`of ${sizeWords(data.limits.stored_bytes)}`} />
        <Kpi label="Latest change" value={last ? relativeAge(last) : '—'} sub={last ? new Date(last).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Nothing saved yet'} />
      </div>
    </Card>
  )
}

function Kpi({ label, value, sub, bar }: { label: string; value: string; sub: string; bar?: number }) {
  return (
    <div className="min-w-0">
      <p className="truncate text-xs text-subtle">{label}</p>
      <p className="mt-1 truncate text-xl font-medium tracking-tight tabular-nums" title={value}>{value}</p>
      {bar !== undefined && (
        <div className="mt-1.5 h-1 w-full max-w-32 overflow-hidden rounded-full bg-tint" aria-hidden="true">
          <div className={cn('h-full rounded-full', bar >= 90 ? 'bg-destructive' : 'bg-mark')} style={{ width: `${Math.max(2, bar)}%` }} />
        </div>
      )}
      <p className="mt-1 truncate text-xs text-subtle">{sub}</p>
    </div>
  )
}

function cell(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

function byWords(r: Row): string {
  const first = authorWords(r.author)
  return r.editor && r.editor.id !== r.author.id ? `${first}, edited by ${authorWords(r.editor)}` : first
}

function authorWords(a: Row['author']): string {
  if (a.kind === 'owner') return 'You'
  if (a.email) return a.email
  if (a.name) return a.name
  return `Visitor ${a.id.slice(0, 6)}`
}

function Collection({ base, collection, onClear, onChanged }: { base: string; collection: string; onClear: () => void; onChanged: () => void }) {
  const [report, setReport] = useState<RowsReport | null>(null)
  const [failed, setFailed] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const q = `${base}/db/rows?collection=${encodeURIComponent(collection)}&limit=100`
  useEffect(() => {
    getJson<RowsReport>(q).then(setReport).catch(() => setFailed(true))
  }, [q])

  const columns = useMemo(() => {
    const seen: string[] = []
    for (const r of report?.rows ?? []) if (r.data && typeof r.data === 'object' && !Array.isArray(r.data)) for (const k of Object.keys(r.data)) if (!seen.includes(k)) seen.push(k)
    return seen
  }, [report])

  async function more() {
    if (!report?.cursor) return
    setLoadingMore(true)
    try {
      const next = await getJson<RowsReport>(`${q}&cursor=${encodeURIComponent(report.cursor)}`)
      setReport({ ...next, rows: [...report.rows, ...next.rows] })
    } catch {
      toast.error('Could not load more rows')
    } finally {
      setLoadingMore(false)
    }
  }

  async function remove(r: Row) {
    const res = await mutate('DELETE', `${base}/db/rows`, { collection, id: r.id, author: r.author.id })
    if (!res.ok) { toast.error(String((await readJson(res)).error ?? 'Could not delete')); return }
    toast.success('Row deleted')
    onChanged()
  }

  if (failed) return <LoadError what="the rows" onRetry={() => { setFailed(false); getJson<RowsReport>(q).then(setReport).catch(() => setFailed(true)) }} />
  if (report === null) return <Skeleton className="h-64 rounded-xl" />
  const shown = columns.slice(0, MAX_COLUMNS)
  const hidden = columns.slice(MAX_COLUMNS)
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3">
        <p className="text-sm text-muted-foreground">
          {plural(report.total, 'row')} in <span className="font-mono text-foreground">{collection}</span>
          {report.private && ' · private: only their authors see what they wrote'}
        </p>
        <div className="flex flex-wrap gap-2">
          <a href={`${base}/db/export?collection=${encodeURIComponent(collection)}&format=csv`} download className={buttonVariants({ variant: 'outline', size: 'sm' })}><DownloadIcon />CSV</a>
          <a href={`${base}/db/export?collection=${encodeURIComponent(collection)}&format=json`} download className={buttonVariants({ variant: 'outline', size: 'sm' })}><DownloadIcon />JSON</a>
          <Button variant="outline" size="sm" onClick={onClear}><Trash2Icon />Clear</Button>
        </div>
      </div>
      {report.rows.length === 0 ? (
        <p className="px-5 py-6 text-sm text-muted-foreground">No rows yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow className="bg-tint/60 hover:bg-tint/60">
              <TableHead className="w-36 pl-5 text-xs font-medium text-subtle">Updated</TableHead>
              <TableHead className="w-44 text-xs font-medium text-subtle">By</TableHead>
              <TableHead className="text-xs font-medium text-subtle">Id</TableHead>
              {shown.map((c) => <TableHead key={c} className="text-xs font-medium text-subtle">{c}</TableHead>)}
              {hidden.length > 0 && <TableHead className="text-xs font-medium text-subtle" title={hidden.join(', ')}>+{hidden.length} more</TableHead>}
              <TableHead className="w-10 pr-3"><span className="sr-only">Delete</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {report.rows.map((r) => {
              const d = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? (r.data as Record<string, unknown>) : {}
              const rest = hidden.filter((k) => k in d)
              return (
                <TableRow key={`${r.author.id}/${r.id}`} className="group">
                  <TableCell className="pl-5 text-[13px] whitespace-nowrap text-muted-foreground" title={new Date(r.updated_at).toLocaleString()}>{relativeAge(r.updated_at)}</TableCell>
                  <TableCell className="max-w-44 truncate text-[13px]" title={`${r.author.kind} · id ${r.author.id}`}>{byWords(r)}</TableCell>
                  <TableCell className="max-w-40 truncate font-mono text-[12px] text-muted-foreground">{r.id}</TableCell>
                  {report.private || r.private ? (
                    <TableCell colSpan={Math.max(1, shown.length)} className="text-[13px] text-subtle">Private</TableCell>
                  ) : shown.map((c) => {
                    const v = d[c]
                    return (
                      <TableCell key={c} className={cn('max-w-64 truncate text-[13px]', typeof v === 'number' && 'tabular-nums', typeof v === 'boolean' && (v ? 'text-ok' : 'text-subtle'))} title={cell(v)}>
                        {typeof v === 'boolean' ? (v ? 'Yes' : 'No') : cell(v)}
                      </TableCell>
                    )
                  })}
                  {hidden.length > 0 && (
                    <TableCell className="max-w-64 truncate font-mono text-[12px] text-subtle">{rest.length ? JSON.stringify(Object.fromEntries(rest.map((k) => [k, d[k]]))) : ''}</TableCell>
                  )}
                  <TableCell className="pr-3 text-right">
                    <Button variant="ghost" size="icon-sm" aria-label="Delete this row" className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100" onClick={() => remove(r)}>
                      <Trash2Icon />
                    </Button>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}
      {report.cursor && (
        <div className="flex justify-center border-t border-border py-3">
          <Button variant="outline" onClick={more} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load older rows'}</Button>
        </div>
      )}
    </Card>
  )
}

type DraftRule = { path: string; read: Who; write: Who; private: boolean }

function toDraft(rules: Rules): DraftRule[] {
  return Object.entries(rules).map(([path, r]) => ({ path, read: r.read, write: r.write, private: r.private === true }))
}

function RulesEditor({ base, data, onSaved }: { base: string; data: Overview; onSaved: () => void }) {
  const [draft, setDraft] = useState<DraftRule[]>(() => toDraft(data.rules))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setDraft(toDraft(data.rules)), [data.rules])
  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(data.rules))

  const set = (i: number, change: Partial<DraftRule>) => setDraft((d) => d.map((r, j) => (j === i ? { ...r, ...change } : r)))

  async function save() {
    setSaving(true)
    setError(null)
    const rules: Rules = {}
    for (const r of draft) if (r.path.trim()) rules[r.path.trim()] = { read: r.read, write: r.write, ...(r.private ? { private: true } : {}) }
    try {
      const res = await mutate('PUT', `${base}/db/rules`, { rules })
      if (!res.ok) { setError(String((await readJson(res)).error ?? 'Could not save the rules')); return }
      toast.success(Object.keys(rules).length ? 'Rules saved' : 'Database turned off')
      onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="gap-4 px-5 py-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <h2 className="flex items-center gap-2 text-[15px] font-medium"><DatabaseIcon className="size-4" />Rules</h2>
          <p className="max-w-[52em] text-sm text-muted-foreground">
            Who can read and write each collection. <span className="font-mono">votes/{'{viewer}'}</span> gives each visitor one row; <span className="font-mono">me/…</span> rows belong to each visitor alone.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {PRESETS.map((p) => (
            <Button key={p.label} variant="outline" size="sm" className="rounded-full"
              onClick={() => setDraft((d) => [...d.filter((r) => !(Object.keys(p.rules) as string[]).includes(r.path)), ...toDraft(p.rules)])}>
              <PlusIcon />{p.label}
            </Button>
          ))}
        </div>
      </div>
      {draft.length === 0 ? (
        <p className="text-sm text-subtle">No rules: the page has no database. Start from one of the buttons above.</p>
      ) : (
        <div className="grid gap-2">
          <div className="hidden grid-cols-[minmax(0,1.4fr)_1fr_1fr_auto_auto] gap-2 px-1 text-xs text-subtle sm:grid">
            <span>Path</span><span>Who reads</span><span>Who writes</span><span>Private</span><span />
          </div>
          {draft.map((r, i) => (
            <div key={i} className="grid grid-cols-2 items-center gap-2 sm:grid-cols-[minmax(0,1.4fr)_1fr_1fr_auto_auto]">
              <input aria-label="Path" value={r.path} onChange={(e) => set(i, { path: e.target.value })} placeholder="tasks"
                className="col-span-2 h-9 rounded-md border border-input bg-background px-3 font-mono text-[13px] sm:col-span-1" />
              <WhoSelect label="Who reads" value={r.read} onChange={(v) => set(i, { read: v, ...(v !== 'self' ? { private: false } : {}) })} />
              <WhoSelect label="Who writes" value={r.write} onChange={(v) => set(i, { write: v })} />
              <label className="flex items-center gap-2 text-[13px] text-muted-foreground" title="With “Only the author” reading: you see counts, not what they wrote">
                <input type="checkbox" checked={r.private} disabled={r.read !== 'self'} onChange={(e) => set(i, { private: e.target.checked })} />
                <span className="sm:sr-only">Private</span>
              </label>
              <Button variant="ghost" size="icon-sm" aria-label={`Remove ${r.path || 'this rule'}`} onClick={() => setDraft((d) => d.filter((_, j) => j !== i))}><XIcon /></Button>
            </div>
          ))}
          <Button variant="ghost" size="sm" className="justify-self-start" onClick={() => setDraft((d) => [...d, { path: '', read: 'viewer', write: 'viewer', private: false }])}>
            <PlusIcon />Add a path
          </Button>
        </div>
      )}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={save} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save rules'}</Button>
        {dirty && <Button variant="ghost" onClick={() => { setDraft(toDraft(data.rules)); setError(null) }}>Undo changes</Button>}
        <span className="text-xs text-subtle">{plural(data.limits.rules, 'path')} at most on your plan.</span>
      </div>
    </Card>
  )
}

function WhoSelect({ label, value, onChange }: { label: string; value: Who; onChange: (v: Who) => void }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value as Who)}
      className="h-9 min-w-0 rounded-md border border-input bg-background px-2 text-[13px]">
      {WHO.map((w) => <option key={w} value={w}>{WHO_WORDS[w]}</option>)}
    </select>
  )
}

function Datasets({ base, data, onChanged }: { base: string; data: Overview; onChanged: () => void }) {
  async function remove(name: string) {
    const res = await mutate('DELETE', `${base}/datasets/${encodeURIComponent(name)}`)
    if (!res.ok) { toast.error('Could not delete the dataset'); return }
    toast.success('Dataset deleted')
    onChanged()
  }
  return (
    <Card className="gap-3 px-5 py-5">
      <h2 className="text-[15px] font-medium">Datasets</h2>
      <p className="text-sm text-muted-foreground">Data aired fetches for the page. The page reads each with <code className="font-mono">aired.data.get(name)</code>.</p>
      <div className="grid gap-1">
        {data.datasets.map((d) => (
          <div key={d.name} className="group flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md px-2 py-1.5 hover:bg-tint/60">
            <span className="font-mono text-[13px]">{d.name}</span>
            <span className="text-xs text-subtle tabular-nums">{d.rows !== null ? `${plural(d.rows, 'row')} · ` : ''}{sizeWords(d.size)} · v{d.version} · {relativeAge(d.updated_at)}</span>
            <a className="ml-auto text-xs underline underline-offset-4 hover:text-foreground" href={`${base}/datasets/${encodeURIComponent(d.name)}`} target="_blank" rel="noopener noreferrer">View</a>
            <Button variant="ghost" size="icon-sm" aria-label={`Delete ${d.name}`} onClick={() => remove(d.name)}><Trash2Icon /></Button>
          </div>
        ))}
      </div>
    </Card>
  )
}

function HowTo() {
  return (
    <Card className="gap-4 px-6 py-6">
      <div className="grid gap-1">
        <h2 className="text-[15px] font-medium">Make the page a shared app</h2>
        <p className="max-w-[52em] text-sm text-muted-foreground">A poll, a tracker your team edits together, a checklist each person ticks for themselves: the page saves rows with aired.db, everyone sees changes within a second, and visitors need no account. Ask the AI tool that made the page:</p>
      </div>
      <CopyRow text={ASK_AI} label="Copy what to ask your AI tool" />
      <p className="text-xs text-subtle"><a className="underline underline-offset-4 hover:text-foreground" href="/docs#page-data">How it works</a></p>
    </Card>
  )
}
