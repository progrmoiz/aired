// The library features of the Pages view: pin, duplicate, move to a project
// (with Undo), download the source (from each page's ⋯ menu), new projects,
// adding several pages to one, project rename and delete (from the project
// chips), the Type and Date filters, and the "Shared with you" tab. The
// server side is apps/worker/src/routes/library.ts.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import {
  CheckIcon, ChevronDownIcon, CopyPlusIcon, EllipsisIcon, FileCodeIcon, FolderIcon, FolderInputIcon, FolderMinusIcon, FolderPlusIcon,
  PencilIcon, PinIcon, PinOffIcon, PlusIcon, SearchIcon, Trash2Icon, UsersIcon,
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
import { type Page, type SharedPage, UNSORTED, failure, getJson, loadShared, mutate, ownerName } from '@/lib/api'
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
  /** Several pages into one project at once, with Undo. Answers how many moved. */
  moveMany: (ids: string[], project: string | null) => Promise<number>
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
    const was = p.project ?? null
    if (was === project) return
    const name = p.title || 'Untitled page'
    try {
      const res = await mutate('PATCH', `/api/pages/${encodeURIComponent(p.id)}`, { project })
      if (!res.ok) throw new Error((await failure(res, 'That didn’t move. Try again.')).message)
      const landed = ((await res.json().catch(() => ({}))) as { project?: string | null }).project ?? project
      patchPage(p.id, { project: landed, group: landed ?? UNSORTED })
      toast.success(landed ? `Moved “${name}” to ${landed}` : `Took “${name}” out of its project`, {
        duration: 8000,
        action: {
          label: 'Undo',
          onClick: async () => {
            const back = await mutate('PATCH', `/api/pages/${encodeURIComponent(p.id)}`, { project: was })
            if (!back.ok) { toast.error('That didn’t undo. Move it back from its ⋯ menu.'); return }
            patchPage(p.id, { project: was, group: was ?? UNSORTED })
            reload()
          },
        },
      })
      reload()
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'That didn’t move. Try again.')
    }
  }, [reload, patchPage])

  const moveMany = useCallback(async (ids: string[], project: string | null): Promise<number> => {
    if (ids.length === 0) return 0
    try {
      const res = await mutate('POST', '/api/me/pages/move', { ids, project })
      if (!res.ok) throw new Error((await failure(res, 'Those didn’t move. Try again.')).message)
      const out = (await res.json()) as { project: string | null; moved: { id: string; from: string | null }[]; skipped: string[] }
      const n = out.moved.length
      const where = out.project ?? 'Not in a project'
      const notYours = out.skipped.length > 0 ? ` ${plural(out.skipped.length, 'page')} weren’t yours to move.` : ''
      if (n === 0) { toast.error(`Nothing moved.${notYours}`); return 0 }
      toast.success(`Moved ${plural(n, 'page')} to ${where}`, {
        duration: 8000,
        description: notYours.trim() || undefined,
        action: {
          label: 'Undo',
          onClick: async () => {
            // Each page back where it was: one call per project they came from.
            const byFrom = new Map<string | null, string[]>()
            for (const m of out.moved) byFrom.set(m.from, [...(byFrom.get(m.from) ?? []), m.id])
            const results = await Promise.all([...byFrom].map(([from, back]) => mutate('POST', '/api/me/pages/move', { ids: back, project: from })))
            if (results.some((r) => !r.ok)) toast.error('Some pages didn’t move back. Move them from their ⋯ menu.')
            reload()
          },
        },
      })
      reload()
      return n
    } catch (e) {
      toast.error(e instanceof Error && e.message ? e.message : 'Those didn’t move. Try again.')
      return 0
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

  const value = useMemo<Library>(() => ({ projects, togglePin, duplicate, move, moveMany, download, newProjectFor: setNaming }), [projects, togglePin, duplicate, move, moveMany, download])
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

export function NameDialog({ open, title, description, action, initial = '', taken, creating = false, onClose, onSave }: {
  open: boolean; title: string; description: string; action: string; initial?: string; taken: string[]
  /** Making a project, not moving pages: a name in use opens that project instead of merging. */
  creating?: boolean
  onClose: () => void; onSave: (name: string) => Promise<void>
}) {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) { setName(initial); setBusy(false) } }, [open, initial])
  const trimmed = name.trim()
  // A–Z only, as the server matches names (SQLite NOCASE).
  const fold = (x: string) => x.replace(/[A-Z]/g, (c) => c.toLowerCase())
  const same = (a: string, b: string) => fold(a) === fold(b)
  const merges = !same(trimmed, initial) && taken.some((t) => same(t, trimmed))
  const existing = taken.find((t) => same(t, trimmed))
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
              : merges ? <p className="text-[13px] text-subtle">You already have a project called “{existing}”. {creating ? 'You’ll go to it.' : 'Its pages and these go together.'}</p> : null}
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

