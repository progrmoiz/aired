// "Who opened it" for one page (#page/<id>/opens opens it there): opens and
// visits, recipient links (a named link per person), each recipient's visits
// with time, device, country and slides, and "email me when it's opened".
// What the plan shows comes from the report's `plan`, so the owner can move
// the switches in the Worker (lib/open-limits.ts) without touching this.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BellIcon, BellOffIcon, ChevronDownIcon, LinkIcon, LockIcon, MonitorIcon, SmartphoneIcon, TabletIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { CopyButton } from '@/components/common'
import { getJson, mutate, readJson } from '@/lib/api'
import { UpgradePrompt, usePromptVisible } from '@/components/upgrade-prompt'
import { ReadingMap } from '@/components/reading-map'
import { WatchHow } from '@/components/watch-how'
import { goPro, useUpgradePrompts } from '@/hooks/use-upgrade-prompts'
import { plural, relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'

type Slide = { slide: number; seconds: number }
type Visit = { started_at: string; ended_at: string; opens: number; seconds: number | null; country: string | null; device: string | null; slides: Slide[] | null; limited: boolean }
type Recipient = {
  key: string; kind: 'link' | 'email' | 'typed'; name: string; link_id: string | null; revoked: boolean
  first_opened_at: string | null; last_opened_at: string | null; opens: number; visits: number; total_seconds: number | null; slides: Slide[] | null; visit_list: Visit[]
  /** Clicks on the page's book-a-call button through this recipient (routes/closing-viewer.ts). */
  cta_clicks?: number
}
type Link = { id: string; name: string; url: string; created_at: string; revoked_at: string | null; opens: number | null; last_opened_at: string | null }
type Alert = { recipient: string | null; mode: 'first' | 'every'; digest: boolean; fired_at: string | null }
type Report = {
  id: string
  plan: { per_recipient: boolean; time_on_page: boolean; slides: boolean; links_per_page: number; every_visit_alerts: boolean; recipient_alerts: boolean }
  totals: {
    opens: number; visits: number; recipients: number; first_opened_at: string | null; last_opened_at: string | null
    total_seconds: number | null; average_visit_seconds: number | null
    countries: Array<{ country: string; opens: number }> | null; devices: Array<{ device: string; opens: number }> | null
    others: { opens: number; total_seconds: number | null }
    /** Decks and PDFs: how many opens saw each slide or page (every plan). */
    reached?: Array<{ slide: number; opens: number }> | null
  }
  recipients: Recipient[] | null
  links: Link[]
  alerts: Alert[]
  alert_email: string | null
  upgrade_url: string | null
}

function duration(s: number | null): string {
  if (s === null) return '–'
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

function country(code: string | null): string {
  if (!code) return ''
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code
  } catch {
    return code
  }
}

const DEVICE_ICON: Record<string, typeof MonitorIcon> = { desktop: MonitorIcon, mobile: SmartphoneIcon, tablet: TabletIcon }

async function send(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
  try {
    const res = await mutate(method, path, body)
    const data = await readJson(res)
    if (!res.ok) {
      const e = data.error as { message?: string } | string | undefined
      toast.error(typeof e === 'string' ? e : (e?.message ?? 'Could not save. Try again.'))
      return null
    }
    return data
  } catch {
    toast.error('Could not save. Check your connection and try again.')
    return null
  }
}

export function OpensCard({ pageId }: { pageId: string }) {
  const [report, setReport] = useState<Report | null>(null)
  const [failed, setFailed] = useState(false)
  const base = `/api/pages/${encodeURIComponent(pageId)}`
  const load = useCallback(() => {
    setFailed(false)
    getJson<Report>(`${base}/opens`).then(setReport).catch(() => setFailed(true))
  }, [base])
  useEffect(load, [load])

  if (failed) {
    return (
      <Card className="gap-0 px-5 py-4">
        <p className="text-sm font-medium">Who opened it</p>
        <p className="mt-1 text-xs text-muted-foreground">Could not load who opened this page. <button type="button" onClick={load} className="text-foreground underline-offset-4 hover:underline">Try again</button></p>
      </Card>
    )
  }
  if (report === null) return <Skeleton className="h-48 rounded-xl" />

  const t = report.totals
  const pageAlert = report.alerts.find((a) => a.recipient === null) ?? null
  const digest = report.alerts.some((a) => a.digest)

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm font-medium">Who opened it</p>
          <p className="text-xs text-subtle">Last 90 days</p>
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label="Opens" value={t.opens.toLocaleString()} />
          <Stat label="Visits" value={t.visits.toLocaleString()} />
          <Stat label="Time on page" value={t.total_seconds === null ? null : duration(t.total_seconds)} hint={t.average_visit_seconds !== null && t.visits > 0 ? `${duration(t.average_visit_seconds)} a visit` : undefined} />
          <Stat label="Last opened" value={t.last_opened_at ? relativeAge(t.last_opened_at) : 'Not yet'} hint={t.first_opened_at ? `First ${relativeAge(t.first_opened_at)}` : undefined} />
        </dl>
        {t.devices && t.devices.length > 0 && (
          <p className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {t.devices.map((d) => { const Icon = DEVICE_ICON[d.device] ?? MonitorIcon; return <span key={d.device} className="inline-flex items-center gap-1"><Icon className="size-3" />{d.device} {d.opens}</span> })}
            {t.countries && t.countries.slice(0, 4).map((c) => <span key={c.country}>{country(c.country)} {c.opens}</span>)}
          </p>
        )}
        {t.reached && t.reached.length > 0 && <Reached reached={t.reached} opens={t.opens} />}
        <p className="mt-2 text-xs text-subtle">An open is a real browser with the page on screen for a moment. Link previews, bots, email scanners and you don’t count.</p>
      </div>

      <AlertRow pageId={pageId} alert={pageAlert} digest={digest} email={report.alert_email} everyAllowed={report.plan.every_visit_alerts} upgrade={report.upgrade_url} onChange={load} />

      {report.plan.per_recipient
        ? <Recipients report={report} base={base} onChange={load} pages={lastPage(report)} />
        : <Locked report={report} />}

      <ReadingMap pageId={pageId} days={90} />
    </Card>
  )
}

