// "Show changes" in a page's history (#history/<id>): what changed from one
// version to another, from GET /api/pages/:id/versions/:a/diff/:b.
//
// Page content is only ever shown as text here: every word and line from
// the diff goes into React text nodes, never into innerHTML, so a version's
// HTML can't run or style anything in the dashboard. The side-by-side view
// reuses the sandboxed previews the history already draws.
import { useEffect, useState, type ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getJson } from '@/lib/api'
import { plural } from '@/lib/format'
import { cn } from '@/lib/utils'

type WordPart = { op: '=' | '+' | '-'; text: string }
type TextBlock = { op: '='; text: string; heading: boolean } | { op: 'skip'; count: number } | { op: 'change'; parts: WordPart[] }
type SourceLine = { op: '=' | '+' | '-'; text: string; a: number | null; b: number | null } | { op: 'skip'; count: number }
type TooLarge = { status: 'too_large'; reason: string }
export type VersionDiff = {
  summary: string | null
  stats: Record<string, number | boolean> | null
  text?: { status: 'ok' | 'same'; blocks: TextBlock[]; truncated: boolean } | TooLarge
  source?: { status: 'ok' | 'same'; format: 'html' | 'markdown'; added: number; removed: number; lines: SourceLine[]; truncated: boolean } | TooLarge
}

type State = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; diff: VersionDiff }

/** One comparison per page and pair, fetched once. */
const cache = new Map<string, Promise<VersionDiff>>()
function loadDiff(pageId: string, from: number, to: number): Promise<VersionDiff> {
  const key = `${pageId}:${from}:${to}`
  let p = cache.get(key)
  if (!p) {
    p = getJson<VersionDiff>(`/api/pages/${encodeURIComponent(pageId)}/versions/${from}/diff/${to}`)
    p.catch(() => cache.delete(key))
    cache.set(key, p)
  }
  return p
}

/** Forget a page's comparisons (after a restore or a rename nothing changes, but the live number moves on). */
export function forgetDiffs(pageId: string): void {
  for (const k of cache.keys()) if (k.startsWith(`${pageId}:`)) cache.delete(k)
}

function Note({ children }: { children: ReactNode }) {
  return <p className="rounded-lg bg-muted px-4 py-3 text-sm text-muted-foreground">{children}</p>
}

const Del = ({ children }: { children: ReactNode }) => (
  <del className="rounded-sm bg-destructive/12 px-0.5 text-destructive decoration-destructive/60">{children}</del>
)
const Ins = ({ children }: { children: ReactNode }) => <ins className="rounded-sm bg-ok/15 px-0.5 text-ok no-underline">{children}</ins>

function TextChanges({ view }: { view: NonNullable<VersionDiff['text']> }) {
  if (view.status === 'too_large') return <Note>{view.reason}</Note>
  if (view.status === 'same') return <Note>The words are the same in both. Only the look or the code changed: the Source tab shows how.</Note>
  return (
    <div className="grid gap-3 text-body leading-relaxed">
      {view.blocks.map((b, i) => {
        if (b.op === 'skip') return <p key={i} className="text-xs text-subtle">… {plural(b.count, 'unchanged block')} …</p>
        if (b.op === '=') return <p key={i} className={cn('text-subtle', b.heading && 'font-medium text-muted-foreground')}>{b.text}</p>
        return (
          <p key={i} className="border-l-2 border-hairline-strong pl-3 whitespace-pre-wrap text-foreground">
            {b.parts.map((p, k) => {
              const gap = k > 0 && !p.text.startsWith('\n') ? ' ' : ''
              return (
                <span key={k}>
                  {gap}
                  {p.op === '=' ? p.text : p.op === '+' ? <Ins>{p.text}</Ins> : <Del>{p.text}</Del>}
                </span>
              )
            })}
          </p>
        )
      })}
      {view.truncated && <p className="text-xs text-subtle">More changes aren’t shown.</p>}
    </div>
  )
}

