// The page's Data button (who sees the panel that names each dataset and
// when it updated) and whether viewers can download the page's tables.
// PATCH /api/pages/:id/data-settings.
import { useState } from 'react'
import { toast } from 'sonner'
import { Card } from '@/components/ui/card'
import { send, type DataPanel, type DataSettings } from '@/lib/data-sources'
import { cn } from '@/lib/utils'

const PANELS: { key: DataPanel; label: string; detail: string }[] = [
  { key: 'everyone', label: 'Everyone', detail: 'Anyone who opens the page' },
  { key: 'owner', label: 'Only me', detail: 'When you’re signed in' },
  { key: 'hidden', label: 'Hidden', detail: 'No button, but the page still gets the rows: anyone who opens it can read them' },
]

export function DataSettingsCard({ pageId, settings, onChange }: { pageId: string; settings: DataSettings; onChange: (s: DataSettings) => void }) {
  const [saving, setSaving] = useState(false)

  async function save(change: Partial<DataSettings>) {
    setSaving(true)
    const res = await send<{ settings: DataSettings }>('PATCH', `/api/pages/${encodeURIComponent(pageId)}/data-settings`, change)
    setSaving(false)
    if (!res.ok) { toast.error(res.error.message); return }
    onChange(res.data.settings)
    toast.success('Saved')
  }

  return (
    <Card className="gap-0 py-0">
      <div className="border-b border-border px-5 py-4">
        <p className="text-sm font-medium" id="data-panel-label">Data button on the page</p>
        <p className="text-xs text-subtle">Opens a panel with each dataset, its rows and when it updated.</p>
        <div role="radiogroup" aria-labelledby="data-panel-label" className="mt-3 grid gap-1.5">
          {PANELS.map((p) => {
            const on = settings.data_panel === p.key
            return (
              <button key={p.key} type="button" role="radio" aria-checked={on} disabled={saving} onClick={() => { if (!on) save({ data_panel: p.key }) }}
                className={cn(
                  'flex items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60',
                  on ? 'border-foreground/60 bg-tint' : 'border-input hover:bg-tint/60',
                )}>
                <span className={cn('grid size-4 shrink-0 place-items-center rounded-full border', on ? 'border-foreground' : 'border-input')} aria-hidden="true">
                  {on && <span className="size-2 rounded-full bg-foreground" />}
                </span>
                <span className="min-w-0">
                  <span className="block text-sm">{p.label}</span>
                  <span className="block text-xs text-subtle">{p.detail}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>
      <label className="flex cursor-pointer items-start gap-3 px-5 py-3">
        <input type="checkbox" role="switch" className="mt-0.5 size-4 accent-foreground" checked={settings.allow_table_download} disabled={saving}
          onChange={(e) => save({ allow_table_download: e.target.checked })} />
        <span className="min-w-0">
          <span className="block text-sm">Let viewers download tables</span>
          <span className="block text-xs text-subtle">Adds a download button to the page’s tables, as CSV or Excel.</span>
        </span>
      </label>
    </Card>
  )
}
