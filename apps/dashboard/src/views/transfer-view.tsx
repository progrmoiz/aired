// #transfer: an ownership transfer offer made to you. The email's buttons
// open /transfer#<code>, which keeps the code in this tab's sessionStorage
// (so it survives signing in) and comes here. Nothing happens until you
// press Accept or Decline: a mail scanner following the link changes nothing.
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeftIcon, CheckIcon, InboxIcon, TriangleAlertIcon } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { isNavigableUrl, mutate, readJson } from '@/lib/api'
import { sizeWords } from '@/lib/format'

const KEY = 'aired.transfer'
const CODE = /^tr_[A-Za-z0-9_-]{43}$/

type Stored = { code: string; intent: 'accept' | 'decline' | null; at: number }
type View = {
  transfer: { id: string; status: string; email: string; expires_at: string; from: { name: string | null; email: string | null }; available_at?: string }
  warning?: string
  pages: Array<{ id: string; title: string | null; size: number; available: boolean; fits: boolean }>
  plan: { name: string; max_bytes: number }
  blocked?: { message: string; upgrade_url?: string }
}
type Accepted = { pages: Array<{ id: string; title: string | null; moved: boolean; url: string }>; reconnect: Array<{ page: string; source: string; name: string; kind: string }>; notes?: string[] }

