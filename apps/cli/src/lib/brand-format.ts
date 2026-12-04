import { readFileSync, statSync } from 'node:fs'
import pc from 'picocolors'
import { clean } from './terminal-text.js'
import { lastChangeLine, type LastChange } from './brand-history.js'

/**
 * `aired brand` (commands/brand.ts): the body PUT /api/brand gets from
 * flags and a JSON file, and how a kit is shown. No network here, so tests
 * load it directly.
 */

export type BrandLogo = { url: string; type: string; bytes: number; width: number | null; height: number | null } | null

export type BrandKit = {
  id: string
  name: string
  colors: { primary: string; accent: string; background: string; text: string; chart: string[] }
  fonts: { heading: string; body: string }
  footer: string | null
  radius: number
  density: 'compact' | 'comfortable' | 'spacious'
  logo: { light: BrandLogo; dark: BrandLogo }
  css: string
  fonts_href: string | null
  updated_at: string
}

export type BrandFlags = {
  name?: string
  primary?: string
  accent?: string
  background?: string
  text?: string
  chart?: string
  font?: string
  headingFont?: string
  bodyFont?: string
  /** commander: --footer <text> is a string; --no-footer makes it false. */
  footer?: string | boolean
  radius?: string
  density?: string
  /** --logo <file> / --no-logo. */
  logo?: string | boolean
  logoDark?: string | boolean
}

export const LOGO_MAX_BYTES = 100 * 1024

/** Whether text opens with <svg> after any BOM, whitespace, XML declaration, comments and DOCTYPE (a plain scan, no backtracking regex). */
function opensAsSvg(text: string): boolean {
  const s = text.replace(/^\uFEFF/, '')
  let i = 0
  for (let n = 0; n < 100; n++) {
    while (i < s.length && ' \n\r\t'.includes(s[i]!)) i++
    let end = -1
    if (s.startsWith('<!--', i)) end = s.indexOf('-->', i + 4) + 3
    else if (s.startsWith('<?', i)) end = s.indexOf('?>', i + 2) + 2
    else if (s.slice(i, i + 9).toLowerCase() === '<!doctype') end = s.indexOf('>', i) + 1
    else return s.slice(i, i + 4).toLowerCase() === '<svg' && ' \n\r\t>/'.includes(s[i + 4] ?? 'x')
    if (end <= 0) return false
    i = end
  }
  return false
}

/** The first bytes of a PNG, JPEG, WebP or SVG (the API sniffs them again). */
export function looksLikeImage(b: Buffer): boolean {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return true
  return opensAsSvg(b.toString('utf8', 0, 4096))
}

/**
 * A logo file as base64. Only an image is ever sent: an image extension,
 * at most 100 KB (checked before reading), and image bytes, so a path to
 * any other file is refused before it leaves the machine. Throws with a sentence.
 */
export function readLogoFile(path: string, read: (p: string) => Buffer = (p) => readFileSync(p), size: (p: string) => number = (p) => statSync(p).size): string {
  if (!/\.(png|jpe?g|webp|svg)$/i.test(path)) throw new Error(`${path}: the logo must be a .png, .jpg, .webp or .svg file.`)
  let bytes: number
  try {
    bytes = size(path)
  } catch {
    throw new Error(`Can't read the logo file ${path}.`)
  }
  if (bytes > LOGO_MAX_BYTES) throw new Error(`${path} is ${Math.ceil(bytes / 1024)} KB; logos can be at most ${LOGO_MAX_BYTES / 1024} KB. Export a smaller PNG or an SVG.`)
  const data = read(path)
  if (!looksLikeImage(data)) throw new Error(`${path} isn't a PNG, JPEG, WebP or SVG image.`)
  return data.toString('base64')
}

/**
 * The PUT /api/brand body: a JSON file's fields first (its own shape, as
 * GET /api/brand answers or flat keys), then the flags over it. Logo paths,
 * in the file (`logo_light`/`logo_dark` that aren't data: URIs) or the
 * flags, are read and sent as base64. The server checks every value again.
 */
