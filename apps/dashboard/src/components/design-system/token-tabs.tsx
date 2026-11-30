// The editor's token tabs: Colors (themes, roles, a colour per theme with its
// contrast), Typography (fonts and type styles with a live sample), and
// Spacing (spacing, radius and shadow scales with a visual sample).

import { PlusIcon, Trash2Icon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/sources/fields'
import { ColorCell, FontSelect, NumInput, Section } from '@/components/design-system/fields'
import {
  MAX_THEMES, ROLE_KEYS, finalName, fontStack, themeBackground, typedName,
  type ColorToken, type ContrastCheck, type FontList, type RoleKey, type ScaleToken, type ShadowToken, type Tokens, type TypeStyle,
} from '@/lib/design-systems'

type SetTokens = (fn: (t: Tokens) => Tokens) => void

const ROLE_HINTS: Record<RoleKey, string> = {
  primary: 'Links, buttons, the deck’s top bar',
  accent: 'Quotes and highlights',
  background: 'Page background; contrast is checked against it',
  text: 'Body text',
}

// --- Colors -------------------------------------------------------------------------------

/** A colour meant for text on the page background, by its role or name (the same rule as the server's contrast checks, lib/design-system.ts isTextToken). */
function isTextColor(name: string, textRole: string | null | undefined): boolean {
  if (name.startsWith('on-') || name.includes('-on-')) return false
  return name === textRole || /^(text|fg|foreground|muted)(-|$)/.test(name) || /-(text|fg|foreground)(-\d+)?$/.test(name) || name.includes('text-')
}

export function ColorsTab({ tokens, setTokens, contrast }: { tokens: Tokens; setTokens: SetTokens; contrast: ContrastCheck[] }) {
  const { themes, colors, roles } = tokens

  const setColor = (i: number, patch: Partial<ColorToken>) => setTokens((t) => ({ ...t, colors: t.colors.map((c, j) => (j === i ? { ...c, ...patch } : c)) }))
  const renameColor = (i: number, typed: string) => setTokens((t) => {
    const old = t.colors[i]!.name
    const name = typedName(typed)
    const fixed = finalName(name)
    const r = { ...t.roles }
    // Roles follow a colour they point at when it's renamed.
    if (fixed !== null) for (const k of ROLE_KEYS) if (r[k] === old) r[k] = fixed
    return { ...t, roles: r, colors: t.colors.map((c, j) => (j === i ? { ...c, name } : c)) }
  })
  const removeColor = (i: number) => setTokens((t) => {
    const old = t.colors[i]!.name
    const r = { ...t.roles }
    for (const k of ROLE_KEYS) if (r[k] === old) r[k] = null
    return { ...t, roles: r, colors: t.colors.filter((_, j) => j !== i) }
  })
  const addColor = () => setTokens((t) => {
    let n = t.colors.length + 1
    while (t.colors.some((c) => c.name === `color-${n}`)) n++
    const value = Object.fromEntries(t.themes.map((th) => [th.id, '#888888']))
    return { ...t, colors: [...t.colors, { name: `color-${n}`, group: t.colors.at(-1)?.group ?? '', value, usage: '' }] }
  })

  const renameTheme = (i: number, name: string) => setTokens((t) => {
    const th = t.themes[i]!
    const wanted = finalName(name, 24)
    // The theme's id follows its name when that's free; colour values move with it.
    const id = wanted !== null && !t.themes.some((o, j) => j !== i && o.id === wanted) ? wanted : th.id
    const colors = id === th.id ? t.colors : t.colors.map((c) => {
      const value: Record<string, string> = {}
      for (const o of t.themes) value[o.id === th.id ? id : o.id] = c.value[o.id] ?? '#000000'
      return { ...c, value }
    })
    return { ...t, colors, themes: t.themes.map((o, j) => (j === i ? { id, name: name.slice(0, 30) } : o)) }
  })
  const addTheme = () => setTokens((t) => {
    let n = t.themes.length + 1
    while (t.themes.some((o) => o.id === `theme-${n}`)) n++
    const id = `theme-${n}`
    const first = t.themes[0]!.id
    return { ...t, themes: [...t.themes, { id, name: `Theme ${n}` }], colors: t.colors.map((c) => ({ ...c, value: { ...c.value, [id]: c.value[first] ?? '#000000' } })) }
  })
  const removeTheme = (i: number) => setTokens((t) => {
    const id = t.themes[i]!.id
    return { ...t, themes: t.themes.filter((_, j) => j !== i), colors: t.colors.map((c) => { const { [id]: _gone, ...rest } = c.value; return { ...c, value: rest } }) }
  })

  const names = colors.map((c) => finalName(c.name)).filter((n): n is string => n !== null)
  const backgrounds = Object.fromEntries(themes.map((th) => [th.id, themeBackground(tokens, th.id)]))

  return (
    <div className="grid min-w-0 gap-5">
      <Section title="Themes" description={`Up to ${MAX_THEMES}. Every colour has one value per theme; the first theme is the default.`}
        action={themes.length < MAX_THEMES && <Button variant="outline" size="sm" onClick={addTheme}><PlusIcon />Add theme</Button>}>
        <div className="flex flex-wrap gap-2">
          {themes.map((th, i) => (
            <div key={i} className="flex items-center gap-1.5 rounded-lg border border-border py-1 pr-1 pl-2">
              <span className="size-4 shrink-0 rounded-full border border-black/15" style={{ background: backgrounds[th.id] }} aria-hidden="true" />
              <Input aria-label={`Theme ${i + 1} name`} value={th.name} maxLength={30} className="h-7 w-32" onChange={(e) => renameTheme(i, e.target.value)} />
              <code className="text-[11px] text-subtle">{th.id}</code>
              {themes.length > 1 && <Button variant="ghost" size="icon-xs" aria-label={`Remove theme ${th.name}`} onClick={() => removeTheme(i)}><XIcon /></Button>}
            </div>
          ))}
        </div>
      </Section>

      <Section title="Roles" description="Which colours aired’s own Markdown docs and decks draw with.">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {ROLE_KEYS.map((k) => (
            <div key={k} className="grid gap-1.5">
              <Label htmlFor={`role-${k}`} className="capitalize">{k}</Label>
              <NativeSelect id={`role-${k}`} value={roles[k] ?? ''} onChange={(e) => setTokens((t) => ({ ...t, roles: { ...t.roles, [k]: e.target.value === '' ? null : e.target.value } }))} className="w-full">
                <option value="">None</option>
                {names.map((n) => <option key={n} value={n}>{n}</option>)}
              </NativeSelect>
              <p className="text-xs text-subtle">{ROLE_HINTS[k]}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Colours" description={<>Text colours and the primary colour show their contrast on that theme’s background: ✓ is 4.5:1 or more (body text), amber is 3:1 (large text and icons).</>}
        action={<Button variant="outline" size="sm" onClick={addColor} disabled={colors.length >= 200}><PlusIcon />Add colour</Button>}>
        <div className="-mx-5 overflow-x-auto px-5">
          <table className="w-full min-w-[640px] border-separate border-spacing-0 text-sm">
            <thead>
              <tr className="text-left text-xs text-subtle">
                <th className="pb-2 pr-2 font-medium">Name</th>
                <th className="pb-2 pr-2 font-medium">Group</th>
                {themes.map((th) => <th key={th.id} className="pb-2 pr-2 font-medium">{th.name}</th>)}
                <th className="pb-2 pr-2 font-medium">Usage</th>
                <th className="w-8 pb-2" />
              </tr>
            </thead>
            <tbody>
              {colors.map((c, i) => {
                const isBg = c.name === (roles.background ?? 'background')
                const showContrast = isTextColor(c.name, roles.text) || c.name === roles.primary
                return (
                  <tr key={i} className="align-top">
                    <td className="border-t border-border py-2 pr-2"><Input aria-label={`Colour ${i + 1} name`} value={c.name} spellCheck={false} aria-invalid={finalName(c.name) === null} className="h-7 w-36 font-mono text-[12px] md:text-[12px]" onChange={(e) => renameColor(i, e.target.value)} /></td>
                    <td className="border-t border-border py-2 pr-2"><Input aria-label={`${c.name} group`} value={c.group} maxLength={40} className="h-7 w-28" onChange={(e) => setColor(i, { group: e.target.value })} /></td>
                    {themes.map((th) => (
                      <td key={th.id} className="border-t border-border py-2 pr-2">
                        <ColorCell label={`${c.name} in ${th.name}`} value={c.value[th.id] ?? '#000000'} background={backgrounds[th.id]!} isBackground={isBg} showContrast={showContrast}
                          onChange={(v) => setColor(i, { value: { ...c.value, [th.id]: v } })} />
                      </td>
                    ))}
                    <td className="border-t border-border py-2 pr-2"><Input aria-label={`${c.name} usage`} value={c.usage} maxLength={400} placeholder="When to use it" className="h-7 min-w-44" onChange={(e) => setColor(i, { usage: e.target.value })} /></td>
                    <td className="border-t border-border py-2"><Button variant="ghost" size="icon-sm" aria-label={`Remove ${c.name}`} onClick={() => removeColor(i)}><Trash2Icon /></Button></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Section>

      {contrast.length > 0 && (
        <Section title="Contrast checks" description="From the saved colours: text on the background, primary on the background, and text on primary.">
          <ul className="grid gap-1 sm:grid-cols-2">
            {contrast.map((c, i) => (
              <li key={i} className="flex items-center justify-between gap-3 rounded-lg bg-tint/60 px-3 py-1.5 text-[13px]">
                <span className="min-w-0 truncate"><code>{c.fg}</code> on <code>{c.bg}</code> <span className="text-subtle">· {c.theme}</span></span>
                <span className={c.pass ? 'shrink-0 font-medium text-ok tabular-nums' : 'shrink-0 font-medium text-destructive tabular-nums'}>{c.pass ? '✓' : '✗'} {c.ratio.toFixed(1)}:1 <span className="font-normal text-subtle">/ {c.min}</span></span>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  )
}

// --- Typography ---------------------------------------------------------------------------

const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900]

export function TypeTab({ tokens, setTokens, fonts }: { tokens: Tokens; setTokens: SetTokens; fonts: FontList | null }) {
  const setStyle = (i: number, patch: Partial<TypeStyle>) => setTokens((t) => ({ ...t, type: t.type.map((s, j) => (j === i ? { ...s, ...patch } : s)) }))
  const add = () => setTokens((t) => {
    let n = t.type.length + 1
    while (t.type.some((s) => s.name === `style-${n}`)) n++
    return { ...t, type: [...t.type, { name: `style-${n}`, group: 'Text', family: t.fonts.body, size: 16, weight: 400, lineHeight: 1.5, letterSpacing: 0, usage: '' }] }
  })
  const setFont = (k: 'heading' | 'body' | 'mono', v: string) => setTokens((t) => ({ ...t, fonts: { ...t.fonts, [k]: v } }))

  return (
    <div className="grid min-w-0 gap-5">
      <Section title="Fonts" description="What aired’s Markdown docs and decks use, and the --font-heading, --font-body and --font-mono variables.">
        <div className="grid gap-3 sm:grid-cols-3">
          {(['heading', 'body', 'mono'] as const).map((k) => (
            <div key={k} className="grid gap-1.5">
              <Label htmlFor={`font-${k}`} className="capitalize">{k}</Label>
              <FontSelect id={`font-${k}`} value={tokens.fonts[k]} fonts={fonts} onChange={(v) => setFont(k, v)} />
              <p className="truncate text-[15px]" style={{ fontFamily: fontStack(tokens.fonts[k], fonts) }}>Aa Bb 0123 — {tokens.fonts[k]}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Type styles" description={<>Each becomes <code>--text-&lt;name&gt;-*</code> variables and a <code>.ds-text-&lt;name&gt;</code> class. aired’s docs use h1, h2, h3, body and code by name; decks use display for the cover.</>}
        action={<Button variant="outline" size="sm" onClick={add} disabled={tokens.type.length >= 40}><PlusIcon />Add style</Button>}>
        <div className="grid gap-3">
          {tokens.type.map((s, i) => (
            <div key={i} className="grid min-w-0 gap-3 rounded-lg border border-border p-3">
              <div className="grid min-w-0 gap-2 sm:grid-cols-[8rem_7rem_minmax(10rem,1fr)_5rem_6rem_5rem_5.5rem_auto] sm:items-end">
                <MiniField label="Name"><Input value={s.name} spellCheck={false} aria-invalid={finalName(s.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => setStyle(i, { name: typedName(e.target.value) })} /></MiniField>
                <MiniField label="Group"><Input value={s.group} maxLength={40} className="h-8" onChange={(e) => setStyle(i, { group: e.target.value })} /></MiniField>
                <MiniField label="Font"><FontSelect value={s.family} fonts={fonts} label={`${s.name} font`} onChange={(v) => setStyle(i, { family: v })} /></MiniField>
                <MiniField label="Size px"><NumInput value={s.size} min={8} max={160} onChange={(v) => setStyle(i, { size: v })} aria-label={`${s.name} size`} /></MiniField>
                <MiniField label="Weight">
                  <NativeSelect aria-label={`${s.name} weight`} value={String(s.weight)} onChange={(e) => setStyle(i, { weight: Number(e.target.value) })} className="w-full">
                    {WEIGHTS.map((w) => <option key={w} value={w}>{w}</option>)}
                  </NativeSelect>
                </MiniField>
                <MiniField label="Line ht"><NumInput value={s.lineHeight} min={0.8} max={3} step={0.05} onChange={(v) => setStyle(i, { lineHeight: v })} aria-label={`${s.name} line height`} /></MiniField>
                <MiniField label="Tracking em"><NumInput value={s.letterSpacing} min={-0.2} max={0.5} step={0.005} onChange={(v) => setStyle(i, { letterSpacing: v })} aria-label={`${s.name} letter spacing`} /></MiniField>
                <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} onClick={() => setTokens((t) => ({ ...t, type: t.type.filter((_, j) => j !== i) }))}><Trash2Icon /></Button>
              </div>
              <p className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap" style={{ fontFamily: fontStack(s.family, fonts), fontSize: Math.min(s.size, 72), fontWeight: s.weight, lineHeight: s.lineHeight, letterSpacing: `${s.letterSpacing}em` }}>
                {s.group.toLowerCase().includes('code') ? 'const visits = 28_530 // +18%' : 'Visits grew 18% in November'}
              </p>
              <Input aria-label={`${s.name} usage`} value={s.usage} maxLength={400} placeholder="When to use it" className="h-8" onChange={(e) => setStyle(i, { usage: e.target.value })} />
            </div>
          ))}
          {tokens.type.length === 0 && <p className="text-sm text-muted-foreground">No type styles yet.</p>}
        </div>
      </Section>
    </div>
  )
}

function MiniField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="grid min-w-0 gap-1">
      <span className="text-[11px] font-medium text-subtle">{label}</span>
      {children}
    </label>
  )
}

// --- Spacing, radius, shadows -------------------------------------------------------------

export function SpacingTab({ tokens, setTokens }: { tokens: Tokens; setTokens: SetTokens }) {
  return (
    <div className="grid min-w-0 gap-5">
      <ScaleList title="Spacing" description="Gaps and padding, in px. Variables: --space-<name>." prefix="space" max={400} items={tokens.spacing}
        onChange={(spacing) => setTokens((t) => ({ ...t, spacing }))}
        sample={(v) => <span className="block h-3 rounded-sm bg-primary/70" style={{ width: Math.min(v, 240) }} />} />
      <ScaleList title="Radius" description="Corner radii, in px. Variables: --radius-<name>." prefix="radius" max={999} items={tokens.radii}
        onChange={(radii) => setTokens((t) => ({ ...t, radii }))}
        sample={(v) => <span className="block size-10 border-2 border-primary/70 bg-primary/10" style={{ borderRadius: Math.min(v, 999) }} />} />
      <ShadowList items={tokens.shadows} onChange={(shadows) => setTokens((t) => ({ ...t, shadows }))} />
    </div>
  )
}

function ScaleList({ title, description, prefix, max, items, onChange, sample }: {
  title: string; description: string; prefix: string; max: number; items: ScaleToken[]; onChange: (v: ScaleToken[]) => void; sample: (v: number) => React.ReactNode
}) {
  const set = (i: number, patch: Partial<ScaleToken>) => onChange(items.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = () => {
    let n = items.length + 1
    while (items.some((s) => s.name === `${prefix}-${n}`)) n++
    onChange([...items, { name: `${prefix}-${n}`, value: items.at(-1)?.value ?? 8, usage: '' }])
  }
  return (
    <Section title={title} description={description} action={<Button variant="outline" size="sm" onClick={add} disabled={items.length >= 30}><PlusIcon />Add</Button>}>
      <div className="grid gap-2">
        {items.map((s, i) => (
          <div key={i} className="grid min-w-0 items-center gap-2 sm:grid-cols-[9rem_6rem_minmax(0,1fr)_minmax(4rem,15rem)_auto]">
            <Input aria-label={`${title} ${i + 1} name`} value={s.name} spellCheck={false} aria-invalid={finalName(s.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => set(i, { name: typedName(e.target.value) })} />
            <NumInput aria-label={`${s.name} px`} value={s.value} min={0} max={max} onChange={(v) => set(i, { value: v })} />
            <Input aria-label={`${s.name} usage`} value={s.usage} maxLength={400} placeholder="When to use it" className="h-8" onChange={(e) => set(i, { usage: e.target.value })} />
            <div className="flex h-10 items-center">{sample(s.value)}</div>
            <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} onClick={() => onChange(items.filter((_, j) => j !== i))}><Trash2Icon /></Button>
          </div>
        ))}
        {items.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
      </div>
    </Section>
  )
}

/** Same shape as the server's check: optional inset, 2 to 4 px lengths (or 0), a hex colour; up to 4 layers. */
function shadowLooksOk(v: string): boolean {
  const s = v.trim().toLowerCase()
  if (s === 'none') return true
  const parts = s.split(',')
  if (parts.length > 4) return false
  return parts.every((p) => {
    const w = p.trim().split(/\s+/).filter((x) => x !== '' && x !== 'inset')
    const hex = w.filter((x) => /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(x))
    const lens = w.filter((x) => x === '0' || /^-?\d+(\.\d+)?px$/.test(x))
    return hex.length === 1 && lens.length >= 2 && lens.length <= 4 && hex.length + lens.length === w.length
  })
}

function ShadowList({ items, onChange }: { items: ShadowToken[]; onChange: (v: ShadowToken[]) => void }) {
  const set = (i: number, patch: Partial<ShadowToken>) => onChange(items.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = () => {
    let n = items.length + 1
    while (items.some((s) => s.name === `shadow-${n}`)) n++
    onChange([...items, { name: `shadow-${n}`, value: '0 4px 12px 0 #00000026', usage: '' }])
  }
  return (
    <Section title="Shadows" description={<>Lengths in px and a hex colour, like <code>0 4px 12px 0 #00000026</code>; up to 4 layers, comma-separated. Variables: --shadow-&lt;name&gt;.</>}
      action={<Button variant="outline" size="sm" onClick={add} disabled={items.length >= 30}><PlusIcon />Add</Button>}>
      <div className="grid gap-3">
        {items.map((s, i) => {
          const ok = shadowLooksOk(s.value)
          return (
            <div key={i} className="grid min-w-0 items-center gap-2 sm:grid-cols-[9rem_minmax(12rem,1.3fr)_minmax(0,1fr)_5rem_auto]">
              <Input aria-label={`Shadow ${i + 1} name`} value={s.name} spellCheck={false} aria-invalid={finalName(s.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => set(i, { name: typedName(e.target.value) })} />
              <Input aria-label={`${s.name} value`} value={s.value} spellCheck={false} maxLength={300} aria-invalid={!ok} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => set(i, { value: e.target.value })} />
              <Input aria-label={`${s.name} usage`} value={s.usage} maxLength={400} placeholder="When to use it" className="h-8" onChange={(e) => set(i, { usage: e.target.value })} />
              <div className="grid h-14 place-items-center rounded-lg bg-tint/70">
                <span className="block size-9 rounded-md bg-white" style={ok ? { boxShadow: s.value } : undefined} />
              </div>
              <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} onClick={() => onChange(items.filter((_, j) => j !== i))}><Trash2Icon /></Button>
            </div>
          )
        })}
        {items.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
      </div>
    </Section>
  )
}
