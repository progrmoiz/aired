import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { CopyIcon, DownloadIcon, EllipsisIcon, FileUpIcon, MessageSquareIcon, PencilIcon, PlusIcon, StarIcon, Trash2Icon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { LoadError, ViewHeader } from '@/components/common'
import { Field, NativeSelect } from '@/components/sources/fields'
import { DesignSystemEditor } from '@/components/design-system/editor'
import { cn } from '@/lib/utils'
import {
  type CallResult, type FullSystem, type ListResponse, type LogoOut, type Summary,
  componentCount, dsCall, dsPath, forget, importNotes, loadFull, remember, swatchPicks, typedSlug,
} from '@/lib/design-systems'

// Settings → Design systems (routes/design-systems.ts): several per account,
// one of them the default. #brand lists them; #brand/<slug> opens one.

export function DesignSystemsView({ sub }: { sub: string }) {
  if (sub !== '') return <DesignSystemEditor key={sub} slug={sub} />
  return <DesignSystemList />
}

const open = (slug: string) => { window.location.hash = '#brand/' + encodeURIComponent(slug) }

/** A failed create, import or duplicate: the message, and Go Pro when the plan's limit is the reason. */
function failToast(r: Extract<CallResult<unknown>, { ok: false }>) {
  const url = r.upgradeUrl
  toast.error(r.message, url ? { action: { label: 'Go Pro', onClick: () => { window.location.href = url } } } : undefined)
}

function DesignSystemList() {
  const [list, setList] = useState<ListResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const [full, setFull] = useState<Record<string, FullSystem>>({})
  const [creating, setCreating] = useState(false)
  const [importing, setImporting] = useState(false)
  const [renaming, setRenaming] = useState<Summary | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setFailed(false)
    const r = await dsCall<ListResponse>('GET', '/api/design-systems')
    if (!r.ok) { setFailed(true); return }
    setList(r.data)
    // Each card's swatches come from the full system (cached until it changes).
    const loaded = await Promise.all(r.data.systems.map((s) => loadFull(s)))
    setFull(Object.fromEntries(loaded.filter((s): s is FullSystem => s !== null).map((s) => [s.slug, s])))
  }, [])
  useEffect(() => { void load() }, [load])

  const setDefault = async (slug: string | null) => {
    setBusy(true)
    const r = await dsCall('POST', '/api/design-systems/default', { slug })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    toast.success(slug === null ? 'No default: agents won’t apply one unless asked' : `${slug} is the default`)
    void load()
  }

  const duplicate = async (s: Summary) => {
    setBusy(true)
    const r = await dsCall<{ system: FullSystem }>('POST', dsPath(s.slug, '/duplicate'), {})
    setBusy(false)
    if (!r.ok) { failToast(r); return }
    remember(r.data.system)
    toast.success(`Made ${r.data.system.slug}`)
    void load()
  }

  const remove = async (s: Summary) => {
    if (!window.confirm(`Delete “${s.name}” (${s.slug}), its logos and components? Pages already published keep their look. This can’t be undone.`)) return
    setBusy(true)
    const r = await dsCall('DELETE', dsPath(s.slug))
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    forget(s.slug)
    toast.success(`Deleted ${s.slug}`)
    void load()
  }

  const systems = list?.systems ?? []
  const shared = list?.shared ?? []
  const atLimit = list !== null && systems.length >= list.limit
  // In a team workspace, Viewers can't make systems and only Owners and Admins pick the default.
  const canCreate = list?.can?.create ?? true
  const canDefault = list?.can?.set_default ?? true
  const teamName = list?.workspace?.name ?? null

  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader
        title={teamName !== null ? `${teamName}’s design systems` : 'Design systems'}
        description={<>Brand books your AI tools read before they make a deck, doc or dashboard: a README, colours, type, spacing, logos and small components. Publish with <code className="rounded bg-tint px-1 text-[13px]">brand: "&lt;slug&gt;"</code>, or <code className="rounded bg-tint px-1 text-[13px]">brand: true</code> for the default.{teamName !== null && <> Everyone in {teamName} can use these; team pages use the team’s default.</>}</>}
        action={canCreate ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setImporting(true)} disabled={list === null}><FileUpIcon />Import</Button>
            <Button onClick={() => setCreating(true)} disabled={list === null}><PlusIcon />New design system</Button>
          </div>
        ) : undefined}
      />

      {failed && <LoadError what="your design systems" onRetry={load} />}
      {!failed && list === null && <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="h-44 animate-pulse rounded-xl bg-tint" />)}</div>}

      {list !== null && (
        <>
          {canDefault && <DefaultChoice list={list} busy={busy} onChange={setDefault} />}

          {systems.length === 0 ? (
            <Card className="items-center gap-3 px-6 py-10 text-center">
              <p className="text-[15px] font-medium">No design systems yet</p>
              <p className="max-w-md text-sm text-muted-foreground">{canCreate ? 'Start from aired’s defaults, or import one from a website, a CSS file, a DESIGN.md or a tokens.json.' : `An Owner, Admin or Member of ${teamName ?? 'the team'} can make one.`}</p>
              {canCreate && (
                <div className="flex flex-wrap justify-center gap-2">
                  <Button onClick={() => setCreating(true)}><PlusIcon />New design system</Button>
                  <Button variant="outline" onClick={() => setImporting(true)}><FileUpIcon />Import</Button>
                </div>
              )}
            </Card>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {systems.map((s) => (
                <SystemCard key={s.id} s={s} full={full[s.slug] ?? null} busy={busy} canAdmin={canDefault} canCreate={canCreate} teamDefault={list.default_scope === 'workspace'}
                  onDefault={() => setDefault(s.slug)} onDuplicate={() => duplicate(s)} onRename={() => setRenaming(s)} onDelete={() => remove(s)} />
              ))}
            </div>
          )}
          <p className="text-xs text-subtle">{systems.length} of {list.limit} design system{list.limit === 1 ? '' : 's'} on {teamName !== null ? `${teamName}’s` : 'your'} plan.{atLimit && <> <a href="#billing" className="underline underline-offset-2">Need more?</a></>}</p>

          {shared.length > 0 && (
            <section className="grid gap-3" aria-labelledby="ds-shared">
              <div>
                <h2 id="ds-shared" className="text-[17px] font-medium">Shared with you</h2>
                <p className="text-[13px] text-subtle">Design systems other people shared with your email. Name one by its ref (<code className="font-mono">ds_…</code>) in place of a slug.</p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {shared.map((s) => <SharedCard key={s.id} s={s} />)}
              </div>
            </section>
          )}
        </>
      )}

      <CreateDialog open={creating} onOpenChange={setCreating} />
      <ImportDialog open={importing} onOpenChange={setImporting} />
      <RenameDialog system={renaming} onClose={() => setRenaming(null)} onDone={() => { setRenaming(null); void load() }} />
    </div>
  )
}