/** The highest slide or page anyone reached: how long the heat strips are. */
function lastPage(report: Report): number {
  let n = 0
  for (const r of report.totals.reached ?? []) n = Math.max(n, r.slide)
  for (const r of report.recipients ?? []) for (const s of r.slides ?? []) n = Math.max(n, s.slide)
  return Math.min(n, 300)
}

/** How far people got: one bar per page, as tall as the share of opens that saw it. Every plan. */
function Reached({ reached, opens }: { reached: Array<{ slide: number; opens: number }>; opens: number }) {
  const last = Math.min(Math.max(...reached.map((r) => r.slide)), 300)
  const by = new Map(reached.map((r) => [r.slide, r.opens]))
  const top = Math.max(1, opens)
  return (
    <div className="mt-3">
      <p className="text-xs text-muted-foreground">Pages reached <span className="text-subtle">· share of opens that saw each page</span></p>
      <div className="mt-1.5 flex h-10 items-end gap-px" role="img" aria-label={`Pages reached: ${reached.map((r) => `page ${r.slide} ${r.opens} of ${opens}`).join(', ')}`}>
        {Array.from({ length: last }, (_, i) => {
          const n = by.get(i + 1) ?? 0
          return <span key={i} title={`Page ${i + 1}: ${n} of ${opens} opens`} className="min-w-[3px] flex-1 rounded-t-sm bg-mark" style={{ height: `${Math.max(4, Math.round((n / top) * 100))}%`, opacity: n === 0 ? 0.15 : 0.85 }} />
        })}
      </div>
      <div className="mt-0.5 flex justify-between text-[10px] tabular-nums text-subtle"><span>1</span><span>{last}</span></div>
    </div>
  )
}

/**
 * One person's pages as a strip: a cell per page, darker the longer they
 * spent on it, empty where they never got to. Pro (the report's slides).
 */
