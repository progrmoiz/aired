// The files of a multi-file site (#page/<page id>): every file the link
// serves, with its size, from GET /api/pages/:id/files. A drop of a folder
// or .zip here replaces them all at once (PUT /api/pages/:id/site), kept
// in History like any update. Shows nothing for a single-file page.
import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { toast } from 'sonner'
import { FileIcon, FolderIcon, FolderUpIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { getJson, readJson } from '@/lib/api'
import { sizeWords } from '@/lib/format'
import { cn } from '@/lib/utils'
import { forgetPreview } from '@/components/live-preview'
import { forgetTile } from '@/components/page-thumb'
import { sendSite, siteError, siteFromDrop, siteFromFolderInput, type SiteUpload } from '@/lib/site-upload'

type Listing = { site: boolean; files: Array<{ path: string; size: number; type: string }>; bytes: number }

/** How many files show before "Show all". */
const SHOWN = 12

export function SiteFilesCard({ pageId, onReplaced }: { pageId: string; onReplaced: () => void }) {
  const [listing, setListing] = useState<Listing | null>(null)
  const [all, setAll] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const folder = useRef<HTMLInputElement>(null)
  const load = useCallback(() => {
    getJson<Listing>(`/api/pages/${encodeURIComponent(pageId)}/files`).then(setListing).catch(() => setListing(null))
  }, [pageId])
  useEffect(load, [load])

  const replace = async (get: () => Promise<SiteUpload | { file: File } | null>) => {
    let site: SiteUpload | { file: File } | null
    try {
      site = await get()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read that folder.')
      return
    }
    if (site === null) return
    if ('file' in site) { toast.error('Drop a folder or a .zip to replace the site’s files.'); return }
    setBusy(true)
    try {
      const res = await sendSite(site, { message: `Replaced with ${site.name}`.slice(0, 200) }, pageId)
      const data = await readJson(res)
      if (!res.ok) { toast.error(siteError(data, res.status).message); return }
      forgetPreview(pageId); forgetTile(pageId)
      load()
      onReplaced()
      const version = typeof data.version === 'number' ? data.version : null
      toast.success('Site updated. Same link, new files.', { description: version !== null ? `Version ${version}. The earlier index.html is in History.` : undefined })
    } catch {
      toast.error('Could not reach aired. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  if (listing === null || !listing.site) return null
  const files = all ? listing.files : listing.files.slice(0, SHOWN)
  const drop = {
    onDragOver: (e: DragEvent) => { e.preventDefault(); setDragging(true) },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) },
    onDrop: (e: DragEvent) => { e.preventDefault(); setDragging(false); const dt = e.dataTransfer; void replace(() => siteFromDrop(dt)) },
  }

  return (
    <Card className={cn('gap-0 py-0 transition-colors', dragging && 'ring-2 ring-mark')} id="section-files" {...drop}>
      <div className="flex items-start gap-3 px-5 pt-4 pb-3">
        <FolderIcon className="mt-0.5 size-4 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Site files</p>
          <p className="mt-0.5 text-xs text-subtle">{listing.files.length} file{listing.files.length === 1 ? '' : 's'}, {sizeWords(listing.bytes)}. Drop a folder or .zip here to replace them all.</p>
        </div>
      </div>
      <ul className="max-h-80 overflow-auto border-t border-hairline px-2 py-1.5 text-[13px]">
        {files.map((f) => (
          <li key={f.path}>
            <a href={`/p/${encodeURIComponent(pageId)}/${f.path.split('/').map(encodeURIComponent).join('/')}`} target="_blank" rel="noopener noreferrer"
              className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-tint">
              <FileIcon className="size-3.5 shrink-0 text-subtle" />
              <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
              <span className="shrink-0 tabular-nums text-subtle">{sizeWords(f.size)}</span>
            </a>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-5 py-3">
        {listing.files.length > SHOWN && <Button variant="ghost" size="sm" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${listing.files.length}`}</Button>}
        <Button variant="outline" size="sm" className="ml-auto" disabled={busy} aria-busy={busy || undefined} onClick={() => folder.current?.click()}><FolderUpIcon />{busy ? 'Uploading…' : 'Replace with a folder'}</Button>
        <input ref={folder} type="file" className="sr-only" tabIndex={-1} aria-hidden="true"
          {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
          onChange={(e) => { const list = e.target.files; if (list) void replace(() => siteFromFolderInput(list)); e.target.value = '' }} />
      </div>
    </Card>
  )
}
