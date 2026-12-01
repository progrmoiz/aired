import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import {
  CHANNEL_ID, addedLines, channelLines, deliveryLines, digestBody, digestLines, parseEventsFlag, readingLines,
  type AlertsOverview, type Channel, type Delivery, type Digest, type ReadingReport,
} from '../lib/alerts-format.js'

/**
 * Alerts beyond email and the reading map (routes/alerts.ts), signed in only:
 *   aired webhooks                         webhooks and Slack channels
 *   aired webhooks add <url>               a signed webhook (Pro); the secret is printed once
 *   aired webhooks rm|test|pause|resume|rotate|deliveries <id>
 *   aired slack <hooks.slack.com url>      post to a Slack channel (Pro)
 *   aired digest [daily|weekly|off]        a daily or weekly email of opens (free)
 *   aired reading <id>                     sections reached and time on each (Pro)
 */

function signedIn(opts: GlobalOpts, what: string): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: `${what} needs sign-in. Run 'aired login' or set AIRED_API_KEY.` }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
}

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

/** An API error as a sentence: 402s keep their upgrade link (sourcesCall puts it in the message). */
function fail(err: unknown, opts: GlobalOpts, notFound: string, proHint = ''): never {
  const e = err as Error & { status?: number; code?: string; upgradeUrl?: string | null }
  if (e.code === 'RATE_LIMITED' || e.status === 429) {
    outputError({ code: 'RATE_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  if (e.status === 402) {
    const url = e.upgradeUrl && /^https?:\/\//.test(e.upgradeUrl) ? clean(e.upgradeUrl) : null
    const message = clean(e.message.replace(/ Upgrade: \S+$/, '')) + proHint
    outputError({ code: 'PLAN_LIMIT', message: url ? `${message} Upgrade: ${url}` : message }, opts)
    process.exit(ExitCode.API_ERROR)
  }
  outputError({ code: 'API', message: clean(e.status === 404 ? notFound : e.message) }, opts)
  process.exit(ExitCode.API_ERROR)
}

const json = (data: unknown): void => void process.stdout.write(JSON.stringify(data, null, 2) + '\n')
const CHANNELS = '/api/me/alerts/channels'
const CHANNELS_PRO = ' The digest email is free: aired digest daily.'

async function addChannel(kind: 'slack' | 'webhook', url: string | undefined, cmdOpts: { events?: string; name?: string }, opts: GlobalOpts): Promise<void> {
  if (url === undefined || url.trim() === '') {
    bad(kind === 'slack' ? 'Paste the Slack incoming webhook URL: aired slack https://hooks.slack.com/services/…' : 'Give the endpoint: aired webhooks add https://example.com/aired-hook', opts)
  }
  const events = parseEventsFlag(cmdOpts.events)
  if ('error' in events) bad(events.error, opts)
  const jwt = signedIn(opts, kind === 'slack' ? 'Slack alerts' : 'Webhooks')
  const body: Record<string, unknown> = { kind, url: url.trim() }
  if (events.events) body.events = events.events
  if (cmdOpts.name !== undefined) body.name = cmdOpts.name
  try {
    const ch = await withSpinner('Adding...', () => sourcesCall<Channel>(resolveApiUrl(opts), 'POST', CHANNELS, body, jwt, kind === 'slack' ? 'Slack' : 'Webhook'), opts)
    if (shouldOutputJson(opts)) return json(ch)
    const [first, ...rest] = addedLines(ch)
    process.stdout.write(`${pc.green('✓')} ${first}\n${rest.map((l) => (l.startsWith('  whsec_') ? pc.bold(l) : l)).join('\n')}\n`)
  } catch (err) {
    fail(err, opts, 'Not found.', CHANNELS_PRO)
  }
}

export function makeWebhooksCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('webhooks')
    .description('Send opens, comments, form responses and acceptances to your own endpoint (signed) or Slack (Pro). add, rm, test, pause, resume, rotate, deliveries')
    .argument('[action]', 'list (the default), add, rm, test, pause, resume, rotate or deliveries')
    .argument('[args...]', 'add <url> · rm|test|pause|resume|rotate|deliveries <channel id>')
    .option('--events <list>', `Only these events, comma-separated: page.opened, comment.created, response.created, page.accepted (default: all)`)
    .option('--name <name>', 'A name to tell it apart, like "#sales" or "CRM"')
    .addHelpText('after', [
      '',
      'Examples:',
      '  aired webhooks add https://example.com/aired-hook --events page.opened,comment.created',
      '  aired slack https://hooks.slack.com/services/T000/B000/XXXX --name "#sales"',
      '  aired webhooks test ch_0123456789abcdef',
      '  aired webhooks deliveries ch_0123456789abcdef',
      '',
      'A webhook\'s signing secret (whsec_…) is printed once when you add or rotate it. Each request carries',
      'X-Aired-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, X-Aired-Event and X-Aired-Delivery.',
      'Failed deliveries are retried after 1m, 5m, 30m, 2h and 6h; 15 failures in a row pause the channel and email you.',
    ].join('\n'))
    .action(async (action: string | undefined, args: string[], cmdOpts: { events?: string; name?: string }) => {
      const opts = globalOpts()
      const url = resolveApiUrl(opts)
      if (action === 'add' || action === 'new') return addChannel('webhook', args[0], cmdOpts, opts)
      if (action === undefined || action === 'list' || action === 'ls') {
        const jwt = signedIn(opts, 'Webhooks')
        try {
          const r = await withSpinner('Fetching...', () => sourcesCall<AlertsOverview>(url, 'GET', '/api/me/alerts', undefined, jwt, 'Alerts'), opts)
          if (shouldOutputJson(opts)) return json({ channels: r.channels, events: r.events, plan: r.plan, upgrade_url: r.upgrade_url })
          process.stdout.write('\n' + channelLines(r.channels).join('\n') + '\n')
          if (r.plan.channels === 0 && r.upgrade_url) process.stdout.write(pc.dim(`\nWebhooks and Slack alerts are part of Pro: ${clean(r.upgrade_url)}\nThe digest email is free: aired digest daily\n`))
        } catch (err) {
          fail(err, opts, 'Not found.')
        }
        return
      }
      const actions = ['rm', 'delete', 'test', 'pause', 'resume', 'rotate', 'deliveries'] as const
      if (!(actions as readonly string[]).includes(action)) bad(`'${clean(action)}' isn't an action. Use list, add, rm, test, pause, resume, rotate or deliveries.`, opts)
      const id = args[0]
      if (id === undefined || !CHANNEL_ID.test(id)) bad(`Use: aired webhooks ${clean(action)} <channel id> (aired webhooks lists them).`, opts)
      const jwt = signedIn(opts, 'Webhooks')
      const path = `${CHANNELS}/${id}`
      const notFound = `Alert channel '${id}' not found in your account.`
      try {
        if (action === 'rm' || action === 'delete') {
          const r = await withSpinner('Removing...', () => sourcesCall<{ id: string; deleted: boolean }>(url, 'DELETE', path, undefined, jwt, 'Remove'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} Removed ${id}. ${pc.dim('Nothing more is sent to it.')}\n`)
          return
        }
        if (action === 'test') {
          const r = await withSpinner('Sending a test event...', () => sourcesCall<{ id: string; ok: boolean; status: number; error: string | null; ms: number }>(url, 'POST', `${path}/test`, undefined, jwt, 'Test'), opts)
          if (shouldOutputJson(opts)) return json(r)
          if (r.ok) process.stdout.write(`${pc.green('✓')} Test delivered: ${r.status} in ${r.ms}ms\n`)
          else {
            process.stdout.write(`${pc.red('✗')} Test failed${r.status ? `: ${r.status}` : ''}${r.error ? ` ${clean(r.error)}` : ''} (${r.ms}ms)\n`)
            process.exitCode = ExitCode.API_ERROR
          }
          return
        }
        if (action === 'pause' || action === 'resume') {
          const ch = await withSpinner('Saving...', () => sourcesCall<Channel>(url, 'PATCH', path, { status: action === 'pause' ? 'paused' : 'active' }, jwt, action === 'pause' ? 'Pause' : 'Resume'), opts)
          if (shouldOutputJson(opts)) return json(ch)
          process.stdout.write(`${pc.green('✓')} ${clean(ch.name)} is ${ch.status === 'paused' ? 'paused. Events that happen meanwhile are not sent later.' : 'on again.'}\n`)
          return
        }
        if (action === 'rotate') {
          const ch = await withSpinner('Making a new secret...', () => sourcesCall<Channel>(url, 'POST', `${path}/secret`, undefined, jwt, 'Rotate'), opts)
          if (shouldOutputJson(opts)) return json(ch)
          process.stdout.write(`${pc.green('✓')} New signing secret for ${clean(ch.name)} (shown once, store it now; the old one stops working):\n  ${pc.bold(clean(ch.secret ?? ''))}\n`)
          return
        }
        const r = await withSpinner('Fetching...', () => sourcesCall<{ id: string; deliveries: Delivery[] }>(url, 'GET', `${path}/deliveries`, undefined, jwt, 'Deliveries'), opts)
        if (shouldOutputJson(opts)) return json(r)
        process.stdout.write(deliveryLines(r.deliveries).join('\n') + '\n')
      } catch (err) {
        fail(err, opts, notFound, action === 'test' || action === 'resume' ? CHANNELS_PRO : '')
      }
    })
}

export function makeSlackCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('slack')
    .description('Post opens, comments, form responses and acceptances to a Slack channel through an incoming webhook (Pro). aired webhooks lists and manages it')
    .argument('<url>', 'The Slack incoming webhook URL (https://hooks.slack.com/services/…)')
    .option('--events <list>', 'Only these events, comma-separated: page.opened, comment.created, response.created, page.accepted (default: all)')
    .option('--name <name>', 'A name to tell it apart, like "#sales"')
    .addHelpText('after', '\nMake the URL in Slack: Apps → Incoming Webhooks → Add to Slack → pick the channel.\n\nExample:\n  aired slack https://hooks.slack.com/services/T000/B000/XXXX --name "#sales" --events page.opened')
    .action(async (url: string, cmdOpts: { events?: string; name?: string }) => addChannel('slack', url, cmdOpts, globalOpts()))
}

export function makeDigestCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('digest')
    .description('A daily or weekly email of who opened your pages and new comments (free; Pro names the people). Shows the setting without a frequency')
    .argument('[frequency]', 'daily, weekly or off')
    .option('--hour <0-23>', 'The hour it arrives, in your time zone (default 8)')
    .option('--weekday <day>', 'Weekly: 0 (Sunday) to 6, or a day name (default Monday)')
    .option('--tz <zone>', "An IANA time zone like Europe/London (default: this machine's when turning it on)")
    .addHelpText('after', '\nExamples:\n  aired digest daily --hour 8\n  aired digest weekly --weekday monday --tz Europe/London\n  aired digest off\n\nEach email has a link to turn it off.')
    .action(async (frequency: string | undefined, cmdOpts: { hour?: string; weekday?: string; tz?: string }) => {
      const opts = globalOpts()
      let body: Record<string, unknown> | null = null
      if (frequency !== undefined) {
        let machineTz: string | undefined
        try { machineTz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch { machineTz = undefined }
        const built = digestBody(frequency, cmdOpts, machineTz)
        if ('error' in built) bad(built.error, opts)
        body = built.body
      }
      const jwt = signedIn(opts, 'The digest')
      try {
        const d = await withSpinner(body ? 'Saving...' : 'Fetching...', () => sourcesCall<Digest>(resolveApiUrl(opts), body ? 'PUT' : 'GET', '/api/me/digest', body ?? undefined, jwt, 'Digest'), opts)
        if (shouldOutputJson(opts)) return json(d)
        process.stdout.write(`${body ? `${pc.green('✓')} ` : ''}${digestLines(d).join('\n')}\n`)
      } catch (err) {
        fail(err, opts, 'Not found.')
      }
    })
}

export function makeReadingCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('reading')
    .description('The reading map of one of your pages: which sections people reached and how long they spent on each, overall and per recipient (Pro)')
    .argument('<id>', 'Page ID')
    .option('--days <n>', '7, 30 or 90 (default 30)')
    .addHelpText('after', '\nSections are the page\'s h1–h3 headings, else its <section>s, else screen-height bands.\nRecorded with the page\'s open tracking only, never with Do Not Track or Global Privacy Control.')
    .action(async (id: string, cmdOpts: { days?: string }) => {
      const opts = globalOpts()
      if (cmdOpts.days !== undefined && !['7', '30', '90'].includes(cmdOpts.days)) bad('--days must be 7, 30 or 90.', opts)
      const jwt = signedIn(opts, 'The reading map')
      try {
        const r = await withSpinner('Fetching...', () => sourcesCall<ReadingReport>(resolveApiUrl(opts), 'GET', `/api/pages/${encodeURIComponent(id)}/reading${cmdOpts.days ? `?days=${cmdOpts.days}` : ''}`, undefined, jwt, 'Reading map'), opts)
        if (shouldOutputJson(opts)) return json(r)
        process.stdout.write('\n' + readingLines(r).join('\n') + '\n')
      } catch (err) {
        fail(err, opts, `Page '${clean(id)}' not found in your account.`)
      }
    })
}
