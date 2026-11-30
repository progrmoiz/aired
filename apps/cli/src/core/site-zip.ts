import { lstat, readdir, readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { deflateRawSync } from 'node:zlib'

/**
 * A folder as a multi-file site: every file under it, zipped in memory for
 * POST /api/sites. Left out: dotfiles and dot-folders (.git, .env,
 * .DS_Store), node_modules, symlinks, what git ignores (every .gitignore
 * from the repository's root down, and .git/info/exclude), and files that
 * look like secrets or project config (SECRET_LIKE: keys, credentials,
 * lockfiles, package.json, database dumps; source maps unless asked for).
 * A folder git ignores as a whole (dist/, a build output) is published as
 * it is, minus the .gitignore files inside it. The server checks the rest
 * (types, sizes, index.html), but the folder needs an index.html at its top.
 */

export interface SiteFile {
  /** Path in the site, with forward slashes. */
  path: string
  abs: string
  size: number
}

export interface SiteFolder {
  files: SiteFile[]
  /** Paths left out because they're symlinks. */
  symlinks: string[]
  /** Paths left out because they look like secrets or project config. */
  secretLike: string[]
  /** Git ignores the folder as a whole: it's a build output. */
  buildOutput: boolean
}

/**
 * Names that never go into a site unless they're renamed: keys and
 * certificates, credentials, project config and lockfiles, database dumps.
 * A static site doesn't need them, and a public link to one is a leak.
 */
export function secretLike(path: string, includeMaps = false): boolean {
  const name = (path.split('/').pop() ?? '').toLowerCase()
  if (!includeMaps && name.endsWith('.map')) return true
  if (/^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(json|lock)|gemfile(\.lock)?|cargo\.lock|poetry\.lock|pipfile(\.lock)?)$/.test(name)) return true
  if (/\.(pem|key|p12|pfx|crt|cer|der|jks|keystore|kdbx|sql|sqlite|sqlite3|db|dump|bak)$/.test(name)) return true
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)/.test(name)) return true
  if (/secret|credential|password|passwd|private[-_]?key/.test(name)) return true
  if (/^service[-_]?account.*\.json$/.test(name)) return true
  return false
}

type Rule = { re: RegExp; negate: boolean; dirOnly: boolean }

/** One .gitignore line as a rule, relative to the folder the file is in ("" for the top). */
export function gitignoreRule(line: string, base: string): Rule | null {
  let p = line.replace(/\r$/, '')
  if (p.trim() === '' || p.startsWith('#')) return null
  // Trailing spaces are ignored unless escaped.
  p = p.replace(/(?<!\\)\s+$/, '')
  let negate = false
  if (p.startsWith('!')) {
    negate = true
    p = p.slice(1)
  }
  if (p.startsWith('\\#') || p.startsWith('\\!')) p = p.slice(1)
  let dirOnly = false
  if (p.endsWith('/')) {
    dirOnly = true
    p = p.slice(0, -1)
  }
  if (p === '') return null
  // A pattern with a slash (other than at the end) is anchored to its folder.
  const anchored = p.includes('/')
  if (p.startsWith('/')) p = p.slice(1)
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!
    if (c === '*') {
      if (p[i + 1] === '*') {
        const before = i === 0 || p[i - 1] === '/'
        const after = p[i + 2] === '/' || i + 2 === p.length
        if (before && after) {
          if (p[i + 2] === '/') {
            re += '(?:.*/)?'
            i += 2
          } else {
            re += '.*'
            i += 1
          }
          continue
        }
      }
      re += '[^/]*'
    } else if (c === '?') {
      re += '[^/]'
    } else if (c === '[') {
      const close = p.indexOf(']', i + 1)
      if (close === -1) {
        re += '\\['
      } else {
        re += '[' + p.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'
        i = close
      }
    } else if (c === '\\' && i + 1 < p.length) {
      re += p[i + 1]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
      i++
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    }
  }
  const prefix = base === '' ? '' : base.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '/'
  const full = anchored ? `^${prefix}${re}$` : `^${prefix}(?:.*/)?${re}$`
  return { re: new RegExp(full), negate, dirOnly }
}

function ignoredBy(rules: Rule[], rel: string, isDir: boolean): boolean {
  let ignored = false
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue
    if (r.re.test(rel)) ignored = !r.negate
  }
  return ignored
}

function readRules(dir: string, base: string): Rule[] {
  const file = join(dir, '.gitignore')
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf-8')
      .split('\n')
      .map((l) => gitignoreRule(l, base))
      .filter((r): r is Rule => r !== null)
  } catch {
    return []
  }
}

/** Most files a folder walk looks at before giving up: well past any plan's limit. */
const MAX_WALK = 20_000

