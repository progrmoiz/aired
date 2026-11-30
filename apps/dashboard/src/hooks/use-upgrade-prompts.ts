// Upgrade prompts (Worker: lib/upgrade-prompts.ts). Only a signed-in Free
// account with billing on is ever eligible; the Worker decides, and caps each
// place at once a day and a week of quiet after "Not now". One request per
// dashboard load, shared by every prompt on the screen.
import { useEffect, useState } from 'react'
import { getJson, mutate } from '@/lib/api'

// live_pages and protected_pages: the Free plan's page limits, whose 402 is the prompt (counted as shown by the Worker).
export type PromptPlace = 'publish' | 'web_publish' | 'opens' | 'recipient_link' | 'cli' | 'live_pages' | 'protected_pages'
type PromptEvent = 'shown' | 'dismissed' | 'clicked' | 'alert_on'

export type PromptsState = {
  eligible: boolean
  places: Record<PromptPlace, { show: boolean }>
  /** As on the pricing page, from the Worker. */
  price: string
  /** The founding-offer line, when the owner has turned it on (FOUNDING_OFFER); null otherwise. */
  offer: string | null
}

let cache: Promise<PromptsState | null> | null = null

function load(): Promise<PromptsState | null> {
  if (cache === null) cache = getJson<PromptsState>('/api/upgrade-prompts').catch(() => null)
  return cache
}

/** Count an event. Fire and forget: a prompt never waits on its counter. */
export function promptEvent(place: PromptPlace, event: PromptEvent) {
  void mutate('POST', '/api/upgrade-prompts/events', { place, event }).catch(() => {})
}

/**
 * A prompt went on screen: count it, and note it here too, so the same place
 * doesn't show again in this tab today (the Worker holds the cap across tabs).
 */
export function markShown(place: PromptPlace) {
  void cache?.then((s) => { if (s) s.places[place] = { show: false } })
  promptEvent(place, 'shown')
}

/** "Not now": count it, and keep this place quiet (the Worker: for a week). */
export function dismissPrompt(place: PromptPlace) {
  void cache?.then((s) => { if (s) s.places[place] = { show: false } })
  promptEvent(place, 'dismissed')
}

/** "Get Pro" from a prompt: count the click, then the Plan page, which has the checkout button. */
export function goPro(place: PromptPlace) {
  promptEvent(place, 'clicked')
  window.location.hash = '#billing'
}

export function useUpgradePrompts(): PromptsState | null {
  const [state, setState] = useState<PromptsState | null>(null)
  useEffect(() => {
    let live = true
    void load().then((s) => { if (live) setState(s) })
    return () => { live = false }
  }, [])
  return state
}
