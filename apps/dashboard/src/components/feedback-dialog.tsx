// "Send feedback" from the account menu: a kind, a message and send. Posts to
// the same /api/feedback endpoint the CLI's `aired feedback` and the MCP
// send_feedback tool use, marked as written by a person on the dashboard.
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { SIGN_IN, mutate, readJson } from '@/lib/api'

export type FeedbackKind = 'idea' | 'bug' | 'friction'

const KINDS: { value: FeedbackKind; label: string }[] = [
  { value: 'idea', label: 'Idea' },
  { value: 'bug', label: 'Something broke' },
  { value: 'friction', label: 'Hard to use' },
]
const MIN = 10
const MAX = 2000

/** Sends one piece of feedback; answers its id, or throws with a message to show. */
export async function sendFeedback(kind: FeedbackKind, message: string): Promise<string> {
  const res = await mutate('POST', '/api/feedback', { kind, message, source: 'api', actor: 'person', client: 'dashboard' })
  const data = await readJson(res)
  if (res.status === 401) { window.location.href = SIGN_IN; throw new Error('Sign in again to send feedback.') }
  if (!res.ok || typeof data.id !== 'string') throw new Error((data.error as string) || 'Could not send feedback. Try again.')
  return data.id
}

export function FeedbackDialog({ open, onOpenChange, send = sendFeedback }: {
  open: boolean; onOpenChange: (open: boolean) => void
  send?: (kind: FeedbackKind, message: string) => Promise<string>
}) {
  const [kind, setKind] = useState<FeedbackKind>('idea')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sentId, setSentId] = useState<string | null>(null)

  const change = (o: boolean) => {
    if (busy) return
    if (!o) { setError(''); if (sentId) { setSentId(null); setMessage(''); setKind('idea') } }
    onOpenChange(o)
  }
  const length = message.trim().length
  const ok = length >= MIN && length <= MAX
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ok || busy) return
    setBusy(true); setError('')
    try {
      setSentId(await send(kind, message.trim()))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send feedback. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Send feedback</DialogTitle>
          <DialogDescription>Goes straight to the aired team, who read every one. It isn’t a support channel, so there’s no reply.</DialogDescription>
        </DialogHeader>
        {sentId ? (
          <>
            <p className="text-sm text-muted-foreground" role="status">Sent. Thanks for telling us. Your reference is <code className="font-mono text-[12.5px] text-foreground">{sentId}</code>.</p>
            <DialogFooter><Button onClick={() => change(false)}>Done</Button></DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="grid gap-4">
            <div className="grid gap-2">
              <span id="feedback-kind" className="text-sm font-medium">What is it?</span>
              <ToggleGroup aria-labelledby="feedback-kind" variant="segment" spacing={1} value={[kind]}
                onValueChange={(v) => { const next = v[0] as FeedbackKind | undefined; if (next) setKind(next) }}
                className="w-full rounded-xl bg-tint p-1">
                {KINDS.map((k) => <ToggleGroupItem key={k.value} value={k.value} className="flex-1">{k.label}</ToggleGroupItem>)}
              </ToggleGroup>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="feedback-message">Message</Label>
              <Textarea id="feedback-message" value={message} onChange={(e) => setMessage(e.target.value)} maxLength={MAX} rows={5} autoFocus
                placeholder="What happened, or what would make aired better for you?" className="min-h-28" aria-describedby="feedback-count" />
              <span id="feedback-count" className="text-xs text-subtle tabular-nums">{length < MIN ? `At least ${MIN} characters` : `${length} of ${MAX}`}</span>
            </div>
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => change(false)} disabled={busy}>Cancel</Button>
              <Button type="submit" disabled={!ok || busy}>{busy ? 'Sending…' : 'Send'}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