/** The repository a folder is in: the nearest folder above (or at) it with a .git. */
function gitRootOf(dir: string): string | null {
  let d = dir
  for (let i = 0; i < 100; i++) {
    if (existsSync(join(d, '.git'))) return d
    const up = dirname(d)
    if (up === d) return null
    d = up
  }
  return null
}

/** .git/info/exclude, as rules from the repository's root. */
function excludeRules(gitRoot: string): Rule[] {
  const file = join(gitRoot, '.git', 'info', 'exclude')
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf-8').split('\n').map((l) => gitignoreRule(l, '')).filter((r): r is Rule => r !== null)
  } catch {
    return []
  }
}

const toPosix = (p: string) => p.split(sep).join('/')

/** Every file of a folder that would go into its site, in a stable order. */
export async function collectSite(root: string, opts: { includeMaps?: boolean } = {}): Promise<SiteFolder> {
  const files: SiteFile[] = []
  const symlinks: string[] = []
  const secrets: string[] = []
  let buildOutput = false
  let seen = 0
  // Paths are matched as git sees them: from the repository's root.
  const gitRoot = gitRootOf(root)
  const prefix = gitRoot === null ? '' : toPosix(relative(gitRoot, root))
  let inherited: Rule[] = []
  if (gitRoot !== null && prefix !== '' && !prefix.startsWith('..')) {
    inherited = excludeRules(gitRoot)
    const parts = prefix.split('/')
    let ignoredRoot = false
    for (let i = 0; i < parts.length; i++) {
      const dirRel = parts.slice(0, i).join('/')
      inherited = [...inherited, ...readRules(join(gitRoot, ...parts.slice(0, i)), dirRel)]
      if (ignoredBy(inherited, parts.slice(0, i + 1).join('/'), true)) ignoredRoot = true
    }
    // A build output git ignores as a whole is what's being published: its ancestors' rules don't apply inside it.
    if (ignoredRoot) inherited = []
    buildOutput = ignoredRoot
  } else if (gitRoot !== null) {
    inherited = excludeRules(gitRoot)
  }
  const at = (rel: string) => (prefix === '' || prefix.startsWith('..') ? rel : `${prefix}/${rel}`)
  const walk = async (dir: string, rules: Rule[]): Promise<void> => {
    const base = toPosix(relative(root, dir))
    const here = [...rules, ...readRules(dir, at(base === '' ? '' : base).replace(/\/$/, ''))]
    const entries = (await readdir(dir)).sort()
    for (const name of entries) {
      if (++seen > MAX_WALK) throw new Error(`This folder has more than ${MAX_WALK} files. Publish the folder with just the site in it (often dist/ or build/).`)
      if (name.startsWith('.') || name === 'node_modules') continue
      const abs = join(dir, name)
      const rel = base === '' ? name : `${base}/${name}`
      const st = await lstat(abs)
      if (st.isSymbolicLink()) {
        symlinks.push(rel)
        continue
      }
      if (st.isDirectory()) {
        if (ignoredBy(here, at(rel), true)) continue
        await walk(abs, here)
      } else if (st.isFile()) {
        if (ignoredBy(here, at(rel), false)) continue
        if (secretLike(rel, opts.includeMaps)) {
          secrets.push(rel)
          continue
        }
        files.push({ path: rel, abs, size: st.size })
      }
    }
  }
  await walk(root, inherited)
  return { files, symlinks, secretLike: secrets, buildOutput }
}

let CRC_TABLE: Uint32Array | null = null

