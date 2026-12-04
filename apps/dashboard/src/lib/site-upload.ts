// Multi-file sites from the dashboard: a dropped folder (or one chosen with
// the folder picker) or a .zip, sent to POST /api/sites or
// PUT /api/pages/:id/site. A folder is zipped here in the browser, leaving
// out hidden files and node_modules; the server checks everything else
// (types, sizes, index.html) and says what it left out.
import { workspaceHeader } from '@/lib/api'

export type SiteUpload = {
  /** The folder's or zip's name, for the dialog. */
  name: string
  /** Files in it (0 for a zip, which is counted on the server). */
  files: number
  bytes: number
  zip: Blob
}

type Picked = { path: string; file: File }

/**
 * Names that never go into a site from a folder: keys and certificates,
 * credentials, project config and lockfiles, database dumps and source maps
 * (the same list as the CLI's, apps/cli/src/core/site-zip.ts).
 */
export function secretLike(path: string): boolean {
  const name = (path.split('/').pop() ?? '').toLowerCase()
  if (name.endsWith('.map')) return true
  if (/^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.(json|lock)|gemfile(\.lock)?|cargo\.lock|poetry\.lock|pipfile(\.lock)?)$/.test(name)) return true
  if (/\.(pem|key|p12|pfx|crt|cer|der|jks|keystore|kdbx|sql|sqlite|sqlite3|db|dump|bak)$/.test(name)) return true
  if (/^(id_rsa|id_dsa|id_ecdsa|id_ed25519)/.test(name)) return true
  if (/secret|credential|password|passwd|private[-_]?key/.test(name)) return true
  if (/^service[-_]?account.*\.json$/.test(name)) return true
  return false
}

const skipped = (path: string) => path.split('/').some((p) => p.startsWith('.') || p === 'node_modules' || p === '__MACOSX') || secretLike(path)

export const isZipFile = (f: File) => /\.zip$/i.test(f.name) || f.type === 'application/zip' || f.type === 'application/x-zip-compressed'

/** Every file under a dropped folder entry, with paths relative to it. */
async function walk(entry: FileSystemEntry, prefix: string, out: Picked[], budget: { n: number }): Promise<void> {
  if (budget.n <= 0) throw new Error('That folder has too many files. Drop just the site (often dist/ or build/).')
  if (entry.isFile) {
    budget.n--
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
    out.push({ path: prefix + entry.name, file })
    return
  }
  if (!entry.isDirectory) return
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  // readEntries hands them over in batches until it returns none.
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
    if (batch.length === 0) break
    for (const child of batch) {
      // .gitignore files are read (and applied in zipPicked); every other dotfile stays out.
      if (child.name === '.gitignore' && child.isFile) {
        const file = await new Promise<File>((resolve, reject) => (child as FileSystemFileEntry).file(resolve, reject))
        out.push({ path: `${prefix}${entry.name}/.gitignore`, file })
        continue
      }
      if (child.name.startsWith('.') || child.name === 'node_modules') continue
      await walk(child, `${prefix}${entry.name}/`, out, budget)
    }
  }
}

/** What was dropped: a folder, a .zip, or a single file (null when it's neither a folder nor a zip). */
export async function siteFromDrop(dt: DataTransfer): Promise<SiteUpload | { file: File } | null> {
  const item = dt.items?.[0]
  const entry = item && typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
  if (entry?.isDirectory) {
    const picked: Picked[] = []
    await walk(entry, '', picked, { n: 5000 })
    // Paths start with the folder's own name; the server takes a shared top folder off.
    return zipPicked(entry.name, picked)
  }
  const file = dt.files[0]
  if (!file) return null
  if (isZipFile(file)) return { name: file.name, files: 0, bytes: file.size, zip: file }
  return { file }
}

/** The files a folder picker (<input webkitdirectory>) gave. */
export async function siteFromFolderInput(list: FileList): Promise<SiteUpload | null> {
  const files = [...list]
  if (files.length === 0) return null
  const picked = files.map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file }))
  const name = picked[0]!.path.split('/')[0] ?? 'site'
  return zipPicked(name, picked)
}

type Rule = { re: RegExp; negate: boolean; dirOnly: boolean }

