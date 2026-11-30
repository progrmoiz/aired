// One data source on the Sources view: its name and where it reads from,
// how it's doing, when it last updated and refreshes next, which secrets are
// set, and Refresh now / Run history / Edit / Remove. Edit swaps the card
// for the form; Remove asks for a second click.
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { HistoryIcon, KeyRoundIcon, PencilIcon, PlugIcon, RefreshCwIcon, ShieldCheckIcon, Trash2Icon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { SourceForm } from '@/components/sources/source-form'
import { getJson } from '@/lib/api'
import { plural, relativeAge } from '@/lib/format'
import {
  TRIGGERS, connectMcp, durationWords, kindLabel, secretParts, send, sourcesPath, untilWords,
  type Run, type RunResult, type Source, type SourceLimits, type SourceStatus,
} from '@/lib/data-sources'
import { cn } from '@/lib/utils'

const STATUS: Record<SourceStatus, { label: string; dot: string }> = {
  ok: { label: 'Working', dot: 'bg-ok' },
  error: { label: 'Failing', dot: 'bg-destructive' },
  never: { label: 'Not run yet', dot: 'bg-subtle' },
  running: { label: 'Refreshing', dot: 'bg-mark animate-pulse' },
  paused: { label: 'Paused', dot: 'bg-warn' },
  reconnect: { label: 'Reconnect', dot: 'bg-warn' },
}

export function StatusBadge({ status }: { status: SourceStatus }) {
  const s = STATUS[status]
  return (
    <Badge variant="outline" className="h-6 gap-1.5 rounded-full px-2.5 font-normal text-muted-foreground">
      <span className={cn('size-1.5 rounded-full', s.dot)} aria-hidden="true" />{s.label}
    </Badge>
  )
}

/** What a run brought back, for a toast. */
export function runWords(name: string, run: RunResult | null): { ok: boolean; text: string } {
  if (run === null) return { ok: true, text: `Saved ${name}` }
  if (run.status === 'ok') return { ok: true, text: `${name}: ${plural(run.rows, 'row')}` }
  if (run.status === 'error') return { ok: false, text: `${name} didn’t refresh: ${run.error}` }
  return { ok: true, text: `${name} is already refreshing` }
}

export function SourceCard({ pageId, source, limits, onChange, onRemoved }: {
  pageId: string; source: Source; limits: SourceLimits; onChange: (s: Source) => void; onRemoved: (s: Source) => void
}) {
  const [editing, setEditing] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [history, setHistory] = useState(false)
  const [runsKey, setRunsKey] = useState(0)
  const [armed, setArmed] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const disarm = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (disarm.current) clearTimeout(disarm.current) }, [])

  async function refresh() {
    setRefreshing(true)
    const res = await send<{ source: Source; run: RunResult }>('POST', sourcesPath(pageId, `/${encodeURIComponent(source.id)}/refresh`))
    setRefreshing(false)
    if (!res.ok) {
      if (res.error.status === 402) toast.error(res.error.message, { action: { label: 'See Pro', onClick: () => { window.location.hash = '#billing' } } })
      else toast.error(res.error.message)
      return
    }
    onChange(res.data.source)
    setRunsKey((k) => k + 1)
    const w = runWords(source.name, res.data.run)
    if (w.ok) toast.success(w.text)
    else toast.error(w.text)
  }

  /** An mcp source's OAuth sign-in expired or was revoked: sign in again, then refresh. */
  async function reconnect() {
    if (!source.mcp) return
    setConnecting(true)
    const res = await connectMcp(source.mcp.server, { ...(source.mcp.connection?.id ? { connection: source.mcp.connection.id } : {}) })
    setConnecting(false)
    if (!res.ok) { toast.error(res.error.message); return }
    toast.success(`Connected ${res.connection.host}`)
    await refresh()
  }

  async function remove() {
    if (!armed) {
      setArmed(true)
      disarm.current = setTimeout(() => setArmed(false), 4000)
      return
    }
    if (disarm.current) clearTimeout(disarm.current)
    setRemoving(true)
    const res = await send<{ data_removed: boolean }>('DELETE', sourcesPath(pageId, `/${encodeURIComponent(source.id)}`))
    setRemoving(false)
    setArmed(false)
    if (!res.ok) { toast.error(res.error.message); return }
    toast.success(res.data.data_removed ? `Removed ${source.name} and its rows` : `Removed ${source.name}`)
    onRemoved(source)
  }

  if (editing) {
    return (
      <Card className="gap-0 py-0">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3">
          <p className="min-w-0 truncate text-sm font-medium">Edit <span className="font-mono">{source.name}</span> <span className="font-normal text-subtle">· {kindLabel(source.kind)}</span></p>
        </div>
        <SourceForm pageId={pageId} limits={limits} source={source}
          onCancel={() => setEditing(false)}
          onSaved={(s, run) => {
            onChange(s)
            setEditing(false)
            setRunsKey((k) => k + 1)
            const w = runWords(s.name, run)
            if (run === null || w.ok) toast.success(run === null ? 'Saved' : `Saved. ${w.text}`)
            else toast.error(`Saved. ${w.text}`)
          }} />
      </Card>
    )
  }

  const status: SourceStatus = refreshing ? 'running' : source.status
  // Per viewer: how many connected and how their last runs went; never their rows.
  const pv = source.per_viewer
  const facts = (pv
    ? [
        `${plural(pv.viewers.connected, 'viewer')} connected`,
        pv.viewers.error + pv.viewers.reconnect > 0 ? `${pv.viewers.error + pv.viewers.reconnect} need attention` : null,
        pv.viewers.last_run_at ? `Last run ${relativeAge(pv.viewers.last_run_at)}` : null,
        pv.rows_mode === 'page' ? 'Rows: viewer and page code' : 'Rows: viewer only',
      ]
    : [
        source.last_ok_at ? `Updated ${relativeAge(source.last_ok_at)}` : 'Never updated',
        typeof source.rows === 'number' ? plural(source.rows, 'row') : null,
        source.schedule_text,
        source.next_run_at && !source.paused ? `Next refresh ${untilWords(source.next_run_at)}` : null,
      ]).filter(Boolean) as string[]

  return (
    <Card className="gap-0 py-0">
      <div className="grid gap-2 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate font-mono text-[15px] font-medium">{source.name}</h3>
          </div>
          <StatusBadge status={status} />
        </div>
        <p className="text-sm text-muted-foreground">{source.summary}{source.description && <span className="text-subtle"> · {source.description}</span>}</p>
        <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-subtle">
          {facts.map((f, i) => <span key={i} title={i === 0 && source.last_ok_at ? new Date(source.last_ok_at).toLocaleString() : undefined}>{f}</span>)}
        </p>
        {source.secrets?.length > 0 && (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <KeyRoundIcon className="size-3 opacity-70" aria-hidden="true" />
            {source.secrets.map((s) => {
              const p = secretParts(s)
              return <span key={s} className="rounded-md border border-border px-1.5 py-0.5"><span className="font-mono">{p.name}</span>{p.kind && ` ${p.kind}`}: set</span>
            })}
          </p>
        )}
        {source.status === 'error' && source.last_error && (
          <p className="text-[13px] break-words text-destructive" role="status">
            {source.last_error}{source.fail_count > 1 && <span className="text-destructive/80"> · failed {source.fail_count} times in a row</span>}
          </p>
        )}
        {pv && <p className="text-[13px] text-muted-foreground">Each person the page is shared with connects their own account and sees only their own rows. Their copy runs when they open the page. You see counts, never their data.</p>}
        {source.status === 'paused' && <p className="text-[13px] text-warn">Paused, so it doesn’t refresh on its schedule. {source.kind === 'mcp' && source.last_error ? `${source.last_error} ` : ''}{source.kind === 'mcp' ? 'Fix it with Edit, or refresh it to try again.' : 'Refresh it now to start it again.'}</p>}
        {source.status === 'reconnect' && (
          <p className="text-[13px] text-warn" role="status">
            The sign-in to {source.mcp ? new URL(source.mcp.server).hostname : 'the server'} expired or was revoked{source.mcp?.connection?.last_error ? ` (${source.mcp.connection.last_error})` : ''}. Reconnect to keep it refreshing; the last rows stay on the page.
          </p>
        )}
        {source.mcp && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ShieldCheckIcon className="size-3 opacity-70" aria-hidden="true" />
            {source.mcp.read_only.basis === 'owner_confirmed'
              ? <>Read-only on your word{source.mcp.read_only.confirmed_at ? `, confirmed ${new Date(source.mcp.read_only.confirmed_at).toLocaleDateString()}` : ''}: the server doesn’t mark <span className="font-mono">{source.mcp.tool}</span>.</>
              : <>The server marks <span className="font-mono">{source.mcp.tool}</span> read-only. aired checks again before every refresh.</>}
          </p>
        )}
        {source.note && source.status === 'ok' && <p className="text-xs text-warn">{source.note}</p>}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-4 py-2.5">
        {!pv && (
          <Button variant="outline" size="sm" onClick={refresh} disabled={refreshing || source.status === 'running'} aria-busy={refreshing || undefined}>
            <RefreshCwIcon className={cn(refreshing && 'animate-spin')} />{refreshing ? 'Refreshing…' : 'Refresh now'}
          </Button>
        )}
        {source.status === 'reconnect' && source.mcp && (
          <Button size="sm" onClick={reconnect} disabled={connecting} aria-busy={connecting || undefined}><PlugIcon />{connecting ? 'Waiting for you to approve…' : 'Reconnect'}</Button>
        )}
        <Button variant="ghost" size="sm" aria-expanded={history} onClick={() => setHistory((h) => !h)}><HistoryIcon />Run history</Button>
        <Button variant="ghost" size="sm" onClick={() => setEditing(true)}><PencilIcon />Edit</Button>
        <Button variant={armed ? 'destructive' : 'ghost'} size="sm" className={cn('ml-auto', armed && 'text-destructive')} onClick={remove} onBlur={() => { if (armed && !removing) setArmed(false) }} disabled={removing}>
          <Trash2Icon />{removing ? 'Removing…' : armed ? 'Remove source and its rows?' : 'Remove'}
        </Button>
      </div>

      {history && <Runs key={runsKey} pageId={pageId} sourceId={source.id} />}
    </Card>
  )
}

