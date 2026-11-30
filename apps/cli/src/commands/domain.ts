import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { clean } from '../lib/terminal-text.js'
import { domainArgs, domainLines, listLines, type Domain, type DomainList } from '../lib/domain-format.js'

/**
 * Custom domains (the worker's routes/domains.ts): your pages at your own subdomain.
 *   aired domain add share.yourco.com       prints the DNS records to add
 *   aired domain status share.yourco.com    checks again; live once DNS and the certificate are done
 *   aired domain list
 *   aired domain remove share.yourco.com
 *   aired domain map share.yourco.com q4 <page-id>     https://share.yourco.com/q4 shows the page
 *   aired domain unmap share.yourco.com q4
 *   aired domain root share.yourco.com <page-id|none>  the page at https://share.yourco.com/
 * Signed in (aired login or AIRED_API_KEY). Pro connects one domain.
 */

function fail(err: unknown, opts: GlobalOpts): never {
  const e = err as Error & { status?: number; code?: string }
  if (e.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: 'API', message: clean(e.message) }, opts)
  process.exit(ExitCode.API_ERROR)
}

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

const json = (data: unknown): void => void process.stdout.write(JSON.stringify(data, null, 2) + '\n')
const out = (lines: string[]): void => void process.stdout.write(lines.join('\n') + '\n')

export function makeDomainCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('domain')
    .description('Show your pages at your own subdomain (Pro): add, status, list, remove, map, unmap, root')
    .argument('<args...>', 'add|status|remove <hostname> · list · map <hostname> <path> <page-id> · unmap <hostname> <path> · root <hostname> <page-id|none>')
    .addHelpText(
      'after',
      '\nExamples:\n  aired domain add share.yourco.com\n  aired domain status share.yourco.com\n  aired domain map share.yourco.com q4-report abc123\n  aired domain root share.yourco.com abc123\n  aired domain remove share.yourco.com\n\n' +
        'Add the two DNS records it prints (a CNAME and a TXT). The domain goes live once Cloudflare has checked them, usually within minutes.\n' +
        'Any of your pages also opens at https://<hostname>/<page-id>. Subdomains only; no apex domains.',
    )
    .action(async (args: string[]) => {
      const opts = globalOpts()
      const parsed = domainArgs(args)
      if (!parsed.ok) bad(parsed.error, opts)
      const jwt = getSession()?.jwt
      if (jwt === undefined && !apiKeyConfigured(opts)) bad("Custom domains belong to an account: run 'aired login' or set AIRED_API_KEY.", opts)
      const url = resolveApiUrl(opts)
      try {
        if (parsed.kind === 'list') {
          const r = await withSpinner('Fetching...', () => sourcesCall<DomainList>(url, 'GET', '/api/domains', undefined, jwt, 'Custom domains'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out(listLines(r))
        }
        const base = `/api/domains/${encodeURIComponent(parsed.hostname)}`
        if (parsed.kind === 'add') {
          const r = await withSpinner('Adding...', () => sourcesCall<Domain>(url, 'POST', '/api/domains', { hostname: parsed.hostname }, jwt, 'Custom domains'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out([`${pc.green('✓')} Added ${clean(r.hostname)}.`, ...domainLines(r)])
        }
        if (parsed.kind === 'status') {
          const r = await withSpinner('Checking...', () => sourcesCall<Domain>(url, 'GET', base, undefined, jwt, 'Custom domain'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out(domainLines(r))
        }
        if (parsed.kind === 'remove') {
          const r = await withSpinner('Removing...', () => sourcesCall<{ hostname: string; finished: boolean }>(url, 'DELETE', base, undefined, jwt, 'Custom domain'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out([`${pc.green('✓')} Removed ${clean(r.hostname)}. Pages no longer open there; delete its DNS records when you like.`])
        }
        if (parsed.kind === 'map') {
          const r = await withSpinner('Saving...', () => sourcesCall<{ url: string; live: boolean }>(url, 'PUT', `${base}/paths/${encodeURIComponent(parsed.path)}`, { page_id: parsed.page }, jwt, 'Custom domain'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out([`${pc.green('✓')} ${clean(r.url)} → ${clean(parsed.page)}${r.live ? '' : pc.dim('  (opens once the domain is live)')}`])
        }
        if (parsed.kind === 'unmap') {
          const r = await withSpinner('Removing...', () => sourcesCall<unknown>(url, 'DELETE', `${base}/paths/${encodeURIComponent(parsed.path)}`, undefined, jwt, 'Custom domain'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out([`${pc.green('✓')} Removed /${clean(parsed.path)} from ${clean(parsed.hostname)}.`])
        }
        if (parsed.kind !== 'root') return
        const page = parsed.page
        const r = await withSpinner('Saving...', () => sourcesCall<Domain>(url, 'PATCH', base, { default_page_id: page }, jwt, 'Custom domain'), opts)
        if (shouldOutputJson(opts)) return json(r)
        out([`${pc.green('✓')} ${page === null ? `Nothing shows at ${clean(r.url)}/ now.` : `${clean(r.url)}/ shows ${clean(page)}.`}`])
      } catch (err) {
        fail(err, opts)
      }
    })
}
