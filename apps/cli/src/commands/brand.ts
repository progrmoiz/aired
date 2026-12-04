import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { downloadCall, sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import {
  brandBody,
  importKind,
  isSlug,
  kitLines,
  listLines,
  liveLines,
  systemLines,
  type BrandFlags,
  type BrandKit,
  type LiveComponents,
  type SystemFull,
  type SystemList,
} from '../lib/brand-format.js'

/**
 * Your design systems (routes/design-systems.ts), signed in. Several per
 * account, one default; publish with --brand (the default) or --brand <slug>.
 *
 *   aired brand [list]                      every system, the default marked
 *   aired brand show [slug]                 one (the default when left out)
 *   aired brand create <name> [--slug s] [--default]
 *   aired brand set [slug] [file.json] ...  change it: flags, a JSON file, --readme
 *   aired brand use <slug>                  make it the default
 *   aired brand default [slug|none]         show or choose the default ("none": no default)
 *   aired brand rename <slug> <new-slug>
 *   aired brand duplicate <slug> [--name]
 *   aired brand delete <slug> --yes
 *   aired brand import <file|url>           from tokens.css / CSS, DESIGN.md, tokens.json, or a website
 *   aired brand export [slug] [-o file]     a ZIP: README, tokens.json, tokens.css, logos, components
 *   aired brand css [slug]                  the <head> snippet: fonts and CSS variables
 *   aired brand book [slug]                 the brand book's link
 *   aired brand share <slug> on|off         share the brand book read-only by link
 *   aired brand fonts                       the fonts a system can use
 *   aired brand components [slug]           its live React components, by group, and how a page loads them
 *   aired brand bundle [slug] --js f [--css f] [--dts f] [--namespace N]   upload the components bundle
 *   aired brand component <slug> <Name> [--preview f] [--readme f] [--group G] [--height N] [--subtitle S] [--delete --yes]
 *   aired brand clear --yes                 delete the default (the brand kit's old command)
 */

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Design systems belong to an aired account. Run 'aired login' or set AIRED_API_KEY." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
}

/** A component file's text, read for upload; a file over the server's cap is refused here. */
function readFileText(file: string, kind: string, opts: GlobalOpts): string {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    bad(`Can't read ${file}.`, opts)
  }
  const cap = FILE_CAPS[kind]
  if (cap !== undefined && size > cap) bad(`${file} is ${Math.ceil(size / 1024)} KB; the limit for it is ${Math.round(cap / 1024)} KB.`, opts)
  try {
    return readFileSync(file, 'utf-8')
  } catch {
    bad(`Can't read ${file}.`, opts)
  }
}

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

function fail(err: unknown, opts: GlobalOpts): never {
  const e = err as Error & { code?: string }
  if (e.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: 'API', message: clean(e.message) }, opts)
  process.exit(ExitCode.API_ERROR)
}

const json = (data: unknown): void => void process.stdout.write(JSON.stringify(data, null, 2) + '\n')

type Opts = BrandFlags & {
  yes?: boolean; slug?: string; default?: boolean; theme?: string; readme?: string; output?: string; kind?: string
  js?: string; css?: string; dts?: string; namespace?: string; preview?: string; group?: string; height?: string; subtitle?: string; delete?: boolean
}

/** The caps the server checks, checked first so a big file isn't sent for nothing. */
const FILE_CAPS: Record<string, number> = { js: 6 * 1024 * 1024, css: 2 * 1024 * 1024, dts: 1.5 * 1024 * 1024, preview: 256 * 1024, readme: 64 * 1024 }

const ACTIONS = ['list', 'show', 'get', 'create', 'new', 'set', 'use', 'default', 'rename', 'duplicate', 'delete', 'rm', 'clear', 'import', 'export', 'css', 'book', 'share', 'fonts', 'components', 'bundle', 'component']

