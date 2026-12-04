// Design systems (routes/design-systems.ts on the Worker): the shapes the API
// sends, one call helper, and the small pieces the editor computes in the
// browser (WCAG contrast, token names, a component's sandboxed preview).

import { SIGN_IN, isNavigableUrl, mutate, readJson, workspaceHeader } from '@/lib/api'

export type LogoOut = { url: string; type: string; bytes: number; width?: number; height?: number } | null

export type Summary = {
  id: string
  slug: string
  name: string
  is_default: boolean
  themes: string[]
  counts: { colors: number; type_styles: number; components: number }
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
}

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
export type ColorToken = { name: string; group: string; value: Record<string, string>; usage: string }
export type TypeStyle = { name: string; group: string; family: string; size: number; weight: number; lineHeight: number; letterSpacing: number; usage: string }
export type ScaleToken = { name: string; value: number; usage: string }
export type ShadowToken = { name: string; value: string; usage: string }
export type RoleKey = 'primary' | 'accent' | 'background' | 'text'
export type Roles = Record<RoleKey, string | null>

export type Tokens = {
  themes: Theme[]
  colors: ColorToken[]
  roles: Roles
  type: TypeStyle[]
  spacing: ScaleToken[]
  radii: ScaleToken[]
  shadows: ShadowToken[]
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
  contrast: ContrastCheck[]
}

export type FontList = { fonts: Array<{ name: string; category: string }>; system: Array<{ name: string; category: string }> }

export const ROLE_KEYS: RoleKey[] = ['primary', 'accent', 'background', 'text']
export const MAX_THEMES = 4
export const MAX_COMPONENTS = 16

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

export const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** #rgb / #rgba / #rrggbb / #rrggbbaa as lowercase #rrggbb or #rrggbbaa, or null. */
export function normHex(input: string): string | null {
  const v = input.trim().toLowerCase()
  if (!HEX_RE.test(v)) return null
  const h = v.slice(1)
  const full = h.length <= 4 ? [...h].map((c) => c + c).join('') : h
  return '#' + (full.length === 8 && full.endsWith('ff') ? full.slice(0, 6) : full)
}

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

/** WCAG contrast ratio of a colour (alpha laid over the background) on a background, to two decimals. */
export function contrastRatio(fg: string, bg: string): number {
  const back = (normHex(bg) ?? '#ffffff').slice(0, 7)
  const a = luminance(flatten(fg, back))
  const b = luminance(back)
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
  return Math.round(ratio * 100) / 100
}

/** A theme's background colour: the background role's token in that theme, else white. */
export function themeBackground(t: Pick<Tokens, 'colors' | 'roles' | 'themes'>, themeId: string): string {
  const name = t.roles.background ?? 'background'
  const tok = t.colors.find((c) => c.name === name)
  const v = tok?.value[themeId] ?? tok?.value[t.themes[0]?.id ?? ''] ?? '#ffffff'
  return (normHex(v) ?? '#ffffff').slice(0, 7)
}

// --- Fonts --------------------------------------------------------------------------------

const SYSTEM_STACKS: Record<string, string> = {
  'system-sans': 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  'system-serif': 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
  'system-mono': 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
}

/** A CSS font-family for one of aired's font names. */
export function fontStack(name: string, fonts: FontList | null): string {
  const sys = SYSTEM_STACKS[name]
  if (sys) return sys
  const cat = fonts?.fonts.find((f) => f.name === name)?.category
  const fallback = cat === 'serif' ? SYSTEM_STACKS['system-serif'] : cat === 'mono' ? SYSTEM_STACKS['system-mono'] : SYSTEM_STACKS['system-sans']
  return `"${name.replace(/["\\]/g, '')}", ${fallback}`
}

/**
 * The Google Fonts stylesheet for the families the editor shows, so type
 * samples draw in them. Only names on aired's own list are asked for.
 */
export function googleFontsHref(names: string[], fonts: FontList | null): string | null {
  const allowed = new Set(fonts?.fonts.map((f) => f.name) ?? [])
  const fams = [...new Set(names)].filter((n) => allowed.has(n)).sort()
  const key = fams.join('|')
  return key === '' ? null : `https://fonts.googleapis.com/css2?${fams.map((f) => 'family=' + encodeURIComponent(f).replace(/%20/g, '+') + ':wght@400;700').join('&')}&display=swap`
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
  const theme = /^[a-z0-9-]{1,48}$/.test(opts.theme) ? opts.theme : ''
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
