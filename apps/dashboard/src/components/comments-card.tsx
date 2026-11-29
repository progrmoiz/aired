// The Comments part of #page/<page id> (#page/<id>/comments opens it there):
// the owner's "Allow comments" switch, off by default, and the threads people
// left from the page's Comment button. Each shows who wrote it (with the
// email only the owner sees), the deck slide or quote it points at, its
// replies, and Reply / Resolve. Agents do the same with list_comments,
// reply_comment and resolve_comment.
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { getJson, mutate, readJson } from '@/lib/api'
import { relativeAge } from '@/lib/format'
import { cn } from '@/lib/utils'

type Author = { name: string; email: string | null; is_owner: boolean }
type Reply = { id: string; author: Author; body: string; created_at: string }
type Thread = {
  id: string
  status: 'open' | 'resolved'
  anchor: { slide: number | null; quote: string | null } | null
  author: Author
  body: string
  created_at: string
  resolved_at: string | null
  replies: Reply[]
}
type List = { allow_comments: boolean; counts: { open: number; resolved: number }; threads: Thread[] }

export function CommentsCard({ pageId }: { pageId: string }) {
  const [list, setList] = useState<List | null>(null)
  const [failed, setFailed] = useState(false)
  const [tab, setTab] = useState<'open' | 'resolved'>('open')
  const [saving, setSaving] = useState(false)
  const load = useCallback(() => {
    setFailed(false)
    getJson<List>(`/api/pages/${encodeURIComponent(pageId)}/comments?status=all`).then(setList).catch(() => setFailed(true))
  }, [pageId])
  useEffect(load, [load])

  async function toggle(next: boolean) {
    setSaving(true)
    try {
      const res = await mutate('PATCH', `/api/pages/${encodeURIComponent(pageId)}`, { allow_comments: next })
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not save. Try again.'))
        return
      }
      setList((l) => (l ? { ...l, allow_comments: data.allowComments === true } : l))
      toast.success(next ? 'Comments are on: the page has a Comment button' : 'Comments turned off')
    } catch {
      toast.error('Could not save. Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  /** A thread came back changed (a reply, resolved, reopened), or was deleted (null): swap it in and recount. */
  function swap(t: Thread | null, id: string) {
    setList((l) => {
      if (!l) return l
      const threads = t === null ? l.threads.filter((x) => x.id !== id) : l.threads.map((x) => (x.id === id ? t : x))
      const open = threads.filter((x) => x.status === 'open').length
      return { ...l, threads, counts: { open, resolved: threads.length - open } }
    })
  }

  const on = list?.allow_comments === true
  const shown = (list?.threads ?? []).filter((t) => t.status === tab)

  return (
    <Card className="gap-0 py-0">
      <div className="px-5 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm font-medium">Comments</p>
          {list && list.threads.length > 0 && (
            <div className="flex gap-1" role="tablist" aria-label="Which comments">
              {(['open', 'resolved'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={tab === s}
                  onClick={() => setTab(s)}
                  className={cn('h-7 rounded-md px-2.5 text-xs transition-colors', tab === s ? 'bg-tint font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}
                >
                  {s === 'open' ? 'Open' : 'Resolved'} <span className="tabular-nums text-subtle">{list.counts[s]}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <p className="text-xs text-subtle">
          Let people who can open the page leave comments, on a slide or on text they select. You and your agent read, answer and resolve them here, with <code className="text-[11px]">aired comments</code>, or <code className="text-[11px]">list_comments</code>.
        </p>
        {failed && (
          <p className="mt-3 text-xs text-muted-foreground">
            Could not load the comments. <button type="button" onClick={load} className="text-foreground underline-offset-4 hover:underline">Try again</button>
          </p>
        )}
        {list && list.threads.length > 0 && (
          <div className="mt-3 grid gap-2">
            {shown.length === 0 && <p className="py-3 text-center text-xs text-muted-foreground">{tab === 'open' ? 'Nothing open. All caught up.' : 'Nothing resolved yet.'}</p>}
            {shown.map((t) => <ThreadItem key={t.id} thread={t} onChange={swap} />)}
          </div>
        )}
        {list && list.threads.length === 0 && on && <p className="mt-3 text-xs text-muted-foreground">No comments yet. Share the link and they’ll show up here.</p>}
      </div>
      <label className="flex cursor-pointer items-start gap-3 border-t border-border px-5 py-3">
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-foreground"
          checked={on}
          disabled={list === null || saving}
          onChange={(e) => toggle(e.target.checked)}
        />
        <span className="min-w-0">
          <span className="block text-sm">Allow comments</span>
          <span className="block text-xs text-subtle">
            {on ? 'The page has a Comment button. Viewers give a name and an email; only you see the email.' : 'Off: no Comment button. Comments already left stay here.'}
          </span>
        </span>
      </label>
    </Card>
  )
}

/** A mailto: link to exactly this address: encoded, so nothing in it can add a subject, body or recipient. */
function mailto(email: string): string {
  return `mailto:${encodeURIComponent(email).replace(/%40/g, '@')}`
}

function Who({ author, at }: { author: Author; at: string }) {
  return (
    <p className="flex min-w-0 items-baseline gap-1.5 text-xs">
      <span className="truncate font-medium text-foreground">{author.name}</span>
      {author.is_owner ? <span className="rounded bg-tint px-1.5 text-[11px] text-muted-foreground">You</span> : author.email && <a href={mailto(author.email)} className="truncate text-subtle hover:text-foreground">{author.email}</a>}
      <span className="ml-auto shrink-0 text-subtle" title={new Date(at).toLocaleString()}>{relativeAge(at)}</span>
    </p>
  )
}

function ThreadItem({ thread: t, onChange }: { thread: Thread; onChange: (t: Thread | null, id: string) => void }) {
  const [replying, setReplying] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)

  async function send(path: string, body: unknown, done: string, method = 'POST') {
    setBusy(true)
    try {
      const res = await mutate(method, path, body)
      const data = await readJson(res)
      if (!res.ok) {
        toast.error(String(data.error ?? 'Could not save. Try again.'))
        return false
      }
      onChange(method === 'DELETE' ? null : (data as unknown as Thread), t.id)
      toast.success(done)
      return true
    } catch {
      toast.error('Could not save. Check your connection and try again.')
      return false
    } finally {
      setBusy(false)
    }
  }

  const base = `/api/comments/${encodeURIComponent(t.id)}`
  return (
    <div className={cn('rounded-lg border border-border px-3 py-2.5', t.status === 'resolved' && 'opacity-75')}>
      <Who author={t.author} at={t.created_at} />
      {t.anchor && (
        <p className="mt-1 flex flex-wrap gap-1 text-[11px] text-muted-foreground">
          {t.anchor.slide !== null && <span className="rounded bg-tint px-1.5 py-0.5">Slide {t.anchor.slide}</span>}
          {t.anchor.quote !== null && <span className="max-w-full truncate rounded bg-tint px-1.5 py-0.5 italic">“{t.anchor.quote}”</span>}
        </p>
      )}
      <p className="mt-1 text-sm break-words whitespace-pre-wrap">{t.body}</p>
      {t.replies.length > 0 && (
        <div className="mt-2 grid gap-2 border-l-2 border-border pl-3">
          {t.replies.map((r) => (
            <div key={r.id}>
              <Who author={r.author} at={r.created_at} />
              <p className="mt-0.5 text-sm break-words whitespace-pre-wrap">{r.body}</p>
            </div>
          ))}
        </div>
      )}
      {replying ? (
        <div className="mt-2 grid gap-2">
          <Textarea autoFocus value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} placeholder="Reply as the page’s owner. Everyone who can open the page sees it." className="min-h-16 text-sm" />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => { setReplying(false); setText('') }}>Cancel</Button>
            <Button size="sm" disabled={busy || text.trim() === ''} onClick={async () => { if (await send(`${base}/replies`, { body: text }, 'Reply posted')) { setReplying(false); setText('') } }}>Reply</Button>
          </div>
        </div>
      ) : (
        <div className="mt-1.5 flex gap-1">
          <Button size="xs" variant="ghost" onClick={() => setReplying(true)}>Reply</Button>
          {t.status === 'open'
            ? <Button size="xs" variant="ghost" disabled={busy} onClick={() => send(`${base}/resolve`, {}, 'Resolved')}>Resolve</Button>
            : <Button size="xs" variant="ghost" disabled={busy} onClick={() => send(`${base}/reopen`, {}, 'Reopened')}>Reopen</Button>}
          {confirming ? (
            <span className="ml-auto flex items-center gap-1">
              <span className="text-xs text-muted-foreground">Delete it and its replies for good?</span>
              <Button size="xs" variant="ghost" onClick={() => setConfirming(false)}>Keep</Button>
              <Button size="xs" variant="destructive" disabled={busy} onClick={() => send(base, undefined, 'Comment deleted', 'DELETE')}>Delete</Button>
            </span>
          ) : (
            <Button size="xs" variant="ghost" className="ml-auto text-muted-foreground" onClick={() => setConfirming(true)}>Delete</Button>
          )}
        </div>
      )}
    </div>
  )
}