function HeatStrip({ slides, pages }: { slides: Slide[]; pages: number }) {
  const len = Math.max(pages, ...slides.map((s) => s.slide))
  if (len <= 0) return null
  const by = new Map(slides.map((s) => [s.slide, s.seconds]))
  const most = Math.max(1, ...slides.map((s) => s.seconds))
  return (
    <span className="mt-1.5 flex max-w-full gap-px" role="img" aria-label={`Time per page: ${slides.map((s) => `page ${s.slide} ${duration(s.seconds)}`).join(', ')}`}>
      {Array.from({ length: len }, (_, i) => {
        const sec = by.get(i + 1)
        return (
          <span key={i} title={sec === undefined ? `Page ${i + 1}: not seen` : `Page ${i + 1}: ${duration(sec)}`}
            className={cn('h-3 min-w-[3px] max-w-4 flex-1 rounded-[2px]', sec === undefined ? 'bg-tint ring-1 ring-inset ring-border' : 'bg-mark')}
            style={sec === undefined ? undefined : { opacity: 0.25 + 0.75 * (sec / most) }} />
        )
      })}
    </span>
  )
}

function Stat({ label, value, hint }: { label: string; value: string | null; hint?: string }) {
  return (
    <div className="rounded-lg border border-border px-3 py-2">
      <dt className="text-[11px] text-subtle">{label}</dt>
      <dd className="mt-0.5 flex items-center gap-1 text-[15px] font-medium tabular-nums">{value ?? <span className="inline-flex items-center gap-1 text-xs font-normal text-subtle"><LockIcon className="size-3" />Pro</span>}</dd>
      {hint && <dd className="text-[11px] text-subtle">{hint}</dd>}
    </div>
  )
}

function AlertRow({ pageId, alert, digest, email, everyAllowed, upgrade, onChange }: {
  pageId: string; alert: Alert | null; digest: boolean; email: string | null; everyAllowed: boolean; upgrade: string | null; onChange: () => void
}) {
  const [busy, setBusy] = useState(false)
  const mode = alert?.mode ?? 'off'
  async function set(next: 'off' | 'first' | 'every', nextDigest = digest) {
    setBusy(true)
    const ok = await send('PUT', `/api/pages/${encodeURIComponent(pageId)}/alerts`, { mode: next, digest: nextDigest })
    setBusy(false)
    if (ok) {
      toast.success(next === 'off' ? 'Open alerts are off' : next === 'first' ? 'We’ll email you on the next open' : 'We’ll email you on every visit')
      onChange()
    }
  }
  const options: Array<{ key: 'off' | 'first' | 'every'; label: string; locked?: boolean }> = [
    { key: 'off', label: 'Off' },
    { key: 'first', label: 'First open' },
    { key: 'every', label: 'Every visit', locked: !everyAllowed },
  ]
  return (
    <div className="border-t border-border px-5 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 text-sm"><BellIcon className="size-4 text-muted-foreground" />Email me when it’s opened</span>
        <div className="flex gap-1 rounded-lg border border-border p-0.5" role="radiogroup" aria-label="Open alerts">
          {options.map((o) => (
            <button
              key={o.key}
              type="button"
              role="radio"
              aria-checked={mode === o.key}
              disabled={busy || o.locked}
              title={o.locked ? 'Every-visit alerts are part of Pro' : undefined}
              onClick={() => set(o.key)}
              className={cn('inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs transition-colors disabled:cursor-not-allowed', mode === o.key ? 'bg-tint font-medium text-foreground' : 'text-muted-foreground hover:text-foreground', o.locked && 'opacity-60')}
            >
              {o.locked && <LockIcon className="size-3" />}{o.label}
            </button>
          ))}
        </div>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-subtle">
        <span>
          {mode === 'first' && alert?.fired_at ? `Sent ${relativeAge(alert.fired_at)}. Pick First open again to re-arm it. ` : ''}
          {email ? <>To {email}. After the visit ends, with how long and which slides.</> : 'Your account has no email address to send alerts to.'}
          {!everyAllowed && upgrade && <> <a href="#billing" className="text-foreground underline-offset-4 hover:underline">Every visit with Pro</a></>}
          {' · '}<a href="#settings/alerts" className="text-foreground underline-offset-4 hover:underline">Slack, webhooks and a digest</a>
          <WatchHow ep={6} prefix={' · '} />
        </span>
        {mode !== 'off' && (
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" className="size-3.5 accent-foreground" checked={digest} disabled={busy} onChange={(e) => set(mode, e.target.checked)} />
            Hourly digest
          </label>
        )}
      </div>
    </div>
  )
}

