// Slack and webhook alert channels: add one, then per channel send a test,
// pause or resume, rotate a webhook's signing secret, delete, pick events and
// see recent deliveries. Pro (plan.channels 0 on Free shows a locked line;
// channels kept from an earlier Pro plan can still be paused or deleted).
import { useState } from 'react'
import { toast } from 'sonner'
import { ChevronDownIcon, HashIcon, LockIcon, WebhookIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { CopyRow } from '@/components/common'
import { isNavigableUrl } from '@/lib/api'
import { alertsCall, eventWords, type AlertsOverview, type Channel, type Delivery, type TestResult } from '@/lib/alerts'
import { relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'

type Kind = Channel['kind']

const COPY: Record<Kind, { title: string; icon: typeof HashIcon; blurb: string; urlLabel: string; urlPlaceholder: string; namePlaceholder: string; add: string; adding: string }> = {
  slack: {
    title: 'Slack',
    icon: HashIcon,
    blurb: 'Post a message in a Slack channel when something happens on your pages.',
    urlLabel: 'Slack webhook URL',
    urlPlaceholder: 'https://hooks.slack.com/services/…',
    namePlaceholder: '#sales',
    add: 'Connect',
    adding: 'Connecting…',
  },
  webhook: {
    title: 'Webhooks',
    icon: WebhookIcon,
    blurb: 'Send each event as JSON to a URL. Works with Zapier, Make, n8n or your own server.',
    urlLabel: 'Endpoint URL',
    urlPlaceholder: 'https://hooks.zapier.com/hooks/catch/…',
    namePlaceholder: 'Zapier',
    add: 'Add webhook',
    adding: 'Adding…',
  },
}

export function ChannelsCard({ kind, overview, onChannel, onRemoved }: {
  kind: Kind
  overview: AlertsOverview
  /** A channel was added or changed: put it in the list. */
  onChannel: (ch: Channel) => void
  onRemoved: (id: string) => void
}) {
  const copy = COPY[kind]
  const Icon = copy.icon
  const channels = overview.channels.filter((c) => c.kind === kind)
  const locked = overview.plan.channels <= 0
  const full = overview.channels.length >= overview.plan.channels
  const [secret, setSecret] = useState<{ id: string; name: string; value: string } | null>(null)

  const showSecret = (ch: Channel & { secret?: string }) => {
    if (typeof ch.secret === 'string') setSecret({ id: ch.id, name: ch.name, value: ch.secret })
  }

  return (
    <Card className="gap-0 py-0" id={`alerts-${kind}`}>
      <div className="px-5 py-4">
        <h3 className="flex items-center gap-2 text-[15px] font-medium"><Icon className="size-4 text-muted-foreground" />{copy.title}</h3>
        <p className="mt-1 max-w-[46em] text-sm text-muted-foreground">{copy.blurb}</p>
        {kind === 'webhook' && !locked && (
          <p className="mt-1.5 text-xs text-subtle">
            Each request is signed: <code className="font-mono text-[11px] break-all text-foreground">X-Aired-Signature: t=&lt;unix&gt;,v1=&lt;HMAC-SHA256 hex of "t.body"&gt;</code>, made with the webhook’s secret.
          </p>
        )}
      </div>

      {secret && (
        <div className="mx-5 mb-4 grid gap-2 rounded-lg border border-hairline bg-tint px-3 py-3" role="status">
          <p className="text-sm font-medium">Signing secret for {secret.name}</p>
          <CopyRow text={secret.value} label="Copy signing secret" />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">Copy it now. You won’t see it again; rotate it if it’s lost.</p>
            <Button size="sm" variant="ghost" onClick={() => setSecret(null)}>Done</Button>
          </div>
        </div>
      )}

      {channels.length > 0 && (
        <ul className="grid gap-2 border-t border-border px-5 py-4">
          {channels.map((ch) => (
            <ChannelRow key={ch.id} ch={ch} events={overview.events} locked={locked}
              onChange={onChannel} onRemoved={(id) => { if (secret?.id === id) setSecret(null); onRemoved(id) }} onSecret={showSecret} />
          ))}
        </ul>
      )}

      <div className="border-t border-border px-5 py-4">
        {locked ? <LockedChannels kind={kind} upgradeUrl={overview.upgrade_url} />
          : full ? <p className="text-xs text-muted-foreground">You have {overview.plan.channels} alert channels, the most an account can have. Delete one to add another.</p>
            : <AddChannel kind={kind} events={overview.events} onAdded={(ch) => { onChannel(ch); showSecret(ch) }} />}
      </div>
    </Card>
  )
}

function LockedChannels({ kind, upgradeUrl }: { kind: Kind; upgradeUrl: string | null }) {
  const href = isNavigableUrl(upgradeUrl) ? upgradeUrl : '#billing'
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1 font-medium text-foreground"><LockIcon className="size-3" />{kind === 'slack' ? 'Slack alerts are part of Pro' : 'Webhooks are part of Pro'}</span>{' '}
        {kind === 'slack' ? 'Get a Slack message the moment someone opens, comments on, answers or accepts a page.' : 'Send opens, comments, responses and acceptances to Zapier, Make, n8n or your own server.'}
        {' '}The digest email below is free.
      </p>
      <a href={href} className="text-xs font-medium text-foreground underline-offset-4 hover:underline">Get Pro</a>
    </div>
  )
}

function EventPicker({ events, value, onChange, disabled, idPrefix }: { events: string[]; value: string[]; onChange: (v: string[]) => void; disabled?: boolean; idPrefix: string }) {
  return (
    <fieldset className="grid gap-1.5" disabled={disabled}>
      <legend className="mb-1 text-xs text-subtle">Send these events</legend>
      <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-2">
        {events.map((e) => (
          <label key={e} htmlFor={`${idPrefix}-${e}`} className="flex cursor-pointer items-center gap-2 text-sm">
            <input id={`${idPrefix}-${e}`} type="checkbox" className="size-4 accent-foreground" checked={value.includes(e)}
              onChange={(ev) => onChange(ev.target.checked ? events.filter((x) => x === e || value.includes(x)) : value.filter((x) => x !== e))} />
            {eventWords(e)}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function AddChannel({ kind, events, onAdded }: { kind: Kind; events: string[]; onAdded: (ch: Channel & { secret?: string }) => void }) {
  const copy = COPY[kind]
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [picked, setPicked] = useState<string[]>(events)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!url.trim() || picked.length === 0) return
    setBusy(true); setError('')
    const r = await alertsCall<Channel & { secret?: string }>('POST', '/api/me/alerts/channels', { kind, url: url.trim(), ...(name.trim() ? { name: name.trim() } : {}), events: picked })
    setBusy(false)
    if (!r.ok) { setError(r.message); return }
    setUrl(''); setName(''); setPicked(events)
    toast.success(kind === 'slack' ? 'Slack connected' : 'Webhook added')
    onAdded(r.data)
  }

  return (
    <form className="grid gap-3" onSubmit={submit}>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <label className="grid gap-1">
          <span className="text-xs text-subtle">{copy.urlLabel}</span>
          <Input type="url" inputMode="url" autoComplete="off" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} placeholder={copy.urlPlaceholder} aria-invalid={error ? true : undefined} />
        </label>
        <label className="grid gap-1">
          <span className="text-xs text-subtle">Name <span className="text-subtle">(optional)</span></span>
          <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={copy.namePlaceholder} />
        </label>
      </div>
      {kind === 'slack' && (
        <p className="text-xs text-subtle">To get the URL: in Slack, open Apps, add Incoming Webhooks, pick a channel, then copy the webhook URL it gives you.</p>
      )}
      <EventPicker events={events} value={picked} onChange={setPicked} idPrefix={`new-${kind}`} />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={busy || !url.trim() || picked.length === 0} aria-busy={busy || undefined}>{busy ? copy.adding : copy.add}</Button>
        {picked.length === 0 && <p className="text-xs text-subtle">Pick at least one event.</p>}
        {error && <p className="text-[13px] text-destructive" role="alert">{error}</p>}
      </div>
    </form>
  )
}

function ChannelRow({ ch, events, locked, onChange, onRemoved, onSecret }: {
  ch: Channel
  events: string[]
  locked: boolean
  onChange: (ch: Channel) => void
  onRemoved: (id: string) => void
  onSecret: (ch: Channel & { secret?: string }) => void
}) {
  const base = `/api/me/alerts/channels/${encodeURIComponent(ch.id)}`
  const [busy, setBusy] = useState<'' | 'test' | 'status' | 'secret' | 'events'>('')
  const [test, setTest] = useState<TestResult | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [details, setDetails] = useState(false)
  const [deliveries, setDeliveries] = useState<Delivery[] | null | 'error'>(null)
  const paused = ch.status === 'paused'

  async function sendTest() {
    setBusy('test'); setTest(null)
    const r = await alertsCall<TestResult>('POST', `${base}/test`)
    setBusy('')
    setTest(r.ok ? r.data : { ok: false, status: 0, ms: 0, error: r.message })
    if (details) void loadDeliveries()
  }

  async function setStatus(status: 'active' | 'paused') {
    setBusy('status')
    const r = await alertsCall<Channel>('PATCH', base, { status })
    setBusy('')
    if (!r.ok) { toast.error(r.message); return }
    onChange(r.data)
    toast.success(status === 'paused' ? 'Paused' : ch.awaiting_confirmation ? 'Confirmed' : 'Resumed')
  }

  async function rotate() {
    setBusy('secret')
    const r = await alertsCall<Channel & { secret?: string }>('POST', `${base}/secret`)
    setBusy('')
    if (!r.ok) { toast.error(r.message); return }
    onChange(r.data)
    onSecret(r.data)
    toast.success('New secret made. The old one stopped working.')
  }

  async function setEvents(next: string[]) {
    if (next.length === 0) { toast.error('Keep at least one event, or pause it instead.'); return }
    setBusy('events')
    const r = await alertsCall<Channel>('PATCH', base, { events: next })
    setBusy('')
    if (!r.ok) { toast.error(r.message); return }
    onChange(r.data)
  }

  async function remove() {
    setDeleting(true)
    const r = await alertsCall<unknown>('DELETE', base)
    setDeleting(false)
    if (!r.ok) { toast.error(r.message); return }
    setConfirmDelete(false)
    toast.success(ch.kind === 'slack' ? 'Slack disconnected' : 'Webhook deleted')
    onRemoved(ch.id)
  }

  async function loadDeliveries() {
    const r = await alertsCall<{ deliveries: Delivery[] }>('GET', `${base}/deliveries`)
    setDeliveries(r.ok ? r.data.deliveries : 'error')
  }

  const lastLine = ch.last_success_at ? `Last sent ${relativeAge(ch.last_success_at)}` : ch.last_failure_at ? `Last try failed ${relativeAge(ch.last_failure_at)}` : 'Nothing sent yet'

  return (
    <li className={cn('rounded-lg border border-border', paused && 'border-warn/40')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
        <div className="grid min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium">{ch.name}</span>
            {paused
              ? <Badge variant="warn" className="h-5 px-2 text-[11px]">Paused</Badge>
              : <Badge variant="chip" className="h-5 px-2 text-[11px]">On</Badge>}
          </span>
          <span className="flex min-w-0 flex-wrap gap-x-2 text-xs text-subtle">
            <code className="min-w-0 truncate font-mono text-[11px]">{ch.url_hint}</code>
            <span>{lastLine}</span>
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button size="xs" variant="outline" disabled={busy !== '' || paused || locked} onClick={sendTest} title={paused ? 'Resume it to send a test' : undefined}>
            {busy === 'test' ? 'Sending…' : 'Send test'}
          </Button>
          {paused
            ? <Button size="xs" variant="ghost" disabled={busy !== '' || locked} onClick={() => setStatus('active')} title={locked ? 'Resuming needs Pro' : undefined}>{busy === 'status' ? (ch.awaiting_confirmation ? 'Confirming…' : 'Resuming…') : (ch.awaiting_confirmation ? 'Confirm' : 'Resume')}</Button>
            : <Button size="xs" variant="ghost" disabled={busy !== ''} onClick={() => setStatus('paused')}>{busy === 'status' ? 'Pausing…' : 'Pause'}</Button>}
          {ch.kind === 'webhook' && <Button size="xs" variant="ghost" disabled={busy !== ''} onClick={rotate}>{busy === 'secret' ? 'Rotating…' : 'Rotate secret'}</Button>}
          <Button size="xs" variant="ghost" className="text-muted-foreground hover:text-destructive" disabled={busy !== ''} onClick={() => setConfirmDelete(true)}>Delete</Button>
        </div>
      </div>

      {paused && ch.paused_reason && (
        <p className="border-t border-border px-3 py-2 text-xs text-warn">
          {ch.awaiting_confirmation
            ? 'Added from the CLI, an API key or a connected app. It sends nothing until you confirm it here.'
            : <>{ch.paused_reason === 'Paused by you.' ? 'You paused it.' : `Paused: ${ch.paused_reason}`}{!locked && ' Resume to start sending again.'}</>}
        </p>
      )}

      {test && (
        <p className={cn('border-t border-border px-3 py-2 text-xs', test.ok ? 'text-ok' : 'text-destructive')} role="status">
          {test.ok
            ? `Test sent. It answered ${test.status} in ${test.ms} ms.`
            : `Test failed${test.status ? ` (HTTP ${test.status})` : ''}: ${test.error ?? 'no answer'}`}
        </p>
      )}

      <Collapsible open={details} onOpenChange={(o) => { setDetails(o); if (o && deliveries === null) void loadDeliveries() }}>
        <CollapsibleTrigger className="flex w-full items-center gap-1.5 border-t border-border px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground">
          <ChevronDownIcon className={cn('size-3.5 transition-transform', !details && '-rotate-90')} />
          Events and recent deliveries
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="grid gap-3 border-t border-border px-3 py-3">
            <EventPicker events={events} value={ch.events} onChange={setEvents} disabled={busy !== ''} idPrefix={ch.id} />
            <div>
              <p className="mb-1 text-xs text-subtle">Recent deliveries</p>
              <Deliveries list={deliveries} onRetry={loadDeliveries} />
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>

      <AlertDialog open={confirmDelete} onOpenChange={(o) => { if (!deleting) setConfirmDelete(o) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{ch.kind === 'slack' ? `Disconnect ${ch.name}?` : `Delete ${ch.name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Alerts stop going to {ch.url_hint}. Events waiting to be sent are dropped. You can add it again later{ch.kind === 'webhook' ? ' with a new secret' : ''}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <Button variant="destructive" onClick={remove} disabled={deleting}>{deleting ? 'Deleting…' : ch.kind === 'slack' ? 'Disconnect' : 'Delete'}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}

function Deliveries({ list, onRetry }: { list: Delivery[] | null | 'error'; onRetry: () => void }) {
  if (list === null) return <p className="text-xs text-subtle">Loading…</p>
  if (list === 'error') return <p className="text-xs text-muted-foreground">Could not load deliveries. <button type="button" onClick={onRetry} className="text-foreground underline-offset-4 hover:underline">Try again</button></p>
  if (list.length === 0) return <p className="text-xs text-subtle">Nothing sent yet. Send a test to try it.</p>
  return (
    <ul className="grid gap-1">
      {list.map((d) => (
        <li key={`${d.event_id}-${d.attempt}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
          <span className={cn('font-medium', d.ok ? 'text-ok' : 'text-destructive')}>{d.ok ? 'Sent' : 'Failed'}</span>
          <span>{eventWords(d.event)}</span>
          {d.status > 0 && <span className="text-subtle tabular-nums">HTTP {d.status}</span>}
          {d.attempt > 1 && <span className="text-subtle">try {d.attempt}</span>}
          {d.error && <span className="min-w-0 break-words text-muted-foreground">{d.error}</span>}
          <span className="ml-auto text-subtle" title={d.at ? new Date(d.at).toLocaleString() : undefined}>{relativeAge(d.at)}</span>
        </li>
      ))}
    </ul>
  )
}
