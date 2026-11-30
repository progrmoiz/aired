import { Command } from 'commander'
import { readFileSync, statSync } from 'node:fs'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { tokenCall, uploadCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { getToken } from '../core/store.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import { imageType, thumbLines, thumbnailArgs, type ThumbAnswer } from '../lib/transfer-format.js'

/**
 * A page's custom thumbnail (the worker's routes/thumbnail.ts): the image its
 * dashboard tile and link preview show.
 *   aired thumbnail <id>              what it is now
 *   aired thumbnail <id> <file>       upload a PNG, JPEG or WebP (up to 3 MB)
 *   aired thumbnail <id> --slide 3    the deck's slide 3
 *   aired thumbnail <id> --scroll 800 the page 800 pixels down
 *   aired thumbnail <id> --reset      back to the automatic screenshot
 * As the owner (signed in) or with the page's stored update token.
 */

const MAX_BYTES = 3 * 1024 * 1024

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

export function makeThumbnailCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('thumbnail')
    .description("Set the image a page shows in your dashboard and in link previews: an image file, a deck's slide, a scroll position, or --reset")
    .argument('<id>', 'Page ID')
    .argument('[file]', 'A PNG, JPEG or WebP image (up to 3 MB; 1200×630 is ideal)')
    .option('--slide <n>', "Use this slide of a deck")
    .option('--scroll <px>', 'Use the page this many pixels down')
    .option('--reset', 'Back to the automatic screenshot')
    .addHelpText(
      'after',
      '\nExamples:\n  aired thumbnail abc123 cover.png\n  aired thumbnail abc123 --slide 3\n  aired thumbnail abc123 --reset\n\n' +
        'Pages with a PIN, a list of people or a view limit keep a plain title card in link previews; the thumbnail shows only on your dashboard.',
    )
    .action(async (id: string, file: string | undefined, o: { slide?: string; scroll?: string; reset?: boolean }) => {
      const opts = globalOpts()
      const parsed = thumbnailArgs(file, o)
      if (!parsed.ok) bad(parsed.error, opts)
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) bad(`'${clean(id)}' isn't a page id`, opts)
      const url = resolveApiUrl(opts)
      const jwt = getSession()?.jwt
      const token = getToken(id)
      if (jwt === undefined && token === null && !apiKeyConfigured(opts)) {
        bad("Changing a page's thumbnail needs its owner signed in ('aired login' or AIRED_API_KEY) or its update token on this computer.", opts)
      }
      const path = `/api/pages/${encodeURIComponent(id)}/thumbnail`
      try {
        let r: ThumbAnswer
        if (parsed.kind === 'upload') {
          let bytes: Uint8Array
          try {
            if (statSync(parsed.file).size > MAX_BYTES) bad(`${clean(parsed.file)} is over 3 MB. Export a smaller JPEG or WebP.`, opts)
            bytes = new Uint8Array(readFileSync(parsed.file))
          } catch (err) {
            bad(`Couldn't read ${clean(parsed.file)}: ${(err as Error).message}`, opts)
          }
          const type = imageType(bytes)
          if (type === null) bad(`${clean(parsed.file)} isn't a PNG, JPEG or WebP image.`, opts)
          r = await withSpinner('Uploading...', () => uploadCall<ThumbAnswer>(url, path, bytes, type, jwt, token, 'Thumbnail'), opts)
        } else if (parsed.kind === 'moment') {
          r = await withSpinner('Taking the screenshot...', () => tokenCall<ThumbAnswer>(url, 'POST', path, parsed.body, jwt, token, 'Thumbnail'), opts)
        } else if (parsed.kind === 'reset') {
          r = await withSpinner('Resetting...', () => tokenCall<ThumbAnswer>(url, 'DELETE', path, undefined, jwt, token, 'Thumbnail'), opts)
        } else {
          r = await withSpinner('Fetching...', () => tokenCall<ThumbAnswer>(url, 'GET', path, undefined, jwt, token, 'Thumbnail'), opts)
        }
        if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(r, null, 2) + '\n')
        process.stdout.write(`${parsed.kind === 'show' ? '' : pc.green('✓ ')}${thumbLines(r).join('\n')}\n`)
      } catch (err) {
        const e = err as Error & { code?: string; status?: number }
        outputError({ code: e.code === 'RATE_LIMITED' ? 'RATE_LIMIT' : 'API', message: clean(e.status === 404 ? `Page '${id}' not found.` : e.message) }, opts)
        process.exit(e.code === 'RATE_LIMITED' ? ExitCode.RATE_LIMITED : ExitCode.API_ERROR)
      }
    })
}