export function brandBody(flags: BrandFlags, file: Record<string, unknown> | null, readLogo: (p: string) => string = readLogoFile): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  if (file !== null) {
    for (const k of ['name', 'colors', 'fonts', 'footer', 'radius', 'density', 'primary', 'accent', 'background', 'text', 'chart', 'heading_font', 'body_font', 'font']) {
      if (file[k] !== undefined) body[k] = file[k]
    }
    for (const k of ['logo_light', 'logo_dark'] as const) {
      const v = file[k]
      if (v === null) body[k] = null
      else if (typeof v === 'string') body[k] = v.startsWith('data:') ? v : readLogo(v)
    }
  }
  const set = (k: string, v: unknown) => {
    if (v !== undefined) body[k] = v
  }
  set('name', flags.name)
  set('primary', flags.primary)
  set('accent', flags.accent)
  set('background', flags.background)
  set('text', flags.text)
  if (flags.chart !== undefined) body.chart = flags.chart.split(',').map((s) => s.trim()).filter((s) => s !== '')
  if (flags.font !== undefined) body.font = flags.font
  set('heading_font', flags.headingFont)
  set('body_font', flags.bodyFont)
  if (flags.footer === false) body.footer = null
  else if (typeof flags.footer === 'string') body.footer = flags.footer
  if (flags.radius !== undefined) body.radius = Number(flags.radius.replace(/px$/, ''))
  set('density', flags.density)
  for (const [flag, key] of [[flags.logo, 'logo_light'], [flags.logoDark, 'logo_dark']] as const) {
    if (flag === false) body[key] = null
    else if (typeof flag === 'string') body[key] = readLogo(flag)
  }
  // When both a nested and a flat colour or font came in, keep only the flat
  // flag's value: drop the nested key so the server doesn't take the file's.
  const colors = body.colors as Record<string, unknown> | undefined
  if (colors !== undefined && typeof colors === 'object' && colors !== null) {
    const c = { ...colors }
    for (const k of ['primary', 'accent', 'background', 'text', 'chart']) if (body[k] !== undefined) delete c[k]
    body.colors = c
  }
  const fonts = body.fonts as Record<string, unknown> | undefined
  if (fonts !== undefined && typeof fonts === 'object' && fonts !== null) {
    const f = { ...fonts }
    if (body.heading_font !== undefined || body.font !== undefined) delete f.heading
    if (body.body_font !== undefined || body.font !== undefined) delete f.body
    body.fonts = f
  }
  return body
}

const swatch = (hex: string) => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (m === null || !pc.isColorSupported) return ''
  return `\u001b[48;2;${parseInt(m[1]!, 16)};${parseInt(m[2]!, 16)};${parseInt(m[3]!, 16)}m  \u001b[0m `
}

/** A kit for the terminal. Names and the footer are the owner's text, cleaned of control codes. */
export function kitLines(kit: BrandKit | null): string[] {
  if (kit === null) return ['No brand kit yet.', pc.dim('Set one:  aired brand set --name "Acme" --primary "#4f46e5" --font Inter --logo logo.svg')]
  const c = kit.colors
  const lines = [
    pc.bold(clean(kit.name)),
    '',
    `${pc.dim('Primary     ')}${swatch(c.primary)}${c.primary}`,
    `${pc.dim('Accent      ')}${swatch(c.accent)}${c.accent}`,
    `${pc.dim('Background  ')}${swatch(c.background)}${c.background}`,
    `${pc.dim('Text        ')}${swatch(c.text)}${c.text}`,
  ]
  if (c.chart.length > 0) lines.push(`${pc.dim('Chart       ')}${c.chart.map((h) => swatch(h) + h).join('  ')}`)
  lines.push(
    `${pc.dim('Fonts       ')}${clean(kit.fonts.heading)} (headings), ${clean(kit.fonts.body)} (body)`,
    `${pc.dim('Radius      ')}${kit.radius}px  ${pc.dim('Density')} ${kit.density}`,
    `${pc.dim('Footer      ')}${kit.footer !== null ? clean(kit.footer) : pc.dim('none')}`,
    `${pc.dim('Logo        ')}${kit.logo.light !== null ? kit.logo.light.url : pc.dim('none')}`,
    `${pc.dim('Logo (dark) ')}${kit.logo.dark !== null ? kit.logo.dark.url : pc.dim('none')}`,
    '',
    pc.dim('Use it:  aired deck.md --brand    (or brand: true over MCP and the API)'),
  )
  return lines
}

// --- Design systems ------------------------------------------------------------------------

export type SystemSummary = {
  id: string
  slug: string
  name: string
  is_default: boolean
  themes: string[]
  counts?: { colors?: number; type_styles?: number; components?: number }
  book_url: string
  share: 'private' | 'people' | 'link'
  share_url?: string | null
  /** ds_<id>: names it for anyone with access, whoever owns it. */
  ref?: string
  updated_at: string
  /** Who changed it last, how and why (lib/brand-history.ts). */
  last_change?: LastChange | null
  editing?: 'page' | 'code'
}

