// The editor's Components tab, in two parts.
//
// React components (live): the system's components bundle (bundle.js,
// bundle.css, index.d.ts) and each component's preview.html, README, group,
// height and subtitle. These save on their own (PUT .../components/bundle and
// .../components/<Name>), not with the tab's Save bar. Their preview is the
// document the server builds (POST .../components/render) drawn from srcdoc
// in an iframe with sandbox="allow-scripts" and no same-origin, under the
// strict policy written into it; it reports its height so the frame grows to
// fit, and takes a theme by message.
//
// HTML snippets: small HTML + CSS drawn with the system's tokens, in an
// iframe with sandbox="" (no script), saved with the tab's Save bar.

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { FileUpIcon, PlusIcon, Trash2Icon, UploadIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { CopyButton, CopyRow } from '@/components/common'
import { Field, NativeSelect } from '@/components/sources/fields'
import { NumInput, Section } from '@/components/design-system/fields'
import { MAX_COMPONENTS, componentSrcDoc, dsCall, dsPath, type Theme } from '@/lib/design-systems'
import { cn } from '@/lib/utils'

export type CompDraft = { key: string; name: string; group: string; html: string; css: string; usage: string; height: number }

let seq = 0
export const compKey = () => `c${++seq}`

const NEW_COMPONENT = {
  name: 'Badge',
  group: 'Feedback',
  html: '<span class="badge">New</span>',
  css: '.badge{display:inline-block;padding:2px 10px;border-radius:var(--radius-full,999px);background:var(--color-primary);color:var(--color-on-primary,#fff);font:600 12px/20px var(--font-body)}',
  usage: '',
  height: 80,
}

export function ComponentsTab({ slug, readOnly = false, items, setItems, tokensCss, fontsHref, themes }: {
  slug: string; readOnly?: boolean; items: CompDraft[]; setItems: (fn: (c: CompDraft[]) => CompDraft[]) => void; tokensCss: string; fontsHref: string | null; themes: Theme[]
}) {
  return (
    <div className="grid min-w-0 gap-8">
      <LiveComponents slug={slug} themes={themes} readOnly={readOnly} />
      <div className="grid min-w-0 gap-3">
        <div>
          <h2 className="text-[17px] font-medium">HTML snippets</h2>
          <p className="mt-0.5 text-[13px] text-subtle">Small pieces of HTML and CSS drawn with the tokens. Agents copy them into pages. No scripts run in them.</p>
        </div>
        <Snippets items={items} setItems={setItems} tokensCss={tokensCss} fontsHref={fontsHref} themes={themes} />
      </div>
    </div>
  )
}

// --- React components --------------------------------------------------------------------------

type Prop = { name: string; type: string; optional: boolean; doc: string }
type LiveItem = {
  name: string; group: string; height: number; subtitle: string; summary: string; readme: string
  props: Prop[]; usage: { react: string; element: string }; has_preview: boolean; preview_url: string
}
type FileInfo = { hash: string; bytes: number } | null
type LiveState = {
  namespace: string | null
  bundle: { js: FileInfo; css: FileInfo; dts: FileInfo } | null
  loader: { js: string; css: string; head_html: string } | null
  components: LiveItem[]
}

const LIMITS = { js: 6 * 1024 * 1024, css: 2 * 1024 * 1024, dts: 1.5 * 1024 * 1024, preview: 256 * 1024, readme: 64 * 1024 }
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

const STARTER_PREVIEW = (ns: string, name: string) => `<div id="root"></div>
<script>
  const { ${name} } = window.${ns};
  ReactDOM.createRoot(document.getElementById("root")).render(
    React.createElement(${name}, null, "${name}")
  );
</script>
`

function LiveComponents({ slug, themes, readOnly }: { slug: string; themes: Theme[]; readOnly: boolean }) {
  const [live, setLive] = useState<LiveState | null>(null)
  const [error, setError] = useState('')
  const [sel, setSel] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    const r = await dsCall<LiveState>('GET', dsPath(slug, '/components'))
    if (!r.ok) { setError(r.message); return }
    setError('')
    setLive(r.data)
    setSel((s) => (s !== null && r.data.components.some((c) => c.name === s) ? s : (r.data.components[0]?.name ?? null)))
  }, [slug])
  useEffect(() => { void load() }, [load])

  if (live === null) {
    return error
      ? <Section title="React components"><p className="text-sm text-destructive" role="alert">{error}</p><Button variant="outline" size="sm" className="w-fit" onClick={() => void load()}>Try again</Button></Section>
      : <div className="h-40 animate-pulse rounded-xl bg-tint" />
  }

  const cur = live.components.find((c) => c.name === sel) ?? null
  const groups = new Map<string, LiveItem[]>()
  for (const c of live.components) groups.set(c.group, [...(groups.get(c.group) ?? []), c])

  return (
    <div className="grid min-w-0 gap-5">
      <div>
        <h2 className="text-[17px] font-medium">React components</h2>
        <p className="mt-0.5 text-[13px] text-subtle">Your real components, running live. Upload the built bundle once, then give each component a small preview page and a README. Pages published with this system can use them by name.</p>
      </div>
      {!readOnly && <BundleCard slug={slug} live={live} onSaved={setLive} />}
      <div className="grid min-w-0 gap-5 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <Section title="Components" description={`${live.components.length} of 200`} className="content-start"
          action={<Button variant="outline" size="sm" onClick={() => setAdding(true)} disabled={live.components.length >= 200}><PlusIcon />Add</Button>}>
          {adding && <AddComponent existing={live.components.map((c) => c.name)} onCancel={() => setAdding(false)} onAdd={(name) => { setAdding(false); setSel(name); setLive({ ...live, components: [...live.components, { name, group: '', height: 120, subtitle: '', summary: '', readme: '', props: [], usage: { react: '', element: '' }, has_preview: false, preview_url: '' }] }) }} />}
          <ul className="grid gap-1">
            {[...groups.entries()].map(([g, list]) => (
              <li key={g || '_'} className="grid gap-1">
                {groups.size > 1 && <span className="px-2.5 pt-1 text-[11px] font-medium tracking-wide text-subtle uppercase">{g || 'Other'}</span>}
                {list.map((c) => (
                  <button key={c.name} type="button" onClick={() => setSel(c.name)} aria-current={c.name === sel}
                    className={cn('flex w-full min-w-0 flex-col items-start rounded-lg px-2.5 py-1.5 text-left hover:bg-tint', c.name === sel && 'bg-tint')}>
                    <span className="w-full truncate font-mono text-[13px] font-medium">{c.name}</span>
                    {c.summary ? <span className="w-full truncate text-xs text-subtle">{c.summary}</span> : !c.has_preview && <span className="text-xs text-warn">No preview yet</span>}
                  </button>
                ))}
              </li>
            ))}
            {live.components.length === 0 && !adding && <li className="px-1 text-sm text-muted-foreground">None yet. Upload a bundle, then add a component for each one it has.</li>}
          </ul>
        </Section>
        {cur
          ? <ComponentEditor key={cur.name} slug={slug} item={cur} namespace={live.namespace} themes={themes} hasBundle={live.bundle?.js != null}
              onSaved={(item) => setLive((l) => (l ? { ...l, components: l.components.map((c) => (c.name === item.name ? item : c)) } : l))}
              onRemoved={() => { void load() }} />
          : <p className="text-sm text-muted-foreground">Pick a component, or add one.</p>}
      </div>
      {live.loader && (
        <Section title="Use them on a page" description="HTML pages published with this system get these two lines by themselves. Anywhere else, paste them into <head>.">
          <pre className="max-h-40 overflow-auto rounded-lg bg-tint p-3 font-mono text-[12px] whitespace-pre-wrap break-all">{live.loader.head_html}</pre>
          <div className="flex flex-wrap gap-2">
            <CopyButton text={live.loader.head_html} label="Copy the two lines" />
            {!readOnly && <NewLinkButton slug={slug} onDone={(loader) => setLive({ ...live, loader })} />}
          </div>
          <p className="text-[13px] text-subtle">Then write <code>{'<aired-component name="Button">Go</aired-component>'}</code> in the page, or use <code>window.{live.namespace}.Button</code> with React.</p>
        </Section>
      )}
    </div>
  )
}

