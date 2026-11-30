import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { recipientLinksNeedPro } from '../lib/upgrade-tip.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import { LINK_ID, alertBody, alertLines, linkLines, reportLines, type Alert, type OpensReport, type RecipientLink } from '../lib/opens-format.js'

/**
 * "See who opened it" (routes/opens.ts), signed in only:
 *   aired links <id>                      recipient links, with opens
 *   aired links <id> add <name>           a named link for one person
 *   aired links <id> rename <link> <name>
 *   aired links <id> rm <link>            turn it off (stops counting)
 *   aired opens <id>                      who opened it, when, how long
 *   aired alerts <id> [off|first|every]   email me when it's opened
 */

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Seeing who opened your pages needs sign-in. Run 'aired login' or set AIRED_API_KEY." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
}

function fail(err: unknown, opts: GlobalOpts, id: string): never {
  const e = err as Error & { status?: number; code?: string }
  if (e.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  const message = e.status === 404 && /^Page not found/.test(e.message) ? `Page '${id}' not found in your account.` : e.message
  outputError({ code: 'API', message: clean(message) }, opts)
  process.exit(ExitCode.API_ERROR)
}

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

const base = (id: string) => `/api/pages/${encodeURIComponent(id)}`
const json = (data: unknown): void => void process.stdout.write(JSON.stringify(data, null, 2) + '\n')

export function makeLinksCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('links')
    .description('Recipient links: a named link per person (like "Acme – Sarah") that opens the same page and shows who opened it. add, rename, rm')
    .argument('<id>', 'Page ID')
    .argument('[action]', 'list (the default), add, rename or rm')
    .argument('[args...]', 'add <name> · rename <link> <name> · rm <link>')
    .addHelpText('after', '\nExamples:\n  aired links abc123 add "Acme – Sarah"\n  aired links abc123\n  aired links abc123 rm Xk3pQ9aB2cDe\n\nA turned-off link still opens the page but stops counting opens.')
    .action(async (id: string, action: string | undefined, args: string[]) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const url = resolveApiUrl(opts)
      try {
        if (action === undefined || action === 'list' || action === 'ls') {
          const r = await withSpinner('Fetching...', () => sourcesCall<OpensReport>(url, 'GET', `${base(id)}/opens`, undefined, jwt, 'Links'), opts)
          if (shouldOutputJson(opts)) return json({ id, links: r.links })
          process.stdout.write('\n' + linkLines(r.links).join('\n') + '\n')
          if (r.plan.links_per_page === 0 && r.upgrade_url) process.stdout.write(pc.dim(`\nRecipient links are part of Pro: ${r.upgrade_url}\n`))
          return
        }
        if (action === 'add' || action === 'new') {
          const name = args.join(' ').trim()
          if (name === '') bad('Give the link a name: aired links <id> add "Acme – Sarah"', opts)
          const link = await withSpinner('Making the link...', () => sourcesCall<RecipientLink>(url, 'POST', `${base(id)}/links`, { name }, jwt, 'Recipient link'), opts)
            .catch((err: Error & { status?: number; upgradeUrl?: string | null }) => {
              // Free: say what recipient links are and that they're Pro, not just "This needs Pro".
              if (err.status === 402) {
                outputError({ code: 'PLAN_LIMIT', message: recipientLinksNeedPro(err.upgradeUrl ?? null) }, opts)
                process.exit(ExitCode.API_ERROR)
              }
              throw err
            })
          if (shouldOutputJson(opts)) return json(link)
          process.stdout.write(`${pc.green('✓')} ${clean(link.name)}: ${pc.bold(link.url)}\n${pc.dim(`Send this link to them. See who opened it: aired opens ${id}`)}\n`)
          return
        }
        if (action === 'rename') {
          const [link, ...rest] = args
          const name = rest.join(' ').trim()
          if (link === undefined || !LINK_ID.test(link) || name === '') bad('Use: aired links <id> rename <link id> <new name>', opts)
          const out = await withSpinner('Saving...', () => sourcesCall<RecipientLink>(url, 'PATCH', `${base(id)}/links/${link}`, { name }, jwt, 'Rename'), opts)
          if (shouldOutputJson(opts)) return json(out)
          process.stdout.write(`${pc.green('✓')} Renamed to ${clean(out.name)}\n`)
          return
        }
        if (action === 'rm' || action === 'off' || action === 'revoke') {
          const [link] = args
          if (link === undefined || !LINK_ID.test(link)) bad('Use: aired links <id> rm <link id> (aired links <id> lists them)', opts)
          const out = await withSpinner('Turning it off...', () => sourcesCall<RecipientLink>(url, 'DELETE', `${base(id)}/links/${link}`, undefined, jwt, 'Turn off'), opts)
          if (shouldOutputJson(opts)) return json(out)
          process.stdout.write(`${pc.green('✓')} ${clean(out.name)} is turned off. ${pc.dim('It still opens the page but no longer counts opens.')}\n`)
          return
        }
        bad(`'${clean(action)}' isn't an action. Use list, add, rename or rm.`, opts)
      } catch (err) {
        fail(err, opts, id)
      }
    })
}