/**
 * Free: page totals above, and here what Pro adds. Once a day (and not for a
 * week after "Not now") the full prompt with example rows; otherwise one line.
 * The recipient-link form is there to try: adding one explains it's Pro
 * instead of failing. Get Pro only for an account that can buy it.
 */
function Locked({ report }: { report: Report }) {
  const n = report.totals.recipients
  const { visible, hide, prompts } = usePromptVisible('opens')
  return (
    <div className="border-t border-border px-5 py-4">
      {visible && prompts ? (
        <UpgradePrompt place="opens" prompts={prompts} title="See who opened it" onDismiss={hide}>
          <p>Send each person their own link to this page. See who opened it, when, for how long, which slides, and their country and device. Get an email on every visit.</p>
          <SampleRows />
        </UpgradePrompt>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1 font-medium text-foreground"><LockIcon className="size-3" />See who opened it</span>{' '}
            {n > 0 ? `${plural(n, 'person')} opened it. ` : ''}Send each person their own link and see who opened it, when, for how long and which slides.
          </p>
          {prompts?.eligible && <button type="button" onClick={() => goPro('opens')} className="text-xs font-medium text-foreground underline-offset-4 hover:underline">Get Pro</button>}
        </div>
      )}
      <LockedLinkForm quiet={visible} />
    </div>
  )
}

/** What the Pro view looks like, with made-up people, blurred and labelled as an example. */
function SampleRows() {
  const rows = [
    { name: 'Acme – Sarah', line: '3 opens · 2 visits · 4m 12s · last 2 hours ago', slides: ['Slide 1 · 40s', 'Slide 2 · 1m 05s', 'Slide 6 · 2m 10s'] },
    { name: 'Northwind – Dev', line: '1 open · 1 visit · 48s · last yesterday', slides: [] },
    { name: 'Globex – Priya', line: 'Not opened yet', slides: [] },
  ]
  return (
    <div className="relative mt-2.5">
      <ul aria-hidden="true" className="grid select-none gap-1.5 blur-[1.5px]">
        {rows.map((r) => (
          <li key={r.name} className="rounded-lg border border-border bg-background px-3 py-2">
            <span className="block text-sm font-medium text-foreground">{r.name}</span>
            <span className="block text-xs text-subtle">{r.line}</span>
            {r.slides.length > 0 && <span className="mt-1 flex flex-wrap gap-1">{r.slides.map((t) => <span key={t} className="rounded bg-tint px-1.5 py-0.5 text-[11px] tabular-nums">{t}</span>)}</span>}
          </li>
        ))}
      </ul>
      <span className="absolute top-2 right-2 rounded-full border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-muted-foreground">Example</span>
    </div>
  )
}

/**
 * The recipient-link form, on Free: trying it explains what it is and that it's Pro. Nothing is made.
 * `quiet`: the opens prompt is already on screen, so the explanation is one line, not a second box.
 */
function LockedLinkForm({ quiet }: { quiet: boolean }) {
  const [name, setName] = useState('')
  const [explain, setExplain] = useState(false)
  const prompts = useUpgradePrompts()
  const { visible, hide } = usePromptVisible('recipient_link', explain)
  return (
    <div className="mt-3">
      <p className="text-sm font-medium">Recipient links</p>
      <form className="mt-1.5 flex gap-2" onSubmit={(e) => { e.preventDefault(); setExplain(true) }}>
        <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Acme – Sarah" aria-label="Who the link is for" />
        <Button type="submit" variant="outline" disabled={!name.trim()}><LockIcon />Add link</Button>
      </form>
      {explain && (visible && !quiet && prompts ? (
        <UpgradePrompt place="recipient_link" prompts={prompts} title="Recipient links are part of Pro" className="mt-2" onDismiss={() => { hide(); setExplain(false) }}>
          {name.trim() ? <>“{name.trim()}” would get their own link to this page. </> : null}You’d see when they opened it, for how long and which slides, and could get an email each time they do.
        </UpgradePrompt>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          Recipient links are part of Pro: each person gets their own link, and you see when they opened it, for how long and which slides.
          {prompts?.eligible && <> <button type="button" onClick={() => goPro('recipient_link')} className="font-medium text-foreground underline-offset-4 hover:underline">Get Pro</button></>}
        </p>
      ))}
    </div>
  )
}

