import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { Command } from 'commander'
import { brandOption } from '../lib/brand-format.js'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { wantTip, tipLine } from '../lib/upgrade-tip.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { publishHTML, uploadDocument, validateSession } from '../core/client.js'
import { isPdfPath, needsPdfExport, readPdf } from '../lib/pdf-file.js'
import { saveToken } from '../core/store.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { getSession, clearSession } from '../core/session.js'
import { isDirectory, bundleDirectory } from '../core/bundler.js'
import { detectProject } from '../core/project.js'
import { parseTtl } from '../lib/duration.js'
import { inlineLocalImages, isMarkdownPath, type PageContent } from '../core/markdown.js'
import { contentLines } from '../lib/content-lines.js'
import { outputWarnings, resolveFolder, type FolderSource } from '../lib/build-flow.js'

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    process.stdin.on('error', reject)
  })
}

function formatExpiry(expiresAt: string | null): string {
  if (expiresAt === null) return 'Never (permanent)'
  const d = new Date(expiresAt)
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
}

/** `aired publish file.pdf`: the PDF as a document page. Signed in only: documents live in an account. */
async function publishPdf(file: string, cmdOpts: Record<string, unknown>, opts: GlobalOpts, baseUrl: string): Promise<void> {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Publishing a PDF needs sign-in: documents live in your account. Run 'aired login' or set AIRED_API_KEY." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  const pdf = await readPdf(resolve(file))
  if (typeof pdf === 'string') {
    outputError({ code: 'VALIDATION', message: pdf }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  const fields: Record<string, string> = {}
  if (typeof cmdOpts.title === 'string') fields.title = cmdOpts.title
  if (typeof cmdOpts.pin === 'string') fields.pin = cmdOpts.pin
  if (cmdOpts.permanent === true) fields.permanent = 'true'
  else if (typeof cmdOpts.ttl === 'string') {
    const ttl = parseTtl(cmdOpts.ttl)
    if (ttl === null || ttl <= 0) {
      outputError({ code: 'VALIDATION', message: `Invalid --ttl value '${cmdOpts.ttl}'. Use formats like 1h, 24h, 7d, 30d` }, opts)
      process.exit(ExitCode.VALIDATION_ERROR)
    }
    fields.ttl = String(ttl)
  }
  if (typeof cmdOpts.reads === 'string') {
    const reads = parseInt(cmdOpts.reads, 10)
    if (isNaN(reads) || reads <= 0) {
      outputError({ code: 'VALIDATION', message: '--reads must be a positive integer' }, opts)
      process.exit(ExitCode.VALIDATION_ERROR)
    }
    fields.reads = String(reads)
  }
  const project = cmdOpts.project === false ? null : typeof cmdOpts.project === 'string' ? cmdOpts.project.trim() || null : detectProject(process.cwd())
  if (project !== null) fields.project = project
  if (cmdOpts.download === true) fields.allow_download = 'true'
  if (typeof cmdOpts.room === 'string') fields.room = cmdOpts.room
  try {
    const result = await withSpinner('Uploading the PDF...', () => uploadDocument(baseUrl, pdf.bytes, pdf.name, fields, session?.jwt), opts)
    if (typeof result.update_token === 'string') saveToken(result.id, result.update_token, { title: typeof cmdOpts.title === 'string' ? cmdOpts.title : null, url: result.url })
    if (shouldOutputJson(opts)) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      return
    }
    process.stdout.write('\n' + pc.green('Published!') + ' ' + pc.bold(result.url) + '\n')
    process.stdout.write(pc.dim('Document: ') + `${pdf.name}, ${(result.bytes / 1024 / 1024).toFixed(1)} MB${result.pages !== null ? `, ${result.pages} pages` : ''}${result.allow_download ? ', downloads on' : ''}\n`)
    process.stdout.write(pc.dim('Expires:  ') + formatExpiry(result.expiresAt) + '\n')
    process.stdout.write('\n' + pc.dim('Per person: ') + `npx aired links ${result.id} add "Acme – Sarah"` + pc.dim('  (then aired opens ' + result.id + ' shows the pages they read)') + '\n')
    process.stdout.write(pc.dim('New file:   ') + `npx aired update ${result.id} new.pdf\n`)
  } catch (err) {
    const error = err as NodeJS.ErrnoException & Error
    if (error.code === 'RATE_LIMITED') {
      outputError({ code: 'RATE_LIMIT', message: error.message }, opts)
      process.exit(ExitCode.RATE_LIMITED)
    }
    outputError({ code: 'API', message: error.message }, opts)
    process.exit(ExitCode.API_ERROR)
  }
}

export function makePublishCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('publish')
    .alias('p')
    .description('Publish an HTML, Markdown or PDF file, or a directory (or pipe via stdin)')
    .argument('[file]', 'Path to an HTML, .md or .pdf file, or a directory (omit to read stdin)')
    .option('-t, --title <title>', 'Custom title')
    .option('-p, --pin <pin>', 'PIN-protect the page')
    .option('--ttl <duration>', 'Expiry duration: 1h, 24h, 7d, 30d')
    .option('--permanent', 'No expiry')
    .option('--reads <n>', 'Max read count before page is gone')
    .option('--project <name>', 'Tag with a project (auto-detected from git/dir by default)')
    .option('--no-project', 'Do not tag this publish with a project')
    .option('--deck', 'Show as slides: Markdown split on --- lines, or HTML <section> slides')
    .option('--brand [slug]', 'Apply a design system (aired brand list): --brand for your default, --brand <slug> for another. Markdown comes out in its theme colours, type, logo and footer; HTML gets its CSS variables')
    .option('--markdown', 'Treat the input as Markdown (automatic for .md files)')
    .option('--build', 'For a project folder (package.json with a build script): build it and publish the output, without asking')
    .option('--no-build', "For a project folder: don't build; publish the last build output, or the folder as it is")
    .option('--download', 'PDF: show a Download button for the original file (off by default)')
    .option('--room <id>', 'PDF: put it in one of your data rooms (a room that isn\'t public locks it to the room)')
    .action(async (file, cmdOpts) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)

      // A PDF becomes a document page: shown page by page, with per-page tracking (POST /api/documents).
      if (typeof file === 'string' && needsPdfExport(file)) {
        outputError({ code: 'VALIDATION', message: `aired takes slides and documents as PDF. Export '${file}' as PDF (File > Export in PowerPoint, Keynote or Google Slides), then run: aired publish ${file.replace(/\.[^.]+$/, '.pdf')}` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      if (typeof file === 'string' && isPdfPath(file)) {
        await publishPdf(file, cmdOpts, opts, baseUrl)
        return
      }

      let html: string
      let source: FolderSource | null = null
      let warnings: string[] = []
      let markdown = cmdOpts.markdown === true
      if (file === undefined || file === '-') {
        if (process.stdin.isTTY) {
          outputError({ code: 'VALIDATION', message: 'Provide a file path, directory, or pipe HTML via stdin' }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        html = await readStdin()
      } else {
        const resolved = resolve(file)
        if (await isDirectory(resolved)) {
          try {
            // A project folder (package.json with a build script) is built first; see resolveFolder.
            const folder = await resolveFolder(resolved, cmdOpts.build as boolean | undefined, opts)
            source = folder
            html = await withSpinner('Bundling directory...', () => bundleDirectory(folder.dir), opts)
            if (folder.build !== null && folder.dir !== resolved) warnings = await outputWarnings(folder.dir)
          } catch (err) {
            outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
            process.exit(ExitCode.VALIDATION_ERROR)
          }
        } else {
          try {
            html = await readFile(resolved, 'utf-8')
            if (isMarkdownPath(resolved)) markdown = true
            // Local images in Markdown go into the page, so they show once published.
            if (markdown) html = inlineLocalImages(html, resolved)
          } catch (err) {
            outputError({ code: 'VALIDATION', message: `Cannot read file '${file}': ${(err as Error).message}` }, opts)
            process.exit(ExitCode.VALIDATION_ERROR)
          }
        }
      }

      // Warn if bundled HTML is large
      const sizeBytes = new TextEncoder().encode(html).byteLength
      const sizeMB = sizeBytes / (1024 * 1024)
      if (sizeMB > 2) {
        if (!shouldOutputJson(opts)) {
          process.stderr.write(pc.yellow(`Warning: the ${markdown ? 'Markdown' : 'bundled HTML'} is ${sizeMB.toFixed(1)} MB (limit: 2 MB). Upload may fail.\n`))
        }
      }

      const publishOpts: Parameters<typeof publishHTML>[2] = {}
      if (cmdOpts.title !== undefined) publishOpts.title = cmdOpts.title
      if (cmdOpts.pin !== undefined) publishOpts.pin = cmdOpts.pin
      if (cmdOpts.permanent === true) {
        publishOpts.permanent = true
      } else if (cmdOpts.ttl !== undefined) {
        const ttlSeconds = parseTtl(cmdOpts.ttl)
        if (ttlSeconds === null || ttlSeconds <= 0) {
          outputError({ code: 'VALIDATION', message: `Invalid --ttl value '${cmdOpts.ttl}'. Use formats like 1h, 24h, 7d, 30d` }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        publishOpts.ttl = ttlSeconds
      }
      if (cmdOpts.reads !== undefined) {
        const reads = parseInt(cmdOpts.reads, 10)
        if (isNaN(reads) || reads <= 0) {
          outputError({ code: 'VALIDATION', message: '--reads must be a positive integer' }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        publishOpts.reads = reads
      }

      // Resolve the project tag. commander sets `project` to false for --no-project,
      // a string for --project <name>, and true (the --no-project default) otherwise.
      let resolvedProject: string | null
      if (cmdOpts.project === false) {
        resolvedProject = null
      } else if (typeof cmdOpts.project === 'string') {
        resolvedProject = cmdOpts.project.trim() || null
      } else {
        resolvedProject = detectProject(process.cwd())
      }
      if (resolvedProject !== null) publishOpts.project = resolvedProject
      // The once-a-day Pro line: asked for only when it would be printed (lib/upgrade-tip.ts).
      if (wantTip(!shouldOutputJson(opts))) publishOpts.askForTip = true

      // Read session for optional JWT auth
      const session = getSession()
      let jwt = session?.jwt

      // Validate the session before relying on it. If the server has revoked
      // the token, publishing with it would silently fall back to anonymous
      // (7-day expiry) — so detect that here, clear the dead session, and warn
      // loudly instead of letting the page quietly expire.
      // With AIRED_API_KEY the key decides the account, so the session doesn't matter.
      const usingKey = apiKeyConfigured(opts)
      if (!usingKey && session !== null && jwt !== undefined) {
        try {
          const serverUser = await validateSession(baseUrl, jwt)
          if (serverUser === null) {
            clearSession()
            jwt = undefined
            if (!shouldOutputJson(opts)) {
              process.stderr.write(
                pc.yellow('Your aired session expired — publishing anonymously (expires in 7 days).\n') +
                pc.dim('Run `aired login` to publish to your account.\n'),
              )
            }
          }
        } catch {
          // Couldn't reach the server to validate — proceed optimistically with
          // the token rather than blocking a publish on a flaky network.
        }
      }

      try {
        const deck = cmdOpts.deck === true
        const brand = brandOption(cmdOpts.brand)
        const content: PageContent = { ...(markdown ? { markdown: html, ...(deck ? { deck } : {}) } : deck ? { html, deck } : { html }), ...brand }
        const result = await withSpinner('Publishing...', () => publishHTML(baseUrl, content, publishOpts, jwt), opts)

        saveToken(result.id, result.update_token, {
          title: cmdOpts.title ?? null,
          url: result.url,
        })

        const build =
          source !== null && source.build !== null
            ? {
                framework: source.build.framework,
                built: source.built,
                output: relative(resolve(file ?? '.'), source.dir) || '.',
                ...(warnings.length > 0 ? { warnings } : {}),
              }
            : null
        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify(build !== null ? { ...result, build } : result, null, 2) + '\n')
        } else {
          process.stdout.write('\n')
          const asLogin = usingKey ? ' (via AIRED_API_KEY)' : jwt !== undefined && session !== null ? ` as @${session.user.login}` : ''
          process.stdout.write(pc.green('Published!') + ' ' + pc.bold(result.url) + asLogin + '\n')
          // The server only adds claim_url to anonymous publishes (including an expired session).
          if (result.claim_url !== undefined) {
            process.stdout.write(pc.dim(`Keep it in your account: ${result.claim_url}`) + '\n')
          }
          process.stdout.write(pc.dim('Token:   ') + result.update_token + '\n')
          process.stdout.write(pc.dim('Expires: ') + formatExpiry(result.expiresAt) + '\n')
          if (resolvedProject !== null) {
            process.stdout.write(pc.dim('Project: ') + resolvedProject + '\n')
          }
          if (build !== null) {
            process.stdout.write(pc.dim('Built:   ') + `${source!.build!.frameworkName}, ${build.output}/${build.built ? '' : ' (existing build)'}\n`)
          }
          for (const line of contentLines(result)) process.stdout.write(line + '\n')
          for (const w of warnings) process.stderr.write(pc.yellow(`Warning: ${w}`) + '\n')
          process.stdout.write('\n')
          if (build !== null) {
            process.stdout.write(pc.dim('Rebuild on save: ') + `npx aired watch ${file} --id ${result.id}\n`)
          } else {
            process.stdout.write(pc.dim('Update:  ') + `npx aired update ${result.id} ${markdown ? 'new-file.md' : 'new-file.html'}\n`)
          }
          process.stdout.write(pc.dim('Delete:  ') + `npx aired delete ${result.id}\n`)
          const tip = tipLine(result.prompt)
          if (tip !== null) process.stdout.write('\n' + pc.dim(tip) + '\n')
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
