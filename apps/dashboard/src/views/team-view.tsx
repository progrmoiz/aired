// The Team view (#team), for the team workspace you're working in: members
// and their roles, invites by email or one-use link, hand-made groups, and
// seats. What you can change follows your role (the API decides; buttons you
// can't use aren't shown).
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { LinkIcon, MailIcon, PlusIcon, Trash2Icon, UsersIcon, XIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { CopyRow, LoadError, ViewHeader } from '@/components/common'
import { PersonAvatar } from '@/components/person'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  ROLE_NAMES, type Group, type Invite, type Member, type Role, type WorkspaceDetail,
  addToGroup, changeRole, createGroup, deleteGroup, getWorkspace, invite, leaveWorkspace, listGroups, listInvites, listMembers,
  personName, removeFromGroup, removeMember, revokeInvite,
} from '@/lib/workspaces'
import { ChevronDownIcon } from 'lucide-react'
import { AuditCard, DomainsCard, RequestsCard, SsoCard } from '@/views/business-cards'

type Loaded = { ws: WorkspaceDetail; members: Member[]; invites: Invite[]; groups: Group[] }

const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, billing included',
  admin: 'Members, invites, groups, every page',
  member: 'Publishes and shares their own pages',
  viewer: 'Opens and comments, free',
}

