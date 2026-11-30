// The Thumbnail part of #page/<page id> (#page/<id>/thumbnail): the image
// the dashboard tile and link previews show. Automatic (a screenshot of the
// top), your own image (PNG, JPEG or WebP), or the page at a moment: a deck's
// slide, or a scroll position. Pages with a PIN, a list of people or a view
// limit keep a title card in link previews; the card says so.
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ImageIcon, RotateCcwIcon, UploadIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { forgetTile } from '@/components/page-thumb'
import { getJson, readJson } from '@/lib/api'

type Thumb = {
  thumbnail: { kind: 'auto' | 'upload' | 'moment'; type?: string; slide?: number; scroll?: number }
  preview: { public: boolean; og_image: string; note?: string }
  drawn?: string | false
  note?: string
}

const MAX = 3 * 1024 * 1024
const TYPES = ['image/png', 'image/jpeg', 'image/webp']

async function call(method: string, path: string, body?: BodyInit, type?: string): Promise<Response> {
  const headers: Record<string, string> = { 'X-Aired-Request': '1' }
  if (type) headers['Content-Type'] = type
  return fetch(path, { method, headers, body, credentials: 'same-origin' })
}

export function ThumbnailCard({ pageId, deck, onChanged }: { pageId: string; deck: boolean; onChanged: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [thumb, setThumb] = useState<Thumb | null>(null)
  const [busy, setBusy] = useState(false)
  const [moment, setMoment] = useState(deck ? '1' : '0')
  const path = `/api/pages/${encodeURIComponent(pageId)}/thumbnail`

  const show = useCallback((t: Thumb) => {
    setThumb(t)
    // The field starts at the saved moment.
    if (t.thumbnail.kind === 'moment') setMoment(String(deck ? t.thumbnail.slide ?? 1 : t.thumbnail.scroll ?? 0))
  }, [deck])
  const load = useCallback(() => { getJson<Thumb>(path).then(show).catch(() => setThumb(null)) }, [path, show])
  useEffect(load, [load])

  const after = async (res: Response, success: string) => {
    const data = await readJson(res)
    if (!res.ok) { toast.error(String(data.error ?? `Could not change the thumbnail (error ${res.status}).`)); return }
    show(data as unknown as Thumb)
    forgetTile(pageId)
    onChanged()
    const note = typeof data.note === 'string' ? data.note : undefined
    toast.success(success, note ? { description: note } : undefined)
  }

  async function upload(f: File | undefined) {
    if (!f) return
    if (!TYPES.includes(f.type)) { toast.error('Choose a PNG, JPEG or WebP image.'); return }
    if (f.size > MAX) { toast.error('That image is over 3 MB. Export a smaller JPEG or WebP.'); return }
    setBusy(true)
    try { await after(await call('PUT', path, f, f.type), 'Thumbnail updated') } catch { toast.error('Could not upload. Check your connection and try again.') } finally { setBusy(false); if (input.current) input.current.value = '' }
  }

  async function shoot() {
    const n = Number(moment)
    if (!Number.isInteger(n) || n < (deck ? 1 : 0)) { toast.error(deck ? 'Type a slide number, like 3.' : 'Type how far down, in pixels, like 800.'); return }
    setBusy(true)
    try { await after(await call('POST', path, JSON.stringify(deck ? { slide: n } : { scroll: n }), 'application/json'), deck ? `Thumbnail set to slide ${n}` : 'Thumbnail set') } catch { toast.error('Could not reach aired. Try again.') } finally { setBusy(false) }
  }

  async function reset() {
    setBusy(true)
    try { await after(await call('DELETE', path), 'Back to the automatic thumbnail') } catch { toast.error('Could not reach aired. Try again.') } finally { setBusy(false) }
  }

  const t = thumb?.thumbnail
  const now = !t ? '' : t.kind === 'upload' ? 'Your image' : t.kind === 'moment' ? (t.slide !== undefined ? `Slide ${t.slide}` : `${t.scroll ?? 0}px down the page`) : 'Automatic: the top of the page'

  return (
    <Card id="section-thumbnail" className="scroll-mt-24 gap-0 py-0">
      <div className="px-5 py-4">
        <p className="flex items-center gap-2 text-sm font-medium"><ImageIcon className="size-4 text-muted-foreground" />Thumbnail</p>
        <p className="text-xs text-subtle">What your dashboard and link previews show{now ? <>: <span className="text-foreground">{now}</span></> : ''}.</p>
        {thumb && !thumb.preview.public && <p className="mt-2 text-xs text-muted-foreground">{thumb.preview.note}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => void upload(e.target.files?.[0])} aria-label="Choose an image" />
          <Button size="sm" variant="outline" disabled={busy} onClick={() => input.current?.click()}><UploadIcon />Upload image</Button>
          {t && t.kind !== 'auto' && <Button size="sm" variant="ghost" disabled={busy} onClick={reset}><RotateCcwIcon />Automatic</Button>}
        </div>
        <p className="mt-1.5 text-[11px] text-subtle">PNG, JPEG or WebP up to 3 MB; 1200×630 fits link previews best. Location and camera details are removed.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3">
        <label htmlFor="thumb-moment" className="text-sm">{deck ? 'Use slide' : 'Use the page'}</label>
        <Input id="thumb-moment" inputMode="numeric" className="h-8 w-20 text-sm" value={moment} onChange={(e) => setMoment(e.target.value.replace(/[^0-9]/g, ''))} />
        {!deck && <span className="text-sm text-muted-foreground">px down</span>}
        <Button size="sm" variant="outline" disabled={busy} onClick={shoot}>{busy ? 'Working…' : 'Use this'}</Button>
      </div>
    </Card>
  )
}
