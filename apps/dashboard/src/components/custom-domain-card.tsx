// Account settings: "Custom domain". A Pro account serves its pages at its
// own subdomain (share.yourco.com). Talks to /api/domains (routes/domains.ts):
// shows the DNS records to add with copy buttons, live status (checked again
// every 15 seconds while it's waiting), which pages show at which path, and
// a remove button.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ExternalLinkIcon, GlobeIcon, RefreshCwIcon, Trash2Icon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { CopyButton } from '@/components/common'
import { type Page, getJson, mutate, readJson } from '@/lib/api'

type DnsRecord = { type: 'CNAME' | 'TXT'; name: string; value: string; purpose: 'routing' | 'ownership' | 'certificate' }
type Domain = {
  hostname: string
  status: 'pending' | 'active' | 'failed' | 'moved' | 'suspended'
  status_text: string
  url: string
  records: DnsRecord[]
  errors: string[]
  default_page_id: string | null
  paths?: Array<{ path: string; page_id: string; url: string }>
}
type DomainList = { enabled: boolean; limit: number; cname_target: string; domains: Domain[] }

const STATUS: Record<Domain['status'], { label: string; variant: 'chip' | 'warn' | 'destructive' }> = {
  active: { label: 'Live', variant: 'chip' },
  pending: { label: 'Waiting for DNS', variant: 'warn' },
  failed: { label: 'Not verified', variant: 'destructive' },
  moved: { label: 'DNS changed', variant: 'warn' },
  suspended: { label: 'Suspended', variant: 'destructive' },
}

const PURPOSE: Record<DnsRecord['purpose'], string> = {
  routing: 'Sends visitors to aired',
  ownership: 'Proves the domain is yours',
  certificate: 'Lets Cloudflare issue the certificate',
}

const POLL_MS = 15_000
const POLL_LIMIT_MS = 10 * 60_000
const enc = encodeURIComponent

export function CustomDomainCard({ pages }: { pages: Page[] }) {
  const [list, setList] = useState<DomainList | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)

  const load = useCallback(async () => {
    try {
      setList(await getJson<DomainList>('/api/domains'))
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])
  useEffect(() => { void load() }, [load])

  const replace = (d: Domain) => setList((l) => (l ? { ...l, domains: l.domains.map((x) => (x.hostname === d.hostname ? d : x)) } : l))
  const domain = list?.domains[0] ?? null

  return (
    <Card className="gap-4 px-5 py-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-medium">Custom domain</h2>
          <p className="mt-1 max-w-[46em] text-sm text-muted-foreground">
            Show your pages at your own address, like <span className="font-mono text-foreground">share.yourco.com/q4-report</span>. Use a subdomain; the pages keep every setting they have here.
          </p>
        </div>
        {domain && STATUS[domain.status] && <Badge variant={STATUS[domain.status].variant}>{STATUS[domain.status].label}</Badge>}
      </div>

      {loadFailed && <p className="text-sm text-muted-foreground" role="alert">Couldn’t load your domain. <button className="underline" onClick={() => void load()}>Try again</button></p>}
      {list && !list.enabled && <p className="text-sm text-muted-foreground">Custom domains aren’t switched on yet. They’re coming soon.</p>}
      {list && list.enabled && list.limit < 1 && !domain && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted-foreground">Custom domains come with Pro.</p>
          <Button size="sm" render={<a href="/pricing?ref=custom-domains" />}>Get Pro</Button>
        </div>
      )}
      {list && list.enabled && list.limit >= 1 && !domain && <AddDomain onAdded={(d) => setList((l) => (l ? { ...l, domains: [d] } : l))} />}
      {domain && <DomainDetails domain={domain} pages={pages} onChange={replace} onRemoved={() => void load()} />}
    </Card>
  )
}

function AddDomain({ onAdded }: { onAdded: (d: Domain) => void }) {
  const [hostname, setHostname] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!hostname.trim()) return
    setBusy(true); setError('')
    try {
      const res = await mutate('POST', '/api/domains', { hostname: hostname.trim() })
      const data = await readJson(res)
      if (!res.ok) throw new Error((data.error as string) || 'Could not add the domain. Try again.')
      onAdded(data as unknown as Domain)
      toast.success('Domain added. Now add the DNS records.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the domain. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit} className="grid max-w-[30rem] gap-2">
      <Label htmlFor="custom-domain">Subdomain</Label>
      <div className="flex gap-2">
        <Input id="custom-domain" placeholder="share.yourco.com" value={hostname} onChange={(e) => setHostname(e.target.value)} autoComplete="off" spellCheck={false} />
        <Button type="submit" disabled={busy || !hostname.trim()}><GlobeIcon />{busy ? 'Adding…' : 'Add domain'}</Button>
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </form>
  )
}

