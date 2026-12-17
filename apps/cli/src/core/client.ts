import { randomUUID } from 'node:crypto'
import { USER_AGENT } from '../lib/constants.js'
import { agentHeaders } from '../lib/agent.js'
import { AUTH_HEADER, CSRF_HEADER } from '@aired/core'
import type { User } from '@aired/core'
import type { PublishResult, PageInfo, PageDetails, FeedbackResult, CheckReport, PdfExport, PageExport, OwnPage, PageSource, OEmbed, CommentList, CommentThread } from './types.js'
import type { PageContent } from './markdown.js'
import { WORKSPACE_HEADER, workspaceHeaderValue } from '../lib/workspace-store.js'

/**
 * An API key from AIRED_API_KEY (for CI and agents), or null. When set, it's
 * sent as Authorization: Bearer and publishes go to the key's account.
 */
export function apiKeyFromEnv(): string | null {
  const raw = process.env['AIRED_API_KEY']
  if (raw === undefined) return null
  // Accept a value pasted with its "Bearer " prefix.
  const key = raw.trim().replace(/^bearer\s+/i, '')
  if (key === '') {
    // An unset CI secret: refuse rather than publish anonymously.
    throw new Error('AIRED_API_KEY is set but empty. Set it to your aired_sk_ key, or unset it to publish without one.')
  }
  if (!key.startsWith('aired_sk_')) {
    throw new Error('AIRED_API_KEY must be an aired API key starting with aired_sk_ (create one under API keys in the dashboard).')
  }
  return key
}

function addApiKey(headers: Record<string, string>): Record<string, string> {
  const key = apiKeyFromEnv()
  if (key !== null) headers['Authorization'] = `Bearer ${key}`
  return addWorkspace(headers, key !== null)
}

/** The workspace this command acts in (`aired workspace use`, AIRED_WORKSPACE): lib/workspace-store.ts. */
function addWorkspace(headers: Record<string, string>, usingApiKey: boolean): Record<string, string> {
  const ws = workspaceHeaderValue(usingApiKey)
  if (ws !== null) headers[WORKSPACE_HEADER] = ws
  return headers
}

export interface PublishOptions {
  title?: string
  pin?: string
  ttl?: number
  reads?: number
  permanent?: boolean
  project?: string
  update_token?: string
  id?: string
  /** Ask for the once-a-day Pro line (lib/upgrade-tip.ts). Only when it will be printed. */
  askForTip?: boolean
}

/** Offer the server attaches to a publish/update response for free-plan accounts. */
export interface UpgradeHint {
  reason: string
  url: string
}

/** `claim_url` comes back on anonymous creates only: open it signed in to keep the page. */
/**
 * `prompt` comes back only when the request asked for it (X-Aired-Prompt: cli),
 * for a signed-in Free account, at most once a day (lib/upgrade-tip.ts).
 */
export type PublishResponse = PublishResult & { upgrade?: UpgradeHint; claim_url?: string; prompt?: { place: string; text: string; url: string } }

export interface MeResult {
  id: number
  login: string
  email: string | null
  name: string | null
  createdAt: string
  updatedAt: string
}

export interface ClaimResult {
  ok: boolean
  /** The page's new update token. Claiming retires the token that was sent. */
  update_token?: string
}

export interface ClaimBatchResult {
  claimed: string[]
  failed: Array<{ id: string; reason: string }>
  /** New update token per claimed id (absent from servers before rotation). */
  tokens?: Record<string, string>
}

export interface PageListResult {
  pages: PageInfo[]
  cursor?: string
}

export interface DeviceCodeResult {
  user_code: string
  verification_uri: string
  /** The verification page with the code filled in (aired's own flow). */
  verification_uri_complete?: string
  interval: number
  device_code: string
}

export interface AuthTokenResult {
  jwt: string
  user: User
}

/**
 * An API error's message and code, from either shape the server answers:
 * `{ error: { code, message } }` (servers after 1.10.0), or the flat
 * `{ error: "<message>", code }` (older servers, /auth, and what servers send
 * clients that identify as 1.10.0 or older).
 */
export function apiErrorOf(body: unknown): { message: string | null; code: string | null; upgradeUrl: string | null } {
  if (typeof body !== 'object' || body === null) return { message: null, code: null, upgradeUrl: null }
  const b = body as Record<string, unknown>
  const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
  if (typeof b['error'] === 'object' && b['error'] !== null) {
    const e = b['error'] as Record<string, unknown>
    return { message: text(e['message']), code: text(e['code']), upgradeUrl: text(e['upgrade_url']) }
  }
  return { message: text(b['error']), code: text(b['code']), upgradeUrl: text(b['upgrade_url']) }
}

