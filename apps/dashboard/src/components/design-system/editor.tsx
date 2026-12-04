// One design system's editor (#brand/<slug>), in tabs like Claude's design
// system viewer. The whole system is one draft, so the sample deck/doc can
// show unsaved changes from every tab; each tab's Save PATCHes only its own
// family and takes back what the server kept.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeftIcon, BookOpenIcon, DownloadIcon, ImageUpIcon, StarIcon, Trash2Icon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { CopyButton, CopyRow, LoadError } from '@/components/common'
import { Field, NativeSelect } from '@/components/sources/fields'
import { SaveBar, Section, type SaveState } from '@/components/design-system/fields'
import { ColorsTab, SpacingTab, TypeTab } from '@/components/design-system/token-tabs'
import { ComponentsTab, compKey, type CompDraft } from '@/components/design-system/components-tab'
import { HistoryTab } from '@/components/design-system/history-tab'
import { relativeAge } from '@/lib/format'
import {
  dsCall, dsPath, googleFontsHrefs, importNotes, remember, toResult,
  type FontList, type FullSystem, type LogoOut, type Tokens,
} from '@/lib/design-systems'

type Family = 'overview' | 'colors' | 'type' | 'spacing' | 'components'
type Tab = Family | 'assets' | 'preview' | 'history'

type Draft = { name: string; footer: string; readme: string; tokens: Tokens; components: CompDraft[] }

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T

function draftOf(s: FullSystem): Draft {
  return {
    name: s.name,
    footer: s.tokens.footer ?? '',
    readme: s.readme ?? '',
    tokens: clone(s.tokens),
    components: s.components.map((c) => ({ key: compKey(), name: c.name, group: c.group, html: c.html, css: c.css, usage: c.usage, height: c.height })),
  }
}

/** What a tab's Save sends. */
function payload(d: Draft, f: Family): Record<string, unknown> {
  const t = d.tokens
  switch (f) {
    case 'overview': return { name: d.name.trim() || 'My brand', footer: d.footer.trim() === '' ? null : d.footer, readme: d.readme.trim() === '' ? null : d.readme }
    case 'colors': return { themes: t.themes, colors: t.colors.map((c) => ({ ...c, name: c.name.replace(/[-_.]+$/, '') })), roles: t.roles }
    case 'type': return { families: t.families, type: t.type.map((s) => ({ ...s, name: s.name.replace(/[-_.]+$/, '') })), fonts: t.fonts }
    case 'spacing': return { spacing: t.spacing, radii: t.radii, shadows: t.shadows, extras: t.extras }
    case 'components': return { components: d.components.map(({ key: _k, ...c }) => c) }
  }
}

/** Takes one family from `from` into `into`, leaving the others' unsaved edits alone. */
function merge(into: Draft, from: Draft, f: Family): Draft {
  switch (f) {
    case 'overview': return { ...into, name: from.name, footer: from.footer, readme: from.readme }
    case 'colors': {
      // Renaming, adding or removing a theme moves per-theme spacing, radius and shadow values too.
      const themesMoved = JSON.stringify(into.tokens.themes.map((t) => t.id)) !== JSON.stringify(from.tokens.themes.map((t) => t.id))
      return { ...into, tokens: { ...into.tokens, themes: from.tokens.themes, colors: from.tokens.colors, roles: from.tokens.roles, ...(themesMoved ? { spacing: from.tokens.spacing, radii: from.tokens.radii, shadows: from.tokens.shadows } : {}) } }
    }
    case 'type': return { ...into, tokens: { ...into.tokens, families: from.tokens.families, font_files: from.tokens.font_files, type: from.tokens.type, fonts: from.tokens.fonts } }
    case 'spacing': return { ...into, tokens: { ...into.tokens, spacing: from.tokens.spacing, radii: from.tokens.radii, shadows: from.tokens.shadows, extras: from.tokens.extras } }
    case 'components': return { ...into, components: from.components }
  }
}

const same = (a: Draft, b: Draft, f: Family) => JSON.stringify(payload(a, f)) === JSON.stringify(payload(b, f))
const FAMILIES: Family[] = ['overview', 'colors', 'type', 'spacing', 'components']

