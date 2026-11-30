// Only types and terminal-text, so the CLI's tests load it directly.
import type { DiffTextBlock, PageVersionInfo, VersionDiffResult, VersionsResult } from '../core/client.js'
import { clean } from './terminal-text.js'

/** How a diff is coloured: picocolors in the CLI, plain in tests. */
export type DiffColors = {
  red: (s: string) => string
  green: (s: string) => string
  dim: (s: string) => string
  bold: (s: string) => string
  strikethrough: (s: string) => string
}

export const plainColors: DiffColors = { red: (s) => s, green: (s) => s, dim: (s) => s, bold: (s) => s, strikethrough: (s) => s }

/**
 * The two versions `aired versions <id> --diff [a] [b]` compares: none
 * given, the live one against the one before it; one, that one against the
 * one before it; two, the first against the second. A string says why not.
 */
export function diffPair(history: VersionsResult, args: string[]): { from: number; to: number } | string {
  const nums = history.versions.map((v) => v.version)
  const parsed: number[] = []
  for (const a of args) {
    const n = Number(a)
    if (!Number.isInteger(n) || n < 1) return `Invalid version '${a}'. Use numbers from 'aired versions ${history.id}'.`
    if (!nums.includes(n)) return `Version ${n} isn't in this page's history.`
    parsed.push(n)
  }
  if (parsed.length > 2) return 'Give at most two versions: --diff <from> <to>.'
  if (parsed.length === 2) return { from: parsed[0]!, to: parsed[1]! }
  const to = parsed[0] ?? history.current ?? nums[0]
  if (to === undefined || to === null) return 'This page has no versions yet.'
  const before = nums.filter((n) => n < to).sort((x, y) => y - x)[0]
  if (before === undefined) return `Version ${to} is the oldest kept: there's nothing before it to compare with.`
  return { from: before, to }
}

/** A version's name, else what changed in it, else its title, as one table cell. */
export function versionNote(v: PageVersionInfo): string {
  return [v.restored_from !== null ? `restored from ${v.restored_from}` : '', v.message ?? v.summary ?? v.title ?? '']
    .filter((s) => s !== '')
    .map((s) => clean(s))
    .join(' · ')
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/**
 * Page text made safe to sit between diff marks: a backslash before every
 * backslash and every mark ({+ +} [- -]), so page text can't forge a change
 * or make an addition read as a removal (same as the worker's escapeMarks).
 */
export function escapeMarks(s: string): string {
  let out = s.replace(/\\/g, '\\\\')
  for (let i = 0; i < 2; i++) out = out.replace(/\{\+|\+\}|\[-|-\]/g, (m) => `${m[0]}\\${m[1]}`)
  return out
}

function textBlock(b: DiffTextBlock, c: DiffColors): string {
  if (b.op === 'skip') return c.dim(`  … ${plural(b.count, 'unchanged block')} …`)
  if (b.op === '=') return c.dim(`  ${escapeMarks(clean(b.text))}`)
  const line = b.parts
    .map((p) => {
      const t = escapeMarks(clean(p.text, true))
      return p.op === '=' ? t : p.op === '+' ? c.green(`{+${t}+}`) : c.red(c.strikethrough(`[-${t}-]`))
    })
    .join(' ')
  return line
    .split('\n')
    .map((l) => `${c.bold('~')} ${l}`)
    .join('\n')
}

/**
 * A diff for the terminal: who made each side, the summary, then the
 * words (or, with `source`, the lines) that changed. Page text has its
 * control characters removed, so it can't move the cursor or recolour the
 * screen.
 */
export function renderDiff(d: VersionDiffResult, opts: { source: boolean; colors: DiffColors }): string {
  const c = opts.colors
  const side = (v: PageVersionInfo) =>
    `v${v.version}${v.current ? ' (live)' : ''}${v.message !== null ? ` "${clean(v.message)}"` : ''}`
  const out: string[] = [c.bold(clean(d.url)), `${side(d.from)} → ${side(d.to)}`, d.summary !== null ? clean(d.summary) : 'Too large to compare in detail.', '']
  if (opts.source) {
    const s = d.source
    if (s === undefined) out.push('No source view in this answer.')
    else if (s.status === 'too_large') out.push(s.reason)
    else if (s.status === 'same') out.push('The source is the same.')
    else {
      out.push(c.dim(`${s.format === 'markdown' ? 'Markdown' : 'HTML'}: ${plural(s.added, 'line')} added, ${plural(s.removed, 'line')} removed`))
      for (const l of s.lines) {
        if (l.op === 'skip') out.push(c.dim(`@@ ${plural(l.count, 'unchanged line')} @@`))
        else if (l.op === '+') out.push(c.green(`+ ${clean(l.text)}`))
        else if (l.op === '-') out.push(c.red(`- ${clean(l.text)}`))
        else out.push(c.dim(`  ${clean(l.text)}`))
      }
      if (s.truncated) out.push(c.dim('… more changes not shown'))
    }
  } else {
    const t = d.text
    if (t === undefined) out.push('No text view in this answer.')
    else if (t.status === 'too_large') out.push(t.reason)
    else if (t.status === 'same') out.push('The visible text is the same. Try --source to see the HTML.')
    else {
      for (const b of t.blocks) out.push(textBlock(b, c))
      if (t.truncated) out.push(c.dim('… more changes not shown'))
    }
  }
  return out.join('\n')
}
