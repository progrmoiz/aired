import { lstat, readdir, readFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { deflateRawSync } from 'node:zlib'

/**
 * A folder as a multi-file site: every file under it, zipped in memory for
 * POST /api/sites. Left out: dotfiles and dot-folders (.git, .env,
 * .DS_Store), node_modules, symlinks, and whatever the folder's .gitignore
 * files ignore. The server checks the rest (types, sizes, index.html), but
 * the folder needs an index.html at its top to be a site at all.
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

/** Every file of a folder that would go into its site, in a stable order. */
export async function collectSite(root: string): Promise<SiteFolder> {
  const files: SiteFile[] = []
  const symlinks: string[] = []
  let seen = 0
  const walk = async (dir: string, rules: Rule[]): Promise<void> => {
    const base = relative(root, dir).split(sep).join('/')
    const here = [...rules, ...readRules(dir, base)]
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
        if (ignoredBy(here, rel, true)) continue
        await walk(abs, here)
      } else if (st.isFile()) {
        if (ignoredBy(here, rel, false)) continue
        files.push({ path: rel, abs, size: st.size })
      }
    }
  }
  await walk(root, [])
  return { files, symlinks }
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
}

/** A folder zipped as a site. Throws when it has no index.html at its top. */
export async function zipFolder(dir: string): Promise<ZippedSite> {
  const site = await collectSite(dir)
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
  return { zip: zipFiles(files), files: files.length, bytes, symlinks: site.symlinks }
}

/** Whether a path names a .zip file. */
export function isZipPath(p: string): boolean {
  return p.toLowerCase().endsWith('.zip')
}