function AddComponent({ existing, onAdd, onCancel }: { existing: string[]; onAdd: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState('')
  const valid = NAME_RE.test(name) && !existing.some((n) => n.toLowerCase() === name.toLowerCase()) && !['lib', 'src', 'bundle', 'render'].includes(name.toLowerCase())
  return (
    <form className="grid gap-2" onSubmit={(e) => { e.preventDefault(); if (valid) onAdd(name) }}>
      <Input autoFocus aria-label="Component name" placeholder="Button" value={name} maxLength={64} spellCheck={false} onChange={(e) => setName(e.target.value.trim())} className="font-mono" aria-invalid={name !== '' && !valid} />
      <p className="text-xs text-subtle">The name in the bundle, like <code>Button</code> in <code>window.Acme.Button</code>.</p>
      <div className="flex gap-2"><Button type="submit" size="sm" disabled={!valid}>Add</Button><Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button></div>
    </form>
  )
}

/** Text from a file the person picks, within a size cap. */
function FilePick({ label, accept, max, onText }: { label: string; accept: string; max: number; onText: (text: string, name: string) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()}><FileUpIcon />{label}</Button>
      <input ref={input} type="file" accept={accept} className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          if (f.size > max) { toast.error(`${f.name} is ${size(f.size)}; the limit is ${size(max)}.`); return }
          onText(await f.text(), f.name)
        }} />
    </>
  )
}

