// The editor's Components tab: small HTML + CSS snippets drawn with the
// system's tokens. The live preview is an iframe with sandbox="" (no script,
// an opaque origin) built from the saved tokens.css and the drafted snippet.

import { useEffect, useState } from 'react'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Field, NativeSelect } from '@/components/sources/fields'
import { NumInput, Section } from '@/components/design-system/fields'
import { MAX_COMPONENTS, componentSrcDoc, type Theme } from '@/lib/design-systems'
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

export function ComponentsTab({ items, setItems, tokensCss, fontsHref, themes }: {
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
      <Section title="Components" description={`${items.length} of ${MAX_COMPONENTS}`} className="content-start"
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
          {items.length === 0 && <li className="px-1 text-sm text-muted-foreground">No components yet.</li>}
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
              <NativeSelect aria-label="Preview theme" value={theme} onChange={(e) => setTheme(e.target.value)} className="w-36">
                {themes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </NativeSelect>
            )}>
            <iframe title={`${cur.name} preview`} sandbox="" referrerPolicy="no-referrer" className="w-full rounded-lg border border-border bg-white" style={{ height: cur.height }}
              srcDoc={componentSrcDoc({ tokensCss, fontsHref, css: cur.css, html: cur.html, theme })} />
          </Section>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Add a component to start.</p>
      )}
    </div>
  )
}