async function handleResponse<T>(resp: Response, action: string): Promise<T> {
  if (resp.status === 429) {
    // Publishes keep their familiar message; other limits (set, feedback) say their own.
    let message = 'Rate limited: too many uploads. Try again in an hour.'
    if (action !== 'Publish' && action !== 'Update') {
      try {
        const { message: said } = apiErrorOf(await resp.json())
        if (said !== null) message = `Rate limited: ${said}`
      } catch {
        // keep the default
      }
    }
    const err = new Error(message)
    ;(err as NodeJS.ErrnoException).code = 'RATE_LIMITED'
    throw err
  }

  if (!resp.ok) {
    let message = `${action} failed (${resp.status})`
    let apiCode: string | null = null
    let upgradeUrl: string | null = null
    try {
      const found = apiErrorOf(await resp.json())
      if (found.message !== null) message = found.message
      apiCode = found.code
      upgradeUrl = found.upgradeUrl
    } catch {
      // ignore
    }
    // A plan limit (the Free plan's pages that never expire or with a PIN, ...) says where to upgrade.
    if (resp.status === 402 && upgradeUrl !== null) message = `${message} Upgrade: ${upgradeUrl}`
    // The status lets a command tell "try later" (502/503) from "no access" (401/403/404);
    // apiCode is the API's own code (not_found, invalid_token, sign_in_required, plan_limit, ...).
    throw Object.assign(new Error(message), { status: resp.status, apiCode, upgradeUrl })
  }

  try {
    return (await resp.json()) as T
  } catch {
    throw new Error(`${action}: unexpected response format`)
  }
}

/** Waits between publish retries: 1 s, then 3 s. */
const PUBLISH_RETRY_DELAYS_MS = [1000, 3000]

/** A publish answer worth retrying with the same Idempotency-Key: still running, or a passing server failure. */
async function retryablePublish(resp: Response): Promise<boolean> {
  if (resp.status === 502 || resp.status === 503 || resp.status === 504) return true
  if (resp.status !== 409) return false
  try {
    return apiErrorOf(await resp.clone().json()).code === 'idempotency_in_progress'
  } catch {
    return false
  }
}

/**
 * POST /api/publish with an Idempotency-Key, retried on a dropped connection,
 * a 502/503/504, or a 409 for the same key still running. Every attempt
 * sends the same key and body, so the server answers a retry with the first
 * publish's page instead of making a second one.
 */
async function postPublish(url: string, headers: Record<string, string>, body: string): Promise<Response> {
  const withKey = { ...headers, ...agentHeaders(), 'Idempotency-Key': randomUUID() }
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= PUBLISH_RETRY_DELAYS_MS.length
    let resp: Response
    try {
      resp = await fetch(url, { method: 'POST', headers: withKey, body })
    } catch (err) {
      if (last) throw err
      await sleep(PUBLISH_RETRY_DELAYS_MS[attempt]!)
      continue
    }
    if (last || !(await retryablePublish(resp))) return resp
    await sleep(PUBLISH_RETRY_DELAYS_MS[attempt]!)
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export type { PageContent }

export async function publishHTML(
  baseUrl: string,
  content: string | PageContent,
  options: PublishOptions = {},
  jwt?: string,
): Promise<PublishResponse> {
  const body: Record<string, unknown> = typeof content === 'string' ? { html: content } : { ...content }

  if (options.title !== undefined) body['title'] = options.title
  if (options.pin !== undefined) body['pin'] = options.pin
  if (options.ttl !== undefined) body['ttl'] = options.ttl
  if (options.reads !== undefined) body['reads'] = options.reads
  if (options.permanent === true) body['permanent'] = true
  if (options.project !== undefined) body['project'] = options.project
  if (options.update_token !== undefined) body['update_token'] = options.update_token
  if (options.id !== undefined) body['id'] = options.id

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
  }
  if (options.askForTip === true) headers['X-Aired-Prompt'] = 'cli'

  if (jwt !== undefined) {
    headers[AUTH_HEADER] = jwt
    headers[CSRF_HEADER] = '1'
  }

  addApiKey(headers)
  const resp = await postPublish(`${baseUrl}/api/publish`, headers, JSON.stringify(body))
  return handleResponse<PublishResponse>(resp, 'Publish')
}

export async function updatePage(
  baseUrl: string,
  id: string,
  content: string | PageContent,
  token: string,
  options: { title?: string; message?: string } = {},
  jwt?: string,
): Promise<PublishResult> {
  const body: Record<string, unknown> = { ...(typeof content === 'string' ? { html: content } : content), update_token: token }
  if (options.title !== undefined) body['title'] = options.title
  if (options.message !== undefined) body['message'] = options.message

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': USER_AGENT,
  }

  if (jwt !== undefined) {
    headers[AUTH_HEADER] = jwt
    headers[CSRF_HEADER] = '1'
  }

  addApiKey(headers)
  const resp = await fetch(`${baseUrl}/api/pages/${id}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  })

  return handleResponse<PublishResult>(resp, 'Update')
}

/** POST /api/pages/:id/restore: an expired page published without an account, back for 30 days by its token. */
export type ExpiredRestoreResult = { id: string; url: string; restored: boolean; expiresAt: string; claim_url?: string; expiry_note?: string }

export async function restoreExpiredPage(baseUrl: string, id: string, token: string): Promise<ExpiredRestoreResult> {
  // The token goes in the body, so an API key (if set) never stands in for it.
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, 'Content-Type': 'application/json', [CSRF_HEADER]: '1' }
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/restore`, { method: 'POST', headers, body: JSON.stringify({ update_token: token }) })
  return handleResponse<ExpiredRestoreResult>(resp, 'Restore')
}

