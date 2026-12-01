// What aired webhooks, aired slack, aired digest and aired reading print, and
// the request bodies they send. Only terminal-text.ts and opens-format.ts
// (itself importing only terminal-text.ts) are imported, so tests load it directly.
import { clean } from './terminal-text.js'
import { ago, duration } from './opens-format.js'

export type Channel = {
  id: string
  kind: 'slack' | 'webhook'
  name: string
  url_hint: string
  events: string[]
  status: 'active' | 'paused'
  paused_reason: string | null
  failures: number
  signed: boolean
  created_at: string | null
  last_success_at: string | null
  last_failure_at: string | null
  secret?: string
}
export type Delivery = { event_id: string; event: string; attempt: number; ok: boolean; status: number; error: string | null; ms: number; at: string | null }
export type Digest = { frequency: 'off' | 'daily' | 'weekly'; hour: number; weekday: number; timezone: string; next_at: string | null; last_sent_at: string | null; email: string | null }
export type AlertsOverview = {
  channels: Channel[]
  digest: Digest
  events: string[]
  plan: { channels: number; digest: boolean; digest_names: boolean; reading_map: boolean }
  upgrade_url: string | null
}
export type ReadingReport = {
  id: string
  days: number
  kind: 'h' | 's' | 'b' | null
  outline: Array<{ index: number; title: string }>
  visits: number
  other_layouts: number
  all: Array<{ index: number; title: string; reached: number; reached_pct: number; seconds: number; average_seconds: number }>
  people: Array<{ key: string; kind: 'link' | 'email'; name: string; visits: number; last_at: string; furthest: number; sections: Array<{ index: number; seconds: number; reached: boolean }> }>
}

/** An alert channel id, as the API makes them. */
export const CHANNEL_ID = /^ch_[A-Za-z0-9]{16}$/
export const ALERT_EVENTS = ['page.opened', 'comment.created', 'response.created', 'page.accepted'] as const
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const utc = (iso: string) => `${iso.replace('T', ' ').slice(0, 16)} UTC`