function SourceChanges({ view }: { view: NonNullable<VersionDiff['source']> }) {
  if (view.status === 'too_large') return <Note>{view.reason}</Note>
  if (view.status === 'same') return <Note>The {view.format === 'markdown' ? 'Markdown' : 'HTML'} is the same in both.</Note>
  return (
    <div className="grid gap-2">
      <p className="text-xs text-subtle">
        {view.format === 'markdown' ? 'Markdown' : 'HTML'} · <span className="text-ok">{plural(view.added, 'line')} added</span> · <span className="text-destructive">{plural(view.removed, 'line')} removed</span>
      </p>
      <div className="max-h-[60vh] overflow-auto rounded-lg ring-1 ring-hairline">
        <table className="w-full border-collapse font-mono text-[12px] leading-5">
          <tbody>
            {view.lines.map((l, i) =>
              l.op === 'skip' ? (
                <tr key={i} className="bg-muted text-subtle"><td colSpan={3} className="px-3 py-0.5">… {plural(l.count, 'unchanged line')} …</td></tr>
              ) : (
                <tr key={i} className={cn(l.op === '+' && 'bg-ok/10', l.op === '-' && 'bg-destructive/10')}>
                  <td className="w-10 px-2 text-right text-subtle select-none">{l.a ?? ''}</td>
                  <td className="w-10 px-2 text-right text-subtle select-none">{l.b ?? ''}</td>
                  <td className={cn('px-2 break-all whitespace-pre-wrap', l.op === '+' && 'text-ok', l.op === '-' && 'text-destructive')}>
                    <span className="select-none">{l.op === '=' ? ' ' : l.op === '+' ? '+' : '−'} </span>{l.text}
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {view.truncated && <p className="text-xs text-subtle">More changes aren’t shown.</p>}
    </div>
  )
}

/**
 * The changes from version `from` to version `to`, as text, source and the
 * two previews side by side (`preview` draws one version).
 */
export function VersionChanges({ pageId, from, to, preview }: { pageId: string; from: number; to: number; preview: (n: number) => ReactNode }) {
  const [state, setState] = useState<State>({ status: 'loading' })
  useEffect(() => {
    let alive = true
    setState({ status: 'loading' })
    loadDiff(pageId, from, to)
      .then((diff) => { if (alive) setState({ status: 'ready', diff }) })
      .catch((err: { status?: number }) => {
        if (alive) setState({ status: 'error', message: err.status === 410 ? 'One of these versions is no longer stored.' : 'Could not compare these versions. Try again.' })
      })
    return () => { alive = false }
  }, [pageId, from, to])

  if (state.status === 'loading') {
    return <div className="grid gap-3" aria-busy="true" aria-label="Comparing"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-24" /><Skeleton className="h-24" /></div>
  }
  if (state.status === 'error') return <Note>{state.message}</Note>
  const { diff } = state
  const s = diff.stats
  const words = s && typeof s.words_added === 'number' && typeof s.words_removed === 'number'
    ? <> · <span className="text-ok">+{s.words_added.toLocaleString()}</span> <span className="text-destructive">−{s.words_removed.toLocaleString()}</span> words</>
    : null
  return (
    <div className="grid min-w-0 gap-4">
      <p className="text-sm text-muted-foreground">{diff.summary ?? 'Too large to compare in detail.'}{words}</p>
      <Tabs defaultValue="text" className="gap-3">
        <TabsList variant="line">
          <TabsTrigger value="text">Text</TabsTrigger>
          <TabsTrigger value="source">Source</TabsTrigger>
          <TabsTrigger value="look">Side by side</TabsTrigger>
        </TabsList>
        <TabsContent value="text" className="max-h-[60vh] overflow-auto pr-1">{diff.text && <TextChanges view={diff.text} />}</TabsContent>
        <TabsContent value="source">{diff.source && <SourceChanges view={diff.source} />}</TabsContent>
        <TabsContent value="look">
          <div className="grid gap-4 sm:grid-cols-2">
            <figure className="grid gap-1.5"><figcaption className="text-xs text-subtle">Version {from}</figcaption>{preview(from)}</figure>
            <figure className="grid gap-1.5"><figcaption className="text-xs text-subtle">Version {to}</figcaption>{preview(to)}</figure>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  )
}
