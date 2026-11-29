import { readFile, stat, access, readdir } from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, dirname, extname, relative, isAbsolute } from 'node:path'
import { constants } from 'node:fs'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Datauri = require('datauri/sync') as (filePath: string) => { content: string }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const packToStringModule = require('@joplin/htmlpack/packToString') as { default: Function }
const packToString = packToStringModule.default as (
  baseDir: string,
  inputHtml: string,
  fs: {
    exists(path: string): Promise<boolean>
    readFileText(path: string): Promise<string>
    readFileDataUri(path: string): Promise<string>
  },
) => Promise<string>

/**
 * Checks if a path is a directory.
 */
export async function isDirectory(inputPath: string): Promise<boolean> {
  try {
    const s = await stat(inputPath)
    return s.isDirectory()
  } catch {
    return false
  }
}

/**
 * Finds index.html in a directory. Returns the full path or null.
 */
export async function findIndexHtml(dirPath: string): Promise<string | null> {
  const candidate = join(dirPath, 'index.html')
  try {
    await access(candidate, constants.R_OK)
    return candidate
  } catch {
    return null
  }
}

/** A reference that points off this machine: `https:`, `data:`, `//cdn`, `mailto:`, a bare `#id`. */
function isExternal(ref: string): boolean {
  return ref === '' || ref.startsWith('#') || ref.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(ref)
}

/**
 * Resolves a reference from a page to a file inside `root`. Paths that start
 * with `/` are read from `root` (that's where a build tool puts them),
 * others from `fromDir`. Returns null for anything external, missing, or
 * outside `root`.
 */
