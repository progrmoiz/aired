import { readFileSync } from 'node:fs'
import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import { brandBody, kitLines, type BrandFlags, type BrandKit } from '../lib/brand-format.js'

/**
 * Your brand kit (routes/brand.ts), signed in:
 *   aired brand [show]               the kit
 *   aired brand set [file.json] ...  change it from flags and/or a JSON file
 *   aired brand clear --yes          delete it and its logos
 *   aired brand css                  the CSS variables block, to paste into a page
 *   aired brand fonts                the fonts a kit can use
 * Then publish with --brand.
 */

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Brand kits belong to an aired account. Run 'aired login' or set AIRED_API_KEY." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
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

type SetOpts = BrandFlags & { yes?: boolean }

export function makeBrandCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('brand')
    .description('Your brand kit: logo, colours and fonts that decks, docs and reports published with --brand use. show, set, clear, css, fonts')
    .argument('[action]', 'show (the default), set, clear, css or fonts')
    .argument('[file]', 'For set: a JSON file with the kit (the shape aired brand --json prints, or flat keys)')
    .option('--name <name>', 'set: the brand name (the logo\'s alt text)')
    .option('--primary <hex>', 'set: main colour, like #4f46e5')
    .option('--accent <hex>', 'set: second colour')
    .option('--background <hex>', 'set: page background (a dark one makes branded pages dark)')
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
    .option('-y, --yes', 'clear: don\'t ask')
    .addHelpText('after', [
      '',
      'Examples:',
      '  aired brand set --name "Acme" --primary "#4f46e5" --accent "#f59e0b" --font Inter --logo logo.svg',
      '  aired brand set brand.json',
      '  aired deck.md --brand',
      '  aired brand css',
      '',
      'Published with --brand, an HTML page gets the --brand-* CSS variables in <head>:',
      '  --brand-primary --brand-on-primary --brand-accent --brand-on-accent --brand-background --brand-text',
      '  --brand-muted --brand-subtle --brand-surface --brand-border --brand-font-heading --brand-font-body',
      '  --brand-radius --brand-space --brand-chart-1 --brand-chart-2 … --brand-chart-8 --brand-logo --brand-logo-light --brand-logo-dark',
    ].join('\n'))
    .action(async (action: string | undefined, file: string | undefined, cmdOpts: SetOpts) => {
      const opts = globalOpts()
      const url = resolveApiUrl(opts)
      const act = action ?? 'show'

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

      const jwt = signedIn(opts)
      try {
        if (act === 'show' || act === 'get') {
          const r = await withSpinner('Fetching...', () => sourcesCall<{ kit: BrandKit | null }>(url, 'GET', '/api/brand', undefined, jwt, 'Brand kit'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + kitLines(r.kit).join('\n') + '\n')
          return
        }
        if (act === 'css') {
          const r = await sourcesCall<{ kit: BrandKit | null }>(url, 'GET', '/api/brand', undefined, jwt, 'Brand kit')
          if (r.kit === null) bad('No brand kit yet. Set one with aired brand set.', opts)
          if (shouldOutputJson(opts)) return json({ css: r.kit.css, fonts_href: r.kit.fonts_href })
          if (r.kit.fonts_href !== null) process.stdout.write(`<link rel="stylesheet" href="${r.kit.fonts_href}">\n`)
          process.stdout.write(`<style>${r.kit.css}</style>\n`)
          return
        }
        if (act === 'set') {
          let fileBody: Record<string, unknown> | null = null
          if (file !== undefined) {
            try {
              const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown
              if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) bad(`${file} must hold a JSON object.`, opts)
              const p = parsed as Record<string, unknown>
              // `aired brand --json` prints { kit: {...} }: take the kit.
              fileBody = typeof p.kit === 'object' && p.kit !== null ? (p.kit as Record<string, unknown>) : p
            } catch (err) {
              if (err instanceof SyntaxError) bad(`${file} isn't valid JSON: ${err.message}`, opts)
              bad(`Can't read ${file}.`, opts)
            }
          }
          // commander turns --no-logo into logo: false, and leaves logo: undefined
          // otherwise... except it defaults negatable options to true. Treat true as "not given".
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
          if (Object.keys(body).length === 0) bad('Nothing to set. Pass flags like --primary "#4f46e5" --font Inter, or a JSON file.', opts)
          const r = await withSpinner('Saving...', () => sourcesCall<{ kit: BrandKit; warnings: string[]; created: boolean }>(url, 'PUT', '/api/brand', body, jwt, 'Brand kit'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(`${pc.green('✓')} ${r.created ? 'Brand kit saved' : 'Brand kit updated'}\n\n`)
          process.stdout.write(kitLines(r.kit).join('\n') + '\n')
          for (const w of r.warnings) process.stderr.write(pc.yellow(`Warning: ${w}`) + '\n')
          return
        }
        if (act === 'clear' || act === 'rm' || act === 'delete') {
          if (cmdOpts.yes !== true) bad('This deletes your brand kit and its logos. Pages already published keep their look. Run again with --yes.', opts)
          const r = await withSpinner('Deleting...', () => sourcesCall<{ ok: boolean; cleared: boolean }>(url, 'DELETE', '/api/brand', undefined, jwt, 'Brand kit'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write(r.cleared ? `${pc.green('✓')} Brand kit deleted\n` : 'There was no brand kit to delete.\n')
          return
        }
        bad(`'${clean(act)}' isn't an action. Use show, set, clear, css or fonts.`, opts)
      } catch (err) {
        fail(err, opts)
      }
    })
}
