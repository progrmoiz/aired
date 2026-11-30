// What `aired transfer` and `aired thumbnail` parse and print. Only terminal-text.ts (itself import-free), so tests load it directly.

import { clean } from './terminal-text.js'

export type Offer = {
  id: string
  email: string
  status: string
  pages: Array<{ id: string; title: string | null; moved?: boolean }>
  created_at: string
  expires_at: string
  decided_at: string | null
  /** When it can be accepted, for an offer made outside the website (24 hours after). */
  available_at?: string
}

export type AcceptResult = {
  ok: boolean
  pages: Array<{ id: string; title: string | null; moved: boolean; url: string }>
  reconnect: Array<{ page: string; source: string; name: string; kind: string }>
  notes?: string[]
}

export type OfferView = {
  transfer: { id: string; status: string; email: string; expires_at: string; from: { name: string | null; email: string | null }; available_at?: string }
  pages: Array<{ id: string; title: string | null; size: number; available: boolean; fits: boolean }>
  warning?: string
  blocked?: { message: string; upgrade_url?: string }
}

export type TransferArgs =
  | { ok: true; kind: 'offer'; pages: string[]; email: string }
  | { ok: true; kind: 'list' }
  | { ok: true; kind: 'cancel'; id: string }
  | { ok: true; kind: 'accept' | 'decline' | 'view'; code: string }
  | { ok: false; error: string }

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/
export const OFFER_CODE = /^tr_[A-Za-z0-9_-]{43}$/
const OFFER_ID = /^tf_[a-z0-9]{16}$/
const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/

/** `aired transfer …` arguments: a subcommand, or page ids followed by one email. */
export function transferArgs(args: string[]): TransferArgs {
  const [first, ...rest] = args
  if (first === undefined) return { ok: false, error: 'Usage: aired transfer <id> [<id>…] <email>, or aired transfer accept <code>' }
  if (first === 'list' || first === 'ls') return rest.length === 0 ? { ok: true, kind: 'list' } : { ok: false, error: 'aired transfer list takes no arguments' }
  if (first === 'cancel') {
    const id = rest[0] ?? ''
    return rest.length === 1 && OFFER_ID.test(id) ? { ok: true, kind: 'cancel', id } : { ok: false, error: 'Usage: aired transfer cancel <offer id> (tf_…, from aired transfer list)' }
  }
  if (first === 'accept' || first === 'decline' || first === 'show') {
    const code = (rest[0] ?? '').trim()
    if (rest.length !== 1 || !OFFER_CODE.test(code)) return { ok: false, error: `Usage: aired transfer ${first} <code>: the code from the email, starting with tr_` }
    return { ok: true, kind: first === 'show' ? 'view' : first, code }
  }
  const email = args[args.length - 1]!.trim()
  const pages = args.slice(0, -1)
  if (!EMAIL.test(email)) return { ok: false, error: 'The last argument is the recipient\'s email: aired transfer <id> [<id>…] <email>' }
  if (pages.length === 0) return { ok: false, error: 'Name at least one page: aired transfer <id> <email>' }
  const badId = pages.find((p) => !PAGE_ID.test(p))
  if (badId !== undefined) return { ok: false, error: `'${clean(badId)}' isn't a page id` }
  if (pages.length > 50) return { ok: false, error: 'Up to 50 pages in one offer' }
  return { ok: true, kind: 'offer', pages: [...new Set(pages)], email: email.toLowerCase() }
}

/** One offer: its id, status, address and pages. */
export function offerLines(t: Offer): string[] {
  const held = t.status === 'pending' && t.available_at !== undefined && Date.parse(t.available_at) > Date.now()
  const when = held ? `can be accepted from ${t.available_at!.slice(0, 16).replace('T', ' ')} UTC; cancel before then if you didn't make it` : t.status === 'pending' ? `open until ${t.expires_at.slice(0, 10)}` : t.decided_at ? `${t.status} ${t.decided_at.slice(0, 10)}` : t.status
  return [
    `${t.id}  ${t.status === 'pending' ? 'pending' : t.status}  → ${clean(t.email)}  (${when})`,
    ...t.pages.map((p) => `  ${p.id}  ${clean(p.title ?? 'Untitled page')}${p.moved === false ? '  (didn\'t move)' : ''}`),
  ]
}

