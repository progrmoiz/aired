import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'

/** Files `aired publish` sends as a PDF document (POST /api/documents). */
export const isPdfPath = (p: string): boolean => /\.pdf$/i.test(p)

/** Slide and document files aired can't take as they are: export them as PDF first. */
export const needsPdfExport = (p: string): boolean => /\.(pptx?|key|odp|docx?|pages)$/i.test(p)

/** The largest PDF any plan takes (Pro); the server checks the account's own limit. */
export const PDF_MAX_BYTES = 50 * 1024 * 1024

/** A local PDF: its bytes and file name, or a sentence saying why not. */
export async function readPdf(path: string): Promise<{ bytes: Uint8Array; name: string } | string> {
  let size: number
  try {
    const st = await stat(path)
    if (!st.isFile()) return `'${path}' isn't a file.`
    size = st.size
  } catch (err) {
    return `Cannot read file '${path}': ${(err as Error).message}`
  }
  if (size > PDF_MAX_BYTES) return `This PDF is ${Math.ceil(size / 1024 / 1024)} MB; documents can be up to 50 MB (Pro) or 10 MB (Free).`
  const bytes = new Uint8Array(await readFile(path))
  const head = Buffer.from(bytes.subarray(0, 1024)).toString('latin1')
  if (!head.includes('%PDF-')) return `'${path}' doesn't look like a PDF.`
  return { bytes, name: basename(path) }
}