export function TeamView({ workspace, meId, onLeft }: { workspace: string; meId: number | null; onLeft: () => void }) {
  const [data, setData] = useState<Loaded | 'loading' | 'error'>('loading')
  const load = useCallback(() => {
    Promise.all([getWorkspace(workspace), listMembers(workspace)])
      .then(async ([ws, m]) => {
        const canInvite = ws.permissions.includes('members.invite')
        const [inv, groups] = await Promise.all([canInvite ? listInvites(workspace) : Promise.resolve({ invites: [] }), listGroups(workspace)])
        setData({ ws, members: m.members, invites: inv.invites, groups: groups.groups })
      })
      .catch(() => setData('error'))
  }, [workspace])
  useEffect(() => { setData('loading'); load() }, [load])

  if (data === 'loading') return <div aria-busy="true" className="min-h-[50vh]" />
  if (data === 'error') return <LoadError what="this team" onRetry={load} />
  const { ws, members, invites, groups } = data
  const can = (p: string) => ws.permissions.includes(p)
  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn()
      toast.success(done)
      load()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }
  const byId = new Map(members.map((m) => [m.user_id, m]))

  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader
        title={ws.name}
        description={<>You're {ws.role === 'admin' || ws.role === 'owner' ? 'an' : 'a'} {ROLE_NAMES[ws.role]}. Pages published here belong to the team. Editors (Owners, Admins, Members) take a seat; Viewers are free.</>}
        action={ws.role !== 'owner' || meId !== ws.primary_owner ? (
          <Button variant="outline" onClick={() => void act(async () => { await leaveWorkspace(workspace); onLeft() }, `You left ${ws.name}`)}>Leave team</Button>
        ) : undefined}
      />

      <Card className="gap-3 px-5 py-5" aria-label="Seats">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-medium">Seats</h2>
          <span className="text-sm text-muted-foreground">{ws.seats.editors} of {ws.seats.limit} editor seats used · {ws.seats.viewers} {ws.seats.viewers === 1 ? 'viewer' : 'viewers'} (free)</span>
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-secondary" role="progressbar" aria-valuemin={0} aria-valuemax={ws.seats.limit} aria-valuenow={ws.seats.editors} aria-label="Editor seats used">
          <div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, (ws.seats.editors / Math.max(1, ws.seats.limit)) * 100)}%` }} />
        </div>
        {ws.price && <p className="text-xs text-subtle">Team is ${(ws.price.monthly_cents / 100).toFixed(0)}/month, or ${(ws.price.yearly_monthly_cents / 100).toFixed(0)}/month billed yearly, for {Math.max(5, ws.seats.editors)} editors. Pending editor invites hold a seat.</p>}
      </Card>

      {can('members.invite') && <InviteCard workspace={workspace} role={ws.role} onInvited={load} />}

      <Card className="gap-1 px-5 py-5" aria-label="Members">
        <h2 className="mb-2 text-base font-medium">Members <span className="text-subtle">· {members.length}</span></h2>
        <ul className="grid divide-y divide-border">
          {members.map((m) => (
            <li key={m.user_id} className="flex flex-wrap items-center gap-3 py-2.5">
              <PersonAvatar name={personName(m)} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  <span className="truncate">{personName(m)}</span>
                  {m.user_id === meId && <span className="text-xs text-subtle">you</span>}
                  {m.primary_owner && <Badge variant="outline" className="h-5 px-2 text-[11px]">Primary owner</Badge>}
                </span>
                {m.email && <span className="block truncate text-xs text-subtle">{m.email}</span>}
              </span>
              {can('members.manage') && m.user_id !== meId && !m.primary_owner && !(m.role === 'owner' && ws.role !== 'owner') ? (
                <RolePicker value={m.role} mine={ws.role}
                  onChange={(r) => void act(() => changeRole(workspace, m.user_id, r), `${personName(m)} is now ${ROLE_NAMES[r] === 'Admin' ? 'an' : 'a'} ${ROLE_NAMES[r]}`)}
                  onRemove={() => void act(() => removeMember(workspace, m.user_id), `Removed ${personName(m)}. Their access and keys for this team ended now.`)} />
              ) : (
                <span className="px-2.5 text-sm text-subtle">{ROLE_NAMES[m.role]}</span>
              )}
            </li>
          ))}
        </ul>
      </Card>

      {invites.length > 0 && (
        <Card className="gap-1 px-5 py-5" aria-label="Open invites">
          <h2 className="mb-2 text-base font-medium">Open invites</h2>
          <ul className="grid divide-y divide-border">
            {invites.map((i) => (
              <li key={i.id} className="flex items-center gap-3 py-2.5 text-sm">
                {i.kind === 'email' ? <MailIcon className="size-4 text-subtle" /> : <LinkIcon className="size-4 text-subtle" />}
                <span className="min-w-0 flex-1 truncate">{i.email ?? 'One-use invite link'} <span className="text-subtle">· {ROLE_NAMES[i.role]} · until {new Date(i.expires_at).toLocaleDateString()}</span></span>
                {can('members.manage') && <Button variant="ghost" size="sm" onClick={() => void act(() => revokeInvite(workspace, i.id), 'Invite revoked')}><XIcon />Revoke</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <GroupsCard workspace={workspace} groups={groups} members={members} byId={byId} canManage={can('groups.manage')} act={act} />

      {ws.plan === 'business' && can('members.manage') && <RequestsCard workspace={workspace} />}
      {ws.plan === 'business' && can('audit.read') && <DomainsCard workspace={workspace} canManage={can('domains.manage')} />}
      {ws.plan === 'business' && can('audit.read') && <SsoCard workspace={workspace} canManage={can('sso.manage')} />}
      {ws.plan === 'business' && can('audit.read') && <AuditCard workspace={workspace} />}
    </div>
  )
}

function RolePicker({ value, mine, onChange, onRemove }: { value: Role; mine: Role; onChange: (r: Role) => void; onRemove: () => void }) {
  const roles: Role[] = mine === 'owner' ? ['owner', 'admin', 'member', 'viewer'] : ['admin', 'member', 'viewer']
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button variant="ghost" size="sm" className="h-8 gap-1 px-2.5 text-sm" aria-label={`Role: ${ROLE_NAMES[value]}`} />}>
        {ROLE_NAMES[value]}<ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 rounded-xl p-1.5 shadow-pop">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => { if (v !== value) onChange(v as Role) }}>
          {roles.map((r) => (
            <DropdownMenuRadioItem key={r} value={r} className="items-start rounded-lg px-2 py-1.5">
              <span><span className="block text-sm">{ROLE_NAMES[r]}</span><span className="block text-xs text-subtle">{ROLE_HELP[r]}</span></span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" className="rounded-lg px-2 py-1.5" onClick={onRemove}>Remove from team</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function InviteCard({ workspace, role: mine, onInvited }: { workspace: string; role: Role; onInvited: () => void }) {
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<Role>('member')
  const [busy, setBusy] = useState(false)
  const [link, setLink] = useState<string | null>(null)
  const roles: Role[] = mine === 'member' ? ['member', 'viewer'] : ['admin', 'member', 'viewer']
  const send = async (asLink: boolean) => {
    setBusy(true)
    try {
      const r = await invite(workspace, { role, ...(asLink ? {} : { email: email.trim() }) })
      if (r.kind === 'link' && r.url) setLink(r.url)
      else { toast.success(`Invited ${r.email}`); setEmail('') }
      onInvited()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card className="gap-3 px-5 py-5" aria-label="Invite people">
      <h2 className="text-base font-medium">Invite people</h2>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (email.trim()) void send(false) }}>
        <div className="grid min-w-[220px] flex-1 gap-1.5">
          <Label htmlFor="invite-email">Email</Label>
          <Input id="invite-email" type="email" value={email} placeholder="jun@acme.com" onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="invite-role">Role</Label>
          <select id="invite-role" value={role} onChange={(e) => setRole(e.target.value as Role)} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
            {roles.map((r) => <option key={r} value={r}>{ROLE_NAMES[r]}{r === 'viewer' ? ' (free)' : ''}</option>)}
          </select>
        </div>
        <Button type="submit" disabled={busy || !email.trim()}><MailIcon />Send invite</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void send(true)}><LinkIcon />Make a link</Button>
      </form>
      <p className="text-xs text-subtle">They accept by signing in with the invited address. The email names only the team, never a message. Links work once, for 7 days.</p>
      {link && <div className="grid gap-1.5"><span className="text-xs text-subtle">Shown once. Send it to one person:</span><CopyRow text={link} label="Copy invite link" /></div>}
    </Card>
  )
}

function GroupsCard({ workspace, groups, members, byId, canManage, act }: {
  workspace: string; groups: Group[]; members: Member[]; byId: Map<number, Member>; canManage: boolean; act: (fn: () => Promise<unknown>, done: string) => Promise<void>
}) {
  const [name, setName] = useState('')
  return (
    <Card className="gap-3 px-5 py-5" aria-label="Groups">
      <div>
        <h2 className="text-base font-medium">Groups</h2>
        <p className="mt-1 text-sm text-muted-foreground">Share a page with a group once; people who join the group later get it too.</p>
      </div>
      {canManage && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void act(async () => { await createGroup(workspace, name.trim()); setName('') }, `Made ${name.trim()}`) }}>
          <Input aria-label="New group name" value={name} maxLength={60} placeholder="Design" onChange={(e) => setName(e.target.value)} />
          <Button type="submit" variant="outline" disabled={!name.trim()}><PlusIcon />Make group</Button>
        </form>
      )}
      {groups.length === 0 && <p className="text-sm text-subtle">No groups yet.</p>}
      <ul className="grid gap-3">
        {groups.map((g) => (
          <li key={g.id} className="rounded-xl border border-border p-3">
            <div className="flex items-center gap-2">
              <UsersIcon className="size-4 text-subtle" />
              <span className="flex-1 text-sm font-medium">{g.name} <span className="text-subtle">· {g.members.length}</span></span>
              {(g as Group & { synced?: boolean }).synced && <span className="text-xs text-subtle">From your directory</span>}
              {canManage && !(g as Group & { synced?: boolean }).synced && <Button variant="ghost" size="sm" aria-label={`Delete ${g.name}`} onClick={() => void act(() => deleteGroup(workspace, g.id), `Deleted ${g.name}`)}><Trash2Icon /></Button>}
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {g.members.map((uid) => {
                const m = byId.get(uid)
                return (
                  <span key={uid} className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-1 text-xs">
                    {m ? personName(m) : `Member ${uid}`}
                    {canManage && <button type="button" aria-label={`Remove from ${g.name}`} className="text-subtle hover:text-foreground" onClick={() => void act(() => removeFromGroup(workspace, g.id, uid), 'Removed from the group')}><XIcon className="size-3" /></button>}
                  </span>
                )
              })}
              {canManage && (
                <select aria-label={`Add someone to ${g.name}`} value="" className="h-7 rounded-full border border-input bg-background px-2 text-xs"
                  onChange={(e) => { const uid = Number(e.target.value); if (uid) void act(() => addToGroup(workspace, g.id, uid), 'Added to the group') }}>
                  <option value="">Add…</option>
                  {members.filter((m) => !g.members.includes(m.user_id)).map((m) => <option key={m.user_id} value={m.user_id}>{personName(m)}</option>)}
                </select>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Card>
  )
}
