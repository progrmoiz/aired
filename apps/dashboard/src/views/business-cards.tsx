// Business sections of the Team view (Phases 12–14): company domains and who
// may join with them, join requests, company sign-in (SSO) and directory
// sync, and the audit log with CSV export. Shown on the Business plan; each
// control only for the roles the API allows.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { CheckIcon, DownloadIcon, GlobeIcon, KeyRoundIcon, ScrollTextIcon, Trash2Icon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { CopyButton } from '@/components/common'
import {
  type AuditEvent, type DomainInfo, type JoinRequest, type Role, type SsoStatus,
  addDomain, auditExportUrl, decideRequest, getSso, listAudit, listDomains, listRequests, removeDomain, setDomainJoin, setSso, ssoPortal, verifyDomain,
} from '@/lib/workspaces'

const say = async (fn: () => Promise<unknown>, done: string, after?: () => void) => {
  try {
    await fn()
    toast.success(done)
    after?.()
  } catch (e) {
    toast.error((e as Error).message)
  }
}

export function DomainsCard({ workspace, canManage }: { workspace: string; canManage: boolean }) {
  const [domains, setDomains] = useState<DomainInfo[] | null>(null)
  const [name, setName] = useState('')
  const load = useCallback(() => { listDomains(workspace).then((r) => setDomains(r.domains)).catch(() => setDomains([])) }, [workspace])
  useEffect(load, [load])
  return (
    <Card className="gap-3 px-5 py-5" aria-label="Company domains">
      <div>
        <h2 className="flex items-center gap-2 text-base font-medium"><GlobeIcon className="size-4 text-subtle" />Company domains</h2>
        <p className="mt-1 text-sm text-muted-foreground">Prove you own your company's domain, then let people with a verified address there ask to join, or join straight away.</p>
      </div>
      {canManage && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void say(async () => { await addDomain(workspace, name.trim()); setName('') }, 'Domain added. Now add the DNS record.', load) }}>
          <Input aria-label="Domain" value={name} placeholder="acme.com" onChange={(e) => setName(e.target.value)} />
          <Button type="submit" variant="outline" disabled={!name.trim()}>Add domain</Button>
        </form>
      )}
      {domains !== null && domains.length === 0 && <p className="text-sm text-subtle">No domains yet.</p>}
      <ul className="grid gap-3">
        {(domains ?? []).map((d) => (
          <li key={d.domain} className="grid gap-2 rounded-xl border border-border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{d.domain}</span>
              {d.verified ? <Badge variant="outline" className="h-5 gap-1 px-2 text-[11px] text-ok"><CheckIcon className="size-3" />Verified</Badge> : <Badge variant="warn" className="h-5 px-2 text-[11px]">Not verified</Badge>}
              <span className="flex-1" />
              {canManage && <Button variant="ghost" size="sm" aria-label={`Remove ${d.domain}`} onClick={() => void say(() => removeDomain(workspace, d.domain), 'Domain removed', load)}><Trash2Icon /></Button>}
            </div>
            {!d.verified && (
              <div className="grid gap-1.5 rounded-lg bg-tint p-3 text-xs">
                <span className="text-muted-foreground">Add this TXT record at your DNS provider, then check:</span>
                <span className="flex items-center gap-2"><code className="min-w-0 flex-1 truncate">{d.record.name}</code><CopyButton text={d.record.name} label="Copy" /></span>
                <span className="flex items-center gap-2"><code className="min-w-0 flex-1 truncate">{d.record.value}</code><CopyButton text={d.record.value} label="Copy" /></span>
                {canManage && <Button size="sm" className="mt-1 w-fit" onClick={() => void say(() => verifyDomain(workspace, d.domain), `${d.domain} is verified`, load)}>Check now</Button>}
              </div>
            )}
            {d.verified && (
              <label className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-muted-foreground">People at @{d.domain}:</span>
                <select disabled={!canManage} value={`${d.join_mode}:${d.join_role}`} className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                  onChange={(e) => { const [mode, role] = e.target.value.split(':'); void say(() => setDomainJoin(workspace, d.domain, mode!, role!), 'Saved', load) }}>
                  <option value="off:viewer">Can't join on their own</option>
                  <option value="request:viewer">Can ask to join</option>
                  <option value="auto:viewer">Join as Viewers (free)</option>
                  <option value="auto:member">Join as Members (takes a seat)</option>
                </select>
              </label>
            )}
          </li>
        ))}
      </ul>
    </Card>
  )
}

