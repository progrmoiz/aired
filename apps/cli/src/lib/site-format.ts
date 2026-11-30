import pc from 'picocolors'
import * as p from '@clack/prompts'
import { isInteractive } from './tty.js'
import type { ZippedSite } from '../core/site-zip.js'
import type { SiteInfo } from '../core/client.js'

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** "12 files, 340 KB" for a zipped folder, or "site.zip (1.2 MB)" for a zip as it came. */
export function siteSummary(site: ZippedSite): string {
  return site.files > 0 ? `${site.files} file${site.files === 1 ? '' : 's'}, ${size(site.bytes)}` : `a zip (${size(site.bytes)})`
}

/** Lines after a site publish or update: what's in it, and what was left out. */
export function siteLines(result: { site?: SiteInfo }, symlinks: string[], secretLike: string[] = []): string[] {
  const s = result.site
  if (s === undefined) return []
  const lines = [pc.dim('Site:    ') + `${s.files} file${s.files === 1 ? '' : 's'}, ${size(s.bytes)}`]
  const skipped = [
    ...secretLike.map((x) => `${x} (looks like a secret or project config)`),
    ...(s.skipped ?? []).map((x) => `${x.path} (${x.reason})`),
    ...symlinks.map((x) => `${x} (a symlink)`),
  ]
  if (skipped.length > 0) {
    lines.push(pc.dim(`Left out: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? `, and ${skipped.length - 5} more` : ''}`))
  }
  return lines
}

/** The files a site upload holds, for the JSON answer: their count and names (the first 200). */
export function uploadedFiles(site: ZippedSite | null): { count: number; names: string[]; truncated: boolean } | undefined {
  if (site === null || site.paths === undefined) return undefined
  return { count: site.paths.length, names: site.paths.slice(0, 200), truncated: site.paths.length > 200 }
}

/** "index.html, about.html, … and 12 more": the files uploaded, always shown after a folder goes up. */
export function filesLine(site: ZippedSite | null): string | null {
  if (site === null || site.paths === undefined || site.paths.length === 0) return null
  const shown = site.paths.slice(0, 10).join(', ')
  return pc.dim('Files:   ') + shown + (site.paths.length > 10 ? `, … and ${site.paths.length - 10} more` : '')
}

/**
 * Before a folder goes public. A build output (a project build, or a folder
 * git ignores as a whole) goes up as it is. Any other folder: in a terminal,
 * its files are listed (with those nothing in index.html links to) and the
 * person says yes; with no terminal (agents, CI) it's refused when it has
 * files nothing links to, unless --yes. Returns false when the person said
 * no; throws the refusal.
 */
export async function guardSite(site: ZippedSite, dir: string, opts: { build: boolean; yes: boolean; json: boolean }): Promise<boolean> {
  if (opts.build || site.buildOutput === true || opts.yes) return true
  const paths = site.paths ?? []
  const loose = site.unreferenced ?? []
  if (isInteractive() && !opts.json) {
    const shown = paths.slice(0, 15).map((x) => `  ${x}${loose.includes(x) ? pc.yellow('  (nothing links to it)') : ''}`).join('\n')
    const more = paths.length > 15 ? `\n  … and ${paths.length - 15} more` : ''
    const left = site.secretLike && site.secretLike.length > 0 ? `\n${pc.dim(`Left out (secrets or project config): ${site.secretLike.slice(0, 8).join(', ')}${site.secretLike.length > 8 ? ', …' : ''}`)}` : ''
    process.stderr.write(`\nThese files in ${dir} will be public at one link:\n${shown}${more}${left}\n\n`)
    const answer = await p.confirm({ message: `Publish these ${paths.length} files?`, initialValue: loose.length === 0 })
    return !p.isCancel(answer) && answer === true
  }
  if (loose.length === 0) return true
  throw new Error(
    `${dir} isn't a build output and has ${loose.length} file${loose.length === 1 ? '' : 's'} nothing in index.html links to (${loose.slice(0, 8).join(', ')}${loose.length > 8 ? ', …' : ''}). ` +
      'Publishing makes every file public. Publish just the site\'s folder, or pass --yes to publish them anyway.',
  )
}
