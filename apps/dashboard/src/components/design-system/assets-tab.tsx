// The design system editor's Assets tab: the two logos, asset groups (drop or
// upload files, tile size, a README each, order, rename, delete), uploaded
// fonts (with the "I have the right" box), and tokens.css. Files are saved as
// soon as they're dropped; nothing here waits for a Save button.

import { workspaceHeader } from '@/lib/api'
import { useRef, useState, type DragEvent, type ReactNode } from 'react'
import { toast } from 'sonner'
import { ArrowDownIcon, ArrowUpIcon, FileIcon, FileTextIcon, FilmIcon, ImageUpIcon, MoonIcon, PlusIcon, SunIcon, Trash2Icon, TypeIcon, UploadIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { CopyButton } from '@/components/common'
import { Field, NativeSelect } from '@/components/sources/fields'
import { Section } from '@/components/design-system/fields'
import { cn } from '@/lib/utils'
import { dsCall, dsPath, toResult, type FullSystem, type LogoOut } from '@/lib/design-systems'
import {
  TILES, cleanGroup, cleanName, deleteFile, guessFont, saveGroups, sizeText, uploadFile,
  type AssetGroupOut, type FilesResponse, type StoredFile, type Tile,
} from '@/lib/design-files'

const FONT_RE = /\.(woff2|woff|ttf|otf)$/i
/** Files made for dark backgrounds (white ink), by name: logo-dark.svg, mark_white.png, wordmark.inverse.svg … */
const DARK_FILE_RE = /(^|[-_.])(dark|white|inverse|on-dark|reversed)([-_.]|$)/i
type Ground = 'light' | 'dark'
const GROUNDS: Record<Ground | 'auto', string> = {
  // The usual tile: a faint check in the dashboard's own ink.
  auto: 'bg-[repeating-conic-gradient(color-mix(in_srgb,currentColor_8%,transparent)_0_25%,transparent_0_50%)]',
  light: 'bg-[repeating-conic-gradient(#e9e9ec_0_25%,#ffffff_0_50%)]',
  dark: 'bg-[repeating-conic-gradient(#26262a_0_25%,#18181b_0_50%)]',
}
/** The ground a group's tiles were last flipped to, kept in this browser only. */
const groundKey = (slug: string, group: string) => `aired-ds-ground:${slug}:${group}`
function readGround(slug: string, group: string): Ground | null {
  try { const v = localStorage.getItem(groundKey(slug, group)); return v === 'light' || v === 'dark' ? v : null } catch { return null }
}
function writeGround(slug: string, group: string, g: Ground | null) {
  try { if (g === null) localStorage.removeItem(groundKey(slug, group)); else localStorage.setItem(groundKey(slug, group), g) } catch { /* private window: it just isn't remembered */ }
}
const ASSET_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.svg,video/mp4,video/webm,application/pdf,.md,.json,.csv,.txt'

/** `path`: the system's slug, or a shared one's ds_ reference (what the API takes). */
export function AssetsTab({ system, path, onSystem, files, reload }: { system: FullSystem; path: string; onSystem: (s: FullSystem) => void; files: FilesResponse | null; reload: () => Promise<void> }) {
  return (
    <>
      <LogosSection system={system} path={path} onSystem={onSystem} />
      <GroupsSection slug={path} files={files} reload={reload} />
      <FontsSection slug={path} files={files} reload={reload} />
      <Section title="tokens.css" description="Every token as a CSS variable, with a block per theme, and @font-face for your uploaded fonts. HTML pages published with this system get these variables."
        action={<CopyButton text={system.tokens_css} label="Copy" />}>
        <pre className="max-h-72 overflow-auto rounded-lg bg-tint p-3 text-[12px] leading-relaxed whitespace-pre-wrap break-all">{system.tokens_css}</pre>
      </Section>
    </>
  )
}

// --- Logos (stored as they always were; shown first, as the Logos group) ---------------------

function LogoSlot({ variant, logo, onUpload, onRemove, busy }: { variant: 'light' | 'dark'; logo: LogoOut; onUpload: (f: File) => void; onRemove: () => void; busy: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const dark = variant === 'dark'
  return (
    <div className="grid gap-2">
      <p className="text-sm font-medium">{dark ? 'Logo for dark backgrounds' : 'Logo for light backgrounds'}</p>
      <div className={'flex h-28 items-center justify-center rounded-xl border border-border ' + (dark ? 'bg-[#111113]' : 'bg-white')}>
        {logo ? <img src={logo.url} alt="" className="max-h-16 max-w-[80%] object-contain" /> : <span className={'text-xs ' + (dark ? 'text-white/50' : 'text-black/40')}>No logo</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()}><ImageUpIcon />{logo ? 'Replace' : 'Upload'}</Button>
        {logo && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onRemove}><Trash2Icon />Remove</Button>}
      </div>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,.svg" className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) onUpload(f); e.target.value = '' }} />
    </div>
  )
}

function LogosSection({ system, path, onSystem }: { system: FullSystem; path: string; onSystem: (s: FullSystem) => void }) {
  const [busy, setBusy] = useState(false)
  const upload = async (variant: 'light' | 'dark', file: File) => {
    if (file.size > 100 * 1024) { toast.error(`That file is ${Math.ceil(file.size / 1024)} KB; logos can be at most 100 KB.`); return }
    setBusy(true)
    try {
      const res = await fetch(dsPath(path, `/logo/${variant}`), { method: 'PUT', credentials: 'same-origin', headers: { 'X-Aired-Request': '1', 'Content-Type': file.type || 'application/octet-stream', ...workspaceHeader() }, body: file })
      const r = await toResult<{ system: FullSystem }>(res)
      if (!r.ok) { toast.error(r.message); return }
      onSystem(r.data.system)
      toast.success('Logo saved')
    } catch {
      toast.error('Could not upload the logo. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const remove = async (variant: 'light' | 'dark') => {
    setBusy(true)
    const r = await dsCall<{ system: FullSystem }>('DELETE', dsPath(path, `/logo/${variant}`))
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    onSystem(r.data.system)
  }
  return (
    <Section title="Logos" description="The logo aired draws on decks and docs. PNG, JPEG, WebP or SVG, up to 100 KB. SVGs are cleaned: scripts, links and anything that loads from elsewhere are removed.">
      <div className="grid gap-4 sm:grid-cols-2">
        <LogoSlot variant="light" logo={system.logo?.light ?? null} busy={busy} onUpload={(f) => upload('light', f)} onRemove={() => remove('light')} />
        <LogoSlot variant="dark" logo={system.logo?.dark ?? null} busy={busy} onUpload={(f) => upload('dark', f)} onRemove={() => remove('dark')} />
      </div>
    </Section>
  )
}

// --- Asset groups ----------------------------------------------------------------------------

/** Upload files one after another into a group, saying how it went once. */
async function uploadAll(slug: string, group: string, list: File[], limits: FilesResponse['limits'] | undefined): Promise<number> {
  let done = 0
  for (const f of list) {
    if (FONT_RE.test(f.name)) { toast.error(`${f.name} is a font: add it under Fonts, below.`); continue }
    if (limits && f.size > limits.file_bytes) { toast.error(`${f.name} is ${sizeText(f.size)}; files can be at most ${sizeText(limits.file_bytes)}.`); continue }
    const r = await uploadFile(slug, cleanName(f.name), f, { group, kind: 'asset' })
    if (!r.ok) { toast.error(`${f.name}: ${r.message}`); continue }
    done++
  }
  if (done > 0) toast.success(done === 1 ? 'File added' : `${done} files added`)
  return done
}

function DropTarget({ onFiles, children, className, label }: { onFiles: (files: File[]) => void; children: ReactNode; className?: string; label: string }) {
  const [over, setOver] = useState(false)
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); const list = [...(e.dataTransfer?.files ?? [])]; if (list.length > 0) onFiles(list) }
  return (
    <div aria-label={label} onDragOver={(e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); setOver(true) } }} onDragLeave={() => setOver(false)} onDrop={drop}
      className={cn('rounded-xl transition-colors', over && 'bg-[color-mix(in_srgb,var(--mark)_10%,transparent)] outline-2 outline-dashed outline-mark', className)}>
      {children}
    </div>
  )
}