export function makeBrandCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('brand')
    .description('Your design systems: brand books (colours per theme, type, logo, README, components) that decks, docs and reports published with --brand use. list, show, create, set, use, default, import, export, book, delete, components, bundle, component')
    .argument('[action]', `${ACTIONS.filter((a) => !['get', 'new', 'rm'].includes(a)).join(', ')}`)
    .argument('[args...]', 'A slug, a name, a file or a URL, by action')
    .option('--slug <slug>', 'create/import: the slug to use (else one is made from the name)')
    .option('--default', 'create/import: make it the default')
    .option('--theme <id>', 'set: which theme --primary, --background … change (the first by default)')
    .option('--readme <file>', 'set: the brand book README, a Markdown file; component: the component\'s README')
    .option('--js <file>', 'bundle: bundle.js, one classic script that sets window.<namespace>')
    .option('--css <file>', 'bundle: bundle.css')
    .option('--dts <file>', 'bundle: index.d.ts (props are read from <Name>Props)')
    .option('--namespace <name>', 'bundle: what bundle.js assigns, like Acme for window.Acme')
    .option('--preview <file>', 'component: its preview.html, a small HTML page that renders it')
    .option('--group <name>', 'component: the section it\'s listed under, like Actions')
    .option('--height <px>', 'component: the preview\'s height, 40 to 4000 (it grows to fit)')
    .option('--subtitle <text>', 'component: a line under its name')
    .option('--delete', 'component: delete it (with --yes)')
    .option('-o, --output <file>', 'export: where to write the ZIP')
    .option('--kind <kind>', 'import: css, markdown or tokens (guessed from the file)')
    .option('--name <name>', 'set/create/duplicate/import: the name')
    .option('--primary <hex>', 'set: main colour, like #4f46e5')
    .option('--accent <hex>', 'set: second colour')
    .option('--background <hex>', 'set: page background')
    .option('--text <hex>', 'set: body text colour')
    .option('--chart <hexes>', 'set: up to 8 chart colours, comma-separated ("" removes them)')
    .option('--font <name>', 'set: one font for headings and body (aired brand fonts lists them)')
    .option('--heading-font <name>', 'set: font for headings')
    .option('--body-font <name>', 'set: font for body text')
    .option('--footer <text>', 'set: a short line under docs and on every slide')
    .option('--no-footer', 'set: remove the footer')
    .option('--radius <px>', 'set: corner radius, 0 to 32')
    .option('--density <d>', 'set: compact, comfortable or spacious')
    .option('--logo <file>', 'set: logo for light backgrounds (PNG, JPEG, WebP or SVG, up to 100 KB)')
    .option('--no-logo', 'set: remove the light logo')
    .option('--logo-dark <file>', 'set: logo for dark backgrounds')
    .option('--no-logo-dark', 'set: remove the dark logo')
    .option('-y, --yes', 'delete/clear: don\'t ask')
    .addHelpText('after', [
      '',
      'Examples:',
      '  aired brand create "Acme (client)" --default',
      '  aired brand import ./tokens.css --name "Acme"',
      '  aired brand import https://acme.com',
      '  aired brand set acme --primary "#4f46e5" --font Inter --logo logo.svg --readme BRAND.md',
      '  aired brand use acme',
      '  aired deck.md --brand            (the default)',
      '  aired deck.md --brand acme       (a named system)',
      '  aired brand export acme -o acme.zip',
      '  aired brand bundle acme --js dist/bundle.js --css dist/bundle.css --dts index.d.ts --namespace Acme',
      '  aired brand component acme Button --preview button.html --readme button.md --group Actions',
      '  aired brand components acme',
      '',
      'Agents: call list_design_systems first; use the default without asking; with several and no default, ask once.',
    ].join('\n'))
    .action(async (action: string | undefined, args: string[], cmdOpts: Opts) => {
      const opts = globalOpts()
      const url = resolveApiUrl(opts)
      const act = action ?? 'list'
      const [a1, a2] = args

      if (act === 'fonts') {
        try {
          const r = await sourcesCall<{ fonts: Array<{ name: string; category: string }>; system: Array<{ name: string }> }>(url, 'GET', '/api/brand/fonts', undefined, undefined, 'Fonts')
          if (shouldOutputJson(opts)) return json(r)
          const by = new Map<string, string[]>()
          for (const f of r.fonts) by.set(f.category, [...(by.get(f.category) ?? []), f.name])
          for (const [cat, names] of by) process.stdout.write(`${pc.bold(cat)}  ${names.join(', ')}\n`)
          process.stdout.write(`${pc.bold('system')}  ${r.system.map((f) => f.name).join(', ')}  ${pc.dim('(load nothing)')}\n`)
          return
        } catch (err) {
          fail(err, opts)
        }
      }
      if (!ACTIONS.includes(act)) {
        // `aired brand acme` reads as `aired brand show acme`.
        if (isSlug(act) && args.length === 0) return run('show', [act])
        bad(`'${clean(act)}' isn't an action. Use ${ACTIONS.filter((a) => !['get', 'new', 'rm'].includes(a)).join(', ')}.`, opts)
      }
      return run(act, args)

      async function run(act: string, args: string[]): Promise<void> {
        const [x, y] = args
        const jwt = signedIn(opts)
        const call = <T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', path: string, body?: unknown, label = 'Design system') => sourcesCall<T>(url, method, path, body, jwt, label)
        const list = () => call<SystemList>('GET', '/api/design-systems')
        /** The slug given, else the default; a sentence when there's none. */
        const slugOr = async (given: string | undefined): Promise<string> => {
          if (given !== undefined) {
            if (!isSlug(given)) bad(`'${clean(given)}' isn't a slug: lowercase letters, digits and dashes (aired brand list shows them).`, opts)
            return given
          }
          const l = await list()
          if (l.default === null) bad(l.systems.length === 0 ? 'No design systems yet. Make one: aired brand create "Acme"' : `No default design system: name one (${l.systems.map((s) => s.slug).join(', ')}).`, opts)
          return l.default
        }
        const path = (slug: string, rest = '') => `/api/design-systems/${encodeURIComponent(slug)}${rest}`
        const readText = (file: string, kind: string): string => readFileText(file, kind, opts)
        const showSystem = (s: SystemFull, head?: string) => {
          if (head !== undefined) process.stdout.write(`${pc.green('✓')} ${head}\n\n`)
          process.stdout.write(systemLines(s).join('\n') + '\n')
        }
        try {
          if (act === 'list') {
            const l = await withSpinner('Fetching...', list, opts)
            if (shouldOutputJson(opts)) return json(l)
            process.stdout.write(listLines(l).join('\n') + '\n')
            return
          }
          if (act === 'show' || act === 'get') {
            const slug = await slugOr(x)
            const r = await withSpinner('Fetching...', () => call<{ system: SystemFull }>('GET', path(slug)), opts)
            if (shouldOutputJson(opts)) return json(r)
            process.stdout.write('\n')
            showSystem(r.system)
            return
          }
          if (act === 'create' || act === 'new') {
            const name = x ?? cmdOpts.name
            if (name === undefined || name.trim() === '') bad('Give it a name: aired brand create "Acme (client)"', opts)
            if (cmdOpts.slug !== undefined && !isSlug(cmdOpts.slug)) bad('--slug is lowercase letters, digits and dashes.', opts)
            const r = await withSpinner('Creating...', () => call<{ system: SystemFull; warnings: string[] }>('POST', '/api/design-systems', { name, ...(cmdOpts.slug !== undefined ? { slug: cmdOpts.slug } : {}), ...(cmdOpts.default === true ? { make_default: true } : {}) }), opts)
            if (shouldOutputJson(opts)) return json(r)
            showSystem(r.system, `Made ${clean(r.system.name)} (${r.system.slug})${r.system.is_default ? ', the default' : ''}`)
            return
          }
          if (act === 'set') {
            // `aired brand set [slug] [file.json]`: a first word that's a slug (and not a file) names the system.
            let slugArg: string | undefined
            let file: string | undefined
            if (x !== undefined && isSlug(x) && !existsSync(x)) { slugArg = x; file = y } else file = x
            if (file !== undefined && !existsSync(file)) bad(`'${clean(file)}' isn't a design system's slug or a file.`, opts)
            const slug = await slugOr(slugArg)
            let fileBody: Record<string, unknown> | null = null
            if (file !== undefined) {
              try {
                const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
                if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) bad(`${file} must hold a JSON object.`, opts)
                const p = parsed as Record<string, unknown>
                fileBody = typeof p.kit === 'object' && p.kit !== null ? (p.kit as Record<string, unknown>) : typeof p.system === 'object' && p.system !== null ? (p.system as Record<string, unknown>) : p
              } catch (err) {
                if (err instanceof SyntaxError) bad(`${file} isn't valid JSON: ${err.message}`, opts)
                bad(`Can't read ${file}.`, opts)
              }
            }
            const flags: BrandFlags = { ...cmdOpts }
            if (flags.logo === true) delete flags.logo
            if (flags.logoDark === true) delete flags.logoDark
            if (flags.footer === true) delete flags.footer
            let body: Record<string, unknown>
            try {
              body = brandBody(flags, fileBody)
            } catch (err) {
              bad((err as Error).message, opts)
            }
            // A design system file's token families pass through (the server checks them).
            if (fileBody !== null) {
              const tokens = typeof fileBody.tokens === 'object' && fileBody.tokens !== null ? (fileBody.tokens as Record<string, unknown>) : fileBody
              for (const k of ['themes', 'roles', 'type', 'spacing', 'radii', 'shadows', 'components', 'readme']) {
                const v = k === 'components' || k === 'readme' ? fileBody[k] : tokens[k]
                if (v !== undefined) body[k] = v
              }
              if (Array.isArray(tokens.colors)) body.colors = tokens.colors
            }
            if (cmdOpts.readme !== undefined) {
              try {
                body.readme = readFileSync(cmdOpts.readme, 'utf-8')
              } catch {
                bad(`Can't read ${cmdOpts.readme}.`, opts)
              }
            }
            if (cmdOpts.theme !== undefined) body.theme = cmdOpts.theme
            if (Object.keys(body).filter((k) => k !== 'theme').length === 0) bad('Nothing to set. Pass flags like --primary "#4f46e5" --font Inter, --readme BRAND.md, or a JSON file.', opts)
            const r = await withSpinner('Saving...', () => call<{ system: SystemFull; warnings: string[] }>('PATCH', path(slug), body), opts)
            if (shouldOutputJson(opts)) return json(r)
            showSystem(r.system, `Updated ${clean(r.system.name)}`)
            for (const w of r.warnings) process.stderr.write(pc.yellow(`Warning: ${w}`) + '\n')
            return
          }
          if (act === 'use' || act === 'default') {
            if (x === undefined) {
              if (act === 'use') bad('Name the system to make the default: aired brand use <slug>', opts)
              const l = await list()
              if (shouldOutputJson(opts)) return json({ default: l.default, default_mode: l.default_mode, advice: l.advice })
              process.stdout.write((l.default !== null ? `Default: ${l.default}` : l.default_mode === 'none' ? 'No default (you chose none).' : 'No default yet.') + '\n')
              return
            }
            const none = x === 'none'
            if (!none && !isSlug(x)) bad(`'${clean(x)}' isn't a slug.`, opts)
            const r = await withSpinner('Saving...', () => call<{ default: string | null; default_mode: string }>('POST', '/api/design-systems/default', { slug: none ? null : x }), opts)
            if (shouldOutputJson(opts)) return json(r)
            process.stdout.write(none ? `${pc.green('✓')} No default: nothing is applied unless you name one (--brand <slug>).\n` : `${pc.green('✓')} ${r.default} is the default. aired deck.md --brand uses it.\n`)
            return
          }
          if (act === 'rename') {
            if (x === undefined || y === undefined) bad('aired brand rename <slug> <new-slug>', opts)
            if (!isSlug(x) || !isSlug(y)) bad('Slugs are lowercase letters, digits and dashes.', opts)
            const r = await withSpinner('Saving...', () => call<{ system: SystemFull }>('PATCH', path(x), { new_slug: y, ...(cmdOpts.name !== undefined ? { name: cmdOpts.name } : {}) }), opts)
            if (shouldOutputJson(opts)) return json(r)
            process.stdout.write(`${pc.green('✓')} ${x} is now ${r.system.slug}\n`)
            return
          }
          if (act === 'duplicate') {
            const slug = await slugOr(x)
            const r = await withSpinner('Copying...', () => call<{ system: SystemFull }>('POST', path(slug, '/duplicate'), { ...(cmdOpts.name !== undefined ? { name: cmdOpts.name } : {}), ...(cmdOpts.slug !== undefined ? { slug: cmdOpts.slug } : {}) }), opts)
            if (shouldOutputJson(opts)) return json(r)
            showSystem(r.system, `Copied ${slug} to ${r.system.slug}`)
            return
          }
          if (act === 'delete' || act === 'rm' || act === 'clear') {
            const slug = act === 'clear' ? await slugOr(undefined) : x
            if (slug === undefined) bad('Name the system to delete: aired brand delete <slug> --yes', opts)
            if (!isSlug(slug)) bad(`'${clean(slug)}' isn't a slug.`, opts)
            if (cmdOpts.yes !== true) bad(`This deletes the design system ${slug} and its logos. Pages already published keep their look. Run again with --yes.`, opts)
            const r = await withSpinner('Deleting...', () => call<{ ok: boolean; deleted: string; default: string | null }>('DELETE', path(slug)), opts)
            if (shouldOutputJson(opts)) return json(r)
            process.stdout.write(`${pc.green('✓')} Deleted ${slug}${r.default !== null ? pc.dim(`  (default: ${r.default})`) : ''}\n`)
            return
          }
          if (act === 'import') {
            if (x === undefined) bad('aired brand import <tokens.css | DESIGN.md | tokens.json | https://website>', opts)
            const body: Record<string, unknown> = {}
            if (/^https?:\/\//i.test(x)) body.url = x
            else {
              let text: string
              try {
                text = readFileSync(x, 'utf-8')
              } catch {
                bad(`Can't read ${x}.`, opts)
              }
              if (text.length > 512 * 1024) bad(`${x} is over 512 KB.`, opts)
              body.text = text
              body.kind = cmdOpts.kind ?? importKind(x, text)
            }
            if (cmdOpts.name !== undefined) body.name = cmdOpts.name
            if (cmdOpts.slug !== undefined) body.slug = cmdOpts.slug
            if (cmdOpts.default === true) body.make_default = true
            const r = await withSpinner('Importing...', () => call<{ system: SystemFull; notes: string[] }>('POST', '/api/design-systems/import', body, 'Import'), opts)
            if (shouldOutputJson(opts)) return json(r)
            showSystem(r.system, `Imported ${clean(r.system.name)} (${r.system.slug}) as a draft: check it in the brand book`)
            for (const n of r.notes) process.stderr.write(pc.dim(`Note: ${clean(n)}`) + '\n')
            return
          }
          if (act === 'export') {
            const slug = await slugOr(x)
            const out = cmdOpts.output ?? `${slug}-design-system.zip`
            const bytes = await withSpinner('Exporting...', () => downloadCall(url, path(slug, '/export'), jwt, 'Export'), opts)
            writeFileSync(out, bytes)
            if (shouldOutputJson(opts)) return json({ file: out, bytes: bytes.length })
            process.stdout.write(`${pc.green('✓')} Wrote ${out} (${Math.ceil(bytes.length / 1024)} KB): README.md, tokens.json, tokens.css, assets, components\n`)
            return
          }
          if (act === 'css') {
            const slug = await slugOr(x)
            const r = await call<{ system: SystemFull }>('GET', path(slug))
            if (shouldOutputJson(opts)) return json({ css: r.system.css, tokens_css: r.system.tokens_css, fonts_href: r.system.fonts_href })
            if (r.system.fonts_href !== null) process.stdout.write(`<link rel="stylesheet" href="${r.system.fonts_href}">\n`)
            process.stdout.write(`<style>\n${r.system.tokens_css}</style>\n`)
            return
          }
          if (act === 'book') {
            const slug = await slugOr(x)
            const r = await call<{ system: SystemFull }>('GET', path(slug))
            if (shouldOutputJson(opts)) return json({ book_url: r.system.book_url, share_url: r.system.share_url ?? null })
            process.stdout.write(`${r.system.book_url}\n`)
            if (r.system.share_url) process.stdout.write(pc.dim(`Shared (read-only): ${r.system.share_url}\n`))
            return
          }
          if (act === 'components') {
            const slug = await slugOr(x)
            const r = await withSpinner('Fetching...', () => call<LiveComponents & { slug: string }>('GET', path(slug, '/components')), opts)
            if (shouldOutputJson(opts)) return json(r)
            process.stdout.write(liveLines(slug, r).join('\n') + '\n')
            return
          }
          if (act === 'bundle') {
            const slug = await slugOr(x)
            const body: Record<string, unknown> = {}
            for (const k of ['js', 'css', 'dts'] as const) {
              const file = cmdOpts[k]
              if (file === undefined) continue
              body[k] = readText(file, k)
            }
            if (cmdOpts.namespace !== undefined) body.namespace = cmdOpts.namespace
            if (Object.keys(body).length === 0) bad('Nothing to upload. Pass --js dist/bundle.js (and --css, --dts, --namespace).', opts)
            const r = await withSpinner('Uploading...', () => call<LiveComponents & { warnings: string[] }>('PUT', path(slug, '/components/bundle'), body, 'Bundle'), opts)
            if (shouldOutputJson(opts)) return json(r)
            process.stdout.write(`${pc.green('✓')} Saved the components bundle of ${slug}\n\n${liveLines(slug, r).join('\n')}\n`)
            for (const w of r.warnings ?? []) process.stderr.write(pc.yellow(`Warning: ${clean(w)}`) + '\n')
            return
          }
          if (act === 'component') {
            if (x === undefined || y === undefined) bad('aired brand component <slug> <Name> --preview button.html --readme button.md --group Actions', opts)
            if (!isSlug(x)) bad(`'${clean(x)}' isn't a slug: lowercase letters, digits and dashes (aired brand list shows them).`, opts)
            if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(y)) bad(`'${clean(y)}' isn't a component name: a JavaScript name like Button or StatTile.`, opts)
            if (cmdOpts.delete === true) {
              if (cmdOpts.yes !== true) bad(`This deletes the component ${y} from ${x}. Run again with --yes.`, opts)
              const r = await withSpinner('Deleting...', () => call<{ ok: boolean; removed: string; kind: string }>('DELETE', path(x, `/components/${encodeURIComponent(y)}`), undefined, 'Component'), opts)
              if (shouldOutputJson(opts)) return json(r)
              process.stdout.write(`${pc.green('✓')} Deleted ${clean(r.removed)} from ${x}\n`)
              return
            }
            const body: Record<string, unknown> = {}
            if (cmdOpts.preview !== undefined) body.preview_html = readText(cmdOpts.preview, 'preview')
            if (cmdOpts.readme !== undefined) body.readme = readText(cmdOpts.readme, 'readme')
            if (cmdOpts.group !== undefined) body.group = cmdOpts.group
            if (cmdOpts.subtitle !== undefined) body.subtitle = cmdOpts.subtitle
            if (cmdOpts.height !== undefined) {
              const h = Number(cmdOpts.height)
              if (!Number.isInteger(h) || h < 40 || h > 4000) bad('--height is a whole number of px, 40 to 4000.', opts)
              body.height = h
            }
            if (Object.keys(body).length === 0) bad('Nothing to set. Pass --preview, --readme, --group, --height or --subtitle.', opts)
            const r = await withSpinner('Saving...', () => call<{ component: LiveComponents['components'][number]; created: boolean; warnings: string[] }>('PUT', path(x, `/components/${encodeURIComponent(y)}`), body, 'Component'), opts)
            if (shouldOutputJson(opts)) return json(r)
            const c = r.component
            process.stdout.write(`${pc.green('✓')} ${r.created ? 'Added' : 'Updated'} ${clean(c.name)} in ${x}${c.group !== '' ? pc.dim(` (${clean(c.group)})`) : ''}\n`)
            if (c.summary !== '') process.stdout.write(`  ${clean(c.summary)}\n`)
            process.stdout.write(`  ${pc.dim('Preview')} ${c.preview_url}\n  ${pc.dim('Use it ')} ${c.usage.element}\n`)
            for (const w of r.warnings ?? []) process.stderr.write(pc.yellow(`Warning: ${clean(w)}`) + '\n')
            return
          }
          if (act === 'share') {
            if (x === undefined || (y !== 'on' && y !== 'off')) bad('aired brand share <slug> on|off', opts)
            const slug = await slugOr(x)
            const r = await call<{ system: SystemFull }>('PATCH', path(slug), { share: y === 'on' ? 'link' : 'private' })
            if (shouldOutputJson(opts)) return json({ share: r.system.share, share_url: r.system.share_url ?? null })
            process.stdout.write(y === 'on' ? `${pc.green('✓')} Anyone with this link can read the brand book: ${r.system.share_url}\n` : `${pc.green('✓')} The brand book is private again; the old link stops working.\n`)
            return
          }
        } catch (err) {
          fail(err, opts)
        }
      }
    })
}

/** Kept for older callers: a kit in the brand kit shape, for the terminal. */
export { kitLines, type BrandKit }