function DefaultChoice({ list, busy, onChange }: { list: ListResponse; busy: boolean; onChange: (slug: string | null) => void }) {
  if (list.systems.length === 0) return null
  const current = list.default ?? ''
  const value = list.default_mode === 'none' ? 'none' : list.default !== null ? 'set' : ''
  return (
    <Card className="gap-3 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[15px] font-medium">When an agent doesn’t name one</p>
          <p className="text-[13px] text-subtle">{list.advice}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup aria-label="Default design system" variant="segment" spacing={1} value={value ? [value] : []} disabled={busy}
            onValueChange={(v: unknown[]) => {
              const k = v[0]
              if (k === 'none') onChange(null)
              else if (k === 'set') onChange(current || list.systems[0]!.slug)
            }}
            className="rounded-xl bg-tint p-1">
            <ToggleGroupItem value="set" className="px-3">Use the default</ToggleGroupItem>
            <ToggleGroupItem value="none" className="px-3">No default</ToggleGroupItem>
          </ToggleGroup>
          {value === 'set' && list.systems.length > 1 && (
            <NativeSelect aria-label="Default design system" value={current} disabled={busy} onChange={(e) => onChange(e.target.value)} className="w-44">
              {list.systems.map((s) => <option key={s.slug} value={s.slug}>{s.slug}</option>)}
            </NativeSelect>
          )}
        </div>
      </div>
      {value === 'none' && <p className="text-[13px] text-muted-foreground">No default: agents ask which to use, or apply none.</p>}
    </Card>
  )
}

