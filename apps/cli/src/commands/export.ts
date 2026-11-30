import { Command } from 'commander'
import { existsSync, writeFileSync } from 'node:fs'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { exportPage } from '../core/client.js'
import { getToken } from '../core/store.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { USER_AGENT } from '../lib/constants.js'
import type { PageExport } from '../core/types.js'
import { downloadTarget, exportBody, exportSummary, type ExportFlags } from '../lib/export-flags.js'

export function makeExportCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('export')
    .description('Download a page as PNG, PowerPoint (decks), PDF, Markdown or HTML')
    .argument('<id>', 'Page ID')
    .option('--format <format>', 'png, pptx, pdf, md or html (or let -o name it: deck.pptx, slides.zip)')
    .option('-o, --out <file>', 'Where to save it (default: a name from the page title, here; - prints it)')
    .option('--slide <n|all>', 'png of a deck: one slide (default 1), or all as a .zip')
    .option('--full', 'png of a page: the whole page, not just the first screen')
    .option('--mobile', 'png of a page: at a phone\'s width (390 px)')
    .option('--scale <1|2>', 'png and pptx: pixel density (default 2)')
    .option('--editable', 'pptx: simple slides as text you can edit (the rest stay pictures)')
    .option('--notes', 'pptx and pdf of your own deck: add the speaker notes (signed in)')
    .option('--paper <size>', 'pdf of a doc or page: a4 or letter')
    .option('-f, --force', 'Overwrite the file if it exists (when -o is left out)')
    .action(async (id: string, cmdOpts: ExportFlags) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)
      const parsed = exportBody(cmdOpts)
      if ('error' in parsed) {
        outputError({ code: 'VALIDATION', message: parsed.error }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const token = getToken(id)
      const session = getSession()
      const signedIn = session !== null || apiKeyConfigured(opts)
      if (cmdOpts.notes && !signedIn) {
        outputError({ code: 'VALIDATION', message: "Speaker notes need sign-in. Run 'aired login' first." }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      if (token === null && !signedIn) {
        outputError({ code: 'VALIDATION', message: `No token found for page '${id}'. Run 'aired tokens' to list stored tokens, or sign in with 'aired login'.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      let result: PageExport
      try {
        result = await withSpinner('Exporting...', () => exportPage(baseUrl, id, { token: token ?? '', jwt: session?.jwt, body: parsed.body }), opts)
      } catch (err) {
        const error = err as NodeJS.ErrnoException & Error & { status?: number }
        if (error.code === 'RATE_LIMITED' || error.status === 502 || error.status === 503) {
          outputError({ code: error.code === 'RATE_LIMITED' ? 'RATE_LIMIT' : 'UNAVAILABLE', message: error.message }, opts)
          process.exit(ExitCode.RATE_LIMITED)
        }
        outputError({ code: 'API', message: error.message }, opts)
        process.exit(ExitCode.API_ERROR)
      }

      const target = downloadTarget(cmdOpts.out, result.filename, cmdOpts.force === true, existsSync)
      if ('error' in target) {
        outputError({ code: 'VALIDATION', message: `${target.error} The link works until ${result.expires_at}: ${result.download_url}` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const file = target.file
      let bytes: Buffer
      try {
        const resp = await fetch(result.download_url, { headers: { 'User-Agent': USER_AGENT } })
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
        bytes = Buffer.from(await resp.arrayBuffer())
        if (file === '-') {
          process.stdout.write(bytes)
          return
        }
        writeFileSync(file, bytes)
      } catch (err) {
        outputError({ code: 'API', message: `Couldn't download the file: ${(err as Error).message}. The link works until ${result.expires_at}: ${result.download_url}` }, opts)
        process.exit(ExitCode.API_ERROR)
      }

      if (shouldOutputJson(opts)) {
        process.stdout.write(JSON.stringify({ ...result, file }, null, 2) + '\n')
      } else {
        process.stdout.write(`${pc.green('✓ Saved')} ${file} ${pc.dim(`(${exportSummary(result)})`)}\n`)
        if (result.footer) process.stdout.write(pc.dim('  Free exports have a small "Made with aired" line. Pro removes it.\n'))
        if (result.format === 'pptx' && result.mode === 'editable' && (result.editable_slides ?? 0) < (result.slides ?? 0)) {
          process.stdout.write(pc.dim('  Slides with images, charts, tables or styled boxes stay pictures.\n'))
        }
      }
    })
}