/** CRC-32 (the ZIP one). */
export function crc32(bytes: Uint8Array): number {
  if (CRC_TABLE === null) {
    CRC_TABLE = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** A zip of these files: deflated when that makes them smaller, else stored. UTF-8 names. */
export function zipFiles(files: Array<{ path: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.path)
    const crc = crc32(f.data)
    const deflated = f.data.length > 0 ? new Uint8Array(deflateRawSync(f.data)) : f.data
    const useDeflate = deflated.length < f.data.length
    const body = useDeflate ? deflated : f.data
    const method = useDeflate ? 8 : 0
    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, body.length, true)
    lv.setUint32(22, f.data.length, true)
    lv.setUint16(26, name.length, true)
    local.set(name, 30)
    const cd = new Uint8Array(46 + name.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, body.length, true)
    cv.setUint32(24, f.data.length, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(42, offset, true)
    cd.set(name, 46)
    parts.push(local, body)
    central.push(cd)
    offset += local.length + body.length
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const out = new Uint8Array(offset + cdSize + 22)
  let at = 0
  for (const p of [...parts, ...central, end]) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export interface ZippedSite {
  zip: Uint8Array
  files: number
  bytes: number
  symlinks: string[]
  /** Left out because they look like secrets or project config. */
  secretLike?: string[]
  /** The paths that went in. */
  paths?: string[]
  /** Git ignores the folder as a whole (a build output). */
  buildOutput?: boolean
  /** Files nothing reachable from index.html links to (unreferencedFiles). */
  unreferenced?: string[]
}

/** Files a site has at its top without anything linking to them. */
const IMPLIED = new Set(['favicon.ico', 'robots.txt', 'sitemap.xml', '404.html', 'humans.txt', 'apple-touch-icon.png', 'manifest.json', 'site.webmanifest'])

const refPatterns = {
  html: [/(?:src|href|poster|data|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi, /srcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi],
  css: [/url\(\s*['"]?([^'")\s]+)/gi, /@import\s+['"]([^'"]+)['"]/gi],
  js: [/(?:from|import)\s*\(?\s*['"]([^'"\n]+)['"]/g, /['"]([^'"\s]{1,200}\.(?:json|png|jpe?g|gif|svg|webp|avif|ico|mp3|wav|ogg|mp4|webm|woff2?|ttf|otf|css|m?js|html?|csv|txt|wasm|glb|gltf|riv|lottie))['"]/g],
}

/** The site paths a file links to, resolved from where the file is. */
function refsOf(path: string, text: string): string[] {
  const ext = (path.split('.').pop() ?? '').toLowerCase()
  const kind = ext === 'html' || ext === 'htm' ? 'html' : ext === 'css' ? 'css' : ext === 'js' || ext === 'mjs' ? 'js' : null
  if (kind === null) return []
  const raw: string[] = []
  const patterns = kind === 'html' ? [...refPatterns.html, ...refPatterns.css, ...refPatterns.js] : refPatterns[kind]
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      const v = m[1] ?? m[2] ?? m[3] ?? ''
      if (re.source.startsWith('srcset')) raw.push(...v.split(',').map((c) => c.trim().split(/\s+/)[0] ?? ''))
      else raw.push(v)
    }
  }
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
  const out: string[] = []
  for (const r of raw) {
    const clean = r.trim().split(/[?#]/)[0] ?? ''
    if (clean === '' || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//')) continue
    let decoded = clean
    try {
      decoded = decodeURI(clean)
    } catch {
      continue
    }
    const parts = (decoded.startsWith('/') ? decoded.slice(1) : dir === '' ? decoded : `${dir}/${decoded}`).split('/')
    const stack: string[] = []
    for (const p of parts) {
      if (p === '' || p === '.') continue
      if (p === '..') stack.pop()
      else stack.push(p)
    }
    const joined = stack.join('/')
    out.push(joined, joined === '' ? 'index.html' : `${joined}/index.html`, `${joined}.html`)
  }
  return out
}

/**
 * Files nothing reachable from index.html links to: followed through pages,
 * stylesheets and scripts (imports, and strings that name a file). A folder
 * that isn't a build output and has these is likely more than the site.
 */
export function unreferencedFiles(files: Array<{ path: string; data: Uint8Array }>): string[] {
  const byPath = new Map(files.map((f) => [f.path, f]))
  const reached = new Set<string>(['index.html'])
  const queue = ['index.html']
  const dec = new TextDecoder()
  while (queue.length > 0) {
    const path = queue.shift()!
    const f = byPath.get(path)
    if (f === undefined) continue
    for (const ref of refsOf(path, dec.decode(f.data))) {
      if (!byPath.has(ref) || reached.has(ref)) continue
      reached.add(ref)
      queue.push(ref)
    }
  }
  return files.map((f) => f.path).filter((p) => !reached.has(p) && !IMPLIED.has(p))
}

/** A folder zipped as a site. Throws when it has no index.html at its top. */
export async function zipFolder(dir: string, opts: { includeMaps?: boolean } = {}): Promise<ZippedSite> {
  const site = await collectSite(dir, opts)
  if (!site.files.some((f) => f.path === 'index.html')) {
    throw new Error(`There's no index.html at the top of ${dir}. A site needs one: it's the page the link opens.`)
  }
  const files: Array<{ path: string; data: Uint8Array }> = []
  let bytes = 0
  for (const f of site.files) {
    const data = new Uint8Array(await readFile(f.abs))
    bytes += data.length
    files.push({ path: f.path, data })
  }
  return {
    zip: zipFiles(files),
    files: files.length,
    bytes,
    symlinks: site.symlinks,
    secretLike: site.secretLike,
    paths: files.map((f) => f.path),
    buildOutput: site.buildOutput,
    unreferenced: unreferencedFiles(files),
  }
}

/** Whether a path names a .zip file. */
export function isZipPath(p: string): boolean {
  return p.toLowerCase().endsWith('.zip')
}