type BundleField = 'js' | 'css' | 'dts'
const BUNDLE_FILES: Array<[BundleField, string, string, string]> = [
  ['js', 'bundle.js', '.js,.cjs,text/javascript', 'One script that sets window.<namespace> = {Button, …} and uses React 18 from window.React.'],
  ['css', 'bundle.css', '.css,text/css', 'Optional. Loaded after the tokens.'],
  ['dts', 'index.d.ts', '.ts', 'Optional. Each component’s props are read from <Name>Props.'],
]

/** "Make a new link": the components key changes, so links made with the old one stop loading at once. */
function NewLinkButton({ slug, onDone }: { slug: string; onDone: (loader: LiveState['loader']) => void }) {
  const [busy, setBusy] = useState(false)
  const rotate = async () => {
    if (!window.confirm('Make a new link? Pages and sites that load these components with the old link stop showing them until they use the new one. Pages you publish with this system again pick it up.')) return
    setBusy(true)
    const r = await dsCall<{ loader: LiveState['loader'] }>('POST', dsPath(slug, '/components/key'))
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    onDone(r.data.loader)
    toast.success('New link made. The old one no longer works.')
  }
  return <Button variant="ghost" size="sm" onClick={rotate} disabled={busy}>{busy ? 'Making…' : 'Make a new link'}</Button>
}

