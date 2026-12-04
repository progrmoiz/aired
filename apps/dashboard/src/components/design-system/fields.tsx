// Small inputs the design system editor is built from: a number field that
// lets you clear it while typing, a colour cell (swatch, picker, any colour
// value or alias, and a contrast badge), a font field that takes any Google
// Fonts family, a length field, and each tab's save bar.

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { colorValue, contrastRatio, fontOk, parseLength, type FontFamily, type FontList, type Length } from '@/lib/design-systems'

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


/**
 * One colour in one theme: a swatch that opens the picker, the value as
 * typed (hex, rgb(), hsl(), oklch(), oklab(), lab(), lch(), color(), or
 * another colour's name in braces like {brand-500}), and its contrast where
 * that matters. `resolved` is the sRGB hex the value comes to.
 */
export function ColorCell({ value, resolved, onChange, label, isBackground, contrastOn, aliasList }: {
  value: string; resolved: string | null; onChange: (v: string) => void; label: string; isBackground: boolean
  /** The hex this colour's contrast is measured on (the background, or <x> for an on-<x> colour); null shows no badge. */
  contrastOn: string | null
  /** The id of a datalist with the other colours as "{name}" aliases. */
  aliasList?: string
}) {
  const [text, setText] = useState(value)
  // While you type, the value stays as typed ("#000" isn't rewritten to "#000000" under the cursor).
  const typing = useRef(false)
  useEffect(() => { if (!typing.current) setText(value) }, [value])
  const opaque = (resolved ?? '#000000').slice(0, 7)
  const alpha = resolved !== null && resolved.length === 9 ? resolved.slice(7) : ''
  const valid = colorValue(text) !== null
  const notHex = !value.startsWith('#')
  return (
    <div className="flex items-center gap-1.5">
      <label className="relative size-7 shrink-0 cursor-pointer overflow-hidden rounded-md border border-black/15 bg-[repeating-conic-gradient(#ccc_0_25%,#fff_0_50%)] bg-[length:10px_10px]" title={`Pick ${label}`}>
        <span className="absolute inset-0" style={{ background: resolved ?? 'transparent' }} />
        <input type="color" aria-label={`${label} colour picker`} value={opaque} onChange={(e) => onChange(e.target.value + alpha)} className="absolute inset-0 size-full cursor-pointer opacity-0" />
      </label>
      <div className="grid min-w-0">
        <Input aria-label={`${label} value`} value={text} spellCheck={false} maxLength={120} aria-invalid={!valid} list={aliasList}
          title="Hex, rgb(), hsl(), oklch(), oklab(), lab(), lch(), color(), or {another-colour}"
          className="h-7 w-[11.5rem] px-2 font-mono text-[12px] md:text-[12px]"
          onChange={(e) => { setText(e.target.value); const n = colorValue(e.target.value); if (n) onChange(n) }}
          onFocus={() => { typing.current = true }}
          onBlur={() => { typing.current = false; setText(value) }} />
        {notHex && resolved !== null && <span className="truncate pl-2 font-mono text-[10.5px] text-subtle">{value.startsWith('{') ? '→ ' : '≈ '}{resolved}</span>}
        {notHex && resolved === null && <span className="pl-2 text-[10.5px] text-destructive">Points at no colour</span>}
      </div>
      {isBackground ? <span className="text-[11px] text-subtle">bg</span> : contrastOn !== null && resolved !== null ? <ContrastBadge ratio={contrastRatio(resolved, contrastOn)} /> : null}
    </div>
  )
}

/**
 * A font: any Google Fonts family name (letters, digits and spaces, like
 * Inter or Noto Sans JP), a system stack, an uploaded family, or a key of
 * the system's font families. aired's own list and the families are
 * offered as suggestions.
 */
export function FontInput({ id, value, onChange, fonts, families, uploaded = [], className, label }: {
  id?: string; value: string; onChange: (v: string) => void; fonts: FontList | null; families: FontFamily[]; uploaded?: string[]; className?: string; label?: string
}) {
  const [text, setText] = useState(value)
  useEffect(() => { setText(value) }, [value])
  const listId = useId()
  const ok = fontOk(text, families, uploaded)
  return (
    <>
      <Input id={id} aria-label={label} value={text} list={listId} spellCheck={false} maxLength={60} aria-invalid={!ok}
        title="Any Google Fonts family name, system-sans / system-serif / system-mono, or one of this system's font families"
        className={cn('h-8', className)}
        onChange={(e) => { setText(e.target.value); if (fontOk(e.target.value, families, uploaded)) onChange(e.target.value.trim()) }}
        onBlur={() => { if (!ok) setText(value) }} />
      <datalist id={listId}>
        {families.map((f) => <option key={`k-${f.key}`} value={f.key}>Family: {f.stack}</option>)}
        {uploaded.map((u) => <option key={`u-${u}`} value={u}>Uploaded font</option>)}
        {fonts?.fonts.map((f) => <option key={f.name} value={f.name}>{f.category}</option>)}
        {fonts?.system.map((f) => <option key={f.name} value={f.name}>System (loads nothing)</option>)}
      </datalist>
    </>
  )
}

/** A length: a plain number (px) or "16px", "1rem", "1em", "50%", "0". Keeps what you type until it's a length. */
export function LengthInput({ value, onChange, className, ...rest }: { value: Length; onChange: (v: Length) => void; className?: string; 'aria-label'?: string }) {
  const [text, setText] = useState(String(value))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only an outside change resets the text
  useEffect(() => { if (parseLength(text) !== value) setText(String(value)) }, [value])
  const ok = parseLength(text) !== null
  return (
    <Input {...rest} value={text} spellCheck={false} maxLength={24} aria-invalid={!ok} placeholder="16 or 1rem"
      className={cn('h-8 font-mono text-[12px] tabular-nums md:text-[12px]', className)}
      onChange={(e) => { setText(e.target.value); const v = parseLength(e.target.value); if (v !== null) onChange(v) }}
      onBlur={() => { if (!ok) setText(String(value)) }} />
  )
}

/** Text that's only taken once `valid` says so; shown as invalid until then. */
export function CheckedInput({ value, onChange, valid, className, ...rest }: {
  value: string; onChange: (v: string) => void; valid: (v: string) => boolean; className?: string; 'aria-label'?: string; placeholder?: string; maxLength?: number; list?: string
}) {
  const [text, setText] = useState(value)
  useEffect(() => { setText(value) }, [value])
  return (
    <Input {...rest} value={text} spellCheck={false} aria-invalid={!valid(text)} className={cn('h-8 font-mono text-[12px] md:text-[12px]', className)}
      onChange={(e) => { setText(e.target.value); if (valid(e.target.value)) onChange(e.target.value.trim()) }}
      onBlur={() => { if (!valid(text)) setText(value) }} />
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
