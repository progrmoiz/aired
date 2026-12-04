// Design systems (routes/design-systems.ts on the Worker): the shapes the API
// sends, one call helper, and the small pieces the editor computes in the
// browser (WCAG contrast, token names, a component's sandboxed preview).

import { SIGN_IN, isNavigableUrl, mutate, readJson, workspaceHeader } from '@/lib/api'
import { aliasOf, colorToHex, colorValue } from '@/lib/color'

export type LogoOut = { url: string; type: string; bytes: number; width?: number; height?: number } | null

export type Summary = {
  id: string
  slug: string
  name: string
  is_default: boolean
  themes: string[]
  /** `live`: React components, when the server counts them in the list (else read from the full system). */
  counts: { colors: number; type_styles: number; components: number; live?: number }
  has_readme: boolean
  logo: { light: LogoOut; dark: LogoOut } | null
  share: Share
  /** ds_<id>: opens it for anyone with access, whoever owns it. */
  ref?: string
  link_comments?: boolean
  owner?: { kind: 'person' } | { kind: 'workspace'; id: string }
  comments_open?: number
  book_url: string
  share_url: string | null
  updated_at: string
  /** History (routes/ds-versions.ts): who changed it last, how and why. */
  last_change?: LastChange | null
  /** "code": kept in a repository, read-only here. */
  editing?: 'page' | 'code'
}

export type LastChange = { by: string | null; at: string; via: string; note: string | null; pipeline: boolean }

/** private: only you (or your team); people: also those you invited; link: also anyone with the link. */
export type Share = 'private' | 'people' | 'link'
export type PersonRole = 'viewer' | 'editor'
export type Level = 'admin' | 'edit' | 'view'

export type ListResponse = {
  systems: Summary[]
  default: string | null
  default_mode: 'set' | 'unset' | 'none'
  /** Whose default: yours, or the team workspace's. */
  default_scope?: 'person' | 'workspace'
  advice: string
  limit: number
  workspace?: { id: string; slug: string; name: string; role: string } | null
  can?: { create: boolean; set_default: boolean }
  /** Systems other people shared with you by email. */
  shared?: Array<Summary & { role: PersonRole }>
}

export type People = {
  share: Share
  link_comments: boolean
  share_url: string | null
  book_url: string
  people: Array<{ email: string; role: PersonRole; invited_at: string }>
  limit: number
}

export type SystemAccess = { level: Level; can_edit: boolean; can_admin: boolean }
export type SystemStats = { views_30d: number; comments: { open: number; resolved: number } }

export type Theme = { id: string; name: string }
/** value per theme id: hex, a colour function (oklch() …) or an alias "{other}". */
export type ColorToken = { name: string; group: string; value: Record<string, string>; usage: string }
/** A CSS length: a number (px) or "16px", "1rem", "1em", "50%", "0". */
export type Length = number | string
/** One value for every theme, or one per theme id. */
export type Themed<T> = T | Record<string, T>
export type TypeStyle = {
  name: string; group: string; family: string; size: Length; weight: number | string; lineHeight: Length; letterSpacing: string
  fontStyle: 'normal' | 'italic'; opticalSize: number | null; sample: string; usage: string
}
export type FontFamily = { key: string; stack: string }
export type FontFile = { family: string; file: string; weight: string; style: string }
export type ScaleToken = { name: string; value: Themed<Length>; usage: string }
export type ShadowToken = { name: string; value: Themed<string>; usage: string }
export type ExtraToken = { name: string; value: number | string; usage: string }
export type ExtraFamily = { key: string; note: string; tokens: ExtraToken[] }
export type RoleKey = 'primary' | 'accent' | 'background' | 'text'
export type Roles = Record<RoleKey, string | null>

export type Tokens = {
  themes: Theme[]
  colors: ColorToken[]
  roles: Roles
  type: TypeStyle[]
  families: FontFamily[]
  font_files: FontFile[]
  spacing: ScaleToken[]
  radii: ScaleToken[]
  shadows: ShadowToken[]
  extras: ExtraFamily[]
  notes: { color?: string; spacing?: string; radius?: string; shadow?: string }
  fonts: { heading: string; body: string; mono: string }
  footer: string | null
  radius: number
  density: 'compact' | 'comfortable' | 'spacious'
}

export type Component = { name: string; slug: string; group: string; html: string; css: string; usage: string; height: number }
export type ContrastCheck = { theme: string; fg: string; bg: string; ratio: number; pass: boolean; min: number }

