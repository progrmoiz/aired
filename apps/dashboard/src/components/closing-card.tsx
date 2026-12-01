// The "Closing tools" part of #page/<page id> (#page/<id>/closing opens it
// there; the acceptance alert email links to it): a book-a-call button
// (every plan), "Accept" with a typed signature and asking for name and
// email before viewing (Pro). Below the switches, who accepted (with their
// receipt PDF) and who gave their name and email (with their opens, and a
// CSV export). Agents do the same with set_closing_tools, list_acceptances
// and list_leads; the CLI with aired closing, aired acceptances, aired leads.
// Names and emails were typed by viewers: they're only ever rendered as text.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { CalendarIcon, DownloadIcon, PenLineIcon, UserRoundIcon } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { getJson, mutate, readJson } from '@/lib/api'
import { plural, relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'

type Accept = { signers: number; show: boolean; label: string }
type Settings = {
  id: string
  url: string
  closing: { accept: Accept | null; cta: { label: string; url: string } | null; lead: { company: boolean } | null }
  plan: { cta: boolean; accept: boolean; leads: boolean }
  counts: { acceptances: number; leads: number; cta_clicks: number }
  lead_active: boolean
  upgrade_url: string | null
}
type Acceptance = { id: string; name: string; email: string; signature: string; drawn: boolean; version: string; accepted_at: string; receipt_url: string }
type Lead = { id: string; name: string; email: string; first_seen_at: string; last_seen_at: string; visits: number; opens: number; total_seconds: number; cta_clicks: number }

/** A mailto: link to exactly this address: encoded, so nothing in it can add a subject, body or recipient. */
function mailto(email: string): string {
  return `mailto:${encodeURIComponent(email).replace(/%40/g, '@')}`
}

export function ClosingCard({ pageId }: { pageId: string }) {
  const base = `/api/pages/${encodeURIComponent(pageId)}`
  const [s, setS] = useState<Settings | null>(null)
  const [acceptances, setAcceptances] = useState<Acceptance[]>([])
  const [leads, setLeads] = useState<Lead[]>([])
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [ctaLabel, setCtaLabel] = useState('Book a call')
  const [ctaUrl, setCtaUrl] = useState('')

  const load = useCallback(() => {
    setFailed(false)
    Promise.all([
      getJson<Settings>(`${base}/closing`),
      getJson<{ acceptances: Acceptance[] }>(`${base}/acceptances`),
      getJson<{ leads: Lead[] }>(`${base}/leads`),
    ])
      .then(([settings, a, l]) => {
        setS(settings)
        setAcceptances(a.acceptances)
        setLeads(l.leads)
        if (settings.closing.cta) {
          setCtaLabel(settings.closing.cta.label)
          setCtaUrl(settings.closing.cta.url)
        }
      })
      .catch(() => setFailed(true))
  }, [base])
  useEffect(load, [load])

  async function save(body: Record<string, unknown>, done: string) {
    setSaving(true)
    try {
      const res = await mutate('PUT', `${base}/closing`, body)
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not save. Try again.'))
        return false
      }
      setS(data as unknown as Settings)
      toast.success(done)
      return true
    } catch {
      toast.error('Could not save. Check your connection and try again.')
      return false
    } finally {
      setSaving(false)
    }
  }

  async function remove(path: string, done: string, after: () => void) {
    try {
      const res = await mutate('DELETE', path)
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not delete. Try again.'))
        return
      }
      after()
      toast.success(done)
    } catch {
      toast.error('Could not delete. Check your connection and try again.')
    }
  }

  const c = s?.closing
  const urlOk = /^https:\/\/[^\s]+\.[^\s]+/i.test(ctaUrl.trim())
  const ctaDirty = !!s && (c?.cta?.label !== ctaLabel.trim() || c?.cta?.url !== ctaUrl.trim())

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <p className="text-sm font-medium">Closing tools</p>
        <p className="text-xs text-subtle">
          Help people say yes from the page: a book-a-call button, an Accept button with a typed signature, and asking for name and email before they view it. Agents use <code className="text-[11px]">set_closing_tools</code>; the CLI, <code className="text-[11px]">aired closing</code>.
        </p>
        {failed && (
          <p className="mt-3 text-xs text-muted-foreground">
            Could not load closing tools. <button type="button" onClick={load} className="text-foreground underline-offset-4 hover:underline">Try again</button>
          </p>
        )}
      </div>

      {/* Book-a-call button */}
      <div className="grid gap-2 border-t border-border px-5 py-4">
        <div className="flex items-center gap-2">
          <CalendarIcon className="size-4 text-muted-foreground" />
          <p className="text-sm">Book-a-call button</p>
          {c?.cta && <span className="rounded bg-tint px-1.5 text-[11px] text-muted-foreground">On · {plural(s?.counts.cta_clicks ?? 0, 'click')}</span>}
        </div>
        <p className="text-xs text-subtle">A button on the page that opens your Calendly, Cal.com or any https:// link in a new tab. Clicks show per person in Who opened it.</p>
        <div className="flex flex-wrap gap-2">
          <Input aria-label="Button text" value={ctaLabel} maxLength={40} onChange={(e) => setCtaLabel(e.target.value)} className="w-40" placeholder="Book a call" />
          <Input aria-label="Link" value={ctaUrl} maxLength={2000} onChange={(e) => setCtaUrl(e.target.value)} className="min-w-0 flex-1" placeholder="https://cal.com/you" inputMode="url" />
        </div>
        {ctaUrl.trim() !== '' && !urlOk && <p className="text-xs text-destructive">Use a full https:// link.</p>}
        <div className="flex gap-2">
          <Button size="sm" disabled={!s || saving || !urlOk || ctaLabel.trim() === '' || !ctaDirty} onClick={() => save({ cta: { label: ctaLabel.trim(), url: ctaUrl.trim() } }, c?.cta ? 'Button saved' : 'The page has a book-a-call button')}>
            {c?.cta ? 'Save' : 'Add button'}
          </Button>
          {c?.cta && <Button size="sm" variant="ghost" disabled={saving} onClick={() => save({ cta: null }, 'Button removed')}>Remove</Button>}
        </div>
      </div>

      {/* Accept */}
      <div className="grid gap-2 border-t border-border px-5 py-4">
        <label className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" className="mt-0.5 size-4 accent-foreground" checked={!!c?.accept} disabled={!s || saving || (!s.plan.accept && !c?.accept)}
            onChange={(e) => save({ accept: e.target.checked ? { signers: c?.accept?.signers ?? 1 } : null }, e.target.checked ? 'Viewers can accept the page' : 'Accept turned off')} />
          <span className="min-w-0">
            <span className="flex items-center gap-2 text-sm"><PenLineIcon className="size-4 text-muted-foreground" />Accept with a typed signature{s && !s.plan.accept && <ProTag url={s.upgrade_url} />}</span>
            <span className="block text-xs text-subtle">
              Viewers type their full name, email and signature and tick “I agree”. You get an email; you both get a receipt PDF with the page version. It’s an acceptance record, not a legal e-signature.
            </span>
          </span>
        </label>
        {c?.accept && (
          <div className="ml-7 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
            <label className="flex items-center gap-2">
              Signers
              <Input type="number" min={1} max={20} defaultValue={c.accept.signers} className="h-7 w-16 text-xs" aria-label="How many people may accept"
                onBlur={(e) => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 20 && n !== c.accept!.signers) void save({ accept: { signers: n } }, n === 1 ? 'One person can accept' : `Up to ${n} people can accept`) }} />
            </label>
            <label className="flex items-center gap-2">
              Button
              <Input defaultValue={c.accept.label} maxLength={40} className="h-7 w-40 text-xs" aria-label="Accept button text"
                onBlur={(e) => { const v = e.target.value.trim(); if (v !== '' && v !== c.accept!.label) void save({ accept: { label: v } }, 'Button text saved') }} />
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input type="checkbox" className="size-3.5 accent-foreground" checked={c.accept.show} disabled={saving} onChange={(e) => save({ accept: { show: e.target.checked } }, e.target.checked ? 'The page shows who accepted' : 'Who accepted is hidden from viewers')} />
              Show “Accepted by …” on the page
            </label>
          </div>
        )}
        {acceptances.length > 0 && (
          <div className="mt-1 flex items-center justify-between">
            <p className="text-xs text-muted-foreground">{acceptances.length} of {c?.accept?.signers ?? acceptances.length} accepted</p>
            <ConfirmDelete action="Reset" label="Remove every acceptance and receipt, so people can accept again?" onConfirm={() => remove(`${base}/acceptances`, 'Acceptances reset', () => setAcceptances([]))} />
          </div>
        )}
        {acceptances.length > 0 && (
          <ul className="grid gap-1.5">
            {acceptances.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border px-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{a.name}</span>
                  <span className="block truncate text-xs text-subtle">
                    <a href={mailto(a.email)} className="hover:text-foreground">{a.email}</a> · <span title={new Date(a.accepted_at).toLocaleString()}>{relativeAge(a.accepted_at)}</span> · version {a.version.slice(0, 8)}
                  </span>
                </span>
                <a href={`${base}/acceptances/${encodeURIComponent(a.id)}/receipt`} className={buttonVariants({ size: 'xs', variant: 'outline' })} download><DownloadIcon />Receipt</a>
                <ConfirmDelete label="Delete this acceptance and its receipt?" onConfirm={() => remove(`${base}/acceptances/${encodeURIComponent(a.id)}`, 'Acceptance deleted', () => setAcceptances((l) => l.filter((x) => x.id !== a.id)))} />
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Lead gate */}
      <div className="grid gap-2 border-t border-border px-5 py-4">
        <label className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" className="mt-0.5 size-4 accent-foreground" checked={!!c?.lead} disabled={!s || saving || (!s.plan.leads && !c?.lead)}
            onChange={(e) => save({ lead: e.target.checked ? { company: c?.lead?.company ?? false } : null }, e.target.checked ? 'The page asks for name and email first' : 'The page opens straight away again')} />
          <span className="min-w-0">
            <span className="flex items-center gap-2 text-sm"><UserRoundIcon className="size-4 text-muted-foreground" />Ask for name and email before viewing{s && !s.plan.leads && <ProTag url={s.upgrade_url} />}</span>
            <span className="block text-xs text-subtle">
              No code: people type their name and email, then see the page. Their opens show under that email. Nothing is verified. For a page only certain people may open, use Who can open it instead.
            </span>
          </span>
        </label>
        {c?.lead && (
          <div className="ml-7 grid gap-1 text-xs text-muted-foreground">
            <label className="flex cursor-pointer items-center gap-2">
              <input type="checkbox" className="size-3.5 accent-foreground" checked={c.lead.company} disabled={saving} onChange={(e) => save({ lead: { company: e.target.checked } }, e.target.checked ? 'Only work emails' : 'Any email')} />
              Only work emails (no Gmail, Outlook or similar)
            </label>
            {s && !s.lead_active && <p className="text-warn">Not asking now: it needs Pro, and never applies to an “only these people” page.</p>}
          </div>
        )}
        {leads.length > 0 && (
          <>
            <div className="mt-1 flex items-center justify-between">
              <p className="text-xs text-muted-foreground">{plural(leads.length, 'lead')}</p>
              <a href={`${base}/leads.csv`} className={buttonVariants({ size: 'xs', variant: 'outline' })} download><DownloadIcon />Export CSV</a>
            </div>
            <ul className="grid gap-1.5">
              {leads.map((l) => (
                <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border px-3 py-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{l.name}</span>
                    <span className="block truncate text-xs text-subtle">
                      <a href={mailto(l.email)} className="hover:text-foreground">{l.email}</a> · {relativeAge(l.first_seen_at)} · {plural(l.opens, 'open')}{l.cta_clicks > 0 ? ` · clicked your button` : ''}
                    </span>
                  </span>
                  <ConfirmDelete label="Delete this lead?" onConfirm={() => remove(`${base}/leads/${encodeURIComponent(l.id)}`, 'Lead deleted', () => setLeads((x) => x.filter((y) => y.id !== l.id)))} />
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </Card>
  )
}

function ProTag({ url }: { url: string | null }) {
  return url
    ? <a href={url} className="rounded bg-tint px-1.5 text-[11px] font-medium text-foreground hover:underline">Pro</a>
    : <span className="rounded bg-tint px-1.5 text-[11px] font-medium text-muted-foreground">Pro</span>
}

function ConfirmDelete({ label, onConfirm, action = 'Delete' }: { label: string; onConfirm: () => void; action?: string }) {
  const [armed, setArmed] = useState(false)
  if (!armed) return <Button size="xs" variant="ghost" className="text-muted-foreground" onClick={() => setArmed(true)}>{action}</Button>
  return (
    <span className={cn('flex items-center gap-1')}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <Button size="xs" variant="ghost" onClick={() => setArmed(false)}>Keep</Button>
      <Button size="xs" variant="destructive" onClick={() => { setArmed(false); onConfirm() }}>{action}</Button>
    </span>
  )
}