export async function deletePage(
  baseUrl: string,
  id: string,
  token: string,
  jwt?: string,
): Promise<void> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
  }

  if (jwt !== undefined) {
    headers[AUTH_HEADER] = jwt
    headers[CSRF_HEADER] = '1'
  }

  // With an API key, Authorization carries the key, so the update token goes
  // in the body (the API accepts either).
  let body: string | undefined
  if (apiKeyFromEnv() !== null) {
    addApiKey(headers)
    if (token !== '') {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify({ update_token: token })
    }
  } else {
    headers['Authorization'] = `Bearer ${token}`
  }

  const resp = await fetch(`${baseUrl}/api/pages/${id}`, {
    method: 'DELETE',
    headers,
    body,
  })

  await handleResponse<{ ok: boolean }>(resp, 'Delete')
}

export async function getPage(
  baseUrl: string,
  id: string,
): Promise<PageInfo> {
  const resp = await fetch(`${baseUrl}/api/pages/${id}`, {
    headers: { 'User-Agent': USER_AGENT },
  })

  return handleResponse<PageInfo>(resp, 'Get page')
}

/** GET /api/oembed: how to embed a public page (an iframe of /embed/<id>). 401 not_embeddable when it can't be. */
export async function getOembed(baseUrl: string, id: string): Promise<OEmbed> {
  const url = `${baseUrl}/p/${encodeURIComponent(id)}`
  const resp = await fetch(`${baseUrl}/api/oembed?url=${encodeURIComponent(url)}&format=json`, {
    headers: { 'User-Agent': USER_AGENT },
  })
  return handleResponse<OEmbed>(resp, 'Embed')
}

export async function pageExists(
  baseUrl: string,
  id: string,
): Promise<boolean> {
  try {
    const resp = await fetch(`${baseUrl}/api/pages/${id}`, {
      method: 'HEAD',
      headers: { 'User-Agent': USER_AGENT },
    })
    return resp.ok
  } catch {
    return true
  }
}

export async function checkConnectivity(baseUrl: string): Promise<boolean> {
  try {
    const resp = await fetch(`${baseUrl}/api/pages/___health_check`, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(5000),
    })
    // 404 means the API is reachable (page not found is expected)
    return resp.status === 404 || resp.ok
  } catch {
    return false
  }
}

export async function getMe(baseUrl: string, jwt: string): Promise<MeResult> {
  const resp = await fetch(`${baseUrl}/api/me`, {
    headers: {
      'User-Agent': USER_AGENT,
      [AUTH_HEADER]: jwt,
    },
  })
  return handleResponse<MeResult>(resp, 'Get me')
}

/**
 * Validate a session token against the server.
 * Returns the user on 200, `null` when the server rejects the token (401/403),
 * and throws on network failures or unexpected status codes.
 *
 * The null-vs-throw distinction lets callers separate "logged out" (clear the
 * stale local session) from "can't reach the server" (keep the cached session).
 */
export async function validateSession(
  baseUrl: string,
  jwt: string,
): Promise<User | null> {
  const resp = await fetch(`${baseUrl}/api/me`, {
    headers: {
      'User-Agent': USER_AGENT,
      [AUTH_HEADER]: jwt,
    },
  })

  if (resp.status === 401 || resp.status === 403) {
    return null
  }

  return handleResponse<User>(resp, 'Validate session')
}

export async function claimPage(
  baseUrl: string,
  jwt: string,
  id: string,
  token: string,
): Promise<ClaimResult> {
  const resp = await fetch(`${baseUrl}/api/me/claim`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      [AUTH_HEADER]: jwt,
      [CSRF_HEADER]: '1',
    },
    body: JSON.stringify({ id, update_token: token }),
  })
  return handleResponse<ClaimResult>(resp, 'Claim page')
}