export type FullSystem = Summary & {
  tokens: Tokens
  readme: string | null
  components: Component[]
  tokens_css: string
  fonts_href: string | null
  fonts_hrefs?: string[]
  contrast: ContrastCheck[]
  /** Live React components (routes/design-components.ts liveSummary); missing when that read failed. */
  live?: { components: Array<{ name: string }> } | null
}

/** Every component a system has: HTML snippets plus live React components. */
export function componentCount(s: Pick<Summary, 'counts'>, full: Pick<FullSystem, 'live'> | null): number {
  return s.counts.components + (s.counts.live ?? full?.live?.components.length ?? 0)
}

export type FontList = { fonts: Array<{ name: string; category: string }>; system: Array<{ name: string; category: string }> }

export const ROLE_KEYS: RoleKey[] = ['primary', 'accent', 'background', 'text']
export const MAX_THEMES = 8
export const MAX_COMPONENTS = 16
/** Claude's limits, which the server keeps (lib/design-system.ts DS_LIMITS). */
export const LIMITS = { colors: 600, typeStyles: 80, typeGroups: 12, scale: 60, extraFamilies: 12, families: 12 } as const

export type CallResult<T> =
  | { ok: true; data: T; status: number }
  | { ok: false; status: number; message: string; field: string | null; upgradeUrl: string | null }

/** One API call: JSON in and out, the CSRF header on writes, a readable message on failure. */
export async function dsCall<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<CallResult<T>> {
  let res: Response
  try {
    res = method === 'GET' ? await fetch(path, { credentials: 'same-origin', headers: workspaceHeader() }) : await mutate(method, path, body)
  } catch {
    return { ok: false, status: 0, message: 'Could not reach aired. Check your connection and try again.', field: null, upgradeUrl: null }
  }
  return toResult<T>(res)
}

export async function toResult<T>(res: Response): Promise<CallResult<T>> {
  if (res.status === 401) {
    window.location.href = SIGN_IN
    return { ok: false, status: 401, message: 'Sign in again to continue.', field: null, upgradeUrl: null }
  }
  const data = await readJson(res)
  if (res.ok) return { ok: true, data: data as T, status: res.status }
  const message =
    (typeof data.message === 'string' && data.message) ||
    (typeof data.error === 'string' && data.error) ||
    (res.status === 429 ? 'Too many changes in the last hour. Try again a little later.' : 'Something went wrong. Try again.')
  return {
    ok: false,
    status: res.status,
    message,
    field: typeof data.field === 'string' ? data.field : null,
    upgradeUrl: isNavigableUrl(data.upgrade_url) ? data.upgrade_url : null,
  }
}

export const dsPath = (slug: string, rest = '') => `/api/design-systems/${encodeURIComponent(slug)}${rest}`

// --- Names and colours --------------------------------------------------------------------

/** A token name as it's typed: lowercase letters, digits and dashes (the server tidies the ends). */
export function typedName(s: string, max = 48): string {
  return s.toLowerCase().replace(/[\s_./]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-{2,}/g, '-').replace(/^-+/, '').slice(0, max)
}

/** A finished token name, or null when nothing usable is left. */
export function finalName(s: string, max = 48): string | null {
  const n = typedName(s, max).replace(/-+$/, '')
  return /^[a-z0-9][a-z0-9-]*$/.test(n) ? n : null
}

/** A system slug from what's typed (same rules as the server's validSlug, minus reserved words). */
export const typedSlug = (s: string) => typedName(s, 40)

/** A token name as it's typed, in Claude's rule: letters, digits, _ . and -, case kept (the server tidies the ends). */
export function typedToken(s: string): string {
  return s.replace(/^(--|\.)+/, '').replace(/[\s/]+/g, '-').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64)
}

/** A finished token name, or null when it doesn't fit [A-Za-z0-9][A-Za-z0-9_.-]{0,63}. */
export function finalToken(s: string): string | null {
  const n = typedToken(s).replace(/^[^A-Za-z0-9]+/, '')
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(n) ? n : null
}

export const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** #rgb / #rgba / #rrggbb / #rrggbbaa as lowercase #rrggbb or #rrggbbaa, or null. */
export function normHex(input: string): string | null {
  const v = input.trim().toLowerCase()
  if (!HEX_RE.test(v)) return null
  const h = v.slice(1)
  const full = h.length <= 4 ? [...h].map((c) => c + c).join('') : h
  return '#' + (full.length === 8 && full.endsWith('ff') ? full.slice(0, 6) : full)
}

export { colorValue, colorToHex, aliasOf }

const channel = (hex: string, i: number) => Number.parseInt(hex.slice(i, i + 2), 16)

