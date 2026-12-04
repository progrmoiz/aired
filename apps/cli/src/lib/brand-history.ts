import pc from 'picocolors'
import { clean } from './terminal-text.js'

/**
 * A design system's history in the terminal (aired brand history | diff |
 * restore; routes/ds-versions.ts on the Worker). Names, labels, who and via
 * are the account holder's text: cleaned of control codes before printing.
 */

export type SystemVersion = {
  n: number
  current: boolean
  created_at: string
  by: string | null
  via: string | null
  pipeline?: boolean
  message: string | null
  summary: string | null
  restored_from: number | null
  book_url?: string
}

export type VersionList = { slug: string; current: number | null; versions: SystemVersion[]; keeps: string; editing?: 'page' | 'code' }

export type VersionChange = { area: string; name: string | null; change: 'added' | 'removed' | 'changed'; before: string | null; after: string | null }

export type VersionRead = {
  version: SystemVersion
  system: Record<string, unknown>
  diff: { from: number | null; to: number; summary: string; changes: VersionChange[] }
}

export type LastChange = { by: string | null; at: string; via: string; note: string | null; pipeline?: boolean }

const when = (iso: string) => iso.slice(0, 16).replace('T', ' ')

/** Every version, newest first: number, when, who, via, label and what changed. */
export function historyLines(l: VersionList): string[] {
  if (l.versions.length === 0) return [`No versions of ${l.slug} yet. Every change from now on makes one.`]
  const width = Math.max(...l.versions.map((v) => String(v.n).length))
  const lines: string[] = []
  for (const v of l.versions) {
    const head = `${v.current ? pc.green('●') : ' '} ${pc.bold(`v${String(v.n).padStart(width)}`)}  ${pc.dim(when(v.created_at))}  ${clean(v.by ?? 'unknown')} ${pc.dim(`via ${clean(v.via ?? 'unknown')}`)}`
    lines.push(head)
    const what = [v.message !== null ? `“${clean(v.message)}”` : null, v.summary !== null ? clean(v.summary) : null].filter((x): x is string => x !== null).join(pc.dim(' · '))
    if (what !== '') lines.push(`  ${' '.repeat(width + 1)}  ${what}`)
  }
  lines.push('', pc.dim(`Your plan keeps ${l.keeps}. See one: aired brand diff ${l.slug} <n>   Put one back: aired brand restore ${l.slug} <n>`))
  if (l.editing === 'code') lines.push(pc.yellow('This system is kept in code: restoring is refused until you set it back (aired brand set ' + l.slug + ' --editing page).'))
  return lines
}

/** What changed between two versions: the plain-words line, then each token. */
export function diffLines(r: VersionRead, slug: string): string[] {
  const d = r.diff
  const lines = [pc.bold(`${slug}: ${d.from !== null ? `v${d.from} → v${d.to}` : `v${d.to}`}`) + pc.dim(`  ${when(r.version.created_at)} · ${clean(r.version.by ?? 'unknown')} via ${clean(r.version.via ?? 'unknown')}`)]
  if (r.version.message !== null) lines.push(`“${clean(r.version.message)}”`)
  lines.push('', clean(d.summary))
  if (d.changes.length > 0) lines.push('')
  for (const c of d.changes.slice(0, 200)) {
    const mark = c.change === 'added' ? pc.green('+') : c.change === 'removed' ? pc.red('-') : pc.yellow('~')
    const name = c.name !== null ? ` ${clean(c.name)}` : ''
    const values = c.change === 'changed' && (c.before !== null || c.after !== null)
      ? `  ${pc.dim(clean(c.before ?? '–'))} → ${clean(c.after ?? '–')}`
      : c.change === 'added' && c.after !== null ? `  ${clean(c.after)}` : c.change === 'removed' && c.before !== null ? `  ${pc.dim(clean(c.before))}` : ''
    lines.push(`${mark} ${pc.dim(c.area)}${name}${values}`)
  }
  if (d.changes.length > 200) lines.push(pc.dim(`… and ${d.changes.length - 200} more`))
  if (r.version.book_url) lines.push('', pc.dim(`View it: ${r.version.book_url}`))
  return lines
}

/** The "changed by" line for aired brand show. */
export function lastChangeLine(l: LastChange | null | undefined, editing: 'page' | 'code' | undefined): string[] {
  const out: string[] = []
  if (l) out.push(`${pc.dim('Changed     ')}${when(l.at)} by ${clean(l.by ?? 'unknown')} via ${clean(l.via)}${l.note ? ` · “${clean(l.note)}”` : ''}`)
  if (editing === 'code') out.push(`${pc.dim('Editing     ')}kept in code: synced from its repository (changes need --sync)`)
  else if (l?.pipeline) out.push(pc.yellow('A pipeline updates this system. Edits made here may be overwritten.'))
  return out
}