const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/** One .gitignore line as a rule for paths under `base` (the CLI's matcher, apps/cli/src/core/site-zip.ts). */
function gitignoreRule(line: string, base: string): Rule | null {
  let p = line.replace(/\r$/, '').replace(/\s+$/, '')
  if (p === '' || p.startsWith('#')) return null
  let negate = false
  if (p.startsWith('!')) { negate = true; p = p.slice(1) }
  let dirOnly = false
  if (p.endsWith('/')) { dirOnly = true; p = p.slice(0, -1) }
  if (p === '') return null
  const anchored = p.includes('/')
  if (p.startsWith('/')) p = p.slice(1)
  let re = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!
    if (c === '*' && p[i + 1] === '*' && (i === 0 || p[i - 1] === '/') && (p[i + 2] === '/' || i + 2 === p.length)) {
      if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } else { re += '.*'; i += 1 }
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += escapeRe(c)
  }
  const prefix = base === '' ? '' : escapeRe(base) + '/'
  return { re: new RegExp(anchored ? `^${prefix}${re}$` : `^${prefix}(?:.*/)?${re}$`), negate, dirOnly }
}

/** Whether git would ignore a path: each folder above it, then the file, against every rule (shallow files first). */
function gitIgnored(rules: Rule[], path: string): boolean {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join('/')
    const isDir = i < parts.length
    let ignored = false
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue
      if (r.re.test(sub)) ignored = !r.negate
    }
    if (ignored) return true
  }
  return false
}

async function zipPicked(name: string, picked: Picked[]): Promise<SiteUpload> {
  // The dropped folder's own .gitignore files, applied as git would.
  const ignores = picked.filter((p) => p.path.split('/').pop() === '.gitignore').sort((a, b) => a.path.split('/').length - b.path.split('/').length)
  const rules: Rule[] = []
  for (const g of ignores) {
    const base = g.path.split('/').slice(0, -1).join('/')
    for (const line of (await g.file.text()).split('\n')) {
      const r = gitignoreRule(line, base)
      if (r !== null) rules.push(r)
    }
  }
  const kept = picked.filter((p) => !skipped(p.path) && !(rules.length > 0 && gitIgnored(rules, p.path)))
  if (!kept.some((p) => p.path === 'index.html' || p.path.split('/').slice(1).join('/') === 'index.html')) {
    throw new Error(`There’s no index.html at the top of ${name}. A site needs one: it’s the page the link opens.`)
  }
  const files = await Promise.all(kept.map(async (p) => ({ path: p.path, data: new Uint8Array(await p.file.arrayBuffer()) })))
  const bytes = files.reduce((n, f) => n + f.data.length, 0)
  return { name, files: files.length, bytes, zip: new Blob([zipStored(files) as BlobPart], { type: 'application/zip' }) }
}

let CRC: Uint32Array | null = null
function crc32(b: Uint8Array): number {
  if (CRC === null) {
    CRC = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      CRC[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** A stored (uncompressed) zip with UTF-8 names: small to write, and the server counts what's in it either way. */
export function zipStored(files: Array<{ path: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.path)
    const crc = crc32(f.data)
    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, f.data.length, true)
    lv.setUint32(22, f.data.length, true)
    lv.setUint16(26, name.length, true)
    local.set(name, 30)
    const cd = new Uint8Array(46 + name.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, f.data.length, true)
    cv.setUint32(24, f.data.length, true)
    cv.setUint16(28, name.length, true)
    cv.setUint32(42, offset, true)
    cd.set(name, 46)
    parts.push(local, f.data)
    central.push(cd)
    offset += local.length + f.data.length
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

function optionsHeader(options: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(options))
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** POST /api/sites, or PUT /api/pages/:id/site with `id`. */
export function sendSite(site: SiteUpload, options: Record<string, unknown>, id?: string): Promise<Response> {
  return fetch(id === undefined ? '/api/sites' : `/api/pages/${encodeURIComponent(id)}/site`, {
    method: id === undefined ? 'POST' : 'PUT',
    credentials: 'same-origin',
    headers: { 'X-Aired-Request': '1', 'Content-Type': 'application/zip', 'X-Aired-Options': optionsHeader(options), ...workspaceHeader() },
    body: site.zip,
  })
}

/** A site upload's refusal in plain words. */
export function siteError(data: Record<string, unknown>, status: number): { message: string; needsPro: boolean } {
  const e = (typeof data.error === 'object' && data.error !== null ? data.error : data) as Record<string, unknown>
  const code = typeof e.code === 'string' ? e.code : typeof data.code === 'string' ? data.code : ''
  if (code === 'plan_limit') {
    return { message: data.limit === 'site_files' || e.limit === 'site_files' ? 'This site has more files than the Free plan allows (20). Pro takes up to 500.' : 'This site is bigger than the Free plan allows (5 MB). Pro takes up to 50 MB.', needsPro: true }
  }
  const message = typeof e.message === 'string' ? e.message : typeof data.error === 'string' ? data.error : `Could not publish (error ${status}).`
  return { message, needsPro: false }
}