function GroupsSection({ slug, files, reload }: { slug: string; files: FilesResponse | null; reload: () => Promise<void> }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const groups = files?.asset_groups ?? []
  const assets = (files?.files ?? []).filter((f) => f.kind === 'asset')

  const save = async (next: Array<{ name: string; tile: Tile; readme: string | null; from?: string }>, done?: string) => {
    setBusy(true)
    const r = await saveGroups(slug, next)
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return false }
    await reload()
    if (done) toast.success(done)
    return true
  }
  const list = () => groups.map((g) => ({ name: g.name, tile: g.tile, readme: g.readme }))
  const add = async () => {
    const n = cleanGroup(name).trim()
    if (n === '') return
    if (groups.some((g) => g.name.toLowerCase() === n.toLowerCase())) { toast.error(`There's already a group called ${n}.`); return }
    if (await save([...list(), { name: n, tile: 'm', readme: null }])) setName('')
  }
  const move = (i: number, d: -1 | 1) => { const next = list(); const [g] = next.splice(i, 1); next.splice(i + d, 0, g!); void save(next) }
  const change = (i: number, patch: Partial<{ name: string; tile: Tile; readme: string | null }>, done?: string) => {
    const next = list().map((g, j) => (j === i ? { ...g, ...patch, ...(patch.name !== undefined && patch.name !== g.name ? { from: g.name } : {}) } : g))
    return save(next, done)
  }
  const removeGroup = async (i: number) => {
    const g = groups[i]!
    const inIt = assets.filter((f) => f.group === g.name)
    if (inIt.length > 0 && !window.confirm(`Delete the group ${g.name} and its ${inIt.length} file${inIt.length === 1 ? '' : 's'}? This can't be undone.`)) return
    setBusy(true)
    for (const f of inIt) await deleteFile(slug, f.path)
    setBusy(false)
    await save(list().filter((_, j) => j !== i), 'Group deleted')
  }

  return (
    <Section title="Asset groups" description="Logos, icons, images, video and documents, in groups. Drop files on a group or upload them. Images show as tiles in the brand book at the group's size; other files as downloads.">
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void add() }}>
        <Input aria-label="New group name" value={name} maxLength={40} placeholder="Icons" className="w-56" onChange={(e) => setName(cleanGroup(e.target.value))} />
        <Button type="submit" variant="outline" disabled={busy || cleanGroup(name).trim() === ''}><PlusIcon />New group</Button>
        {files && <span className="ml-auto self-center text-xs text-subtle tabular-nums">{files.usage.files.toLocaleString()} of {files.limits.files.toLocaleString()} files · {sizeText(files.usage.bytes)} of {sizeText(files.limits.total_bytes)}</span>}
      </form>
      {files === null && <div className="h-24 animate-pulse rounded-xl bg-tint" />}
      {files !== null && groups.length === 0 && <p className="text-[13px] text-subtle">No groups yet. Make one, like Icons or Photography, then add files to it.</p>}
      <div className="grid gap-4">
        {groups.map((g, i) => (
          <GroupCard key={g.name} slug={slug} group={g} files={assets.filter((f) => f.group === g.name)} busy={busy} first={i === 0} last={i === groups.length - 1}
            limits={files?.limits} reload={reload} onMove={(d) => move(i, d)} onChange={(p, done) => change(i, p, done)} onDelete={() => removeGroup(i)} />
        ))}
      </div>
    </Section>
  )
}