function Recipients({ report, base, onChange, pages }: { report: Report; base: string; onChange: () => void; pages: number }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const recipients = report.recipients ?? []
  const links = new Map(report.links.map((l) => [l.id, l]))
  const atCap = report.links.length >= report.plan.links_per_page
  // Free (1 Dec 2026): one named link per page, who and when; the rest is Pro.
  const free = !report.plan.time_on_page
  const prompts = useUpgradePrompts()

  async function add() {
    if (!name.trim()) return
    setBusy(true)
    const made = await send('POST', `${base}/links`, { name })
    setBusy(false)
    if (made) {
      setName('')
      try {
        await navigator.clipboard.writeText(String(made.url))
        toast.success('Link made and copied. Send it to them.')
      } catch {
        toast.success('Link made. Copy it from the list.')
      }
      onChange()
    }
  }

  return (
    <div className="border-t border-border px-5 py-4">
      <p className="text-sm font-medium">Recipient links</p>
      <p className="text-xs text-subtle">A link per person. It opens the same page and shows you when they opened it.</p>
      <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); void add() }}>
        <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Acme – Sarah" aria-label="Who the link is for" disabled={atCap} />
        <Button type="submit" disabled={busy || !name.trim() || atCap}><LinkIcon />Add link</Button>
      </form>
      {recipients.length === 0
        ? <p className="mt-3 text-xs text-muted-foreground">No recipients yet.</p>
        : <ul className="mt-3 grid gap-2">{recipients.map((r) => <RecipientRow key={r.key} r={r} link={r.link_id ? links.get(r.link_id) : undefined} alert={report.alerts.find((a) => a.recipient === r.key) ?? null} canAlert={report.plan.recipient_alerts} base={base} onChange={onChange} pages={pages} />)}</ul>}
      {report.totals.others.opens > 0 && <p className="mt-2 text-xs text-subtle">{plural(report.totals.others.opens, 'open')} through the plain link.</p>}
      {free && (
        <p className="mt-2 text-xs text-muted-foreground">
          Free includes {plural(report.plan.links_per_page, 'recipient link')} per page, with who opened it and when. More links, time on page, slides and an email on every visit are Pro.
          {prompts?.eligible && <> <button type="button" onClick={() => goPro('recipient_link')} className="font-medium text-foreground underline-offset-4 hover:underline">Get Pro</button></>}
        </p>
      )}
    </div>
  )
}

