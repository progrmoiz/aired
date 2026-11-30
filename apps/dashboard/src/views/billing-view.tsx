import { useState } from 'react'
import { StarIcon, UsersIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { ViewHeader } from '@/components/common'
import type { usePlan } from '@/hooks/use-plan'
import { mutate, readJson } from '@/lib/api'
import { cn } from '@/lib/utils'

const ROWS: [string, string, string][] = [
  ['Who opened it', 'Total opens, an email on the first open, names on 1 recipient link per page', 'Each person by checked email: when, how long, which slides, every visit'],
  ['Recipient links (a link per person)', '1 per page', '200 per page'],
  ['Email alerts', 'First open', 'Every visit, or when one person opens'],
  ['aired badge on your pages', 'Shown', 'Off'],
  ['Pages that never expire', '25', 'Unlimited'],
  ['Password-protected pages', '3', 'Unlimited'],
  ['Brand kits and design systems', '1 design system', 'Brand kits and 10 design systems'],
  ['Biggest page', '2 MB', '10 MB'],
  ['Your own domain', '—', 'Soon'],
  ['Views by day, country and source', 'Total views', 'Yes'],
  ['Price', '$0', '$108 a year, or $12 a month'],
]

type WaitState = { state: 'idle' | 'pending' | 'done' | 'error'; message: string }

/** Team isn't built yet: one click puts the account's email on the waitlist. */
function TeamWaitlist() {
  const [wait, setWait] = useState<WaitState>({ state: 'idle', message: '' })
  const join = async () => {
    setWait({ state: 'pending', message: '' })
    try {
      const res = await mutate('POST', '/api/billing/team-waitlist', {})
      const data = await readJson(res)
      if (res.ok) return setWait({ state: 'done', message: "You're on the list. We'll email you when Team opens." })
      const msg = typeof data.error === 'string' ? data.error : ''
      setWait({ state: 'error', message: res.status === 429 ? 'Too many tries. Try again in an hour.' : msg || "Couldn't add you. Try again." })
    } catch {
      setWait({ state: 'error', message: "Couldn't add you. Try again." })
    }
  }
  return (
    <Card className="gap-3 px-5 py-5" aria-label="Team plan">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-input bg-background"><UsersIcon className="size-[18px]" /></span>
        <div className="min-w-[200px] flex-1">
          <p className="text-[15px] font-medium">Team · $49 a month, or $39 billed yearly</p>
          <p className="text-[13px] text-subtle">Flat for 5 editors, +$10 per extra editor. Viewers always free. A shared workspace, roles and company sign-in for viewers. Not open yet.</p>
        </div>
        <Button variant="outline" size="lg" onClick={join} disabled={wait.state === 'pending' || wait.state === 'done'} aria-busy={wait.state === 'pending' || undefined}>
          {wait.state === 'pending' ? 'Adding you…' : wait.state === 'done' ? 'On the waitlist' : 'Join the waitlist'}
        </Button>
      </div>
      {wait.message && (
        <p className={cn('pl-14 text-[12.5px] max-sm:pl-0', wait.state === 'error' ? 'text-destructive' : 'text-subtle')} role={wait.state === 'error' ? 'alert' : 'status'}>{wait.message}</p>
      )}
    </Card>
  )
}

export function BillingView({ plan, runPlanAction, planButtonLabel }: ReturnType<typeof usePlan>) {
  return (
    <div className="grid min-w-0 gap-5">
      <ViewHeader title="Plan & billing" description="Your plan, and what Pro adds. People you send links to never pay." />

      <Card className="gap-3 px-5 py-5" aria-label="Your plan" aria-live="polite">
        {!plan.loaded ? (
          <div className="flex items-center gap-4"><Skeleton className="size-10 rounded-lg" /><div className="grid gap-2"><Skeleton className="h-4 w-40" /><Skeleton className="h-3 w-64" /></div></div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
              <span className={cn('grid size-10 shrink-0 place-items-center rounded-lg border border-input bg-background', plan.isPro && 'text-ok')}><StarIcon className="size-[18px]" /></span>
              <div className="min-w-[200px] flex-1">
                <p className="text-[15px] font-medium">{plan.label}</p>
                {plan.detail && <p className="text-[13px] text-subtle">{plan.detail}</p>}
              </div>
              {plan.mode && (
                <Button
                  variant={plan.mode === 'checkout' ? 'default' : 'outline'}
                  size="lg"
                  onClick={runPlanAction}
                  disabled={plan.state === 'pending'}
                  aria-busy={plan.state === 'pending' || undefined}
                >
                  {planButtonLabel}
                </Button>
              )}
            </div>
            {plan.mode === 'checkout' && plan.founding && (
              <p className="pl-14 text-[13px] max-sm:pl-0"><span className="font-medium">Founding: ${plan.founding.price} first year</span>, {plan.founding.left} of {plan.founding.cap} left. Yearly, renews at ${plan.founding.renews}.</p>
            )}
            {plan.mode === 'checkout' && <p className="pl-14 text-[12.5px] text-subtle max-sm:pl-0">Renews automatically until you cancel. Cancel anytime in Manage billing.</p>}
            {plan.state === 'error' && <p className="pl-14 text-[12.5px] text-destructive max-sm:pl-0" role="alert">{plan.error}</p>}
          </>
        )}
      </Card>

      <Card className="gap-0 overflow-hidden py-0">
        <table className="w-full text-sm">
          <caption className="sr-only">Free and Pro compared</caption>
          <thead>
            <tr className="bg-white/[0.02] text-left text-xs text-muted-foreground">
              <th scope="col" className="px-5 py-3 font-medium"><span className="sr-only">Feature</span></th>
              <th scope="col" className="px-3 py-3 font-medium">Free</th>
              <th scope="col" className="px-3 py-3 font-medium text-foreground">Pro</th>
            </tr>
          </thead>
          <tbody>
            {ROWS.map(([f, free, pro]) => (
              <tr key={f} className="border-t border-border">
                <th scope="row" className="px-5 py-3 text-left font-normal text-muted-foreground">{f}</th>
                <td className="px-3 py-3 text-subtle">{free}</td>
                <td className="px-3 py-3 font-medium">{pro}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {plan.loaded && plan.enabled && <TeamWaitlist />}
      <p className="text-[13px] text-subtle">
        Cancel anytime and keep Pro to the end of the period.{' '}
        <a className="text-muted-foreground underline decoration-input underline-offset-4 hover:text-foreground" href="/refunds">14-day refund</a> ·{' '}
        <a className="text-muted-foreground underline decoration-input underline-offset-4 hover:text-foreground" href="/pricing">Compare all plans</a> ·{' '}
        <a className="text-muted-foreground underline decoration-input underline-offset-4 hover:text-foreground" href="/terms">Terms</a>
      </p>
    </div>
  )
}
