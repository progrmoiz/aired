import pc from 'picocolors'
import type { PublishResult } from '../core/types.js'
import { clean } from './terminal-text.js'

/** What the CLI says about a doc or a deck after publishing it. */
export function contentLines(result: PublishResult): string[] {
  const brand = brandLines(result)
  if (result.kind === 'doc') return [pc.dim('Kind:    ') + 'Doc (rendered from Markdown)', ...brand]
  if (result.kind !== 'deck') return brand
  const lines = [
    ...brand,
    pc.dim('Slides:  ') + `${result.slides ?? 0}` + pc.dim('  (arrow keys, swipe, F for full screen)'),
    pc.dim('Slide 2: ') + `${result.url}#/2`,
  ]
  if (result.presenter_url !== undefined && (result.slides_with_notes ?? 0) > 0) {
    lines.push(pc.dim('Notes:   ') + result.presenter_url + pc.dim('  (only you, signed in)'))
  }
  return lines
}

/** With --brand: the kit that was applied, or why it wasn't. */
export function brandLines(result: PublishResult): string[] {
  const b = result.brand
  if (b === undefined) return []
  if (b.applied) return [pc.dim('Brand:   ') + clean(b.kit ?? 'applied')]
  return [pc.yellow('Brand:   ') + clean(b.message ?? 'not applied')]
}