export function RequestsCard({ workspace }: { workspace: string }) {
  const [requests, setRequests] = useState<JoinRequest[]>([])
  const load = useCallback(() => { listRequests(workspace).then((r) => setRequests(r.requests)).catch(() => setRequests([])) }, [workspace])
  useEffect(load, [load])
  if (requests.length === 0) return null
  const decide = (r: JoinRequest, approve: boolean, role: Role) => say(() => decideRequest(workspace, r.user_id, approve, role), approve ? `${r.email} joined` : 'Declined', load)
  return (
    <Card className="gap-2 px-5 py-5" aria-label="Asking to join">
      <h2 className="text-base font-medium">Asking to join <span className="text-subtle">· {requests.length}</span></h2>
      <ul className="grid divide-y divide-border">
        {requests.map((r) => (
          <li key={r.user_id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate">{r.name ? `${r.name} · ` : ''}{r.email}</span>
            <Button size="sm" variant="outline" onClick={() => void decide(r, true, 'viewer')}>Add as Viewer</Button>
            <Button size="sm" variant="outline" onClick={() => void decide(r, true, 'member')}>Add as Member</Button>
            <Button size="sm" variant="ghost" onClick={() => void decide(r, false, 'viewer')}>Decline</Button>
          </li>
        ))}
      </ul>
    </Card>
  )
}

export function SsoCard({ workspace, canManage }: { workspace: string; canManage: boolean }) {
  const [sso, setSsoState] = useState<SsoStatus | null>(null)
  const load = useCallback(() => { getSso(workspace).then(setSsoState).catch(() => setSsoState(null)) }, [workspace])
  useEffect(load, [load])
  if (sso === null) return null
  const open = (intent: 'sso' | 'dsync') => say(async () => { const r = await ssoPortal(workspace, intent); window.open(r.url, '_blank', 'noopener') }, 'Opened the setup page in a new tab', load)
  return (
    <Card className="gap-3 px-5 py-5" aria-label="Company sign-in">
      <div>
        <h2 className="flex items-center gap-2 text-base font-medium"><KeyRoundIcon className="size-4 text-subtle" />Company sign-in (SSO)</h2>
        <p className="mt-1 text-sm text-muted-foreground">Sign in with Okta, Entra, Google Workspace or another identity provider. An add-on to Business.</p>
      </div>
      {!sso.available ? (
        <p className="text-sm text-subtle">Not on this workspace yet. Talk to us to add company sign-in.</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            {canManage && <Button variant="outline" onClick={() => void open('sso')}>{sso.configured ? 'Manage the connection' : 'Set up company sign-in'}</Button>}
            {canManage && sso.scim_available && <Button variant="outline" onClick={() => void open('dsync')}>{sso.directory_connected ? 'Manage directory sync' : 'Connect your directory (SCIM)'}</Button>}
            {sso.configured && <CopyButton text={new URL(sso.sign_in_url, window.location.origin).toString()} label="Copy sign-in link" />}
          </div>
          {sso.configured && (
            <div className="grid gap-2 text-sm">
              <label className="flex items-center gap-2"><input type="checkbox" disabled={!canManage} checked={sso.enforce} onChange={(e) => void say(async () => {
                const on = e.target.checked
                const r = await setSso(workspace, { enforce: on })
                // API keys don't go through company sign-in: offer to revoke the team's.
                if (on && r.team_keys > 0 && window.confirm(`Also revoke the team's ${r.team_keys} API ${r.team_keys === 1 ? 'key' : 'keys'}? Keys don't go through company sign-in.`)) {
                  await setSso(workspace, { enforce: true, revoke_team_keys: true })
                }
              }, e.target.checked ? 'Members now sign in with SSO' : 'SSO is optional now', load)} />Require company sign-in for members (Owners can always get in)</label>
              <label className="flex items-center gap-2"><input type="checkbox" disabled={!canManage} checked={sso.jit} onChange={(e) => void say(() => setSso(workspace, { jit: e.target.checked }), 'Saved', load)} />Add people on their first company sign-in, as
                <select disabled={!canManage || !sso.jit} value={sso.default_role} className="h-7 rounded-md border border-input bg-background px-1 text-sm" onChange={(e) => void say(() => setSso(workspace, { default_role: e.target.value }), 'Saved', load)}>
                  <option value="viewer">Viewers</option><option value="member">Members</option>
                </select>
              </label>
              {sso.directory_connected && <p className="text-xs text-subtle">Your directory manages members and groups it syncs; change them there.</p>}
            </div>
          )}
        </>
      )}
    </Card>
  )
}

const ACTION_FILTERS = [['', 'Everything'], ['member', 'Members'], ['invite', 'Invites'], ['page', 'Pages'], ['group', 'Groups'], ['domain', 'Domains'], ['sso', 'Sign-in']] as const

function describe(e: AuditEvent): string {
  const t = e.target ? `${e.target.type} ${e.target.id}` : ''
  const d = e.detail ? Object.entries(e.detail).filter(([k]) => k !== 'by').map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ') : ''
  return [t, d].filter(Boolean).join(' · ')
}

export function AuditCard({ workspace }: { workspace: string }) {
  const [action, setAction] = useState('')
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [next, setNext] = useState<number | null>(null)
  const load = useCallback((before?: number) => {
    listAudit(workspace, { before, action: action || undefined })
      .then((r) => { setEvents((list) => (before ? [...list, ...r.events] : r.events)); setNext(r.next) })
      .catch(() => toast.error("Couldn't load the audit log."))
  }, [workspace, action])
  useEffect(() => load(), [load])
  return (
    <Card className="gap-3 px-5 py-5" aria-label="Audit log">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-base font-medium"><ScrollTextIcon className="size-4 text-subtle" />Audit log</h2>
          <p className="mt-1 text-sm text-muted-foreground">Every change to members, invites, groups, sharing and sign-in, since the workspace began.</p>
        </div>
        <div className="flex gap-2">
          <select aria-label="Show" value={action} onChange={(e) => setAction(e.target.value)} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
            {ACTION_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <a href={auditExportUrl(workspace, action || undefined)} className="inline-flex h-9 items-center gap-1.5 rounded-md border border-input px-3 text-sm hover:bg-tint" download><DownloadIcon className="size-4" />Export CSV</a>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-subtle"><tr><th className="py-1.5 pr-3 font-normal">When</th><th className="py-1.5 pr-3 font-normal">Who</th><th className="py-1.5 pr-3 font-normal">What</th><th className="py-1.5 font-normal">Details</th></tr></thead>
          <tbody className="divide-y divide-border">
            {events.map((e) => (
              <tr key={e.id}>
                <td className="py-2 pr-3 whitespace-nowrap text-muted-foreground">{new Date(e.at).toLocaleString()}</td>
                <td className="py-2 pr-3 whitespace-nowrap">{e.actor.kind === 'system' ? <span className="text-subtle">aired</span> : (e.actor.name ?? `User ${e.actor.id}`)}</td>
                <td className="py-2 pr-3 whitespace-nowrap font-mono text-xs">{e.action}</td>
                <td className="max-w-[28em] truncate py-2 text-muted-foreground">{describe(e)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {events.length === 0 && <p className="py-3 text-sm text-subtle">Nothing yet.</p>}
      </div>
      {next !== null && <Button variant="outline" className="w-fit" onClick={() => load(next)}>Show older</Button>}
    </Card>
  )
}