export function makeOpensCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('opens')
    .description('Who opened one of your pages: opens, visits, time on page and slides, per recipient link or confirmed email (last 90 days)')
    .argument('<id>', 'Page ID')
    .option('--days <n>', '7, 30 or 90 (default 90)')
    .action(async (id: string, cmdOpts: { days?: string }) => {
      const opts = globalOpts()
      if (cmdOpts.days !== undefined && !['7', '30', '90'].includes(cmdOpts.days)) bad('--days must be 7, 30 or 90.', opts)
      const jwt = signedIn(opts)
      try {
        const r = await withSpinner('Fetching...', () => sourcesCall<OpensReport>(resolveApiUrl(opts), 'GET', `${base(id)}/opens${cmdOpts.days ? `?days=${cmdOpts.days}` : ''}`, undefined, jwt, 'Opens'), opts)
        if (shouldOutputJson(opts)) return json(r)
        process.stdout.write('\n' + reportLines(r).join('\n') + '\n')
      } catch (err) {
        fail(err, opts, id)
      }
    })
}

export function makeAlertsCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('alerts')
    .description("Email me when it's opened: first (the first open), every (each visit, Pro) or off. Shows the page's alerts without a mode")
    .argument('<id>', 'Page ID')
    .argument('[mode]', 'off, first or every')
    .option('--digest', 'At most one email for the page an hour')
    .option('--no-digest', 'An email for each visit (still at most one every 5 minutes)')
    .option('--link <link>', 'Only for this recipient link (Pro)')
    .option('--email <email>', 'Only for this confirmed email on an "only these people" page (Pro)')
    .action(async (id: string, mode: string | undefined, cmdOpts: { digest?: boolean; link?: string; email?: string }) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const url = resolveApiUrl(opts)
      try {
        if (mode === undefined) {
          const r = await withSpinner('Fetching...', () => sourcesCall<{ alerts: Alert[]; alert_email: string | null }>(url, 'GET', `${base(id)}/alerts`, undefined, jwt, 'Alerts'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(alertLines(r.alerts, r.alert_email).join('\n') + '\n')
          return
        }
        const built = alertBody(mode, cmdOpts)
        if ('error' in built) bad(built.error, opts)
        const r = await withSpinner('Saving...', () => sourcesCall<{ alerts: Alert[]; alert_email: string | null }>(url, 'PUT', `${base(id)}/alerts`, built.body, jwt, 'Alert'), opts)
        if (shouldOutputJson(opts)) return json(r)
        process.stdout.write(`${pc.green('✓')} ${alertLines(r.alerts, r.alert_email).join('\n  ')}\n${pc.dim('Emails wait until the visit is over, so they can say how long it lasted. Your own views and link previews never count.')}\n`)
      } catch (err) {
        fail(err, opts, id)
      }
    })
}