function BundleCard({ slug, live, onSaved }: { slug: string; live: LiveState; onSaved: (l: LiveState) => void }) {
  const [namespace, setNamespace] = useState(live.namespace ?? '')
  const [files, setFiles] = useState<Partial<Record<BundleField, { text: string; name: string }>>>({})
  const [paste, setPaste] = useState<BundleField | null>(null)
  const [busy, setBusy] = useState(false)
  const [warnings, setWarnings] = useState<string[]>([])
  const [error, setError] = useState('')
  const changed = Object.keys(files).length > 0 || (namespace.trim() !== '' && namespace.trim() !== (live.namespace ?? ''))

  const upload = async () => {
    setBusy(true)
    setError('')
    const body: Record<string, unknown> = {}
    if (namespace.trim() !== '') body.namespace = namespace.trim()
    for (const [k, f] of Object.entries(files)) body[k] = f.text
    const r = await dsCall<LiveState & { warnings?: string[] }>('PUT', dsPath(slug, '/components/bundle'), body)
    setBusy(false)
    if (!r.ok) { setError(r.message); return }
    setFiles({})
    setPaste(null)
    setWarnings(r.data.warnings ?? [])
    onSaved({ ...live, ...r.data })
    toast.success('Bundle saved')
  }
  const remove = async () => {
    if (!window.confirm('Remove bundle.js, bundle.css and index.d.ts? The components stay, but have nothing to draw until you upload a new bundle.')) return
    setBusy(true)
    const r = await dsCall('DELETE', dsPath(slug, '/components/bundle'))
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    onSaved({ ...live, bundle: null, loader: null })
  }

  return (
    <Section title="Bundle" description="Build your components into one script (with React left out), then upload it here, or with aired brand bundle."
      action={live.bundle && <Button variant="ghost" size="sm" onClick={remove} disabled={busy}><Trash2Icon />Remove</Button>}>
      <Field id="ds-namespace" label="Namespace" hint={<>What the bundle sets, like <code>Acme</code> for <code>window.Acme</code>.</>}>
        <Input id="ds-namespace" value={namespace} maxLength={64} spellCheck={false} placeholder="Acme" className="max-w-xs font-mono" onChange={(e) => setNamespace(e.target.value.trim())} />
      </Field>
      <div className="grid gap-3 md:grid-cols-3">
        {BUNDLE_FILES.map(([k, label, accept, hint]) => {
          const current = live.bundle?.[k] ?? null
          const picked = files[k]
          return (
            <div key={k} className="grid min-w-0 content-start gap-2 rounded-lg border border-border p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-mono text-[13px] font-medium">{label}</span>
                <span className="text-xs text-subtle">{picked ? <span className="text-warn">{size(new Blob([picked.text]).size)}, not saved</span> : current ? size(current.bytes) : 'none'}</span>
              </div>
              <p className="text-xs text-subtle">{hint}</p>
              <div className="flex flex-wrap gap-2">
                <FilePick label="Choose file" accept={accept} max={LIMITS[k]} onText={(text, name) => setFiles((f) => ({ ...f, [k]: { text, name } }))} />
                <Button type="button" variant="ghost" size="sm" onClick={() => setPaste(paste === k ? null : k)}>{paste === k ? 'Close' : 'Paste'}</Button>
              </div>
              {paste === k && (
                <Textarea aria-label={`Paste ${label}`} spellCheck={false} value={picked?.text ?? ''} placeholder={`Paste ${label} here`}
                  onChange={(e) => { const text = e.target.value; setFiles((f) => { const n = { ...f }; if (text === '') delete n[k]; else n[k] = { text, name: label }; return n }) }}
                  className="max-h-60 min-h-28 font-mono text-[12px] md:text-[12px] field-sizing-fixed" />
              )}
            </div>
          )
        })}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={upload} disabled={!changed || busy}><UploadIcon />{busy ? 'Saving…' : 'Save bundle'}</Button>
        {changed && !busy && <Button variant="ghost" onClick={() => { setFiles({}); setNamespace(live.namespace ?? ''); setPaste(null) }}>Discard</Button>}
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {warnings.length > 0 && <ul className="grid gap-1 rounded-lg bg-warn-bg px-3 py-2 text-[13px] text-warn">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
    </Section>
  )
}

function ComponentEditor({ slug, item, namespace, themes, hasBundle, onSaved, onRemoved }: {
  slug: string; item: LiveItem; namespace: string | null; themes: Theme[]; hasBundle: boolean; onSaved: (i: LiveItem) => void; onRemoved: () => void
}) {
  const [preview, setPreview] = useState<string | null>(null)
  const [savedPreview, setSavedPreview] = useState<string | null>(null)
  const [readme, setReadme] = useState(item.readme)
  const [group, setGroup] = useState(item.group)
  const [height, setHeight] = useState(item.height)
  const [subtitle, setSubtitle] = useState(item.subtitle)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const isNew = item.preview_url === ''

  // The saved preview.html isn't in the list (each can be 256 KB): it's read once, when the component is opened.
  useEffect(() => {
    if (!item.has_preview) { setPreview(STARTER_PREVIEW(namespace ?? 'YourNamespace', item.name)); setSavedPreview(''); return }
    setPreview(null)
    void (async () => {
      const r = await dsCall<{ preview_html: string }>('GET', dsPath(slug, `/components/${encodeURIComponent(item.name)}`))
      const text = r.ok && typeof r.data.preview_html === 'string' ? r.data.preview_html : ''
      setPreview(text)
      setSavedPreview(text)
    })()
  }, [slug, item.name, item.has_preview, namespace])

  const dirty = isNew || (preview !== null && preview !== savedPreview) || readme !== item.readme || group !== item.group || height !== item.height || subtitle !== item.subtitle

  const save = async () => {
    setBusy(true)
    setError('')
    const body: Record<string, unknown> = { kind: 'live', group, height, subtitle, readme }
    if (preview !== null && preview !== savedPreview) body.preview_html = preview
    const r = await dsCall<{ component: LiveItem; warnings?: string[] }>('PUT', dsPath(slug, `/components/${encodeURIComponent(item.name)}`), body)
    setBusy(false)
    if (!r.ok) { setError(r.message + (r.field ? ` (${r.field})` : '')); return }
    setWarnings(r.data.warnings ?? [])
    setSavedPreview(preview)
    // A marker line in the preview may have set group, height and subtitle.
    setGroup(r.data.component.group)
    setHeight(r.data.component.height)
    setSubtitle(r.data.component.subtitle)
    setReadme(r.data.component.readme)
    onSaved(r.data.component)
    toast.success('Saved')
  }
  const remove = async () => {
    if (isNew) { onRemoved(); return }
    if (!window.confirm(`Delete ${item.name}? Its preview and README go too.`)) return
    const r = await dsCall('DELETE', dsPath(slug, `/components/${encodeURIComponent(item.name)}`))
    if (!r.ok) { toast.error(r.message); return }
    onRemoved()
  }

  // What it looks like first, then its props and how to use it, then what you can change.
  return (
    <div className="grid min-w-0 content-start gap-5">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate font-mono text-[17px] font-medium">{item.name}</h3>
          {(item.summary || subtitle) && <p className="mt-0.5 text-[13px] text-subtle">{item.summary || subtitle}</p>}
        </div>
        <Button variant="ghost" size="sm" onClick={remove}><Trash2Icon />{isNew ? 'Cancel' : 'Delete'}</Button>
      </div>

      <LivePreview slug={slug} doc={preview} themes={themes} height={height} hasBundle={hasBundle} name={item.name} />

      {!isNew && item.props.length > 0 && (
        <Section title="Props" description="Read from index.d.ts.">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[13px]">
              <thead className="text-xs text-subtle"><tr><th className="py-1.5 pr-3 font-medium">Prop</th><th className="py-1.5 pr-3 font-medium">Type</th><th className="py-1.5 font-medium">Notes</th></tr></thead>
              <tbody>{item.props.map((p) => <tr key={p.name} className="border-t border-border align-top"><td className="py-1.5 pr-3 font-mono">{p.name}{p.optional ? '?' : ''}</td><td className="py-1.5 pr-3 font-mono text-[12px]">{p.type}</td><td className="py-1.5 text-subtle">{p.doc}</td></tr>)}</tbody>
            </table>
          </div>
        </Section>
      )}
      {!isNew && item.usage.element && (
        <Section title="Use it" description="Ready to copy.">
          <CopyRow text={item.usage.element} label="Copy the HTML" />
          <pre className="overflow-auto rounded-lg bg-tint p-3 font-mono text-[12px] whitespace-pre-wrap">{item.usage.react}</pre>
          <div><CopyButton text={item.usage.react} label="Copy for React" /></div>
        </Section>
      )}

      <Section title="Edit" description="Its group, preview page and README.">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem]">
          <Field id="live-group" label="Group"><Input id="live-group" value={group} maxLength={40} placeholder="Actions" onChange={(e) => setGroup(e.target.value)} /></Field>
          <Field id="live-subtitle" label="Subtitle" optional><Input id="live-subtitle" value={subtitle} maxLength={200} onChange={(e) => setSubtitle(e.target.value)} /></Field>
          <Field id="live-height" label="Height px"><NumInput id="live-height" value={height} min={40} max={4000} onChange={(v) => setHeight(Math.round(v))} /></Field>
        </div>
        <Field id="live-preview" label="preview.html" hint="A small HTML page that renders this one component from the bundle. React, the tokens and the bundle are already loaded. No iframes.">
          <div className="flex flex-wrap gap-2"><FilePick label="Load a file" accept=".html,.htm,text/html" max={LIMITS.preview} onText={(t) => setPreview(t)} /></div>
          {preview === null
            ? <div className="h-40 animate-pulse rounded-lg bg-tint" />
            : <Textarea id="live-preview" value={preview} spellCheck={false} onChange={(e) => setPreview(e.target.value)} className="max-h-96 min-h-48 font-mono text-[12px] md:text-[12px] field-sizing-fixed" />}
        </Field>
        <Field id="live-readme" label="README" hint="How and when to use it, in Markdown. The first sentence is the summary agents and the brand book show.">
          <div className="flex flex-wrap gap-2"><FilePick label="Load a file" accept=".md,.markdown,text/markdown" max={LIMITS.readme} onText={(t) => setReadme(t)} /></div>
          <Textarea id="live-readme" value={readme} spellCheck onChange={(e) => setReadme(e.target.value)} className="max-h-80 min-h-28 font-mono text-[13px] md:text-[13px] field-sizing-fixed" />
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={save} disabled={!dirty || busy}>{busy ? 'Saving…' : 'Save'}</Button>
          {!dirty && !busy && <span className="text-sm text-subtle">Saved</span>}
        </div>
        {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
        {warnings.length > 0 && <ul className="grid gap-1 rounded-lg bg-warn-bg px-3 py-2 text-[13px] text-warn">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      </Section>
    </div>
  )
}

/**
 * The live preview of a draft: the server wraps it (React 18, tokens,
 * bundle, a strict policy) and the frame runs it with scripts but never
 * same-origin. It grows to the height the preview reports (40 to 4000 px)
 * and swaps theme by message, without reloading.
 */
function LivePreview({ slug, doc, themes, height, hasBundle, name }: { slug: string; doc: string | null; themes: Theme[]; height: number; hasBundle: boolean; name: string }) {
  const [theme, setTheme] = useState(themes[0]?.id ?? 'light')
  const [html, setHtml] = useState('')
  const [error, setError] = useState('')
  const [failed, setFailed] = useState(false)
  const [h, setH] = useState(height)
  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => { if (!themes.some((t) => t.id === theme)) setTheme(themes[0]?.id ?? 'light') }, [themes, theme])
  useEffect(() => setH(height), [height])

  // The document, a moment after the last edit. The theme rides along so a fresh document opens in it.
  const themeRef = useRef(theme)
  themeRef.current = theme
  useEffect(() => {
    if (doc === null || doc.trim() === '') { setHtml(''); return }
    const timer = setTimeout(async () => {
      const r = await dsCall<{ html: string }>('POST', dsPath(slug, '/components/render'), { preview_html: doc, theme: themeRef.current })
      if (!r.ok) { setError(r.message); return }
      setError('')
      setFailed(false)
      setHtml(r.data.html)
    }, 500)
    return () => clearTimeout(timer)
  }, [doc, slug])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return
      const d = e.data as { airedPreview?: unknown; h?: unknown; failed?: unknown } | null
      if (!d || d.airedPreview !== 1) return
      if (d.failed === true) setFailed(true)
      else if (typeof d.h === 'number' && Number.isFinite(d.h)) setH(Math.max(40, Math.min(4000, Math.ceil(d.h))))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  useEffect(() => { frame.current?.contentWindow?.postMessage({ airedTheme: theme }, '*') }, [theme])

  const shown = html
  return (
    <Section title="Preview" description={hasBundle ? 'Live, with your bundle and tokens, including unsaved edits.' : 'Upload a bundle to see the component itself.'}
      action={themes.length > 1 && (
        <NativeSelect aria-label="Preview theme" value={theme} onChange={(e) => setTheme(e.target.value)} className="w-36">
          {themes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </NativeSelect>
      )}>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {failed && <p className="text-sm text-warn" role="status">Preview failed to load. Check that the bundle sets the namespace and that the preview’s script runs.</p>}
      {shown
        ? <iframe ref={frame} title={`${name} preview`} sandbox="allow-scripts" referrerPolicy="no-referrer" className="w-full rounded-lg border border-border bg-white" style={{ height: h }} srcDoc={shown}
            onLoad={() => frame.current?.contentWindow?.postMessage({ airedTheme: themeRef.current }, '*')} />
        : <div className="flex h-24 items-center justify-center rounded-lg border border-dashed border-border text-sm text-subtle">Write a preview.html to see it here.</div>}
    </Section>
  )
}

// --- HTML snippets -------------------------------------------------------------------------------

function Snippets({ items, setItems, tokensCss, fontsHref, themes }: {
  items: CompDraft[]; setItems: (fn: (c: CompDraft[]) => CompDraft[]) => void; tokensCss: string; fontsHref: string | null; themes: Theme[]
}) {
  const [sel, setSel] = useState(0)
  const [theme, setTheme] = useState(themes[0]?.id ?? 'light')
  useEffect(() => { if (sel >= items.length) setSel(Math.max(0, items.length - 1)) }, [items.length, sel])
  useEffect(() => { if (!themes.some((t) => t.id === theme)) setTheme(themes[0]?.id ?? 'light') }, [themes, theme])

  const cur = items[sel]
  const set = (patch: Partial<CompDraft>) => setItems((list) => list.map((c, i) => (i === sel ? { ...c, ...patch } : c)))
  const add = () => {
    let name = NEW_COMPONENT.name
    for (let n = 2; items.some((c) => c.name.toLowerCase() === name.toLowerCase()); n++) name = `${NEW_COMPONENT.name} ${n}`
    setItems((list) => [...list, { ...NEW_COMPONENT, name, key: compKey() }])
    setSel(items.length)
  }

  return (
    <div className="grid min-w-0 gap-5 lg:grid-cols-[14rem_minmax(0,1fr)]">
      <Section title="Snippets" description={`${items.length} of ${MAX_COMPONENTS}`} className="content-start"
        action={<Button variant="outline" size="sm" onClick={add} disabled={items.length >= MAX_COMPONENTS}><PlusIcon />Add</Button>}>
        <ul className="grid gap-1">
          {items.map((c, i) => (
            <li key={c.key}>
              <button type="button" onClick={() => setSel(i)} aria-current={i === sel}
                className={cn('flex w-full min-w-0 flex-col items-start rounded-lg px-2.5 py-1.5 text-left hover:bg-tint', i === sel && 'bg-tint')}>
                <span className="w-full truncate text-sm font-medium">{c.name || 'Untitled'}</span>
                {c.group && <span className="w-full truncate text-xs text-subtle">{c.group}</span>}
              </button>
            </li>
          ))}
          {items.length === 0 && <li className="px-1 text-sm text-muted-foreground">No snippets yet.</li>}
        </ul>
      </Section>

      {cur ? (
        <div className="grid min-w-0 content-start gap-5">
          <Section title={cur.name || 'Untitled'}
            action={<Button variant="ghost" size="sm" onClick={() => setItems((list) => list.filter((_, i) => i !== sel))}><Trash2Icon />Remove</Button>}>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_7rem]">
              <Field id="comp-name" label="Name"><Input id="comp-name" value={cur.name} maxLength={40} onChange={(e) => set({ name: e.target.value })} /></Field>
              <Field id="comp-group" label="Group"><Input id="comp-group" value={cur.group} maxLength={40} onChange={(e) => set({ group: e.target.value })} /></Field>
              <Field id="comp-height" label="Height px"><NumInput id="comp-height" value={cur.height} min={40} max={800} onChange={(v) => set({ height: Math.round(v) })} /></Field>
            </div>
            <Field id="comp-usage" label="Usage" hint="When to use it, for people and agents.">
              <Textarea id="comp-usage" value={cur.usage} maxLength={1200} rows={2} onChange={(e) => set({ usage: e.target.value })} />
            </Field>
            <div className="grid min-w-0 gap-3 xl:grid-cols-2">
              <Field id="comp-html" label="HTML" hint="Kept to a safe list of elements and attributes when saved; no scripts.">
                <Textarea id="comp-html" value={cur.html} spellCheck={false} onChange={(e) => set({ html: e.target.value })} className="max-h-80 min-h-40 font-mono text-[12px] md:text-[12px]" />
              </Field>
              <Field id="comp-css" label="CSS" hint={<>Use the tokens’ variables, like <code>var(--color-primary)</code>. No @import, url() or fonts.</>}>
                <Textarea id="comp-css" value={cur.css} spellCheck={false} onChange={(e) => set({ css: e.target.value })} className="max-h-80 min-h-40 font-mono text-[12px] md:text-[12px]" />
              </Field>
            </div>
          </Section>

          <Section title="Preview" description="Drawn with the saved tokens; save the Colors tab to see colour changes here."
            action={themes.length > 1 && (
              <NativeSelect aria-label="Snippet preview theme" value={theme} onChange={(e) => setTheme(e.target.value)} className="w-36">
                {themes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </NativeSelect>
            )}>
            <iframe title={`${cur.name} preview`} sandbox="" referrerPolicy="no-referrer" className="w-full rounded-lg border border-border bg-white" style={{ height: cur.height }}
              srcDoc={componentSrcDoc({ tokensCss, fontsHref, css: cur.css, html: cur.html, theme })} />
          </Section>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Add a snippet to start.</p>
      )}
    </div>
  )
}