function DomainDetails({ domain, pages, onChange, onRemoved }: { domain: Domain; pages: Page[]; onChange: (d: Domain) => void; onRemoved: () => void }) {
  const [checking, setChecking] = useState(false)
  const check = useCallback(async (quiet = false) => {
    setChecking(true)
    try {
      const d = await getJson<Domain>(`/api/domains/${enc(domain.hostname)}`)
      onChange(d)
      if (!quiet && d.status === 'active') toast.success('Your domain is live.')
    } catch {
      if (!quiet) toast.error('Couldn’t check the domain. Try again.')
    } finally {
      setChecking(false)
    }
  }, [domain.hostname, onChange])

  // While it waits for DNS, check every 15 seconds for 10 minutes.
  const waiting = domain.status === 'pending'
  useEffect(() => {
    if (!waiting) return
    const started = Date.now()
    const t = setInterval(() => {
      if (Date.now() - started > POLL_LIMIT_MS) { clearInterval(t); return }
      void check(true)
    }, POLL_MS)
    return () => clearInterval(t)
  }, [waiting, check])

  const live = domain.status === 'active'
  const suspended = domain.status === 'suspended'
  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono text-[15px] break-all">{domain.hostname}</span>
        {live && <Button size="sm" variant="outline" render={<a href={domain.url} target="_blank" rel="noopener noreferrer" />}><ExternalLinkIcon />Open</Button>}
        {!live && !suspended && <Button size="sm" variant="outline" onClick={() => void check()} disabled={checking}><RefreshCwIcon className={checking ? 'animate-spin' : undefined} />{checking ? 'Checking…' : 'Check now'}</Button>}
      </div>
      <p className="-mt-3 text-sm text-muted-foreground" aria-live="polite">{domain.status_text}</p>

      {!live && !suspended && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">Add these records at your DNS provider</h3>
          <div className="grid gap-2">
            {domain.records.map((r) => (
              <div key={`${r.type}-${r.name}`} className="grid gap-2 rounded-lg border border-border p-3">
                <div className="flex items-center gap-2 text-xs text-subtle"><Badge variant="outline">{r.type}</Badge>{PURPOSE[r.purpose]}</div>
                <RecordField label="Name" value={r.name} />
                <RecordField label="Value" value={r.value} />
              </div>
            ))}
          </div>
          <p className="text-xs text-subtle">If your DNS provider adds your domain to names itself, enter only the part before it (e.g. <span className="font-mono">share</span>). Turn off any proxy on the CNAME (DNS only).</p>
          {domain.errors.length > 0 && (
            <ul className="grid gap-1 text-sm text-muted-foreground">
              {domain.errors.map((e) => <li key={e}>• {e}</li>)}
            </ul>
          )}
        </div>
      )}

      <DomainPages domain={domain} pages={pages} onChange={onChange} />

      {!suspended && (
        <div className="border-t border-border pt-4">
          <RemoveDomain hostname={domain.hostname} onRemoved={onRemoved} />
        </div>
      )}
    </div>
  )
}

function RecordField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="w-12 shrink-0 text-xs text-subtle">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded-md bg-muted px-2 py-1 font-mono text-[13px]" title={value}>{value}</code>
      <CopyButton text={value} ariaLabel={`Copy ${label.toLowerCase()}`} />
    </div>
  )
}

const titleOf = (pages: Page[], id: string) => pages.find((p) => p.id === id)?.title || id

function PageSelect({ id, label, value, pages, onChange, none }: { id: string; label: string; value: string; pages: Page[]; onChange: (v: string) => void; none: string }) {
  return (
    <select id={id} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
      className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-[13px]">
      <option value="">{none}</option>
      {pages.map((p) => <option key={p.id} value={p.id}>{p.title || p.id}</option>)}
    </select>
  )
}