/** A colour with alpha laid over an opaque background, as #rrggbb. */
export function flatten(color: string, background: string): string {
  const c = normHex(color) ?? '#000000'
  const bg = (normHex(background) ?? '#ffffff').slice(0, 7)
  if (c.length !== 9) return c.slice(0, 7)
  const a = channel(c, 7) / 255
  const mix = [1, 3, 5].map((i) => Math.round(channel(c, i) * a + channel(bg, i) * (1 - a)))
  return '#' + mix.map((n) => n.toString(16).padStart(2, '0')).join('')
}

/** WCAG 2 relative luminance of an opaque #rrggbb. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const s = channel(hex, i) / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

/** WCAG contrast ratio of a hex colour (alpha laid over the background) on a hex background, to two decimals. */
export function contrastRatio(fg: string, bg: string): number {
  const back = (normHex(bg) ?? '#ffffff').slice(0, 7)
  const a = luminance(flatten(fg, back))
  const b = luminance(back)
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  return Math.round(ratio * 100) / 100
}

/**
 * A colour token's value in a theme as sRGB hex: aliases followed (16 deep at
 * most), colour functions converted. Null for a missing token, a loop, or a
 * value that isn't a colour yet (while it's being typed).
 */
export function resolveColor(colors: ColorToken[], name: string | null | undefined, themeId: string, firstTheme: string): string | null {
  let cur = name ?? null
  for (let depth = 0; cur !== null && depth <= 16; depth++) {
    const tok = colors.find((c) => c.name === cur)
    const v = tok?.value[themeId] ?? tok?.value[firstTheme]
    if (v === undefined) return null
    const a = aliasOf(v)
    if (a === null) return colorToHex(v)
    if (a === cur) return null
    cur = a
  }
  return null
}

/** A theme's background colour: the background role's token in that theme, else white. */
export function themeBackground(t: Pick<Tokens, 'colors' | 'roles' | 'themes'>, themeId: string): string {
  return (resolveColor(t.colors, t.roles.background ?? 'background', themeId, t.themes[0]?.id ?? '') ?? '#ffffff').slice(0, 7)
}

/** Whether a colour is meant for text on the page background, by its role or name (the server's lib/design-system.ts isTextToken). */
export function isTextColor(name: string, textRole: string | null | undefined): boolean {
  const n = name.toLowerCase()
  if (n.startsWith('on-') || n.includes('-on-')) return false
  return name === textRole || /^(text|fg|foreground|muted|ink|copy|label)([-_.]|$)/.test(n) || /[-_.](text|fg|foreground|ink|copy|label)([-_.]\d+)?$/.test(n) || n.includes('text-')
}

/** A colour's group for display: its own, else a name stem two or more share (bg-000, bg-100 → bg), else none (the server's colorGroups). */
export function stemOf(name: string): string | null {
  const i = Math.max(name.lastIndexOf('-'), name.lastIndexOf('_'), name.lastIndexOf('.'))
  return i > 0 ? name.slice(0, i) : null
}

// --- Lengths and other values ---------------------------------------------------------------

const LENGTH_RE = /^-?(\d+\.?\d*|\.\d+)(px|rem|em|%)$/

/** A typed length as the server takes it: a plain number is px; "16px", "1rem", "1em", "50%" or "0" stay text. Null when it isn't one. */
export function parseLength(text: string): Length | null {
  const t = text.trim().toLowerCase()
  if (t === '0') return '0'
  if (/^-?(\d+\.?\d*|\.\d+)$/.test(t)) return Number(t)
  return LENGTH_RE.test(t) ? t : null
}

/** A length as CSS. */
export const lengthCss = (v: Length): string => (typeof v === 'number' ? (v === 0 ? '0' : `${v}px`) : v)

/** About how many px a length is (rem and em at 16px), for drawing a sample. */
export function lengthPx(v: Length): number {
  if (typeof v === 'number') return v
  const m = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|%)$/.exec(v)
  if (!m) return 0
  const n = Number(m[1])
  return m[2] === 'rem' || m[2] === 'em' ? n * 16 : n
}

/** A themed value in one theme. */
export function valueIn<T>(v: Themed<T>, themeId: string, firstTheme: string): T {
  if (typeof v !== 'object' || v === null) return v
  const m = v as Record<string, T>
  return m[themeId] ?? m[firstTheme] ?? (Object.values(m)[0] as T)
}

export const isThemedMap = <T,>(v: Themed<T>): v is Record<string, T> => typeof v === 'object' && v !== null

