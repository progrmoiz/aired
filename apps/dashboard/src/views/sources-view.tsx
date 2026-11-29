// #sources/<page id>: a page's data sources. aired fetches rows from the
// owner's sheet, database or app on a schedule and pushes them to the page,
// which reads them with aired.data.get(name). Here: the sources and how each
// is doing, adding and changing one (with a test first), the page's Data
// button settings, and the plan's limits.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeftIcon, BotIcon, ExternalLinkIcon, PlusIcon, RefreshCwIcon } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { LoadError, ViewHeader } from '@/components/common'
import { SourceCard, runWords } from '@/components/sources/source-card'
import { SourceForm } from '@/components/sources/source-form'
import { DataSettingsCard } from '@/components/sources/data-settings-card'
import type { PagesState } from '@/App'
import { getJson } from '@/lib/api'
import { send, sourcesPath, type RunResult, type Source, type SourcesReport } from '@/lib/data-sources'
import { cn } from '@/lib/utils'

type State = { status: 'loading' } | { status: 'missing' } | { status: 'error' } | { status: 'ready'; report: SourcesReport }

const POLL_MS = 5000

export function SourcesView({ pageId, pages }: { pageId: string; pages: PagesState }) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [adding, setAdding] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const page = pages.status === 'ready' ? pages.pages.find((p) => p.id === pageId) : undefined

  const load = useCallback((quiet = false) => {
    if (!pageId) return
    if (!quiet) setState({ status: 'loading' })
    getJson<SourcesReport>(sourcesPath(pageId))
      .then((report) => setState({ status: 'ready', report }))
      .catch((err: { status?: number }) => { if (!quiet) setState({ status: err.status === 404 ? 'missing' : 'error' }) })
  }, [pageId])
  useEffect(() => load(), [load])

  const report = state.status === 'ready' ? state.report : null
  const running = report?.sources.some((s) => s.status === 'running') ?? false

  // A source refreshing on its own (schedule, or a viewer opened the page): check back until it's done.
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => load(true), POLL_MS)
    return () => clearInterval(t)
  }, [running, load])

  const patch = (fn: (r: SourcesReport) => SourcesReport) => setState((s) => (s.status === 'ready' ? { status: 'ready', report: fn(s.report) } : s))
  const replace = (src: Source) => patch((r) => ({ ...r, sources: r.sources.map((x) => (x.id === src.id ? src : x)) }))

  function added(src: Source, run: RunResult | null) {
    patch((r) => ({ ...r, sources: [...r.sources.filter((x) => x.id !== src.id), src] }))
    setAdding(false)
    setFormKey((k) => k + 1)
    const w = runWords(src.name, run)
    if (w.ok) toast.success(run?.status === 'ok' ? `Added ${w.text}` : `Added ${src.name}`)
    else toast.error(`Added. ${w.text}`)
  }

  async function refreshAll() {
    setRefreshingAll(true)
    const res = await send<{ results: { id: string; name: string; run: RunResult }[]; sources?: Source[] }>('POST', sourcesPath(pageId, '/refresh'))
    setRefreshingAll(false)
    if (!res.ok) { toast.error(res.error.message); return }
    if (res.data.sources) { const fresh = res.data.sources; patch((r) => ({ ...r, sources: fresh })) }
    const failed = res.data.results.filter((x) => x.run.status === 'error')
    if (failed.length === 0) toast.success(`Refreshed ${res.data.results.length === 1 ? res.data.results[0]!.name : `${res.data.results.length} sources`}`)
    else toast.error(failed.length === 1 ? runWords(failed[0]!.name, failed[0]!.run).text : `${failed.length} sources didn’t refresh. See each one below.`)
  }

  const title = page?.title || 'Untitled page'
  const description = (
    <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <a href={pageId ? `#page/${encodeURIComponent(pageId)}` : '#pages'} className="inline-flex min-w-0 items-center gap-1.5 hover:text-foreground"><ArrowLeftIcon className="size-3.5 shrink-0" /><span className="truncate">{pageId ? title : 'All your pages'}</span></a>
      {pageId && (
        <a href={`/p/${pageId}`} target="_blank" rel="noopener noreferrer" className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[13px] hover:text-foreground">
          <span className="truncate">{window.location.host}/p/{pageId}</span><ExternalLinkIcon className="size-3.5 shrink-0" />
        </a>
      )}
    </span>
  )

  if (!pageId) {
    return (
      <div className="grid gap-5">
        <ViewHeader title="Data sources" description="Open a page’s settings and pick Data sources." />
      </div>
    )
  }

  const count = report?.sources.length ?? 0
  const full = report !== null && count >= report.limits.sources_per_page
  const action = report && count > 0 && (
    <Button variant="outline" size="lg" onClick={refreshAll} disabled={refreshingAll} aria-busy={refreshingAll || undefined}>
      <RefreshCwIcon className={cn(refreshingAll && 'animate-spin')} />{refreshingAll ? 'Refreshing…' : 'Refresh all'}
    </Button>
  )

  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader title="Data sources" description={description} action={action} />
      {state.status === 'loading' && <div className="grid gap-5" aria-busy="true" aria-label="Loading data sources"><Skeleton className="h-32 rounded-xl" /><Skeleton className="h-72 rounded-xl" /></div>}
      {state.status === 'missing' && (
        <Card className="flex-row flex-wrap items-center justify-between gap-3 px-5 py-4">
          <p className="text-sm text-muted-foreground">This page isn’t in your account.</p>
          <a href="#pages" className={buttonVariants({ variant: 'outline' })}>See all your pages</a>
        </Card>
      )}
      {state.status === 'error' && <LoadError what="the data sources" onRetry={() => load()} />}
      {report && (
        <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
          <div className="grid min-w-0 gap-4">
            {count === 0 && (
              <p className="text-sm text-muted-foreground">
                A source fetches rows from a sheet, a database or an app on a schedule, and the page reads them with <code className="font-mono text-[13px] text-foreground">aired.data.get("name")</code>.
              </p>
            )}
            {report.sources.map((s) => (
              <SourceCard key={s.id} pageId={pageId} source={s} limits={report.limits} onChange={replace}
                onRemoved={(gone) => patch((r) => ({ ...r, sources: r.sources.filter((x) => x.id !== gone.id) }))} />
            ))}

            {count === 0 || adding ? (
              <Card className="gap-0 py-0">
                <div className="border-b border-border px-5 py-3">
                  <p className="text-sm font-medium">Add a source</p>
                </div>
                <SourceForm key={formKey} pageId={pageId} limits={report.limits} onSaved={added} onCancel={count > 0 ? () => setAdding(false) : undefined} />
              </Card>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="outline" onClick={() => setAdding(true)} disabled={full}><PlusIcon />Add source</Button>
                {full && <p className="text-xs text-subtle">This page has as many sources as your plan allows.</p>}
              </div>
            )}
          </div>

          <aside className="grid min-w-0 gap-4 lg:sticky lg:top-24">
            <DataSettingsCard pageId={pageId} settings={report.settings} onChange={(settings) => patch((r) => ({ ...r, settings }))} />
            <Card className="gap-2 px-5 py-4">
              <p className="flex items-center gap-2 text-sm font-medium"><BotIcon className="size-4 text-muted-foreground" />Agent schedule</p>
              <p className="text-xs text-subtle">
                For data an AI has to produce, run an agent on a schedule and push with <code className="font-mono">update_data</code>. See <code className="font-mono">aired schedule</code>.
              </p>
              <a href="/docs#live-data-sources" className="w-fit text-xs text-foreground underline-offset-4 hover:underline">How live data works</a>
            </Card>
            <Limits report={report} />
          </aside>
        </div>
      )}
    </div>
  )
}

function Limits({ report }: { report: SourcesReport }) {
  const { limits } = report
  const count = report.sources.length
  const free = limits.plan !== 'pro'
  return (
    <div className="grid gap-1 px-1 text-xs text-subtle">
      <p><span className="text-foreground tabular-nums">{count} of {limits.sources_per_page}</span> sources on this page · {limits.refreshes_per_day.toLocaleString()} refreshes a day each · up to {limits.max_rows.toLocaleString()} rows</p>
      {free && (
        <p>Pro adds more sources, refreshes every 5 minutes and more rows. <a href="#billing" className="text-foreground underline-offset-4 hover:underline">See Pro</a></p>
      )}
    </div>
  )
}
