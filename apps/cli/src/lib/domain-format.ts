// What `aired domain` parses and prints. Only terminal-text.ts (itself import-free), so tests load it directly.

import { clean } from './terminal-text.js'

export type DnsRecord = { type: string; name: string; value: string; purpose: string }

export type Domain = {
  hostname: string
  status: string
  status_text: string
  url: string
  records: DnsRecord[]
  errors: string[]
  default_page_id: string | null
  paths?: Array<{ path: string; page_id: string; url: string }>
}

export type DomainList = { enabled: boolean; limit: number; cname_target: string; domains: Domain[] }

export type DomainArgs =
  | { ok: true; kind: 'list' }
  | { ok: true; kind: 'add' | 'status' | 'remove'; hostname: string }
  | { ok: true; kind: 'map'; hostname: string; path: string; page: string }
  | { ok: true; kind: 'unmap'; hostname: string; path: string }
  | { ok: true; kind: 'root'; hostname: string; page: string | null }
  | { ok: false; error: string }

const USAGE = 'Usage: aired domain add|status|remove <hostname> · aired domain list · aired domain map <hostname> <path> <page-id> · aired domain unmap <hostname> <path> · aired domain root <hostname> <page-id|none>'
// A rough check only: the server normalises and decides (punycode, apex, aired names).
const HOST = /^(?:https?:\/\/)?[^\s/:@?#*]+\.[^\s/:@?#*]+\/?$/i
const PATH = /^\/?[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/?$/i
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/

/** The hostname as typed, minus a scheme and trailing slash. */
export const bareHost = (s: string): string => s.trim().replace(/^https?:\/\//i, '').replace(/\/$/, '')

export function domainArgs(args: string[]): DomainArgs {
  const [sub, ...rest] = args
  if (sub === undefined) return { ok: false, error: USAGE }
  if (sub === 'list' || sub === 'ls') return rest.length === 0 ? { ok: true, kind: 'list' } : { ok: false, error: 'aired domain list takes no arguments' }
  const host = rest[0] ?? ''
  if (!HOST.test(host)) return { ok: false, error: sub === 'add' ? 'Usage: aired domain add <hostname>, like share.yourco.com' : USAGE }
  const hostname = bareHost(host)
  if (sub === 'add' || sub === 'status' || sub === 'remove' || sub === 'rm') {
    if (rest.length !== 1) return { ok: false, error: USAGE }
    return { ok: true, kind: sub === 'rm' ? 'remove' : sub, hostname }
  }
  if (sub === 'map') {
    const [, path = '', page = ''] = rest
    if (rest.length !== 3 || !PATH.test(path)) return { ok: false, error: 'Usage: aired domain map <hostname> <path> <page-id>. A path is 1 to 64 letters, digits and dashes.' }
    if (!PAGE_ID.test(page)) return { ok: false, error: `'${clean(page)}' isn't a page id` }
    return { ok: true, kind: 'map', hostname, path: path.replace(/^\/|\/$/g, '').toLowerCase(), page }
  }
  if (sub === 'unmap') {
    const path = rest[1] ?? ''
    if (rest.length !== 2 || !PATH.test(path)) return { ok: false, error: 'Usage: aired domain unmap <hostname> <path>' }
    return { ok: true, kind: 'unmap', hostname, path: path.replace(/^\/|\/$/g, '').toLowerCase() }
  }
  if (sub === 'root') {
    const page = rest[1] ?? ''
    if (rest.length !== 2) return { ok: false, error: 'Usage: aired domain root <hostname> <page-id|none>' }
    if (page === 'none') return { ok: true, kind: 'root', hostname, page: null }
    if (!PAGE_ID.test(page)) return { ok: false, error: `'${clean(page)}' isn't a page id` }
    return { ok: true, kind: 'root', hostname, page }
  }
  return { ok: false, error: USAGE }
}

const STATUS_WORD: Record<string, string> = { active: 'live', pending: 'waiting for DNS', failed: 'not verified', moved: 'DNS changed', suspended: 'suspended by aired' }

/** One domain: its status, the records to add while it isn't live, and its paths. */
export function domainLines(d: Domain): string[] {
  const out = [`${clean(d.hostname)}  ${STATUS_WORD[d.status] ?? clean(d.status)}`, `  ${clean(d.status_text)}`]
  if (d.status !== 'active' && d.status !== 'suspended') {
    out.push('', '  Add these DNS records:')
    for (const r of d.records) out.push(`    ${r.type.padEnd(5)} ${clean(r.name)}  →  ${clean(r.value)}`)
    for (const e of d.errors) out.push(`  ! ${clean(e)}`)
    out.push(`  Check again: aired domain status ${clean(d.hostname)}`)
  }
  const paths = d.paths ?? []
  if (d.default_page_id !== null || paths.length > 0) out.push('')
  if (d.default_page_id !== null) out.push(`  /  →  ${clean(d.default_page_id)}`)
  for (const p of paths) out.push(`  /${clean(p.path)}  →  ${clean(p.page_id)}`)
  return out
}

export function listLines(l: DomainList): string[] {
  if (!l.enabled) return ["Custom domains aren't switched on for this server yet."]
  if (l.domains.length === 0) {
    return l.limit < 1
      ? ['No custom domains. They come with Pro: https://aired.sh/pricing']
      : [`No custom domains yet (your plan connects ${l.limit}). Add one: aired domain add share.yourco.com`]
  }
  return l.domains.flatMap((d, i) => (i === 0 ? domainLines(d) : ['', ...domainLines(d)]))
}
