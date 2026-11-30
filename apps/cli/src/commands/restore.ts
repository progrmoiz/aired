import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { restoreExpiredPage } from '../core/client.js'
import { getToken } from '../core/store.js'

/**
 * `aired restore <id>` with no version: a page published without an account
 * lasts 30 days. For 30 days after it expires, its update token (stored on
 * this computer when it was published, or --token) brings it back for
 * another 30 days. Signing in keeps it for good.
 */
export async function restoreExpired(id: string, tokenOpt: string | undefined, opts: GlobalOpts): Promise<void> {
  const baseUrl = resolveApiUrl(opts)
  const token = tokenOpt ?? getToken(id)
  if (token === null || token === '') {
    outputError({ code: 'VALIDATION', message: `No token found for page '${id}'. Pass it with --token, or run 'aired tokens' to list stored tokens.` }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  try {
    const result = await withSpinner('Restoring...', () => restoreExpiredPage(baseUrl, id, token), opts)
    if (shouldOutputJson(opts)) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      return
    }
    const until = new Date(result.expiresAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
    process.stdout.write(pc.green('Restored!') + ' ' + pc.bold(result.url) + '\n')
    process.stdout.write(pc.dim('Expires: ') + until + '\n')
    process.stdout.write(pc.yellow('Lasts 30 days, sign in free to keep it: ') + 'npx aired login' + (result.claim_url ? pc.dim(` (or open ${result.claim_url})`) : '') + '\n')
  } catch (err) {
    outputError({ code: 'API', message: (err as Error).message }, opts)
    process.exit(ExitCode.API_ERROR)
  }
}
