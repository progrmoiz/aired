import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Command } from 'commander'
import { brandOption } from '../lib/brand-format.js'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { updatePage, uploadDocument } from '../core/client.js'
import { getToken, saveToken } from '../core/store.js'
import { isPdfPath, readPdf } from '../lib/pdf-file.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { inlineLocalImages, isMarkdownPath, type PageContent } from '../core/markdown.js'
import { contentLines } from '../lib/content-lines.js'
import { updateSite, type SiteInfo } from '../core/client.js'
import { isDirectory } from '../core/bundler.js'
import { isZipPath, zipFolder, type ZippedSite } from '../core/site-zip.js'
import { filesLine, guardSite, siteLines, siteSummary, uploadedFiles } from '../lib/site-format.js'

function formatExpiry(expiresAt: string | null): string {
  if (expiresAt === null) return 'Never (permanent)'
  const d = new Date(expiresAt)
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
}

export function makeUpdateCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('update')
    .description('Update an existing page using the stored token')
    .argument('<id>', 'Page ID')
    .argument('<file>', 'Path to the new HTML, Markdown (.md) or PDF file (a PDF replaces a document\'s file), or a folder or .zip (a multi-file site)')
    .option('-t, --title <title>', 'New title')
    .option('--deck', 'Show as slides: Markdown split on --- lines, or HTML <section> slides')
    .option('--brand [slug]', 'Apply a design system (aired brand list): --brand for your default, --brand <slug> for another. Markdown comes out in its theme colours, type, logo and footer; HTML gets its CSS variables')
    .option('--markdown', 'Treat the file as Markdown (automatic for .md files)')
    .option('-m, --message <note>', "A short note kept with this version in the page's history")
    .option('--include-maps', 'For a folder: include source maps (.map files), which are left out by default')
    .option('-y, --yes', "For a folder that isn't a build output: publish files nothing in index.html links to without asking")
    .action(async (id, file, cmdOpts) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)

      // Precedence (R6): local update_token wins; fallback to session JWT
      const token = getToken(id)
      const session = getSession()

      if (token === null && session === null && !apiKeyConfigured(opts)) {
        outputError({ code: 'VALIDATION', message: `No token found for page '${id}'. Run 'aired tokens' to list stored tokens.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      // Precedence: local token wins; fallback to JWT-only path
      const effectiveToken = token ?? ''
      const jwt = session?.jwt

      // A document's new PDF (PUT /api/documents/:id): same link, settings and opens.
      if (isPdfPath(file)) {
        const pdf = await readPdf(resolve(file))
        if (typeof pdf === 'string') {
          outputError({ code: 'VALIDATION', message: pdf }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        try {
          const fields: Record<string, string> = {}
          if (typeof cmdOpts.title === 'string') fields.title = cmdOpts.title
          if (typeof cmdOpts.message === 'string') fields.message = cmdOpts.message
          const result = await withSpinner('Uploading the PDF...', () => uploadDocument(baseUrl, pdf.bytes, pdf.name, fields, jwt, { id, token }), opts)
          if (shouldOutputJson(opts)) {
            const { update_token: _t, ...shown } = result
            process.stdout.write(JSON.stringify(shown, null, 2) + '\n')
          } else {
            process.stdout.write(pc.green('Updated!') + ' ' + pc.bold(result.url) + pc.dim(` (${pdf.name}${result.pages !== null ? `, ${result.pages} pages` : ''})`) + '\n')
          }
        } catch (err) {
          outputError({ code: 'API', message: (err as Error).message }, opts)
          process.exit(ExitCode.API_ERROR)
        }
        return
      }

      let html = ''
      let site: ZippedSite | null = null
      const markdown = cmdOpts.markdown === true || isMarkdownPath(file)
      try {
        // A folder or .zip replaces the page's files with a multi-file site (core/site-zip.ts).
        if (await isDirectory(resolve(file))) {
          site = await zipFolder(resolve(file), { includeMaps: cmdOpts.includeMaps === true })
          if (!(await guardSite(site, file, { build: false, yes: cmdOpts.yes === true, json: shouldOutputJson(opts) }))) process.exit(0)
        }
        else if (isZipPath(file)) {
          const zip = new Uint8Array(await readFile(resolve(file)))
          site = { zip, files: 0, bytes: zip.length, symlinks: [] }
        } else {
          html = await readFile(resolve(file), 'utf-8')
          if (markdown) html = inlineLocalImages(html, resolve(file))
        }
      } catch (err) {
        outputError({ code: 'VALIDATION', message: `Cannot read file '${file}': ${(err as Error).message}` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      try {
        const result = site !== null ? await withSpinner(
          `Updating with ${siteSummary(site)}...`,
          () => updateSite(baseUrl, id, site!.zip, effectiveToken, { title: cmdOpts.title, message: cmdOpts.message }, jwt),
          opts,
        ) : await withSpinner(
          'Updating...',
          () => {
            const deck = cmdOpts.deck === true
            const brand = brandOption(cmdOpts.brand)
        const content: PageContent = { ...(markdown ? { markdown: html, ...(deck ? { deck } : {}) } : deck ? { html, deck } : { html }), ...brand }
            return updatePage(baseUrl, id, content, effectiveToken, { title: cmdOpts.title, message: cmdOpts.message }, jwt)
          },
          opts,
        )

        // The server returns a token only when it authorised the update with
        // one. An update through the signed-in session (for example with a
        // token a claim already retired) returns none: keep the record as is.
        if (typeof result.update_token === 'string') {
          saveToken(result.id, result.update_token, {
            title: cmdOpts.title ?? null,
            url: result.url,
          })
        }

        if (shouldOutputJson(opts)) {
          // Leave the token out: it's already stored, and --json output tends
          // to end up in agent transcripts.
          const { update_token: _token, ...shown } = result
          const uploaded = uploadedFiles(site)
          process.stdout.write(JSON.stringify(uploaded !== undefined ? { ...shown, uploaded } : shown, null, 2) + '\n')
        } else {
          process.stdout.write(pc.green('Updated!') + ' ' + pc.bold(result.url) + '\n')
          process.stdout.write(pc.dim('Expires: ') + formatExpiry(result.expiresAt) + '\n')
          if (typeof result.version === 'number') {
            process.stdout.write(pc.dim('Version: ') + `${result.version} ` + pc.dim(`(the previous one is kept: aired versions ${id})`) + '\n')
          }
          for (const line of contentLines(result)) process.stdout.write(line + '\n')
          for (const line of siteLines(result as { site?: SiteInfo }, site?.symlinks ?? [], site?.secretLike ?? [])) process.stdout.write(line + '\n')
          const files = filesLine(site)
          if (files !== null) process.stdout.write(files + '\n')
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