function fileIcon(f: StoredFile) {
  if (f.type.startsWith('video/')) return <FilmIcon className="size-6 text-subtle" />
  if (f.type.startsWith('text/') || f.type === 'application/json') return <FileTextIcon className="size-6 text-subtle" />
  return <FileIcon className="size-6 text-subtle" />
}

function GroupCard({ slug, group, files, busy, first, last, limits, reload, onMove, onChange, onDelete }: {
  slug: string; group: AssetGroupOut; files: StoredFile[]; busy: boolean; first: boolean; last: boolean; limits: FilesResponse['limits'] | undefined
  reload: () => Promise<void>; onMove: (d: -1 | 1) => void; onChange: (p: Partial<{ name: string; tile: Tile; readme: string | null }>, done?: string) => Promise<boolean>; onDelete: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [title, setTitle] = useState(group.name)
  const [readme, setReadme] = useState(group.readme ?? '')
  const [uploading, setUploading] = useState(false)
  // null: each tile picks its own ground from its file name (white-ink files get a dark one).
  const [ground, setGround] = useState<Ground | null>(() => readGround(slug, group.name))
  const flip = (g: Ground | null) => { setGround(g); writeGround(slug, group.name, g) }
  const hasImages = files.some((f) => f.type.startsWith('image/'))
  const put = async (list: File[]) => { setUploading(true); await uploadAll(slug, group.name, list, limits); setUploading(false); await reload() }
  const remove = async (f: StoredFile) => {
    const r = await deleteFile(slug, f.path)
    if (!r.ok) { toast.error(r.message); return }
    await reload()
  }
  const rename = () => { const n = cleanGroup(title).trim(); if (n === '' || n === group.name) { setTitle(group.name); return } void onChange({ name: n }, 'Group renamed') }
  const size = group.tile === 'l' ? 'grid-cols-1' : group.tile === 'm' ? 'grid-cols-[repeat(auto-fill,minmax(10rem,1fr))]' : group.tile === 's' ? 'grid-cols-[repeat(auto-fill,minmax(7rem,1fr))]' : 'grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))]'

  return (
    <DropTarget label={`Drop files into ${group.name}`} onFiles={(l) => void put(l)} className="border border-border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Group name" value={title} maxLength={40} className="h-8 w-48 font-medium" onChange={(e) => setTitle(cleanGroup(e.target.value))} onBlur={rename} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} />
        <span className="text-xs text-subtle">{files.length} file{files.length === 1 ? '' : 's'}</span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {hasImages && (
            <ToggleGroup aria-label={`Tile background for ${group.name}`} variant="segment" spacing={1} value={ground ? [ground] : []}
              onValueChange={(v: unknown[]) => { const k = v[0]; flip(k === 'light' || k === 'dark' ? k : null) }} className="rounded-lg bg-tint p-0.5"
              title="The background behind the pictures. Pick neither and files named dark or white get a dark one.">
              <ToggleGroupItem value="light" className="h-7 px-2" aria-label="Light background"><SunIcon /></ToggleGroupItem>
              <ToggleGroupItem value="dark" className="h-7 px-2" aria-label="Dark background"><MoonIcon /></ToggleGroupItem>
            </ToggleGroup>
          )}
          <ToggleGroup aria-label={`Tile size for ${group.name}`} variant="segment" spacing={1} value={[group.tile]} disabled={busy}
            onValueChange={(v: unknown[]) => { const k = v[0]; if (typeof k === 'string' && k !== group.tile) void onChange({ tile: k as Tile }) }} className="rounded-lg bg-tint p-0.5">
            {TILES.map((t) => <ToggleGroupItem key={t.value} value={t.value} className="h-7 px-2.5 text-xs" aria-label={`Tile size ${t.label}`}>{t.label}</ToggleGroupItem>)}
          </ToggleGroup>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Move up" disabled={busy || first} onClick={() => onMove(-1)}><ArrowUpIcon /></Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Move down" disabled={busy || last} onClick={() => onMove(1)}><ArrowDownIcon /></Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete the group ${group.name}`} disabled={busy} onClick={onDelete}><Trash2Icon /></Button>
        </div>
      </div>
      {files.length > 0 && (
        <ul className={cn('mt-3 grid gap-2', size)}>
          {files.map((f) => (
            <li key={f.path} className="group/tile relative grid min-w-0 gap-1 rounded-lg border border-border bg-card p-1.5">
              <div className={cn('flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md bg-[length:14px_14px]', GROUNDS[ground ?? (DARK_FILE_RE.test(f.path.slice(f.path.lastIndexOf('/') + 1)) ? 'dark' : 'auto')])}>
                {f.type.startsWith('image/') ? <img src={f.url} alt="" loading="lazy" className="max-h-full max-w-full object-contain" /> : fileIcon(f)}
              </div>
              {group.tile !== 'xs' && <p className="truncate px-0.5 text-[11px] text-muted-foreground" title={f.path}>{f.path.slice(f.path.lastIndexOf('/') + 1)} · {sizeText(f.size)}</p>}
              <Button type="button" variant="secondary" size="icon-xs" aria-label={`Delete ${f.path}`} className="absolute top-2 right-2 opacity-0 group-hover/tile:opacity-100 focus-visible:opacity-100" onClick={() => void remove(f)}><Trash2Icon /></Button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={uploading} onClick={() => input.current?.click()}><UploadIcon />{uploading ? 'Uploading…' : 'Upload files'}</Button>
        <span className="text-xs text-subtle">or drop them here. PNG, JPEG, GIF, WebP, SVG, MP4, WebM, PDF, Markdown, JSON, CSV or text.</span>
      </div>
      <input ref={input} type="file" multiple accept={ASSET_ACCEPT} className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => { const l = [...(e.target.files ?? [])]; e.target.value = ''; if (l.length > 0) void put(l) }} />
      <div className="mt-3 grid gap-1.5">
        <label className="text-xs font-medium text-muted-foreground" htmlFor={`readme-${group.name}`}>Usage notes <span className="font-normal text-subtle">(Markdown, shown above the group in the brand book)</span></label>
        <Textarea id={`readme-${group.name}`} value={readme} rows={2} placeholder="Use the mark at 24 px or larger. Its ink is #111113." className="text-[13px]" onChange={(e) => setReadme(e.target.value)} />
        {readme !== (group.readme ?? '') && (
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy} onClick={() => void onChange({ readme: readme.trim() === '' ? null : readme }, 'Notes saved')}>Save notes</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setReadme(group.readme ?? '')}>Discard</Button>
          </div>
        )}
      </div>
    </DropTarget>
  )
}

// --- Fonts ---------------------------------------------------------------------------------

function FontsSection({ slug, files, reload }: { slug: string; files: FilesResponse | null; reload: () => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null)
  const [picked, setPicked] = useState<File | null>(null)
  const fonts = (files?.files ?? []).filter((f) => f.kind === 'font')
  const remove = async (f: StoredFile) => {
    if (!window.confirm(`Delete ${f.path}? Type styles that use ${f.font?.family ?? 'it'} fall back to a system font.`)) return
    const r = await deleteFile(slug, f.path)
    if (!r.ok) { toast.error(r.message); return }
    await reload()
  }
  return (
    <Section title="Fonts" description={`Your own font files: WOFF2, WOFF, TTF or OTF, up to ${sizeText(files?.limits.font_bytes ?? 2 * 1024 * 1024)} each. They show up in the Typography font pickers, and tokens.css gets @font-face for them.`}
      action={<Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()}><TypeIcon />Upload font</Button>}>
      <DropTarget label="Drop a font file" onFiles={(l) => { const f = l.find((x) => FONT_RE.test(x.name)); if (f) setPicked(f); else toast.error('That isn’t a WOFF2, WOFF, TTF or OTF file.') }}>
        {fonts.length === 0
          ? <p className="rounded-xl border border-dashed border-border px-4 py-5 text-[13px] text-subtle">No fonts uploaded. Drop a font file here, or pick one from Google Fonts in Typography.</p>
          : (
            <ul className="grid gap-2 sm:grid-cols-2">
              {fonts.map((f) => (
                <li key={f.path} className="flex min-w-0 items-center gap-3 rounded-xl border border-border p-3">
                  <span className="shrink-0 text-[28px] leading-none" style={{ fontFamily: `"${(f.font?.family ?? '').replace(/["\\]/g, '')}", system-ui`, fontWeight: Number((f.font?.weight ?? '400').split(' ')[0]), fontStyle: f.font?.style ?? 'normal' }}>Aa</span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{f.font?.family ?? 'Font'}</p>
                    <p className="truncate text-xs text-subtle">{f.font?.weight} · {f.font?.style} · {f.path.slice(6)} · {sizeText(f.size)}</p>
                  </div>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete ${f.path}`} onClick={() => void remove(f)}><Trash2Icon /></Button>
                </li>
              ))}
            </ul>
          )}
      </DropTarget>
      <input ref={input} type="file" accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf" className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setPicked(f) }} />
      <FontUploadDialog slug={slug} file={picked} limit={files?.limits.font_bytes ?? 2 * 1024 * 1024} onClose={() => setPicked(null)} onDone={reload} />
    </Section>
  )
}

function FontUploadDialog({ slug, file, limit, onClose, onDone }: { slug: string; file: File | null; limit: number; onClose: () => void; onDone: () => Promise<void> }) {
  const [family, setFamily] = useState('')
  const [weight, setWeight] = useState('400')
  const [style, setStyle] = useState<'normal' | 'italic'>('normal')
  const [rights, setRights] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [forFile, setForFile] = useState<File | null>(null)
  if (file !== forFile) {
    // A new file: fill the form from its name (the server reads the font's own name table too).
    setForFile(file)
    if (file) { const g = guessFont(file.name); setFamily(g.family); setWeight(g.weight); setStyle(g.style); setRights(false); setError('') }
  }
  const tooBig = file !== null && file.size > limit
  const submit = async () => {
    if (!file || !rights || tooBig) return
    setBusy(true)
    const r = await uploadFile(slug, cleanName(file.name), file, { kind: 'font', rights: 'yes', ...(family.trim() ? { family: family.trim() } : {}), weight, style })
    setBusy(false)
    if (!r.ok) { setError(r.message); return }
    toast.success(`${r.data.font?.family ?? 'Font'} added`)
    await onDone()
    onClose()
  }
  return (
    <Dialog open={file !== null} onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent className="gap-5 rounded-2xl p-6 sm:max-w-[480px]">
        <DialogHeader>
          <DialogTitle className="text-lg font-medium tracking-tight">Upload a font</DialogTitle>
          <DialogDescription>{file?.name} · {sizeText(file?.size ?? 0)}</DialogDescription>
        </DialogHeader>
        {tooBig && <p className="text-sm text-destructive" role="alert">That file is over {sizeText(limit)}. Use WOFF2, or a smaller set of characters.</p>}
        <div className="grid gap-3">
          <Field id="font-family" label="Family"><Input id="font-family" value={family} maxLength={60} placeholder="Read from the file" onChange={(e) => setFamily(e.target.value.replace(/[^A-Za-z0-9 -]+/g, ''))} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field id="font-weight" label="Weight">
              <NativeSelect id="font-weight" value={weight} onChange={(e) => setWeight(e.target.value)} className="w-full">
                {['100', '200', '300', '400', '500', '600', '700', '800', '900', '100 900'].map((w) => <option key={w} value={w}>{w === '100 900' ? 'Variable (100 to 900)' : w}</option>)}
              </NativeSelect>
            </Field>
            <Field id="font-style" label="Style">
              <NativeSelect id="font-style" value={style} onChange={(e) => setStyle(e.target.value === 'italic' ? 'italic' : 'normal')} className="w-full">
                <option value="normal">Normal</option>
                <option value="italic">Italic</option>
              </NativeSelect>
            </Field>
          </div>
          <label className="flex items-start gap-2.5 rounded-lg bg-tint px-3 py-2.5 text-[13px]">
            <input type="checkbox" className="mt-0.5 size-4 accent-foreground" checked={rights} onChange={(e) => setRights(e.target.checked)} />
            <span>I have the right to use this font on the web. <span className="text-subtle">Google Fonts and other open fonts allow it; for a paid font, check its licence covers web use.</span></span>
          </label>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        </div>
        <DialogFooter className="-mx-6 -mb-6 rounded-b-2xl border-t border-hairline bg-tint px-6 py-4">
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={() => void submit()} disabled={busy || !rights || tooBig}>{busy ? 'Uploading…' : 'Upload font'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