export function resolveLocal(root: string, fromDir: string, ref: string): string | null {
  const clean = ref.trim().split(/[?#]/)[0] ?? ''
  if (isExternal(clean)) return null
  let decoded: string
  try {
    decoded = decodeURI(clean)
  } catch {
    decoded = clean
  }
  const path = decoded.startsWith('/') ? join(root, decoded) : join(fromDir, decoded)
  const rel = relative(root, path)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  try {
    return statSync(path).isFile() ? path : null
  } catch {
    return null
  }
}

function dataUri(path: string): string {
  return Datauri(path).content
}

/** Files never turned into data URIs from inside code: pages, scripts and styles load differently. */
const NOT_INLINED = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.map', '.ts', '.tsx', '.jsx'])

function isSprite(path: string): boolean {
  return extname(path).toLowerCase() === '.svg' && readFileSync(path, 'utf-8').includes('<symbol')
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  if (m === null) return null
  return m[1] ?? m[2] ?? m[3] ?? ''
}

function setAttr(tag: string, name: string, value: string): string {
  return tag.replace(new RegExp(`(\\s${name}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s>]+)`, 'i'), `$1"${value}"`)
}

/**
 * CSS: every `url(...)` that points at a file in the folder becomes a data
 * URI, including `/assets/...` paths a build tool writes.
 */
export function inlineCssUrls(css: string, cssPath: string, root: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (match, _q: string, ref: string) => {
    const file = resolveLocal(root, dirname(cssPath), ref)
    if (file === null || NOT_INLINED.has(extname(file).toLowerCase())) return match
    const hash = ref.includes('#') ? ref.slice(ref.indexOf('#')) : ''
    return `url("${dataUri(file)}${hash}")`
  })
}

/**
 * JavaScript: string literals that are exactly the path of a file in the
 * folder (`"/assets/logo-3f2a.svg"`, `` `/hero.png` ``) become data URIs, so
 * images a built app sets at runtime still show once it's one page. An SVG
 * sprite used as `/icons.svg#name` becomes `#name`, and the sprite goes into
 * the page (see `sprites`).
 */
export function inlineJsPaths(js: string, root: string, sprites: Set<string>): string {
  return js.replace(/(["'`])(\.?\/(?!\/)[\w\-./@%+~]+)(#[\w\-:.]+)?\1/g, (match, q: string, ref: string, hash: string | undefined) => {
    const file = resolveLocal(root, root, ref)
    if (file === null || NOT_INLINED.has(extname(file).toLowerCase())) return match
    if (hash !== undefined && isSprite(file)) {
      sprites.add(file)
      return `${q}${hash}${q}`
    }
    return `${q}${dataUri(file)}${hash ?? ''}${q}`
  })
}

/** Marks a script src the bundler can't read, so it is left as it is. */
const KEEP_SRC = 'data-aired-keep-src'

/**
 * Gets the HTML ready for inlining:
 * - icons become data URIs, and preload, modulepreload and manifest links to
 *   local files are dropped (one page has nothing else to fetch). Left in,
 *   the inliner would read them as CSS and fail.
 * - scripts from a CDN or a missing file keep their src.
 * - `<use href="/icons.svg#name">` points at the sprite put into the page.
 */
export function prepareHtml(html: string, root: string, sprites: Set<string>): string {
  let out = html.replace(/<link\b[^>]*>/gi, (tag) => {
    const href = attr(tag, 'href')
    if (href === null) return tag
    const rel = (attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/)
    if (rel.includes('stylesheet')) return tag
    const file = resolveLocal(root, root, href)
    if (file === null) return tag
    if (rel.includes('icon') || rel.includes('apple-touch-icon') || rel.includes('mask-icon')) return setAttr(tag, 'href', dataUri(file))
    return ''
  })
  out = out.replace(/<script\b[^>]*>/gi, (tag) => {
    const src = attr(tag, 'src')
    if (src === null) return tag
    if (resolveLocal(root, root, src) === null) return tag.replace(/(\s)src(\s*=)/i, `$1${KEEP_SRC}$2`)
    // The inliner reads the path as written, so drop a ?v=2 or #hash.
    return /[?#]/.test(src) ? setAttr(tag, 'src', src.split(/[?#]/)[0] ?? src) : tag
  })
  out = out.replace(/<use\b[^>]*>/gi, (tag) => {
    for (const name of ['href', 'xlink:href']) {
      const ref = attr(tag, name)
      if (ref === null || !ref.includes('#')) continue
      const file = resolveLocal(root, root, ref)
      if (file !== null && isSprite(file)) {
        sprites.add(file)
        return setAttr(tag, name, ref.slice(ref.indexOf('#')))
      }
    }
    return tag
  })
  return out
}

/** Puts each SVG sprite's symbols into the page, hidden, right after `<body>`. */
function addSprites(html: string, sprites: Set<string>): string {
  if (sprites.size === 0) return html
  const inner = [...sprites]
    .map((file) => {
      const svg = readFileSync(file, 'utf-8')
      const start = svg.indexOf('>', svg.search(/<svg\b/i))
      const end = svg.lastIndexOf('</svg>')
      return start === -1 || end === -1 ? '' : svg.slice(start + 1, end)
    })
    .join('')
  const block = `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="position:absolute;width:0;height:0;overflow:hidden">${inner}</svg>`
  const body = /<body\b[^>]*>/i.exec(html)
  if (body === null) return block + html
  const at = body.index + body[0].length
  return html.slice(0, at) + block + html.slice(at)
}

/**
 * Bundles a directory into a single self-contained HTML string.
 * Inlines all local CSS, JS, images, and fonts as data URIs, including the
 * root-relative `/assets/...` paths build tools write and the asset paths
 * inside their scripts. External URLs (CDN, http://) are left untouched.
 */
export async function bundleDirectory(dirPath: string): Promise<string> {
  const indexPath = await findIndexHtml(dirPath)
  if (!indexPath) {
    throw new Error(`No index.html found in ${dirPath}`)
  }

  const baseDir = dirname(indexPath)
  const sprites = new Set<string>()
  const inputHtml = prepareHtml(await readFile(indexPath, 'utf-8'), baseDir, sprites)

  // Only files inside the folder go into the page: `../secret.txt` stays a link.
  const inside = (filePath: string) => {
    const rel = relative(baseDir, filePath)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }
  const bundled = await packToString(baseDir, inputHtml, {
    async exists(filePath: string): Promise<boolean> {
      if (!inside(filePath)) return false
      try {
        await access(filePath, constants.R_OK)
        return true
      } catch {
        return false
      }
    },
    async readFileText(filePath: string): Promise<string> {
      if (!inside(filePath)) throw new Error(`${filePath} is outside ${baseDir}`)
      const text = await readFile(filePath, 'utf-8')
      const ext = extname(filePath).toLowerCase()
      if (ext === '.css') return inlineCssUrls(text, filePath, baseDir)
      if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return inlineJsPaths(text, baseDir, sprites)
      return text
    },
    async readFileDataUri(filePath: string): Promise<string> {
      if (!inside(filePath)) throw new Error(`${filePath} is outside ${baseDir}`)
      return dataUri(filePath)
    },
  })

  let out = addSprites(bundled.split(KEEP_SRC).join('src'), sprites)
  // The inliner drops the doctype, which would put the page in quirks mode.
  const doctype = /^\s*(<!doctype[^>]*>)/i.exec(inputHtml)
  if (doctype !== null && !/^\s*<!doctype/i.test(out)) out = doctype[1] + '\n' + out.replace(/^\s+/, '')
  return out
}

/** What a built folder has that one page can't carry. */
export interface OutputReport {
  /** Other pages in the folder; only index.html is published. */
  otherPages: string[]
  /** Script files the page doesn't load directly: chunks the app fetches later. */
  lazyScripts: string[]
}

/**
 * Looks at a build output folder for what won't survive being one page:
 * extra HTML pages, and script chunks loaded later with `import()`.
 */
export async function inspectOutput(dirPath: string): Promise<OutputReport> {
  const indexPath = join(dirPath, 'index.html')
  const html = existsSync(indexPath) ? await readFile(indexPath, 'utf-8') : ''
  const direct = new Set<string>()
  for (const m of html.matchAll(/<script\b[^>]*\ssrc\s*=\s*["']?([^"'\s>]+)/gi)) {
    const file = resolveLocal(dirPath, dirPath, m[1] ?? '')
    if (file !== null) direct.add(file)
  }
  const otherPages: string[] = []
  const lazyScripts: string[] = []
  let entries: string[] = []
  try {
    entries = (await readdir(dirPath, { recursive: true })) as string[]
  } catch {
    entries = []
  }
  for (const rel of entries) {
    if (rel.split(/[\\/]/).includes('node_modules')) continue
    const ext = extname(rel).toLowerCase()
    const full = join(dirPath, rel)
    if (ext === '.html' && rel !== 'index.html' && !/^(404|200)\.html$/.test(rel)) otherPages.push(rel)
    if ((ext === '.js' || ext === '.mjs') && !direct.has(full)) lazyScripts.push(rel)
  }
  return { otherPages: otherPages.sort(), lazyScripts: lazyScripts.sort() }
}