export function acceptLines(r: AcceptResult): string[] {
  const moved = r.pages.filter((p) => p.moved)
  const out = [`✓ ${moved.length === 1 ? '1 page is' : `${moved.length} pages are`} in your account now:`, ...moved.map((p) => `  ${p.id}  ${clean(p.title ?? 'Untitled page')}  ${p.url}`)]
  const skipped = r.pages.filter((p) => !p.moved)
  if (skipped.length > 0) out.push(`Not moved (deleted or expired since the offer): ${skipped.map((p) => p.id).join(', ')}`)
  if (r.reconnect.length > 0) {
    out.push('', 'These data sources are paused: they used the previous owner\'s token or sign-in. Reconnect them with your own account in the dashboard (the page → Data sources), or remove and add them again (aired source rm / aired source add):')
    for (const s of r.reconnect) out.push(`  ${s.page}  ${clean(s.name)} (${s.kind})`)
  }
  out.push('', 'The old update tokens no longer work; update these pages signed in.')
  out.push('These pages were written by the sender: their code can send what they collect anywhere. Check them before you share them.')
  return out
}

export function viewLines(v: OfferView): string[] {
  const from = v.transfer.from.name ? `${clean(v.transfer.from.name)}${v.transfer.from.email ? ` (${clean(v.transfer.from.email)})` : ''}` : clean(v.transfer.from.email ?? 'an aired user')
  return [
    `From ${from}, ${v.transfer.status === 'pending' ? `open until ${v.transfer.expires_at.slice(0, 10)}` : v.transfer.status}:`,
    ...v.pages.map((p) => `  ${p.id}  ${clean(p.title ?? 'Untitled page')}${p.available ? '' : '  (no longer available)'}${p.fits ? '' : '  (too big for your plan)'}`),
    ...(v.transfer.available_at ? ['', `It can be accepted from ${v.transfer.available_at.slice(0, 16).replace('T', ' ')} UTC (it was made outside the aired website).`] : []),
    ...(v.blocked ? ['', clean(v.blocked.message)] : []),
    ...(v.warning ? ['', clean(v.warning)] : []),
  ]
}

export type ThumbArgs =
  | { ok: true; kind: 'upload'; file: string }
  | { ok: true; kind: 'moment'; body: { slide: number } | { scroll: number } }
  | { ok: true; kind: 'reset' }
  | { ok: true; kind: 'show' }
  | { ok: false; error: string }

/** `aired thumbnail <id> <file> | --slide N | --scroll PX | --reset`: exactly one of them, or none to show it. */
export function thumbnailArgs(file: string | undefined, o: { slide?: string; scroll?: string; reset?: boolean }): ThumbArgs {
  const given = [file !== undefined, o.slide !== undefined, o.scroll !== undefined, o.reset === true].filter(Boolean).length
  if (given > 1) return { ok: false, error: 'Give one of: an image file, --slide N, --scroll PX or --reset' }
  if (o.reset === true) return { ok: true, kind: 'reset' }
  if (o.slide !== undefined) {
    const n = Number(o.slide)
    return Number.isInteger(n) && n >= 1 && n <= 500 ? { ok: true, kind: 'moment', body: { slide: n } } : { ok: false, error: '--slide is a slide number, 1 to 500' }
  }
  if (o.scroll !== undefined) {
    const n = Number(o.scroll)
    return Number.isInteger(n) && n >= 0 && n <= 50_000 ? { ok: true, kind: 'moment', body: { scroll: n } } : { ok: false, error: '--scroll is whole pixels from the top, 0 to 50000' }
  }
  if (file !== undefined) {
    if (/\.svg$/i.test(file)) return { ok: false, error: 'SVG can\'t be a thumbnail: use a PNG, JPEG or WebP' }
    return { ok: true, kind: 'upload', file }
  }
  return { ok: true, kind: 'show' }
}

/** The Content-Type to send for an image file, from its first bytes (the server checks them again). */
export function imageType(b: Uint8Array): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

export type ThumbAnswer = {
  thumbnail: { kind: string; type?: string; slide?: number; scroll?: number }
  preview: { public: boolean; og_image: string; note?: string }
  drawn?: string | false
  note?: string
  width?: number
  height?: number
}

export function thumbLines(r: ThumbAnswer): string[] {
  const t = r.thumbnail
  const what = t.kind === 'upload' ? `your image${r.width ? ` (${r.width}×${r.height})` : ''}` : t.kind === 'moment' ? (t.slide !== undefined ? `slide ${t.slide}` : `the page ${t.scroll ?? 0}px down`) : 'the automatic screenshot'
  return [
    `Thumbnail: ${what}`,
    r.preview.public ? `Link previews: ${r.preview.og_image}` : `Link previews show a title card: ${clean(r.preview.note ?? 'this page is private')}`,
    ...(r.note ? [clean(r.note)] : []),
  ]
}