function DomainPages({ domain, pages, onChange }: { domain: Domain; pages: Page[]; onChange: (d: Domain) => void }) {
  const [path, setPath] = useState('')
  const [pageId, setPageId] = useState('')
  const [busy, setBusy] = useState(false)
  const base = `/api/domains/${enc(domain.hostname)}`
  const refresh = async () => onChange(await getJson<Domain>(base))

  const run = async (fn: () => Promise<Response>, done: string) => {
    setBusy(true)
    try {
      const res = await fn()
      const data = await readJson(res)
      if (!res.ok) throw new Error((data.error as string) || 'That didn’t work. Try again.')
      await refresh()
      toast.success(done)
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'That didn’t work. Try again.')
      return false
    } finally {
      setBusy(false)
    }
  }

  const setRoot = (id: string) => void run(() => mutate('PATCH', base, { default_page_id: id || null }), id ? 'Root page set.' : 'Root page cleared.')
  const addPath = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!path.trim() || !pageId) return
    const ok = await run(() => mutate('PUT', `${base}/paths/${enc(path.trim().replace(/^\/+/, ''))}`, { page_id: pageId }), 'Path added.')
    if (ok) { setPath(''); setPageId('') }
  }

  return (
    <div className="grid gap-3">
      <div>
        <h3 className="text-sm font-medium">Pages on this domain</h3>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Any of your pages opens at <span className="font-mono text-foreground">{domain.hostname}/&lt;page id&gt;</span>. Give the ones you share a short path. A page with a PIN or a list of people sends visitors to its sign-in on aired.sh.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor="domain-root" className="w-24 shrink-0 text-[13px]">At the root</Label>
        <PageSelect id="domain-root" label="Page at the root" value={domain.default_page_id ?? ''} pages={pages} onChange={setRoot} none="Nothing (shows not found)" />
      </div>
      {(domain.paths ?? []).length > 0 && (
        <ul className="grid gap-1.5">
          {(domain.paths ?? []).map((p) => (
            <li key={p.path} className="flex min-w-0 items-center gap-2 rounded-lg border border-border py-1 pr-1 pl-3 text-[13px]">
              <span className="min-w-0 flex-1 truncate"><span className="font-mono">/{p.path}</span> <span className="text-subtle">→ {titleOf(pages, p.page_id)}</span></span>
              <CopyButton text={p.url} ariaLabel={`Copy link to /${p.path}`} label="Copy link" />
              <Button size="icon-sm" variant="ghost" aria-label={`Remove /${p.path}`} disabled={busy}
                onClick={() => void run(() => mutate('DELETE', `${base}/paths/${enc(p.path)}`), 'Path removed.')}><XIcon /></Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={addPath} className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[12rem] flex-1 items-center rounded-md border border-input bg-background pl-2 text-[13px]">
          <span className="text-subtle">/</span>
          <input aria-label="Path" placeholder="q4-report" value={path} onChange={(e) => setPath(e.target.value.toLowerCase())}
            className="h-9 min-w-0 flex-1 bg-transparent px-1 outline-none" spellCheck={false} autoComplete="off" />
        </div>
        <PageSelect id="domain-path-page" label="Page for this path" value={pageId} pages={pages} onChange={setPageId} none="Choose a page" />
        <Button type="submit" variant="outline" disabled={busy || !path.trim() || !pageId}>Add path</Button>
      </form>
    </div>
  )
}

function RemoveDomain({ hostname, onRemoved }: { hostname: string; onRemoved: () => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const confirm = async () => {
    setBusy(true); setError('')
    try {
      const res = await mutate('DELETE', `/api/domains/${enc(hostname)}`)
      const data = await readJson(res)
      if (!res.ok) throw new Error((data.error as string) || 'Could not remove the domain. Try again.')
      setOpen(false)
      toast.success('Domain removed. You can delete its DNS records now.')
      onRemoved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the domain. Try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}><Trash2Icon />Remove domain</Button>
      <AlertDialog open={open} onOpenChange={(o) => { if (!busy) { setOpen(o); if (!o) setError('') } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {hostname}?</AlertDialogTitle>
            <AlertDialogDescription>
              Your pages stop opening at this domain right away; links to them on aired.sh keep working. Afterwards, delete the DNS records you added.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button variant="destructive" onClick={confirm} disabled={busy}>{busy ? 'Removing…' : 'Remove domain'}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
