// The library features of the Pages view: pin, duplicate, move to a project,
// download the source (from each page's ⋯ menu), project rename and delete
// (from the project chips), the Type and Date filters, and the "Shared with
// you" tab. The server side is apps/worker/src/routes/library.ts.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  CheckIcon, ChevronDownIcon, CopyPlusIcon, EllipsisIcon, FileCodeIcon, FolderIcon, FolderInputIcon, FolderMinusIcon, FolderPlusIcon,
  PencilIcon, PinIcon, PinOffIcon, Trash2Icon, UsersIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { LoadError } from '@/components/common'
import { CopyLinkAction } from '@/components/icon-action'
import { PageCover } from '@/components/page-cover'
import { PageTile } from '@/components/page-tile'
import { type Page, type SharedPage, failure, getJson, loadShared, mutate, ownerName } from '@/lib/api'
import { formatDate, plural, relativeAge, type Kind } from '@/lib/format'
import { cn } from '@/lib/utils'

/* ─── Filters and sorts ─── */

export type TypeFilter = 'any' | 'page' | 'deck' | 'doc' | 'form'
export const TYPES: { key: TypeFilter; label: string; test: (p: Page) => boolean }[] = [
  { key: 'any', label: 'Any type', test: () => true },
  { key: 'page', label: 'Page', test: (p) => (p.kind ?? 'page') === 'page' },
  { key: 'deck', label: 'Deck', test: (p) => p.kind === 'deck' },
  { key: 'doc', label: 'Doc (Markdown)', test: (p) => p.kind === 'doc' },
  { key: 'form', label: 'Has form', test: (p) => p.hasForm === true || (p.responses ?? 0) > 0 },
]

export type DateFilter = 'any' | 'today' | 'week' | 'month'
const DAY = 86400e3
const updatedMs = (p: Page) => new Date(p.updatedAt || p.createdAt).getTime() || 0
function startOfToday() { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime() }
export const DATES: { key: DateFilter; label: string; test: (p: Page) => boolean }[] = [
  { key: 'any', label: 'Any time', test: () => true },
  { key: 'today', label: 'Today', test: (p) => updatedMs(p) >= startOfToday() },
  { key: 'week', label: 'Past 7 days', test: (p) => updatedMs(p) >= Date.now() - 7 * DAY },
  { key: 'month', label: 'Past 30 days', test: (p) => updatedMs(p) >= Date.now() - 30 * DAY },
]

export const byName = (a: Page, b: Page) => (a.title || 'Untitled page').localeCompare(b.title || 'Untitled page', undefined, { sensitivity: 'base', numeric: true })
export const byUpdated = (a: Page, b: Page) => updatedMs(b) - updatedMs(a)

