// The reading map, inside "Who opened it": the page's sections down the left,
// how far all visits got on each (a bar: share of visits that reached it, and
// the average time there), and a heat strip per person (recipient link or
// confirmed email): one cell per section, stronger for more seconds, empty
// when they never reached it. GET /api/pages/:id/reading, Pro.
import { useCallback, useEffect, useState } from 'react'
import { LockIcon } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { PersonAvatar } from '@/components/person'
import { useUpgradePrompts } from '@/hooks/use-upgrade-prompts'
import { getJson } from '@/lib/api'
import { plural, relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'

type Section = { index: number; title: string; reached: number; reached_pct: number; seconds: number; average_seconds: number }
type Person = { key: string; kind: 'link' | 'email'; name: string; visits: number; last_at: string | null; furthest: number; sections: Array<{ index: number; seconds: number; reached: boolean }> }
type Reading = {
  id: string
  days: number
  kind: 'h' | 's' | 'b' | null
  outline: Array<{ index: number; title: string }>
  visits: number
  other_layouts: number
  all: Section[]
  people: Person[]
}

type State = { status: 'loading' } | { status: 'locked' } | { status: 'error' } | { status: 'ready'; data: Reading }

function secs(s: number): string {
  if (s < 60) return `${Math.round(s)}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(Math.round(s % 60)).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export function ReadingMap({ pageId, days }: { pageId: string; days: 7 | 30 | 90 }) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const load = useCallback(() => {
    setState({ status: 'loading' })
    getJson<Reading>(`/api/pages/${encodeURIComponent(pageId)}/reading?days=${days}`)
      .then((data) => setState({ status: 'ready', data }))
      .catch((err: { status?: number }) => setState({ status: err?.status === 402 ? 'locked' : 'error' }))
  }, [pageId, days])
  useEffect(load, [load])

  return (
    <div className="border-t border-border px-5 py-4" aria-busy={state.status === 'loading' || undefined}>
      {state.status === 'locked' ? <LockedReading /> : (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-medium">How far they read</p>
            {state.status === 'ready' && state.data.visits > 0 && <p className="text-xs text-subtle">{plural(state.data.visits, 'visit')}</p>}
          </div>
          {state.status === 'loading' && <Skeleton className="mt-2 h-24 rounded-lg" />}
          {state.status === 'error' && (
            <p className="mt-1 text-xs text-muted-foreground">Could not load how far they read. <button type="button" onClick={load} className="text-foreground underline-offset-4 hover:underline">Try again</button></p>
          )}
          {state.status === 'ready' && <ReadingGrid data={state.data} />}
        </>
      )}
    </div>
  )
}

function ReadingGrid({ data }: { data: Reading }) {
  if (data.outline.length === 0) {
    return <p className="mt-1 text-xs text-muted-foreground">Sections each person reached will show here after the next visits.</p>
  }
  const people = data.people
  // One scale for every cell, so a dark cell means the same time for everyone.
  const max = Math.max(1, ...people.flatMap((p) => p.sections.map((s) => s.seconds)))
  const cols = `minmax(6rem,1fr) 5.5rem${people.length ? ` repeat(${people.length}, 1.5rem)` : ''}`

  return (
    <>
      <p className="mt-0.5 text-xs text-subtle">
        {data.kind === 'b' ? 'This page has no headings, so it’s split into screen-high parts. ' : ''}
        The bar is the share of visits that reached each part, with the average time there.
      </p>
      <div className="mt-3 overflow-x-auto pb-1">
        <div role="table" aria-label="How far they read" className="grid min-w-fit items-center gap-x-1.5 gap-y-1" style={{ gridTemplateColumns: cols }}>
          <div role="row" className="contents">
            <span role="columnheader" className="sticky left-0 z-10 bg-card text-[11px] text-subtle">Section</span>
            <span role="columnheader" className="text-[11px] text-subtle">All visits</span>
            {people.map((p) => (
              <span role="columnheader" key={p.key} className="grid place-items-center">
                <Tooltip>
                  <TooltipTrigger render={<span tabIndex={0} className="grid place-items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={p.name} />}>
                    <PersonAvatar name={p.name} size="xs" />
                  </TooltipTrigger>
                  <TooltipContent>{p.name}</TooltipContent>
                </Tooltip>
              </span>
            ))}
          </div>
          {data.outline.map((o) => {
            const s = data.all[o.index]
            return (
              <div role="row" key={o.index} className="contents">
                <span role="rowheader" className="sticky left-0 z-10 truncate bg-card py-1 text-[13px]" title={o.title}>{o.title}</span>
                <span role="cell" className="grid gap-1">
                  <span className="block h-1.5 overflow-hidden rounded-full bg-tint" aria-hidden="true">
                    <span className="block h-full rounded-full bg-foreground/70" style={{ width: `${s?.reached_pct ?? 0}%` }} />
                  </span>
                  <span className="text-[11px] whitespace-nowrap text-muted-foreground tabular-nums">
                    {s ? `${s.reached_pct}%${s.reached > 0 ? ` · ${secs(s.average_seconds)}` : ''}` : '–'}
                  </span>
                </span>
                {people.map((p) => <HeatCell key={p.key} person={p} index={o.index} title={o.title} max={max} />)}
              </div>
            )
          })}
        </div>
      </div>

      {people.length > 0 ? (
        <ul className="mt-3 grid gap-1">
          {people.map((p) => (
            <li key={p.key} className="flex min-w-0 items-start gap-2 text-xs">
              <PersonAvatar name={p.name} size="xs" />
              <span className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-2">
                <span className="block truncate font-medium">{p.name}</span>
                <span className="block shrink-0 text-subtle">
                  {plural(p.visits, 'visit')} · reached {p.furthest + 1} of {data.outline.length}{p.last_at ? ` · ${relativeAge(p.last_at)}` : ''}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-xs text-subtle">Send recipient links to see each person here.</p>
      )}
      {data.other_layouts > 0 && <p className="mt-2 text-xs text-subtle">{plural(data.other_layouts, 'visit')} saw an older version of the page.</p>}
    </>
  )
}

function HeatCell({ person, index, title, max }: { person: Person; index: number; title: string; max: number }) {
  const c = person.sections[index]
  const reached = c?.reached ?? false
  const label = `${person.name}, ${title}: ${reached ? secs(c!.seconds) : 'not reached'}`
  // Reached with almost no time still shows faintly; the rest scales with seconds.
  const strength = reached ? 0.15 + 0.85 * Math.min(1, c!.seconds / max) : 0
  return (
    <span role="cell" className="grid place-items-center">
      <Tooltip>
        <TooltipTrigger render={<span tabIndex={0} aria-label={label} className={cn('relative block h-6 w-5 overflow-hidden rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring', reached ? 'bg-tint' : 'ring-1 ring-border ring-inset')} />}>
          {reached && <span className="absolute inset-0 bg-foreground" style={{ opacity: strength }} />}
        </TooltipTrigger>
        <TooltipContent>{person.name} · {reached ? secs(c!.seconds) : 'didn’t reach this part'}</TooltipContent>
      </Tooltip>
    </span>
  )
}

/** Free: one line saying what Pro adds, with a small blurred example strip. */
function LockedReading() {
  const prompts = useUpgradePrompts()
  const sample = [0.9, 0.7, 0.45, 0.2, 0]
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground"><LockIcon className="size-3" />How far they read</span>{' '}
        See which parts of the page each person reached and how long they spent on each.
      </p>
      <span aria-hidden="true" className="flex gap-0.5 blur-[1px] select-none">
        {sample.map((o, i) => (
          <span key={i} className={cn('relative block h-5 w-3.5 overflow-hidden rounded-sm', o > 0 ? 'bg-tint' : 'ring-1 ring-border ring-inset')}>
            {o > 0 && <span className="absolute inset-0 bg-foreground" style={{ opacity: o }} />}
          </span>
        ))}
      </span>
      {prompts?.eligible && <a href="#billing" className="text-xs font-medium text-foreground underline-offset-4 hover:underline">Get Pro</a>}
    </div>
  )
}