/** Another family's value as the server takes it: one plain CSS value (letters, digits, spaces, # % ( ) , . / + _ -), brackets balanced, no url() or var(). */
export function extraValueOk(v: string): boolean {
  const s = v.trim()
  if (s === '' || s.length > 200 || !/^[A-Za-z0-9 #%(),./+_-]+$/.test(s) || /url\(|var\(|expression\(|image\(|attr\(/i.test(s)) return false
  let depth = 0
  for (const ch of s) { if (ch === '(') depth++; else if (ch === ')' && --depth < 0) return false }
  return depth === 0
}

/** A family key for another token family: a letter, then letters, digits, _ and -. */
export const EXTRA_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/

/** "zIndex" → "Z index". */
export function extraTitle(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim().toLowerCase()
  return words.slice(0, 1).toUpperCase() + words.slice(1)
}

// --- Fonts --------------------------------------------------------------------------------

const SYSTEM_STACKS: Record<string, string> = {
  'system-sans': 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  'system-serif': 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
  'system-mono': 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
}

/** A Google Fonts family name as the server accepts one: letters, digits and single spaces, up to 40 characters. */
export const GOOGLE_FAMILY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]| (?! )){0,39}$/

/** Whether a font is one the server takes: a system stack, a family key, a Google family name, or an uploaded family. */
export function fontOk(name: string, families: FontFamily[], uploaded: string[] = []): boolean {
  const n = name.trim()
  return SYSTEM_STACKS[n] !== undefined || families.some((f) => f.key === n) || uploaded.some((u) => u.toLowerCase() === n.toLowerCase()) || (GOOGLE_FAMILY_RE.test(n) && !n.endsWith(' '))
}

/** A CSS font-family for a font name or a family key. */
export function fontStack(name: string, fonts: FontList | null, families: FontFamily[] = []): string {
  const fam = families.find((f) => f.key === name)
  if (fam) return fam.stack
  const sys = SYSTEM_STACKS[name]
  if (sys) return sys
  const cat = fonts?.fonts.find((f) => f.name === name)?.category
  const fallback = cat === 'serif' ? SYSTEM_STACKS['system-serif'] : cat === 'mono' ? SYSTEM_STACKS['system-mono'] : SYSTEM_STACKS['system-sans']
  return `"${name.replace(/["\\]/g, '')}", ${fallback}`
}

/** The first font a family key's stack names (what Google Fonts would load), or the name itself. */
export function fontLabel(name: string, families: FontFamily[]): string {
  return loadName(name, families)
}

