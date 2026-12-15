import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ColumnDef, type SortingState, flexRender, getCoreRowModel, getSortedRowModel, useReactTable,
} from '@tanstack/react-table'
import { toast } from 'sonner'
import { ArrowRightLeftIcon, DatabaseIcon,
  ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, ChartColumnIcon, ChevronDownIcon, ChevronRightIcon, ClockIcon, DownloadIcon, EllipsisIcon,
  ExternalLinkIcon, EyeIcon, FileDownIcon, FileTextIcon, FileUpIcon, PinIcon, QrCodeIcon, SlidersHorizontalIcon, FlagIcon, FolderIcon, FolderInputIcon, GlobeIcon, HistoryIcon, InboxIcon, LayoutGridIcon, ListIcon, LockIcon, SearchIcon, Share2Icon, Trash2Icon, UsersIcon,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { TransferContext, TransferDialog } from '@/components/transfer-dialog'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { CopyButton, CopyRow, KindIcon, LoadError } from '@/components/common'
import { ChatGPTMark, ClaudeMark } from '@/components/brand'
import { CONNECTOR } from '@/views/connect-view'
import { CopyLinkAction } from '@/components/icon-action'
import { forgetPreview } from '@/components/live-preview'
import { PageThumb, forgetTile } from '@/components/page-thumb'
import { PageCover } from '@/components/page-cover'
import { PageTile } from '@/components/page-tile'
import { PublishZone } from '@/components/publish-zone'
import { TemplateGallery } from '@/components/template-gallery'
import {
  AddPagesDialog, DATES, FilterMenu, LibraryMenuItems, LibraryProvider, NewProjectButton, ProjectChipMenu, SharedPages, TYPES, byName, byUpdated, usePinKey, useShared,
  type DateFilter, type TypeFilter,
} from '@/components/library'
import { ViewsSummary } from '@/components/views-summary'
import { WatchHow } from '@/components/watch-how'
import { useIsMobile } from '@/hooks/use-mobile'
import { useClaim } from '@/hooks/use-claim'
import type { PagesState } from '@/App'
import { type Page, PAGE_CAP, UNSORTED, mutate } from '@/lib/api'
import {
  expiresMs, expiryWords, isExpired, isExpiringSoon, kindOf, limitReached, plural, relativeAge, sizeWords, statusOf, viewsOf, viewsWords,
} from '@/lib/format'
import { cn } from '@/lib/utils'

type Filter = 'all' | 'active' | 'soon' | 'locked' | 'responses' | 'expired'
const FILTERS: { key: Filter; label: string; test: (p: Page) => boolean }[] = [
  { key: 'all', label: 'All', test: () => true },
  { key: 'active', label: 'Live', test: (p) => !isExpired(p) },
  { key: 'soon', label: 'Expiring soon', test: isExpiringSoon },
  { key: 'locked', label: 'Locked', test: (p) => p.hasPin || p.access === 'pin' || p.access === 'people' },
  { key: 'responses', label: 'Has responses', test: (p) => (p.responses ?? 0) > 0 },
  { key: 'expired', label: 'Expired', test: isExpired },
]

type Sort = 'newest' | 'updated' | 'name' | 'views' | 'expiring'
const SORTS: { key: Sort; label: string; cmp: (a: Page, b: Page) => number }[] = [
  { key: 'newest', label: 'Newest', cmp: (a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') },
  { key: 'updated', label: 'Last updated', cmp: byUpdated },
  { key: 'name', label: 'Name', cmp: byName },
  { key: 'views', label: 'Most viewed', cmp: (a, b) => viewsOf(b) - viewsOf(a) },
  { key: 'expiring', label: 'Expiring first', cmp: (a, b) => (expiresMs(a) ?? Number.MAX_SAFE_INTEGER) - (expiresMs(b) ?? Number.MAX_SAFE_INTEGER) },
]

const LAYOUT_KEY = 'aired-pages-layout'
const host = typeof window !== 'undefined' ? window.location.host : 'aired.sh'
const origin = typeof window !== 'undefined' ? window.location.origin : 'https://aired.sh'

/** The project in the address (`#pages/<name>`, or `#pages/__unsorted__`), so a project view can be bookmarked or reloaded. */
function folderFromHash(): string | null {
  const m = /^#pages\/(.+)$/.exec(typeof window !== 'undefined' ? window.location.hash : '')
  if (!m) return null
  try { return decodeURIComponent(m[1]!) } catch { return null }
}

export function PagesView({ pages, reload, removePage, patchPage, email = null, isPro = false, canManageProjects = true, canCreateProjects = true }: {
  pages: PagesState; reload: () => void; removePage: (id: string) => void; patchPage: (id: string, patch: Partial<Page>) => void
  /** The signed-in person's email, for the "Shared with you" empty state. */
  email?: string | null
  isPro?: boolean
  /** Rename and delete projects: always in your own pages; in a team, Owners and Admins. */
  canManageProjects?: boolean
  /** Make projects and add pages to them: not team Viewers. */
  canCreateProjects?: boolean
}) {
  const claim = useClaim(reload)
  const [tab, setTab] = useState<'mine' | 'shared'>('mine')
  const shared = useShared(tab === 'shared')
  const [filter, setFilter] = useState<Filter>('all')
  const [type, setType] = useState<TypeFilter>('any')
  const [date, setDate] = useState<DateFilter>('any')
  const [folder, setFolderState] = useState<string | null>(folderFromHash)
  const setFolder = useCallback((f: string | null) => {
    setFolderState(f)
    // replaceState, not a hash change: the view stays put and focus doesn't jump.
    try { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#pages${f === null ? '' : `/${encodeURIComponent(f)}`}`) } catch { /* ignore */ }
  }, [])
  // The address changing by itself (the Pages link, back and forward) picks the project too.
  useEffect(() => {
    const on = () => { if (/^#pages(\/|$)/.test(window.location.hash)) setFolderState(folderFromHash()) }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  /** A project just made or renamed here: kept open while the list reloads, before it knows the name. */
  const arriving = useRef<string | null>(null)
  const openNew = useCallback((name: string | null) => { arriving.current = name; setFolder(name) }, [setFolder])
  /** The project the Add pages picker is open for (null: Not in a project); undefined when it's closed. */
  const [addingTo, setAddingTo] = useState<string | null | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('newest')
  const [layout, setLayoutState] = useState<'grid' | 'list'>(() => { try { return localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid' } catch { return 'grid' } })
  const setLayout = (l: 'grid' | 'list') => { setLayoutState(l); try { localStorage.setItem(LAYOUT_KEY, l) } catch { /* private mode */ } }
  const [deleting, setDeleting] = useState<Page | null>(null)
  const [transfer, setTransfer] = useState<{ ids: string[] } | null>(null)

  const ready = pages.status === 'ready' ? pages : null
  const all = ready?.pages ?? []
  const totalViews = all.reduce((n, p) => n + viewsOf(p), 0)
  // A project in the address that isn't there any more (renamed, deleted): show everything.
  useEffect(() => {
    if (!ready || folder === null || folder === UNSORTED) return
    if (ready.projects.includes(folder)) { if (arriving.current === folder) arriving.current = null; return }
    if (arriving.current !== folder) setFolder(null)
  }, [ready, folder, setFolder])
  const named = folder !== null && folder !== UNSORTED ? folder : null

  const inFolder = useMemo(() => (folder === null ? all : all.filter((p) => p.group === folder)), [all, folder])
  const shown = useMemo(() => {
    const f = FILTERS.find((x) => x.key === filter) ?? FILTERS[0]
    const t = TYPES.find((x) => x.key === type) ?? TYPES[0]
    const d = DATES.find((x) => x.key === date) ?? DATES[0]
    const q = query.trim().toLowerCase()
    const cmp = (SORTS.find((x) => x.key === sort) ?? SORTS[0]).cmp
    return inFolder.filter((p) => f.test(p) && t.test(p) && d.test(p) && (!q || `${p.title ?? ''} ${p.id} ${p.group === UNSORTED ? '' : p.group}`.toLowerCase().includes(q))).sort(cmp)
  }, [inFolder, filter, type, date, query, sort])
  // Pinned pages first, in a row of their own, most recently pinned first.
  const pinned = useMemo(() => shown.filter((p) => p.pinnedAt).sort((a, b) => (b.pinnedAt || '').localeCompare(a.pinnedAt || '')), [shown])
  const rest = useMemo(() => (pinned.length ? shown.filter((p) => !p.pinnedAt) : shown), [shown, pinned])

  const reset = () => { setFilter('all'); setType('any'); setDate('any'); setQuery(''); setFolder(null) }

  return (
    <LibraryProvider projects={ready?.projects ?? []} reload={reload} patchPage={patchPage}>
    <TransferContext.Provider value={(ids) => setTransfer({ ids })}>
    <div className="grid min-w-0 gap-8">
      {claim.visible && <ClaimBanner claim={claim} />}
      {ready && tab === 'mine' && filter !== 'soon' && <ExpiringBanner pages={all} isPro={isPro} onShow={() => { reset(); setFilter('soon') }} />}

      {pages.status === 'loading' && <LoadingGrid />}

      {pages.status === 'error' && (
        <LoadError what="your pages" onRetry={reload} />
      )}

      {ready && (all.length > 0 || tab === 'shared') && (
        <ListTabs tab={tab} onTab={setTab} mine={all.length} shared={shared.state.status === 'ready' ? shared.state.pages.length : null} />
      )}

      {ready && tab === 'shared' && (
        <section id="pages-panel" role="tabpanel" aria-labelledby="tab-shared" className="grid min-w-0 gap-6">
          <h1 tabIndex={-1} className="sr-only">Shared with you</h1>
          {shared.state.status === 'ready' && shared.state.pages.length > 0 && (
            <InputGroup className="h-9 min-w-0 rounded-full border-hairline-strong sm:w-64">
              <InputGroupAddon><SearchIcon /></InputGroupAddon>
              <InputGroupInput type="search" aria-label="Search pages shared with you" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
            </InputGroup>
          )}
          <SharedPages state={shared.state} reload={shared.reload} email={email} query={query} />
        </section>
      )}

      {ready && tab === 'mine' && all.length === 0 && (
        <>
          <EmptyPages onPublished={reload} />
          <TemplateGallery />
          <p className="text-center text-sm text-subtle">Someone shared a page with you? <button type="button" className="text-foreground underline underline-offset-4" onClick={() => setTab('shared')}>See pages shared with you</button></p>
        </>
      )}

      {ready && tab === 'mine' && all.length > 0 && (
        <>
          <PublishZone title="Drop a file or paste HTML" description={named ? `It goes into ${named}. You get a link anyone can open, on any phone or laptop.` : 'You get a link anyone can open, on any phone or laptop.'} project={named} onPublished={reload} />
          <TemplateGallery />
          {isPro && <ViewsSummary />}

          <section id="pages-panel" role="tabpanel" aria-labelledby="tab-mine" className="grid min-w-0 gap-6">
            <h1 id="pages-title" tabIndex={-1} className="sr-only">Your pages, {plural(all.length, 'page')}, {plural(totalViews, 'view')} in all</h1>
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <ToggleGroup aria-label="Show" variant="pill" spacing={1.5} value={[filter]} onValueChange={(v: unknown[]) => { if (v.length) setFilter(v[0] as Filter) }} className="max-w-full overflow-x-auto [scrollbar-width:none]">
                {FILTERS.map((f) => {
                  const n = inFolder.filter(f.test).length
                  if (f.key !== 'all' && n === 0) return null
                  return <ToggleGroupItem key={f.key} value={f.key}>{f.label}{f.key !== 'all' && <span className="ml-1.5 tabular-nums opacity-60">{n}</span>}</ToggleGroupItem>
                })}
              </ToggleGroup>
              <div className="flex items-center gap-2">
                <FilterMenu label="Type" value={type} options={TYPES} onChange={setType} />
                <FilterMenu label="Date" value={date} options={DATES} onChange={setDate} />
              </div>
              <div className="ml-auto flex w-full items-center gap-2 sm:w-auto">
                <InputGroup className="h-9 min-w-0 flex-1 rounded-full border-hairline-strong sm:w-52 sm:flex-none">
                  <InputGroupAddon><SearchIcon /></InputGroupAddon>
                  <InputGroupInput type="search" aria-label="Search pages" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
                </InputGroup>
                <SortMenu value={sort} onChange={setSort} />
                <Button variant="outline" shape="pill" size="lg" className="shrink-0 border-hairline-strong" onClick={() => setTransfer({ ids: [] })} aria-label="Transfer pages to another account"><ArrowRightLeftIcon /><span className="hidden lg:inline">Transfer</span></Button>
                <ToggleGroup aria-label="Layout" spacing={0} value={[layout]} onValueChange={(v: unknown[]) => { if (v.length) setLayout(v[0] as 'grid' | 'list') }} className="rounded-full border border-hairline-strong p-0.5">
                  <ToggleGroupItem value="grid" aria-label="Grid" size="sm" className="rounded-full"><LayoutGridIcon /></ToggleGroupItem>
                  <ToggleGroupItem value="list" aria-label="List" size="sm" className="rounded-full"><ListIcon /></ToggleGroupItem>
                </ToggleGroup>
              </div>
            </div>

            {(ready.projects.length > 0 || (canCreateProjects && all.length >= 3)) && (
              <nav aria-label="Projects" className="-mx-6 flex gap-2 overflow-x-auto px-6 sm:mx-0 sm:flex-wrap sm:px-0 [scrollbar-width:none]">
                {(ready.projects.length > 0 ? [null, ...ready.projects, UNSORTED] : []).map((key) => {
                  const n = key === null ? all.length : all.filter((p) => p.group === key).length
                  const isNamed = key !== null && key !== UNSORTED
                  // A project made before it has pages still shows, with 0.
                  if (n === 0 && !isNamed) return null
                  const label = key === null ? 'All projects' : key === UNSORTED ? 'Not in a project' : key
                  return (
                    <div key={key ?? 'all'} className={cn('flex h-9 shrink-0 items-center rounded-xl border border-hairline text-sm text-muted-foreground transition-colors hover:border-hairline-strong hover:text-foreground', folder === key && 'border-hairline-strong bg-tint text-foreground', isNamed && canCreateProjects ? 'pr-2.5' : '')}>
                      <button type="button" aria-pressed={folder === key} onClick={() => setFolder(key)} className="flex h-full items-center gap-2 rounded-xl pl-3 pr-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
                        {key === null ? <LayoutGridIcon className="size-4" /> : key === UNSORTED ? <FileTextIcon className="size-4" /> : <FolderIcon className="size-4" />}
                        <span className="max-w-48 truncate">{label}</span><span className="tabular-nums text-subtle">{n}</span>
                      </button>
                      {isNamed && canCreateProjects && (
                        <ProjectChipMenu name={key} count={n} projects={ready.projects} canManage={canManageProjects} onAddPages={() => setAddingTo(key)}
                          onChanged={(to) => { if (folder === key) openNew(to); reload() }} />
                      )}
                    </div>
                  )
                })}
                {canCreateProjects && <NewProjectButton projects={ready.projects} onCreated={(name) => { openNew(name); reload(); if (all.some((p) => p.project !== name)) setAddingTo(name) }} />}
              </nav>
            )}

            {named && all.filter((p) => p.group === named).length === 0 && (
              <Card className="flex-row flex-wrap items-center justify-between gap-3 px-5 py-4">
                <p className="text-sm text-muted-foreground">{named} has no pages yet. Add some, drop a file above, or ask your AI app to publish into “{named}”.</p>
                {canCreateProjects && <Button variant="outline" onClick={() => setAddingTo(named)}><FolderInputIcon />Add pages</Button>}
              </Card>
            )}

            {shown.length === 0 ? (named && inFolder.length === 0 ? null :
              <Card className="flex-row flex-wrap items-center justify-between gap-3 px-5 py-4">
                <p className="text-sm text-muted-foreground">{query.trim() ? `No pages match “${query.trim()}”. Check the spelling, or search for a word from the link.` : 'No pages match this filter.'}</p>
                <Button variant="outline" onClick={reset}>Show all pages</Button>
              </Card>
            ) : layout === 'grid' ? (
              <>
                {pinned.length > 0 && (
                  <section aria-label="Pinned" className="grid gap-4">
                    <h2 className="flex items-center gap-1.5 text-sm font-medium text-subtle"><PinIcon className="size-3.5" />Pinned<span className="tabular-nums">{pinned.length}</span></h2>
                    <div className="grid grid-cols-1 gap-x-6 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
                      {pinned.map((p) => <RealTile key={p.id} page={p} onDelete={setDeleting} />)}
                    </div>
                  </section>
                )}
                {rest.length > 0 && (
                  <section aria-label={pinned.length > 0 ? 'Other pages' : 'Pages'} className="grid gap-4">
                    {pinned.length > 0 && <h2 className="text-sm font-medium text-subtle">Other pages</h2>}
                    <div className="grid grid-cols-1 gap-x-6 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
                      {rest.map((p) => <RealTile key={p.id} page={p} onDelete={setDeleting} />)}
                    </div>
                  </section>
                )}
              </>
            ) : (
              <PageList pages={shown} projects={folder === null ? ready.projects : []} onDelete={setDeleting} />
            )}
            {ready.truncated && <p className="text-center text-[13px] text-subtle">Showing your newest {PAGE_CAP.toLocaleString()} pages.</p>}
            <p className="hidden text-center text-[13px] text-subtle sm:block">Tip: press <kbd className="rounded border border-hairline-strong px-1 font-mono text-[12px]">P</kbd> on a page to pin it to the top.</p>
          </section>
        </>
      )}

      <AddPagesDialog project={addingTo ?? null} pages={all} open={addingTo !== undefined} onClose={() => setAddingTo(undefined)} />
      <TransferDialog open={transfer !== null} onOpenChange={(o) => { if (!o) setTransfer(null) }} pages={all} initial={transfer?.ids ?? []} />
      <DeleteDialog page={deleting} onClose={() => setDeleting(null)} onDeleted={(p) => { forgetPreview(p.id); forgetTile(p.id); removePage(p.id); setDeleting(null) }} />
    </div>
    </TransferContext.Provider>
    </LibraryProvider>
  )
}

/** "Your pages" and "Shared with you": the two lists the Pages view shows. */
function ListTabs({ tab, onTab, mine, shared }: { tab: 'mine' | 'shared'; onTab: (t: 'mine' | 'shared') => void; mine: number; shared: number | null }) {
  const item = (key: 'mine' | 'shared', label: string, n: number | null) => (
    <button key={key} type="button" role="tab" id={`tab-${key}`} aria-selected={tab === key} aria-controls="pages-panel" onClick={() => onTab(key)}
      className={cn('-mb-px flex shrink-0 items-baseline gap-1.5 border-b-2 border-transparent pb-2 text-[17px] font-medium whitespace-nowrap sm:gap-2 sm:text-subheading tracking-tight text-subtle outline-none transition-colors hover:text-foreground focus-visible:text-foreground', tab === key && 'border-foreground text-foreground')}>
      {label}{n !== null && <span className="text-subtle tabular-nums">{n.toLocaleString()}</span>}
    </button>
  )
  return (
    <div role="tablist" aria-label="Pages" className="flex gap-5 overflow-x-auto border-b border-hairline [scrollbar-width:none] sm:gap-6">
      {item('mine', 'Your pages', mine)}
      {item('shared', 'Shared with you', shared)}
    </div>
  )
}

function SortMenu({ value, onChange }: { value: Sort; onChange: (s: Sort) => void }) {
  const cur = SORTS.find((s) => s.key === value) ?? SORTS[0]
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button variant="outline" shape="pill" size="lg" className="shrink-0 border-hairline-strong" aria-label={`Sort: ${cur.label}`} />}>
        <span className="hidden sm:inline">{cur.label}</span><ArrowUpDownIcon className="sm:hidden" /><ChevronDownIcon className="hidden sm:block" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44 rounded-xl p-1.5 shadow-pop">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as Sort)}>
          {SORTS.map((s) => <DropdownMenuRadioItem key={s.key} value={s.key} className="rounded-lg px-2 py-1.5">{s.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/* ─── A page as a gallery tile ─── */
function RealTile({ page: p, onDelete }: { page: Page; onDelete: (p: Page) => void }) {
  const title = p.title || 'Untitled page'
  const e = expiryWords(p)
  const expired = isExpired(p)
  const onKeyDown = usePinKey(p)
  return (
    <div onKeyDown={onKeyDown} aria-keyshortcuts="P" className="min-w-0">
    <PageTile
      origin={origin}
      href={`/p/${p.id}`}
      page={{ id: p.id, title, expires: e.text, soon: isExpiringSoon(p), pin: p.hasPin, private: p.access === 'people', views: viewsOf(p), published: relativeAge(p.createdAt), dim: expired }}
      cover={<PageThumb id={p.id} title={title} tile={p.tile} enabled={!expired || limitReached(p)} fallback={<PageCover kind={kindOf(p)} title={title} link={`${host}/p/${p.id}`} />} />}
      titleHref={`#page/${p.id}`}
      meta={<>
        <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm text-subtle">
          <EyeIcon className="size-3.5 shrink-0" /><span className="truncate">{viewsWords(p)} {viewsOf(p) === 1 && !p.reads ? 'view' : 'views'} · {relativeAge(p.createdAt)}{p.project ? ` · ${p.project}` : ''}</span>
        </p>
        <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-sm text-subtle" title={e.title || undefined}>
          <ClockIcon className="size-3.5 shrink-0" />
          <span className="truncate"><span className={cn(e.tone === 'warn' && 'text-warn')}>{e.text}</span> · {sizeWords(p.size)}</span>
        </p>
      </>}
      actions={<>
        <CopyLinkAction url={`${origin}/p/${p.id}`} name={title} />
        <PageMenu page={p} onDelete={onDelete} />
      </>}
    />
    </div>
  )
}

function PageMenu({ page, onDelete }: { page: Page; onDelete: (p: Page) => void }) {
  const openTransfer = useContext(TransferContext)
  const name = page.title || page.id
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" shape="pill" aria-label={`More for ${name}`} />}>
        <EllipsisIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48 rounded-xl p-1.5 shadow-pop">
        <DropdownMenuItem render={<a href={`/p/${page.id}`} target="_blank" rel="noopener noreferrer" />}><ExternalLinkIcon /> Open in a new tab</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#page/${page.id}`} />}><SlidersHorizontalIcon /> Settings</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#share/${page.id}`} />}><Share2Icon /> Share</DropdownMenuItem>
        <LibraryMenuItems page={page} />
        <DropdownMenuSeparator />
        <DropdownMenuItem render={<a href={`#page/${page.id}/replace`} />}><FileUpIcon /> Update from a file</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#page/${page.id}/qr`} />}><QrCodeIcon /> QR code</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#views/${page.id}`} />}><ChartColumnIcon /> See views</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#responses/${page.id}`} />}><InboxIcon /> See responses</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#data/${page.id}`} />}><DatabaseIcon /> Data</DropdownMenuItem>
        <DropdownMenuItem render={<a href={`#history/${page.id}`} />}><HistoryIcon /> See history</DropdownMenuItem>
        <DropdownMenuItem onClick={() => openTransfer([page.id])}><ArrowRightLeftIcon /> Transfer…</DropdownMenuItem>
        <DownloadMenu page={page} />
        <DropdownMenuItem render={<a href={`/abuse?id=${encodeURIComponent(page.id)}`} />}><FlagIcon /> Report a problem</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => onDelete(page)}><Trash2Icon /> Delete page</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Download as…: the page's exports (routes/exports.ts on the Worker). Plain
 * links: the owner's session cookie comes along, so each downloads at once.
 */
function DownloadMenu({ page }: { page: Page }) {
  const base = `/p/${encodeURIComponent(page.id)}`
  const deck = page.kind === 'deck'
  const items: Array<[string, string]> = [['PDF', `${base}/pdf`]]
  if (deck) {
    items.push(['PowerPoint', `${base}/pptx`], ['PowerPoint, editable text', `${base}/pptx?mode=editable`], ['First slide (PNG)', `${base}/png`], ['All slides (PNG, .zip)', `${base}/png?slide=all`])
  } else {
    items.push(['Image of the first screen (PNG)', `${base}/png`], ['Image of the whole page (PNG)', `${base}/png?full=1&scale=1`])
  }
  items.push([page.kind === 'doc' ? 'Markdown' : deck ? 'Source (Markdown or HTML)' : 'HTML', `${base}/source`])
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger><FileDownIcon /> Download</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-52 rounded-xl p-1.5 shadow-pop">
        {items.map(([label, href]) => <DropdownMenuItem key={href} render={<a href={href} />}>{label}</DropdownMenuItem>)}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/* ─── Pages expiring this week ─── */
// The dashboard's part of the 7-day warning (the owner also gets an email:
// Worker lib/expiry-warnings.ts). Free keeps 25 pages that never expire.
function ExpiringBanner({ pages, isPro, onShow }: { pages: Page[]; isPro: boolean; onShow: () => void }) {
  const soon = pages.filter(isExpiringSoon)
  if (soon.length === 0) return null
  const first = soon.length === 1 ? soon[0]! : null
  return (
    <Card className="gap-1 px-5 py-4" role="status" aria-label="Pages expiring this week">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-input bg-background"><ClockIcon className="size-[18px]" /></span>
        <div className="min-w-[200px] flex-1">
          <p className="text-[15px] font-medium">{first ? `“${first.title || first.id}” expires ${relativeExpiry(first)}` : `${plural(soon.length, 'page')} expire this week`}</p>
          <p className="text-[13px] text-subtle">
            To keep {first ? 'it' : 'one'}, open it and set Expires to Never.{!isPro && ' Free keeps 25 pages that never expire; Pro keeps as many as you like.'}
          </p>
        </div>
        {first
          ? <a href={`#page/${encodeURIComponent(first.id)}`} className={buttonVariants({ variant: 'outline' })}>Open it</a>
          : <Button variant="outline" onClick={onShow}>Show them</Button>}
      </div>
    </Card>
  )
}

function relativeExpiry(p: Page): string {
  const t = expiresMs(p)
  if (t === null) return 'soon'
  const days = Math.ceil((t - Date.now()) / 86400e3)
  return days <= 1 ? 'today' : `in ${days} days`
}

/* ─── Claim banner ─── */
function ClaimBanner({ claim }: { claim: ReturnType<typeof useClaim> }) {
  const n = claim.entries.length
  const pending = claim.state === 'pending'
  return (
    <Card className="gap-3 px-5 py-4" aria-label="Pages published in this browser">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-input bg-background"><DownloadIcon className="size-[18px]" /></span>
        <div className="min-w-[200px] flex-1">
          <p className="text-[15px] font-medium">{n > 0 ? `${plural(n, 'page')} published in this browser without an account` : 'Some pages could not be added'}</p>
          {n > 0 ? <p className="text-[13px] text-subtle">Pages without an account last 30 days. Add them to your account to keep them, see their views and stop them expiring.</p>
            : <p className="text-[13px] text-subtle">They stay saved in this browser, so you can try again.</p>}
        </div>
        <div className="flex gap-2">
          {n > 0 && (
            <Button onClick={claim.add} disabled={pending} aria-busy={pending || undefined}>
              {pending ? 'Adding…' : claim.state === 'idle' ? 'Add to my account' : 'Try again'}
            </Button>
          )}
          <Button variant="outline" onClick={claim.dismiss} disabled={pending}>{n === 0 ? 'Dismiss' : 'Not now'}</Button>
        </div>
      </div>
      {(claim.error || claim.failures.length > 0) && (
        <div className="pl-14 text-[13px] text-destructive max-sm:pl-0" role="alert">
          {claim.error && <p>{claim.error}</p>}
          {claim.failures.length > 0 && <ul>{claim.failures.map((f, i) => <li key={i}>Couldn’t add {f}</li>)}</ul>}
        </div>
      )}
    </Card>
  )
}

/* ─── Page list: data table on desktop, cards on phones ─── */
function StatusBadges({ page }: { page: Page }) {
  const s = statusOf(page)
  return (
    <span className="flex flex-wrap gap-1">
      {s === 'live' && <Badge variant="outline" className="border-ok/30 text-ok"><span className="size-1.5 rounded-full bg-ok" />Live</Badge>}
      {s === 'soon' && <Badge variant="outline" className="border-input">Expiring</Badge>}
      {s === 'expired' && <Badge variant="secondary" className="text-subtle">Expired</Badge>}
      {page.access === 'people' ? <Badge variant="outline" className="border-input"><UsersIcon />Private</Badge> : page.hasPin && <Badge variant="outline" className="border-input"><LockIcon />PIN</Badge>}
    </span>
  )
}

function RowActions({ page, onDelete, start }: { page: Page; onDelete: (p: Page) => void; start?: boolean }) {
  const name = page.title || page.id
  return (
    <div className={cn('flex items-center gap-1', start ? 'justify-start' : 'justify-end')}>
      <CopyButton text={`${origin}/p/${page.id}`} label="Copy link" ariaLabel={`Copy link to ${name}`} />
      <Tooltip>
        <TooltipTrigger render={<a href={`/p/${page.id}`} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name} in a new tab`} className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })} />}>
          <ExternalLinkIcon />
        </TooltipTrigger>
        <TooltipContent>Open</TooltipContent>
      </Tooltip>
      <PageMenu page={page} onDelete={onDelete} />
    </div>
  )
}

function SortHeader({ label, column }: { label: string; column: { getIsSorted: () => false | 'asc' | 'desc'; toggleSorting: (desc?: boolean) => void } }) {
  const s = column.getIsSorted()
  const Icon = s === 'asc' ? ArrowUpIcon : s === 'desc' ? ArrowDownIcon : ArrowUpDownIcon
  return (
    <button type="button" className="-ml-1 inline-flex items-center gap-1 rounded px-1 hover:text-foreground" onClick={() => column.toggleSorting(s === 'asc')}
      aria-label={`Sort by ${label.toLowerCase()}`}>
      {label}<Icon className="size-3.5 opacity-60" />
    </button>
  )
}

function useColumns(onDelete: (p: Page) => void): ColumnDef<Page>[] {
  return useMemo(() => [
    {
      id: 'page',
      header: ({ column }) => <SortHeader label="Page" column={column} />,
      accessorFn: (p) => p.createdAt,
      cell: ({ row: { original: p } }) => (
        <div className="flex min-w-0 items-center gap-3">
          <KindIcon page={p} />
          <div className="min-w-0">
            <a href={`/p/${p.id}`} target="_blank" rel="noopener noreferrer" className={cn('block truncate text-[14px] font-medium hover:underline hover:decoration-input hover:underline-offset-4', isExpired(p) && 'text-muted-foreground')}>
              {p.title || 'Untitled page'}
            </a>
            <p className="truncate text-xs text-subtle"><span className="font-mono">{host}/p/{p.id}</span> · {relativeAge(p.createdAt)}</p>
          </div>
        </div>
      ),
    },
    { id: 'status', header: 'Status', cell: ({ row }) => <StatusBadges page={row.original} />, enableSorting: false },
    {
      id: 'expires',
      header: ({ column }) => <SortHeader label="Expires" column={column} />,
      accessorFn: (p) => expiresMs(p) ?? Number.MAX_SAFE_INTEGER,
      cell: ({ row: { original: p } }) => {
        const e = expiryWords(p)
        return <span title={e.title || undefined} className={cn('whitespace-nowrap text-[13px]', e.tone === 'good' ? 'text-ok' : 'text-muted-foreground')}>{e.text}</span>
      },
    },
    {
      id: 'views',
      header: ({ column }) => <SortHeader label="Views" column={column} />,
      accessorFn: viewsOf,
      cell: ({ row: { original: p } }) => <span className="text-[13px] tabular-nums text-muted-foreground" title={p.reads ? `Stops opening after ${plural(p.reads, 'view')}` : undefined}>{viewsWords(p)}</span>,
    },
    { id: 'size', header: 'Size', cell: ({ row }) => <span className="whitespace-nowrap text-[13px] text-muted-foreground">{sizeWords(row.original.size)}</span>, enableSorting: false },
    { id: 'actions', header: () => <span className="sr-only">Actions</span>, cell: ({ row }) => <RowActions page={row.original} onDelete={onDelete} />, enableSorting: false },
  ], [onDelete])
}

const PINNED = '__pinned__'

function groupLabel(key: string, projects: string[]) {
  if (key === PINNED) return 'Pinned'
  return key !== UNSORTED ? key : projects.length ? 'Not in a project' : 'All pages'
}

function PageList({ pages, projects, onDelete }: { pages: Page[]; projects: string[]; onDelete: (p: Page) => void }) {
  const isMobile = useIsMobile()
  const [sorting, setSorting] = useState<SortingState>([])
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const columns = useColumns(onDelete)
  const table = useReactTable({ data: pages, columns, state: { sorting }, onSortingChange: setSorting, getCoreRowModel: getCoreRowModel(), getSortedRowModel: getSortedRowModel() })
  const rows = table.getRowModel().rows
  const order = projects.length ? [...projects, UNSORTED] : [UNSORTED]
  // Pinned pages first, in a group of their own.
  const groups = [
    { key: PINNED, rows: rows.filter((r) => r.original.pinnedAt) },
    ...order.map((key) => ({ key, rows: rows.filter((r) => r.original.group === key && !r.original.pinnedAt) })),
  ].filter((g) => g.rows.length)
  const toggle = (key: string) => setCollapsed((c) => ({ ...c, [key]: !c[key] }))

  if (isMobile) {
    return (
      <div className="grid gap-3">
        {groups.map((g) => (
          <Card key={g.key} className="gap-0 overflow-visible py-0">
            <GroupToggle label={groupLabel(g.key, projects)} count={g.rows.length} open={!collapsed[g.key]} onClick={() => toggle(g.key)} unsorted={g.key === UNSORTED} pinned={g.key === PINNED} />
            {!collapsed[g.key] && (
              <ul>
                {g.rows.map(({ original: p }) => {
                  const e = expiryWords(p)
                  return (
                    <li key={p.id} className="grid grid-cols-[36px_minmax(0,1fr)] gap-3 border-t border-border px-4 py-4">
                      <KindIcon page={p} />
                      <div className="min-w-0">
                        <a href={`/p/${p.id}`} target="_blank" rel="noopener noreferrer" className="block truncate text-[15px] font-medium">{p.title || 'Untitled page'}</a>
                        <p className="truncate text-xs text-subtle"><span className="font-mono">{host}/p/{p.id}</span> · {relativeAge(p.createdAt)}</p>
                        <div className="mt-2.5 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                          <Fact icon={ClockIcon} className={e.tone === 'good' ? 'text-ok' : ''}>{e.text}</Fact>
                          <Fact icon={p.access === 'people' ? UsersIcon : p.hasPin ? LockIcon : GlobeIcon}>{p.access === 'people' ? 'Only people you choose' : p.hasPin ? 'Needs a PIN' : 'Anyone with the link'}</Fact>
                          <Fact icon={EyeIcon}>{plural(viewsOf(p), 'view')}{p.reads ? ` of ${p.reads.toLocaleString()}` : ''}</Fact>
                          <Fact icon={FileTextIcon}>{sizeWords(p.size)}</Fact>
                        </div>
                        <div className="mt-3"><RowActions page={p} onDelete={onDelete} start /></div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </Card>
        ))}
      </div>
    )
  }

  return (
    <Card className="gap-0 overflow-hidden py-0">
      <Table className="table-fixed">
        <colgroup><col /><col className="w-[150px]" /><col className="w-[150px]" /><col className="w-[90px]" /><col className="w-[84px]" /><col className="w-[200px]" /></colgroup>
        <TableHeader>
          {table.getHeaderGroups().map((hg) => (
            <TableRow key={hg.id} className="hover:bg-transparent">
              {hg.headers.map((h) => (
                <TableHead key={h.id} className="h-10 px-4 text-xs font-medium text-subtle">{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {groups.map((g) => (
            <GroupRows key={g.key} label={groupLabel(g.key, projects)} unsorted={g.key === UNSORTED} pinned={g.key === PINNED} open={!collapsed[g.key]} onToggle={() => toggle(g.key)} count={g.rows.length}>
              {g.rows.map((row) => (
                <PinnableRow key={row.id} page={row.original}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id} className="px-4 py-3">{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </PinnableRow>
              ))}
            </GroupRows>
          ))}
        </TableBody>
      </Table>
    </Card>
  )
}

/** A table row where P pins or unpins the page while focus is inside it. */
function PinnableRow({ page, children }: { page: Page; children: React.ReactNode }) {
  const onKeyDown = usePinKey(page)
  return <TableRow onKeyDown={onKeyDown} className="hover:bg-white/[0.02]">{children}</TableRow>
}

function Fact({ icon: Icon, children, className }: { icon: typeof EyeIcon; children: React.ReactNode; className?: string }) {
  return <span className={cn('inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-background px-2', className)}><Icon className="size-3 opacity-70" />{children}</span>
}

function GroupToggle({ label, count, open, onClick, unsorted, pinned = false }: { label: string; count: number; open: boolean; onClick: () => void; unsorted: boolean; pinned?: boolean }) {
  const Icon = pinned ? PinIcon : unsorted ? FileTextIcon : FolderIcon
  return (
    <button type="button" onClick={onClick} aria-expanded={open} className="flex w-full items-center gap-2.5 px-4 py-3 text-left text-[14px] font-medium hover:bg-white/[0.02]">
      <ChevronRightIcon className={cn('size-4 text-subtle transition-transform', open && 'rotate-90')} />
      <Icon className="size-4 text-subtle" />
      <span className="min-w-0 truncate">{label}</span>
      <Badge variant="outline" className="ml-auto border-input tabular-nums text-muted-foreground">{count}</Badge>
    </button>
  )
}

function GroupRows({ label, count, open, onToggle, unsorted, pinned, children }: { label: string; count: number; open: boolean; onToggle: () => void; unsorted: boolean; pinned?: boolean; children: React.ReactNode }) {
  return (
    <>
      <TableRow className="bg-white/[0.015] hover:bg-white/[0.03]">
        <TableCell colSpan={6} className="p-0"><GroupToggle label={label} count={count} open={open} onClick={onToggle} unsorted={unsorted} pinned={pinned} /></TableCell>
      </TableRow>
      {open && children}
    </>
  )
}

function LoadingGrid() {
  return (
    <div className="grid gap-8" aria-busy="true" aria-label="Loading your pages">
      <Skeleton className="h-36 rounded-3xl" />
      <div className="grid grid-cols-1 gap-x-6 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => <div key={i} className="grid gap-3"><Skeleton className="aspect-[3/2] rounded-xl" /><Skeleton className="h-4 w-2/3" /><Skeleton className="h-3 w-1/3" /></div>)}
      </div>
    </div>
  )
}

/* ─── Delete ─── */
function DeleteDialog({ page, onClose, onDeleted }: { page: Page | null; onClose: () => void; onDeleted: (p: Page) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const name = page?.title || 'Untitled page'
  const confirm = async () => {
    if (!page) return
    setBusy(true); setError('')
    try {
      const res = await mutate('DELETE', '/api/pages/' + page.id)
      if (!res.ok) throw new Error(String(res.status))
      toast.success('Deleted “' + name + '”')
      onDeleted(page)
    } catch {
      setError('That didn’t delete, so the page is still live. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <AlertDialog open={!!page} onOpenChange={(open) => { if (!open && !busy) { setError(''); onClose() } }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete “{name}”?</AlertDialogTitle>
          <AlertDialogDescription>The link stops working for everyone. This can’t be undone.</AlertDialogDescription>
        </AlertDialogHeader>
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant="destructive" className="bg-destructive text-background hover:bg-destructive/85 dark:bg-destructive dark:hover:bg-destructive/85 focus-visible:ring-destructive/40" onClick={confirm} disabled={busy}>
            {busy ? 'Deleting…' : 'Delete page'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/* ─── Empty ─── */
const EXAMPLES = [
  { kind: 'chart', title: 'Q3 performance report', id: 'q3-report', facts: '14 views · 2 days ago' },
  { kind: 'game', title: 'Snake, made with ChatGPT', id: 'snake-v2', facts: '88 views · 5 hours ago' },
  { kind: 'slides', title: 'Parents’ evening slides', id: 'parents-evening', facts: '7 views · yesterday' },
] as const

function Way({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <Card className="gap-3 px-5 py-5">
      <div className="flex items-center gap-2.5">
        <span className="grid size-[26px] shrink-0 place-items-center rounded-lg border border-input bg-background text-[13px] font-medium" aria-hidden="true">{n}</span>
        <h3 className="text-[15px] font-medium">{title}</h3>
      </div>
      {children}
    </Card>
  )
}

function EmptyPages({ onPublished }: { onPublished: () => void }) {
  return (
    <>
      <h1 tabIndex={-1} className="sr-only">Your pages</h1>
      <PublishZone size="hero" title="Put your first page online" description="Drop the file Claude or ChatGPT made for you, or paste the code. You get a link anyone can open, on any phone or laptop." onPublished={onPublished} />

      <section aria-labelledby="ways-title" className="grid gap-4">
        <div>
          <h2 id="ways-title" className="text-subheading font-medium tracking-tight">Three ways to publish</h2>
          <p className="mt-1 text-sm text-muted-foreground">Pick whichever fits how you work. Every page lands here, in your account.</p>
        </div>
        <div className="grid gap-4 lg:grid-cols-3">
          <Way n={1} title="Drop the file here">
            <p className="text-sm text-muted-foreground">Saved a page from Claude, ChatGPT or Gemini? Drag the .html file into the box above, or paste its code. Nothing to set up.</p>
          </Way>
          <Way n={2} title="Ask your chat app">
            <p className="text-sm text-muted-foreground">Add aired to Claude or ChatGPT once, by pasting this link into its settings as a connector. Then just ask: “Publish this as a link.”</p>
            <CopyRow text={CONNECTOR} label="Copy the link for your chat app" />
            <a href="#connect" className="inline-flex items-center gap-2 text-[13px] text-subtle hover:text-foreground"><ClaudeMark className="size-3.5" /><ChatGPTMark className="size-3.5" />Step by step for each app →</a>
            <WatchHow ep={0} className="self-start text-[13px] text-subtle hover:text-foreground hover:no-underline" />
          </Way>
          <Way n={3} title="Ask your coding agent">
            <p className="text-sm text-muted-foreground">Using Claude Code, Cursor or Codex? Run this once in your terminal to teach it to publish, then sign it in with <code className="font-mono text-[13px] text-foreground">npx aired login</code>.</p>
            <CopyRow text="npx skills add progrmoiz/aired -g" label="Copy the setup command" />
            <a href="/docs#install" className="text-[13px] text-subtle hover:text-foreground">Other ways to set it up →</a>
          </Way>
        </div>
      </section>

      <section aria-label="Example of how pages look here">
        <h2 className="text-center text-sm font-medium text-subtle">Your pages will show up here, like this</h2>
        <div className="mt-6 grid grid-cols-1 gap-x-6 gap-y-9 opacity-50 sm:grid-cols-2 lg:grid-cols-3" aria-hidden="true">
          {EXAMPLES.map((x) => (
            <div key={x.id}>
              <div className="overflow-hidden rounded-xl ring-1 ring-hairline"><PageCover kind={x.kind} title={x.title} link={`${host}/p/${x.id}`} /></div>
              <p className="mt-3 truncate px-0.5 text-body font-medium">{x.title}</p>
              <p className="mt-0.5 px-0.5 text-sm text-subtle">{x.facts}</p>
            </div>
          ))}
        </div>
      </section>
    </>
  )
}
