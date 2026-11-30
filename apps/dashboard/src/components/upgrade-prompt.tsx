// The upgrade prompt's frame: a quiet tinted box with the message, the price
// as the pricing page states it, "Get Pro" and "Not now". Only rendered for an
// account the Worker says is eligible (signed in, Free, billing on), at most
// once a day per place. No timers, no countdowns, nothing pre-ticked.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { SparklesIcon, XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { dismissPrompt, goPro, markShown, useUpgradePrompts, type PromptPlace, type PromptsState } from '@/hooks/use-upgrade-prompts'
import { cn } from '@/lib/utils'

/**
 * Whether this place's prompt is on screen now. It decides once, when the
 * answer arrives, and counts the showing then; it stays put for the life of
 * the component, so counting it doesn't make it vanish.
 */
export function usePromptVisible(place: PromptPlace, enabled = true): { visible: boolean; hide: () => void; prompts: PromptsState | null } {
  const prompts = useUpgradePrompts()
  const [visible, setVisible] = useState(false)
  const decided = useRef(false)
  useEffect(() => {
    if (!enabled || decided.current || prompts === null) return
    decided.current = true
    if (prompts.eligible && prompts.places[place]?.show) {
      setVisible(true)
      markShown(place)
    }
  }, [enabled, place, prompts])
  return { visible, hide: () => setVisible(false), prompts }
}

export function UpgradePrompt({ place, prompts, title, children, onDismiss, className }: {
  place: PromptPlace
  prompts: PromptsState
  title: ReactNode
  children?: ReactNode
  onDismiss: () => void
  className?: string
}) {
  return (
    <section aria-label="Pro" className={cn('relative rounded-xl border border-hairline bg-tint px-4 py-3 pr-10', className)} data-upgrade-prompt={place}>
      <p className="flex items-center gap-2 text-sm font-medium"><SparklesIcon className="size-4 text-muted-foreground" />{title}</p>
      {children && <div className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{children}</div>}
      <p className="mt-1 text-xs text-subtle">Pro is {prompts.price}.{prompts.offer ? ` ${prompts.offer}` : ''}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => goPro(place)}>Get Pro</Button>
        <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => { dismissPrompt(place); onDismiss() }}>Not now</Button>
      </div>
      <button type="button" aria-label="Dismiss" onClick={() => { dismissPrompt(place); onDismiss() }}
        className="absolute top-2.5 right-2.5 grid size-6 place-items-center rounded-md text-subtle hover:bg-background hover:text-foreground">
        <XIcon className="size-3.5" />
      </button>
    </section>
  )
}
