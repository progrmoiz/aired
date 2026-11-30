// Small inputs the design system editor is built from: a number field that
// lets you clear it while typing, a colour cell (swatch, picker, hex and a
// contrast badge), a font picker, and each tab's save bar.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/sources/fields'
import { cn } from '@/lib/utils'
import { HEX_RE, contrastRatio, normHex, type FontList } from '@/lib/design-systems'

export function NumInput({ value, onChange, min, max, step = 1, className, ...rest }: {
  value: number; onChange: (n: number) => void; min: number; max: number; step?: number; className?: string; 'aria-label'?: string; id?: string
}) {
  const [text, setText] = useState(String(value))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only an outside change to value resets the text
  useEffect(() => { if (Number(text) !== value) setText(String(value)) }, [value])
  const n = Number(text)
  const ok = text.trim() !== '' && Number.isFinite(n) && n >= min && n <= max
  return (
    <Input {...rest} type="number" inputMode="decimal" min={min} max={max} step={step} value={text} aria-invalid={!ok}
      className={cn('h-8 tabular-nums', className)}
      onChange={(e) => { setText(e.target.value); const v = Number(e.target.value); if (e.target.value.trim() !== '' && Number.isFinite(v) && v >= min && v <= max) onChange(v) }}
      onBlur={() => { if (!ok) setText(String(value)) }} />
  )
}

export function ContrastBadge({ ratio }: { ratio: number }) {
  const label = ratio.toFixed(1) + ':1'
  if (ratio >= 4.5) return <span className="shrink-0 text-[11px] font-medium whitespace-nowrap text-ok tabular-nums" title="Passes 4.5:1 on this theme’s background: fine for body text">✓ {label}</span>
  if (ratio >= 3) return <span className="shrink-0 text-[11px] font-medium whitespace-nowrap text-warn tabular-nums" title="3:1 to 4.5:1: large text, icons and borders only">{label}</span>
  return <span className="shrink-0 text-[11px] font-medium whitespace-nowrap text-destructive tabular-nums" title="Under 3:1 on this theme’s background: hard to read as text">✗ {label}</span>
}

/** One colour in one theme: a swatch that opens the picker, the hex, and its contrast on the theme's background. */
export function ColorCell({ value, background, onChange, label, isBackground, showContrast = true }: {
  value: string; background: string; onChange: (v: string) => void; label: string; isBackground: boolean
  /** Whether this colour is for text (or is the primary), so its contrast on the background matters. */
  showContrast?: boolean
}) {
  const [text, setText] = useState(value)
  // While you type, the hex stays as typed ("#000" isn't rewritten to "#000000" under the cursor).
  const typing = useRef(false)
  useEffect(() => { if (!typing.current) setText(value) }, [value])
  const opaque = (normHex(value) ?? '#000000').slice(0, 7)
  const alpha = value.length === 9 ? value.slice(7) : ''
  return (
    <div className="flex items-center gap-1.5">
      <label className="relative size-7 shrink-0 cursor-pointer overflow-hidden rounded-md border border-black/15 bg-[repeating-conic-gradient(#ccc_0_25%,#fff_0_50%)] bg-[length:10px_10px]" title={`Pick ${label}`}>
        <span className="absolute inset-0" style={{ background: value }} />
        <input type="color" aria-label={`${label} colour picker`} value={opaque} onChange={(e) => onChange(e.target.value + alpha)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
      </label>
      <Input aria-label={`${label} hex`} value={text} spellCheck={false} maxLength={9} aria-invalid={!HEX_RE.test(text.trim())}
        className="h-7 w-[6.5rem] px-2 font-mono text-[12px] md:text-[12px]"
        onChange={(e) => { setText(e.target.value); const n = normHex(e.target.value); if (n) onChange(n) }}
        onFocus={() => { typing.current = true }}
        onBlur={() => { typing.current = false; setText(value) }} />
      {isBackground ? <span className="text-[11px] text-subtle">bg</span> : showContrast ? <ContrastBadge ratio={contrastRatio(value, background)} /> : null}
    </div>
  )
}

export function FontSelect({ id, value, onChange, fonts, className, label }: { id?: string; value: string; onChange: (v: string) => void; fonts: FontList | null; className?: string; label?: string }) {
  const groups = useMemo(() => {
    const by = new Map<string, string[]>()
    for (const f of fonts?.fonts ?? []) by.set(f.category, [...(by.get(f.category) ?? []), f.name])
    return [...by.entries()]
  }, [fonts])
  const known = fonts === null || fonts.fonts.some((f) => f.name === value) || fonts.system.some((f) => f.name === value)
  return (
    <NativeSelect id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className={cn('w-full', className)}>
      {!known && <option value={value}>{value}</option>}
      {fonts === null && <option value={value}>{value}</option>}
      {groups.map(([cat, names]) => (
        <optgroup key={cat} label={cat[0]!.toUpperCase() + cat.slice(1)}>{names.map((n) => <option key={n} value={n}>{n}</option>)}</optgroup>
      ))}
      {fonts && <optgroup label="System (loads nothing)">{fonts.system.map((f) => <option key={f.name} value={f.name}>{f.name}</option>)}</optgroup>}
    </NativeSelect>
  )
}

export type SaveState = { error: string; field: string | null; warnings: string[] } | null

/** A tab's save button, with what came back: the error (and its field) or the contrast warnings. */
export function SaveBar({ dirty, saving, onSave, onReset, state, extra }: {
  dirty: boolean; saving: boolean; onSave: () => void; onReset: () => void; state: SaveState; extra?: ReactNode
}) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <Button size="lg" onClick={onSave} disabled={!dirty || saving}>{saving ? 'Saving…' : 'Save'}</Button>
        {dirty && !saving && <Button variant="ghost" onClick={onReset}>Discard changes</Button>}
        {!dirty && !saving && <span className="text-sm text-subtle">Saved</span>}
        {extra}
      </div>
      {state?.error && <p className="text-sm text-destructive" role="alert">{state.error}{state.field && <span className="text-subtle"> ({state.field})</span>}</p>}
      {state && state.warnings.length > 0 && (
        <ul className="grid gap-1 rounded-lg bg-warn-bg px-3 py-2 text-[13px] text-warn">
          {state.warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
    </div>
  )
}

export function Section({ title, description, action, children, className }: { title: string; description?: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('grid min-w-0 gap-3 rounded-xl border border-border bg-card px-5 py-4', className)}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-[15px] font-medium">{title}</h2>
          {description && <p className="mt-0.5 text-[13px] text-subtle">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}
