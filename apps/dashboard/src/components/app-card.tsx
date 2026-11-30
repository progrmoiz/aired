// The "Install as an app" part of #page/<page id>: the owner's switch (on
// for new pages, off for pages from before the feature), and the install
// link to share. A public page in an account
// can be added to a home screen (iPhone, Android) or installed from Chrome
// and Edge: it opens full screen with its own name, icon and colour, and
// still opens without signal. The card says why when it can't be.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Card } from '@/components/ui/card'
import { CopyRow } from '@/components/common'
import { getJson, mutate, readJson } from '@/lib/api'

type Details = { installable?: boolean; appUrl?: string | null; appBlocked?: string | null }

export function AppCard({ pageId }: { pageId: string }) {
  const [details, setDetails] = useState<Details | null>(null)
  const [saving, setSaving] = useState(false)
  const load = useCallback(() => {
    getJson<Details>(`/api/pages/${encodeURIComponent(pageId)}/details`).then(setDetails).catch(() => setDetails(null))
  }, [pageId])
  useEffect(load, [load])

  async function toggle(next: boolean) {
    setSaving(true)
    try {
      const res = await mutate('PATCH', `/api/pages/${encodeURIComponent(pageId)}`, { installable: next })
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not save. Try again.'))
        return
      }
      setDetails({ installable: data.installable as boolean, appUrl: (data.appUrl as string | null) ?? null, appBlocked: (data.appBlocked as string | null) ?? null })
      toast.success(next ? 'People can install this page as an app' : 'Installing turned off')
    } catch {
      toast.error('Could not save. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  // Older servers send no installable field: hide the card.
  if (details !== null && details.installable === undefined) return null
  const on = details?.installable !== false
  const appUrl = details?.appUrl ?? null
  // Off by the owner's switch is the switch's to say; anything else (a PIN, a list, a view limit) is said here.
  const blocked = details !== null && appUrl === null && on ? details.appBlocked : null

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <p className="text-sm font-medium">Install as an app</p>
        <p className="text-xs text-subtle">
          People can install this page from its install link: Add to Home Screen on iPhone, Install app in Chrome or Edge. It opens full screen with its own name and icon, and still opens offline, showing the last version they saw. aired may change the app’s name or icon if the title looks like a brand or a sign-in page.
        </p>
        {appUrl !== null && (
          <div className="mt-3 grid gap-1">
            <p className="text-xs text-muted-foreground"><span className="font-medium text-foreground">Install link</span> · Opens an Install button, or the Add to Home Screen steps on iPhone</p>
            <CopyRow text={appUrl} label="Copy install link" />
          </div>
        )}
        {blocked && <p className="mt-3 text-xs text-muted-foreground">Can’t be installed now: {blocked}. Public pages in your account, with no view limit, can be.</p>}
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
          <span className="block text-sm">Installable as an app</span>
          <span className="block text-xs text-subtle">
            {on ? 'Anyone who can open it can install it while it’s public.' : 'It opens in the browser only. Installed copies delete their offline copy the next time they’re online.'}
          </span>
        </span>
      </label>
    </Card>
  )
}
