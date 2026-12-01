// The digest email: off, daily or weekly, at an hour in a time zone.
// PUT /api/me/digest on every change. Free on every plan.
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { MailIcon } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { NativeSelect } from '@/components/sources/fields'
import { alertsCall, type Digest } from '@/lib/alerts'

const FREQUENCIES = [
  { key: 'off', label: 'Off' },
  { key: 'daily', label: 'Daily' },
  { key: 'weekly', label: 'Weekly' },
] as const

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const hourWords = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })

const browserZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
}

function zones(current: string): string[] {
  let list: string[] = []
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] }
    list = intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : []
  } catch { /* older browser: the current zones only */ }
  return [...new Set(['UTC', current, browserZone(), ...list])].sort((a, b) => (a === 'UTC' ? -1 : b === 'UTC' ? 1 : a.localeCompare(b)))
}

function nextWords(d: Digest): string {
  if (!d.next_at) return ''
  try {
    return new Date(d.next_at).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: d.timezone, timeZoneName: 'short' })
  } catch {
    return new Date(d.next_at).toLocaleString()
  }
}

export function DigestCard({ digest, namesIncluded, onSaved }: { digest: Digest; namesIncluded: boolean; onSaved: (d: Digest) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const zoneList = useMemo(() => zones(digest.timezone), [digest.timezone])

  async function save(change: Partial<Pick<Digest, 'frequency' | 'hour' | 'weekday' | 'timezone'>>) {
    const next = { frequency: digest.frequency, hour: digest.hour, weekday: digest.weekday, timezone: digest.timezone, ...change }
    // Turning it on the first time: use this browser's time zone rather than the UTC default.
    if (digest.frequency === 'off' && next.frequency !== 'off' && change.timezone === undefined && digest.timezone === 'UTC' && !digest.last_sent_at) {
      next.timezone = browserZone()
    }
    setBusy(true); setError('')
    const r = await alertsCall<Digest>('PUT', '/api/me/digest', next)
    setBusy(false)
    if (!r.ok) { setError(r.message); return }
    onSaved(r.data)
    if (change.frequency !== undefined) toast.success(r.data.frequency === 'off' ? 'Digest is off' : `Digest is on, ${r.data.frequency}`)
    else toast.success('Saved')
  }

  const on = digest.frequency !== 'off'

  return (
    <Card className="gap-0 py-0" id="alerts-digest">
      <div className="grid gap-3 px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-[15px] font-medium"><MailIcon className="size-4 text-muted-foreground" />Digest email</h3>
            <p className="mt-1 max-w-[46em] text-sm text-muted-foreground">
              One email with which of your pages were opened and commented on.
              {namesIncluded ? ' It names who opened what.' : ' On Free it counts opens per page; Pro names who opened what.'}
            </p>
          </div>
          <ToggleGroup aria-label="How often" variant="segment" spacing={1} value={[digest.frequency]} disabled={busy}
            onValueChange={(v: unknown[]) => { const f = v[0]; if ((f === 'off' || f === 'daily' || f === 'weekly') && f !== digest.frequency) void save({ frequency: f }) }}
            className="w-full rounded-xl bg-tint p-1 sm:w-auto">
            {FREQUENCIES.map((f) => <ToggleGroupItem key={f.key} value={f.key}>{f.label}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>

        {on && (
          <div className="flex flex-wrap items-end gap-3">
            {digest.frequency === 'weekly' && (
              <label className="grid gap-1">
                <span className="text-xs text-subtle">Day</span>
                <NativeSelect className="w-36" value={digest.weekday} disabled={busy} onChange={(e) => void save({ weekday: Number(e.target.value) })}>
                  {WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
                </NativeSelect>
              </label>
            )}
            <label className="grid gap-1">
              <span className="text-xs text-subtle">Time</span>
              <NativeSelect className="w-28" value={digest.hour} disabled={busy} onChange={(e) => void save({ hour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourWords(h)}</option>)}
              </NativeSelect>
            </label>
            <label className="grid min-w-0 flex-1 gap-1 sm:max-w-64">
              <span className="text-xs text-subtle">Time zone</span>
              <NativeSelect className="w-full" value={digest.timezone} disabled={busy} onChange={(e) => void save({ timezone: e.target.value })}>
                {zoneList.map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
              </NativeSelect>
            </label>
          </div>
        )}

        <p className="text-xs text-subtle">
          {digest.email ? <>Goes to <span className="text-foreground">{digest.email}</span>.</> : 'Your account has no email address, so there’s nowhere to send it.'}
          {on && digest.next_at ? <> Next one {nextWords(digest)}.</> : null}
          {on ? ' Skipped when nothing happened.' : ''}
        </p>
        {error && <p className="text-[13px] text-destructive" role="alert">{error}</p>}
      </div>
    </Card>
  )
}
