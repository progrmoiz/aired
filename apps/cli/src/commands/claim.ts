import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { getRecord, listTokens, replaceToken } from '../core/store.js'
import { getSession } from '../core/session.js'
import { claimPage, claimBatch } from '../core/client.js'
import { tokenForServer, tokensForServer } from '../core/auto-claim.js'

export function makeClaimCommand(globalOpts: () => GlobalOpts): Command {
  const cmd = new Command('claim')
    .description('Claim pages to your aired account')
    .argument('[id]', 'Page ID to claim')
    .option('--all', 'Claim all locally stored pages')
    .action(async (id: string | undefined, cmdOpts) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)

      const session = getSession()
      if (session === null) {
        outputError({ code: 'AUTH', message: "Run `aired login` first" }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      if (cmdOpts.all === true) {
        // Claim the local tokens for pages on this server only: a token
        // never goes to another origin than the one its page lives on.
        const tokens = tokensForServer(listTokens(), baseUrl)
        if (tokens.length === 0) {
          process.stdout.write('No local tokens to claim.\n')
          return
        }

        const CHUNK_SIZE = 100
        let totalClaimed = 0
        let totalFailed = 0
        const failedIds: string[] = []

        for (let i = 0; i < tokens.length; i += CHUNK_SIZE) {
          const chunk = tokens.slice(i, i + CHUNK_SIZE)
          const items = chunk.map((t) => ({ id: t.id, update_token: t.token }))

          try {
            const result = await claimBatch(baseUrl, session.jwt, items)
            // Claiming retires the old tokens; store the new ones right away,
            // for the ids this request sent and nothing else.
            const sent = new Set(chunk.map((t) => t.id))
            for (const [claimedId, newToken] of Object.entries(result.tokens ?? {})) {
              if (sent.has(claimedId) && typeof newToken === 'string' && newToken.startsWith('at_')) replaceToken(claimedId, newToken)
            }
            const chunkFailedIds = result.failed.map((f) => (typeof f === 'string' ? f : f.id))
            totalClaimed += result.claimed.length
            totalFailed += chunkFailedIds.length
            failedIds.push(...chunkFailedIds)

            if (opts.verbose) {
              for (const claimedId of result.claimed) {
                process.stdout.write(pc.green('claimed') + ` ${claimedId}\n`)
              }
              for (const failedId of chunkFailedIds) {
                process.stdout.write(pc.red('failed') + `  ${failedId}\n`)
              }
            }
          } catch (err) {
            outputError({ code: 'API', message: (err as Error).message }, opts)
            process.exit(ExitCode.API_ERROR)
          }
        }

        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify({ claimed: totalClaimed, failed: totalFailed, failedIds }, null, 2) + '\n')
        } else {
          process.stdout.write(`Claimed ${totalClaimed} · Failed ${totalFailed}\n`)
        }
        return
      }

      // Single page claim
      if (id === undefined) {
        outputError({ code: 'VALIDATION', message: 'Provide a page ID or use --all' }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      // The same rule as --all and login: the token only goes back to the
      // origin its page was published on, never to whatever --api-url or
      // AIRED_API_URL is set to.
      const local = tokenForServer(id, getRecord(id), baseUrl)
      if (!local.ok) {
        const message =
          local.reason === 'missing'
            ? `No local token for ${id}`
            : local.pageOrigin !== null
              ? `${id} was published on ${local.pageOrigin}, not ${baseUrl}. Its token only goes back there: run with --api-url ${local.pageOrigin}`
              : `No page address is stored for ${id}, so its token isn't sent to ${baseUrl}`
        outputError({ code: 'VALIDATION', message }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const token = local.token

      try {
        const result = await claimPage(baseUrl, session.jwt, id, token)
        // Claiming retires the old token; store the new one.
        if (typeof result.update_token === 'string') replaceToken(id, result.update_token)
        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify({ ok: true, id }, null, 2) + '\n')
        } else {
          process.stdout.write(pc.green('Claimed') + ` ${id}\n`)
        }
      } catch (err) {
        outputError({ code: 'API', message: `Claim failed: ${(err as Error).message}` }, opts)
        process.exit(ExitCode.API_ERROR)
      }
    })

  return cmd
}
