// The Embed part of #page/<page id>: copy the code to show the page on
// another site (the frame's link, for tools that frame a link, an
// <iframe> for HTML, a linked preview image for READMEs), and the owner's
// "Allow embedding" switch, on by default. Only a page anyone can open,
// with no view limit, can be embedded; the card says why when it can't.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Card } from '@/components/ui/card'
import { CopyRow } from '@/components/common'
import { getJson, mutate, readJson } from '@/lib/api'

type Details = { title: string | null; allowEmbed?: boolean; embedUrl?: string | null; embedBlocked?: string | null }

export function EmbedCard({ pageId, isPro }: { pageId: string; isPro: boolean }) {
  const [details, setDetails] = useState<Details | null>(null)
  const [iframe, setIframe] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const load = useCallback(() => {
    getJson<Details>(`/api/pages/${encodeURIComponent(pageId)}/details`).then(setDetails).catch(() => setDetails(null))
  }, [pageId])
  useEffect(load, [load])

  // The iframe comes from the oEmbed answer, so it's the same code a pasted link gets.
  const embedUrl = details?.embedUrl ?? null
  useEffect(() => {
    setIframe(null)
    if (embedUrl === null) return
    const page = `${window.location.origin}/p/${encodeURIComponent(pageId)}`
    getJson<{ html: string }>(`/api/oembed?url=${encodeURIComponent(page)}&format=json`).then((o) => setIframe(o.html)).catch(() => setIframe(null))
  }, [embedUrl, pageId])

  async function toggle(next: boolean) {
    setSaving(true)
    try {
      const res = await mutate('PATCH', `/api/pages/${encodeURIComponent(pageId)}`, { allow_embed: next })
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not save. Try again.'))
        return
      }
      setDetails({ title: (data.title as string | null) ?? null, allowEmbed: data.allowEmbed as boolean, embedUrl: (data.embedUrl as string | null) ?? null, embedBlocked: (data.embedBlocked as string | null) ?? null })
      toast.success(next ? 'Other sites can embed this page' : 'Embedding turned off')
    } catch {
      toast.error('Could not save. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  const origin = window.location.origin
  const id = encodeURIComponent(pageId)
  const alt = (details?.title ?? '').replace(/[[\]\\]/g, '').replace(/\s+/g, ' ').trim() || 'aired page'
  const markdown = `[![${alt}](${origin}/og/${id})](${origin}/p/${id})`
  const on = details?.allowEmbed !== false
  // Off by the owner's switch is the switch's to say; anything else (a PIN, a list, a view limit) is said here.
  const blocked = details !== null && embedUrl === null && on ? details.embedBlocked : null

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <p className="text-sm font-medium">Embed</p>
        <p className="text-xs text-subtle">
          Show this page on another site: a blog, your docs, a wiki. Views from embeds count like any other, with the site they came from.
          {!isPro && <> Free embeds show a small “Made with aired” link. <a href="#billing" className="text-foreground underline-offset-4 hover:underline">Pro removes it</a>.</>}
        </p>
        {embedUrl !== null && (
          <div className="mt-3 grid gap-2">
            <Snippet label="Link" hint="Tools that frame a link, like Confluence" text={embedUrl} />
            <Snippet label="HTML" hint="Sites, blogs, docs" text={iframe ?? ''} />
            <Snippet label="Markdown" hint="GitHub READMEs: the preview image, linked" text={markdown} />
          </div>
        )}
        {blocked && <p className="mt-3 text-xs text-muted-foreground">Can’t be embedded now: {blocked}. Pages anyone can open, with no view limit, can be.</p>}
      </div>
      <label className="flex cursor-pointer items-start gap-3 border-t border-border px-5 py-3">
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-foreground"
          checked={on}
          disabled={details === null || saving}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span className="min-w-0">
          <span className="block text-sm">Allow embedding</span>
          <span className="block text-xs text-subtle">
            {on ? 'Other sites can show this page in a frame while anyone can open it.' : 'Embeds of this page show a “can’t be shown here” card linking to it.'}
          </span>
        </span>
      </label>
    </Card>
  )
}

function Snippet({ label, hint, text }: { label: string; hint: string; text: string }) {
  return (
    <div className="grid gap-1">
      <p className="text-xs text-muted-foreground"><span className="font-medium text-foreground">{label}</span> · {hint}</p>
      <CopyRow text={text || '…'} label={`Copy ${label.toLowerCase()}`} />
    </div>
  )
}
