// The Gallery part of #page/<page id>: the owner's "Show in gallery" switch
// (PUT /api/pages/:id/gallery, routes/gallery.ts). Off by default. On lists
// the page at aired.sh/gallery and /trending, lets viewers give it a heart
// from its badge, and lets search engines index it. Pages with a PIN, a list
// of people or a view limit can't be listed; the card says why.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { HeartIcon } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { getJson, mutate, readJson } from '@/lib/api'

type Gallery = {
  on: boolean
  listed: boolean
  eligible: boolean
  refusals: Array<{ code: string; message: string }>
  shows_at: string | null
  networks_needed?: number
  hidden: boolean
  hearts: number
}

export function GalleryCard({ pageId }: { pageId: string }) {
  const [state, setState] = useState<Gallery | null>(null)
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const load = useCallback(() => {
    getJson<{ gallery: Gallery }>(`/api/pages/${encodeURIComponent(pageId)}/gallery`)
      .then((d) => { setState(d.gallery); setFailed(false) })
      .catch(() => setFailed(true))
  }, [pageId])
  useEffect(load, [load])

  async function toggle(next: boolean) {
    setSaving(true)
    try {
      const res = await mutate('PUT', `/api/pages/${encodeURIComponent(pageId)}/gallery`, { on: next })
      const data = await readJson(res)
      if (!res.ok) {
        const err = data.error as { message?: string } | string | undefined
        toast.error(typeof err === 'string' ? err : err?.message ?? 'Could not save. Try again.')
        load()
        return
      }
      setState((data as { gallery: Gallery }).gallery)
      toast.success(next ? 'Shown in the gallery' : 'Taken out of the gallery')
    } catch {
      toast.error('Could not save. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  const on = state?.on === true
  const blocked = state !== null && !state.eligible && !on ? state.refusals[0]?.message ?? null : null
  let status: string
  if (state === null) status = failed ? 'Could not load the gallery setting.' : 'Loading…'
  else if (state.hidden) status = state.refusals.find((r) => r.code === 'hidden')?.message ?? 'Taken out of the gallery.'
  else if (on && state.listed) status = `Listed in the gallery. ${state.hearts.toLocaleString()} ${state.hearts === 1 ? 'heart' : 'hearts'} so far.`
  else if (on && !state.eligible) status = `Switched on, but not listed: ${state.refusals[0]?.message ?? ''}`
  else if (on && (state.shows_at || (state.networks_needed ?? 0) > 0)) status = `Switched on. It appears once it's been on for a day${state.shows_at ? ` (around ${new Date(state.shows_at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })})` : ''} and people on ${state.networks_needed ?? 0} more different networks have opened it. Share the link to get there.`
  else if (on) status = 'Switched on.'
  else status = 'Off: only people with the link can find this page, and search engines don’t index it.'

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <p className="flex items-center gap-1.5 text-sm font-medium">Gallery{state?.listed && <span className="inline-flex items-center gap-1 text-xs font-normal text-muted-foreground"><HeartIcon className="size-3.5 fill-current text-[#e5484d]" aria-hidden="true" />{state.hearts.toLocaleString()}</span>}</p>
        <p className="text-xs text-subtle">
          Show this page to everyone at <a href="/gallery" target="_blank" rel="noopener noreferrer" className="text-foreground underline-offset-4 hover:underline">aired.sh/gallery</a>. Viewers can give it a heart, and search engines may index it. Pages with a PIN, a list of people or a view limit never appear.
        </p>
        <p className="mt-3 text-xs text-muted-foreground" role="status">{status}</p>
        {blocked && <p className="mt-1 text-xs text-muted-foreground">{blocked}</p>}
      </div>
      <label className="flex cursor-pointer items-start gap-3 border-t border-border px-5 py-3">
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-foreground"
          checked={on}
          disabled={state === null || saving || state.hidden || (!on && !state.eligible)}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span className="min-w-0">
          <span className="block text-sm">Show in gallery</span>
          <span className="block text-xs text-subtle">{on ? 'Anyone can find it in the gallery once it’s listed.' : 'Off by default. Switch it on to share it publicly.'}</span>
        </span>
      </label>
    </Card>
  )
}
