import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { duplicatePage } from '../core/client.js'
import { saveToken } from '../core/store.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'

/**
 * aired duplicate <id>: copy one of your pages to a new link (POST
 * /api/pages/:id/duplicate). The copy has the same current content, "Copy
 * of …" as its title, the same project, and default settings. Needs sign-in:
 * the copy belongs to an account.
 */
export function makeDuplicateCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('duplicate')
    .description('Copy one of your pages to a new link: same content, "Copy of …", same project, same PIN or people list (no view limit or expiry)')
    .argument('<id>', 'Page ID')
    .action(async (id: string) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)
      const session = getSession()
      if (session === null && !apiKeyConfigured(opts)) {
        outputError({ code: 'VALIDATION', message: "Duplicating a page needs sign-in: the copy goes in your account. Run 'aired login' first." }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      try {
        const copy = await withSpinner('Duplicating...', () => duplicatePage(baseUrl, id, session?.jwt), opts)
        // Keep the copy's token like any publish, so update and delete work by token too.
        if (typeof copy.update_token === 'string') saveToken(copy.id, copy.update_token, { title: copy.title, url: copy.url })

        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify(copy, null, 2) + '\n')
        } else {
          process.stdout.write(pc.green('Duplicated ') + pc.bold(id) + ' as ' + pc.bold(copy.id) + '\n')
          process.stdout.write(copy.url + '\n')
          process.stdout.write(pc.dim(`${copy.title ?? 'Untitled'}${copy.project ? ` · ${copy.project}` : ''}`) + '\n')
          if (copy.sharing) process.stdout.write(copy.sharing.message + '\n')
        }
      } catch (err) {
        const error = err as NodeJS.ErrnoException & Error
        if (error.code === 'RATE_LIMITED') {
          outputError({ code: 'RATE_LIMIT', message: error.message }, opts)
          process.exit(ExitCode.RATE_LIMITED)
        }
        outputError({ code: 'API', message: error.message }, opts)
        process.exit(ExitCode.API_ERROR)
      }
    })
}