export async function claimBatch(
  baseUrl: string,
  jwt: string,
  items: Array<{ id: string; update_token: string }>,
): Promise<ClaimBatchResult> {
  const resp = await fetch(`${baseUrl}/api/me/claim-batch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      [AUTH_HEADER]: jwt,
      [CSRF_HEADER]: '1',
    },
    body: JSON.stringify({ items }),
  })
  return handleResponse<ClaimBatchResult>(resp, 'Claim batch')
}

export async function listMyPages(
  baseUrl: string,
  jwt: string,
  cursor?: string,
): Promise<PageListResult> {
  const url = new URL(`${baseUrl}/api/me/pages`)
  if (cursor !== undefined) url.searchParams.set('cursor', cursor)

  const resp = await fetch(url.toString(), {
    headers: addWorkspace({
      'User-Agent': USER_AGENT,
      [AUTH_HEADER]: jwt,
    }, false),
  })
  return handleResponse<PageListResult>(resp, 'List my pages')
}

export async function logoutSession(baseUrl: string, jwt: string): Promise<void> {
  const resp = await fetch(`${baseUrl}/auth/logout`, {
    method: 'POST',
    headers: {
      'User-Agent': USER_AGENT,
      [AUTH_HEADER]: jwt,
      [CSRF_HEADER]: '1',
    },
  })
  // Best-effort: don't throw on HTTP errors, caller always clears session
  if (!resp.ok && resp.status !== 401) {
    // ignore — caller will clear session regardless
  }
}

export async function cliExchangeCode(
  baseUrl: string,
  code: string,
  state: string,
): Promise<AuthTokenResult> {
  const resp = await fetch(`${baseUrl}/auth/cli/exchange`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ code, state }),
  })
  return handleResponse<AuthTokenResult>(resp, 'CLI exchange')
}

/**
 * Start a device sign-in: aired's own flow (POST, any sign-in method), or
 * GitHub's (GET) on a server that doesn't have it yet.
 */
export async function requestDeviceCode(baseUrl: string): Promise<DeviceCodeResult> {
  const resp = await fetch(`${baseUrl}/auth/device`, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT },
  })
  if (resp.status === 404 || resp.status === 405) {
    const legacy = await fetch(`${baseUrl}/auth/device`, {
      headers: { 'User-Agent': USER_AGENT },
    })
    return handleResponse<DeviceCodeResult>(legacy, 'Request device code')
  }
  return handleResponse<DeviceCodeResult>(resp, 'Request device code')
}

export async function pollDeviceToken(
  baseUrl: string,
  deviceCode: string,
): Promise<{ status: number; data: AuthTokenResult | { error: string } | null }> {
  const resp = await fetch(`${baseUrl}/auth/device/poll`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ device_code: deviceCode }),
  })

  if (resp.status === 200) {
    const data = (await resp.json()) as AuthTokenResult
    return { status: 200, data }
  }

  if (resp.status === 202) {
    return { status: 202, data: null }
  }

  let errorData: { error: string } = { error: `Poll failed (${resp.status})` }
  try {
    // /auth answers flat, and the device flow's `error` is a code (RFC 8628): max_attempts, device_code_expired.
    const { message, code } = apiErrorOf(await resp.json())
    const said = message ?? code
    if (said !== null) errorData = { error: said }
  } catch {
    // ignore
  }
  return { status: resp.status, data: errorData }
}

/** The headers that say who's calling: the CLI session (if any) and AIRED_API_KEY (if set). */
function callerHeaders(jwt?: string): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT }
  if (jwt !== undefined) {
    headers[AUTH_HEADER] = jwt
    headers[CSRF_HEADER] = '1'
  }
  return addApiKey(headers)
}

/**
 * Change a page's settings without its HTML (PATCH /api/pages/:id). `token`
 * is the stored update token, '' when there is none (the session or API
 * key must then own the page).
 */
export async function setPageOptions(
  baseUrl: string,
  id: string,
  change: Record<string, unknown>,
  token: string,
  jwt?: string,
): Promise<PageDetails> {
  const body = token !== '' ? { ...change, update_token: token } : change
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return handleResponse<PageDetails>(resp, 'Set')
}

/** What a duplicate answers: the new page, and what it was copied from. */
export type DuplicateResult = PublishResponse & {
  duplicated_from: string
  title: string | null
  project: string | null
  /** Who can open the copy (the same as the original) and, in words, what wasn't copied. */
  sharing?: { access: 'public' | 'pin' | 'people'; message: string }
}

/** Copy one of your pages to a new link (POST /api/pages/:id/duplicate). Needs sign-in or AIRED_API_KEY. */
export async function duplicatePage(baseUrl: string, id: string, jwt?: string): Promise<DuplicateResult> {
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/duplicate`, {
    method: 'POST',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: '{}',
  })
  return handleResponse<DuplicateResult>(resp, 'Duplicate')
}

