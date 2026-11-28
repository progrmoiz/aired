import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { getOembed } from '../core/client.js'

interface EmbedOpts {
  iframe?: boolean
  markdown?: boolean
  url?: boolean
}

export type EmbedCodes = { id: string; embed_url: string; iframe: string; markdown: string; width: number; height: number }

/**
 * The ways to put a page on another site: the frame's URL (for tools that
 * frame a link, like Confluence's iFrame macro), the <iframe> for HTML, and for
 * places that strip iframes (GitHub READMEs) the preview image linked to
 * the page.
 */
export function embedCodes(baseUrl: string, id: string, o: { title: string; html: string; width: number; height: number }): EmbedCodes {
  const alt = o.title.replace(/[[\]\\]/g, '').replace(/\s+/g, ' ').trim() || 'aired page'
  const enc = encodeURIComponent(id)
  return {
    id,
    embed_url: `${baseUrl}/embed/${enc}`,
    iframe: o.html,
    markdown: `[![${alt}](${baseUrl}/og/${enc})](${baseUrl}/p/${enc})`,
    width: o.width,
    height: o.height,
  }
}

export function makeEmbedCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('embed')
    .description('Print the code to show a page on another site: an iframe, its URL, and a linked image for READMEs')
    .argument('<id>', 'Page ID')
    .option('--iframe', 'Print only the <iframe> snippet')
    .option('--markdown', "Print only the Markdown image link (for GitHub READMEs, which don't allow iframes)")
    .option('--url', 'Print only the embed URL (for tools that frame a link, like Confluence)')
    .action(async (id: string, cmdOpts: EmbedOpts) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)
      try {
        const o = await withSpinner('Fetching...', () => getOembed(baseUrl, id), opts)
        const codes = embedCodes(baseUrl, id, o)
        // One snippet asked for: just it, piped or not (aired embed id --markdown >> README.md).
        if (cmdOpts.iframe) return void process.stdout.write(codes.iframe + '\n')
        if (cmdOpts.markdown) return void process.stdout.write(codes.markdown + '\n')
        if (cmdOpts.url) return void process.stdout.write(codes.embed_url + '\n')
        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify(codes, null, 2) + '\n')
          return
        }
        process.stdout.write('\n')
        process.stdout.write(pc.bold('Embed URL') + pc.dim('  (tools that frame a link, like Confluence)') + '\n' + codes.embed_url + '\n\n')
        process.stdout.write(pc.bold('HTML') + pc.dim('  (a site, a blog, docs)') + '\n' + codes.iframe + '\n\n')
        process.stdout.write(pc.bold('Markdown') + pc.dim("  (GitHub READMEs, which don't allow iframes: the preview image, linked)") + '\n' + codes.markdown + '\n')
      } catch (err) {
        const e = err as Error & { status?: number; apiCode?: string | null }
        if (e.apiCode === 'not_embeddable') {
          outputError({
            code: 'API',
            message: `This page can't be embedded: it has a PIN, is shared with named people, has a view limit, or embedding is off. Pages anyone can open embed; turn it back on with 'aired set ${id} --allow-embed'.`,
          }, opts)
          process.exit(ExitCode.API_ERROR)
        }
        outputError({ code: 'API', message: e.status === 404 ? `Page '${id}' not found, or it expired.` : e.message }, opts)
        process.exit(ExitCode.API_ERROR)
      }
    })
}