export type SystemFull = SystemSummary & {
  tokens: {
    themes: Array<{ id: string; name: string }>
    colors: Array<{ name: string; group: string; value: Record<string, string>; usage: string }>
    roles: Record<string, string | null>
    /** size: a number (px) or a CSS length like "1.25rem"; weight: 1–1000 or a range like "300 800". */
    type: Array<{ name: string; family: string; size: number | string; weight: number | string; group?: string }>
    fonts: { heading: string; body: string; mono: string }
    footer: string | null
    families?: Array<{ key: string; stack: string }>
    spacing?: Array<{ name: string; value: unknown }>
    radii?: Array<{ name: string; value: unknown }>
    shadows?: Array<{ name: string; value: unknown }>
    extras?: Array<{ key: string; tokens: Array<{ name: string; value: number | string }> }>
  }
  readme: string | null
  components: Array<{ name: string; slug: string }>
  tokens_css: string
  css: string
  fonts_href: string | null
  contrast: Array<{ theme: string; fg: string; bg: string; ratio: number; pass: boolean; min: number }>
  logo?: { light: BrandLogo; dark: BrandLogo }
  /** Live React components (GET /api/design-systems/:slug only). */
  live?: LiveComponents
}

/** A system's live React components (GET /api/design-systems/:slug/components). */
export type LiveComponents = {
  namespace: string | null
  bundle: { js: { bytes: number } | null; css: { bytes: number } | null; dts: { bytes: number } | null } | null
  loader: { js: string; css: string; head_html: string } | null
  components: Array<{ name: string; group: string; subtitle: string; summary: string; has_preview: boolean; props: Array<{ name: string }>; usage: { react: string; element: string }; preview_url: string }>
  snippets?: Array<{ name: string; group: string }>
}

const kb = (n: number): string => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/** A system's live components for the terminal: the bundle, each component by group, and how a page loads them. */
export function liveLines(slug: string, l: LiveComponents): string[] {
  const lines: string[] = []
  const b = l.bundle
  lines.push(`${pc.dim('Bundle      ')}${b === null || b.js === null ? pc.dim('none yet: aired brand bundle ' + slug + ' --js dist/bundle.js --namespace Acme') : `window.${clean(l.namespace ?? '?')}  bundle.js ${kb(b.js.bytes)}${b.css !== null ? `, bundle.css ${kb(b.css.bytes)}` : ''}${b.dts !== null ? `, index.d.ts ${kb(b.dts.bytes)}` : ''}`}`)
  if (l.components.length === 0) lines.push(`${pc.dim('Live        ')}${pc.dim('none yet: aired brand component ' + slug + ' Button --preview button.html --readme button.md')}`)
  else {
    const groups = new Map<string, LiveComponents['components']>()
    for (const c of l.components) groups.set(c.group, [...(groups.get(c.group) ?? []), c])
    lines.push(pc.dim(`Live components (${l.components.length})`))
    for (const [g, list] of groups) {
      lines.push(`  ${pc.bold(g === '' ? 'Other' : clean(g))}`)
      for (const c of list) lines.push(`    ${clean(c.name).padEnd(20)} ${c.summary !== '' ? clean(c.summary) : pc.dim('no README')}${c.has_preview ? '' : pc.yellow('  (no preview)')}${c.props.length > 0 ? pc.dim(`  ${c.props.length} props`) : ''}`)
    }
  }
  if (l.snippets !== undefined && l.snippets.length > 0) lines.push(`${pc.dim('Snippets    ')}${l.snippets.map((c) => clean(c.name)).join(', ')}`)
  if (l.loader !== null) lines.push('', pc.dim('On a page (published with --brand ' + slug + ' it\'s added for you):'), l.loader.head_html, pc.dim('then <aired-component name="Button">Go</aired-component>, or window.' + clean(l.namespace ?? '') + '.Button with React'))
  return lines
}

