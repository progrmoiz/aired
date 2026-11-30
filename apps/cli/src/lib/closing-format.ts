import pc from 'picocolors'
import { clean } from './terminal-text.js'

/**
 * What `aired closing` sends and prints (commands/closing.ts), kept apart
 * so tests load it without the API client.
 */

type Accept = { signers: number; show: boolean; label: string }
export type Settings = {
  id: string
  url: string
  closing: { accept: Accept | null; cta: { label: string; url: string } | null; lead: { company: boolean } | null }
  plan: { cta: boolean; accept: boolean; leads: boolean }
  counts: { acceptances: number; leads: number; cta_clicks: number }
  lead_active: boolean
  upgrade_url: string | null
}

export type ClosingFlags = {
  cta?: string | false
  ctaUrl?: string
  accept?: boolean
  signers?: string
  acceptLabel?: string
  hideAccepted?: boolean
  lead?: boolean
  workEmail?: boolean
}

/** The PUT body from the flags, or an error to show. An empty body means "just show". */
export function closingBody(f: ClosingFlags): { body: Record<string, unknown> } | { error: string } {
  const body: Record<string, unknown> = {}
  if (f.cta === false) body.cta = null
  else if (typeof f.cta === 'string' || f.ctaUrl !== undefined) {
    if (typeof f.cta !== 'string' || f.cta.trim() === '' || f.ctaUrl === undefined) return { error: 'Give both: --cta "Book a call" --cta-url https://cal.com/you' }
    if (!/^https:\/\//i.test(f.ctaUrl.trim())) return { error: '--cta-url must start with https://' }
    body.cta = { label: f.cta, url: f.ctaUrl.trim() }
  }
  if (f.accept === false) body.accept = null
  else if (f.accept === true || f.signers !== undefined || f.acceptLabel !== undefined || f.hideAccepted !== undefined) {
    const accept: Record<string, unknown> = {}
    if (f.signers !== undefined) {
      const n = Number(f.signers)
      if (!Number.isInteger(n) || n < 1 || n > 20) return { error: '--signers is a whole number from 1 to 20' }
      accept.signers = n
    }
    if (f.acceptLabel !== undefined) accept.label = f.acceptLabel
    if (f.hideAccepted !== undefined) accept.show = !f.hideAccepted
    body.accept = accept
  }
  if (f.lead === false) body.lead = null
  else if (f.lead === true || f.workEmail !== undefined) body.lead = { company: f.workEmail === true }
  return { body }
}

export function settingsLines(s: Settings): string[] {
  const c = s.closing
  const lines = [pc.bold(`Closing tools on ${s.url}`)]
  lines.push(c.cta ? `  Book-a-call button  ${clean(c.cta.label)} → ${clean(c.cta.url)}` : `  Book-a-call button  ${pc.dim('off')}  (aired closing ${s.id} --cta "Book a call" --cta-url https://...)`)
  lines.push(c.accept
    ? `  Accept              "${clean(c.accept.label)}", ${c.accept.signers} signer${c.accept.signers === 1 ? '' : 's'}${c.accept.show ? ', shows who accepted' : ''}${s.plan.accept ? '' : pc.yellow(' (needs Pro to show)')}`
    : `  Accept              ${pc.dim('off')}  (aired closing ${s.id} --accept${s.plan.accept ? '' : ', Pro'})`)
  lines.push(c.lead
    ? `  Name and email gate on${c.lead.company ? ', work emails only' : ''}${s.lead_active ? '' : pc.yellow(' (not asking now: needs Pro, never on an "only these people" page)')}`
    : `  Name and email gate ${pc.dim('off')}  (aired closing ${s.id} --lead${s.plan.leads ? '' : ', Pro'})`)
  lines.push(pc.dim(`  ${s.counts.acceptances} acceptance${s.counts.acceptances === 1 ? '' : 's'} · ${s.counts.leads} lead${s.counts.leads === 1 ? '' : 's'} · ${s.counts.cta_clicks} button click${s.counts.cta_clicks === 1 ? '' : 's'}`))
  if (s.upgrade_url && (!s.plan.accept || !s.plan.leads)) lines.push(pc.dim(`  Accept and the name-and-email gate are part of Pro: ${s.upgrade_url}`))
  return lines
}

