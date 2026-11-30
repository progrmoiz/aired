// "Start from a template" on #pages: the starter pages (@aired/core
// templates.ts, copied to apps/web/template-files/ by scripts/sync-templates.mjs)
// as small live previews. "Use this" opens the publish box with the
// template's HTML filled in (PublishZone listens for TEMPLATE_EVENT), where
// it can be edited before publishing. Each card also gives the prompt for
// an AI app and the CLI command.
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { LayoutTemplateIcon, SparklesIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { copyText } from '@/lib/api'
import { cn } from '@/lib/utils'

export const TEMPLATE_EVENT = 'aired:use-template'
export type TemplateEventDetail = { html: string; name: string }

type Starter = { name: string; title: string; description: string; category: string; deck: boolean; format: 'html' | 'markdown'; filename: string; preview: string }

let cache: Promise<Starter[]> | null = null
function loadStarters(): Promise<Starter[]> {
  cache ??= fetch('/template-files/index.json')
    .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<{ templates: Starter[] }> })
    .then((d) => d.templates.filter((t) => t.format === 'html'))
    .catch((err) => { cache = null; throw err })
  return cache
}

/** A live, scaled-down look at a template: scripts off, nothing clickable. Designed at 1280 wide (a slide is 1280×720), scaled to the card. */
function Preview({ t, className }: { t: Starter; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.2)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const fit = () => setScale(el.clientWidth / 1280)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <div ref={box} className={cn('relative aspect-[16/10] overflow-hidden rounded-lg border border-hairline bg-white', className)} aria-hidden="true">
      <iframe
        src={t.preview}
        title=""
        tabIndex={-1}
        loading="lazy"
        sandbox=""
        className="pointer-events-none absolute top-0 left-0 h-[800px] w-[1280px] origin-top-left border-0"
        style={{ transform: `scale(${scale})` }}
      />
    </div>
  )
}

export function TemplateGallery() {
  const [starters, setStarters] = useState<Starter[] | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  useEffect(() => { loadStarters().then(setStarters).catch(() => setStarters([])) }, [])
  // aired.sh/templates links here with ?template=<name>: open that one in the publish box, once.
  const asked = useRef(false)
  useEffect(() => {
    if (starters === null || asked.current) return
    const url = new URL(window.location.href)
    const name = url.searchParams.get('template')
    if (name === null) return
    asked.current = true
    url.searchParams.delete('template')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
    const t = starters.find((s) => s.name === name)
    if (t) setTimeout(() => void use(t), 300)
    else toast.error('That template wasn’t found. Pick one below.')
  }, [starters]) // eslint-disable-line react-hooks/exhaustive-deps
  if (starters !== null && starters.length === 0) return null

  async function use(t: Starter) {
    setBusy(t.name)
    try {
      const res = await fetch(t.preview)
      if (!res.ok) throw new Error(String(res.status))
      const html = await res.text()
      setOpen(false)
      window.dispatchEvent(new CustomEvent<TemplateEventDetail>(TEMPLATE_EVENT, { detail: { html, name: t.filename } }))
    } catch {
      toast.error('Could not load that template. Try again.')
    } finally {
      setBusy(null)
    }
  }

  const prompt = (t: Starter) => `Use the aired get_template tool with name "${t.name}", fill it in with my real details (ask me for anything you don't know), then publish it with publish_html.`

  const card = (t: Starter, big: boolean) => (
    <li key={t.name} className={cn('grid min-w-0 content-start gap-2', !big && 'w-56 shrink-0 snap-start')}>
      <button type="button" onClick={() => use(t)} disabled={busy !== null} className="group grid gap-2 rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50" aria-label={`Use the ${t.title} template`}>
        <Preview t={t} className="transition-colors group-hover:border-hairline-strong" />
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium">{t.title}</span>
          <span className={cn('block text-xs text-subtle', big ? 'line-clamp-2' : 'truncate')}>{t.description}</span>
        </span>
      </button>
      {big && (
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" onClick={() => use(t)} disabled={busy !== null} aria-busy={busy === t.name || undefined}>Use this</Button>
          <Button size="sm" variant="outline" onClick={() => { void copyText(prompt(t)); toast.success('Prompt copied. Paste it into your AI app.') }}><SparklesIcon />Copy AI prompt</Button>
          <Button size="sm" variant="ghost" onClick={() => { void copyText(`npx aired new ${t.name}`); toast.success('Command copied') }} className="font-mono text-xs">aired new {t.name}</Button>
        </div>
      )}
    </li>
  )

  return (
    <section aria-labelledby="templates-title" className="grid min-w-0 gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="templates-title" className="flex items-center gap-2 text-sm font-medium"><LayoutTemplateIcon className="size-4 text-muted-foreground" />Start from a template</h2>
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>See all{starters ? ` ${starters.length}` : ''}</Button>
      </div>
      <ul className="-mx-6 flex snap-x gap-3 overflow-x-auto px-6 pb-1 sm:mx-0 sm:px-0 [scrollbar-width:thin]">
        {starters === null
          ? Array.from({ length: 4 }, (_, i) => <li key={i} className="aspect-[16/10] w-56 shrink-0 animate-pulse rounded-lg bg-tint" />)
          : starters.map((t) => card(t, false))}
      </ul>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] gap-5 overflow-y-auto rounded-2xl p-6 shadow-pop sm:max-w-[920px]">
          <DialogHeader>
            <DialogTitle className="text-lg font-medium tracking-tight">Start from a template</DialogTitle>
            <DialogDescription>Each one is a single page that works on phones and in dark mode, and takes your design system’s colours and fonts. Use it here, or ask your AI app to fill it in.</DialogDescription>
          </DialogHeader>
          <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {(starters ?? []).map((t) => card(t, true))}
          </ul>
        </DialogContent>
      </Dialog>
    </section>
  )
}
