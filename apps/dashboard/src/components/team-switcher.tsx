// The live workspace switcher, next to the logo: your personal workspace and
// each team you're in (lib/workspaces.ts). Switching reloads the pages for
// that workspace; new publishes go there. Also the way to make a team and to
// accept an invite link someone sent you.
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { CheckIcon, ChevronsUpDownIcon, PlusIcon, TicketIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ROLE_NAMES, type Workspace, acceptInvite, createWorkspace, lookupInvite } from '@/lib/workspaces'
import { cn } from '@/lib/utils'

const TONES = [
  'bg-gradient-to-br from-amber-300 to-orange-500 text-orange-950',
  'bg-gradient-to-br from-emerald-300 to-teal-600 text-teal-950',
  'bg-gradient-to-br from-sky-300 to-indigo-500 text-indigo-950',
  'bg-gradient-to-br from-rose-300 to-pink-600 text-pink-950',
]
const PERSONAL_TONE = 'bg-gradient-to-br from-(--aired-avatar-from) to-(--aired-avatar-to) text-(--aired-avatar-text)'

function toneOf(w: Workspace): string {
  if (w.kind === 'personal') return PERSONAL_TONE
  let h = 0
  for (const ch of w.slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return TONES[h % TONES.length]!
}

function Mark({ ws, className }: { ws: Workspace; className?: string }) {
  return <span aria-hidden="true" className={cn('grid size-6 shrink-0 place-items-center rounded-md text-xs font-bold', toneOf(ws), className)}>{(ws.name.trim()[0] ?? '·').toUpperCase()}</span>
}

export function TeamSwitcher({ workspaces, current, personalName, onChange, onJoined }: {
  workspaces: Workspace[]; current: string; personalName: string; onChange: (id: string) => void; onJoined: (ws: Workspace) => void
}) {
  const [creating, setCreating] = useState(false)
  const [joining, setJoining] = useState(false)
  const shown = workspaces.map((w) => (w.kind === 'personal' ? { ...w, name: personalName } : w))
  const ws = shown.find((w) => w.id === current) ?? shown[0]!
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger render={<Button variant="ghost" className="h-9 max-w-[52vw] gap-2 rounded-lg px-1.5 sm:max-w-none" aria-label={`Workspace: ${ws.name}. Switch workspace`} />}>
          <Mark ws={ws} />
          <span className="truncate text-sm font-medium text-foreground">{ws.name}</span>
          <ChevronsUpDownIcon className="text-subtle" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72 rounded-xl p-1.5 shadow-pop">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs text-subtle">Workspaces</DropdownMenuLabel>
            {shown.map((w) => (
              <DropdownMenuItem key={w.id} onClick={() => onChange(w.id)} className="gap-2.5 rounded-lg px-2 py-2">
                <Mark ws={w} className="size-8 rounded-lg text-sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">{w.name}</span>
                  <span className="block text-xs text-subtle">{w.kind === 'personal' ? 'Personal' : `Team · ${ROLE_NAMES[w.role]}`}</span>
                </span>
                {w.id === ws.id && <CheckIcon className="text-foreground" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="rounded-lg px-2 py-2" onClick={() => setCreating(true)}><PlusIcon />Create a team workspace</DropdownMenuItem>
          <DropdownMenuItem className="rounded-lg px-2 py-2" onClick={() => setJoining(true)}><TicketIcon />Join with an invite link</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateTeamDialog open={creating} onOpenChange={setCreating} onCreated={(w) => { setCreating(false); onJoined(w) }} />
      <JoinDialog open={joining} onOpenChange={setJoining} token={null} onJoined={(w) => { setJoining(false); onJoined(w) }} />
    </>
  )
}

function CreateTeamDialog({ open, onOpenChange, onCreated }: { open: boolean; onOpenChange: (o: boolean) => void; onCreated: (w: Workspace) => void }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const w = await createWorkspace(name.trim())
      toast.success(`Created ${w.name}`)
      setName('')
      onCreated(w)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-2xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create a team workspace</DialogTitle>
          <DialogDescription>Pages you publish there belong to the team. You'll be its Owner; invite people next.</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); if (name.trim()) void submit() }} className="grid gap-2">
          <Label htmlFor="team-name">Team name</Label>
          <Input id="team-name" value={name} maxLength={60} placeholder="Acme Design" onChange={(e) => setName(e.target.value)} autoFocus />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter className="mt-2">
            <Button type="submit" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create workspace'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Accept an invite: from a link opened in this browser (`token`), or one pasted here. */
export function JoinDialog({ open, onOpenChange, token: given, onJoined }: { open: boolean; onOpenChange: (o: boolean) => void; token: string | null; onJoined: (w: Workspace) => void }) {
  const [pasted, setPasted] = useState('')
  const [info, setInfo] = useState<{ workspace: string; role: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const token = given ?? (/#join=(at_[A-Za-z0-9_-]+)/.exec(pasted)?.[1] ?? (pasted.trim().startsWith('at_') ? pasted.trim() : null))
  const check = async () => {
    if (!token) return
    setBusy(true)
    setError('')
    try {
      const r = await lookupInvite(token)
      setInfo({ workspace: r.workspace, role: ROLE_NAMES[r.role] })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const join = async () => {
    if (!token) return
    setBusy(true)
    setError('')
    try {
      const r = await acceptInvite(token)
      if (r.workspace) {
        toast.success(`You joined ${r.workspace.name}`)
        onJoined(r.workspace)
      }
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  // A link opened in this browser: say what it's for straight away.
  useEffect(() => {
    if (open && given) void check()
  }, [open, given]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { setInfo(null); setError(''); setPasted('') } onOpenChange(o) }}>
      <DialogContent className="rounded-2xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{info ? `Join ${info.workspace}` : 'Join a team'}</DialogTitle>
          <DialogDescription>{info ? `You'll join as ${info.role === 'Admin' ? 'an' : 'a'} ${info.role}.` : 'Paste the invite link someone sent you.'}</DialogDescription>
        </DialogHeader>
        {!given && !info && (
          <div className="grid gap-2">
            <Label htmlFor="invite-link">Invite link</Label>
            <Input id="invite-link" value={pasted} placeholder="https://aired.sh/dashboard#join=…" onChange={(e) => setPasted(e.target.value)} />
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          {info
            ? <Button onClick={() => void join()} disabled={busy}>{busy ? 'Joining…' : 'Join'}</Button>
            : <Button onClick={() => void check()} disabled={busy || !token}>{busy ? 'Checking…' : 'Continue'}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
