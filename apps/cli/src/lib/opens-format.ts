// What aired links, aired opens and aired alerts print. Only terminal-text.ts
// is imported, so the worker's tests load it directly.
import { clean } from './terminal-text.js'

export type RecipientLink = { id: string; name: string; url: string; created_at: string; revoked_at: string | null; opens?: number | null; last_opened_at?: string | null }
export type Visit = { started_at: string; ended_at: string; opens: number; seconds: number | null; country: string | null; device: string | null; slides: Array<{ slide: number; seconds: number }> | null; limited: boolean }
export type Recipient = {
  key: string
  kind: 'link' | 'email' | 'typed'
  name: string
  link_id: string | null
  revoked: boolean
  first_opened_at: string | null
  last_opened_at: string | null
  opens: number
  visits: number
  total_seconds: number | null
  slides: Array<{ slide: number; seconds: number }> | null
  visit_list: Visit[]
}
export type Alert = { recipient: string | null; mode: 'first' | 'every'; digest: boolean; fired_at: string | null }
export type OpensReport = {
  id: string
  days: number
  plan: { per_recipient: boolean; time_on_page: boolean; slides: boolean; links_per_page: number; every_visit_alerts: boolean; recipient_alerts: boolean }
  totals: {
    opens: number
    visits: number
    recipients: number
    first_opened_at: string | null
    last_opened_at: string | null
    total_seconds: number | null
    average_visit_seconds: number | null
    countries: Array<{ country: string; opens: number }> | null
    devices: Array<{ device: string; opens: number }> | null
    others: { opens: number; total_seconds: number | null }
  }
  recipients: Recipient[] | null
  links: RecipientLink[]
  alerts: Alert[]
  alert_email: string | null
  upgrade_url: string | null
}

/** A recipient link id: the ?r= part of its URL. */
export const LINK_ID = /^[A-Za-z0-9]{12}$/

export function ago(iso: string | null, now = Date.now()): string {
  if (iso === null) return 'never'
  const s = Math.max(0, (now - Date.parse(iso)) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`
  return iso.slice(0, 10)
}

export function duration(seconds: number | null): string {
  if (seconds === null) return '-'
  if (seconds < 60) return `${seconds}s`
  const m = Math.floor(seconds / 60)
  return m < 60 ? `${m}m ${seconds % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** aired links <id>: one line per link. */
export function linkLines(links: RecipientLink[], now = Date.now()): string[] {
  if (links.length === 0) return ['No recipient links yet. Make one with: aired links <id> add "Acme – Sarah"']
  return links.map((l) => {
    const stats = l.opens === null || l.opens === undefined ? '' : l.opens === 0 ? '  not opened yet' : `  ${plural(l.opens, 'open')}, last ${ago(l.last_opened_at ?? null, now)}`
    return `${l.id}  ${clean(l.name)}${l.revoked_at ? '  (turned off)' : ''}${stats}\n  ${l.url}`
  })
}

/** aired opens <id>: totals, then each recipient and their latest visits. */
export function reportLines(r: OpensReport, now = Date.now()): string[] {
  const t = r.totals
  const out = [
    `${plural(t.opens, 'open')}, ${plural(t.visits, 'visit')} in the last ${r.days} days` +
      (t.opens > 0 ? `  (first ${ago(t.first_opened_at, now)}, last ${ago(t.last_opened_at, now)})` : ''),
  ]
  if (t.total_seconds !== null && t.opens > 0) out.push(`On screen ${duration(t.total_seconds)} in all, ${duration(t.average_visit_seconds)} a visit`)
  if (t.devices && t.devices.length > 0) out.push(`Devices: ${t.devices.map((d) => `${d.device} ${d.opens}`).join(', ')}`)
  if (t.countries && t.countries.length > 0) out.push(`Countries: ${t.countries.slice(0, 6).map((c) => `${c.country} ${c.opens}`).join(', ')}`)
  if (t.others.opens > 0) out.push(`Through the plain link: ${plural(t.others.opens, 'open')}`)
  if (r.recipients === null) {
    out.push('', `Who opened it, when and for how long is part of Pro${t.recipients > 0 ? ` (${plural(t.recipients, 'recipient')} opened it)` : ''}.${r.upgrade_url ? ` Upgrade: ${r.upgrade_url}` : ''}`)
  } else if (r.recipients.length > 0) {
    out.push('')
    for (const p of r.recipients) {
      const who = p.kind === 'email' ? clean(p.name) : p.kind === 'typed' ? `${clean(p.name)} (typed, not verified)` : `${clean(p.name)} (${p.link_id})${p.revoked ? ' turned off' : ''}`
      if (p.opens === 0) {
        out.push(`${who}: not opened yet`)
        continue
      }
      out.push(`${who}: ${plural(p.opens, 'open')}, ${plural(p.visits, 'visit')}, ${duration(p.total_seconds)}, last ${ago(p.last_opened_at, now)}`)
      for (const v of p.visit_list.slice(0, 5)) {
        const where = [v.country, v.device].filter(Boolean).join(', ')
        const slides = v.slides && v.slides.length > 0 ? `  slides ${v.slides.map((s) => `${s.slide} (${s.seconds}s)`).join(', ')}` : ''
        out.push(`  ${v.started_at.replace('T', ' ').slice(0, 16)} UTC  ${v.limited ? 'Do Not Track' : duration(v.seconds)}${where ? `  ${where}` : ''}${slides}`)
      }
    }
  }
  const alerts = alertLines(r.alerts, r.alert_email)
  out.push('', ...alerts)
  return out
}

export function alertLines(alerts: Alert[], email: string | null): string[] {
  if (alerts.length === 0) return ['Alerts: off. Turn on with: aired alerts <id> first']
  return alerts.map((a) => {
    const scope = a.recipient === null ? 'the page' : a.recipient.startsWith('l:') ? `link ${a.recipient.slice(2)}` : clean(a.recipient.slice(2))
    const mode = a.mode === 'every' ? 'every visit' : a.fired_at ? 'first open (sent)' : 'first open'
    return `Alert: ${mode} of ${scope}${a.digest ? ', hourly digest' : ''}${email ? ` → ${clean(email)}` : ''}`
  })
}

/** aired alerts <id> [mode]: the PUT body, or an error to show. */
export function alertBody(mode: string | undefined, opts: { digest?: boolean; link?: string; email?: string }): { body: Record<string, unknown> } | { error: string } {
  if (mode !== 'off' && mode !== 'first' && mode !== 'every') return { error: 'Say off, first or every.' }
  const body: Record<string, unknown> = { mode }
  if (opts.digest !== undefined) body.digest = opts.digest
  if (opts.link !== undefined && opts.email !== undefined) return { error: 'Use --link or --email, not both.' }
  if (opts.link !== undefined) {
    if (!LINK_ID.test(opts.link)) return { error: `'${clean(opts.link)}' isn't a recipient link id (12 letters and digits, from aired links <id>).` }
    body.recipient = opts.link
  }
  if (opts.email !== undefined) body.recipient = opts.email
  return { body }
}
