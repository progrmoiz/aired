// "Watch how (1 min)": a quiet link beside a setting that opens its demo
// episode in a pop-up. Nothing loads from YouTube until it's opened, and an
// episode that isn't public yet renders nothing (lib/videos.ts).
import { useRef, useState, type ReactNode } from 'react'
import { ExternalLinkIcon, PlayIcon } from 'lucide-react'
import { CopyButton } from '@/components/common'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { clock, embedUrl, liveEpisode, watchUrl } from '@/lib/videos'
import { cn } from '@/lib/utils'

export function WatchHow({ ep, prefix, className }: {
  ep: number
  /** Shown before the link, only when there is one (a separator, say). */
  prefix?: ReactNode
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const popup = useRef<HTMLDivElement>(null)
  const e = liveEpisode(ep)
  if (!e) return null
  const guide = e.guides[0]
  return (
    <>
      {prefix}
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        className={cn('inline-flex items-center gap-1 text-foreground underline-offset-4 hover:underline', className)}
      >
        <PlayIcon className="size-3 fill-current" aria-hidden="true" />Watch how (1 min)
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          ref={popup}
          // Focus the close button, not the player: Esc pressed inside YouTube's frame never reaches the dialog.
          initialFocus={() => popup.current?.querySelector<HTMLElement>('[data-slot="dialog-close"]') ?? true}
          className="gap-0 overflow-hidden p-0 sm:max-w-3xl"
        >
          <DialogHeader className="py-3.5 pr-12 pl-4">
            <DialogTitle className="leading-snug">{e.title}</DialogTitle>
            <DialogDescription className="sr-only">A {clock(e.seconds)} demo video from aired.</DialogDescription>
          </DialogHeader>
          <div className="relative aspect-video bg-black">
            <img src={`/img/demos/ep${e.ep}-960.webp`} alt="" className="absolute inset-0 size-full object-cover" />
            {open && (
              <iframe
                src={embedUrl(e)}
                title={e.title}
                className="absolute inset-0 size-full border-0"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
                // YouTube's player won't start without a referrer.
                referrerPolicy="strict-origin-when-cross-origin"
              />
            )}
          </div>
          <div className="grid gap-2.5 p-4">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-lg border border-border bg-background py-2.5 pr-2.5 pl-3.5">
              <span className="basis-full text-xs font-medium text-subtle">{e.tryIn ? `Try it in ${e.tryIn}` : 'Try it'}</span>
              <q className="min-w-0 flex-1 text-[15px] text-foreground">{e.try}</q>
              {e.copy && <CopyButton text={e.try} ariaLabel="Copy the prompt" className="ml-auto" />}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-[13px] text-subtle">
              {guide ? <a href={`/${guide}`} target="_blank" rel="noopener" className="hover:text-foreground">Read the guide →</a> : <span />}
              <a href={watchUrl(e)} target="_blank" rel="noopener" className="inline-flex items-center gap-1.5 hover:text-foreground">
                Watch on YouTube<ExternalLinkIcon className="size-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
