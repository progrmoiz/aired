// The design system editor's Sharing card (routes/design-systems.ts, the
// /people endpoints): invite people by email as viewers or editors, change or
// remove each, turn "Anyone with the link" on or off (and whether link
// visitors may comment), and copy the link. Owners and a team's Admins
// change it; editors see who has access.

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BookOpenIcon, ChevronDownIcon, GlobeIcon, LockKeyholeIcon, UsersIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { CopyRow } from '@/components/common'
import { NativeSelect } from '@/components/sources/fields'
import { Section } from '@/components/design-system/fields'
import { dsCall, dsPath, type FullSystem, type People, type PersonRole } from '@/lib/design-systems'

const ROLE_NAMES: Record<PersonRole, string> = { viewer: 'Can view', editor: 'Can edit' }

function RolePicker({ email, value, disabled, onChange, onRemove }: { email: string; value: PersonRole; disabled: boolean; onChange: (r: PersonRole) => void; onRemove: () => void }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button variant="ghost" size="sm" className="h-8 gap-1 px-2.5 text-sm text-muted-foreground" disabled={disabled} aria-label={`${email}: ${ROLE_NAMES[value]}`} />}>
        <span className="text-foreground">{ROLE_NAMES[value]}</span><ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44 rounded-xl p-1.5 shadow-pop">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => { if (v !== value) onChange(v as PersonRole) }}>
          <DropdownMenuRadioItem value="viewer" className="rounded-lg px-2 py-1.5">Can view</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="editor" className="rounded-lg px-2 py-1.5">Can edit</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" className="rounded-lg px-2 py-1.5" onClick={onRemove}>Remove access</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function SharingCard({ system, path, canAdmin, onChanged }: {
  system: FullSystem
  /** The system's API path name: its slug, or ds_<id> when reached by reference. */
  path: string
  canAdmin: boolean
  /** The server changed the share mode: reload the system so its badges follow. */
  onChanged: () => void
}) {
  const [data, setData] = useState<People | null>(null)
  const [failed, setFailed] = useState(false)
  const [emails, setEmails] = useState('')
  const [role, setRole] = useState<PersonRole>('viewer')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    const r = await dsCall<People>('GET', dsPath(path, '/people'))
    if (!r.ok) { setFailed(true); return }
    setFailed(false)
    setData(r.data)
  }, [path])
  useEffect(() => { void load() }, [load])

  const apply = (next: People, modeChanged: boolean) => {
    setData(next)
    if (modeChanged) onChanged()
  }

  const invite = async (e: React.FormEvent) => {
    e.preventDefault()
    if (emails.trim() === '') return
    setBusy(true); setError('')
    const r = await dsCall<People & { added: string[]; emailed: string[]; not_emailed: string[]; not_added: string[] }>('POST', dsPath(path, '/people'), { emails, role })
    setBusy(false)
    if (!r.ok) { setError(r.message); return }
    setEmails('')
    apply(r.data, r.data.share !== data?.share)
    const sent = r.data.emailed.length
    toast.success(sent > 0 ? `Shared. We emailed ${sent === 1 ? r.data.emailed[0] : `${sent} people`} a link.` : 'Shared. Send them the link: they sign in with that email.')
    if (r.data.not_added.length > 0) toast.error(`${r.data.not_added.length} didn’t fit: a design system can be shared with ${r.data.limit} people.`)
  }

  const change = async (email: string, next: PersonRole) => {
    setBusy(true)
    const r = await dsCall<People>('PATCH', dsPath(path, '/people'), { email, role: next })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    apply(r.data, false)
  }

  const remove = async (email: string) => {
    setBusy(true)
    const r = await dsCall<People>('DELETE', dsPath(path, '/people'), { email })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    apply(r.data, r.data.share !== data?.share)
    toast.success(`${email} can’t open it any more`)
  }

  const setLink = async (on: boolean) => {
    setBusy(true)
    const r = await dsCall<{ system: FullSystem }>('PATCH', dsPath(path), { share: on ? 'link' : 'people' })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    toast.success(on ? 'Anyone with the link can view the brand book' : 'The link is off; the old link stops working')
    onChanged()
    void load()
  }

  const setLinkComments = async (on: boolean) => {
    setBusy(true)
    const r = await dsCall<{ system: FullSystem }>('PATCH', dsPath(path), { link_comments: on })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    void load()
  }

  const linkOn = data?.share === 'link'
  const mode = data?.share ?? system.share
  const ModeIcon = mode === 'link' ? GlobeIcon : mode === 'people' ? UsersIcon : LockKeyholeIcon

  return (
    <Section title="Sharing" description="The brand book is a page with the README, tokens, logos and component previews. Editors can also change the system through the API, the CLI and their AI tools.">
      <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <ModeIcon className="size-4 shrink-0" aria-hidden="true" />
        {mode === 'link' ? 'Anyone with the link can view it, and the people below.' : mode === 'people' ? 'Only you and the people below.' : system.owner?.kind === 'workspace' ? 'Only your team.' : 'Only you.'}
      </p>

      {canAdmin && (
        <form onSubmit={invite} className="grid gap-2">
          <label htmlFor="ds-invite" className="text-sm font-medium">Invite people by email</label>
          <div className="flex min-w-0 gap-2">
            <Input id="ds-invite" value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="name@client.com, @client.com" autoComplete="off" spellCheck={false} className="min-w-0 flex-1" />
            <NativeSelect aria-label="Role for the people you invite" value={role} onChange={(e) => setRole(e.target.value as PersonRole)} className="w-28 shrink-0">
              <option value="viewer">Can view</option>
              <option value="editor">Can edit</option>
            </NativeSelect>
          </div>
          {error && <p className="text-[13px] text-destructive" role="alert">{error}</p>}
          <Button type="submit" size="sm" className="w-fit" disabled={busy || emails.trim() === ''}>{busy ? 'Sharing…' : 'Share'}</Button>
        </form>
      )}

      {failed && <p className="text-[13px] text-subtle">Couldn’t load who has access. <button type="button" className="underline underline-offset-2" onClick={() => void load()}>Try again</button></p>}
      {data !== null && data.people.length > 0 && (
        <div className="grid gap-1">
          <p className="text-sm font-medium">People with access</p>
          <ul className="grid divide-y divide-border rounded-lg border border-border">
            {data.people.map((p) => (
              <li key={p.email} className="flex min-w-0 items-center gap-2 py-1 pr-1 pl-3">
                <span className="min-w-0 flex-1 truncate text-[13px]" title={p.email}>{p.email.startsWith('@') ? `Everyone at ${p.email.slice(1)}` : p.email}</span>
                {canAdmin
                  ? <RolePicker email={p.email} value={p.role} disabled={busy} onChange={(r) => change(p.email, r)} onRemove={() => remove(p.email)} />
                  : <span className="px-2.5 text-[13px] text-muted-foreground">{ROLE_NAMES[p.role]}</span>}
              </li>
            ))}
          </ul>
          {mode === 'private' && <p className="text-[13px] text-subtle">Sharing is off, so these people can’t open it until you share again.</p>}
        </div>
      )}

      {canAdmin && (
        <div className="grid gap-2 rounded-lg bg-tint px-3 py-2.5">
          <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
            <span><span className="font-medium">Anyone with the link</span><span className="block text-[12px] text-subtle">Can view it, read-only. Turning it off ends the link.</span></span>
            <input type="checkbox" role="switch" aria-label="Anyone with the link can view it" className="size-4 accent-[var(--color-mark,#1971c2)]" checked={linkOn} disabled={busy || data === null} onChange={(e) => void setLink(e.target.checked)} />
          </label>
          {linkOn && (
            <label className="flex cursor-pointer items-center justify-between gap-3 text-sm">
              <span><span className="font-medium">Anyone with the link can comment</span><span className="block text-[12px] text-subtle">They give a name and an email. Off: they read comments only.</span></span>
              <input type="checkbox" role="switch" aria-label="Anyone with the link can comment" className="size-4 accent-[var(--color-mark,#1971c2)]" checked={data?.link_comments ?? false} disabled={busy} onChange={(e) => void setLinkComments(e.target.checked)} />
            </label>
          )}
        </div>
      )}
      {linkOn && data?.share_url
        ? <CopyRow text={data.share_url} label="Copy the brand book link" />
        : data !== null && <CopyRow text={data.book_url} label="Copy the link for the people above" />}
      <Button variant="ghost" size="sm" className="w-fit" nativeButton={false} render={<a href={system.book_url} target="_blank" rel="noopener noreferrer" />}><BookOpenIcon />Open the brand book</Button>
    </Section>
  )
}