export function DesignSystemEditor({ slug }: { slug: string }) {
  const [saved, setSaved] = useState<FullSystem | null>(null)
  const [base, setBase] = useState<Draft | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error' | 'missing'>('loading')
  const [fonts, setFonts] = useState<FontList | null>(null)
  const [tab, setTab] = useState<Tab>('overview')
  const [saving, setSaving] = useState<Family | null>(null)
  const [saveState, setSaveState] = useState<Partial<Record<Family, SaveState>>>({})
  // Each tab's optional "Describe this change", sent with its Save (the history shows it).
  const [notes, setNotes] = useState<Partial<Record<Family, string>>>({})
  const [importNotesShown] = useState<string[]>(() => { const n = importNotes.get(slug) ?? []; importNotes.delete(slug); return n })

  const adopt = useCallback((s: FullSystem) => {
    remember(s)
    setSaved(s)
    const d = draftOf(s)
    setBase(d)
    return d
  }, [])

  const load = useCallback(async () => {
    setStatus('loading')
    const r = await dsCall<{ system: FullSystem }>('GET', dsPath(slug))
    if (!r.ok) { setStatus(r.status === 404 ? 'missing' : 'error'); return }
    setDraft(adopt(r.data.system))
    setStatus('ready')
  }, [slug, adopt])
  useEffect(() => { void load() }, [load])
  useEffect(() => { fetch('/api/brand/fonts').then((r) => r.json()).then((f: FontList) => setFonts(f)).catch(() => {}) }, [])

  // Type samples draw in the fonts they name: aired's list in one link, any other Google family in its own.
  const fontsHrefs = useMemo(() => {
    if (!draft) return ''
    const t = draft.tokens
    return googleFontsHrefs([t.fonts.heading, t.fonts.body, t.fonts.mono, ...t.type.map((s) => s.family), ...t.families.map((f) => f.key)], fonts, t.families, t.font_files.map((f) => f.family)).join('\n')
  }, [draft, fonts])
  useEffect(() => {
    if (!fontsHrefs) return
    const links = fontsHrefs.split('\n').map((href) => {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = href
      link.referrerPolicy = 'no-referrer'
      document.head.appendChild(link)
      return link
    })
    return () => links.forEach((l) => l.remove())
  }, [fontsHrefs])

  const dirty = useMemo(() => {
    const out: Partial<Record<Family, boolean>> = {}
    if (draft && base) for (const f of FAMILIES) out[f] = !same(draft, base, f)
    return out
  }, [draft, base])
  const anyDirty = FAMILIES.some((f) => dirty[f])
  useEffect(() => {
    if (!anyDirty) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [anyDirty])

  const save = async (f: Family) => {
    if (!draft) return
    setSaving(f)
    setSaveState((s) => ({ ...s, [f]: null }))
    const note = (notes[f] ?? '').trim()
    const body = { ...payload(draft, f), ...(note !== '' ? { message: note } : {}) }
    // Themes renamed, added or removed: the per-theme spacing, radius and shadow values moved with them, so they go too.
    if (f === 'colors' && base && JSON.stringify(base.tokens.themes.map((t) => t.id)) !== JSON.stringify(draft.tokens.themes.map((t) => t.id))) Object.assign(body, { spacing: draft.tokens.spacing, radii: draft.tokens.radii, shadows: draft.tokens.shadows })
    const r = await dsCall<{ system: FullSystem; warnings?: string[] }>('PATCH', dsPath(slug), body)
    setSaving(null)
    if (!r.ok) { setSaveState((s) => ({ ...s, [f]: { error: r.message, field: r.field, warnings: [] } })); return }
    setNotes((n) => ({ ...n, [f]: '' }))
    const fresh = adopt(r.data.system)
    setDraft((d) => (d ? merge(d, fresh, f) : fresh))
    setSaveState((s) => ({ ...s, [f]: { error: '', field: null, warnings: r.data.warnings ?? [] } }))
    toast.success('Saved')
  }
  const reset = (f: Family) => { if (base) setDraft((d) => (d ? merge(d, base, f) : d)); setSaveState((s) => ({ ...s, [f]: null })) }

  /** A change that isn't a family's Save (share, default, logos): the server's answer becomes the saved copy. */
  const patchNow = async (body: Record<string, unknown>, done: string) => {
    const r = await dsCall<{ system: FullSystem }>('PATCH', dsPath(slug), body)
    if (!r.ok) { toast.error(r.message); return }
    adopt(r.data.system)
    toast.success(done)
  }

  if (status === 'loading') return <div className="grid gap-4"><div className="h-10 w-64 animate-pulse rounded-lg bg-tint" /><div className="h-96 animate-pulse rounded-xl bg-tint" /></div>
  if (status === 'error') return <div className="grid gap-4"><BackLink /><LoadError what="this design system" onRetry={load} /></div>
  if (status === 'missing' || !saved || !draft) {
    return (
      <div className="grid gap-4">
        <BackLink />
        <p className="text-sm text-muted-foreground">There’s no design system called <code>{slug}</code>. It may have been renamed or deleted.</p>
      </div>
    )
  }

  const setTokens = (fn: (t: Tokens) => Tokens) => setDraft((d) => (d ? { ...d, tokens: fn(d.tokens) } : d))
  // Kept in code (routes/ds-versions.ts): read-only here, no save bars.
  const readOnly = saved.editing === 'code'
  const bar = (f: Family) => readOnly ? null : (
    <SaveBar dirty={!!dirty[f]} saving={saving === f} onSave={() => save(f)} onReset={() => reset(f)} state={saveState[f] ?? null}
      extra={dirty[f] && !saving ? <Input aria-label="Describe this change" placeholder="Describe this change (optional)" maxLength={60} value={notes[f] ?? ''}
        onChange={(e) => setNotes((n) => ({ ...n, [f]: e.target.value }))} onKeyDown={(e) => { if (e.key === 'Enter') void save(f) }} className="h-9 w-full sm:w-72" /> : undefined} />
  )
  const tabs: Array<[Tab, string]> = [['overview', 'Overview'], ['colors', 'Colors'], ['type', 'Typography'], ['spacing', 'Spacing & more'], ['components', 'Components'], ['assets', 'Assets'], ['history', 'History'], ['preview', 'Preview']]

  return (
    <div className="grid min-w-0 gap-5">
      <BackLink />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 tabIndex={-1} className="text-[26px] leading-tight font-medium tracking-tight outline-none">{saved.name}</h1>
            {saved.is_default && <Badge variant="secondary">Default</Badge>}
            {saved.share === 'link' && <Badge variant="outline">Shared</Badge>}
          </div>
          <p className="mt-1 font-mono text-[13px] text-subtle">brand: "{saved.slug}"</p>
          {saved.last_change && (
            <p className="mt-0.5 text-[13px] text-subtle" title={new Date(saved.last_change.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}>
              Changed {relativeAge(saved.last_change.at)}{saved.last_change.by ? ` by ${saved.last_change.by}` : ''} via {saved.last_change.via}
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {!saved.is_default && <Button variant="outline" onClick={() => patchNow({ make_default: true }, `${saved.slug} is the default`)}><StarIcon />Make default</Button>}
          <Button variant="outline" nativeButton={false} render={<a href={saved.book_url} target="_blank" rel="noopener noreferrer" />}><BookOpenIcon />Brand book</Button>
        </div>
      </div>

      {importNotesShown.length > 0 && (
        <div className="rounded-xl bg-warn-bg px-4 py-3 text-[13px] text-warn" role="status">
          <p className="font-medium">From the import</p>
          <ul className="mt-1 list-disc pl-5">{importNotesShown.map((n, i) => <li key={i}>{n}</li>)}</ul>
        </div>
      )}

      {readOnly ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-tint px-4 py-3 text-[13px]" role="status">
          <p><span className="font-medium">Kept in code.</span> This system syncs from its repository, so it’s read-only here.</p>
          <Button variant="outline" size="sm" onClick={() => patchNow({ editing: 'page' }, 'You can edit it here now')}>Edit here instead</Button>
        </div>
      ) : saved.last_change?.pipeline ? (
        <div className="rounded-xl bg-warn-bg px-4 py-3 text-[13px] text-warn" role="status">A pipeline updates this system. Edits made here may be overwritten.</div>
      ) : null}

      <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)} className="min-w-0 gap-5">
        <div className="-mx-6 overflow-x-auto border-b border-border px-6">
          <TabsList variant="line" className="h-auto gap-1 bg-transparent p-0">
            {tabs.map(([k, label]) => (
              <TabsTrigger key={k} value={k} className="h-10 flex-none px-3 text-[14px]">
                {label}{k !== 'assets' && k !== 'preview' && k !== 'history' && dirty[k] && <span className="size-1.5 rounded-full bg-warn" aria-label="unsaved changes" />}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="overview" className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <fieldset disabled={readOnly} className="m-0 grid min-w-0 content-start gap-5 border-0 p-0">
            <Section title="Brand book" description="The README agents read before they make anything. Markdown; raw HTML isn’t drawn.">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id="ds-name" label="Name"><Input id="ds-name" value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></Field>
                <Field id="ds-footer" label="Footer" optional><Input id="ds-footer" value={draft.footer} maxLength={120} placeholder="© Acme 2026 · Confidential" onChange={(e) => setDraft({ ...draft, footer: e.target.value })} /></Field>
              </div>
              <Textarea aria-label="README" value={draft.readme} spellCheck onChange={(e) => setDraft({ ...draft, readme: e.target.value })}
                placeholder="# Brand book" className="min-h-[28rem] font-mono text-[13px] leading-relaxed md:text-[13px] [field-sizing:fixed]" />
              <p className="text-xs text-subtle">{new TextEncoder().encode(draft.readme).length.toLocaleString()} of 65,536 bytes</p>
            </Section>
            {bar('overview')}
          </fieldset>
          <div className="grid min-w-0 content-start gap-5">
            <EditingCard system={saved} onEditing={(editing) => patchNow({ editing }, editing === 'code' ? 'Kept in code: read-only here' : 'You can edit it here now')} />
            <ShareCard system={saved} onShare={(share) => patchNow({ share }, share === 'link' ? 'Anyone with the link can view the brand book' : 'The brand book is private')} />
            <Section title="Export" description="README.md, tokens.json, tokens.css, logos and components, as a ZIP.">
              <Button variant="outline" nativeButton={false} render={<a href={dsPath(saved.slug, '/export')} download />}><DownloadIcon />Download ZIP</Button>
            </Section>
          </div>
        </TabsContent>

        <TabsContent value="colors" className="grid min-w-0 gap-5">
          <fieldset disabled={readOnly} className="m-0 grid min-w-0 gap-5 border-0 p-0">
            <ColorsTab tokens={draft.tokens} setTokens={setTokens} contrast={saved.contrast} />
            {bar('colors')}
          </fieldset>
        </TabsContent>

        <TabsContent value="type" className="grid min-w-0 gap-5">
          <fieldset disabled={readOnly} className="m-0 grid min-w-0 gap-5 border-0 p-0">
            <TypeTab tokens={draft.tokens} setTokens={setTokens} fonts={fonts} />
            {bar('type')}
          </fieldset>
        </TabsContent>

        <TabsContent value="spacing" className="grid min-w-0 gap-5">
          <fieldset disabled={readOnly} className="m-0 grid min-w-0 gap-5 border-0 p-0">
            <SpacingTab tokens={draft.tokens} setTokens={setTokens} />
            {bar('spacing')}
          </fieldset>
        </TabsContent>

        <TabsContent value="components" className="grid min-w-0 gap-5">
          <fieldset disabled={readOnly} className="m-0 grid min-w-0 gap-5 border-0 p-0">
          <ComponentsTab items={draft.components} setItems={(fn) => setDraft((d) => (d ? { ...d, components: fn(d.components) } : d))}
            tokensCss={saved.tokens_css} fontsHref={saved.fonts_href} themes={saved.tokens.themes} />
          {bar('components')}
          </fieldset>
        </TabsContent>

        <TabsContent value="assets" className="grid min-w-0 gap-5">
          <fieldset disabled={readOnly} className="m-0 grid min-w-0 gap-5 border-0 p-0">
            <AssetsTab system={saved} onSystem={adopt} />
          </fieldset>
        </TabsContent>

        <TabsContent value="history" className="grid min-w-0 gap-5">
          {tab === 'history' && <HistoryTab system={saved} readOnly={readOnly} onRestored={(s) => { const fresh = adopt(s); setDraft(fresh) }} />}
        </TabsContent>

        <TabsContent value="preview" className="grid min-w-0 gap-5">
          {tab === 'preview' && <PreviewTab slug={slug} draft={draft} logoKey={`${saved.logo?.light?.url ?? ''}|${saved.logo?.dark?.url ?? ''}`} />}
        </TabsContent>
      </Tabs>
    </div>
  )
}

function BackLink() {
  return <a href="#brand" className="inline-flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><ArrowLeftIcon className="size-4" />Design systems</a>
}

/** Where the system is edited: here, or kept in code (a repository syncs it; read-only here). */
function EditingCard({ system, onEditing }: { system: FullSystem; onEditing: (editing: 'page' | 'code') => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const editing = system.editing ?? 'page'
  const change = async (v: 'page' | 'code') => { setBusy(true); await onEditing(v); setBusy(false) }
  return (
    <Section title="Where it’s edited" description="Keep it in code when a repository holds the real tokens and a sync tool sends them here.">
      <ToggleGroup aria-label="Where the design system is edited" variant="segment" spacing={1} value={[editing]} disabled={busy}
        onValueChange={(v: unknown[]) => { const k = v[0]; if ((k === 'page' || k === 'code') && k !== editing) void change(k) }}
        className="w-full rounded-xl bg-tint p-1">
        <ToggleGroupItem value="page">Here</ToggleGroupItem>
        <ToggleGroupItem value="code">In code</ToggleGroupItem>
      </ToggleGroup>
      <p className="text-[13px] text-subtle">{editing === 'code' ? 'Read-only here. Agents and the API can change it only with sync: true.' : 'You, the CLI and agents can change it. Every change is kept in History.'}</p>
    </Section>
  )
}

function ShareCard({ system, onShare }: { system: FullSystem; onShare: (share: 'private' | 'link') => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const change = async (share: 'private' | 'link') => { setBusy(true); await onShare(share); setBusy(false) }
  return (
    <Section title="Sharing" description="The brand book is a read-only page with the README, tokens, logos and component previews.">
      <ToggleGroup aria-label="Who can view the brand book" variant="segment" spacing={1} value={[system.share]} disabled={busy}
        onValueChange={(v: unknown[]) => { const k = v[0]; if ((k === 'private' || k === 'link') && k !== system.share) void change(k) }}
        className="w-full rounded-xl bg-tint p-1">
        <ToggleGroupItem value="private">Only you</ToggleGroupItem>
        <ToggleGroupItem value="link">Anyone with the link</ToggleGroupItem>
      </ToggleGroup>
      {system.share === 'link' && system.share_url
        ? <CopyRow text={system.share_url} label="Copy the brand book link" />
        : <p className="text-[13px] text-subtle">Only you, signed in, can open it. Making it private again turns the old link off.</p>}
      <Button variant="ghost" size="sm" className="w-fit" nativeButton={false} render={<a href={system.book_url} target="_blank" rel="noopener noreferrer" />}><BookOpenIcon />Open your brand book</Button>
    </Section>
  )
}

// --- Assets -------------------------------------------------------------------------------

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

function AssetsTab({ system, onSystem }: { system: FullSystem; onSystem: (s: FullSystem) => void }) {
  const [busy, setBusy] = useState(false)

  const upload = async (variant: 'light' | 'dark', file: File) => {
    if (file.size > 100 * 1024) { toast.error(`That file is ${Math.ceil(file.size / 1024)} KB; logos can be at most 100 KB.`); return }
    setBusy(true)
    try {
      const res = await fetch(dsPath(system.slug, `/logo/${variant}`), { method: 'PUT', credentials: 'same-origin', headers: { 'X-Aired-Request': '1', 'Content-Type': file.type || 'application/octet-stream' }, body: file })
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
    const r = await dsCall<{ system: FullSystem }>('DELETE', dsPath(system.slug, `/logo/${variant}`))
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    onSystem(r.data.system)
  }

  return (
    <>
      <Section title="Logos" description="PNG, JPEG, WebP or SVG, up to 100 KB. SVGs are cleaned: scripts, links and anything that loads from elsewhere are removed.">
        <div className="grid gap-4 sm:grid-cols-2">
          <LogoSlot variant="light" logo={system.logo?.light ?? null} busy={busy} onUpload={(f) => upload('light', f)} onRemove={() => remove('light')} />
          <LogoSlot variant="dark" logo={system.logo?.dark ?? null} busy={busy} onUpload={(f) => upload('dark', f)} onRemove={() => remove('dark')} />
        </div>
      </Section>
      <Section title="tokens.css" description="Every token as a CSS variable, with a block per theme. HTML pages published with this system get these variables."
        action={<CopyButton text={system.tokens_css} label="Copy" />}>
        <pre className="max-h-72 overflow-auto rounded-lg bg-tint p-3 text-[12px] leading-relaxed whitespace-pre-wrap break-all">{system.tokens_css}</pre>
      </Section>
    </>
  )
}

// --- Sample deck / doc --------------------------------------------------------------------

function PreviewTab({ slug, draft, logoKey }: { slug: string; draft: Draft; logoKey: string }) {
  const [kind, setKind] = useState<'deck' | 'doc'>('deck')
  const [theme, setTheme] = useState(draft.tokens.themes[0]?.id ?? '')
  const [html, setHtml] = useState('')
  const [error, setError] = useState('')
  const frame = useRef<HTMLDivElement>(null)
  const [frameWidth, setFrameWidth] = useState(720)
  useEffect(() => {
    const el = frame.current
    if (!el) return
    const ro = new ResizeObserver(() => setFrameWidth(el.clientWidth || 720))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => { if (!draft.tokens.themes.some((t) => t.id === theme)) setTheme(draft.tokens.themes[0]?.id ?? '') }, [draft.tokens.themes, theme])

  // Unsaved changes from every tab, a moment after the last one.
  const body = useMemo(() => {
    const t = draft.tokens
    return JSON.stringify({
      kind,
      theme,
      change: {
        themes: t.themes, colors: t.colors.map((c) => ({ ...c, name: c.name.replace(/[-_.]+$/, '') })), roles: t.roles,
        type: t.type.map((s) => ({ ...s, name: s.name.replace(/[-_.]+$/, '') })), families: t.families, spacing: t.spacing, radii: t.radii, shadows: t.shadows, extras: t.extras,
        fonts: t.fonts, name: draft.name.trim() || 'My brand', footer: draft.footer.trim() === '' ? null : draft.footer,
      },
    })
  }, [draft, kind, theme])
  useEffect(() => {
    const timer = setTimeout(async () => {
      const r = await dsCall<{ html: string }>('POST', dsPath(slug, '/preview'), JSON.parse(body))
      if (!r.ok) { setError(r.message); return }
      setError('')
      if (typeof r.data.html === 'string') setHtml(r.data.html)
    }, 600)
    return () => clearTimeout(timer)
  }, [body, slug, logoKey])

  // No scripts run in the frame (sandbox=""), so a deck's slides sit one under another, zoomed to fit.
  const shown = html === '' ? '' : html.replace(/<\/head>/i, kind === 'deck'
    ? `<style>html{zoom:${(frameWidth / 1280).toFixed(4)};overflow-x:hidden}body{background:var(--aired-bg)}.slide{margin-bottom:24px}</style></head>`
    : '<style>html{overflow-x:hidden}</style></head>')

  return (
    <Section title="Sample" description="A deck or doc drawn the way aired draws Markdown published with this system, including unsaved changes."
      action={
        <div className="flex flex-wrap items-center gap-2">
          {draft.tokens.themes.length > 1 && (
            <NativeSelect aria-label="Theme" value={theme} onChange={(e) => setTheme(e.target.value)} className="w-36">
              {draft.tokens.themes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </NativeSelect>
          )}
          <ToggleGroup aria-label="Sample" variant="segment" spacing={1} value={[kind]} onValueChange={(v: unknown[]) => { const k = v[0]; if (k === 'deck' || k === 'doc') setKind(k) }} className="rounded-xl bg-tint p-1">
            <ToggleGroupItem value="deck" className="px-3">Deck</ToggleGroupItem>
            <ToggleGroupItem value="doc" className="px-3">Doc</ToggleGroupItem>
          </ToggleGroup>
        </div>
      }>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      <div ref={frame} className="mx-auto w-full max-w-4xl overflow-hidden rounded-xl border border-border bg-tint" style={{ aspectRatio: kind === 'deck' ? '16 / 9.6' : '4 / 5' }}>
        {shown
          ? <iframe title="Design system sample" srcDoc={shown} sandbox="" referrerPolicy="no-referrer" className="h-full w-full border-0" />
          : <div className="h-full w-full animate-pulse" aria-busy="true" />}
      </div>
    </Section>
  )
}
