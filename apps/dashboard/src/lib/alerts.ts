// Alerts beyond email: Slack and webhook channels and the digest email
// (GET /api/me/alerts and friends, apps/worker/src/routes/alerts.ts).
import { mutate, readJson } from '@/lib/api'

export type AlertEvent = 'page.opened' | 'comment.created' | 'response.created' | 'page.accepted'

export type Channel = {
  id: string
  kind: 'slack' | 'webhook'
  name: string
  url_hint: string
  events: string[]
  status: 'active' | 'paused'
  paused_reason: string | null
  /** Added outside the website (API key, CLI, a connected app): Confirm turns it on. */
  awaiting_confirmation?: boolean
  failures: number
  signed: boolean
  created_at: string | null
  last_success_at: string | null
  last_failure_at: string | null
}

export type Digest = {
  frequency: 'off' | 'daily' | 'weekly'
  hour: number
  weekday: number
  timezone: string
  next_at: string | null
  last_sent_at: string | null
  email: string | null
}

export type AlertsOverview = {
  channels: Channel[]
  digest: Digest
  events: string[]
  plan: { channels: number; digest: boolean; digest_names: boolean; reading_map: boolean }
  upgrade_url: string | null
}

export type Delivery = { event_id: string; event: string; attempt: number; ok: boolean; status: number; error: string | null; ms: number; at: string | null }

export type TestResult = { ok: boolean; status: number; error: string | null; ms: number }

/** Plain words for each event, in the order the server lists them. */
export const EVENT_WORDS: Record<string, string> = {
  'page.opened': 'Someone opens a page',
  'comment.created': 'New comment',
  'response.created': 'New form response',
  'page.accepted': 'Someone accepts a page',
  ping: 'Test',
}

export const eventWords = (e: string) => EVENT_WORDS[e] ?? e

export type Result<T> = { ok: true; data: T } | { ok: false; status: number; code: string; message: string }

/** One alerts call: the parsed body, or the server's message in plain words. */
export async function alertsCall<T>(method: string, path: string, body?: unknown): Promise<Result<T>> {
  try {
    const res = method === 'GET' ? await fetch(path, { credentials: 'same-origin' }) : await mutate(method, path, body)
    const data = await readJson(res)
    if (res.ok) return { ok: true, data: data as T }
    if (res.status === 401) return { ok: false, status: 401, code: 'sign_in_required', message: 'You were signed out. Refresh the page to sign in again.' }
    const message = typeof data.error === 'string' && data.error ? data.error : 'Could not do that. Try again.'
    return { ok: false, status: res.status, code: typeof data.code === 'string' ? data.code : '', message }
  } catch {
    return { ok: false, status: 0, code: 'network', message: 'Could not reach aired. Check your connection and try again.' }
  }
}
