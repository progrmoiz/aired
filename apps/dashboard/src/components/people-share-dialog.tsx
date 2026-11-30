// The live Share dialog (Phase 10), like Google Docs or Notion: add people,
// groups, the whole team or a guest email at a level, change or remove each,
// and pick general access (only the people above, or anyone with the link).
// Calls GET/POST/DELETE /api/pages/:id/shares and PUT .../general-access; the
// API enforces Full access and the Viewer/guest cap. The link's PIN, expiry
// and view limit stay on the page's "Who can open it" card.
import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ChevronDownIcon, GlobeIcon, LockKeyholeIcon, UsersIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { CopyButton } from '@/components/common'
import { PersonAvatar } from '@/components/person'
import {
  LEVEL_NAMES, type Group, type Level, type Member, type Shares,
  getShares, listGroups, listMembers, personName, setGeneralAccess, share, unshare,
} from '@/lib/workspaces'
import { cn } from '@/lib/utils'

const ALL_LEVELS: Level[] = ['view', 'comment', 'edit', 'full']
const GUEST_LEVELS: Level[] = ['view', 'comment']

function LevelPicker({ label, value, levels, onChange, onRemove }: { label: string; value: Level; levels: Level[]; onChange: (l: Level) => void; onRemove?: () => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button variant="ghost" size="sm" className="h-8 gap-1 px-2.5 text-sm text-muted-foreground" aria-label={`${label}: ${LEVEL_NAMES[value]}`} />}>
        <span className="text-foreground">{LEVEL_NAMES[value]}</span><ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 rounded-xl p-1.5 shadow-pop">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => { if (v !== value) onChange(v as Level) }}>
          {levels.map((l) => <DropdownMenuRadioItem key={l} value={l} className="rounded-lg px-2 py-1.5">{LEVEL_NAMES[l]}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {onRemove && <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" className="rounded-lg px-2 py-1.5" onClick={onRemove}>Remove access</DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function PeopleShareDialog({ open, onOpenChange, pageId, url }: { open: boolean; onOpenChange: (o: boolean) => void; pageId: string; url: string }) {
  const [data, setData] = useState<Shares | null>(null)
  const [members, setMembers] = useState<Member[]>([])
  const [groups, setGroups] = useState<Group[]>([])
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState<Level>('view')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const s = await getShares(pageId)
      setData(s)
      if (s.page.workspace !== 'personal') {
        const [m, g] = await Promise.all([listMembers(s.page.workspace), listGroups(s.page.workspace)])
        setMembers(m.members)
        setGroups(g.groups)
      }
    } catch {
      setError("You can't change who this page is shared with, or it couldn't be loaded.")
    }
  }, [pageId])
  useEffect(() => { if (open) void load() }, [open, load])

  const team = data !== null && data.page.workspace !== 'personal'
  const canShare = data?.your_level === 'full'
  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!team || q === '') return []
    const taken = new Set(data!.shares.map((s) => s.to))
    const out: Array<{ to: string; label: string; detail: string }> = []
    if (!taken.has('workspace') && `everyone ${data!.page.workspace_name ?? ''}`.toLowerCase().includes(q)) out.push({ to: 'workspace', label: `Everyone at ${data!.page.workspace_name}`, detail: 'The whole team' })
    for (const g of groups) if (!taken.has(`group:${g.id}`) && g.name.toLowerCase().includes(q)) out.push({ to: `group:${g.id}`, label: g.name, detail: `Group · ${g.members.length} people` })
    for (const m of members) if (!taken.has(`user:${m.user_id}`) && `${m.name ?? ''} ${m.email ?? ''}`.toLowerCase().includes(q)) out.push({ to: `user:${m.user_id}`, label: personName(m), detail: m.email ?? '' })
    return out.slice(0, 6)
  }, [query, team, data, groups, members])

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try {
      await fn()
      toast.success(done)
      await load()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const add = (to: string, label: string) => run(async () => { await share(pageId, to, level); setQuery('') }, `Shared with ${label}`)
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(query.trim())

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 rounded-2xl p-0 shadow-pop sm:max-w-[560px]">
        <DialogHeader className="px-6 pt-6 pb-4">
          <DialogTitle className="text-lg font-medium tracking-tight">Share “{data?.page.title || 'Untitled'}”</DialogTitle>
          <DialogDescription className="text-sm">{team ? `In ${data!.page.workspace_name}` : 'In your personal workspace'}</DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="px-6 pb-4 text-sm text-destructive">{error}</p>}
        {data && (
          <>
            {canShare && (
              <div className="px-6">
                <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (suggestions[0]) void add(suggestions[0].to, suggestions[0].label); else if (isEmail) void add(query.trim(), query.trim()) }}>
                  <div className="relative flex-1">
                    <Input aria-label={team ? 'Add people, groups or emails' : 'Add emails'} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={team ? 'Add people, groups or emails' : 'Add an email'} className="h-10 rounded-xl" autoComplete="off" />
                    {suggestions.length > 0 && (
                      <ul role="listbox" className="absolute inset-x-0 top-11 z-10 grid rounded-xl border border-border bg-popover p-1 shadow-pop">
                        {suggestions.map((sug) => (
                          <li key={sug.to}><button type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-tint" onClick={() => void add(sug.to, sug.label)}>
                            <span className="flex-1 truncate">{sug.label}</span><span className="truncate text-xs text-subtle">{sug.detail}</span>
                          </button></li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <LevelPicker label="New people can" value={level} levels={ALL_LEVELS} onChange={setLevel} />
                  <Button type="submit" className="h-10 rounded-xl px-4" disabled={busy || (!isEmail && suggestions.length === 0)}>Share</Button>
                </form>
                <p className="mt-2 text-xs text-subtle">Emails outside the team join as guests: they see only this page, open it with a one-time code and can get at most Can comment. Viewers are capped the same way.</p>
              </div>
            )}

            <section aria-label="Who has access" className="px-6 pt-5">
              <h3 className="text-xs font-medium text-subtle">Who has access</h3>
              <ul className="mt-1.5 grid">
                {data.shares.length === 0 && <li className="py-2 text-sm text-subtle">Only {team ? "the team's Owners and Admins, and whoever published it" : 'you'}.</li>}
                {data.shares.map((s) => (
                  <li key={s.to} className="flex items-center gap-3 py-1.5">
                    {s.type === 'workspace' || s.type === 'group'
                      ? <span className="grid size-8 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground"><UsersIcon className="size-4" /></span>
                      : <PersonAvatar name={s.label} />}
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-sm font-medium"><span className="truncate">{s.label}</span>{s.type === 'guest' && <Badge variant="warn" className="h-5 px-2 text-[11px]">Guest</Badge>}</span>
                      <span className="block truncate text-xs text-subtle">
                        {s.type === 'group' ? `Group · ${s.members ?? 0} people` : s.type === 'workspace' ? 'Everyone in the team' : s.email ?? ''}
                        {s.expires_at ? ` · until ${new Date(s.expires_at).toLocaleDateString()}` : ''}
                      </span>
                    </span>
                    {canShare
                      ? <LevelPicker label={`${s.label} can`} value={s.level} levels={s.type === 'guest' ? GUEST_LEVELS : ALL_LEVELS}
                          onChange={(l) => void run(() => share(pageId, s.to, l), `${s.label}: ${LEVEL_NAMES[l]}`)}
                          onRemove={() => void run(() => unshare(pageId, s.to), `Removed ${s.label}`)} />
                      : <span className="px-2.5 text-sm text-subtle">{LEVEL_NAMES[s.level]}</span>}
                  </li>
                ))}
              </ul>
            </section>

            <Separator className="mt-4" />
            <section aria-label="General access" className="px-6 pt-4 pb-2">
              <h3 className="text-xs font-medium text-subtle">General access</h3>
              <div className="mt-1.5 grid gap-1">
                {([
                  { id: 'restricted', label: 'Only people above', detail: team ? 'Members sign in; guests confirm their email with a code' : 'Guests confirm their email with a code', Icon: LockKeyholeIcon },
                  { id: 'link', label: 'Anyone with the link', detail: 'No sign-in. Add a PIN, an end date or a view limit on the page', Icon: GlobeIcon },
                ] as const).map((g) => {
                  const on = (data.general_access === 'restricted') === (g.id === 'restricted')
                  return (
                    <button key={g.id} type="button" disabled={!canShare || busy || on} aria-pressed={on}
                      onClick={() => void run(() => setGeneralAccess(pageId, g.id), g.id === 'restricted' ? 'Only the people above can open it now' : 'Anyone with the link can open it now')}
                      className={cn('flex w-full items-center gap-3 rounded-xl p-2 text-left transition-colors', on ? 'bg-tint' : 'hover:bg-tint', !canShare && 'cursor-default')}>
                      <span className={cn('grid size-9 shrink-0 place-items-center rounded-full', g.id === 'link' && on ? 'bg-ok/15 text-ok' : 'bg-secondary text-muted-foreground')}><g.Icon className="size-4" /></span>
                      <span className="min-w-0 flex-1"><span className="block text-sm font-medium">{g.label}</span><span className="block truncate text-xs text-subtle">{g.detail}</span></span>
                    </button>
                  )
                })}
              </div>
            </section>

            <div className="mt-3 flex items-center gap-2 border-t border-hairline bg-tint px-6 py-4">
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-hairline-strong bg-background py-1 pr-1 pl-3">
                <span className="min-w-0 flex-1 truncate font-mono text-xs">{url.replace(/^https?:\/\//, '')}</span>
                <CopyButton text={url} label="Copy link" ariaLabel="Copy link" variant="secondary" className="bg-primary text-primary-foreground hover:bg-primary/85" />
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
