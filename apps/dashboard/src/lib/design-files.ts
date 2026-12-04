// A design system's file store (routes/design-files.ts on the Worker): assets
// in groups, uploaded fonts, the cover and extra brand-book sections. The
// shapes the API sends, the calls, and one hook the editor shares between tabs.

import { workspaceHeader } from '@/lib/api'
import { useCallback, useEffect, useState } from 'react'
import { dsCall, dsPath, toResult, type CallResult, type FontList } from '@/lib/design-systems'

export type Tile = 'l' | 'm' | 's' | 'xs'
export const TILES: Array<{ value: Tile; label: string }> = [
  { value: 'l', label: 'L' }, { value: 'm', label: 'M' }, { value: 's', label: 'S' }, { value: 'xs', label: 'XS' },
]

export type StoredFile = {
  path: string
  kind: 'asset' | 'font' | 'cover' | 'section'
  group: string | null
  size: number
  type: string
  sha256: string
  url: string
  font?: { family: string | null; weight: string; style: 'normal' | 'italic'; url: string }
  title?: string
  width?: number
  height?: number
  updated_at: string
}

export type AssetGroupOut = { name: string; tile: Tile; readme: string | null; count: number }

export type FilesResponse = {
  files: StoredFile[]
  asset_groups: AssetGroupOut[]
  fonts: Array<{ path: string; family: string | null; weight: string; style: string; url: string }>
  font_faces: string
  cover: StoredFile | null
  generated: Array<{ path: string; type: string; size: number | null; url: string; note: string }>
  usage: { files: number; bytes: number; sections: number }
  limits: { files: number; total_bytes: number; file_bytes: number; svg_bytes: number; font_bytes: number; sections: number; section_bytes: number; groups: number }
}

/** A path as a URL path: each part encoded on its own (spaces too, slashes kept). */
export const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/')

export const filePath = (slug: string, path: string) => dsPath(slug, '/files/' + encodePath(path))

/** Upload one file as the raw body. `query`: group, kind, family, weight, style, rights. */
export async function uploadFile(slug: string, path: string, file: Blob, query: Record<string, string> = {}): Promise<CallResult<StoredFile>> {
  const q = new URLSearchParams(query).toString()
  try {
    const res = await fetch(filePath(slug, path) + (q ? '?' + q : ''), {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'X-Aired-Request': '1', 'Content-Type': 'application/octet-stream', ...workspaceHeader() },
      body: file,
    })
    return await toResult<StoredFile>(res)
  } catch {
    return { ok: false, status: 0, message: 'Could not upload the file. Check your connection and try again.', field: null, upgradeUrl: null }
  }
}

export const deleteFile = (slug: string, path: string) => dsCall<{ ok: boolean }>('DELETE', filePath(slug, path))
export const changeFile = (slug: string, path: string, body: Record<string, unknown>) => dsCall<StoredFile>('PATCH', filePath(slug, path), body)
export const saveGroups = (slug: string, groups: Array<{ name: string; tile: Tile; readme: string | null; from?: string }>) =>
  dsCall<{ asset_groups: AssetGroupOut[] }>('PATCH', dsPath(slug, '/asset-groups'), { groups })
export const orderSections = (slug: string, order: string[]) => dsCall<{ sections: StoredFile[] }>('PATCH', dsPath(slug, '/sections'), { order })

/** The file names a group can take: what the server accepts (letters, digits, spaces, dots, dashes, underscores). */
export function cleanName(name: string): string {
  const dot = name.lastIndexOf('.')
  const base = (dot > 0 ? name.slice(0, dot) : name).normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9._ -]+/g, '-').replace(/^[^A-Za-z0-9_]+/, '').replace(/[ .]+$/, '').slice(0, 90)
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '') : ''
  return (base || 'file') + (ext ? '.' + (ext === 'jpeg' ? 'jpg' : ext) : '')
}

/** A group name as typed: the server's charset, up to 40. */
export const cleanGroup = (s: string) => s.replace(/[^A-Za-z0-9_ -]+/g, '').replace(/^[^A-Za-z0-9]+/, '').replace(/\s+/g, ' ').slice(0, 40)

/** A section's file name from its title ("Logo use" → sections/logo-use.md). */
export function sectionPath(title: string, taken: string[]): string {
  const base = title.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'section'
  const safe = ['readme', 'tokens', 'manifest', 'design-system', 'index', 'cover', 'claude', 'agents', 'skill', 'license'].includes(base) ? `${base}-notes` : base
  let p = `sections/${safe}.md`
  for (let n = 2; taken.includes(p) && n < 100; n++) p = `sections/${safe}-${n}.md`
  return p
}

export function sizeText(n: number | null): string {
  if (n === null) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.ceil(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** A guess at a font's family, weight and style from its file name, to fill the form (the server reads the font itself too). */
export function guessFont(fileName: string): { family: string; weight: string; style: 'normal' | 'italic' } {
  const base = fileName.replace(/\.[A-Za-z0-9]+$/, '').replace(/\[[^\]]{0,40}\]/g, '-VF')
  const parts = base.split(/[-_]/).filter(Boolean)
  const family = (parts[0] ?? base).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^A-Za-z0-9 -]+/g, ' ').trim()
  const rest = parts.slice(1).join('').toLowerCase()
  const words: Array<[string, string]> = [['extralight', '200'], ['ultralight', '200'], ['semibold', '600'], ['demibold', '600'], ['extrabold', '800'], ['thin', '100'], ['light', '300'], ['medium', '500'], ['bold', '700'], ['black', '900'], ['heavy', '900']]
  const weight = rest.includes('vf') || rest.includes('variable') ? '100 900' : words.find(([w]) => rest.includes(w))?.[1] ?? '400'
  return { family, weight, style: rest.includes('italic') ? 'italic' : 'normal' }
}

/** The editor's copy of a system's files: loaded once per system, reloaded after each change. */
export function useSystemFiles(slug: string) {
  const [data, setData] = useState<FilesResponse | null>(null)
  const [error, setError] = useState('')
  const reload = useCallback(async () => {
    const r = await dsCall<FilesResponse>('GET', dsPath(slug, '/files'))
    if (!r.ok) { setError(r.message); return }
    setError('')
    setData(r.data)
  }, [slug])
  useEffect(() => { void reload() }, [reload])
  return { data, error, reload }
}

/** The font list with the system's uploaded families added (category "uploaded"), so the pickers offer them. */
export function withUploadedFonts(fonts: FontList | null, files: FilesResponse | null): FontList | null {
  if (fonts === null) return fonts
  const families = [...new Set((files?.fonts ?? []).map((f) => f.family).filter((f): f is string => typeof f === 'string' && f !== ''))]
  if (families.length === 0) return fonts
  const known = new Set(fonts.fonts.map((f) => f.name))
  return { ...fonts, fonts: [...families.filter((f) => !known.has(f)).map((name) => ({ name, category: 'uploaded' })), ...fonts.fonts] }
}

/** Load the uploaded fonts into the dashboard page, so samples and pickers draw in them. */
export function useFontFaces(css: string | undefined) {
  useEffect(() => {
    if (!css) return
    const style = document.createElement('style')
    style.dataset.dsFonts = ''
    // Built by the server from checked values: family names of letters, digits, spaces and dashes; same-site URLs.
    style.textContent = css
    document.head.appendChild(style)
    return () => style.remove()
  }, [css])
}