/** The offer code this tab holds: from the hash (#transfer/<code>) or from /transfer's hand-off. */
export function storedTransfer(): Stored | null {
  const fromHash = decodeURIComponent(window.location.hash.replace(/^#transfer\/?/, ''))
  if (CODE.test(fromHash)) {
    const s: Stored = { code: fromHash, intent: null, at: Date.now() }
    try { sessionStorage.setItem(KEY, JSON.stringify(s)) } catch { /* private mode */ }
    // Out of the address bar and history.
    try { window.history.replaceState(null, '', window.location.pathname + '#transfer') } catch { /* ignore */ }
    return s
  }
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return null
    const s = JSON.parse(raw) as Stored
    // A day is plenty to finish signing in.
    return CODE.test(s.code) && Date.now() - s.at < 86_400_000 ? s : null
  } catch {
    return null
  }
}

const forget = () => { try { sessionStorage.removeItem(KEY) } catch { /* ignore */ } }

export function TransferView({ onAccepted }: { onAccepted: () => void }) {
  const [stored] = useState(storedTransfer)
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState<{ message: string; status: number } | null>(null)
  const [busy, setBusy] = useState<'accept' | 'decline' | null>(null)
  const [done, setDone] = useState<{ kind: 'accepted'; data: Accepted } | { kind: 'declined' } | null>(null)
  const [blocked, setBlocked] = useState<{ message: string; url: string | null } | null>(null)

  useEffect(() => {
    if (stored === null) return
    mutate('POST', '/api/transfers/view', { code: stored.code })
      .then(async (res) => {
        const data = await readJson(res)
        if (!res.ok) { setError({ message: String(data.error ?? 'Could not open this offer.'), status: res.status }); return }
        setView(data as unknown as View)
      })
      .catch(() => setError({ message: 'Could not reach aired. Check your connection and try again.', status: 0 }))
  }, [stored])

  async function act(kind: 'accept' | 'decline') {
    if (stored === null) return
    setBusy(kind); setBlocked(null)
    try {
      const res = await mutate('POST', `/api/transfers/${kind}`, { code: stored.code })
      const data = await readJson(res)
      if (res.status === 402) { setBlocked({ message: String(data.error ?? 'Your plan can’t hold these pages.'), url: isNavigableUrl(data.upgrade_url) ? data.upgrade_url : null }); return }
      if (!res.ok) { toast.error(String(data.error ?? `Could not ${kind} (error ${res.status}).`)); return }
      forget()
      if (kind === 'accept') { setDone({ kind: 'accepted', data: data as unknown as Accepted }); onAccepted() }
      else setDone({ kind: 'declined' })
    } catch {
      toast.error('Could not reach aired. Check your connection and try again.')
    } finally {
      setBusy(null)
    }
  }

  const back = <a href="#pages" className="inline-flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><ArrowLeftIcon className="size-4" />Your pages</a>
  const heading = (text: string) => <h1 tabIndex={-1} className="text-[26px] font-medium tracking-tight outline-none">{text}</h1>

  if (stored === null) {
    return (
      <div className="grid max-w-xl gap-5">
        {back}{heading('Page transfer')}
        <Card className="px-5 py-4 text-sm text-muted-foreground">Open the link in the transfer email again. If you were asked to sign in first, the link works now.</Card>
      </div>
    )
  }

  if (done?.kind === 'declined') {
    return <div className="grid max-w-xl gap-5">{back}{heading('Declined')}<Card className="px-5 py-4 text-sm text-muted-foreground">The pages stay with the sender. They’ve been told.</Card></div>
  }

  if (done?.kind === 'accepted') {
    const moved = done.data.pages.filter((p) => p.moved)
    return (
      <div className="grid max-w-xl gap-5">
        {back}{heading(moved.length === 1 ? 'The page is yours' : `${moved.length} pages are yours`)}
        <Card className="gap-0 py-0">
          <ul>
            {moved.map((p) => (
              <li key={p.id} className="flex items-center gap-3 border-b border-border px-5 py-3 last:border-b-0">
                <CheckIcon className="size-4 text-ok" />
                <span className="min-w-0 flex-1 truncate text-sm">{p.title || 'Untitled page'}</span>
                <a href={`#page/${p.id}`} className="text-sm text-muted-foreground hover:text-foreground">Settings</a>
              </li>
            ))}
          </ul>
        </Card>
        {done.data.reconnect.length > 0 && (
          <Card className="gap-2 px-5 py-4">
            <p className="flex items-center gap-2 text-sm font-medium"><TriangleAlertIcon className="size-4 text-warn" />Reconnect {done.data.reconnect.length === 1 ? 'a data source' : `${done.data.reconnect.length} data sources`}</p>
            <p className="text-xs text-subtle">They used the previous owner’s token or sign-in, which didn’t move. They’re paused until you connect your own.</p>
            <ul className="grid gap-1 text-sm">
              {done.data.reconnect.map((s) => <li key={s.source}><a className="underline-offset-4 hover:underline" href={`#sources/${s.page}`}>{s.name}</a> <span className="text-subtle">({s.kind})</span></li>)}
            </ul>
          </Card>
        )}
        <p className="text-xs text-subtle">The links stay the same. Old update tokens no longer work: update these pages signed in.</p>
        <p className="flex items-start gap-2 text-xs text-muted-foreground"><TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warn" />These pages were written by the sender. Their code runs for everyone who opens them and can send what they collect anywhere: check them before you share them.</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="grid max-w-xl gap-5">
        {back}{heading(error.status === 403 ? 'Sign in with the right address' : 'This offer can’t be opened')}
        <Card className="flex-row items-start gap-3 px-5 py-4">
          <InboxIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{error.message}</p>
        </Card>
        {error.status === 403 && <a className={buttonVariants({ variant: 'outline', className: 'w-fit' })} href="/auth/login?return=/dashboard">Sign in with another account</a>}
      </div>
    )
  }

  if (view === null) {
    return <div className="grid max-w-xl gap-5" aria-busy="true">{back}<Skeleton className="h-9 w-72" /><Skeleton className="h-48 rounded-xl" /></div>
  }

  const from = view.transfer.from.name ? `${view.transfer.from.name}${view.transfer.from.email ? ` (${view.transfer.from.email})` : ''}` : view.transfer.from.email ?? 'An aired user'
  const open = view.transfer.status === 'pending'
  const available = view.pages.filter((p) => p.available)
  const held = view.transfer.available_at !== undefined && Date.parse(view.transfer.available_at) > Date.now()
  const planBlock = blocked ?? (view.blocked ? { message: view.blocked.message, url: view.blocked.upgrade_url && isNavigableUrl(view.blocked.upgrade_url) ? view.blocked.upgrade_url : null } : null)

  return (
    <div className="grid max-w-xl gap-5">
      {back}
      {heading(available.length === 1 ? 'Someone wants to give you a page' : `Someone wants to give you ${available.length} pages`)}
      <p className="-mt-2 text-sm text-muted-foreground">From <span className="text-foreground">{from}</span>{open ? `, open until ${new Date(view.transfer.expires_at).toLocaleDateString()}` : ''}.</p>
      <Card className="gap-0 py-0">
        <ul>
          {view.pages.map((p) => (
            <li key={p.id} className="flex items-center gap-3 border-b border-border px-5 py-3 last:border-b-0">
              <span className="min-w-0 flex-1 truncate text-sm">{p.title || 'Untitled page'}</span>
              <span className="shrink-0 text-xs text-subtle">{!p.available ? 'no longer available' : !p.fits ? `${sizeWords(p.size)}, too big for your plan` : sizeWords(p.size)}</span>
            </li>
          ))}
        </ul>
      </Card>
      <ul className="grid gap-1 rounded-lg bg-tint px-4 py-3 text-xs leading-relaxed text-muted-foreground">
        <li>{available.length === 1 ? 'The page comes with its' : 'The pages come with their'} history, views, recipient links, comments, responses and data, on the same {available.length === 1 ? 'link' : 'links'}.</li>
        <li>Data sources that used the sender’s accounts arrive paused for you to reconnect.</li>
        <li>{available.length === 1 ? 'It leaves' : 'They leave'} the sender’s account.</li>
        <li className="text-foreground">{view.warning ?? 'These pages were written by the sender. Their code can send what they collect anywhere: check them before you share them.'}</li>
      </ul>
      {held && <Card className="px-5 py-4 text-sm text-muted-foreground">This offer was made outside the aired website, so its owner has 24 hours to cancel it. You can accept it from <span className="text-foreground">{new Date(view.transfer.available_at!).toLocaleString()}</span>.</Card>}
      {planBlock && (
        <Card className="gap-2 px-5 py-4">
          <p className="text-sm">{planBlock.message}</p>
          {planBlock.url && <a href={planBlock.url} className={buttonVariants({ size: 'sm', className: 'w-fit' })}>See Pro</a>}
        </Card>
      )}
      {open ? (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => act('accept')} disabled={busy !== null || available.length === 0 || held} variant={stored.intent === 'decline' ? 'outline' : 'default'}>{busy === 'accept' ? 'Accepting…' : 'Accept'}</Button>
          <Button onClick={() => act('decline')} disabled={busy !== null} variant={stored.intent === 'decline' ? 'default' : 'outline'}>{busy === 'decline' ? 'Declining…' : 'Decline'}</Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">This offer is {view.transfer.status}.</p>
      )}
    </div>
  )
}