function SystemCard({ s, full, busy, canAdmin = true, canCreate = true, teamDefault = false, onDefault, onDuplicate, onRename, onDelete }: {
  s: Summary; full: FullSystem | null; busy: boolean
  canAdmin?: boolean; canCreate?: boolean; teamDefault?: boolean
  onDefault: () => void; onDuplicate: () => void; onRename: () => void; onDelete: () => void
}) {
  const theme = full?.tokens.themes[0]?.id ?? s.themes[0] ?? 'light'
  // Role colours first, then the most different others, so a system with many greys still shows its brand colours.
  const swatches = full ? swatchPicks(full.tokens, theme) : []
  const components = componentCount(s, full)
  const logo = s.logo?.light ?? s.logo?.dark ?? null
  return (
    <Card className="gap-3 px-5 py-4">
      <div className="flex items-start gap-3">
        <a href={'#brand/' + encodeURIComponent(s.slug)} aria-hidden="true" tabIndex={-1} className="shrink-0"><LogoTile logo={logo} name={s.name} /></a>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <a href={'#brand/' + encodeURIComponent(s.slug)} className="truncate text-[15px] font-medium hover:underline">{s.name}</a>
            {s.is_default && <Badge variant="secondary">{teamDefault ? 'Team default' : 'Default'}</Badge>}
            {s.share !== 'private' && <Badge variant="outline">{s.share === 'link' ? 'Shared by link' : 'Shared'}</Badge>}
            <CommentCount n={s.comments_open ?? 0} />
          </div>
          <p className="truncate font-mono text-[12px] text-subtle">{s.slug}</p>
        </div>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`More for ${s.name}`} disabled={busy} />}><EllipsisIcon /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44 rounded-xl p-1.5 shadow-pop">
            {canAdmin && !s.is_default && <DropdownMenuItem onClick={onDefault}><StarIcon />Set as default</DropdownMenuItem>}
            {canAdmin && <DropdownMenuItem onClick={onRename}><PencilIcon />Rename</DropdownMenuItem>}
            {canCreate && <DropdownMenuItem onClick={onDuplicate}><CopyIcon />Duplicate</DropdownMenuItem>}
            <DropdownMenuItem render={<a href={dsPath(s.slug, '/export')} download />}><DownloadIcon />Export ZIP</DropdownMenuItem>
            {canAdmin && <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onClick={onDelete}><Trash2Icon />Delete</DropdownMenuItem></>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex h-7 items-center gap-1" aria-label="Colours">
        {swatches.length > 0
          ? swatches.map((c) => <span key={c.name} title={`${c.name} ${c.hex}`} className="h-7 flex-1 rounded-md border border-foreground/15" style={{ background: c.hex }} />)
          : <span className="h-7 flex-1 animate-pulse rounded-md bg-tint" />}
      </div>
      <p className="text-[13px] text-muted-foreground">
        {s.themes.length} theme{s.themes.length === 1 ? '' : 's'} · {s.counts.colors} colours · {s.counts.type_styles} type styles · {components} component{components === 1 ? '' : 's'}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => open(s.slug)}>Open</Button>
        {canAdmin && !s.is_default && <Button size="sm" variant="outline" onClick={onDefault} disabled={busy}>Set as default</Button>}
        <Button size="sm" variant="ghost" nativeButton={false} render={<a href={s.book_url} target="_blank" rel="noopener noreferrer" />}>Brand book</Button>
      </div>
    </Card>
  )
}

/**
 * A system's logo on its card, fitted whole with a little padding. A wordmark
 * (much wider than tall, by its stored size or once it loads) gets a wider
 * tile so it isn't shrunk to a speck.
 */
function LogoTile({ logo, name }: { logo: LogoOut; name: string }) {
  const known = logo !== null && logo.width !== undefined && logo.height !== undefined && logo.height > 0 ? logo.width / logo.height : null
  const [ratio, setRatio] = useState<number | null>(known)
  return (
    <span className={cn('grid h-11 place-items-center overflow-hidden rounded-lg border border-border bg-white p-1.5', ratio !== null && ratio > 1.8 ? 'w-20' : 'w-11')}>
      {logo
        ? <img src={logo.url} alt="" className="size-full object-contain" onLoad={(e) => { const i = e.currentTarget; if (known === null && i.naturalHeight > 0) setRatio(i.naturalWidth / i.naturalHeight) }} />
        : <span className="text-[15px] font-medium text-black/60">{name.trim().charAt(0).toUpperCase() || '·'}</span>}
    </span>
  )
}

/** Open comments on a system's brand book, when there are any. */
function CommentCount({ n }: { n: number }) {
  if (n === 0) return null
  return <span className="inline-flex items-center gap-1 rounded-full bg-tint px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground" title={`${n} open comment${n === 1 ? '' : 's'} on the brand book`}><MessageSquareIcon className="size-3" aria-hidden="true" />{n}</span>
}