export type SystemList = {
  systems: SystemSummary[]
  default: string | null
  default_mode: 'set' | 'unset' | 'none'
  default_scope?: 'person' | 'workspace'
  advice: string
  limit: number
  /** Systems other people shared with you by email. */
  shared?: Array<SystemSummary & { role: 'viewer' | 'editor' }>
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/

/** Whether a word can be a design system's slug. */
export const isSlug = (s: unknown): s is string => typeof s === 'string' && SLUG.test(s)

/** A slug, or the ds_<id> ref of a system shared with you. */
export const isSystemName = (s: unknown): s is string => isSlug(s) || (typeof s === 'string' && /^ds_[A-Za-z0-9]{8,32}$/.test(s))

export type CommentThread = {
  id: string
  status: 'open' | 'resolved'
  anchor: { section: string; name: string | null }
  author: { name: string; email?: string | null }
  body: string
  created_at: string
  replies: Array<{ id: string; author: { name: string }; body: string; created_at: string }>
}
export type CommentList = { slug: string; ref?: string; status: string; counts: { open: number; resolved: number }; threads: CommentThread[] }

const SECTIONS: Record<string, string> = { overview: 'Overview', colors: 'Colors', typography: 'Typography', spacing: 'Spacing', radius: 'Corner radius', shadows: 'Shadows', components: 'Components', assets: 'Assets', files: 'Files' }

/** Comments on a brand book for the terminal: where each points, who, when, and the words (cleaned of control codes). */
export function commentLines(r: CommentList): string[] {
  const lines = [pc.dim(`${r.counts.open} open · ${r.counts.resolved} resolved${r.status !== 'open' ? `  (showing ${r.status})` : ''}`), '']
  if (r.threads.length === 0) return [...lines, r.status === 'open' ? 'No open comments.' : 'No comments.']
  for (const t of r.threads) {
    const where = `${SECTIONS[t.anchor.section] ?? clean(t.anchor.section)}${t.anchor.name !== null ? ` › ${clean(t.anchor.name)}` : ''}`
    lines.push(`${t.status === 'open' ? pc.yellow('●') : pc.dim('○')} ${pc.bold(where)}  ${pc.dim(`${clean(t.author.name)}${t.author.email ? ` <${clean(t.author.email)}>` : ''} · ${t.created_at.slice(0, 10)} · ${t.id}`)}`)
    for (const l of clean(t.body, true).split('\n')) lines.push(`  ${l}`)
    for (const rep of t.replies) lines.push(pc.dim(`  ↳ ${clean(rep.author.name)}, ${rep.created_at.slice(0, 10)}: `) + clean(rep.body).replace(/\n/g, ' '))
    lines.push('')
  }
  return lines
}

/** Systems other people shared with you: their ds_ ref (use it in place of a slug), name and what you can do. */
function sharedLines(l: SystemList): string[] {
  if (l.shared === undefined || l.shared.length === 0) return []
  return ['', pc.bold('Shared with you'), ...l.shared.map((s) => `  ${(s.ref ?? `ds_${s.id}`).padEnd(22)}  ${clean(s.name)}  ${pc.dim(s.role === 'editor' ? 'can edit' : 'can view')}`)]
}

/** The systems for the terminal: one line each, the default marked, then what agents do. */
export function listLines(l: SystemList): string[] {
  if (l.systems.length === 0) return ['No design systems yet.', pc.dim('Make one:  aired brand create "Acme"   or   aired brand import ./tokens.css'), ...sharedLines(l)]
  const width = Math.max(...l.systems.map((s) => s.slug.length))
  const lines = l.systems.map((s) => `${s.is_default ? pc.green('●') : ' '} ${s.slug.padEnd(width)}  ${clean(s.name)}  ${pc.dim(`${s.themes.join('/')}${s.share === 'link' ? ' · shared' : ''}`)}`)
  lines.push('', pc.dim(l.default_mode === 'none' ? 'No default: nothing is applied unless you name one (--brand <slug>).' : l.default_mode === 'unset' ? 'No default: agents will ask which to use. Set one: aired brand use <slug>' : `Default: ${l.default}. Publish with --brand (default) or --brand <slug>.`))
  lines.push(pc.dim(`${l.systems.length} of ${l.limit} on your plan.`))
  return [...lines, ...sharedLines(l)]
}

/** One system for the terminal: colours per theme, fonts, contrast, links. The owner's text is cleaned of control codes. */
export function systemLines(s: SystemFull): string[] {
  const t = s.tokens
  const themes = t.themes.map((x) => x.id)
  const lines = [pc.bold(clean(s.name)) + pc.dim(`  ${s.slug}${s.is_default ? '  (default)' : ''}`), '']
  const w = Math.min(24, Math.max(4, ...t.colors.map((c) => c.name.length)))
  lines.push(pc.dim(`${'colour'.padEnd(w)}  ${themes.join('  /  ')}`))
  for (const c of t.colors.slice(0, 40)) lines.push(`${c.name.padEnd(w)}  ${themes.map((th) => `${swatch((c.value[th] ?? '').slice(0, 7))}${c.value[th] ?? ''}`).join('  ')}`)
  if (t.colors.length > 40) lines.push(pc.dim(`… and ${t.colors.length - 40} more`))
  lines.push('', `${pc.dim('Fonts       ')}${clean(t.fonts.heading)} (headings), ${clean(t.fonts.body)} (body), ${clean(t.fonts.mono)} (code)`)
  if (t.type.length > 0) lines.push(`${pc.dim('Type        ')}${t.type.map((x) => `${clean(x.name)} ${typeof x.size === 'number' ? `${x.size}px` : clean(String(x.size))}`).join(', ')}`)
  const counts = [['spacing', t.spacing], ['radius', t.radii], ['shadows', t.shadows]].filter(([, l]) => Array.isArray(l) && l.length > 0).map(([k, l]) => `${(l as unknown[]).length} ${k}`)
  for (const f of t.extras ?? []) counts.push(`${f.tokens.length} ${clean(f.key)}`)
  if (counts.length > 0) lines.push(`${pc.dim('Tokens      ')}${counts.join(', ')}`)
  lines.push(`${pc.dim('Components  ')}${s.components.length > 0 ? s.components.map((c) => clean(c.name)).join(', ') : pc.dim('none')}`)
  if (s.live !== undefined && s.live.components.length > 0) lines.push(`${pc.dim('Live        ')}${s.live.components.map((c) => clean(c.name)).join(', ')}${s.live.namespace !== null ? pc.dim(`  (window.${clean(s.live.namespace)}; aired brand components ${s.slug})`) : ''}`)
  lines.push(`${pc.dim('README      ')}${s.readme !== null && s.readme.trim() !== '' ? `${s.readme.length} characters` : pc.dim('none')}`)
  const failing = s.contrast.filter((c) => !c.pass)
  lines.push(`${pc.dim('Contrast    ')}${failing.length === 0 ? pc.green('every text pair passes') : pc.yellow(failing.slice(0, 3).map((c) => `${c.fg} on ${c.bg} (${c.theme}) ${c.ratio}:1`).join('; '))}`)
  lines.push(`${pc.dim('Brand book  ')}${s.book_url}${s.share_url ? pc.dim(`  shared: ${s.share_url}`) : ''}`)
  lines.push(...lastChangeLine(s.last_change, s.editing))
  lines.push('', pc.dim(`Use it:  aired deck.md --brand ${s.slug}`))
  return lines
}

/** What kind of file an import is, from its name and its start. */
export function importKind(path: string, text: string): 'css' | 'markdown' | 'tokens' {
  const p = path.toLowerCase()
  if (p.endsWith('.json')) return 'tokens'
  if (p.endsWith('.md') || p.endsWith('.markdown')) return 'markdown'
  if (p.endsWith('.css') || p.endsWith('.scss')) return 'css'
  const t = text.trimStart()
  return t.startsWith('{') ? 'tokens' : t.startsWith('#') ? 'markdown' : 'css'
}

/**
 * `--brand` takes an optional slug, and commander would take the next word
 * as it: `aired --brand deck.md` must still publish deck.md with the
 * default. A word that can't be a slug (a dot, a slash, capitals …) stays a
 * positional argument and `--brand` becomes `--brand=true`. A word that can
 * be a slug is always the slug, even if a file or folder has that name, so
 * `aired --brand acme` never publishes a folder called acme by mistake
 * (write ./acme for that).
 */
export function normalizeBrandArgv(argv: string[]): string[] {
  const out = [...argv]
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== '--brand') continue
    const next = out[i + 1]
    if (next === undefined || next.startsWith('-')) continue
    if (!isSlug(next)) out[i] = '--brand=true'
  }
  return out
}

/** What `--brand` gave: true (the default), a slug, a ds_<id> ref of a system shared with you as an editor, or nothing. */
export function brandOption(v: unknown): { brand?: boolean | string } {
  if (v === true || v === 'true' || v === 'default') return { brand: true }
  if (typeof v === 'string' && /^ds_[A-Za-z0-9]{8,32}$/.test(v.trim())) return { brand: v.trim() }
  if (typeof v === 'string' && isSlug(v.trim().toLowerCase())) return { brand: v.trim().toLowerCase() }
  return {}
}
