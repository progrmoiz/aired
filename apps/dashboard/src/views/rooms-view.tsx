// Data rooms (#rooms, #rooms/<id>): a named set of your pages and PDFs behind
// one link and one access rule, and who looked at what. The server decides
// everything (routes/rooms.ts): which pages may go in, the plan's limits,
// and what a visitor can open; this view only shows and edits.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, ExternalLinkIcon, FileTextIcon, FolderLockIcon, LockIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { CopyButton, LoadError, ViewHeader } from '@/components/common'
import { getJson, mutate, readJson, type Page } from '@/lib/api'
import { plural, relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'
import type { PagesState } from '@/App'

type Access = 'public' | 'pin' | 'email' | 'people'
type RoomSummary = { id: string; name: string; url: string; access: Access; allow_download: boolean; items: number; expires_at: string | null; expired: boolean; created_at: string; visits_30d: number }
type RoomList = { rooms: RoomSummary[]; limits: { rooms: number; items: number; people: number }; plan: string; upgrade_url: string | null }
type Item = { id: string; title: string | null; kind: 'pdf' | 'page'; pages: number | null; url: string; own_access?: 'public' | 'pin' | 'people'; room_only?: boolean; exposed?: boolean }
type Room = {
  id: string; name: string; url: string; access: Access; has_pin: boolean; allow_download: boolean; expires_at: string | null; expired: boolean
  items: Item[]; unavailable: string[]; exposed_items?: string[]; people: { emails: string[]; domains: string[] }
}
type Activity = {
  days: number
  totals: { visits: number; people: number; total_seconds: number }
  items: Array<{ id: string; title: string | null; visits: number; seconds: number }>
  people: Array<{ key: string; email: string | null; visits: number; first_at: string; last_at: string; total_seconds: number; items: Array<{ id: string; title: string | null; seconds: number; visits: number }> }>
}

const ACCESS_WORDS: Record<Access, string> = { public: 'Anyone with the link', pin: 'PIN', email: 'Any email, after a code', people: 'Only people you list' }

function duration(s: number): string {
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

async function send(method: string, path: string, body?: unknown): Promise<Record<string, unknown> | null> {
  try {
    const res = await mutate(method, path, body)
    const data = await readJson(res)
    if (!res.ok) {
      toast.error(typeof data.error === 'string' ? data.error : 'Could not save. Try again.', data.code === 'plan_limit' ? { action: { label: 'See Pro', onClick: () => { window.location.hash = 'billing' } } } : undefined)
      return null
    }
    return data
  } catch {
    toast.error('Could not save. Check your connection and try again.')
    return null
  }
}

export function RoomsView({ sub, pages }: { sub: string; pages: PagesState }) {
  return sub ? <RoomDetail id={sub} pages={pages} /> : <RoomsList pages={pages} />
}

function RoomsList({ pages }: { pages: PagesState }) {
  const [list, setList] = useState<RoomList | null>(null)
  const [failed, setFailed] = useState(false)
  const [creating, setCreating] = useState(false)
  const load = useCallback(() => {
    setFailed(false)
    getJson<RoomList>('/api/rooms').then(setList).catch(() => setFailed(true))
  }, [])
  useEffect(load, [load])
  const atLimit = list !== null && list.rooms.length >= list.limits.rooms

  return (
    <div className="grid gap-6">
      <ViewHeader
        title="Data rooms"
        description="Put pages and PDFs behind one link with one rule: a PIN, a list of people, or any email confirmed by a code. You see who opened what, and for how long."
        action={<Button onClick={() => setCreating(true)} disabled={list === null}><PlusIcon />New room</Button>}
      />
      {failed && <LoadError what="your rooms" onRetry={load} />}
      {list === null && !failed && <Skeleton className="h-40 rounded-xl" />}
      {list !== null && list.rooms.length === 0 && (
        <Card className="items-center gap-3 px-6 py-12 text-center">
          <FolderLockIcon className="size-8 text-muted-foreground" />
          <p className="text-base font-medium">No rooms yet</p>
          <p className="max-w-[34em] text-sm text-muted-foreground">A room is one link for a deal, a client or a board meeting. Add your decks, PDFs and pages, choose who can get in, and see each person’s visits.</p>
          <Button onClick={() => setCreating(true)}><PlusIcon />Make a room</Button>
        </Card>
      )}
      {list !== null && list.rooms.length > 0 && (
        <ul className="grid gap-3">
          {list.rooms.map((r) => (
            <li key={r.id}>
              <Card className="flex-row flex-wrap items-center gap-3 px-5 py-4">
                <a href={`#rooms/${r.id}`} className="min-w-0 flex-1">
                  <span className="block truncate text-base font-medium hover:underline">{r.name}</span>
                  <span className="block text-xs text-subtle">{ACCESS_WORDS[r.access]} · {plural(r.items, 'item')} · {plural(r.visits_30d, 'visit')} in 30 days{r.expired ? ' · expired' : ''}</span>
                </a>
                <CopyButton text={r.url} label="Copy link" />
                <Button variant="ghost" size="sm" render={<a href={`#rooms/${r.id}`} />}>Open</Button>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {list !== null && list.upgrade_url && (
        <p className="text-xs text-subtle">Free keeps {plural(list.limits.rooms, 'room')} of {list.limits.items} items. Pro keeps 100 rooms of 200 items each. <a href="#billing" className="font-medium text-foreground underline underline-offset-4">See Pro</a></p>
      )}
      <CreateRoom open={creating} onOpenChange={setCreating} pages={pages} atLimit={atLimit} limits={list?.limits ?? null} />
    </div>
  )
}

/** The access fields of a form, as the API takes them. */
function accessBody(access: Access, pin: string, people: string): Record<string, unknown> | string {
  if (access === 'pin') {
    if (pin.length < 4) return 'The PIN needs at least 4 characters.'
    return { access, pin }
  }
  if (access === 'people') {
    const parts = people.split(/[\s,;]+/).map((p) => p.trim()).filter(Boolean)
    if (parts.length === 0) return 'Add at least one email or @domain.'
    return { access, emails: parts.filter((p) => !p.startsWith('@')), domains: parts.filter((p) => p.startsWith('@')) }
  }
  return { access }
}

function AccessFields({ access, setAccess, pin, setPin, people, setPeople, hasPin }: {
  access: Access; setAccess: (a: Access) => void; pin: string; setPin: (s: string) => void; people: string; setPeople: (s: string) => void; hasPin?: boolean
}) {
  return (
    <div className="grid gap-2">
      <span className="text-sm font-medium" id="room-access">Who can get in</span>
      <ToggleGroup aria-labelledby="room-access" variant="segment" spacing={1} value={[access]} onValueChange={(v) => v[0] && setAccess(v[0] as Access)} className="w-full flex-wrap rounded-xl bg-tint p-1">
        <ToggleGroupItem value="public">Link</ToggleGroupItem>
        <ToggleGroupItem value="pin">PIN</ToggleGroupItem>
        <ToggleGroupItem value="email">Any email</ToggleGroupItem>
        <ToggleGroupItem value="people">Listed people</ToggleGroupItem>
      </ToggleGroup>
      <p className="text-xs text-subtle">
        {access === 'public' && 'Anyone with the link. You see visits, not names.'}
        {access === 'pin' && 'People type the PIN once. Send it separately from the link.'}
        {access === 'email' && 'Anyone can get in after confirming their email with a code, so you see who each visitor is.'}
        {access === 'people' && 'Only these emails and domains, after a code sent to them.'}
      </p>
      {access === 'pin' && <Input value={pin} onChange={(e) => setPin(e.target.value)} placeholder={hasPin ? 'Keep the current PIN' : 'PIN'} autoComplete="off" maxLength={64} className="max-w-56" aria-label="PIN" />}
      {access === 'people' && <Input value={people} onChange={(e) => setPeople(e.target.value)} placeholder="sarah@acme.com, @acme.com" aria-label="Emails and domains" />}
    </div>
  )
}

function PagePicker({ pages, chosen, setChosen, max }: { pages: PagesState; chosen: string[]; setChosen: (ids: string[]) => void; max: number }) {
  const [q, setQ] = useState('')
  const all = pages.status === 'ready' ? pages.pages : []
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return all.filter((p) => !needle || (p.title ?? '').toLowerCase().includes(needle) || p.id.toLowerCase().includes(needle)).slice(0, 100)
  }, [all, q])
  return (
    <div className="grid gap-2">
      <div className="flex items-baseline justify-between"><span className="text-sm font-medium">Pages and PDFs</span><span className="text-xs text-subtle">{chosen.length} of up to {max}</span></div>
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search your pages" aria-label="Search your pages" />
      <ul className="max-h-56 overflow-y-auto rounded-xl border border-hairline">
        {pages.status !== 'ready' && <li className="px-3 py-2 text-xs text-subtle">Loading your pages…</li>}
        {shown.map((p: Page) => {
          const on = chosen.includes(p.id)
          return (
            <li key={p.id} className="border-b border-hairline last:border-0">
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2">
                <input type="checkbox" className="size-4 accent-foreground" checked={on} disabled={!on && chosen.length >= max}
                  onChange={() => setChosen(on ? chosen.filter((x) => x !== p.id) : [...chosen, p.id])} />
                <span className="min-w-0 flex-1 truncate text-sm">{p.title || 'Untitled'}</span>
                <span className="font-mono text-[11px] text-subtle">{p.id}</span>
              </label>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function CreateRoom({ open, onOpenChange, pages, atLimit, limits }: { open: boolean; onOpenChange: (o: boolean) => void; pages: PagesState; atLimit: boolean; limits: RoomList['limits'] | null }) {
  const [name, setName] = useState('')
  const [access, setAccess] = useState<Access>('email')
  const [pin, setPin] = useState('')
  const [people, setPeople] = useState('')
  const [download, setDownload] = useState(false)
  const [items, setItems] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { if (open) { setName(''); setAccess('email'); setPin(''); setPeople(''); setDownload(false); setItems([]); setError('') } }, [open])

  const create = async () => {
    if (!name.trim()) { setError('Give the room a name.'); return }
    const a = accessBody(access, pin, people)
    if (typeof a === 'string') { setError(a); return }
    setBusy(true); setError('')
    const res = await mutate('POST', '/api/rooms', { name, ...a, allow_download: download, items })
    const data = await readJson(res)
    setBusy(false)
    if (!res.ok) { setError(typeof data.error === 'string' ? data.error : `Could not make the room (error ${res.status}).`); return }
    onOpenChange(false)
    toast.success('Room ready. Copy its link to send it.')
    window.location.hash = `rooms/${String(data.id)}`
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <DialogContent className="gap-5 rounded-2xl p-6 shadow-pop sm:max-w-[600px]">
        <DialogHeader>
          <DialogTitle className="text-lg font-medium tracking-tight">New data room</DialogTitle>
          <DialogDescription>One link for a deal, a client or a board meeting.</DialogDescription>
        </DialogHeader>
        {atLimit ? (
          <p className="text-sm text-muted-foreground">You have {plural(limits?.rooms ?? 1, 'room')}, the most your plan keeps. <a href="#billing" onClick={() => onOpenChange(false)} className="font-medium text-foreground underline underline-offset-4">Pro keeps 100 rooms of 200 items.</a></p>
        ) : <>
          <div className="grid gap-1.5">
            <Label htmlFor="room-name">Name</Label>
            <Input id="room-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Acme – Series A" autoFocus />
          </div>
          <AccessFields access={access} setAccess={setAccess} pin={pin} setPin={setPin} people={people} setPeople={setPeople} />
          <PagePicker pages={pages} chosen={items} setChosen={setItems} max={limits?.items ?? 3} />
          <label className="flex cursor-pointer items-center gap-3 text-sm">
            <input type="checkbox" className="size-4 accent-foreground" checked={download} onChange={(e) => setDownload(e.target.checked)} />
            Allow downloads <span className="text-xs text-subtle">(only where the page itself allows them)</span>
          </label>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        </>}
        <DialogFooter className="-mx-6 -mb-6 rounded-b-2xl border-t border-hairline bg-tint px-6 py-4">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          {!atLimit && <Button onClick={create} disabled={busy} aria-busy={busy || undefined}>{busy ? 'Making…' : 'Make room'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RoomDetail({ id, pages }: { id: string; pages: PagesState }) {
  const [room, setRoom] = useState<Room | null>(null)
  const [failed, setFailed] = useState<false | 'missing' | 'error'>(false)
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState(false)
  const [limits, setLimits] = useState<RoomList['limits'] | null>(null)
  const base = `/api/rooms/${encodeURIComponent(id)}`
  const load = useCallback(() => {
    setFailed(false)
    getJson<Room>(base).then(setRoom).catch((e: { status?: number }) => setFailed(e.status === 404 ? 'missing' : 'error'))
    getJson<RoomList>('/api/rooms').then((l) => setLimits(l.limits)).catch(() => {})
  }, [base])
  useEffect(load, [load])

  if (failed === 'missing') return <div className="grid gap-4"><ViewHeader title="Room not found" description="It may have been deleted." /><a href="#rooms" className="text-sm underline">All rooms</a></div>
  if (failed === 'error') return <LoadError what="this room" onRetry={load} />
  if (room === null) return <Skeleton className="h-64 rounded-xl" />

  const ids = room.items.map((i) => i.id)
  const save = async (body: Record<string, unknown>, done: string) => {
    const r = await send('PATCH', base, body)
    if (r) { setRoom(r as unknown as Room); toast.success(done) }
    return r !== null
  }
  const move = (i: number, d: -1 | 1) => {
    const next = [...ids]
    const j = i + d
    if (j < 0 || j >= next.length) return
    ;[next[i], next[j]] = [next[j]!, next[i]!]
    void save({ items: next }, 'Order saved')
  }
  const remove = (pageId: string) => void save({ items: ids.filter((x) => x !== pageId) }, 'Taken out of the room. If it was locked to rooms, its own link still stays closed.')
  const lock = async (pageId: string, on: boolean) => {
    const r = await send('PATCH', `${base}/items/${encodeURIComponent(pageId)}`, { room_only: on })
    if (r) { setRoom(r as unknown as Room); toast.success(on ? 'Locked: it opens only through your rooms' : 'Its own link opens it again, by its own rule') }
  }
  const exposed = room.exposed_items ?? []
  const del = async () => {
    if (!window.confirm(`Delete “${room.name}”? Its link stops working and its activity goes. The pages in it stay.`)) return
    if (await send('DELETE', base)) { toast.success('Room deleted'); window.location.hash = 'rooms' }
  }

  return (
    <div className="grid gap-6">
      <a href="#rooms" className="text-sm text-muted-foreground hover:text-foreground">← All rooms</a>
      <ViewHeader title={room.name} description={<>{ACCESS_WORDS[room.access]} · downloads {room.allow_download ? 'on' : 'off'}{room.expires_at ? ` · ${room.expired ? 'closed' : 'closes'} ${relativeAge(room.expires_at)}` : ''}</>}
        action={<div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => setEditing(true)}><LockIcon />Access</Button><Button variant="ghost" className="text-muted-foreground" onClick={() => void del()}><Trash2Icon />Delete</Button></div>} />

      <Card className="flex-row flex-wrap items-center gap-2 px-4 py-3">
        <code className="min-w-0 flex-1 truncate font-mono text-[13px]">{room.url}</code>
        <CopyButton text={room.url} label="Copy link" />
        <Button variant="ghost" size="sm" render={<a href={room.url} target="_blank" rel="noopener" />}><ExternalLinkIcon />Open</Button>
      </Card>

      <Card className="gap-0 py-0">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
          <div><p className="text-sm font-medium">In this room</p><p className="text-xs text-subtle">Visitors see them in this order. A page keeps its own PIN or list inside the room.</p></div>
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}><PlusIcon />Add pages</Button>
        </div>
        {room.items.length === 0 ? <p className="border-t border-border px-5 py-4 text-sm text-muted-foreground">Nothing here yet. Add pages and PDFs from your account.</p> : (
          <ol className="border-t border-border">
            {room.items.map((item, i) => (
              <li key={item.id} className="flex items-center gap-3 border-b border-border px-5 py-2.5 last:border-0">
                <span className="w-5 text-right text-xs tabular-nums text-subtle">{i + 1}</span>
                <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                <a href={`#page/${item.id}`} className="min-w-0 flex-1 truncate text-sm hover:underline">{item.title || 'Untitled'}</a>
                {item.kind === 'pdf' && <span className="rounded border border-border px-1.5 text-[11px] text-muted-foreground">PDF{item.pages ? ` · ${item.pages} pages` : ''}</span>}
                {item.exposed && <span className="rounded bg-[color-mix(in_srgb,var(--destructive)_12%,transparent)] px-1.5 text-[11px] text-destructive" title="Anyone with this page's own link can open it without the room's rule">Own link is open</span>}
                <Button size="xs" variant="ghost" aria-pressed={item.room_only === true} title={item.room_only ? 'Opens only through your rooms. Click to let its own link work again.' : 'Click so it opens only through your rooms'}
                  onClick={() => void lock(item.id, !item.room_only)}>
                  <LockIcon className={item.room_only ? 'text-foreground' : 'text-muted-foreground'} />{item.room_only ? 'Room only' : 'Lock'}
                </Button>
                <Button size="xs" variant="ghost" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUpIcon /></Button>
                <Button size="xs" variant="ghost" aria-label="Move down" disabled={i === room.items.length - 1} onClick={() => move(i, 1)}><ArrowDownIcon /></Button>
                <Button size="xs" variant="ghost" aria-label="Take out of the room" onClick={() => remove(item.id)}><XIcon /></Button>
              </li>
            ))}
          </ol>
        )}
        {exposed.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-2.5 text-xs">
            <span className="text-destructive">{plural(exposed.length, 'item')} can be opened at {exposed.length === 1 ? 'its' : 'their'} own link without the room’s {room.access === 'pin' ? 'PIN' : 'email check'}.</span>
            <Button size="xs" variant="outline" onClick={() => void save({ room_only: true }, 'Every item now opens only through your rooms')}>Lock all to rooms</Button>
          </div>
        )}
        {room.unavailable.length > 0 && <p className="border-t border-border px-5 py-2 text-xs text-subtle">{plural(room.unavailable.length, 'page')} in the list {room.unavailable.length === 1 ? 'is' : 'are'} no longer live in your account, so visitors don’t see {room.unavailable.length === 1 ? 'it' : 'them'}.</p>}
      </Card>

      <ActivityCard id={id} />

      <AddPages open={adding} onOpenChange={setAdding} pages={pages} current={ids} max={limits?.items ?? 3} onSave={(next) => save({ items: next }, 'Room updated')} />
      <EditAccess open={editing} onOpenChange={setEditing} room={room} onSave={save} />
    </div>
  )
}

function AddPages({ open, onOpenChange, pages, current, max, onSave }: { open: boolean; onOpenChange: (o: boolean) => void; pages: PagesState; current: string[]; max: number; onSave: (ids: string[]) => Promise<boolean> }) {
  const [chosen, setChosen] = useState<string[]>(current)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) setChosen(current) }, [open, current])
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <DialogContent className="gap-5 rounded-2xl p-6 shadow-pop sm:max-w-[560px]">
        <DialogHeader><DialogTitle className="text-lg font-medium tracking-tight">Pages in this room</DialogTitle><DialogDescription>New ones go at the end.</DialogDescription></DialogHeader>
        <PagePicker pages={pages} chosen={chosen} setChosen={setChosen} max={max} />
        <DialogFooter className="-mx-6 -mb-6 rounded-b-2xl border-t border-hairline bg-tint px-6 py-4">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          <Button disabled={busy} onClick={async () => { setBusy(true); const ok = await onSave(chosen); setBusy(false); if (ok) onOpenChange(false) }}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditAccess({ open, onOpenChange, room, onSave }: { open: boolean; onOpenChange: (o: boolean) => void; room: Room; onSave: (body: Record<string, unknown>, done: string) => Promise<boolean> }) {
  const [name, setName] = useState(room.name)
  const [access, setAccess] = useState<Access>(room.access)
  const [pin, setPin] = useState('')
  const [people, setPeople] = useState('')
  const [download, setDownload] = useState(room.allow_download)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return
    setName(room.name); setAccess(room.access); setPin(''); setDownload(room.allow_download); setError('')
    setPeople([...room.people.emails, ...room.people.domains.map((d) => (d.startsWith('@') ? d : '@' + d))].join(', '))
  }, [open, room])
  const saveAll = async () => {
    const body: Record<string, unknown> = { allow_download: download }
    if (name.trim() && name !== room.name) body.name = name
    if (access === 'pin' && pin === '' && room.has_pin && room.access === 'pin') {
      // Keep the current PIN.
    } else if (access !== room.access || access === 'pin' || access === 'people') {
      const a = accessBody(access, pin, people)
      if (typeof a === 'string') { setError(a); return }
      Object.assign(body, a)
    }
    setBusy(true); setError('')
    const ok = await onSave(body, 'Saved. Anyone signed in to the room under the old rule has to get in again.')
    setBusy(false)
    if (ok) onOpenChange(false)
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!busy) onOpenChange(o) }}>
      <DialogContent className="gap-5 rounded-2xl p-6 shadow-pop sm:max-w-[560px]">
        <DialogHeader><DialogTitle className="text-lg font-medium tracking-tight">Room settings</DialogTitle><DialogDescription>Changing who can get in signs everyone out of the room.</DialogDescription></DialogHeader>
        <div className="grid gap-1.5"><Label htmlFor="room-rename">Name</Label><Input id="room-rename" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></div>
        <AccessFields access={access} setAccess={setAccess} pin={pin} setPin={setPin} people={people} setPeople={setPeople} hasPin={room.has_pin && room.access === 'pin'} />
        <label className="flex cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" className="size-4 accent-foreground" checked={download} onChange={(e) => setDownload(e.target.checked)} />
          Allow downloads <span className="text-xs text-subtle">(only where the page itself allows them)</span>
        </label>
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <DialogFooter className="-mx-6 -mb-6 rounded-b-2xl border-t border-hairline bg-tint px-6 py-4">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          <Button onClick={saveAll} disabled={busy}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Who looked at what: a row per person (or anonymous visit), opened to their time on each item. */
function ActivityCard({ id }: { id: string }) {
  const [days, setDays] = useState<7 | 30 | 90>(30)
  const [data, setData] = useState<Activity | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => {
    setData(null); setFailed(false)
    getJson<Activity>(`/api/rooms/${encodeURIComponent(id)}/activity?days=${days}`).then(setData).catch(() => setFailed(true))
  }, [id, days])
  const most = data ? Math.max(1, ...data.items.map((i) => i.seconds)) : 1
  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
        <div><p className="text-sm font-medium">Activity</p><p className="text-xs text-subtle">Time each item was on screen, per person. Your own visits don’t count.</p></div>
        <ToggleGroup aria-label="Period" variant="segment" spacing={1} value={[String(days)]} onValueChange={(v) => v[0] && setDays(Number(v[0]) as 7 | 30 | 90)} className="rounded-xl bg-tint p-1">
          <ToggleGroupItem value="7">7 days</ToggleGroupItem><ToggleGroupItem value="30">30 days</ToggleGroupItem><ToggleGroupItem value="90">90 days</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {failed && <p className="border-t border-border px-5 py-4 text-sm text-muted-foreground">Could not load the activity.</p>}
      {!failed && data === null && <div className="border-t border-border px-5 py-4"><Skeleton className="h-20" /></div>}
      {data !== null && <>
        <dl className="grid grid-cols-3 gap-2 border-t border-border px-5 py-3 text-sm">
          <div><dt className="text-xs text-subtle">Visits</dt><dd className="font-medium tabular-nums">{data.totals.visits}</dd></div>
          <div><dt className="text-xs text-subtle">Named people</dt><dd className="font-medium tabular-nums">{data.totals.people}</dd></div>
          <div><dt className="text-xs text-subtle">Time in all</dt><dd className="font-medium tabular-nums">{duration(data.totals.total_seconds)}</dd></div>
        </dl>
        {data.items.length > 0 && (
          <ul className="grid gap-1.5 border-t border-border px-5 py-3">
            {data.items.map((i) => (
              <li key={i.id} className="grid grid-cols-[minmax(0,1fr)_7rem_4.5rem] items-center gap-3 text-xs">
                <span className="truncate">{i.title || 'Untitled'}</span>
                <span className="h-2 overflow-hidden rounded-full bg-tint"><span className="block h-full rounded-full bg-mark" style={{ width: `${Math.round((i.seconds / most) * 100)}%` }} /></span>
                <span className="text-right tabular-nums text-muted-foreground">{duration(i.seconds)} · {i.visits}</span>
              </li>
            ))}
          </ul>
        )}
        {data.people.length === 0 ? <p className="border-t border-border px-5 py-4 text-sm text-muted-foreground">Nobody has opened it yet.</p> : (
          <div className="overflow-x-auto border-t border-border">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-subtle"><th className="px-5 py-2 font-normal">Person</th><th className="px-3 py-2 font-normal">Visits</th><th className="px-3 py-2 font-normal">Time</th><th className="px-3 py-2 font-normal">Items seen</th><th className="px-5 py-2 font-normal">Last</th></tr></thead>
              <tbody>
                {data.people.map((p) => (
                  <PersonRows key={p.key} p={p} open={open === p.key} toggle={() => setOpen(open === p.key ? null : p.key)} items={data.items.length} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </>}
    </Card>
  )
}

function PersonRows({ p, open, toggle, items }: { p: Activity['people'][number]; open: boolean; toggle: () => void; items: number }) {
  return (
    <>
      <tr className="border-t border-border">
        <td className="px-5 py-2">
          <button type="button" onClick={toggle} aria-expanded={open} className="flex items-center gap-1.5 text-left">
            <ChevronDownIcon className={cn('size-3.5 text-muted-foreground transition-transform', !open && '-rotate-90')} />
            <span className={cn('truncate', p.email === null && 'text-muted-foreground')}>{p.email ?? 'Anonymous visit'}</span>
          </button>
        </td>
        <td className="px-3 py-2 tabular-nums">{p.visits}</td>
        <td className="px-3 py-2 tabular-nums">{duration(p.total_seconds)}</td>
        <td className="px-3 py-2 tabular-nums">{p.items.length} of {items}</td>
        <td className="px-5 py-2 text-muted-foreground">{relativeAge(p.last_at)}</td>
      </tr>
      {open && p.items.map((i) => (
        <tr key={i.id} className="bg-tint/50 text-xs">
          <td className="py-1.5 pr-3 pl-11 text-muted-foreground" colSpan={2}>{i.title || 'Untitled'}</td>
          <td className="px-3 py-1.5 tabular-nums">{duration(i.seconds)}</td>
          <td className="px-3 py-1.5 text-subtle" colSpan={2}>{plural(i.visits, 'visit')}</td>
        </tr>
      ))}
    </>
  )
}