/** --events a,b: the list the API takes, or an error to show. */
export function parseEventsFlag(raw: string | undefined): { events?: string[] } | { error: string } {
  if (raw === undefined) return {}
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
  const bad = list.find((e) => !(ALERT_EVENTS as readonly string[]).includes(e))
  if (list.length === 0 || bad !== undefined) return { error: `--events is a comma-separated list of: ${ALERT_EVENTS.join(', ')}.${bad ? ` '${clean(bad)}' isn't one.` : ''}` }
  return { events: [...new Set(list)] }
}

/** aired webhooks: one entry per channel, Slack included. */
export function channelLines(channels: Channel[], now = Date.now()): string[] {
  if (channels.length === 0) return ['No webhooks or Slack channels yet. Add one with: aired webhooks add https://example.com/hook  or  aired slack https://hooks.slack.com/services/…']
  return channels.map((c) => {
    const state = c.status === 'paused' ? `paused${c.paused_reason ? ` (${clean(c.paused_reason)})` : ''}` : 'active'
    const last = c.last_success_at ? `last delivered ${ago(c.last_success_at, now)}` : 'nothing delivered yet'
    const failing = c.failures > 0 ? `, ${plural(c.failures, 'failure')} in a row` : ''
    return `${c.id}  ${c.kind === 'slack' ? 'slack  ' : 'webhook'}  ${clean(c.name)}  ${state}\n  ${clean(c.url_hint)}  ${c.events.map((e) => clean(e)).join(', ')}\n  ${last}${failing}`
  })
}

/** aired webhooks add: what to print, the signing secret first and clearly. */
export function addedLines(c: Channel): string[] {
  const out = [`${c.kind === 'slack' ? 'Slack' : 'Webhook'} ${c.id} added: ${clean(c.name)} (${clean(c.url_hint)})`, `Events: ${c.events.map((e) => clean(e)).join(', ')}`]
  if (c.status === 'paused') {
    out.push('', 'It sends nothing until you confirm it on the aired website (Dashboard, Settings, Alerts). You were emailed about it.')
  }
  if (c.secret) {
    out.push(
      '',
      'Signing secret (shown once, store it now):',
      `  ${clean(c.secret)}`,
      '',
      'Each request has X-Aired-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with this secret>.',
    )
  }
  out.push(`Send a test event: aired webhooks test ${c.id}`)
  return out
}

/** aired webhooks deliveries <id>: newest first. */
export function deliveryLines(list: Delivery[]): string[] {
  if (list.length === 0) return ['No deliveries yet. Send one with: aired webhooks test <id>']
  return list.map((d) => {
    const result = d.ok ? `ok ${d.status}` : `failed${d.status ? ` ${d.status}` : ''}${d.error ? ` ${clean(d.error).slice(0, 120)}` : ''}`
    return `${d.at ? utc(d.at) : '-'}  ${clean(d.event)}  attempt ${d.attempt}  ${result}  ${d.ms}ms`
  })
}

/** aired digest: the setting as one or two lines. */
export function digestLines(d: Digest): string[] {
  if (d.frequency === 'off') return ['Digest: off. Turn it on with: aired digest daily  (or weekly)']
  const when = `${d.frequency === 'weekly' ? `weekly on ${DAYS[d.weekday] ?? 'Monday'}` : 'daily'} at ${String(d.hour).padStart(2, '0')}:00 (${clean(d.timezone)})`
  const out = [`Digest: ${when}${d.email ? ` → ${clean(d.email)}` : ''}`]
  if (d.next_at) out.push(`Next: ${utc(d.next_at)}`)
  return out
}

const WEEKDAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** aired digest <frequency> [--hour] [--weekday] [--tz]: the PUT body, or an error to show. */
export function digestBody(frequency: string, opts: { hour?: string; weekday?: string; tz?: string }, machineTz: string | undefined): { body: Record<string, unknown> } | { error: string } {
  if (frequency !== 'off' && frequency !== 'daily' && frequency !== 'weekly') return { error: 'Say daily, weekly or off.' }
  const body: Record<string, unknown> = { frequency }
  if (opts.hour !== undefined) {
    const h = /^\d{1,2}$/.test(opts.hour) ? Number(opts.hour) : NaN
    if (!(h >= 0 && h <= 23)) return { error: '--hour is 0 to 23 (your time zone).' }
    body.hour = h
  }
  if (opts.weekday !== undefined) {
    const w = opts.weekday.trim().toLowerCase()
    const n = /^\d$/.test(w) ? Number(w) : WEEKDAY_NAMES.indexOf(w.slice(0, 3))
    if (!(n >= 0 && n <= 6) || (!/^\d$/.test(w) && !DAYS[n]!.toLowerCase().startsWith(w))) return { error: '--weekday is 0 (Sunday) to 6, or a day name like monday.' }
    body.weekday = n
  }
  // Turning it on: the time zone is this machine's unless --tz says otherwise.
  const tz = opts.tz ?? (frequency === 'off' ? undefined : machineTz)
  if (tz !== undefined && tz !== '') body.timezone = tz
  return { body }
}

const BAR = 20
const bar = (pct: number) => {
  const full = Math.round((Math.max(0, Math.min(100, pct)) / 100) * BAR)
  return '█'.repeat(full) + '░'.repeat(BAR - full)
}
const TICKS = '▁▂▃▄▅▆▇█'
const fit = (s: string, width: number) => {
  const chars = [...s]
  return chars.length > width ? chars.slice(0, width - 1).join('') + '…' : s + ' '.repeat(width - chars.length)
}

/** One character per section: · not reached, ▁…█ the time there against the person's longest. */
export function strip(sections: Array<{ seconds: number; reached: boolean }>): string {
  const most = Math.max(1, ...sections.map((s) => s.seconds))
  return sections.map((s) => (s.reached ? TICKS[Math.min(TICKS.length - 1, Math.floor((s.seconds / most) * (TICKS.length - 1)))] : '·')).join('')
}

/** aired reading <id>: the outline with an all-viewers bar per section, then a strip per person. */
export function readingLines(r: ReadingReport, now = Date.now()): string[] {
  if (r.visits === 0) {
    return [
      `No reading data in the last ${r.days} days.`,
      'It is recorded for counted opens while you are on Pro, never with Do Not Track or Global Privacy Control.',
    ]
  }
  const by = r.kind === 'h' ? 'headings' : r.kind === 's' ? 'sections' : 'screens'
  const out = [`Reading map, last ${r.days} days: ${plural(r.visits, 'visit')}, by ${by}${r.other_layouts > 0 ? `  (${plural(r.other_layouts, 'visit')} with another layout left out)` : ''}`, '']
  const width = Math.min(32, Math.max(8, ...r.all.map((s) => [...clean(s.title)].length)))
  for (const s of r.all) {
    out.push(`${String(s.index + 1).padStart(2)} ${fit(clean(s.title), width)}  ${bar(s.reached_pct)} ${String(s.reached_pct).padStart(3)}%  ${s.reached === 0 ? '' : `avg ${duration(s.average_seconds)}`}`.trimEnd())
  }
  if (r.people.length > 0) {
    out.push('', 'People (one mark per section: · not reached, ▁ to █ time spent)')
    for (const p of r.people) {
      const furthest = p.furthest < 0 ? 'reached nothing' : `reached ${p.furthest + 1} of ${r.outline.length}`
      out.push(`  ${strip(p.sections)}  ${clean(p.name)}: ${plural(p.visits, 'visit')}, ${furthest}, last ${ago(p.last_at, now)}`)
    }
  }
  return out
}