function RecipientRow({ r, link, alert, canAlert, base, onChange, pages }: { r: Recipient; link?: Link; alert: Alert | null; canAlert: boolean; base: string; onChange: () => void; pages: number }) {
  const [open, setOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState(r.name)
  const [busy, setBusy] = useState(false)
  const recipientId = r.kind === 'link' ? r.link_id! : r.name

  async function act(method: string, path: string, body: unknown, done: string) {
    setBusy(true)
    const ok = await send(method, path, body)
    setBusy(false)
    if (ok) {
      toast.success(done)
      onChange()
    }
    return ok !== null
  }

  return (
    <li className={cn('rounded-lg border border-border', r.revoked && 'opacity-70')}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <button type="button" onClick={() => setOpen((o) => !o)} disabled={r.visits === 0} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default">
          <ChevronDownIcon className={cn('size-4 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90', r.visits === 0 && 'opacity-0')} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium">{r.name}{r.revoked && <span className="ml-1.5 rounded bg-tint px-1.5 text-[11px] font-normal text-muted-foreground">Turned off</span>}{r.kind === 'email' && <span className="ml-1.5 rounded bg-tint px-1.5 text-[11px] font-normal text-muted-foreground">Confirmed email</span>}{r.kind === 'typed' && <span className="ml-1.5 rounded bg-tint px-1.5 text-[11px] font-normal text-muted-foreground" title="Given at the page's name-and-email form; not verified">Typed email</span>}</span>
            <span className="block text-xs text-subtle">
              {r.opens === 0 ? 'Not opened yet' : `${plural(r.opens, 'open')} · ${plural(r.visits, 'visit')}${r.total_seconds !== null ? ` · ${duration(r.total_seconds)}` : ''} · last ${relativeAge(r.last_opened_at)}`}{r.cta_clicks ? ` · clicked your button${r.cta_clicks > 1 ? ` ${r.cta_clicks}×` : ''}` : ''}
            </span>
            {r.slides && r.slides.length > 0 && <HeatStrip slides={r.slides} pages={pages} />}
          </span>
        </button>
        {canAlert && !r.revoked && r.kind !== 'typed' && (
          <Button size="xs" variant="ghost" disabled={busy} title={alert ? 'Stop emailing me about this person' : 'Email me on each of their visits'} aria-label={alert ? 'Turn off alerts for this recipient' : 'Email me on each visit'}
            onClick={() => act('PUT', `${base}/alerts`, { mode: alert ? 'off' : 'every', recipient: recipientId }, alert ? 'Alerts off for this recipient' : 'We’ll email you on each of their visits')}>
            {alert ? <BellIcon className="text-foreground" /> : <BellOffIcon />}
          </Button>
        )}
        {link && !r.revoked && <CopyButton text={link.url} label="Copy link" />}
      </div>
      {link && (
        <div className="flex flex-wrap items-center gap-1 border-t border-border px-3 py-1.5">
          {renaming ? (
            <form className="flex flex-1 gap-1" onSubmit={async (e) => { e.preventDefault(); if (await act('PATCH', `${base}/links/${link.id}`, { name: draft }, 'Renamed')) setRenaming(false) }}>
              <Input autoFocus value={draft} maxLength={80} onChange={(e) => setDraft(e.target.value)} className="h-7 text-xs" aria-label="New name" />
              <Button size="xs" type="submit" disabled={busy || !draft.trim()}>Save</Button>
              <Button size="xs" variant="ghost" type="button" onClick={() => { setRenaming(false); setDraft(r.name) }}>Cancel</Button>
            </form>
          ) : (
            <>
              <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-subtle">{link.url}</code>
              <Button size="xs" variant="ghost" onClick={() => setRenaming(true)}>Rename</Button>
              {!r.revoked && <Button size="xs" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={() => act('DELETE', `${base}/links/${link.id}`, undefined, 'Turned off: it still opens the page but stops counting')}>Turn off</Button>}
            </>
          )}
        </div>
      )}
      {open && r.visit_list.length > 0 && (
        <ul className="grid gap-1.5 border-t border-border px-3 py-2">
          {r.visit_list.map((v) => {
            const Icon = v.device ? (DEVICE_ICON[v.device] ?? MonitorIcon) : null
            return (
              <li key={v.started_at} className="text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                  <span className="font-medium" title={new Date(v.started_at).toLocaleString()}>{new Date(v.started_at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
                  <span className="tabular-nums text-muted-foreground">{v.limited ? 'Do Not Track: time not kept' : duration(v.seconds)}</span>
                  {v.opens > 1 && <span className="text-subtle">{v.opens} loads</span>}
                  {Icon && <span className="inline-flex items-center gap-1 text-subtle"><Icon className="size-3" />{v.device}</span>}
                  {v.country && <span className="text-subtle">{country(v.country)}</span>}
                </div>
                {v.slides && v.slides.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {v.slides.map((s) => <span key={s.slide} className="rounded bg-tint px-1.5 py-0.5 tabular-nums text-muted-foreground">Slide {s.slide} · {duration(s.seconds)}</span>)}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}
