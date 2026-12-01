import { Command } from 'commander'
import pc from 'picocolors'
import { existsSync, writeFileSync } from 'node:fs'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { downloadCall, sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import { closingBody, settingsLines, type ClosingFlags, type Settings } from '../lib/closing-format.js'

/**
 * Closing tools (routes/closing.ts), signed in only:
 *   aired closing <id>                                      what's on
 *   aired closing <id> --cta "Book a call" --cta-url <https>  the book-a-call button (free)
 *   aired closing <id> --accept [--signers 2]               "Accept" with a typed signature (Pro)
 *   aired closing <id> --lead [--work-email]                ask for name and email first (Pro)
 *   aired closing <id> --no-cta | --no-accept | --no-lead   turn one off
 *   aired acceptances <id> [receipt <acc> [-o file] | rm <acc>]
 *   aired leads <id> [--csv [-o file]] [rm <lead>]
 * Names, emails and signatures were typed by viewers: they're cleaned of
 * control characters before they reach the terminal.
 */

type Accept = { signers: number; show: boolean; label: string }
type Acceptance = { id: string; name: string; email: string; signature: string; version: string; accepted_at: string; receipt_url: string }
type Lead = { id: string; name: string; email: string; first_seen_at: string; visits: number; opens: number; total_seconds: number; cta_clicks: number }

const ACCEPTANCE_ID = /^ac_[A-Za-z0-9_-]{16}$/
const LEAD_ID = /^ld_[A-Za-z0-9_-]{16}$/

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Closing tools need sign-in. Run 'aired login' or set AIRED_API_KEY." }, opts)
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
  if (e.status === 402) {
    outputError({ code: 'PLAN_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.API_ERROR)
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
const when = (iso: string) => iso.replace('T', ' ').slice(0, 16) + ' UTC'

export function makeClosingCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('closing')
    .description('Closing tools on a page: a book-a-call button (free), "Accept" with a typed signature and asking for name and email first (Pro)')
    .argument('<id>', 'Page ID')
    .option('--cta <label>', 'Book-a-call button text, with --cta-url')
    .option('--no-cta', 'Turn the button off')
    .option('--cta-url <url>', 'Where the button goes: an https:// link (Calendly, Cal.com, ...)')
    .option('--accept', 'Turn on Accept (Pro)')
    .option('--no-accept', 'Turn Accept off')
    .option('--signers <n>', 'How many different people may accept (1-20, default 1)')
    .option('--accept-label <text>', 'Accept button text (default "Accept proposal")')
    .option('--hide-accepted', 'Don\'t show "Accepted by ..." on the page')
    .option('--lead', 'Ask for name and email before viewing (Pro)')
    .option('--no-lead', 'Stop asking')
    .option('--work-email', 'With --lead: refuse Gmail, Outlook and other webmail')
    .addHelpText('after', '\nExamples:\n  aired closing abc123 --cta "Book a call" --cta-url https://cal.com/you\n  aired closing abc123 --accept --signers 2\n  aired closing abc123 --lead --work-email\n  aired closing abc123 --no-accept\n\nAccept keeps an acceptance record (name, email, time, page version), not a legal e-signature.\nSee who accepted: aired acceptances <id>. Leads: aired leads <id>.')
    .action(async (id: string, flags: ClosingFlags) => {
      const opts = globalOpts()
      const built = closingBody(flags)
      if ('error' in built) bad(built.error, opts)
      const jwt = signedIn(opts)
      const url = resolveApiUrl(opts)
      try {
        const change = Object.keys(built.body).length > 0
        const s = await withSpinner(change ? 'Saving...' : 'Fetching...', () => sourcesCall<Settings>(url, change ? 'PUT' : 'GET', `${base(id)}/closing`, change ? built.body : undefined, jwt, 'Closing tools'), opts)
        if (shouldOutputJson(opts)) return json(s)
        process.stdout.write((change ? `${pc.green('✓')} Saved.\n` : '') + settingsLines(s).join('\n') + '\n')
      } catch (err) {
        fail(err, opts, id)
      }
    })
}

export function makeAcceptancesCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('acceptances')
    .description('Who accepted one of your pages, and their receipt PDFs. receipt <acc>, rm <acc>, reset (remove all)')
    .argument('<id>', 'Page ID')
    .argument('[action]', 'list (the default), receipt, rm or reset')
    .argument('[acc]', 'The acceptance id (ac_...)')
    .option('-o, --output <file>', 'With receipt: where to save the PDF')
    .option('--force', 'Overwrite the file')
    .action(async (id: string, action: string | undefined, acc: string | undefined, cmdOpts: { output?: string; force?: boolean }) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const url = resolveApiUrl(opts)
      try {
        if (action === undefined || action === 'list' || action === 'ls') {
          const r = await withSpinner('Fetching...', () => sourcesCall<{ acceptances: Acceptance[]; accept: Accept | null }>(url, 'GET', `${base(id)}/acceptances`, undefined, jwt, 'Acceptances'), opts)
          if (shouldOutputJson(opts)) return json(r)
          if (r.acceptances.length === 0) {
            process.stdout.write(r.accept ? 'Nobody has accepted this page yet.\n' : `Accept is off for this page. Turn it on: aired closing ${id} --accept\n`)
            return
          }
          process.stdout.write(`\n${pc.bold(`${r.acceptances.length} acceptance${r.acceptances.length === 1 ? '' : 's'}`)}${r.accept ? ` of ${r.accept.signers}` : ''}\n`)
          for (const a of r.acceptances) process.stdout.write(`  ${clean(a.name)} <${clean(a.email)}>  ${pc.dim(when(a.accepted_at))}  ${pc.dim(a.id)}\n`)
          process.stdout.write(pc.dim(`\nReceipt: aired acceptances ${id} receipt <id>. These are acceptance records, not legal e-signatures.\n`))
          return
        }
        if (action === 'reset') {
          const r = await withSpinner('Resetting...', () => sourcesCall<{ deleted: number }>(url, 'DELETE', `${base(id)}/acceptances`, undefined, jwt, 'Reset'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} Removed ${r.deleted} acceptance${r.deleted === 1 ? '' : 's'} and their receipts. People can accept again.\n`)
          return
        }
        if (acc === undefined || !ACCEPTANCE_ID.test(acc)) bad(`Use: aired acceptances ${id} ${clean(action)} <ac_...> (aired acceptances ${id} lists them)`, opts)
        if (action === 'receipt' || action === 'pdf') {
          const file = cmdOpts.output ?? `acceptance-${id}-${acc}.pdf`
          if (existsSync(file) && !cmdOpts.force) bad(`${file} already exists. Pass --force to overwrite it, or -o <file>.`, opts)
          const bytes = await withSpinner('Making the receipt...', () => downloadCall(url, `${base(id)}/acceptances/${acc}/receipt`, jwt, 'Receipt'), opts)
          writeFileSync(file, bytes)
          if (shouldOutputJson(opts)) return json({ id, acceptance: acc, file, bytes: bytes.byteLength })
          process.stdout.write(`${pc.green('✓')} Saved ${file}\n`)
          return
        }
        if (action === 'rm' || action === 'delete') {
          const r = await withSpinner('Deleting...', () => sourcesCall<{ deleted: boolean }>(url, 'DELETE', `${base(id)}/acceptances/${acc}`, undefined, jwt, 'Delete'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} Deleted ${acc} and its receipt.\n`)
          return
        }
        bad(`'${clean(action)}' isn't an action. Use list, receipt, rm or reset.`, opts)
      } catch (err) {
        fail(err, opts, id)
      }
    })
}

export function makeLeadsCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('leads')
    .description('Who gave their name and email before viewing one of your pages, with their opens. --csv to export, rm <lead>')
    .argument('<id>', 'Page ID')
    .argument('[action]', 'list (the default) or rm')
    .argument('[lead]', 'The lead id (ld_...)')
    .option('--csv', 'The leads as CSV (to stdout, or -o)')
    .option('-o, --output <file>', 'With --csv: where to save it')
    .option('--force', 'Overwrite the file')
    .action(async (id: string, action: string | undefined, lead: string | undefined, cmdOpts: { csv?: boolean; output?: string; force?: boolean }) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const url = resolveApiUrl(opts)
      try {
        if (action === 'rm' || action === 'delete') {
          if (lead === undefined || !LEAD_ID.test(lead)) bad(`Use: aired leads ${id} rm <ld_...>`, opts)
          const r = await withSpinner('Deleting...', () => sourcesCall<{ deleted: boolean }>(url, 'DELETE', `${base(id)}/leads/${lead}`, undefined, jwt, 'Delete'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} Deleted ${lead}.\n`)
          return
        }
        if (action !== undefined && action !== 'list' && action !== 'ls') bad(`'${clean(action)}' isn't an action. Use list or rm.`, opts)
        if (cmdOpts.csv) {
          const bytes = await withSpinner('Fetching...', () => downloadCall(url, `${base(id)}/leads.csv`, jwt, 'Leads'), opts)
          if (cmdOpts.output === undefined) return void process.stdout.write(Buffer.from(bytes))
          if (existsSync(cmdOpts.output) && !cmdOpts.force) bad(`${cmdOpts.output} already exists. Pass --force to overwrite it.`, opts)
          writeFileSync(cmdOpts.output, bytes)
          process.stderr.write(`${pc.green('✓')} Saved ${cmdOpts.output}\n`)
          return
        }
        const r = await withSpinner('Fetching...', () => sourcesCall<{ leads: Lead[]; lead: { company: boolean } | null }>(url, 'GET', `${base(id)}/leads`, undefined, jwt, 'Leads'), opts)
        if (shouldOutputJson(opts)) return json(r)
        if (r.leads.length === 0) {
          process.stdout.write(r.lead ? 'Nobody has given their name and email yet.\n' : `This page doesn't ask for name and email. Turn it on: aired closing ${id} --lead\n`)
          return
        }
        process.stdout.write(`\n${pc.bold(`${r.leads.length} lead${r.leads.length === 1 ? '' : 's'}`)} ${pc.dim('(as typed, not verified)')}\n`)
        for (const l of r.leads) {
          const opens = `${l.opens} open${l.opens === 1 ? '' : 's'}${l.cta_clicks ? `, clicked the button ${l.cta_clicks}×` : ''}`
          process.stdout.write(`  ${clean(l.name)} <${clean(l.email)}>  ${pc.dim(`${l.first_seen_at.slice(0, 10)} · ${opens} · ${l.id}`)}\n`)
        }
        process.stdout.write(pc.dim(`\nExport: aired leads ${id} --csv -o leads.csv\n`))
      } catch (err) {
        fail(err, opts, id)
      }
    })
}
