/**
 * Which AI tool (or plain script) sent a publish, as a short name for
 * pages.agent. A tool can say so in X-Aired-Agent (llms.txt asks it to);
 * otherwise the User-Agent often does. Only the name is kept, never the
 * User-Agent or a version. Anyone can claim any name: it's for counting.
 *
 * No imports, so tests load it directly.
 */

/** Letters and dashes only, so a phone number or a key sent by mistake is never kept. */
const NAME = /^[a-z][a-z-]{1,29}$/;

/** First match wins, so tools come before the libraries they're built on. */
const BY_USER_AGENT: readonly [RegExp, string][] = [
  [/\bclaude-(?:cli|code)\b/i, 'claude-code'],
  [/\bclaude\b|\banthropic\b/i, 'claude'],
  [/\bcodex/i, 'codex'],
  [/\bchatgpt\b|\bopenai\b|\boai-/i, 'chatgpt'],
  [/\bcursor\b/i, 'cursor'],
  [/\bwindsurf\b/i, 'windsurf'],
  [/\bgemini\b/i, 'gemini'],
  [/\bgrok/i, 'grok'],
  [/\bperplexity/i, 'perplexity'],
  [/\bcopilot\b/i, 'copilot'],
  [/^curl\//i, 'curl'],
  [/^wget\//i, 'wget'],
  [/^python|^aiohttp|\bpython-httpx\b|^python-requests/i, 'python'],
  [/^node\b|^undici|^axios|^node-fetch|^got\b/i, 'node'],
  [/^bun\//i, 'bun'],
  [/^deno\//i, 'deno'],
  [/^go-http-client/i, 'go'],
  [/powershell/i, 'powershell'],
  [/^mozilla\//i, 'browser'],
];

/** The tool's own word for itself, tidied, or null. */
export function claimedAgent(raw: string | undefined): string | null {
  if (raw === undefined || raw.length > 100) return null;
  const name = raw.trim().toLowerCase().replace(/[/(].*$/, '').trim().replace(/[\s_]+/g, '-').replace(/-[\d.]+$/, '');
  return NAME.test(name) ? name : null;
}

export function agentName(input: { header: string | undefined; userAgent: string | undefined }): string | null {
  const said = claimedAgent(input.header);
  if (said !== null) return said;
  const ua = (input.userAgent ?? '').slice(0, 500);
  return BY_USER_AGENT.find(([re]) => re.test(ua))?.[1] ?? null;
}
