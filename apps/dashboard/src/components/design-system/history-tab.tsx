// A design system's History tab (#brand/<slug>, routes/ds-versions.ts on the
// Worker): every version, newest first, with when, who, via and its label.
// Picking one shows what changed in plain words and token by token, a link
// to the brand book as it was, and Restore, which makes a new version, so
// the history only grows.

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BookOpenIcon, HistoryIcon, RotateCcwIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { LoadError } from '@/components/common'
import { Section } from '@/components/design-system/fields'
import { dsCall, dsPath, type FullSystem } from '@/lib/design-systems'
import { relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'

export type SystemVersion = {
  n: number
  current: boolean
  created_at: string
  by: string | null
  via: string | null
  pipeline: boolean
  message: string | null
  summary: string | null
  restored_from: number | null
  kept_until: string | null
  book_url: string
}

type Change = { area: string; name: string | null; change: 'added' | 'removed' | 'changed'; before: string | null; after: string | null }
type VersionRead = { version: SystemVersion; diff: { from: number | null; to: number; summary: string; changes: Change[] } }
type History = { current: number | null; versions: SystemVersion[]; keeps: string }

const AREA: Record<string, string> = {
  colors: 'Colour', type: 'Type style', spacing: 'Spacing', radii: 'Corner radius', shadows: 'Shadow', themes: 'Theme', roles: 'Colour role',
  fonts: 'Font', components: 'Component', readme: 'README', logo: 'Logo', name: 'Name', slug: 'Slug', footer: 'Footer', share: 'Sharing',
  editing: 'Editing', radius: 'Corner radius', density: 'Density',
}

const exact = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** A value with its hex colours drawn as small swatches. */
function Value({ text, muted }: { text: string; muted?: boolean }) {
  const parts = text.split(/(#[0-9a-f]{6}(?:[0-9a-f]{2})?\b)/i)
  return (
    <span className={cn('font-mono text-[12px] break-all', muted && 'text-subtle line-through decoration-subtle/40')}>
      {parts.map((p, i) => /^#[0-9a-f]{6}/i.test(p)
        ? <span key={i} className="inline-flex items-center gap-1"><span className="inline-block size-3 rounded-sm border border-black/15 align-middle" style={{ background: p }} />{p}</span>
        : <span key={i}>{p}</span>)}
    </span>
  )
}

function ChangeRow({ c }: { c: Change }) {
  const mark = c.change === 'added' ? { t: 'Added', cls: 'text-ok' } : c.change === 'removed' ? { t: 'Removed', cls: 'text-destructive' } : { t: 'Changed', cls: 'text-warn' }
  return (
    <li className="grid gap-1 border-b border-border py-2 last:border-b-0 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
      <div className="min-w-0">
        <span className={cn('text-[12px] font-medium', mark.cls)}>{mark.t}</span>{' '}
        <span className="text-[12px] text-subtle">{AREA[c.area] ?? c.area}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {c.name !== null && <span className="font-mono text-[12.5px] font-medium">{c.name}</span>}
        {c.before !== null && <Value text={c.before} muted={c.change !== 'removed'} />}
        {c.change === 'changed' && c.before !== null && c.after !== null && <span className="text-subtle" aria-hidden="true">→</span>}
        {c.after !== null && <Value text={c.after} />}
      </div>
    </li>
  )
}

export function HistoryTab({ system, readOnly, onRestored }: { system: FullSystem; readOnly: boolean; onRestored: (s: FullSystem) => void }) {
  const [history, setHistory] = useState<History | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [picked, setPicked] = useState<number | null>(null)
  const [against, setAgainst] = useState<'previous' | 'current'>('previous')
  const [detail, setDetail] = useState<VersionRead | null>(null)
  const [detailError, setDetailError] = useState('')
  const [restoring, setRestoring] = useState<SystemVersion | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const r = await dsCall<History>('GET', dsPath(system.slug, '/versions'))
    if (!r.ok) { setStatus('error'); return }
    setHistory(r.data)
    setStatus('ready')
    setPicked((p) => (p !== null && r.data.versions.some((v) => v.n === p) ? p : r.data.versions[0]?.n ?? null))
  }, [system.slug])
  // A save elsewhere in the editor moves updated_at: the list follows.
  useEffect(() => { void load() }, [load, system.updated_at])

  const pickedVersion = history?.versions.find((v) => v.n === picked) ?? null
  useEffect(() => {
    if (picked === null) { setDetail(null); return }
    let alive = true
    setDetailError('')
    const from = against === 'current' && !pickedVersion?.current ? '?from=current' : ''
    void dsCall<VersionRead>('GET', dsPath(system.slug, `/versions/${picked}${from}`)).then((r) => {
      if (!alive) return
      if (!r.ok) { setDetail(null); setDetailError(r.message); return }
      setDetail(r.data)
    })
    return () => { alive = false }
  }, [picked, against, system.slug, pickedVersion?.current])

  const restore = async () => {
    if (!restoring) return
    setBusy(true)
    const r = await dsCall<{ system: FullSystem; version: number | null; changed: boolean; notes: string[] }>('POST', dsPath(system.slug, `/versions/${restoring.n}/restore`), note.trim() === '' ? {} : { message: note.trim() })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    setRestoring(null)
    setNote('')
    onRestored(r.data.system)
    for (const n of r.data.notes) toast.warning(n)
    toast.success(r.data.changed ? `Restored version ${restoring.n} as version ${r.data.version}` : 'That version is what you have now')
    setPicked(r.data.version)
    setAgainst('previous')
    void load()
  }

  if (status === 'loading') return <div className="grid gap-3 lg:grid-cols-[20rem_minmax(0,1fr)]"><div className="h-80 animate-pulse rounded-xl bg-tint" /><div className="h-80 animate-pulse rounded-xl bg-tint" /></div>
  if (status === 'error' || !history) return <LoadError what="the history" onRetry={load} />
  if (history.versions.length === 0) {
    return <Section title="History" description="Every change you, the CLI or an agent makes becomes a numbered version you can look at and put back."><p className="text-sm text-subtle">No versions yet. The next change makes the first one.</p></Section>
  }

  return (
    <div className="grid min-w-0 gap-5 lg:grid-cols-[20rem_minmax(0,1fr)]">
      <Section title="Versions" description={`Newest first. Your plan keeps ${history.keeps}.`} className="content-start">
        <ol className="-mx-2 grid gap-0.5">
          {history.versions.map((v) => (
            <li key={v.n}>
              <button type="button" onClick={() => { setPicked(v.n); setAgainst('previous') }} aria-current={v.n === picked ? 'true' : undefined}
                className={cn('grid w-full gap-0.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-tint', v.n === picked && 'bg-tint')}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-mono text-[12px] text-subtle tabular-nums">v{v.n}</span>
                  <span className="truncate text-[14px] font-medium">{v.message ?? v.summary ?? `Version ${v.n}`}</span>
                  {v.current && <Badge variant="secondary" className="ml-auto shrink-0">Live</Badge>}
                </span>
                <span className="truncate pl-7 text-[12.5px] text-subtle" title={exact(v.created_at)}>
                  {relativeAge(v.created_at)}{v.by ? ` · ${v.by}` : ''}{v.via ? ` · ${v.via}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ol>
      </Section>

      {pickedVersion && (
        <Section
          title={`Version ${pickedVersion.n}${pickedVersion.current ? ' · live' : ''}`}
          description={<>{exact(pickedVersion.created_at)}{pickedVersion.by ? ` by ${pickedVersion.by}` : ''}{pickedVersion.via ? ` via ${pickedVersion.via}` : ''}{pickedVersion.restored_from !== null ? ` · restored from version ${pickedVersion.restored_from}` : ''}</>}
          action={
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" nativeButton={false} render={<a href={pickedVersion.book_url} target="_blank" rel="noopener noreferrer" />}><BookOpenIcon />View this version</Button>
              {!pickedVersion.current && (
                <Button size="sm" disabled={readOnly} title={readOnly ? 'This system is kept in code: restore it from its repository, or edit it here first.' : undefined}
                  onClick={() => setRestoring(pickedVersion)}><RotateCcwIcon />Restore</Button>
              )}
            </div>
          }
          className="content-start"
        >
          {pickedVersion.message && <p className="text-[15px]">“{pickedVersion.message}”</p>}
          {!pickedVersion.current && (
            <ToggleGroup aria-label="Compare with" variant="segment" spacing={1} value={[against]}
              onValueChange={(v: unknown[]) => { const k = v[0]; if (k === 'previous' || k === 'current') setAgainst(k) }}
              className="w-fit rounded-xl bg-tint p-1">
              <ToggleGroupItem value="previous" className="px-3">Its changes</ToggleGroupItem>
              <ToggleGroupItem value="current" className="px-3">Since then</ToggleGroupItem>
            </ToggleGroup>
          )}
          {detailError && <p className="text-sm text-destructive" role="alert">{detailError}</p>}
          {detail && detail.version.n === pickedVersion.n && (
            <>
              <p className="flex items-start gap-2 text-[14px]">
                <HistoryIcon className="mt-0.5 size-4 shrink-0 text-subtle" />
                <span>
                  {against === 'current' && !pickedVersion.current
                    ? <>From the live version back to this one: <b className="font-medium">{detail.diff.summary}</b>. Restoring makes these changes.</>
                    : detail.diff.from === null ? <b className="font-medium">{detail.diff.summary}</b> : <>From version {detail.diff.from}: <b className="font-medium">{detail.diff.summary}</b></>}
                </span>
              </p>
              {detail.diff.changes.length > 0 && <ul className="rounded-lg border border-border px-3">{detail.diff.changes.slice(0, 300).map((c, i) => <ChangeRow key={i} c={c} />)}</ul>}
              {detail.diff.changes.length > 300 && <p className="text-[13px] text-subtle">… and {detail.diff.changes.length - 300} more.</p>}
            </>
          )}
        </Section>
      )}

      <AlertDialog open={!!restoring} onOpenChange={(o) => { if (!o && !busy) setRestoring(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore version {restoring?.n}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its name, colours, type, scales, README, components and logos come back as version {(history.versions[0]?.n ?? 0) + 1}. What you have now stays in the history, so you can switch back. The slug and sharing don’t change.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input aria-label="Describe this change" placeholder="Describe this change (optional)" maxLength={60} value={note} onChange={(e) => setNote(e.target.value)} />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button onClick={restore} disabled={busy} aria-busy={busy || undefined}>{busy ? 'Restoring…' : 'Restore'}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
