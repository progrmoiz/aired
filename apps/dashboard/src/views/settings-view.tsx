// Settings (#settings, #settings/alerts): alerts beyond the per-page email.
// Slack and webhooks (Pro) and the digest email (every plan). The digest
// email's turn-off page and the "channel paused" email link here.
import { useCallback, useEffect, useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { LoadError, ViewHeader } from '@/components/common'
import { ChannelsCard } from '@/components/alerts/channels-card'
import { DigestCard } from '@/components/alerts/digest-card'
import { alertsCall, type AlertsOverview, type Channel } from '@/lib/alerts'

export function SettingsView({ sub }: { sub: string }) {
  const [data, setData] = useState<AlertsOverview | null>(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(() => {
    setFailed(false)
    void alertsCall<AlertsOverview>('GET', '/api/me/alerts').then((r) => {
      if (r.ok) setData(r.data)
      else setFailed(true)
    })
  }, [])
  useEffect(load, [load])

  // #settings/alerts/digest (or slack, webhook): once loaded, bring that card into view.
  useEffect(() => {
    const part = sub.split('/')[1]
    if (data && part) document.getElementById(`alerts-${part}`)?.scrollIntoView({ block: 'start' })
  }, [data, sub])

  const putChannel = useCallback((ch: Channel) => {
    setData((d) => {
      if (!d) return d
      const exists = d.channels.some((c) => c.id === ch.id)
      // Keep only the channel fields (a create or rotate answer also carries the secret).
      const clean: Channel = {
        id: ch.id, kind: ch.kind, name: ch.name, url_hint: ch.url_hint, events: ch.events, status: ch.status, paused_reason: ch.paused_reason,
        failures: ch.failures, signed: ch.signed, created_at: ch.created_at, last_success_at: ch.last_success_at, last_failure_at: ch.last_failure_at,
      }
      return { ...d, channels: exists ? d.channels.map((c) => (c.id === ch.id ? clean : c)) : [...d.channels, clean] }
    })
  }, [])
  const removeChannel = useCallback((id: string) => {
    setData((d) => (d ? { ...d, channels: d.channels.filter((c) => c.id !== id) } : d))
  }, [])

  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader title="Settings" />
      <section id="alerts" aria-labelledby="alerts-title" className="grid scroll-mt-24 gap-4">
        <div>
          <h2 id="alerts-title" className="text-[17px] font-medium">Alerts</h2>
          <p className="mt-1 max-w-[46em] text-sm text-muted-foreground">
            Hear about opens, comments, form responses and acceptances where you already are. To get an email when one page is opened, use “Who opened it” on that page.
          </p>
        </div>
        {failed ? <LoadError what="your alerts" onRetry={load} />
          : data === null ? (
            <div className="grid gap-4" aria-busy="true">
              <Skeleton className="h-40 rounded-xl" />
              <Skeleton className="h-40 rounded-xl" />
              <Skeleton className="h-32 rounded-xl" />
            </div>
          ) : (
            <>
              <ChannelsCard kind="slack" overview={data} onChannel={putChannel} onRemoved={removeChannel} />
              <ChannelsCard kind="webhook" overview={data} onChannel={putChannel} onRemoved={removeChannel} />
              <DigestCard digest={data.digest} namesIncluded={data.plan.digest_names} onSaved={(digest) => setData((d) => (d ? { ...d, digest } : d))} />
            </>
          )}
      </section>
    </div>
  )
}
