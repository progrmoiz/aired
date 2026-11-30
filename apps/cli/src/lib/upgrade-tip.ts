// The one quiet line `aired publish` may print for a signed-in Free account:
// what Pro adds to "who opened it", at most once a day. The Worker decides
// whether there's a line (lib/upgrade-prompts.ts: signed in, Free, billing on,
// not shown today on any machine) and only when the CLI asks for one, which
// it does only for human output in a terminal that hasn't turned tips off.
// Imports only terminal-text.ts (itself import-free), so tests load it directly.
import { clean } from './terminal-text.js'

/** Header that asks the Worker for the line. */
export const PROMPT_HEADER = 'X-Aired-Prompt'

/** AIRED_NO_TIPS=1 (or any value but 0/false/empty) turns the line off for good. */
export function tipsOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env['AIRED_NO_TIPS'] ?? '').trim().toLowerCase()
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no'
}

/** Ask only when the line would be printed: human output (a terminal, not --json or --quiet) and tips on. */
export function wantTip(humanOutput: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return humanOutput && !tipsOff(env)
}

/** The line to print from a publish answer's `prompt`, or null. Server text reaches the terminal without control codes. */
export function tipLine(prompt: unknown): string | null {
  if (typeof prompt !== 'object' || prompt === null) return null
  const { place, text, url } = prompt as { place?: unknown; text?: unknown; url?: unknown }
  if (place !== 'cli' || typeof text !== 'string' || typeof url !== 'string' || !/^https?:\/\//.test(url)) return null
  return `${clean(text).slice(0, 200)} ${clean(url).slice(0, 200)}  (AIRED_NO_TIPS=1 hides this)`
}

/**
 * `aired links add` on Free: what recipient links are and that they need Pro,
 * instead of a bare "This needs Pro". The price is the pricing page's.
 */
export function recipientLinksNeedPro(upgradeUrl: string | null): string {
  const where = upgradeUrl !== null && /^https?:\/\//.test(upgradeUrl) ? `: ${clean(upgradeUrl)}` : '.'
  return 'Free includes 1 recipient link per page, and this page has it. With Pro each person gets their own link, and you see when they opened it, '
    + `for how long and which slides. Pro is $9 a month billed yearly, or $12 monthly${where}`
}