/** The owner's view of a page (GET /api/pages/:id/details). */
export async function getPageDetails(baseUrl: string, id: string, token: string, jwt?: string): Promise<PageDetails> {
  const headers = callerHeaders(jwt)
  if (token !== '') headers['X-Update-Token'] = token
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/details`, { headers })
  return handleResponse<PageDetails>(resp, 'Get page')
}

/** Feedback about aired itself (POST /api/feedback). Signed in if a session or key is there. */
export async function sendFeedback(baseUrl: string, feedback: Record<string, unknown>, jwt?: string): Promise<FeedbackResult> {
  const resp = await fetch(`${baseUrl}/api/feedback`, {
    method: 'POST',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(feedback),
  })
  return handleResponse<FeedbackResult>(resp, 'Feedback')
}

/**
 * Render a page in aired's browser and report what's broken (POST
 * /api/pages/:id/check). `token` is the stored update token, '' when the
 * session or API key owns the page.
 */
export async function checkPage(
  baseUrl: string,
  id: string,
  opts: { token: string; jwt?: string; viewport: 'desktop' | 'mobile' },
): Promise<CheckReport> {
  const body: Record<string, unknown> = { viewport: opts.viewport }
  if (opts.token !== '') body['update_token'] = opts.token
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/check`, {
    method: 'POST',
    headers: { ...callerHeaders(opts.jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return handleResponse<CheckReport>(resp, 'Check')
}

/**
 * POST /api/pages/:id/pdf: make (or reuse) the page's PDF and get a link to
 * it. As for checks: the update token, else the session or API key owns
 * the page. Speaker notes need the signed-in owner.
 */
export async function exportPdf(
  baseUrl: string,
  id: string,
  opts: { token: string; jwt?: string; notes?: boolean; paper?: 'a4' | 'letter' },
): Promise<PdfExport> {
  const body: Record<string, unknown> = {}
  if (opts.token !== '') body['update_token'] = opts.token
  if (opts.notes) body['notes'] = true
  if (opts.paper !== undefined) body['paper'] = opts.paper
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/pdf`, {
    method: 'POST',
    headers: { ...callerHeaders(opts.jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return handleResponse<PdfExport>(resp, 'PDF export')
}

/**
 * POST /api/pages/:id/export: make (or reuse) a PNG, PowerPoint, PDF,
 * Markdown or HTML export and get a link to it. The update token, else the
 * session or API key owns the page. Speaker notes need the signed-in owner.
 */
export async function exportPage(
  baseUrl: string,
  id: string,
  opts: { token: string; jwt?: string; body: Record<string, unknown> },
): Promise<PageExport> {
  const body: Record<string, unknown> = { ...opts.body }
  if (opts.token !== '') body['update_token'] = opts.token
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/export`, {
    method: 'POST',
    headers: { ...callerHeaders(opts.jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return handleResponse<PageExport>(resp, 'Export')
}

/** One version in a page's history (GET /api/pages/:id/versions). */
export interface PageVersionInfo {
  version: number
  current: boolean
  size: number
  title: string | null
  kind: 'page' | 'doc' | 'deck'
  actor: string
  client: string | null
  /** The version's name: the note sent with the update, or set later. */
  message: string | null
  /** What changed from the version before, made automatically. */
  summary?: string | null
  restored_from: number | null
  created_at: string | null
  replaced_at: string | null
  kept_until: string | null
}

/** GET /api/pages/:id/versions/:a/diff/:b (the worker's lib/version-diff.ts). */
export type DiffWordPart = { op: '=' | '+' | '-'; text: string }
export type DiffTextBlock = { op: '='; text: string; heading: boolean } | { op: 'skip'; count: number } | { op: 'change'; parts: DiffWordPart[] }
export type DiffSourceLine = { op: '=' | '+' | '-'; text: string; a: number | null; b: number | null } | { op: 'skip'; count: number }
export type DiffTooLarge = { status: 'too_large'; reason: string }
export interface VersionDiffResult {
  id: string
  url: string
  from: PageVersionInfo
  to: PageVersionInfo
  summary: string | null
  stats: Record<string, number | boolean> | null
  text?: { status: 'ok' | 'same'; blocks: DiffTextBlock[]; truncated: boolean } | DiffTooLarge
  source?: { status: 'ok' | 'same'; format: 'html' | 'markdown'; added: number; removed: number; lines: DiffSourceLine[]; truncated: boolean } | DiffTooLarge
}

export interface VersionsResult {
  id: string
  url: string
  current: number | null
  versions: PageVersionInfo[]
  kept: { plan: string; versions: number; days: number | null; always_keep: number; summary: string }
}

export interface RestoreResult {
  id: string
  url: string
  version: number | null
  restored_from: number
  expiresAt: string | null
  kind?: string
  slides?: number
  presenter_url?: string
}

/** A page's history. `token` is the stored update token, '' when the session or API key owns the page. */
export async function listVersions(baseUrl: string, id: string, token: string, jwt?: string): Promise<VersionsResult> {
  const headers = callerHeaders(jwt)
  if (token !== '') headers['X-Update-Token'] = token
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/versions`, { headers })
  return handleResponse<VersionsResult>(resp, 'Versions')
}

/** What changed from version `from` to version `to`. */
export async function diffVersions(
  baseUrl: string,
  id: string,
  from: number,
  to: number,
  opts: { token: string; jwt?: string; view?: 'text' | 'source' | 'all' },
): Promise<VersionDiffResult> {
  const headers = callerHeaders(opts.jwt)
  if (opts.token !== '') headers['X-Update-Token'] = opts.token
  const view = opts.view ?? 'all'
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/versions/${from}/diff/${to}?view=${view}`, { headers })
  return handleResponse<VersionDiffResult>(resp, 'Diff')
}

/** Name a version (PATCH /api/pages/:id/versions/:n); null clears the name. */
export async function nameVersion(
  baseUrl: string,
  id: string,
  version: number,
  message: string | null,
  opts: { token: string; jwt?: string },
): Promise<PageVersionInfo & { id: string; url: string }> {
  const body: Record<string, unknown> = { message }
  if (opts.token !== '') body['update_token'] = opts.token
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/versions/${version}`, {
    method: 'PATCH',
    headers: { ...callerHeaders(opts.jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return handleResponse<PageVersionInfo & { id: string; url: string }>(resp, 'Name version')
}

/** Put an earlier version back (POST /api/pages/:id/versions/:n/restore): it goes live as a new version. */
export async function restoreVersion(
  baseUrl: string,
  id: string,
  version: number,
  opts: { token: string; jwt?: string; message?: string },
): Promise<RestoreResult> {
  const body: Record<string, unknown> = {}
  if (opts.token !== '') body['update_token'] = opts.token
  if (opts.message !== undefined) body['message'] = opts.message
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/versions/${version}/restore`, {
    method: 'POST',
    headers: { ...callerHeaders(opts.jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return handleResponse<RestoreResult>(resp, 'Restore')
}

/**
 * The signed-in account's pages, newest first (GET /api/me/pages, what the
 * dashboard lists): one page of at most 50. Signed in by `jwt`, else by
 * AIRED_API_KEY.
 */
export async function listOwnPages(
  baseUrl: string,
  opts: { jwt?: string; project?: string; limit: number; cursor?: string },
): Promise<{ pages: OwnPage[]; cursor: string | null }> {
  const url = new URL(`${baseUrl}/api/me/pages`)
  url.searchParams.set('limit', String(opts.limit))
  if (opts.project !== undefined) url.searchParams.set('project', opts.project)
  if (opts.cursor !== undefined) url.searchParams.set('cursor', opts.cursor)
  const resp = await fetch(url.toString(), { headers: callerHeaders(opts.jwt) })
  return handleResponse<{ pages: OwnPage[]; cursor: string | null }>(resp, 'List')
}

/** What was published (GET /api/pages/:id/source). `token` is the stored update token, '' when the session or API key owns the page. */
export async function getPageSource(baseUrl: string, id: string, token: string, jwt?: string): Promise<PageSource> {
  const headers = callerHeaders(jwt)
  if (token !== '') headers['X-Update-Token'] = token
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/source`, { headers })
  return handleResponse<PageSource>(resp, 'Pull')
}

/** One slide's numbers (GET /api/pages/:id/slides). */
export interface SlideStat {
  slide: number
  title: string | null
  /** Page loads that showed the slide for at least a second. */
  reached: number
  median_seconds: number | null
  /** How many fewer reached the next slide; null on the last. */
  drop_off: number | null
}

export interface SlideStats {
  id: string
  title: string | null
  days: number
  offset: number
  from: string
  to: string
  slide_count: number
  viewers: number
  finished: number
  biggest_drop: number | null
  slides: SlideStat[]
}

/**
 * How far people get through one of your decks (Pro): per slide, how many
 * reached it, the median time on it and where they stopped. Signed in by
 * `jwt`, else by AIRED_API_KEY.
 */
export async function getSlideStats(baseUrl: string, id: string, days: number, jwt?: string): Promise<SlideStats> {
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/slides?days=${days}`, { headers: callerHeaders(jwt) })
  return handleResponse<SlideStats>(resp, 'Slide numbers')
}

/** A page's database: rules, usage, collections and datasets (GET /api/pages/:id/db). Signed-in owner only. */
export interface PageDbInfo {
  id: string
  url: string
  title: string | null
  on: boolean
  rules: Record<string, { read: string; write: string; private?: boolean }>
  usage: { rows: number; bytes: number; version: number }
  limits: Record<string, number>
  collections: Array<{ collection: string; rule: string | null; private: boolean; rows: number; bytes: number; updated_at: string }>
  datasets: Array<{ name: string; version: number; size: number; rows: number | null; updated_at: string }>
}

export interface PageDbRow {
  collection: string
  id: string
  data: unknown
  author: { id: string; kind: string; name: string | null; email: string | null }
  editor?: { id: string; kind: string; name: string | null; email: string | null }
  private?: boolean
  created_at: string
  updated_at: string
}

export async function getPageDb(baseUrl: string, id: string, jwt?: string): Promise<PageDbInfo> {
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/db`, { headers: callerHeaders(jwt) })
  return handleResponse<PageDbInfo>(resp, 'Data')
}

/** Replace a page's rules (PUT /api/pages/:id/db/rules). {} turns the database off. */
export async function putPageDbRules(baseUrl: string, id: string, rules: unknown, jwt?: string): Promise<{ id: string; on: boolean; rules: PageDbInfo['rules'] }> {
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/db/rules`, {
    method: 'PUT',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules }),
  })
  return handleResponse(resp, 'Rules')
}

export async function listPageDbRows(
  baseUrl: string,
  id: string,
  collection: string,
  opts: { limit?: number; cursor?: string; jwt?: string },
): Promise<{ collection: string; private: boolean; total: number; rows: PageDbRow[]; cursor: string | null }> {
  const url = new URL(`${baseUrl}/api/pages/${encodeURIComponent(id)}/db/rows`)
  url.searchParams.set('collection', collection)
  if (opts.limit !== undefined) url.searchParams.set('limit', String(opts.limit))
  if (opts.cursor !== undefined) url.searchParams.set('cursor', opts.cursor)
  const resp = await fetch(url.toString(), { headers: callerHeaders(opts.jwt) })
  return handleResponse(resp, 'List')
}

/** The export as text: JSON (one collection or all) or CSV (one collection). */
export async function exportPageDb(baseUrl: string, id: string, opts: { collection?: string; csv: boolean; jwt?: string }): Promise<string> {
  const url = new URL(`${baseUrl}/api/pages/${encodeURIComponent(id)}/db/export`)
  if (opts.collection !== undefined) url.searchParams.set('collection', opts.collection)
  url.searchParams.set('format', opts.csv ? 'csv' : 'json')
  const resp = await fetch(url.toString(), { headers: callerHeaders(opts.jwt) })
  if (!resp.ok) await handleResponse(resp, 'Export')
  return resp.text()
}

/** Clear one collection, or all of them (DELETE /api/pages/:id/db). */
export async function clearPageDb(baseUrl: string, id: string, collection: string | null, jwt?: string): Promise<{ deleted: number }> {
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/db`, {
    method: 'DELETE',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify(collection === null ? { all: true } : { collection }),
  })
  return handleResponse(resp, 'Clear')
}

/**
 * The comments on one of your pages (GET /api/pages/:id/comments): open,
 * resolved or all threads with their replies. Signed in by `jwt`, else by
 * AIRED_API_KEY; the update token isn't enough.
 */
export async function listComments(baseUrl: string, id: string, status: 'open' | 'resolved' | 'all', jwt?: string): Promise<CommentList> {
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/comments?status=${status}`, { headers: callerHeaders(jwt) })
  return handleResponse<CommentList>(resp, 'Comments')
}

/** Resolve a thread (POST /api/comments/:thread/resolve), or reopen it. */
export async function resolveComment(baseUrl: string, thread: string, resolved: boolean, jwt?: string): Promise<CommentThread> {
  const resp = await fetch(`${baseUrl}/api/comments/${encodeURIComponent(thread)}/${resolved ? 'resolve' : 'reopen'}`, {
    method: 'POST',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: '{}',
  })
  return handleResponse<CommentThread>(resp, resolved ? 'Resolve' : 'Reopen')
}

/** Reply to a thread as the page's owner (POST /api/comments/:thread/replies). */
export async function replyComment(baseUrl: string, thread: string, body: string, jwt?: string): Promise<CommentThread> {
  const resp = await fetch(`${baseUrl}/api/comments/${encodeURIComponent(thread)}/replies`, {
    method: 'POST',
    headers: { ...callerHeaders(jwt), 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  })
  return handleResponse<CommentThread>(resp, 'Reply')
}

/** Delete a thread and its replies for good (DELETE /api/comments/:thread). */
export async function deleteComment(baseUrl: string, thread: string, jwt?: string): Promise<{ id: string; page_id: string; deleted: boolean }> {
  const resp = await fetch(`${baseUrl}/api/comments/${encodeURIComponent(thread)}`, { method: 'DELETE', headers: callerHeaders(jwt) })
  return handleResponse<{ id: string; page_id: string; deleted: boolean }>(resp, 'Delete')
}

/**
 * Data sources and live data (routes/sources.ts, PUT /api/pages/:id/data):
 * one call, signed in (the session or an API key). Throws like the others,
 * with the API's message; a 402 carries the upgrade link in `upgradeUrl`.
 */
export async function sourcesCall<T>(
  baseUrl: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT',
  path: string,
  body: unknown,
  jwt: string | undefined,
  action: string,
): Promise<T> {
  const headers = callerHeaders(jwt)
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const resp = await fetch(`${baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  if (resp.status === 402) {
    let message = `${action} needs Pro`
    let upgradeUrl: string | null = null
    try {
      const j = (await resp.json()) as { error?: { message?: string; upgrade_url?: string } }
      message = j.error?.message ?? message
      upgradeUrl = j.error?.upgrade_url ?? null
    } catch {
      // keep the default
    }
    throw Object.assign(new Error(upgradeUrl ? `${message} Upgrade: ${upgradeUrl}` : message), { status: 402, apiCode: 'plan_limit', upgradeUrl })
  }
  return handleResponse<T>(resp, action)
}

/** A binary GET (a design system's ZIP export), with the caller's credentials. Errors come back as sentences, like sourcesCall's. */
export async function downloadCall(baseUrl: string, path: string, jwt: string | undefined, action: string): Promise<Uint8Array> {
  const resp = await fetch(`${baseUrl}${path}`, { headers: callerHeaders(jwt) })
  if (!resp.ok) {
    await handleResponse<unknown>(resp, action)
    throw new Error(`${action} failed (${resp.status})`)
  }
  return new Uint8Array(await resp.arrayBuffer())
}

/**
 * A JSON call with the CLI session only, never AIRED_API_KEY: accepting a
 * page transfer (POST /api/transfers/accept) is refused for API keys, so a
 * key in the environment mustn't take the session's place.
 */
export async function sessionOnlyCall<T>(baseUrl: string, method: 'GET' | 'POST', path: string, body: unknown, jwt: string, action: string): Promise<T> {
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, [AUTH_HEADER]: jwt, [CSRF_HEADER]: '1', 'Content-Type': 'application/json' }
  const resp = await fetch(`${baseUrl}${path}`, { method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) })
  if (resp.status === 402) {
    let message = `${action} needs Pro`
    let upgradeUrl: string | null = null
    try {
      const j = (await resp.json()) as { error?: { message?: string; upgrade_url?: string } | string; upgrade_url?: string }
      if (typeof j.error === 'object') { message = j.error.message ?? message; upgradeUrl = j.error.upgrade_url ?? null } else { message = j.error ?? message; upgradeUrl = j.upgrade_url ?? null }
    } catch {
      // keep the default
    }
    throw Object.assign(new Error(upgradeUrl ? `${message} Upgrade: ${upgradeUrl}` : message), { status: 402, apiCode: 'plan_limit', upgradeUrl })
  }
  return handleResponse<T>(resp, action)
}

/** A binary upload (a page's custom thumbnail), with the caller's credentials and the page's update token when there is one. */
export async function uploadCall<T>(baseUrl: string, path: string, bytes: Uint8Array, contentType: string, jwt: string | undefined, token: string | null, action: string): Promise<T> {
  const headers = callerHeaders(jwt)
  headers['Content-Type'] = contentType
  if (token) headers['X-Update-Token'] = token
  const resp = await fetch(`${baseUrl}${path}`, { method: 'PUT', headers, body: bytes as unknown as BodyInit })
  return handleResponse<T>(resp, action)
}

/** A JSON call that may carry the page's update token (thumbnail moment and reset). */
export async function tokenCall<T>(baseUrl: string, method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, jwt: string | undefined, token: string | null, action: string): Promise<T> {
  const headers = callerHeaders(jwt)
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers['X-Update-Token'] = token
  const resp = await fetch(`${baseUrl}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  return handleResponse<T>(resp, action)
}

/** What a site publish or update adds to the answer: files stored, their size, what was left out. */
export interface SiteInfo {
  files: number
  bytes: number
  skipped?: Array<{ path: string; reason: string }>
}

export type SitePublishResponse = PublishResponse & { site?: SiteInfo }

/** Publish options as the X-Aired-Options header: base64url JSON. */
function siteOptionsHeader(options: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(options)).toString('base64url')
}

/**
 * POST /api/sites: a zip of a site (a folder zipped by core/site-zip.ts, or
 * a .zip as it is), published as one link. Retried like a publish on a
 * dropped connection or a passing server failure.
 */
export async function publishSite(baseUrl: string, zip: Uint8Array, options: PublishOptions = {}, jwt?: string): Promise<SitePublishResponse> {
  const opts: Record<string, unknown> = {}
  if (options.title !== undefined) opts['title'] = options.title
  if (options.pin !== undefined) opts['pin'] = options.pin
  if (options.ttl !== undefined) opts['ttl'] = options.ttl
  if (options.reads !== undefined) opts['reads'] = options.reads
  if (options.permanent === true) opts['permanent'] = true
  if (options.project !== undefined) opts['project'] = options.project
  const headers: Record<string, string> = {
    'Content-Type': 'application/zip',
    'User-Agent': USER_AGENT,
    ...agentHeaders(),
    'X-Aired-Options': siteOptionsHeader(opts),
  }
  if (options.askForTip === true) headers['X-Aired-Prompt'] = 'cli'
  if (jwt !== undefined) {
    headers[AUTH_HEADER] = jwt
    headers[CSRF_HEADER] = '1'
  }
  addApiKey(headers)
  let resp: Response
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= PUBLISH_RETRY_DELAYS_MS.length
    try {
      resp = await fetch(`${baseUrl}/api/sites`, { method: 'POST', headers, body: zip as unknown as BodyInit })
    } catch (err) {
      if (last) throw err
      await sleep(PUBLISH_RETRY_DELAYS_MS[attempt]!)
      continue
    }
    if (last || !(resp.status === 502 || resp.status === 503 || resp.status === 504)) break
    await sleep(PUBLISH_RETRY_DELAYS_MS[attempt]!)
  }
  return handleResponse<SitePublishResponse>(resp, 'Publish')
}

/** PUT /api/pages/:id/site: replace a page's files with this zip, all at once. */
export async function updateSite(
  baseUrl: string,
  id: string,
  zip: Uint8Array,
  token: string,
  options: { title?: string; message?: string } = {},
  jwt?: string,
): Promise<PublishResult & { site?: SiteInfo }> {
  const opts: Record<string, unknown> = {}
  if (options.title !== undefined) opts['title'] = options.title
  if (options.message !== undefined) opts['message'] = options.message
  const headers: Record<string, string> = {
    'Content-Type': 'application/zip',
    'User-Agent': USER_AGENT,
    'X-Aired-Options': siteOptionsHeader(opts),
  }
  if (token !== '') headers['X-Update-Token'] = token
  if (jwt !== undefined) {
    headers[AUTH_HEADER] = jwt
    headers[CSRF_HEADER] = '1'
  }
  addApiKey(headers)
  const resp = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(id)}/site`, { method: 'PUT', headers, body: zip as unknown as BodyInit })
  return handleResponse<PublishResult & { site?: SiteInfo }>(resp, 'Update')
}

/** POST /api/documents (or PUT /api/documents/:id): a PDF page's answer. */
export type DocumentResult = {
  id: string
  url: string
  update_token?: string
  expiresAt: string | null
  version?: number
  kind: 'pdf'
  bytes: number
  pages: number | null
  file_name: string
  allow_download?: boolean
  prompt?: { place: 'cli'; text: string; url: string }
}

/**
 * Upload a PDF as a page (POST /api/documents), or a new file for one
 * (`id`, PUT /api/documents/:id, with the stored update token if any), as
 * multipart/form-data: the file plus string fields.
 */
export async function uploadDocument(
  baseUrl: string,
  bytes: Uint8Array,
  fileName: string,
  fields: Record<string, string>,
  jwt: string | undefined,
  replace: { id: string; token: string | null } | null = null,
): Promise<DocumentResult> {
  const form = new FormData()
  form.append('file', new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' }), fileName)
  form.append('name', fileName)
  for (const [k, v] of Object.entries(fields)) form.append(k, v)
  const headers = { ...callerHeaders(jwt), ...agentHeaders() }
  if (replace?.token) headers['X-Update-Token'] = replace.token
  const path = replace === null ? '/api/documents' : `/api/documents/${encodeURIComponent(replace.id)}`
  const resp = await fetch(`${baseUrl}${path}`, { method: replace === null ? 'POST' : 'PUT', headers, body: form })
  if (resp.status === 402) {
    let message = 'This PDF needs Pro'
    let upgradeUrl: string | null = null
    try {
      const j = (await resp.json()) as { error?: { message?: string; upgrade_url?: string } }
      message = j.error?.message ?? message
      upgradeUrl = j.error?.upgrade_url ?? null
    } catch {
      // keep the default
    }
    throw Object.assign(new Error(upgradeUrl ? `${message} Upgrade: ${upgradeUrl}` : message), { status: 402, apiCode: 'plan_limit', upgradeUrl })
  }
  return handleResponse<DocumentResult>(resp, replace === null ? 'Upload' : 'Update')
}
