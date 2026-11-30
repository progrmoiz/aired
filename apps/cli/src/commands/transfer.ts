import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sessionOnlyCall, sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import { transferArgs, offerLines, acceptLines, viewLines, type Offer, type AcceptResult, type OfferView } from '../lib/transfer-format.js'

/**
 * Give pages to another aired account (the worker's routes/transfers.ts):
 *   aired transfer <id> [<id>…] <email>   offer pages; they get an Accept / Decline email
 *   aired transfer list                   your offers and what happened to them
 *   aired transfer cancel <offer>         cancel an open offer (tf_…)
 *   aired transfer accept <code>          accept an offer made to you (the code in the email)
 *   aired transfer decline <code>
 * Offering needs sign-in as the owner (aired login or AIRED_API_KEY; an
 * update token can't). Accepting needs `aired login` with the address the
 * offer went to: API keys can't accept.
 */

function fail(err: unknown, opts: GlobalOpts): never {
  const e = err as Error & { status?: number; code?: string }
  if (e.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: 'API', message: clean(e.message) }, opts)
  process.exit(ExitCode.API_ERROR)
}

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

const json = (data: unknown): void => void process.stdout.write(JSON.stringify(data, null, 2) + '\n')

export function makeTransferCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('transfer')
    .description('Give pages to another aired account by email (they accept from the email), or accept an offer made to you. list, cancel, accept, decline')
    .argument('<args...>', '<id> [<id>…] <email> · list · cancel <offer> · accept <code> · decline <code>')
    .addHelpText(
      'after',
      '\nExamples:\n  aired transfer abc123 client@acme.com\n  aired transfer abc123 def456 client@acme.com\n  aired transfer list\n  aired transfer cancel tf_0123456789abcdef\n  aired transfer accept tr_…\n\n' +
        'Nothing moves until the recipient accepts, signed in to aired with that address (7 days). The pages then leave your account with their history, views, links, comments and data.',
    )
    .action(async (args: string[]) => {
      const opts = globalOpts()
      const url = resolveApiUrl(opts)
      const parsed = transferArgs(args)
      if (!parsed.ok) bad(parsed.error, opts)
      const session = getSession()
      try {
        if (parsed.kind === 'accept' || parsed.kind === 'view') {
          if (session === null) bad("Accepting a transfer needs 'aired login' with the address the offer was sent to (API keys can't accept).", opts)
          if (parsed.kind === 'view') {
            const v = await withSpinner('Fetching...', () => sessionOnlyCall<OfferView>(url, 'POST', '/api/transfers/view', { code: parsed.code }, session.jwt, 'Transfer'), opts)
            if (shouldOutputJson(opts)) return json(v)
            process.stdout.write(viewLines(v).join('\n') + '\n')
            return
          }
          const r = await withSpinner('Accepting...', () => sessionOnlyCall<AcceptResult>(url, 'POST', '/api/transfers/accept', { code: parsed.code }, session.jwt, 'Transfer'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(acceptLines(r).join('\n') + '\n')
          return
        }
        if (parsed.kind === 'decline') {
          const r = await withSpinner('Declining...', () => sourcesCall<{ message?: string }>(url, 'POST', '/api/transfers/decline', { code: parsed.code }, session?.jwt, 'Transfer'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} ${clean(r.message ?? 'Declined.')}\n`)
          return
        }
        if (session === null && !apiKeyConfigured(opts)) {
          bad("Transferring pages needs sign-in as their owner: run 'aired login' or set AIRED_API_KEY. A page's update token can't transfer it.", opts)
        }
        const jwt = session?.jwt
        if (parsed.kind === 'list') {
          const r = await withSpinner('Fetching...', () => sourcesCall<{ transfers: Offer[] }>(url, 'GET', '/api/transfers', undefined, jwt, 'Transfers'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write((r.transfers.length === 0 ? ['No transfer offers.'] : r.transfers.flatMap((t) => offerLines(t))).join('\n') + '\n')
          return
        }
        if (parsed.kind === 'cancel') {
          const r = await withSpinner('Cancelling...', () => sourcesCall<{ transfer: Offer }>(url, 'DELETE', `/api/transfers/${encodeURIComponent(parsed.id)}`, undefined, jwt, 'Transfer'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} Cancelled ${parsed.id}. The pages stay in your account.\n`)
          return
        }
        if (parsed.kind !== 'offer') return
        const r = await withSpinner('Sending the offer...', () => sourcesCall<{ transfer: Offer; message?: string }>(url, 'POST', '/api/transfers', { pages: parsed.pages, email: parsed.email }, jwt, 'Transfer'), opts)
        if (shouldOutputJson(opts)) return json(r)
        process.stdout.write(`${pc.green('✓')} ${clean(r.message ?? 'Offer sent.')}\n${offerLines(r.transfer).join('\n')}\n${pc.dim(`Cancel it: aired transfer cancel ${r.transfer.id}`)}\n`)
      } catch (err) {
        fail(err, opts)
      }
    })
}