/** A pill that opens a one-choice menu: Type, Date. Shows the choice when it isn't the default. */
export function FilterMenu<K extends string>({ label, value, options, onChange }: {
  label: string; value: K; options: { key: K; label: string }[]; onChange: (k: K) => void
}) {
  const cur = options.find((o) => o.key === value) ?? options[0]
  const active = value !== options[0].key
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button variant="outline" shape="pill" size="lg" className={cn('shrink-0 border-hairline-strong', active && 'border-foreground/40 bg-tint')} aria-label={`${label}: ${cur.label}`} />}>
        {active ? cur.label : label}<ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48 rounded-xl p-1.5 shadow-pop">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as K)}>
          {options.map((o) => <DropdownMenuRadioItem key={o.key} value={o.key} className="rounded-lg px-2 py-1.5">{o.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* ─── Actions, shared by every page menu ─── */

type Library = {
  projects: string[]
  togglePin: (p: Page) => void
  duplicate: (p: Page) => void
  move: (p: Page, project: string | null) => void
  newProjectFor: (p: Page) => void
  download: (p: Page) => void
}

const LibraryContext = createContext<Library | null>(null)
export const useLibrary = () => useContext(LibraryContext)

function slug(s: string) {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page'
}

/** Save text as a file. The dashboard isn't sandboxed, so an ordinary download link works. */
function saveFile(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function LibraryProvider({ projects, reload, patchPage, children }: {
  projects: string[]; reload: () => void; patchPage: (id: string, patch: Partial<Page>) => void; children: ReactNode
}) {
  const [naming, setNaming] = useState<Page | null>(null)

  const togglePin = useCallback(async (p: Page) => {
    const pinned = !p.pinnedAt
    const name = p.title || 'Untitled page'
    patchPage(p.id, { pinnedAt: pinned ? new Date().toISOString() : null })
    try {
      const res = await mutate(pinned ? 'PUT' : 'DELETE', `/api/me/pins/${encodeURIComponent(p.id)}`)
      if (!res.ok) throw new Error(String(res.status))
      toast.success(pinned ? `Pinned “${name}”` : `Unpinned “${name}”`)
    } catch {
      patchPage(p.id, { pinnedAt: p.pinnedAt ?? null })
      toast.error(pinned ? 'That didn’t pin. Try again.' : 'That didn’t unpin. Try again.')
    }
  }, [patchPage])

  const duplicate = useCallback(async (p: Page) => {
    const id = toast.loading(`Copying “${p.title || 'Untitled page'}”…`)
    try {
      const res = await mutate('POST', `/api/pages/${encodeURIComponent(p.id)}/duplicate`, {})
      if (!res.ok) {
        const f = await failure(res, 'That didn’t copy. Try again.')
        toast.error(f.message, { id, ...(f.upgradeUrl ? { action: { label: 'Go Pro', onClick: () => { window.location.href = f.upgradeUrl! } } } : {}) })
        return
      }
      const copy = (await res.json()) as { id: string; title?: string | null; sharing?: { message?: string } }
      toast.success(`Made “${copy.title || 'a copy'}”`, {
        id,
        description: copy.sharing?.message,
        action: { label: 'Settings', onClick: () => { window.location.hash = `page/${copy.id}` } },
      })
      reload()
    } catch {
      toast.error('That didn’t copy. Check your connection and try again.', { id })
    }
  }, [reload])

  const move = useCallback(async (p: Page, project: string | null) => {
    if ((p.project ?? null) === project) return
    try {
      const res = await mutate('PATCH', `/api/pages/${encodeURIComponent(p.id)}`, { project })
      if (!res.ok) throw new Error((await failure(res, 'That didn’t move. Try again.')).message)
      toast.success(project ? `Moved to ${project}` : 'Taken out of its project')
      reload()
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'That didn’t move. Try again.')
    }
  }, [reload])

  const download = useCallback(async (p: Page) => {
    try {
      const data = await getJson<{ format?: string; source?: string; html?: string; title?: string | null }>(`/api/pages/${encodeURIComponent(p.id)}/source`)
      const md = data.format === 'markdown'
      const text = data.source ?? data.html ?? ''
      saveFile(`${slug(data.title || p.title || p.id)}.${md ? 'md' : 'html'}`, text, md ? 'text/markdown;charset=utf-8' : 'text/html;charset=utf-8')
    } catch {
      toast.error('That didn’t download. Try again.')
    }
  }, [])

  const value = useMemo<Library>(() => ({ projects, togglePin, duplicate, move, download, newProjectFor: setNaming }), [projects, togglePin, duplicate, move, download])
  return (
    <LibraryContext.Provider value={value}>
      {children}
      <NameDialog
        open={naming !== null}
        title="New project"
        description={naming ? `“${naming.title || 'Untitled page'}” moves into it. Projects group pages on this dashboard; the link doesn’t change.` : ''}
        action="Create and move"
        taken={projects}
        onClose={() => setNaming(null)}
        onSave={async (name) => { if (naming) await move(naming, name); setNaming(null) }}
      />
    </LibraryContext.Provider>
  )
}

/** What a page's ⋯ menu gets: pin, duplicate, move to a project, download. */
export function LibraryMenuItems({ page }: { page: Page }) {
  const lib = useLibrary()
  if (!lib) return null
  const pinned = !!page.pinnedAt
  const ext = page.kind === 'doc' ? 'Download .md' : page.kind === 'deck' ? 'Download source' : 'Download HTML'
  return (
    <>
      <DropdownMenuItem onClick={() => lib.togglePin(page)}>{pinned ? <PinOffIcon /> : <PinIcon />} {pinned ? 'Unpin' : 'Pin to top'}<DropdownMenuShortcut className="hidden sm:inline">P</DropdownMenuShortcut></DropdownMenuItem>
      <DropdownMenuItem onClick={() => lib.duplicate(page)}><CopyPlusIcon /> Duplicate</DropdownMenuItem>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger><FolderInputIcon /> Move to project</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-72 min-w-48 overflow-y-auto rounded-xl p-1.5 shadow-pop">
          {lib.projects.map((name) => (
            <DropdownMenuItem key={name} onClick={() => lib.move(page, name)} className="max-w-64">
              <FolderIcon /><span className="truncate">{name}</span>{page.project === name && <CheckIcon className="ml-auto" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem onClick={() => lib.move(page, null)} disabled={!page.project}>
            <FolderMinusIcon /> No project{!page.project && <CheckIcon className="ml-auto" />}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => lib.newProjectFor(page)}><FolderPlusIcon /> New project…</DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuItem onClick={() => lib.download(page)}><FileCodeIcon /> {ext}</DropdownMenuItem>
    </>
  )
}

/** P on a focused tile or row pins or unpins it. Ignored while typing or with a modifier key. */
export function usePinKey(page: Page) {
  const lib = useLibrary()
  return useCallback((e: React.KeyboardEvent) => {
    if (!lib || e.key.toLowerCase() !== 'p' || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
    const t = e.target as HTMLElement
    if (t.closest('input, textarea, select, [contenteditable="true"], [role="menu"]')) return
    e.preventDefault()
    lib.togglePin(page)
  }, [lib, page])
}

/* ─── Naming a project ─── */

function NameDialog({ open, title, description, action, initial = '', taken, onClose, onSave }: {
  open: boolean; title: string; description: string; action: string; initial?: string; taken: string[]
  onClose: () => void; onSave: (name: string) => Promise<void>
}) {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) { setName(initial); setBusy(false) } }, [open, initial])
  const trimmed = name.trim()
  const merges = trimmed !== initial && taken.includes(trimmed)
  const error = trimmed.length > 64 ? 'Up to 64 characters.' : trimmed === '__unsorted__' ? 'Pick another name.' : ''
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!trimmed || error || trimmed === initial || busy) return
    setBusy(true)
    try { await onSave(trimmed) } finally { setBusy(false) }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Input autoFocus onFocus={(e) => e.currentTarget.select()} aria-label="Project name" placeholder="Client work" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} aria-invalid={!!error || undefined} />
            {error ? <p className="text-[13px] text-destructive" role="alert">{error}</p>
              : merges ? <p className="text-[13px] text-subtle">You already have a project called “{trimmed}”. Its pages and these go together.</p> : null}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={!trimmed || !!error || trimmed === initial || busy}>{busy ? 'Saving…' : action}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/* ─── Project chips: rename and delete ─── */

export function ProjectChipMenu({ name, count, projects, onChanged }: { name: string; count: number; projects: string[]; onChanged: (renamedTo: string | null) => void }) {
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const path = `/api/me/projects/${encodeURIComponent(name)}`
  const rename = async (to: string) => {
    const res = await mutate('PATCH', path, { name: to })
    if (!res.ok) { toast.error((await failure(res, 'That didn’t rename. Try again.')).message); return }
    toast.success(`Renamed to ${to}`)
    setRenaming(false)
    onChanged(to)
  }
  const remove = async () => {
    setBusy(true)
    try {
      const res = await mutate('DELETE', path)
      if (!res.ok) { toast.error((await failure(res, 'That didn’t delete. Try again.')).message); return }
      toast.success(`Deleted ${name}. Its pages are still here.`)
      setDeleting(false)
      onChanged(null)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<button type="button" aria-label={`Rename or delete ${name}`} className="-mr-1.5 grid size-6 place-items-center rounded-md text-subtle hover:bg-tint hover:text-foreground" />}>
          <EllipsisIcon className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-44 rounded-xl p-1.5 shadow-pop">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="max-w-56 truncate">{name}</DropdownMenuLabel>
            <DropdownMenuItem onClick={() => setRenaming(true)}><PencilIcon /> Rename…</DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}><Trash2Icon /> Delete project…</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <NameDialog open={renaming} title="Rename project" description={`${count === 1 ? 'Its page moves' : `Its ${plural(count, 'page')} move`} to the new name. Links don’t change.`} action="Rename" initial={name} taken={projects} onClose={() => setRenaming(false)} onSave={rename} />
      <AlertDialog open={deleting} onOpenChange={(o) => { if (!o && !busy) setDeleting(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{name}”?</AlertDialogTitle>
            <AlertDialogDescription>Only the project goes. {count === 1 ? 'Its page stays' : `Its ${plural(count, 'page')} stay`} here, live, under Not in a project.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button variant="destructive" className="bg-destructive text-background hover:bg-destructive/85 dark:bg-destructive dark:hover:bg-destructive/85" onClick={remove} disabled={busy}>
              {busy ? 'Deleting…' : 'Delete project'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/* ─── Shared with you ─── */

const coverKind = (k: SharedPage['kind']): Kind => (k === 'deck' ? 'slides' : 'doc')

/** The date and time it was shared, for a tooltip. */
function sharedWhen(iso: string) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

type SharedState = { status: 'loading' } | { status: 'error' } | { status: 'ready'; pages: SharedPage[] }

export function useShared(enabled: boolean) {
  const [state, setState] = useState<SharedState>({ status: 'loading' })
  const load = useCallback(() => {
    setState((s) => (s.status === 'ready' ? s : { status: 'loading' }))
    loadShared().then((pages) => setState({ status: 'ready', pages })).catch(() => setState({ status: 'error' }))
  }, [])
  useEffect(() => { if (enabled) load() }, [enabled, load])
  return { state, reload: load }
}

export function SharedPages({ state, reload, email, query }: { state: SharedState; reload: () => void; email: string | null; query: string }) {
  const origin = window.location.origin
  const host = window.location.host
  if (state.status === 'loading') {
    return (
      <div className="grid grid-cols-1 gap-x-6 gap-y-9 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true" aria-label="Loading pages shared with you">
        {[0, 1, 2].map((i) => <div key={i} className="grid gap-3"><Skeleton className="aspect-[3/2] rounded-xl" /><Skeleton className="h-4 w-2/3" /><Skeleton className="h-3 w-1/3" /></div>)}
      </div>
    )
  }
  if (state.status === 'error') return <LoadError what="the pages shared with you" onRetry={reload} />
  const q = query.trim().toLowerCase()
  const pages = state.pages.filter((p) => !q || `${p.title ?? ''} ${p.id} ${ownerName(p)}`.toLowerCase().includes(q))
  if (state.pages.length === 0) {
    return (
      <Card className="items-start gap-3 px-6 py-8">
        <span className="grid size-10 place-items-center rounded-lg border border-input bg-background"><UsersIcon className="size-[18px]" /></span>
        <h2 className="text-[15px] font-medium">Nothing shared with you yet</h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          When someone shares a page with {email ? <span className="text-foreground">{email}</span> : 'your email'} (or everyone at your company’s domain) using “Only these people”, open it once with the code they email you. After that it shows up here.
        </p>
      </Card>
    )
  }
  if (pages.length === 0) {
    return <Card className="px-5 py-4"><p className="text-sm text-muted-foreground">No shared pages match “{query.trim()}”.</p></Card>
  }
  return (
    <div className="grid grid-cols-1 gap-x-6 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
      {pages.map((p) => {
        const title = p.title || 'Untitled page'
        return (
          <PageTile
            key={p.id}
            origin={origin}
            href={p.url}
            page={{ id: p.id, title, expires: '', pin: false, private: true, views: 0, published: relativeAge(p.sharedAt) }}
            cover={<PageCover kind={coverKind(p.kind)} title={title} link={`${host}/p/${p.id}`} />}
            meta={<>
              <p className="mt-0.5 truncate text-sm text-subtle" title={`Shared ${sharedWhen(p.sharedAt)}`}>Shared by {ownerName(p)} · {formatDate(p.sharedAt)}</p>
              <p className="mt-0.5 truncate text-sm text-subtle" title={sharedWhen(p.openedAt)}>You opened it {relativeAge(p.openedAt)}</p>
            </>}
            actions={<CopyLinkAction url={p.url} name={title} />}
          />
        )
      })}
    </div>
  )
}
