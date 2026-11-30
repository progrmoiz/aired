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

/**
 * Before a folder that isn't a build output goes public: the files that
 * will be in it, and what was left out, then a yes/no. True without asking
 * when there's no terminal (agents pass the folder they mean to publish).
 */
export async function confirmSite(site: ZippedSite, dir: string): Promise<boolean> {
  if (!isInteractive()) return true
  const paths = site.paths ?? []
  const shown = paths.slice(0, 15).map((x) => `  ${x}`).join('\n')
  const more = paths.length > 15 ? `\n  … and ${paths.length - 15} more` : ''
  const left = site.secretLike && site.secretLike.length > 0 ? `\n${pc.dim(`Left out (secrets or project config): ${site.secretLike.slice(0, 8).join(', ')}${site.secretLike.length > 8 ? ', …' : ''}`)}` : ''
  process.stderr.write(`\nThese files in ${dir} will be public at one link:\n${shown}${more}${left}\n\n`)
  const answer = await p.confirm({ message: `Publish these ${paths.length} files?`, initialValue: true })
  return !p.isCancel(answer) && answer === true
}
