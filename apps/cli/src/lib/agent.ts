/**
 * The AI coding tool running this command, from the variables those tools
 * set, or {}. Sent with a publish as X-Aired-Agent, so aired.sh can count
 * which tools people publish with. The name only, nothing about the machine.
 * Any other tool can name itself with AIRED_AGENT.
 */
const KNOWN: readonly [string, string][] = [
  ['CLAUDECODE', 'claude-code'],
  ['CURSOR_AGENT', 'cursor'],
  ['CODEX_THREAD_ID', 'codex'],
  ['CODEX_SANDBOX', 'codex'],
  ['GEMINI_CLI', 'gemini'],
  ['OPENCODE', 'opencode'],
]

export function agentHeaders(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const own = (env['AIRED_AGENT'] ?? '').trim()
  const name = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(own) ? own : KNOWN.find(([key]) => (env[key] ?? '') !== '')?.[1]
  return name === undefined ? {} : { 'X-Aired-Agent': name }
}
