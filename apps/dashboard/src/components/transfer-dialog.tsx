// Give pages to another aired account (POST /api/transfers): pick pages,
// type their email, and aired emails them an Accept / Decline link. Nothing
// moves until they accept. Opened from a page's menu (that page ticked) or
// from "Transfer…" on the Pages toolbar (tick any). Open offers are listed
// under the form, with Cancel.
import { createContext, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowRightLeftIcon, SearchIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { type Page, getJson, mutate, readJson } from '@/lib/api'
import { cn } from '@/lib/utils'

export type Offer = {
  id: string
  email: string
  status: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'failed'
  pages: Array<{ id: string; title: string | null; moved?: boolean }>
  created_at: string
  expires_at: string
  decided_at: string | null
  available_at?: string
}

/** Opens the transfer dialog with these pages ticked (a page's menu, inside PagesView). */
export const TransferContext = createContext<(ids: string[]) => void>(() => {})

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/
const MAX = 50

export function TransferDialog({ open, onOpenChange, pages, initial }: {
  open: boolean; onOpenChange: (open: boolean) => void; pages: Page[]; initial: string[]
}) {
  const [picked, setPicked] = useState<Set<string>>(new Set(initial))
  const [email, setEmail] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [offers, setOffers] = useState<Offer[] | null>(null)

  const loadOffers = () => { getJson<{ transfers: Offer[] }>('/api/transfers').then((r) => setOffers(r.transfers)).catch(() => setOffers([])) }
  useEffect(() => {
    if (!open) return
    setPicked(new Set(initial)); setEmail(''); setQuery(''); setError('')
    loadOffers()
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const onOffer = useMemo(() => new Set((offers ?? []).filter((o) => o.status === 'pending').flatMap((o) => o.pages.map((p) => p.id))), [offers])
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return pages.filter((p) => !q || (p.title ?? '').toLowerCase().includes(q) || p.id.toLowerCase().includes(q)).slice(0, 200)
  }, [pages, query])
  const one = initial.length === 1 && picked.size === 1 && picked.has(initial[0]!)
  const count = picked.size

  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else if (n.size < MAX) n.add(id); return n })

  async function send() {
    const to = email.trim().toLowerCase()
    if (!EMAIL.test(to)) { setError('Type one email address, like sam@client.com.'); return }
    if (count === 0) { setError('Tick at least one page.'); return }
    setBusy(true); setError('')
    try {
      const res = await mutate('POST', '/api/transfers', { pages: [...picked], email: to })
      const data = await readJson(res)
      if (!res.ok) { setError(String(data.error ?? `Could not send the offer (error ${res.status}).`)); return }
      toast.success(`Offer sent to ${to}`, { description: 'Nothing moves until they accept. Open offers are listed under Transfer, with Cancel.', duration: 8000 })
      onOpenChange(false)
    } catch {
      setError('Could not reach aired. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  async function cancel(id: string) {
    try {
      const res = await mutate('DELETE', `/api/transfers/${encodeURIComponent(id)}`)
      const data = await readJson(res)
      if (!res.ok) { toast.error(String(data.error ?? 'Could not cancel. Try again.')); return }
      toast.success('Offer cancelled. The pages stay in your account.')
      loadOffers()
    } catch {
      toast.error('Could not cancel. Check your connection and try again.')
    }
  }

  const pending = (offers ?? []).filter((o) => o.status === 'pending')
  const title = (p: { title: string | null }) => p.title || 'Untitled page'

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Give {one ? `“${title(pages.find((p) => p.id === initial[0]) ?? { title: null })}”` : 'pages'} to another account</DialogTitle>
          <DialogDescription>
            They get an email with Accept and Decline. Nothing moves until they accept, signed in to aired with that address, within 7 days.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="transfer-email">Their email</Label>
            <Input id="transfer-email" type="email" autoComplete="off" placeholder="sam@client.com" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void send() }} />
          </div>

          {!one && (
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between">
                <Label>Pages <span className="font-normal text-subtle">{count > 0 ? `· ${count} ticked` : ''}</span></Label>
                {count > 0 && <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setPicked(new Set())}>Clear</button>}
              </div>
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
                <Input aria-label="Find pages" placeholder="Find pages" value={query} onChange={(e) => setQuery(e.target.value)} className="h-8 pl-8 text-sm" />
              </div>
              <ul className="max-h-56 overflow-y-auto rounded-lg border border-border" aria-label="Pages to give">
                {shown.map((p) => {
                  const busyElsewhere = onOffer.has(p.id)
                  return (
                    <li key={p.id}>
                      <label className={cn('flex cursor-pointer items-center gap-2.5 border-b border-border px-3 py-2 text-sm last:border-b-0 hover:bg-tint', busyElsewhere && 'cursor-not-allowed opacity-55')}>
                        <input type="checkbox" className="size-4 accent-foreground" checked={picked.has(p.id)} disabled={busyElsewhere} onChange={() => toggle(p.id)} />
                        <span className="min-w-0 flex-1 truncate">{title(p)}</span>
                        <span className="shrink-0 text-xs text-subtle">{busyElsewhere ? 'in an open offer' : p.project ?? ''}</span>
                      </label>
                    </li>
                  )
                })}
                {shown.length === 0 && <li className="px-3 py-3 text-sm text-muted-foreground">No pages match.</li>}
              </ul>
            </div>
          )}

          <ul className="grid gap-1 rounded-lg bg-tint px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
            <li>The {count === 1 ? 'page moves' : 'pages move'} with history, views, recipient links, comments, responses and data, and {count === 1 ? 'leaves' : 'leave'} your account.</li>
            <li>Data sources that use your tokens or sign-ins arrive paused; they reconnect with their own.</li>
            <li>The link stays the same. Old update tokens stop working.</li>
          </ul>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Close</Button>
          <Button onClick={send} disabled={busy || count === 0}><ArrowRightLeftIcon />{busy ? 'Sending…' : count > 1 ? `Send offer for ${count} pages` : 'Send offer'}</Button>
        </DialogFooter>

        {pending.length > 0 && (
          <section aria-label="Open offers" className="grid gap-2 border-t border-border pt-4">
            <p className="text-sm font-medium">Open offers</p>
            <ul className="grid gap-2">
              {pending.map((o) => (
                <li key={o.id} className="flex items-start gap-3 rounded-lg border border-border px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm">To {o.email}</p>
                    <p className="truncate text-xs text-subtle">{o.pages.map(title).join(', ')} · {o.available_at && Date.parse(o.available_at) > Date.now() ? `made outside the website: can be accepted from ${new Date(o.available_at).toLocaleString()}` : `open until ${new Date(o.expires_at).toLocaleDateString()}`}</p>
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => cancel(o.id)} aria-label={`Cancel the offer to ${o.email}`}><XIcon />Cancel</Button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </DialogContent>
    </Dialog>
  )
}