/** A system someone else shared with you: open it (editors can change it), or read its brand book. */
function SharedCard({ s }: { s: Summary & { role: 'viewer' | 'editor' } }) {
  const ref = s.ref ?? `ds_${s.id}`
  const logo = s.logo?.light ?? s.logo?.dark ?? null
  return (
    <Card className="gap-3 px-5 py-4">
      <div className="flex items-start gap-3">
        <div aria-hidden="true" className="shrink-0"><LogoTile logo={logo} name={s.name} /></div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-[15px] font-medium">{s.name}</span>
            <Badge variant="outline">{s.role === 'editor' ? 'Can edit' : 'Can view'}</Badge>
            <CommentCount n={s.comments_open ?? 0} />
          </div>
          <p className="truncate font-mono text-[12px] text-subtle">{ref}</p>
        </div>
      </div>
      <p className="text-[13px] text-muted-foreground">{s.themes.length} theme{s.themes.length === 1 ? '' : 's'} · {s.counts.colors} colours · {componentCount(s, null)} components</p>
      <div className="flex flex-wrap gap-2">
        {s.role === 'editor' && <Button size="sm" onClick={() => open(ref)}>Open</Button>}
        <Button size="sm" variant={s.role === 'editor' ? 'ghost' : 'default'} nativeButton={false} render={<a href={s.book_url} target="_blank" rel="noopener noreferrer" />}>Brand book</Button>
      </div>
    </Card>
  )
}

