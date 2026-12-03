// "Show the aired badge" on #account: a paid account's choice to keep the badge
// on its own pages (PUT /api/me/badge). Off by default. Free pages always have it.
import { useState } from 'react'
import { toast } from 'sonner'
import { Card } from '@/components/ui/card'
import { mutate, readJson } from '@/lib/api'

export function BadgeCard({ on, onSaved }: { on: boolean; onSaved: (show: boolean) => void }) {
  const [saving, setSaving] = useState(false)

  async function toggle(show: boolean) {
    setSaving(true)
    try {
      const res = await mutate('PUT', '/api/me/badge', { show })
      const data = await readJson(res)
      if (!res.ok) {
        const err = data.error as { message?: string } | string | undefined
        toast.error(typeof err === 'string' ? err : err?.message ?? 'Could not save. Try again.')
        return
      }
      onSaved(show)
      toast.success(show ? 'The badge is on your pages' : 'The badge is off your pages')
    } catch {
      toast.error('Could not save. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <h2 className="text-[15px] font-medium">aired badge</h2>
        <p className="mt-1 max-w-[46em] text-sm text-muted-foreground">
          The small “Shared with aired” link in the corner. Your plan takes it off your pages. You can keep it on if you like.
        </p>
      </div>
      <label className="flex cursor-pointer items-start gap-3 border-t border-border px-5 py-3">
        <input type="checkbox" className="mt-0.5 size-4 accent-foreground" checked={on} disabled={saving} onChange={(e) => void toggle(e.target.checked)} />
        <span className="min-w-0">
          <span className="block text-sm">Show the aired badge on my pages</span>
          <span className="block text-xs text-subtle">Covers every page in your own account, old and new. PDF exports and team pages stay as they are.</span>
        </span>
      </label>
    </Card>
  )
}
