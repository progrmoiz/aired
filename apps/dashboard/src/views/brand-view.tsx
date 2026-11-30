import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ImageUpIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ViewHeader, CopyButton } from '@/components/common'
import { NativeSelect } from '@/components/sources/fields'
import { SIGN_IN, mutate, readJson } from '@/lib/api'

// Settings → Brand kit (routes/brand.ts): logo, colours, fonts, footer,
// radius and density, with a live preview drawn by the server's own
// Markdown renderer in a sandboxed frame.

type Logo = { url: string; type: string; bytes: number } | null
type Kit = {
  id: string
  name: string
  colors: { primary: string; accent: string; background: string; text: string; chart: string[] }
  fonts: { heading: string; body: string }
  footer: string | null
  radius: number
  density: 'compact' | 'comfortable' | 'spacious'
  logo: { light: Logo; dark: Logo }
  css: string
  fonts_href: string | null
}
type Draft = Omit<Kit, 'id' | 'logo' | 'css' | 'fonts_href'>
type FontList = { fonts: Array<{ name: string; category: string }>; system: Array<{ name: string }> }

const DEFAULTS: Draft = {
  name: 'My brand',
  colors: { primary: '#4f46e5', accent: '#f59e0b', background: '#ffffff', text: '#111113', chart: [] },
  fonts: { heading: 'Inter', body: 'Inter' },
  footer: null,
  radius: 8,
  density: 'comfortable',
}
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const COLOR_LABELS: Array<[keyof Omit<Draft['colors'], 'chart'>, string, string]> = [
  ['primary', 'Primary', 'Links, the deck’s top bar, key figures'],
  ['accent', 'Accent', 'Quotes and highlights'],
  ['background', 'Background', 'A dark one makes branded pages dark'],
  ['text', 'Text', 'Body text'],
]

function draftOf(k: Kit | Draft): Draft {
  return { name: k.name, colors: { ...k.colors, chart: [...k.colors.chart] }, fonts: { ...k.fonts }, footer: k.footer, radius: k.radius, density: k.density }
}

function ColorField({ label, hint, value, onChange }: { label: string; hint?: string; value: string; onChange: (v: string) => void }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  const id = 'c-' + label.toLowerCase().replace(/\W+/g, '-')
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <input type="color" aria-label={label + ' colour picker'} value={HEX.test(value) && value.length === 7 ? value : '#000000'} onChange={(e) => onChange(e.target.value)} className="h-8 w-10 shrink-0 cursor-pointer rounded-md border border-input bg-transparent p-0.5" />
        <Input id={id} value={text} spellCheck={false} maxLength={7} aria-invalid={!HEX.test(text)} className="font-mono"
          onChange={(e) => { setText(e.target.value); if (HEX.test(e.target.value)) onChange(e.target.value.toLowerCase()) }} />
      </div>
      {hint && <p className="text-xs text-subtle">{hint}</p>}
    </div>
  )
}