type RunsState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; runs: Run[] }

function Runs({ pageId, sourceId }: { pageId: string; sourceId: string }) {
  const [state, setState] = useState<RunsState>({ status: 'loading' })
  const load = useCallback(() => {
    setState({ status: 'loading' })
    getJson<{ runs: Run[] }>(sourcesPath(pageId, `/${encodeURIComponent(sourceId)}/runs?limit=20`))
      .then((d) => setState({ status: 'ready', runs: d.runs }))
      .catch(() => setState({ status: 'error' }))
  }, [pageId, sourceId])
  useEffect(load, [load])

  return (
    <div className="border-t border-border">
      {state.status === 'loading' && <div className="px-5 py-3" aria-busy="true" aria-label="Loading runs"><Skeleton className="h-20 rounded-lg" /></div>}
      {state.status === 'error' && (
        <div className="flex flex-wrap items-center gap-3 px-5 py-3">
          <p className="text-sm text-muted-foreground">Couldn’t load the runs.</p>
          <Button variant="outline" size="sm" onClick={load}>Try again</Button>
        </div>
      )}
      {state.status === 'ready' && state.runs.length === 0 && <p className="px-5 py-3 text-sm text-muted-foreground">It hasn’t run yet.</p>}
      {state.status === 'ready' && state.runs.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow className="bg-tint/60 hover:bg-tint/60">
              <TableHead className="pl-5 text-xs font-medium text-subtle">When</TableHead>
              <TableHead className="text-xs font-medium text-subtle">Why</TableHead>
              <TableHead className="text-xs font-medium text-subtle">Result</TableHead>
              <TableHead className="text-right text-xs font-medium text-subtle">Rows</TableHead>
              <TableHead className="text-right text-xs font-medium text-subtle">Took</TableHead>
              <TableHead className="pr-5 text-xs font-medium text-subtle">Error</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {state.runs.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="pl-5 text-[13px] whitespace-nowrap text-muted-foreground" title={new Date(r.started_at).toLocaleString()}>{relativeAge(r.started_at)}</TableCell>
                <TableCell className="text-[13px] whitespace-nowrap">{TRIGGERS[r.trigger] ?? r.trigger}</TableCell>
                <TableCell className={cn('text-[13px] whitespace-nowrap', r.status === 'ok' ? 'text-ok' : r.status === 'error' ? 'text-destructive' : 'text-muted-foreground')}>
                  {r.status === 'ok' ? 'OK' : r.status === 'error' ? 'Failed' : r.status}
                </TableCell>
                <TableCell className="text-right text-[13px] tabular-nums">{typeof r.rows === 'number' ? r.rows.toLocaleString() : ''}</TableCell>
                <TableCell className="text-right text-[13px] whitespace-nowrap tabular-nums text-muted-foreground">{durationWords(r.duration_ms)}</TableCell>
                <TableCell className="max-w-80 truncate pr-5 text-[13px] text-destructive" title={r.error ?? r.note ?? undefined}>
                  {r.error ?? (r.note ? <span className="text-warn">{r.note}</span> : '')}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