export function ProjectChipMenu({ name, count, projects, canManage = true, onAddPages, onChanged }: {
  name: string; count: number; projects: string[]
  /** Rename and delete: yours always; in a team, Owners and Admins only. */
  canManage?: boolean
  onAddPages: () => void
  onChanged: (renamedTo: string | null) => void
}) {
  const [renaming, setRenaming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const path = `/api/me/projects/${encodeURIComponent(name)}`
  const rename = async (to: string) => {
    const res = await mutate('PATCH', path, { name: to })
    if (!res.ok) { toast.error((await failure(res, 'That didn’t rename. Try again.')).message); return }
    // The server's spelling: renaming onto a project you have in another case merges into it.
    const named = ((await res.json().catch(() => ({}))) as { name?: string }).name ?? to
    toast.success(`Renamed to ${named}`)
    setRenaming(false)
    onChanged(named)
  }
  const remove = async () => {
    setBusy(true)
    try {
      const res = await mutate('DELETE', path)
      if (!res.ok) { toast.error((await failure(res, 'That didn’t delete. Try again.')).message); return }
      toast.success(count === 0 ? `Deleted ${name}` : `Deleted ${name}. Its pages are still here.`)
      setDeleting(false)
      onChanged(null)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<button type="button" aria-label={`${name}: add pages${canManage ? ', rename or delete' : ''}`} className="-mr-1.5 grid size-6 place-items-center rounded-md text-subtle hover:bg-tint hover:text-foreground" />}>
          <EllipsisIcon className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-44 rounded-xl p-1.5 shadow-pop">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="max-w-56 truncate">{name}</DropdownMenuLabel>
            <DropdownMenuItem onClick={onAddPages}><FolderInputIcon /> Add pages…</DropdownMenuItem>
            {canManage && <DropdownMenuItem onClick={() => setRenaming(true)}><PencilIcon /> Rename…</DropdownMenuItem>}
            {canManage && <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}><Trash2Icon /> Delete project…</DropdownMenuItem>}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <NameDialog open={renaming} title="Rename project" description={`${count === 1 ? 'Its page moves' : `Its ${plural(count, 'page')} move`} to the new name. Links don’t change.`} action="Rename" initial={name} taken={projects} onClose={() => setRenaming(false)} onSave={rename} />
      <AlertDialog open={deleting} onOpenChange={(o) => { if (!o && !busy) setDeleting(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{name}”?</AlertDialogTitle>
            <AlertDialogDescription>{count === 0 ? 'It has no pages, so nothing else changes.' : <>Only the project goes. {count === 1 ? 'Its page stays' : `Its ${plural(count, 'page')} stay`} here, live, under Not in a project. Links keep working.</>}</AlertDialogDescription>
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

/* ─── Several pages into a project ─── */

/** Tick pages from anywhere and move them into `project` in one go (POST /api/me/pages/move). */
export function AddPagesDialog({ project: asked, pages, open, onClose }: { project: string | null; pages: Page[]; open: boolean; onClose: () => void }) {
  const lib = useLibrary()
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  // Kept while the dialog animates closed, so its title doesn't change on the way out.
  const [project, setProject] = useState(asked)
  useEffect(() => { if (open) { setProject(asked); setQuery(''); setPicked(new Set()); setBusy(false) } }, [open, asked])
  const candidates = useMemo(() => pages.filter((p) => (p.project ?? null) !== project), [pages, project])
  const q = query.trim().toLowerCase()
  const shown = q ? candidates.filter((p) => `${p.title ?? ''} ${p.id} ${p.project ?? ''}`.toLowerCase().includes(q)) : candidates
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const allShown = shown.length > 0 && shown.every((p) => picked.has(p.id))
  const toggleAll = () => setPicked((s) => { const n = new Set(s); for (const p of shown) { if (allShown) n.delete(p.id); else n.add(p.id) } return n })
  const count = picked.size
  const go = async () => {
    if (!lib || count === 0 || busy) return
    setBusy(true)
    try {
      const ids = [...picked]
      // The server takes 200 at a time.
      for (let i = 0; i < ids.length; i += 200) await lib.moveMany(ids.slice(i, i + 200), project)
      onClose()
    } finally {
      setBusy(false)
    }
  }
  const where = project ?? 'Not in a project'
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{project ? <>Add pages to “{project}”</> : 'Take pages out of their projects'}</DialogTitle>
          <DialogDescription>Tick the pages to move. Links and who can open them don’t change.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <div className="flex items-center justify-between gap-3">
            <div className="relative min-w-0 flex-1">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle" />
              <Input aria-label="Find pages" placeholder="Find pages" value={query} onChange={(e) => setQuery(e.target.value)} className="h-8 pl-8 text-sm" />
            </div>
            {shown.length > 0 && <button type="button" className="shrink-0 text-xs text-muted-foreground hover:text-foreground" onClick={toggleAll}>{allShown ? 'Untick all' : q ? 'Tick these' : 'Tick all'}</button>}
          </div>
          <ul className="max-h-72 overflow-y-auto rounded-lg border border-border" aria-label={`Pages to move to ${where}`}>
            {shown.map((p) => (
              <li key={p.id}>
                <label className="flex cursor-pointer items-center gap-2.5 border-b border-border px-3 py-2 text-sm last:border-b-0 hover:bg-tint">
                  <input type="checkbox" className="size-4 accent-foreground" aria-label={p.title || 'Untitled page'} checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
                  <span className="min-w-0 flex-1 truncate">{p.title || 'Untitled page'}</span>
                  <span className="max-w-[40%] shrink-0 truncate text-xs text-subtle">{p.project ?? 'Not in a project'}</span>
                </label>
              </li>
            ))}
            {shown.length === 0 && <li className="px-3 py-3 text-sm text-muted-foreground">{candidates.length === 0 ? `Every page is already in ${where}.` : 'No pages match.'}</li>}
          </ul>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={go} disabled={busy || count === 0}><FolderInputIcon />{busy ? 'Moving…' : count > 0 ? `Move ${plural(count, 'page')}` : 'Move'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** "New project" at the end of the project chips: name it (POST /api/me/projects), then pick pages for it. */
export function NewProjectButton({ projects, onCreated }: { projects: string[]; onCreated: (name: string) => void }) {
  const [open, setOpen] = useState(false)
  const save = async (name: string) => {
    const res = await mutate('POST', '/api/me/projects', { name })
    if (!res.ok) { toast.error((await failure(res, 'That project wasn’t made. Try again.')).message); return }
    const made = (await res.json()) as { name: string; created: boolean }
    toast.success(made.created ? `Made ${made.name}` : `You already have ${made.name}`)
    setOpen(false)
    onCreated(made.name)
  }
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="flex h-9 shrink-0 items-center gap-2 rounded-xl border border-dashed border-hairline-strong px-3 text-sm text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
        <PlusIcon className="size-4" />New project
      </button>
      <NameDialog open={open} title="New project" description="Projects group pages on this dashboard. Pick pages for it next, publish into it, or ask your AI app to file pages there. Links don’t change." action="Make project" taken={projects} creating onClose={() => setOpen(false)} onSave={save} />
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