function CreateDialog({ open: isOpen, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [error, setError] = useState('')
  const [upgrade, setUpgrade] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (isOpen) { setName(''); setSlug(''); setError(''); setUpgrade(null) } }, [isOpen])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setError(''); setUpgrade(null)
    const r = await dsCall<{ system: FullSystem }>('POST', '/api/design-systems', { name: name.trim() || 'My brand', ...(slug.replace(/-+$/, '') ? { slug: slug.replace(/-+$/, '') } : {}) })
    setBusy(false)
    if (!r.ok) { setError(r.message); setUpgrade(r.upgradeUrl); return }
    remember(r.data.system)
    onOpenChange(false)
    toast.success(`Made ${r.data.system.name}`)
    open(r.data.system.slug)
  }

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New design system</DialogTitle>
            <DialogDescription>Starts from aired’s defaults: light and dark themes, a type scale, a starter README and five components.</DialogDescription>
          </DialogHeader>
          <Field id="ds-new-name" label="Name">
            <Input id="ds-new-name" autoFocus value={name} maxLength={60} placeholder="Acme" onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field id="ds-new-slug" label="Slug" optional hint="What agents and the CLI call it. Made from the name when left empty.">
            <Input id="ds-new-slug" value={slug} className="font-mono" placeholder={typedSlug(name).replace(/-+$/, '') || 'acme'} onChange={(e) => setSlug(typedSlug(e.target.value))} />
          </Field>
          {error && <p className="text-sm text-destructive" role="alert">{error}{upgrade && <> <a href={upgrade} className="font-medium underline underline-offset-2">Go Pro</a></>}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Making…' : 'Make it'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

type ImportKind = 'auto' | 'css' | 'markdown' | 'tokens'

function ImportDialog({ open: isOpen, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [source, setSource] = useState<'paste' | 'url'>('paste')
  const [text, setText] = useState('')
  const [kind, setKind] = useState<ImportKind>('auto')
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [fileName, setFileName] = useState('')
  const [error, setError] = useState('')
  const [upgrade, setUpgrade] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  useEffect(() => { if (isOpen) { setText(''); setUrl(''); setName(''); setFileName(''); setError(''); setUpgrade(null); setKind('auto') } }, [isOpen])

  const readFile = async (f: File) => {
    if (f.size > 512 * 1024) { setError(`That file is ${Math.ceil(f.size / 1024)} KB; imports can be at most 512 KB.`); return }
    const body = await f.text().catch(() => null)
    if (body === null) { setError('Couldn’t read that file.'); return }
    setText(body); setFileName(f.name); setError('')
    const ext = f.name.toLowerCase().split('.').pop()
    setKind(ext === 'css' ? 'css' : ext === 'md' || ext === 'markdown' ? 'markdown' : ext === 'json' ? 'tokens' : 'auto')
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(''); setUpgrade(null)
    let body: Record<string, unknown>
    if (source === 'url') {
      const u = url.trim()
      if (!/^https?:\/\//i.test(u)) { setError('Paste the website’s full address, starting with https://'); return }
      body = { url: u }
    } else {
      if (text.trim() === '') { setError('Paste some CSS, Markdown or tokens.json first, or choose a file.'); return }
      body = { text, ...(kind !== 'auto' ? { kind } : {}) }
    }
    if (name.trim()) body.name = name.trim()
    setBusy(true)
    const r = await dsCall<{ system: FullSystem; notes?: string[]; warnings?: string[] }>('POST', '/api/design-systems/import', body)
    setBusy(false)
    if (!r.ok) { setError(r.message); setUpgrade(r.upgradeUrl); return }
    remember(r.data.system)
    const notes = [...(r.data.notes ?? []), ...(r.data.warnings ?? [])]
    if (notes.length > 0) importNotes.set(r.data.system.slug, notes)
    onOpenChange(false)
    toast.success(`Imported ${r.data.system.name}`)
    open(r.data.system.slug)
  }

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <form onSubmit={submit} className="grid min-w-0 gap-4">
          <DialogHeader>
            <DialogTitle>Import a design system</DialogTitle>
            <DialogDescription>From CSS (custom properties), a DESIGN.md, a tokens.json, or a brand’s website. You can fix anything it gets wrong afterwards.</DialogDescription>
          </DialogHeader>
          <ToggleGroup aria-label="Import from" variant="segment" spacing={1} value={[source]} onValueChange={(v: unknown[]) => { const k = v[0]; if (k === 'paste' || k === 'url') setSource(k) }} className="w-full rounded-xl bg-tint p-1">
            <ToggleGroupItem value="paste">Paste or upload</ToggleGroupItem>
            <ToggleGroupItem value="url">Website</ToggleGroupItem>
          </ToggleGroup>
          {source === 'paste' ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => file.current?.click()}><FileUpIcon />Choose a file</Button>
                <span className="min-w-0 truncate text-[13px] text-subtle">{fileName || '.css, .md or .json, up to 512 KB'}</span>
                <NativeSelect aria-label="What it is" value={kind} onChange={(e) => setKind(e.target.value as ImportKind)} className="ml-auto w-40">
                  <option value="auto">Detect</option>
                  <option value="css">CSS</option>
                  <option value="markdown">DESIGN.md</option>
                  <option value="tokens">tokens.json</option>
                </NativeSelect>
                <input ref={file} type="file" accept=".css,.md,.markdown,.json,.txt,text/css,text/markdown,application/json,text/plain" className="sr-only" tabIndex={-1} aria-hidden="true"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void readFile(f); e.target.value = '' }} />
              </div>
              <Textarea aria-label="CSS, Markdown or tokens.json" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false}
                placeholder={':root {\n  --color-primary: #4f46e5;\n  --font-body: Inter;\n}'} className="max-h-72 min-h-40 font-mono text-[12px] field-sizing-fixed" />
            </>
          ) : (
            <Field id="ds-import-url" label="Website" hint="aired reads its colours, fonts and logo from the home page.">
              <Input id="ds-import-url" type="url" inputMode="url" value={url} placeholder="https://example.com" onChange={(e) => setUrl(e.target.value)} />
            </Field>
          )}
          <Field id="ds-import-name" label="Name" optional hint="Taken from what’s imported when left empty.">
            <Input id="ds-import-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </Field>
          {error && <p className="text-sm text-destructive" role="alert">{error}{upgrade && <> <a href={upgrade} className="font-medium underline underline-offset-2">Go Pro</a></>}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Importing…' : 'Import'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function RenameDialog({ system, onClose, onDone }: { system: Summary | null; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (system) { setName(system.name); setSlug(system.slug); setError('') } }, [system])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!system) return
    const body: Record<string, unknown> = {}
    if (name.trim() && name.trim() !== system.name) body.name = name.trim()
    const s = slug.replace(/-+$/, '')
    if (s && s !== system.slug) body.new_slug = s
    if (Object.keys(body).length === 0) { onClose(); return }
    setBusy(true); setError('')
    const r = await dsCall<{ system: FullSystem }>('PATCH', dsPath(system.slug), body)
    setBusy(false)
    if (!r.ok) { setError(r.message); return }
    forget(system.slug)
    remember(r.data.system)
    toast.success('Renamed')
    onDone()
  }

  return (
    <Dialog open={system !== null} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename</DialogTitle>
            <DialogDescription>Changing the slug changes what agents and the CLI call it; pages already published keep their look.</DialogDescription>
          </DialogHeader>
          <Field id="ds-rename-name" label="Name"><Input id="ds-rename-name" autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
          <Field id="ds-rename-slug" label="Slug"><Input id="ds-rename-slug" value={slug} className="font-mono" onChange={(e) => setSlug(typedSlug(e.target.value))} /></Field>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
