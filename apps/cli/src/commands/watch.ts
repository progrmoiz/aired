import { watch as watchPath, type FSWatcher } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { Command } from 'commander'
import { brandOption } from '../lib/brand-format.js'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { outputError, ExitCode, shouldOutputJson } from '../lib/output.js'
import { publishHTML, updatePage } from '../core/client.js'
import { getToken, saveToken } from '../core/store.js'
import { getSession } from '../core/session.js'
import { isDirectory, bundleDirectory } from '../core/bundler.js'
import { detectProject } from '../core/project.js'
import { inlineLocalImages, isMarkdownPath, type PageContent } from '../core/markdown.js'
import { buildProject, outputWarnings, resolveFolder } from '../lib/build-flow.js'
import type { ProjectBuild } from '../core/build.js'
import { ignoredPath, ignoredProjectPath } from '../core/watch-paths.js'
import { createHash } from 'node:crypto'
import { publishSite, updateSite } from '../core/client.js'
import { zipFolder } from '../core/site-zip.js'
import { guardSite } from '../lib/site-format.js'

/** How long a file has to stay unchanged before it's sent: editors write in bursts. */
const SETTLE_MS = 400

function stamp(): string {
  return new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function makeWatchCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('watch')
    .description('Publish a file or folder, then update the page every time you save it. Open tabs reload by themselves')
    .argument('<path>', 'An HTML or Markdown (.md) file, or a folder')
    .option('--id <id>', 'Update this existing page instead of publishing a new one')
    .option('-t, --title <title>', 'Title')
    .option('--deck', 'Show as slides: Markdown split on --- lines, or HTML <section> slides')
    .option('--brand [slug]', 'Apply a design system on every save: your default, or the one named')
    .option('--markdown', 'Treat the file as Markdown (automatic for .md files)')
    .option('--no-build', "For a project folder: don't build; watch its last build output instead (run your own build --watch)")
    .option('--bundle', 'For a folder: inline everything into one HTML page instead of publishing every file as a site')
    .option('-y, --yes', "For a folder that isn't a build output: publish files nothing in index.html links to without asking")
    .action(async (target: string, cmdOpts: { id?: string; title?: string; deck?: boolean; brand?: boolean | string; markdown?: boolean; build?: boolean; bundle?: boolean; yes?: boolean }) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)
      let path = resolve(target)
      const dir = await isDirectory(path)
      // A project folder (package.json with a build script) is built, and
      // rebuilt on every save to its source. --no-build watches its output.
      let project: ProjectBuild | null = null
      let outDir = path
      if (dir) {
        try {
          const folder = await resolveFolder(path, cmdOpts.build === false ? false : true, opts)
          if (folder.built) {
            project = folder.build
            outDir = folder.dir
          } else {
            path = folder.dir
            outDir = folder.dir
          }
        } catch (err) {
          outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
      }
      const markdown = !dir && (cmdOpts.markdown === true || isMarkdownPath(path))
      const jwt = getSession()?.jwt
      const quiet = shouldOutputJson(opts)
      const say = (line: string) => {
        if (!quiet) process.stderr.write(line + '\n')
      }
      const event = (e: Record<string, unknown>) => {
        if (quiet) process.stdout.write(JSON.stringify(e) + '\n')
      }

      let firstBuild = project !== null
      const brand = brandOption(cmdOpts.brand)
      // A folder is a multi-file site (every file, core/site-zip.ts) unless --bundle.
      const siteMode = dir && cmdOpts.bundle !== true
      let guarded = false
      const readZip = async (): Promise<Uint8Array> => {
        if (project !== null) {
          if (firstBuild) firstBuild = false
          else await buildProject(project, false)
        }
        const site = await zipFolder(outDir)
        // Checked once, before the first upload; later saves send what the person already agreed to.
        if (!guarded) {
          guarded = true
          if (!(await guardSite(site, outDir, { build: project !== null, yes: cmdOpts.yes === true, json: quiet }))) process.exit(0)
        }
        say(pc.dim(`Files: ${site.files} (${(site.paths ?? []).slice(0, 8).join(', ')}${site.files > 8 ? ', …' : ''})`))
        return site.zip
      }
      type Payload = { kind: 'page'; content: PageContent; key: string } | { kind: 'site'; zip: Uint8Array; key: string }
      const readPayload = async (): Promise<Payload> => {
        if (siteMode) {
          const zip = await readZip()
          return { kind: 'site', zip, key: createHash('sha256').update(zip).digest('hex') }
        }
        const content = await read()
        return { kind: 'page', content, key: JSON.stringify(content) }
      }
      const sendUpdate = (pageId: string, p: Payload, extra: { title?: string }) =>
        p.kind === 'site'
          ? updateSite(baseUrl, pageId, p.zip, getToken(pageId) ?? '', extra, jwt)
          : updatePage(baseUrl, pageId, p.content, getToken(pageId) ?? '', extra, jwt)
      const read = async (): Promise<PageContent> => ({ ...(await readContent()), ...brand })
      const readContent = async (): Promise<PageContent> => {
        if (project !== null) {
          // The first read uses the build resolveFolder just ran.
          if (firstBuild) firstBuild = false
          else await buildProject(project, false)
        }
        if (dir) {
          const html = await bundleDirectory(outDir)
          return cmdOpts.deck === true ? { html, deck: true } : { html }
        }
        let text = await readFile(path, 'utf-8')
        if (markdown) {
          text = inlineLocalImages(text, path)
          return { markdown: text, ...(cmdOpts.deck === true ? { deck: true } : {}) }
        }
        return cmdOpts.deck === true ? { html: text, deck: true } : { html: text }
      }

      let id = cmdOpts.id
      let last: string
      try {
        const payload = await readPayload()
        last = payload.key
        if (id === undefined) {
          const project = detectProject(process.cwd())
          const publishOpts = { ...(cmdOpts.title !== undefined ? { title: cmdOpts.title } : {}), ...(project !== null ? { project } : {}) }
          const result = payload.kind === 'site' ? await publishSite(baseUrl, payload.zip, publishOpts, jwt) : await publishHTML(baseUrl, payload.content, publishOpts, jwt)
          saveToken(result.id, result.update_token, { title: cmdOpts.title ?? null, url: result.url })
          id = result.id
          say(pc.green('Published ') + pc.bold(result.url))
          event({ event: 'published', id: result.id, url: result.url, version: result.version ?? null })
        } else {
          if (getToken(id) === null && jwt === undefined && process.env['AIRED_API_KEY'] === undefined) {
            outputError({ code: 'VALIDATION', message: `No token found for page '${id}'. Sign in with 'aired login', or watch without --id to publish a new page.` }, opts)
            process.exit(ExitCode.VALIDATION_ERROR)
          }
          const result = await sendUpdate(id, payload, { ...(cmdOpts.title !== undefined ? { title: cmdOpts.title } : {}) })
          say(pc.green('Updated ') + pc.bold(result.url) + (result.version !== undefined ? pc.dim(` v${result.version}`) : ''))
          event({ event: 'updated', id, url: result.url, version: result.version ?? null })
        }
      } catch (err) {
        outputError({ code: 'API', message: (err as Error).message }, opts)
        process.exit(ExitCode.API_ERROR)
      }
      const pageId = id
      if (project !== null) for (const w of await outputWarnings(outDir)) say(pc.yellow(`Warning: ${w}`))

      say(
        pc.dim(
          project !== null
            ? `Watching ${basename(path)}/. Every save runs \`${project.command.join(' ')}\` and updates the page (each one is kept as a version). Ctrl-C to stop.`
            : `Watching ${dir ? `${basename(path)}/` : basename(path)}. Every save updates the page (each one is kept as a version). Ctrl-C to stop.`,
        ),
      )

      let timer: NodeJS.Timeout | null = null
      let sending = false
      let again = false
      const send = async () => {
        if (sending) {
          again = true
          return
        }
        sending = true
        try {
          const payload = await readPayload()
          if (payload.key === last) return
          const result = await sendUpdate(pageId, payload, {})
          last = payload.key
          say(pc.dim(stamp()) + ' ' + pc.green('Updated') + (result.version !== undefined ? pc.dim(` v${result.version}`) : ''))
          event({ event: 'updated', id: pageId, url: result.url, version: result.version ?? null })
        } catch (err) {
          // A half-written file, a failed build or a blip: say so and keep watching.
          say(pc.dim(stamp()) + ' ' + pc.red(`Not updated: ${(err as Error).message}`))
          event({ event: 'error', id: pageId, message: (err as Error).message })
        } finally {
          sending = false
          if (again) {
            again = false
            schedule()
          }
        }
      }
      const schedule = () => {
        if (timer !== null) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          void send()
        }, SETTLE_MS)
      }

      let watcher: FSWatcher
      try {
        // A file is watched through its folder: many editors save by writing
        // a new file and renaming it over the old one, which ends a watch on
        // the file itself.
        watcher = dir
          ? watchPath(path, { recursive: true }, (_type, name) => {
              if (typeof name === 'string' && (project !== null ? ignoredProjectPath(name, project.outDirs) : ignoredPath(name))) return
              schedule()
            })
          : watchPath(dirname(path), (_type, name) => {
              if (name === null || name === basename(path)) schedule()
            })
      } catch (err) {
        outputError({ code: 'VALIDATION', message: `Cannot watch '${target}': ${(err as Error).message}` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const stop = () => {
        watcher.close()
        say(pc.dim('Stopped watching.'))
        process.exit(ExitCode.SUCCESS)
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
    })
}