function loadName(name: string, families: FontFamily[]): string {
  const fam = families.find((f) => f.key === name)
  return fam ? fam.stack.split(',')[0]!.trim().replace(/^["']|["']$/g, '') : name
}

/**
 * The Google Fonts stylesheets for the families the editor shows, so samples
 * draw in them: aired's list in one link, any other family in its own (so a
 * name still being typed can't stop the rest). Uploaded families are skipped.
 */
export function googleFontsHrefs(names: string[], fonts: FontList | null, families: FontFamily[] = [], uploaded: string[] = []): string[] {
  // Uploaded families (category "uploaded") load from the system's own @font-face, never from Google.
  const known = new Set(fonts?.fonts.filter((f) => f.category !== 'uploaded').map((f) => f.name) ?? [])
  const skip = new Set([...uploaded, ...(fonts?.fonts.filter((f) => f.category === 'uploaded').map((f) => f.name) ?? [])].map((u) => u.toLowerCase()))
  const all = [...new Set(names.map((n) => loadName(n, families)))].filter((n) => !skip.has(n.toLowerCase()) && SYSTEM_STACKS[n] === undefined && GOOGLE_FAMILY_RE.test(n) && !/^(serif|sans|monospace|system-ui|ui-[a-z]+)$/i.test(n)).sort().slice(0, 12)
  const enc = (f: string) => 'family=' + encodeURIComponent(f).replace(/%20/g, '+')
  const listed = all.filter((f) => known.has(f))
  const other = all.filter((f) => !known.has(f))
  return [
    ...(listed.length > 0 ? [`https://fonts.googleapis.com/css2?${listed.map((f) => enc(f) + ':wght@400;700').join('&')}&display=swap`] : []),
    ...other.map((f) => `https://fonts.googleapis.com/css2?${enc(f)}&display=swap`),
  ]
}

// --- A component's preview ----------------------------------------------------------------

const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:; base-uri 'none'; form-action 'none'"

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * A component's preview document, for an iframe with sandbox="" (no script,
 * an opaque origin): the saved tokens.css, then the component's CSS and
 * HTML as drafted, under a CSP that loads only Google Fonts. Tags that could
 * change where the frame goes or what it loads (meta, base, link) are
 * neutralised in the snippet; the server sanitises it again on save.
 */
export function componentSrcDoc(opts: { tokensCss: string; fontsHref: string | null; css: string; html: string; theme: string }): string {
  const theme = /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(opts.theme) ? opts.theme : ''
  const fonts = opts.fontsHref && opts.fontsHref.startsWith('https://fonts.googleapis.com/') ? `<link rel="stylesheet" href="${escAttr(opts.fontsHref)}">` : ''
  const noStyleEnd = (s: string) => s.replace(/<\/style/gi, '<\\/style')
  const html = opts.html.replace(/<(\/?)(meta|base|link|script|iframe|object|embed)\b/gi, '<$1x-$2')
  return `<!doctype html><html lang="en"${theme ? ` data-theme="${theme}"` : ''}><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta name="referrer" content="no-referrer">${fonts}<style>${noStyleEnd(opts.tokensCss)}html,body{margin:0;background:var(--color-background,#fff);color:var(--color-text,#111);font-family:var(--font-body,system-ui)}body{padding:16px;box-sizing:border-box}x-meta,x-base,x-link,x-script,x-iframe,x-object,x-embed{display:none!important}</style><style>${noStyleEnd(opts.css)}</style></head><body>${html}</body></html>`
}

// --- Cache of full systems (the list's swatches) -------------------------------------------

const fullCache = new Map<string, FullSystem>()

/** A full system, from the cache when its updated_at hasn't moved. */
export async function loadFull(s: Pick<Summary, 'slug' | 'updated_at'>): Promise<FullSystem | null> {
  const hit = fullCache.get(s.slug)
  if (hit && hit.updated_at === s.updated_at) return hit
  const r = await dsCall<{ system: FullSystem }>('GET', dsPath(s.slug))
  if (!r.ok) return null
  remember(r.data.system)
  return r.data.system
}

export function remember(s: FullSystem) {
  fullCache.set(s.slug, s)
}

export function forget(slug: string) {
  fullCache.delete(slug)
}

/** Notes an import left (what it couldn't read), shown once when its editor opens. */
export const importNotes = new Map<string, string[]>()

/** sRGB hex to OKLab, for telling colours apart the way eyes do. */
function oklab(hex: string): [number, number, number] {
  const ch = (i: number) => { const v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
  const r = ch(1), g = ch(3), b = ch(5)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}

/**
 * The colours a system's card shows: its role colours first (primary, accent,
 * background, text, when set), then the others that differ most from what's
 * already shown, so a system with many greys still shows its brand colours.
 */
export function swatchPicks(t: Pick<Tokens, 'colors' | 'roles' | 'themes'>, themeId: string, max = 8): Array<{ name: string; hex: string }> {
  const first = t.themes[0]?.id ?? themeId
  const out: Array<{ name: string; hex: string; lab: [number, number, number] }> = []
  const add = (name: string) => {
    if (out.length >= max || out.some((o) => o.name === name)) return
    const hex = resolveColor(t.colors, name, themeId, first)
    if (hex !== null) out.push({ name, hex, lab: oklab(hex) })
  }
  for (const k of ROLE_KEYS) { const n = t.roles[k]; if (n) add(n) }
  const rest = t.colors.flatMap((c) => {
    if (out.some((o) => o.name === c.name)) return []
    const hex = resolveColor(t.colors, c.name, themeId, first)
    // See-through overlays and scrims read as a different colour on the card; leave them out.
    if (hex === null || (hex.length === 9 && parseInt(hex.slice(7), 16) < 200)) return []
    return [{ name: c.name, hex, lab: oklab(hex) }]
  })
  const dist = (a: [number, number, number], b: [number, number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  while (out.length < max && rest.length > 0) {
    // With nothing picked yet, start from the most colourful; then take whichever is farthest from everything shown.
    let best = 0
    let bestScore = -1
    rest.forEach((c, i) => {
      const score = out.length === 0 ? Math.hypot(c.lab[1], c.lab[2]) : Math.min(...out.map((o) => dist(o.lab, c.lab)))
      if (score > bestScore) { bestScore = score; best = i }
    })
    // Near-copies of colours already shown add nothing.
    if (out.length > 0 && bestScore < 0.02) break
    out.push(rest.splice(best, 1)[0]!)
  }
  return out.map(({ name, hex }) => ({ name, hex }))
}