function LogoSlot({ variant, logo, onUpload, onRemove, busy }: { variant: 'light' | 'dark'; logo: Logo; onUpload: (f: File) => void; onRemove: () => void; busy: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const dark = variant === 'dark'
  return (
    <div className="grid gap-2">
      <p className="text-sm font-medium">{dark ? 'Logo for dark backgrounds' : 'Logo for light backgrounds'}</p>
      <div className={'flex h-24 items-center justify-center rounded-xl border border-border ' + (dark ? 'bg-[#111113]' : 'bg-white')}>
        {logo ? <img src={logo.url} alt="" className="max-h-14 max-w-[80%] object-contain" /> : <span className={'text-xs ' + (dark ? 'text-white/50' : 'text-black/40')}>No logo</span>}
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

export function BrandView() {
  const [kit, setKit] = useState<Kit | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState<Draft>(DEFAULTS)
  const [fonts, setFonts] = useState<FontList | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [preview, setPreview] = useState('')
  const [kind, setKind] = useState<'deck' | 'doc'>('deck')
  const [logoBusy, setLogoBusy] = useState(false)
  // The preview frame's width: a deck's 1280px slides are zoomed to fit it.
  const frame = useRef<HTMLDivElement>(null)
  const [frameWidth, setFrameWidth] = useState(560)
  useEffect(() => {
    const el = frame.current
    if (!el) return
    const ro = new ResizeObserver(() => setFrameWidth(el.clientWidth || 560))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // No scripts run in the frame (sandbox=""), so the slides sit one under the other; zoomed to the frame.
  const shown = preview === '' ? '' : preview.replace(/<\/head>/i, kind === 'deck'
    ? `<style>html{zoom:${(frameWidth / 1280).toFixed(4)};overflow-x:hidden}body{background:var(--aired-bg)}.slide{margin-bottom:24px}</style></head>`
    : '<style>html{overflow-x:hidden}</style></head>')

  useEffect(() => {
    fetch('/api/brand', { credentials: 'same-origin' }).then(async (res) => {
      if (res.status === 401) { window.location.href = SIGN_IN; return }
      const data = await readJson(res)
      const k = (data.kit ?? null) as Kit | null
      setKit(k)
      setDraft(k ? draftOf(k) : DEFAULTS)
      setLoaded(true)
    }).catch(() => { setError('Could not load your brand kit. Reload to try again.'); setLoaded(true) })
    fetch('/api/brand/fonts').then((r) => r.json()).then((f: FontList) => setFonts(f)).catch(() => {})
  }, [])

  // The preview follows the draft, a moment after the last change.
  const body = useMemo(() => JSON.stringify({ kind, settings: draft }), [kind, draft])
  useEffect(() => {
    if (!loaded) return
    const t = setTimeout(async () => {
      const res = await mutate('POST', '/api/brand/preview', JSON.parse(body)).catch(() => null)
      if (res === null) return
      const data = await readJson(res)
      if (res.ok && typeof data.html === 'string') { setPreview(data.html); setWarnings((data.warnings as string[]) ?? []) }
    }, 250)
    return () => clearTimeout(t)
  }, [body, loaded, kit?.logo.light?.url, kit?.logo.dark?.url])

  const dirty = kit === null || JSON.stringify(draftOf(kit)) !== JSON.stringify(draft)
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))
  const setColor = (k: keyof Omit<Draft['colors'], 'chart'>, v: string) => setDraft((d) => ({ ...d, colors: { ...d.colors, [k]: v } }))
  const setChart = (chart: string[]) => setDraft((d) => ({ ...d, colors: { ...d.colors, chart } }))

  const save = async () => {
    setSaving(true); setError('')
    try {
      const res = await mutate('PUT', '/api/brand', draft)
      const data = await readJson(res)
      if (!res.ok) throw new Error((data.error as string) || 'Could not save. Try again.')
      const k = data.kit as Kit
      setKit(k); setDraft(draftOf(k)); setWarnings((data.warnings as string[]) ?? [])
      toast.success(data.created ? 'Brand kit saved' : 'Brand kit updated')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save. Try again.')
    } finally {
      setSaving(false)
    }
  }

  const upload = async (variant: 'light' | 'dark', file: File) => {
    if (file.size > 100 * 1024) { toast.error(`That file is ${Math.ceil(file.size / 1024)} KB; logos can be at most 100 KB.`); return }
    setLogoBusy(true)
    try {
      const res = await fetch(`/api/brand/logo/${variant}`, { method: 'PUT', credentials: 'same-origin', headers: { 'X-Aired-Request': '1', 'Content-Type': file.type || 'application/octet-stream' }, body: file })
      const data = await readJson(res)
      if (!res.ok) throw new Error((data.error as string) || 'Could not upload the logo.')
      const k = data.kit as Kit
      setKit(k)
      if (kit === null) setDraft(draftOf(k))
      toast.success('Logo saved')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not upload the logo.')
    } finally {
      setLogoBusy(false)
    }
  }

  const removeLogo = async (variant: 'light' | 'dark') => {
    setLogoBusy(true)
    try {
      const res = await mutate('DELETE', `/api/brand/logo/${variant}`)
      const data = await readJson(res)
      if (!res.ok) throw new Error((data.error as string) || 'Could not remove the logo.')
      setKit((data.kit as Kit | null) ?? null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not remove the logo.')
    } finally {
      setLogoBusy(false)
    }
  }

  const clear = async () => {
    if (!window.confirm('Delete your brand kit and its logos? Pages already published keep their look.')) return
    const res = await mutate('DELETE', '/api/brand')
    if (res.ok) { setKit(null); setDraft(DEFAULTS); toast.success('Brand kit deleted') }
    else toast.error('Could not delete it. Try again.')
  }

  const groups = useMemo(() => {
    const by = new Map<string, string[]>()
    for (const f of fonts?.fonts ?? []) by.set(f.category, [...(by.get(f.category) ?? []), f.name])
    return [...by.entries()]
  }, [fonts])
  const fontSelect = (id: string, value: string, onChange: (v: string) => void) => (
    <NativeSelect id={id} value={value} onChange={(e) => onChange(e.target.value)} className="w-full">
      {groups.length === 0 && <option value={value}>{value}</option>}
      {groups.map(([cat, names]) => (
        <optgroup key={cat} label={cat[0]!.toUpperCase() + cat.slice(1)}>{names.map((n) => <option key={n} value={n}>{n}</option>)}</optgroup>
      ))}
      {fonts && <optgroup label="System (loads nothing)">{fonts.system.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}</optgroup>}
    </NativeSelect>
  )

  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader
        title="Brand kit"
        description={<>Your logo, colours and fonts, saved once. Decks, docs and reports your AI tools publish with <code className="rounded bg-tint px-1 text-[13px]">brand: true</code> (or <code className="rounded bg-tint px-1 text-[13px]">aired deck.md --brand</code>) come out in them.</>}
        action={kit && <Button variant="ghost" size="sm" onClick={clear}><XIcon />Delete kit</Button>}
      />

      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="grid min-w-0 content-start gap-5">
          <Card className="gap-4 px-5 py-5">
            <div className="grid gap-1.5">
              <Label htmlFor="brand-name">Name</Label>
              <Input id="brand-name" value={draft.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
              <p className="text-xs text-subtle">Used as the logo’s alt text.</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <LogoSlot variant="light" logo={kit?.logo.light ?? null} busy={logoBusy} onUpload={(f) => upload('light', f)} onRemove={() => removeLogo('light')} />
              <LogoSlot variant="dark" logo={kit?.logo.dark ?? null} busy={logoBusy} onUpload={(f) => upload('dark', f)} onRemove={() => removeLogo('dark')} />
            </div>
            <p className="text-xs text-subtle">PNG, JPEG, WebP or SVG, up to 100 KB. SVGs are cleaned: scripts, links and anything that loads from elsewhere are removed.</p>
          </Card>

          <Card className="gap-4 px-5 py-5">
            <h2 className="text-[15px] font-medium">Colours</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              {COLOR_LABELS.map(([k, label, hint]) => <ColorField key={k} label={label} hint={hint} value={draft.colors[k]} onChange={(v) => setColor(k, v)} />)}
            </div>
            <div className="grid gap-2">
              <p className="text-sm font-medium">Chart colours <span className="font-normal text-subtle">(optional, up to 8)</span></p>
              <div className="flex flex-wrap items-center gap-2">
                {draft.colors.chart.map((c, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-lg border border-border p-1">
                    <input type="color" aria-label={`Chart colour ${i + 1}`} value={c} onChange={(e) => setChart(draft.colors.chart.map((x, j) => (j === i ? e.target.value : x)))} className="h-6 w-8 cursor-pointer rounded bg-transparent" />
                    <button type="button" aria-label={`Remove chart colour ${i + 1}`} className="text-subtle hover:text-foreground" onClick={() => setChart(draft.colors.chart.filter((_, j) => j !== i))}><XIcon className="size-3.5" /></button>
                  </span>
                ))}
                {draft.colors.chart.length < 8 && <Button type="button" variant="outline" size="sm" onClick={() => setChart([...draft.colors.chart, draft.colors.chart.length === 0 ? draft.colors.primary : draft.colors.accent])}><PlusIcon />Add</Button>}
              </div>
            </div>
          </Card>

          <Card className="gap-4 px-5 py-5">
            <h2 className="text-[15px] font-medium">Type and layout</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5"><Label htmlFor="font-h">Headings</Label>{fontSelect("font-h", draft.fonts.heading, (v) => set({ fonts: { ...draft.fonts, heading: v } }))}</div>
              <div className="grid gap-1.5"><Label htmlFor="font-b">Body</Label>{fontSelect("font-b", draft.fonts.body, (v) => set({ fonts: { ...draft.fonts, body: v } }))}</div>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="brand-radius">Corner radius <span className="font-normal text-subtle">{draft.radius}px</span></Label>
              <input id="brand-radius" type="range" min={0} max={32} value={draft.radius} onChange={(e) => set({ radius: Number(e.target.value) })} className="accent-(--aired-primary)" />
            </div>
            <div className="grid gap-1.5">
              <p className="text-sm font-medium">Density</p>
              <ToggleGroup aria-label="Density" variant="segment" spacing={1} value={[draft.density]} onValueChange={(v: unknown[]) => { const d = v[0]; if (d === 'compact' || d === 'comfortable' || d === 'spacious') set({ density: d }) }} className="w-full rounded-xl bg-tint p-1">
                {(['compact', 'comfortable', 'spacious'] as const).map((d) => <ToggleGroupItem key={d} value={d}>{d[0]!.toUpperCase() + d.slice(1)}</ToggleGroupItem>)}
              </ToggleGroup>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="brand-footer">Footer <span className="font-normal text-subtle">(optional)</span></Label>
              <Input id="brand-footer" value={draft.footer ?? ''} maxLength={120} placeholder="© Acme 2026 · Confidential" onChange={(e) => set({ footer: e.target.value === '' ? null : e.target.value })} />
              <p className="text-xs text-subtle">Under every doc and on every slide.</p>
            </div>
          </Card>

          <div className="flex flex-wrap items-center gap-3">
            <Button size="lg" onClick={save} disabled={saving || !dirty || !loaded}>{saving ? 'Saving…' : kit ? 'Save changes' : 'Save brand kit'}</Button>
            {!dirty && kit && <span className="text-sm text-subtle">Saved</span>}
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          </div>
          {warnings.length > 0 && <ul className="grid gap-1 text-sm text-warn">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
        </div>

        <div className="grid min-w-0 content-start gap-3 lg:sticky lg:top-6">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-[15px] font-medium">Preview</h2>
            <ToggleGroup aria-label="Preview" variant="segment" spacing={1} value={[kind]} onValueChange={(v: unknown[]) => { const k = v[0]; if (k === 'deck' || k === 'doc') setKind(k) }} className="rounded-xl bg-tint p-1">
              <ToggleGroupItem value="deck">Deck</ToggleGroupItem>
              <ToggleGroupItem value="doc">Doc</ToggleGroupItem>
            </ToggleGroup>
          </div>
          <div ref={frame} className="overflow-hidden rounded-xl border border-border bg-tint" style={{ aspectRatio: kind === 'deck' ? '16 / 9.6' : '4 / 5' }}>
            {preview
              ? <iframe title="Brand kit preview" srcDoc={shown} sandbox="" className="h-full w-full border-0" />
              : <div className="h-full w-full animate-pulse" aria-busy="true" />}
          </div>
          <p className="text-xs text-subtle">Drawn the way aired draws a Markdown {kind} published with <code>brand: true</code>. HTML pages get the colours and fonts as CSS variables.</p>
          {kit && (
            <Card className="gap-2 px-4 py-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium">CSS variables</p>
                <CopyButton text={(kit.fonts_href ? `<link rel="stylesheet" href="${kit.fonts_href}">\n` : '') + `<style>${kit.css}</style>`} label="Copy" />
              </div>
              <pre className="max-h-40 overflow-auto rounded-lg bg-tint p-3 text-[12px] leading-relaxed whitespace-pre-wrap break-all">{kit.css.replace(/;/g, ';\n  ').replace('{', '{\n  ').replace(/}$/, '\n}')}</pre>
            </Card>
          )}
        </div>
      </div>
    </div>
  )
}
