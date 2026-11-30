// The downloads part of #share/<page id>: the page as a PDF (a deck's with
// its speaker notes too), a PNG, a deck as PowerPoint, and whether viewers
// get a Download menu on the page. Off by default: the owner decides who
// gets a file.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { FileDownIcon, ImageIcon, NotebookTextIcon, PresentationIcon } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { getJson, mutate, readJson } from '@/lib/api'
import { cn } from '@/lib/utils'

type Details = { allowPdf?: boolean; reads: number | null; kind?: string }

export function PdfCard({ pageId, isPro }: { pageId: string; isPro: boolean }) {
  const [details, setDetails] = useState<Details | null>(null)
  const [saving, setSaving] = useState(false)
  const load = useCallback(() => {
    getJson<Details>(`/api/pages/${encodeURIComponent(pageId)}/details`).then(setDetails).catch(() => setDetails(null))
  }, [pageId])
  useEffect(load, [load])

  const base = `/p/${encodeURIComponent(pageId)}/pdf`
  const limited = details !== null && details.reads !== null
  const on = details?.allowPdf === true && !limited

  async function toggle(next: boolean) {
    setSaving(true)
    try {
      const res = await mutate('PATCH', `/api/pages/${encodeURIComponent(pageId)}`, { allow_pdf: next })
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not save. Try again.'))
        return
      }
      setDetails((d) => (d ? { ...d, allowPdf: next } : d))
      toast.success(next ? 'Viewers can download it' : 'Download menu removed')
    } catch {
      toast.error('Could not save. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="gap-0 py-0">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <div className="min-w-0">
          <p className="text-sm font-medium">Downloads</p>
          <p className="text-xs text-subtle">
            {details?.kind === 'deck' ? 'PDF with one slide per page, PowerPoint, or the slides as images. Speaker notes only in your copy, if you ask for them.' : 'PDF on A4 or Letter with page numbers, or an image of the page.'}
            {!isPro && <> Free files have a small “Made with aired” mark. <a href="#billing" className="text-foreground underline-offset-4 hover:underline">Pro removes it</a>.</>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={base} className={buttonVariants({ variant: 'outline' })}><FileDownIcon /> Download PDF</a>
          {details?.kind === 'deck' && <a href={`${base}?notes=1`} className={buttonVariants({ variant: 'outline' })}><NotebookTextIcon /> With speaker notes</a>}
          {details?.kind === 'deck' && <a href={`/p/${encodeURIComponent(pageId)}/pptx`} className={buttonVariants({ variant: 'outline' })}><PresentationIcon /> PowerPoint</a>}
          <a href={`/p/${encodeURIComponent(pageId)}/png${details?.kind === 'deck' ? '?slide=all' : '?full=1&scale=1'}`} className={buttonVariants({ variant: 'outline' })}><ImageIcon /> {details?.kind === 'deck' ? 'Slides as PNG' : 'PNG'}</a>
        </div>
      </div>
      <label className={cn('flex items-start gap-3 border-t border-border px-5 py-3', limited ? 'opacity-60' : 'cursor-pointer')}>
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-foreground"
          checked={on}
          disabled={details === null || limited || saving}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span className="min-w-0">
          <span className="block text-sm">Let viewers download it</span>
          <span className="block text-xs text-subtle">
            {limited
              ? 'Not on a page with a view limit: a file would outlive it.'
              : 'Adds a Download menu to the page: PDF, PNG, PowerPoint for decks, and the Markdown or HTML. Only people who can open the page can download, and never your speaker notes.'}
          </span>
        </span>
      </label>
    </Card>
  )
}
