// The editor's token tabs: Colors (themes, roles, colour groups, a value per
// theme with its contrast), Typography (fonts, font families and type styles
// with a live sample at real size), and Spacing & more (spacing, radius and
// shadows, each one value or one per theme, then other token families such
// as opacity, z-index and motion). The grammar is Claude's tokens.json; the
// server checks every value again on save.

import { ChevronDownIcon, Columns2Icon, FolderPlusIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react'
import { useId, useState } from 'react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/sources/fields'
import { CheckedInput, ColorCell, FontInput, LengthInput, Section, UsageInput } from '@/components/design-system/fields'
import {
  EXTRA_KEY_RE, LIMITS, MAX_THEMES, ROLE_KEYS, colorValue, extraTitle, extraValueOk, finalToken, flatten, fontStack, isTextColor, isThemedMap,
  fontLabel, lengthCss, lengthPx, parseLength, resolveColor, stemOf, themeBackground, typedToken, valueIn,
  type ColorToken, type ContrastCheck, type ExtraFamily, type FontFamily, type FontList, type Length, type RoleKey, type ScaleToken, type ShadowToken,
  type Theme, type Themed, type Tokens, type TypeStyle,
} from '@/lib/design-systems'

type SetTokens = (fn: (t: Tokens) => Tokens) => void

const ROLE_HINTS: Record<RoleKey, string> = {
  primary: 'Links, buttons, the deck’s top bar',
  accent: 'Quotes and highlights',
  background: 'Page background; contrast is checked against it',
  text: 'Body text',
}

/** Themed values follow a theme that's renamed, added or removed. */
function rethemeValue<T>(v: Themed<T>, fn: (m: Record<string, T>) => Record<string, T>): Themed<T> {
  return isThemedMap(v) ? fn({ ...v }) : v
}
function rethemeAll(t: Tokens, fn: <T>(m: Record<string, T>) => Record<string, T>): Pick<Tokens, 'spacing' | 'radii' | 'shadows'> {
  return {
    spacing: t.spacing.map((s) => ({ ...s, value: rethemeValue(s.value, fn) })),
    radii: t.radii.map((s) => ({ ...s, value: rethemeValue(s.value, fn) })),
    shadows: t.shadows.map((s) => ({ ...s, value: rethemeValue(s.value, fn) })),
  }
}

// --- Colors -------------------------------------------------------------------------------

type ColorRows = { key: string; kind: 'group' | 'stem' | 'none'; name: string; items: Array<{ c: ColorToken; i: number }> }

/** Colours as they're shown: by their group, else by a name stem two or more share (bg-000, bg-100 → bg), else "No group". */
function colorRows(colors: ColorToken[]): ColorRows[] {
  const stems = new Map<string, number>()
  for (const c of colors) if (c.group === '') { const s = stemOf(c.name); if (s) stems.set(s, (stems.get(s) ?? 0) + 1) }
  const out: ColorRows[] = []
  colors.forEach((c, i) => {
    const stem = c.group === '' ? stemOf(c.name) : null
    const kind: ColorRows['kind'] = c.group !== '' ? 'group' : stem && (stems.get(stem) ?? 0) >= 2 ? 'stem' : 'none'
    const name = kind === 'group' ? c.group : kind === 'stem' ? stem! : ''
    const key = `${kind}:${name}`
    let row = out.find((r) => r.key === key)
    if (!row) { row = { key, kind, name, items: [] }; out.push(row) }
    row.items.push({ c, i })
  })
  return out
}

export function ColorsTab({ tokens, setTokens, contrast }: { tokens: Tokens; setTokens: SetTokens; contrast: ContrastCheck[] }) {
  const { themes, colors, roles } = tokens
  const first = themes[0]?.id ?? ''
  const aliasList = useId()

  const setColor = (i: number, patch: Partial<ColorToken>) => setTokens((t) => ({ ...t, colors: t.colors.map((c, j) => (j === i ? { ...c, ...patch } : c)) }))
  const renameColor = (i: number, typed: string) => setTokens((t) => {
    const old = t.colors[i]!.name
    const name = typedToken(typed)
    const fixed = finalToken(name)
    const r = { ...t.roles }
    // Roles and aliases follow a colour that's renamed.
    if (fixed !== null) for (const k of ROLE_KEYS) if (r[k] === old) r[k] = fixed
    const colors = t.colors.map((c, j) => {
      if (j === i) return { ...c, name }
      if (fixed === null) return c
      const value: Record<string, string> = {}
      for (const [th, v] of Object.entries(c.value)) value[th] = v === `{${old}}` ? `{${fixed}}` : v
      return { ...c, value }
    })
    return { ...t, roles: r, colors }
  })
  const removeColors = (pick: (c: ColorToken, i: number) => boolean) => setTokens((t) => {
    const gone = new Set(t.colors.filter(pick).map((c) => c.name))
    const r = { ...t.roles }
    for (const k of ROLE_KEYS) if (r[k] !== null && gone.has(r[k]!)) r[k] = null
    return { ...t, roles: r, colors: t.colors.filter((c, i) => !pick(c, i)) }
  })
  const newColor = (t: Tokens, group: string): ColorToken => {
    let n = t.colors.length + 1
    while (t.colors.some((c) => c.name === `color-${n}`)) n++
    return { name: `color-${n}`, group, value: Object.fromEntries(t.themes.map((th) => [th.id, '#888888'])), usage: '' }
  }
  const addColor = (group: string) => setTokens((t) => {
    const c = newColor(t, group)
    // A colour added to a group goes after that group's last one.
    const last = group === '' ? -1 : t.colors.map((x) => x.group).lastIndexOf(group)
    const list = [...t.colors]
    list.splice(last === -1 ? list.length : last + 1, 0, c)
    return { ...t, colors: list }
  })
  const groups = [...new Set(colors.map((c) => c.group).filter((g) => g !== ''))]
  const addGroup = () => setTokens((t) => {
    let n = groups.length + 1
    while (groups.includes(`Group ${n}`)) n++
    return { ...t, colors: [...t.colors, newColor(t, `Group ${n}`)] }
  })
  const renameGroup = (from: string, to: string) => setTokens((t) => ({ ...t, colors: t.colors.map((c) => (c.group === from ? { ...c, group: to.slice(0, 40) } : c)) }))
  const stemToGroup = (stem: string) => setTokens((t) => ({ ...t, colors: t.colors.map((c) => (c.group === '' && stemOf(c.name) === stem ? { ...c, group: stem } : c)) }))

  const renameTheme = (i: number, name: string) => setTokens((t) => {
    const th = t.themes[i]!
    const wanted = name.trim().toLowerCase().replace(/[\s/]+/g, '-').replace(/[^a-z0-9_.-]/g, '').replace(/^[^a-z0-9]+/, '').slice(0, 64)
    // The theme's id follows its name when that's free; values move with it.
    const id = wanted !== '' && !t.themes.some((o, j) => j !== i && o.id === wanted) ? wanted : th.id
    if (id === th.id) return { ...t, themes: t.themes.map((o, j) => (j === i ? { id, name: name.slice(0, 30) } : o)) }
    const move = <T,>(m: Record<string, T>) => { const out: Record<string, T> = {}; for (const o of t.themes) if (m[o.id] !== undefined) out[o.id === th.id ? id : o.id] = m[o.id]!; return out }
    return { ...t, ...rethemeAll(t, move), colors: t.colors.map((c) => ({ ...c, value: move(c.value) })), themes: t.themes.map((o, j) => (j === i ? { id, name: name.slice(0, 30) } : o)) }
  })
  const addTheme = () => setTokens((t) => {
    let n = t.themes.length + 1
    while (t.themes.some((o) => o.id === `theme-${n}`)) n++
    const id = `theme-${n}`
    const f = t.themes[0]!.id
    const add = <T,>(m: Record<string, T>) => ({ ...m, [id]: m[f]! })
    return { ...t, ...rethemeAll(t, add), themes: [...t.themes, { id, name: `Theme ${n}` }], colors: t.colors.map((c) => ({ ...c, value: add(c.value) })) }
  })
  const removeTheme = (i: number) => setTokens((t) => {
    const id = t.themes[i]!.id
    const drop = <T,>(m: Record<string, T>) => { const { [id]: _gone, ...rest } = m; return rest }
    return { ...t, ...rethemeAll(t, drop), themes: t.themes.filter((_, j) => j !== i), colors: t.colors.map((c) => ({ ...c, value: drop(c.value) })) }
  })

  const names = colors.map((c) => finalToken(c.name)).filter((n): n is string => n !== null)
  const backgrounds = Object.fromEntries(themes.map((th) => [th.id, themeBackground(tokens, th.id)]))
  const resolved = (name: string, th: string) => resolveColor(colors, name, th, first)
  /** What a colour's contrast is measured on in a theme: <x> for on-<x>, the background for text colours and primary, else nothing. */
  const contrastOn = (c: ColorToken, th: string): string | null => {
    const under = /^on-/i.test(c.name) ? c.name.slice(3) : null
    if (under !== null && names.includes(under)) { const u = resolved(under, th); return u !== null ? flatten(u, backgrounds[th]!) : null }
    return isTextColor(c.name, roles.text) || c.name === roles.primary ? backgrounds[th]! : null
  }

  return (
    <div className="grid min-w-0 gap-5">
      <Section title="Themes" description={`Up to ${MAX_THEMES}. Every colour has a value per theme, and spacing, radius and shadows can too; the first theme is the default.`}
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

      <Section title="Colours"
        description={<>A value is hex, <code>rgb()</code>, <code>hsl()</code>, <code>oklch()</code>, <code>oklab()</code>, <code>lab()</code>, <code>lch()</code>, <code>color()</code>, or another colour’s name in braces, like <code>{'{brand-500}'}</code>. Text colours, primary and every <code>on-</code> colour show their contrast in each theme: ✓ is 4.5:1 or more, amber 3:1.</>}
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={addGroup} disabled={colors.length >= LIMITS.colors}><FolderPlusIcon />Add group</Button>
            <Button variant="outline" size="sm" onClick={() => addColor('')} disabled={colors.length >= LIMITS.colors}><PlusIcon />Add colour</Button>
          </div>
        }>
        <datalist id={aliasList}>{names.map((n) => <option key={n} value={`{${n}}`} />)}</datalist>
        <div className="-mx-5 overflow-x-auto px-5">
          <table className="w-full min-w-[640px] border-separate border-spacing-0 text-sm">
            <thead>
              <tr className="text-left text-xs text-subtle">
                {/* Name, group and theme columns take what they need; Usage gets the rest. */}
                <th className="w-px pb-2 pr-2 font-medium">Name</th>
                <th className="w-px pb-2 pr-2 font-medium">Group</th>
                {themes.map((th) => <th key={th.id} className="w-px pb-2 pr-2 font-medium">{th.name}</th>)}
                <th className="pb-2 pr-2 font-medium">Usage</th>
                <th className="w-8 pb-2" />
              </tr>
            </thead>
            <tbody>
              {colorRows(colors).map((row) => (
                <ColorGroupRows key={row.key} row={row} themes={themes} groups={groups} aliasList={aliasList}
                  isBackground={(c) => c.name === (roles.background ?? 'background')} resolved={resolved} contrastOn={contrastOn}
                  onRename={(to) => renameGroup(row.name, to)} onAdd={() => addColor(row.kind === 'group' ? row.name : '')}
                  onDeleteGroup={() => { if (window.confirm(`Delete the ${row.name} group and its ${row.items.length} colour${row.items.length === 1 ? '' : 's'}?`)) removeColors((c) => c.group === row.name) }}
                  onMakeGroup={() => stemToGroup(row.name)}
                  setColor={setColor} renameColor={renameColor} removeColor={(i) => removeColors((_, j) => j === i)} />
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-subtle">{colors.length} of {LIMITS.colors} colours.</p>
      </Section>

      {contrast.length > 0 && (
        <Section title="Contrast checks" description="From the saved colours, in every theme: text on the background, primary on the background, and each on- colour on its colour.">
          <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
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

function ColorGroupRows({ row, themes, groups, aliasList, isBackground, resolved, contrastOn, onRename, onAdd, onDeleteGroup, onMakeGroup, setColor, renameColor, removeColor }: {
  row: ColorRows; themes: Theme[]; groups: string[]; aliasList: string
  isBackground: (c: ColorToken) => boolean; resolved: (name: string, th: string) => string | null; contrastOn: (c: ColorToken, th: string) => string | null
  onRename: (to: string) => void; onAdd: () => void; onDeleteGroup: () => void; onMakeGroup: () => void
  setColor: (i: number, patch: Partial<ColorToken>) => void; renameColor: (i: number, typed: string) => void; removeColor: (i: number) => void
}) {
  const span = themes.length + 4
  return (
    <>
      <tr>
        <td colSpan={span} className="border-t border-border bg-tint/50 px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {row.kind === 'group' && <Input aria-label={`Group ${row.name} name`} value={row.name} maxLength={40} className="h-7 w-44 font-medium" onChange={(e) => onRename(e.target.value)} />}
            {row.kind === 'stem' && <span className="text-[13px] font-medium">{row.name} <span className="font-normal text-subtle">· grouped by name</span></span>}
            {row.kind === 'none' && <span className="text-[13px] text-subtle">No group</span>}
            <span className="grow" />
            {row.kind === 'stem' && <Button variant="ghost" size="xs" onClick={onMakeGroup}>Make it a group</Button>}
            {row.kind !== 'stem' && <Button variant="ghost" size="xs" onClick={onAdd}><PlusIcon />Colour</Button>}
            {row.kind === 'group' && <Button variant="ghost" size="icon-xs" aria-label={`Delete the ${row.name} group`} onClick={onDeleteGroup}><Trash2Icon /></Button>}
          </div>
        </td>
      </tr>
      {row.items.map(({ c, i }) => (
        <tr key={i} className="align-top">
          <td className="border-t border-border py-2 pr-2"><Input aria-label={`Colour ${i + 1} name`} value={c.name} spellCheck={false} aria-invalid={finalToken(c.name) === null} className="h-7 w-32 font-mono text-[12px] md:text-[12px]" onChange={(e) => renameColor(i, e.target.value)} /></td>
          <td className="border-t border-border py-2 pr-2">
            <NativeSelect aria-label={`Move ${c.name} to a group`} value={c.group} onChange={(e) => setColor(i, { group: e.target.value })} className="w-28">
              <option value="">No group</option>
              {groups.map((g) => <option key={g} value={g}>{g}</option>)}
            </NativeSelect>
          </td>
          {themes.map((th) => (
            <td key={th.id} className="border-t border-border py-2 pr-2">
              <ColorCell label={`${c.name} in ${th.name}`} value={c.value[th.id] ?? '#000000'} resolved={resolved(c.name, th.id)} isBackground={isBackground(c)} contrastOn={contrastOn(c, th.id)} aliasList={aliasList}
                onChange={(v) => setColor(i, { value: { ...c.value, [th.id]: v } })} />
            </td>
          ))}
          <td className="border-t border-border py-2 pr-2"><Input aria-label={`${c.name} usage`} value={c.usage} maxLength={1000} placeholder="When to use it" className="h-7 w-full min-w-32" onChange={(e) => setColor(i, { usage: e.target.value })} /></td>
          <td className="border-t border-border py-2"><Button variant="ghost" size="icon-sm" aria-label={`Remove ${c.name}`} onClick={() => removeColor(i)}><Trash2Icon /></Button></td>
        </tr>
      ))}
    </>
  )
}

// --- Typography ---------------------------------------------------------------------------

/** A weight as the server takes it: 1–1000, "300 800", normal or bold. */
function parseWeight(text: string): number | string | null {
  const t = text.trim().toLowerCase()
  if (t === 'normal') return 400
  if (t === 'bold') return 700
  if (/^\d{1,4}$/.test(t)) { const n = Number(t); return n >= 1 && n <= 1000 ? n : null }
  const m = /^(\d{1,4}) (\d{1,4})$/.exec(t)
  return m && Number(m[1]) >= 1 && Number(m[2]) <= 1000 && Number(m[1]) <= Number(m[2]) ? t : null
}
/** A line height: a number under 10, or a length. */
function parseLineHeight(text: string): Length | null {
  const t = text.trim()
  if (/^\d*\.?\d+$/.test(t)) { const n = Number(t); return n > 0 && n < 10 ? n : null }
  const l = parseLength(t)
  return typeof l === 'string' ? l : null
}
/** Letter spacing: "normal", "0" or a length with its unit. */
const trackingOk = (t: string) => { const v = t.trim().toLowerCase(); return v === 'normal' || v === '0' || /^-?(\d+\.?\d*|\.\d+)(px|rem|em)$/.test(v) }
/** A font family stack, as the server takes it. */
const stackOk = (v: string) => { const s = v.trim(); return s !== '' && s.length <= 200 && /^[\p{L}\p{N} ,"'_.-]+$/u.test(s) && (s.split('"').length - 1) % 2 === 0 && (s.split("'").length - 1) % 2 === 0 }

export function TypeTab({ tokens, setTokens, fonts }: { tokens: Tokens; setTokens: SetTokens; fonts: FontList | null }) {
  const uploaded = tokens.font_files.map((f) => f.family)
  const fams = tokens.families
  const groupList = useId()
  // Which styles show their full form; each is a one-line row otherwise. New styles open.
  const [open, setOpen] = useState<Set<number>>(() => new Set())
  const toggle = (i: number) => setOpen((o) => { const n = new Set(o); if (n.has(i)) n.delete(i); else n.add(i); return n })
  const setStyle = (i: number, patch: Partial<TypeStyle>) => setTokens((t) => ({ ...t, type: t.type.map((s, j) => (j === i ? { ...s, ...patch } : s)) }))
  const add = (group: string) => {
    setOpen((o) => new Set(o).add(tokens.type.length))
    setTokens((t) => {
      let n = t.type.length + 1
      while (t.type.some((s) => s.name === `style-${n}`)) n++
      return { ...t, type: [...t.type, { name: `style-${n}`, group, family: t.fonts.body, size: 16, weight: 400, lineHeight: 1.5, letterSpacing: '0', fontStyle: 'normal', opticalSize: null, sample: '', usage: '' }] }
    })
  }
  const remove = (i: number) => {
    // The open ones after it move up one.
    setOpen((o) => new Set([...o].filter((j) => j !== i).map((j) => (j > i ? j - 1 : j))))
    setTokens((t) => ({ ...t, type: t.type.filter((_, j) => j !== i) }))
  }
  const setFont = (k: 'heading' | 'body' | 'mono', v: string) => setTokens((t) => ({ ...t, fonts: { ...t.fonts, [k]: v } }))
  const setFamily = (i: number, patch: Partial<FontFamily>) => setTokens((t) => ({ ...t, families: t.families.map((f, j) => (j === i ? { ...f, ...patch } : f)) }))
  const addFamily = () => setTokens((t) => {
    let n = t.families.length + 1
    while (t.families.some((f) => f.key === `family-${n}`)) n++
    return { ...t, families: [...t.families, { key: `family-${n}`, stack: '"Inter", system-ui, sans-serif' }] }
  })
  const groups = [...new Set(tokens.type.map((s) => s.group))]

  return (
    <div className="grid min-w-0 gap-5">
      <Section title="Fonts" description="Any Google Fonts family (like Inter or Noto Sans JP), a system stack, or one of the families below. aired’s Markdown docs and decks use these, and they’re the --font-heading, --font-body and --font-mono variables.">
        <div className="grid gap-3 sm:grid-cols-3">
          {(['heading', 'body', 'mono'] as const).map((k) => (
            <div key={k} className="grid gap-1.5">
              <Label htmlFor={`font-${k}`} className="capitalize">{k}</Label>
              <FontInput id={`font-${k}`} value={tokens.fonts[k]} fonts={fonts} families={fams} uploaded={uploaded} onChange={(v) => setFont(k, v)} />
              <p className="truncate text-[15px]" style={{ fontFamily: fontStack(tokens.fonts[k], fonts, fams) }}>Aa Bb 0123 — {fontLabel(tokens.fonts[k], fams)}</p>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Font families" description={<>Named font stacks, like Claude’s <code>type.families</code>. Each becomes <code>--font-&lt;key&gt;</code>, and type styles and fonts can use the key.</>}
        action={<Button variant="outline" size="sm" onClick={addFamily} disabled={fams.length >= LIMITS.families}><PlusIcon />Add family</Button>}>
        <div className="grid gap-2">
          {fams.map((f, i) => (
            <div key={i} className="grid min-w-0 items-center gap-2 sm:grid-cols-[8rem_minmax(12rem,1.4fr)_minmax(0,1fr)_auto]">
              <Input aria-label={`Family ${i + 1} key`} value={f.key} spellCheck={false} maxLength={64} className="h-8 font-mono text-[12px] md:text-[12px]"
                aria-invalid={!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(f.key)} onChange={(e) => setFamily(i, { key: e.target.value.toLowerCase().replace(/[^a-z0-9_.-]/g, '') })} />
              <CheckedInput aria-label={`${f.key} font stack`} value={f.stack} valid={stackOk} maxLength={200} placeholder={'"Inter", system-ui, sans-serif'} onChange={(v) => setFamily(i, { stack: v })} />
              <p className="truncate text-[17px]" style={{ fontFamily: f.stack }}>Aa Bb Cc 0123</p>
              <Button variant="ghost" size="icon-sm" aria-label={`Remove family ${f.key}`} onClick={() => setTokens((t) => ({ ...t, families: t.families.filter((_, j) => j !== i) }))}><Trash2Icon /></Button>
            </div>
          ))}
          {fams.length === 0 && <p className="text-sm text-muted-foreground">No families yet. Fonts can name a Google family directly.</p>}
        </div>
      </Section>

      {tokens.font_files.length > 0 && (
        <Section title="Font files" description="Fonts uploaded to this system. They load from aired, not Google Fonts.">
          <ul className="grid gap-1 text-[13px]">
            {tokens.font_files.map((f, i) => <li key={i}><b>{f.family}</b> <span className="text-subtle">· {f.weight} · {f.style} · <code>{f.file}</code></span></li>)}
          </ul>
        </Section>
      )}

      <Section title="Type styles" description={<>Up to {LIMITS.typeStyles} styles in up to {LIMITS.typeGroups} groups. Each is a <code>.&lt;name&gt;</code> class and <code>--text-&lt;name&gt;-*</code> variables. aired’s docs use h1, h2, h3, body and code by name; decks use display for the cover.</>}
        action={<Button variant="outline" size="sm" onClick={() => add(groups.at(-1) ?? 'Text')} disabled={tokens.type.length >= LIMITS.typeStyles}><PlusIcon />Add style</Button>}>
        <datalist id={groupList}>{groups.filter((g) => g !== '').map((g) => <option key={g} value={g} />)}</datalist>
        <div className="grid gap-4">
          {groups.map((g) => (
            <div key={g} className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13px] font-medium text-subtle">{g || 'No group'}</h3>
                <Button variant="ghost" size="xs" onClick={() => add(g)} disabled={tokens.type.length >= LIMITS.typeStyles}><PlusIcon />Style</Button>
              </div>
              {tokens.type.map((s, i) => s.group !== g ? null : (
                <TypeStyleCard key={i} s={s} fonts={fonts} families={fams} uploaded={uploaded} groupList={groupList} open={open.has(i)} onToggle={() => toggle(i)}
                  onChange={(patch) => setStyle(i, patch)} onRemove={() => remove(i)} />
              ))}
            </div>
          ))}
          {tokens.type.length === 0 && <p className="text-sm text-muted-foreground">No type styles yet.</p>}
        </div>
      </Section>
    </div>
  )
}

/** One line about a style: its font (a family key shows the font it names), size, weight, line height and letter spacing. */
function typeSummary(s: TypeStyle, families: FontFamily[]): string {
  const size = typeof s.size === 'number' ? `${s.size}px` : s.size
  return [fontLabel(s.family, families), size, String(s.weight), String(s.lineHeight), s.letterSpacing === '0' || s.letterSpacing === 'normal' ? null : s.letterSpacing, s.fontStyle === 'italic' ? 'italic' : null]
    .filter((x): x is string => x !== null && x !== '').join(' · ')
}

function TypeStyleCard({ s, fonts, families, uploaded, groupList, open, onToggle, onChange, onRemove }: {
  s: TypeStyle; fonts: FontList | null; families: FontFamily[]; uploaded: string[]; groupList: string; open: boolean; onToggle: () => void
  onChange: (patch: Partial<TypeStyle>) => void; onRemove: () => void
}) {
  const weightList = useId()
  const formId = useId()
  const sample = s.sample || (s.group.toLowerCase().includes('code') ? 'const visits = 28_530 // +18%' : 'The quick brown fox jumps over the lazy dog')
  const weight = typeof s.weight === 'number' ? s.weight : Number.parseFloat(s.weight) || 400
  const look = {
    fontFamily: fontStack(s.family, fonts, families), fontWeight: weight, lineHeight: s.lineHeight,
    letterSpacing: s.letterSpacing, fontStyle: s.fontStyle, fontVariationSettings: s.opticalSize !== null ? `'opsz' ${s.opticalSize}` : undefined,
  }
  return (
    <div className={cn('grid min-w-0 rounded-lg border', open ? 'border-input' : 'border-border')}>
      <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={formId}
        className="grid min-w-0 items-center gap-x-4 gap-y-1 rounded-lg px-3 py-2.5 text-left hover:bg-tint/60 sm:grid-cols-[13rem_minmax(0,1fr)_auto]">
        <span className="grid min-w-0">
          <span className="truncate font-mono text-[12px] font-medium">{s.name || 'Untitled'}</span>
          <span className="truncate text-[12px] text-subtle tabular-nums">{typeSummary(s, families)}</span>
        </span>
        {/* The sample in the style itself, at its size up to 56px so a row stays a row. */}
        <span className="min-w-0 truncate py-0.5" style={{ ...look, fontSize: Math.min(lengthPx(s.size) || 16, 56) }}>{sample}</span>
        <span className="flex items-center gap-1 text-[12px] text-subtle">{open ? 'Close' : 'Edit'}<ChevronDownIcon className={cn('size-3.5', open && 'rotate-180')} aria-hidden="true" /></span>
      </button>
      {open && (
    <div id={formId} className="grid min-w-0 gap-3 border-t border-border p-3">
      <div className="grid min-w-0 gap-2 sm:grid-cols-[8rem_7rem_minmax(9rem,1fr)_5.5rem_6rem_5.5rem_6rem_auto] sm:items-end">
        <MiniField label="Name"><Input value={s.name} spellCheck={false} aria-invalid={finalToken(s.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => onChange({ name: typedToken(e.target.value) })} /></MiniField>
        <MiniField label="Group"><Input value={s.group} maxLength={40} list={groupList} className="h-8" onChange={(e) => onChange({ group: e.target.value })} /></MiniField>
        <MiniField label="Font"><FontInput value={s.family} fonts={fonts} families={families} uploaded={uploaded} label={`${s.name} font`} onChange={(v) => onChange({ family: v })} /></MiniField>
        <MiniField label="Size"><LengthInput value={s.size} aria-label={`${s.name} size`} onChange={(v) => onChange({ size: v })} /></MiniField>
        <MiniField label="Weight">
          <CheckedInput aria-label={`${s.name} weight`} value={String(s.weight)} list={weightList} valid={(v) => parseWeight(v) !== null} onChange={(v) => onChange({ weight: parseWeight(v)! })} />
          <datalist id={weightList}>{[100, 200, 300, 400, 500, 600, 700, 800, 900].map((w) => <option key={w} value={w} />)}<option value="300 800" /></datalist>
        </MiniField>
        <MiniField label="Line height"><CheckedInput aria-label={`${s.name} line height`} value={String(s.lineHeight)} valid={(v) => parseLineHeight(v) !== null} placeholder="1.5" onChange={(v) => onChange({ lineHeight: parseLineHeight(v)! })} /></MiniField>
        <MiniField label="Letter spacing"><CheckedInput aria-label={`${s.name} letter spacing`} value={s.letterSpacing} valid={trackingOk} placeholder="-0.02em" onChange={(v) => onChange({ letterSpacing: v })} /></MiniField>
        <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} onClick={onRemove}><Trash2Icon /></Button>
      </div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-[7rem_6rem_minmax(0,1fr)] sm:items-end">
        <MiniField label="Style">
          <NativeSelect aria-label={`${s.name} style`} value={s.fontStyle} onChange={(e) => onChange({ fontStyle: e.target.value === 'italic' ? 'italic' : 'normal' })} className="w-full">
            <option value="normal">Normal</option><option value="italic">Italic</option>
          </NativeSelect>
        </MiniField>
        <MiniField label="Optical size"><CheckedInput aria-label={`${s.name} optical size`} value={s.opticalSize === null ? '' : String(s.opticalSize)} placeholder="Auto" valid={(v) => v.trim() === '' || (/^\d{1,4}(\.\d+)?$/.test(v.trim()) && Number(v) > 0)} onChange={(v) => onChange({ opticalSize: v.trim() === '' ? null : Number(v) })} /></MiniField>
        <MiniField label="Sample text"><Input value={s.sample} maxLength={200} placeholder="What the brand book shows" className="h-8" onChange={(e) => onChange({ sample: e.target.value })} /></MiniField>
      </div>
      <Input aria-label={`${s.name} usage`} value={s.usage} maxLength={1000} placeholder="When to use it" className="h-8" onChange={(e) => onChange({ usage: e.target.value })} />
    </div>
      )}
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

// --- Spacing, radius, shadows and other families ----------------------------------------------

export function SpacingTab({ tokens, setTokens }: { tokens: Tokens; setTokens: SetTokens }) {
  const themes = tokens.themes
  return (
    <div className="grid min-w-0 gap-5">
      <ScaleList title="Spacing" description="Gaps and padding: a number (px) or a length like 1rem. Variables: --<name> and --space-<name>." prefix="space" items={tokens.spacing} themes={themes}
        onChange={(spacing) => setTokens((t) => ({ ...t, spacing }))}
        sample={(v) => <span className="block h-3 rounded-sm bg-primary/70" style={{ width: Math.max(2, Math.min(lengthPx(v), 176)) }} />} />
      <ScaleList title="Corner radius" description="A number (px) or a length. Variables: --<name> and --radius-<name>." prefix="radius" items={tokens.radii} themes={themes}
        onChange={(radii) => setTokens((t) => ({ ...t, radii }))}
        sample={(v) => <span className="block size-8 border-2 border-primary/70 bg-primary/10" style={{ borderRadius: lengthCss(v) }} />} />
      <ShadowList items={tokens.shadows} themes={themes} backgrounds={Object.fromEntries(themes.map((th) => [th.id, themeBackground(tokens, th.id)]))} onChange={(shadows) => setTokens((t) => ({ ...t, shadows }))} />
      <ExtraFamilies items={tokens.extras} onChange={(extras) => setTokens((t) => ({ ...t, extras }))} />
    </div>
  )
}

/**
 * One value for every theme, or (switched on) one per theme. The switch is a
 * small icon beside the value; with a mouse it shows on the row's hover or
 * focus, on touch screens it's always there.
 */
function ThemedField<T>({ value, themes, onChange, input, label }: {
  value: Themed<T>; themes: Theme[]; onChange: (v: Themed<T>) => void; input: (v: T, set: (v: T) => void, label: string) => React.ReactNode; label: string
}) {
  const first = themes[0]?.id ?? ''
  const per = isThemedMap(value)
  const hint = per ? 'Use the same value in every theme' : 'Use a different value per theme'
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-1">
      <div className="grid min-w-0 gap-1.5">
        {!per && input(value as T, (v) => onChange(v), label)}
        {per && themes.map((th) => (
          <div key={th.id} className="grid min-w-0 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-2">
            <span className="truncate text-[11px] text-subtle">{th.name}</span>
            {input(valueIn(value, th.id, first), (v) => onChange({ ...(value as Record<string, T>), [th.id]: v }), `${label} in ${th.name}`)}
          </div>
        ))}
      </div>
      {themes.length > 1 && (
        <Button type="button" variant="ghost" size="icon-sm" aria-pressed={per} aria-label={`${hint}: ${label}`} title={hint}
          className={cn('text-subtle aria-pressed:bg-tint aria-pressed:text-foreground', !per && 'reveal-on-row')}
          onClick={() => onChange(per ? valueIn(value, first, first) : Object.fromEntries(themes.map((th) => [th.id, valueIn(value, th.id, first)])))}>
          <Columns2Icon />
        </Button>
      )}
    </div>
  )
}

function ScaleList({ title, description, prefix, items, themes, onChange, sample }: {
  title: string; description: string; prefix: string; items: ScaleToken[]; themes: Theme[]; onChange: (v: ScaleToken[]) => void; sample: (v: Length) => React.ReactNode
}) {
  const first = themes[0]?.id ?? ''
  const set = (i: number, patch: Partial<ScaleToken>) => onChange(items.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = () => {
    let n = items.length + 1
    while (items.some((s) => s.name === `${prefix}-${n}`)) n++
    const last = items.at(-1)?.value
    onChange([...items, { name: `${prefix}-${n}`, value: last !== undefined ? valueIn(last, first, first) : 8, usage: '' }])
  }
  return (
    <Section title={title} description={description} action={<Button variant="outline" size="sm" onClick={add} disabled={items.length >= LIMITS.scale}><PlusIcon />Add</Button>}>
      <div className="grid gap-3">
        {items.map((s, i) => (
          // On a phone: name, value and delete on one line, then the usage and the sample under them.
          <div key={i} className="ds-row grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-start gap-2 sm:grid-cols-[9rem_minmax(10rem,13rem)_minmax(0,1fr)_minmax(4rem,11rem)_auto]">
            <Input aria-label={`${title} ${i + 1} name`} value={s.name} spellCheck={false} aria-invalid={finalToken(s.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => set(i, { name: typedToken(e.target.value) })} />
            <ThemedField value={s.value} themes={themes} label={s.name} onChange={(value) => set(i, { value })}
              input={(v, setV, label) => <LengthInput aria-label={label} value={v} onChange={setV} />} />
            <UsageInput label={`${s.name} usage`} value={s.usage} onChange={(usage) => set(i, { usage })} className="max-sm:order-4 max-sm:col-span-3" />
            <div className="flex min-h-8 flex-wrap items-center gap-3 max-sm:order-5 max-sm:col-span-3">{isThemedMap(s.value) ? themes.map((th) => <span key={th.id} title={th.name}>{sample(valueIn(s.value, th.id, first))}</span>) : sample(s.value)}</div>
            <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} className="max-sm:order-3" onClick={() => onChange(items.filter((_, j) => j !== i))}><Trash2Icon /></Button>
          </div>
        ))}
        {items.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
      </div>
    </Section>
  )
}

/** Splits on `sep` outside brackets. */
function splitTop(s: string, sep: ',' | ' '): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of s) {
    if (ch === '(') depth++
    else if (ch === ')') depth = Math.max(0, depth - 1)
    if (depth === 0 && (sep === ' ' ? /\s/.test(ch) : ch === sep)) { if (cur.trim() !== '') out.push(cur.trim()); cur = '' } else cur += ch
  }
  if (cur.trim() !== '') out.push(cur.trim())
  return out
}

/** Same shape as the server's check: optional inset, 2 to 4 lengths, at most one hex or rgb()/oklch() … colour; up to 8 layers. */
function shadowLooksOk(v: string): boolean {
  const s = v.trim().toLowerCase()
  if (s === 'none') return true
  if (s === '' || s.length > 400 || /url\(|var\(/.test(s)) return false
  const layers = splitTop(s, ',')
  if (layers.length === 0 || layers.length > 8) return false
  return layers.every((p) => {
    const w = splitTop(p, ' ').filter((x) => x !== 'inset')
    const colors = w.filter((x) => x.startsWith('#') || x.includes('('))
    const lens = w.filter((x) => x === '0' || /^-?(\d+\.?\d*|\.\d+)(px|rem|em)$/.test(x))
    return colors.length <= 1 && colors.every((c) => colorValue(c) !== null && !c.startsWith('{')) && lens.length >= 2 && lens.length <= 4 && colors.length + lens.length === w.length
  })
}

function ShadowList({ items, themes, backgrounds, onChange }: { items: ShadowToken[]; themes: Theme[]; backgrounds: Record<string, string>; onChange: (v: ShadowToken[]) => void }) {
  const first = themes[0]?.id ?? ''
  const set = (i: number, patch: Partial<ShadowToken>) => onChange(items.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = () => {
    let n = items.length + 1
    while (items.some((s) => s.name === `shadow-${n}`)) n++
    onChange([...items, { name: `shadow-${n}`, value: '0 4px 12px 0 #00000026', usage: '' }])
  }
  return (
    <Section title="Shadows" description={<>Lengths and a colour (hex or <code>rgb()</code>, <code>oklch()</code> …), like <code>0 4px 12px 0 #00000026</code>; up to 8 layers, comma-separated. Dark themes often want darker shadows: switch to one per theme. Variables: --&lt;name&gt; and --shadow-&lt;name&gt;.</>}
      action={<Button variant="outline" size="sm" onClick={add} disabled={items.length >= LIMITS.scale}><PlusIcon />Add</Button>}>
      <div className="grid gap-3">
        {items.map((s, i) => (
          <div key={i} className="ds-row grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] items-start gap-2 sm:grid-cols-[9rem_minmax(14rem,1.2fr)_minmax(0,1fr)_auto_auto]">
            <Input aria-label={`Shadow ${i + 1} name`} value={s.name} spellCheck={false} aria-invalid={finalToken(s.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]" onChange={(e) => set(i, { name: typedToken(e.target.value) })} />
            <ThemedField value={s.value} themes={themes} label={s.name} onChange={(value) => set(i, { value })}
              input={(v, setV, label) => <CheckedInput aria-label={label} value={v} valid={shadowLooksOk} maxLength={400} onChange={setV} />} />
            <UsageInput label={`${s.name} usage`} value={s.usage} onChange={(usage) => set(i, { usage })} className="max-sm:order-4 max-sm:col-span-3" />
            <div className="flex gap-2 max-sm:order-5 max-sm:col-span-3">
              {(isThemedMap(s.value) ? themes : themes.slice(0, 1)).map((th) => {
                const v = valueIn(s.value, th.id, first)
                return (
                  <div key={th.id} className="grid h-14 w-16 place-items-center rounded-lg border border-border" style={{ background: backgrounds[th.id] }} title={th.name}>
                    <span className="block size-8 rounded-md" style={{ background: backgrounds[th.id], ...(shadowLooksOk(v) ? { boxShadow: v } : {}) }} />
                  </div>
                )
              })}
            </div>
            <Button variant="ghost" size="icon-sm" aria-label={`Remove ${s.name}`} className="max-sm:order-3" onClick={() => onChange(items.filter((_, j) => j !== i))}><Trash2Icon /></Button>
          </div>
        ))}
        {items.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
      </div>
    </Section>
  )
}

const RESERVED_KEYS = new Set(['color', 'colors', 'type', 'typography', 'spacing', 'radius', 'radii', 'shadow', 'shadows', 'meta', 'aired', 'themes', 'roles', 'fonts', 'families', 'extras', 'notes', 'name', 'components', 'readme'])

const PRESETS: Array<{ key: string; label: string; note: string; tokens: ExtraFamily['tokens'] }> = [
  { key: 'opacity', label: 'Opacity', note: 'How see-through things are.', tokens: [{ name: 'opacity-muted', value: 0.6, usage: 'Disabled controls.' }] },
  { key: 'zIndex', label: 'Z index', note: 'What sits on top of what.', tokens: [{ name: 'z-dropdown', value: 10, usage: '' }, { name: 'z-modal', value: 100, usage: '' }] },
  { key: 'motion', label: 'Motion', note: 'How long things take to move, and how they ease.', tokens: [{ name: 'duration-fast', value: '120ms', usage: 'Hover and press.' }, { name: 'ease-out', value: 'cubic-bezier(0.2, 0, 0, 1)', usage: 'Things arriving.' }] },
]

/** Other token families: opacity, z-index, motion or any key, each a list of plain CSS values. */
function ExtraFamilies({ items, onChange }: { items: ExtraFamily[]; onChange: (v: ExtraFamily[]) => void }) {
  const setFam = (i: number, patch: Partial<ExtraFamily>) => onChange(items.map((f, j) => (j === i ? { ...f, ...patch } : f)))
  const addFam = (preset?: (typeof PRESETS)[number]) => {
    let key = preset?.key ?? 'family'
    if (!preset || items.some((f) => f.key === key)) { let n = 1; while (items.some((f) => f.key === `${key}${n}`)) n++; key = `${key}${n}` }
    onChange([...items, { key, note: preset?.note ?? '', tokens: preset?.tokens.map((t) => ({ ...t })) ?? [] }])
  }
  return (
    <Section title="Other token families" description={<>Families Claude’s page shows as their own sections (opacity, z-index …), plus motion, which Claude doesn’t have. Values are one plain CSS value each, like <code>0.6</code>, <code>100</code>, <code>200ms</code> or <code>cubic-bezier(0.2, 0, 0, 1)</code>. Variables: --&lt;name&gt;.</>}
      action={
        <div className="flex flex-wrap gap-2">
          {PRESETS.filter((p) => !items.some((f) => f.key === p.key)).map((p) => <Button key={p.key} variant="outline" size="sm" onClick={() => addFam(p)} disabled={items.length >= LIMITS.extraFamilies}><PlusIcon />{p.label}</Button>)}
          <Button variant="outline" size="sm" onClick={() => addFam()} disabled={items.length >= LIMITS.extraFamilies}><PlusIcon />Other</Button>
        </div>
      }>
      <div className="grid gap-4">
        {items.map((f, i) => (
          <div key={i} className="grid min-w-0 gap-3 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-end gap-2">
              <MiniField label="Key">
                <Input value={f.key} spellCheck={false} maxLength={32} aria-invalid={!EXTRA_KEY_RE.test(f.key) || RESERVED_KEYS.has(f.key.toLowerCase())} className="h-8 w-40 font-mono text-[12px] md:text-[12px]"
                  onChange={(e) => setFam(i, { key: e.target.value.replace(/[^A-Za-z0-9_-]/g, '') })} />
              </MiniField>
              <span className="pb-1.5 text-[13px] font-medium">{extraTitle(f.key || 'family')}</span>
              <span className="grow" />
              <Button variant="ghost" size="sm" onClick={() => setFam(i, { tokens: [...f.tokens, { name: `${f.key}-${f.tokens.length + 1}`, value: '1', usage: '' }] })} disabled={f.tokens.length >= LIMITS.scale}><PlusIcon />Token</Button>
              <Button variant="ghost" size="icon-sm" aria-label={`Remove the ${f.key} family`} onClick={() => onChange(items.filter((_, j) => j !== i))}><Trash2Icon /></Button>
            </div>
            <Input aria-label={`${f.key} note`} value={f.note} maxLength={400} placeholder="A note shown at the top of the section" className="h-8" onChange={(e) => setFam(i, { note: e.target.value })} />
            {f.tokens.map((t, k) => (
              <div key={k} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-start gap-2 sm:grid-cols-[9rem_minmax(9rem,14rem)_minmax(0,1fr)_3rem_auto]">
                <Input aria-label={`${f.key} token ${k + 1} name`} value={t.name} spellCheck={false} aria-invalid={finalToken(t.name) === null} className="h-8 font-mono text-[12px] md:text-[12px]"
                  onChange={(e) => setFam(i, { tokens: f.tokens.map((x, j) => (j === k ? { ...x, name: typedToken(e.target.value) } : x)) })} />
                <CheckedInput aria-label={`${t.name} value`} value={String(t.value)} valid={extraValueOk} maxLength={200}
                  onChange={(v) => setFam(i, { tokens: f.tokens.map((x, j) => (j === k ? { ...x, value: /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v } : x)) })} />
                <UsageInput label={`${t.name} usage`} value={t.usage} className="max-sm:order-4 max-sm:col-span-3"
                  onChange={(usage) => setFam(i, { tokens: f.tokens.map((x, j) => (j === k ? { ...x, usage } : x)) })} />
                <span className="flex min-h-8 items-center justify-center max-sm:hidden">{/opacity|alpha/i.test(f.key) && Number(t.value) >= 0 && Number(t.value) <= 1 ? <span className="block h-6 w-8 rounded bg-primary" style={{ opacity: Number(t.value) }} /> : null}</span>
                <Button variant="ghost" size="icon-sm" aria-label={`Remove ${t.name}`} className="max-sm:order-3" onClick={() => setFam(i, { tokens: f.tokens.filter((_, j) => j !== k) })}><Trash2Icon /></Button>
              </div>
            ))}
            {f.tokens.length === 0 && <p className="text-sm text-muted-foreground">No tokens yet.</p>}
          </div>
        ))}
        {items.length === 0 && <p className="text-sm text-muted-foreground">None yet. Add opacity, z-index, motion or your own.</p>}
      </div>
    </Section>
  )
}
