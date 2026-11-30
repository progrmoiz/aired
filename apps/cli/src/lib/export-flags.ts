import { basename, extname } from 'node:path'
import type { PageExport } from '../core/types.js'

/** `aired export`'s flags as the API body, and its one-line summary (commands/export.ts). No runtime imports beyond node:path, so tests load it directly. */

export const EXPORT_FORMATS = ['png', 'pptx', 'pdf', 'md', 'html'] as const
export type ExportFormatFlag = (typeof EXPORT_FORMATS)[number]

export interface ExportFlags {
  format?: string
  out?: string
  slide?: string
  full?: boolean
  mobile?: boolean
  scale?: string
  editable?: boolean
  notes?: boolean
  paper?: string
  force?: boolean
}

/** The format a file name asks for: deck.pptx → pptx, slides.zip → png of all slides. */
export function formatFromFile(file: string | undefined): { format: ExportFormatFlag; allSlides: boolean } | null {
  if (file === undefined || file === '-') return null
  const ext = extname(file).toLowerCase()
  if (ext === '.zip') return { format: 'png', allSlides: true }
  if (ext === '.markdown') return { format: 'md', allSlides: false }
  if (ext === '.htm') return { format: 'html', allSlides: false }
  const f = ext.slice(1)
  return (EXPORT_FORMATS as readonly string[]).includes(f) ? { format: f as ExportFormatFlag, allSlides: false } : null
}

/**
 * The flags as the API's body (POST /api/pages/:id/export), or what's
 * wrong with them. Flags that don't fit the format are refused, so a
 * mistake isn't silently ignored.
 */
export function exportBody(flags: ExportFlags): { body: Record<string, unknown> } | { error: string } {
  const fromFile = formatFromFile(flags.out)
  const raw = flags.format?.toLowerCase() ?? fromFile?.format
  if (raw === undefined) return { error: `Pick a format with --format (${EXPORT_FORMATS.join(', ')}), or name the file: -o deck.pptx.` }
  const format = raw === 'markdown' ? 'md' : raw === 'zip' ? 'png' : raw
  if (!(EXPORT_FORMATS as readonly string[]).includes(format)) return { error: `Unknown format '${flags.format}'. Use ${EXPORT_FORMATS.join(', ')}.` }
  const body: Record<string, unknown> = { format }
  const only = (ok: boolean, flag: string, where: string) => (ok ? null : `${flag} is for ${where}.`)
  const problems = [
    flags.slide !== undefined ? only(format === 'png', '--slide', '--format png (decks)') : null,
    flags.full ? only(format === 'png', '--full', '--format png') : null,
    flags.mobile ? only(format === 'png', '--mobile', '--format png') : null,
    flags.scale !== undefined ? only(format === 'png' || format === 'pptx', '--scale', 'png and pptx') : null,
    flags.editable ? only(format === 'pptx', '--editable', '--format pptx') : null,
    flags.notes ? only(format === 'pptx' || format === 'pdf', '--notes', 'pptx and pdf (decks)') : null,
    flags.paper !== undefined ? only(format === 'pdf', '--paper', '--format pdf') : null,
  ].filter((p): p is string => p !== null)
  if (problems.length > 0) return { error: problems[0]! }

  if (flags.slide !== undefined) {
    const s = flags.slide.toLowerCase()
    if (s === 'all') body['slide'] = 'all'
    else if (/^\d{1,3}$/.test(s) && Number(s) >= 1) body['slide'] = Number(s)
    else return { error: `Invalid --slide '${flags.slide}'. Use a slide number or all.` }
  } else if (format === 'png' && (raw === 'zip' || fromFile?.allSlides)) {
    body['slide'] = 'all'
  }
  if (flags.full) body['full'] = true
  if (flags.mobile) body['width'] = 'mobile'
  if (flags.scale !== undefined) {
    const n = flags.scale.replace(/x$/i, '')
    if (n !== '1' && n !== '2') return { error: `Invalid --scale '${flags.scale}'. Use 1 or 2.` }
    body['scale'] = Number(n)
  }
  if (flags.editable) body['mode'] = 'editable'
  if (flags.notes) body['notes'] = true
  if (flags.paper !== undefined) {
    const p = flags.paper.toLowerCase()
    if (p !== 'a4' && p !== 'letter') return { error: `Invalid --paper '${flags.paper}'. Use a4 or letter.` }
    body['paper'] = p
  }
  return { body }
}

/** What the file is, in one line. */
export function exportSummary(r: PageExport): string {
  const kb = `${Math.max(1, Math.round(r.bytes / 1024)).toLocaleString('en-US')} KB`
  const n = (k: number, word: string) => `${k} ${word}${k === 1 ? '' : 's'}`
  switch (r.format) {
    case 'png':
      return [r.slide !== undefined ? `slide ${r.slide} of ${r.slides}` : null, r.pixel_width ? `${r.pixel_width}×${r.pixel_height} px` : null, kb].filter(Boolean).join(', ')
    case 'zip':
      return `${n(r.slides ?? 0, 'slide')} as PNGs, ${kb}`
    case 'pptx':
      return r.mode === 'editable'
        ? `${n(r.slides ?? 0, 'slide')}, ${r.editable_slides ?? 0} as editable text${r.notes ? ', with speaker notes' : ''}, ${kb}`
        : `${n(r.slides ?? 0, 'slide')} as pictures${r.notes ? ', with speaker notes' : ''}, ${kb}`
    case 'pdf':
      return `${n(r.pages ?? 0, 'page')}${r.kind === 'deck' ? ', one slide per page' : `, ${r.paper === 'letter' ? 'Letter' : 'A4'}`}, ${kb}`
    default:
      return kb
  }
}


/** A file name the server suggests, if it's safe to write here as is: a plain name, no folders, no dot first. */
export function safeServerFilename(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0 || name.length > 150) return null
  if (basename(name) !== name || name.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null
  return name
}

/**
 * Where a download goes: the -o the user gave (theirs to overwrite, as
 * before), or the server's suggested name, which must be safe and must not
 * replace a file already there unless --force says so.
 */
export function downloadTarget(
  out: string | undefined,
  serverName: unknown,
  force: boolean,
  exists: (file: string) => boolean,
): { file: string } | { error: string } {
  if (out !== undefined) return { file: out }
  const file = safeServerFilename(serverName)
  if (file === null) return { error: `The server suggested an unsafe file name (${JSON.stringify(String(serverName)).slice(0, 80)}). Pass -o <file> to choose one.` }
  if (exists(file) && !force) return { error: `${file} already exists. Pass --force to overwrite it, or -o <file> to save somewhere else.` }
  return { file }
}
