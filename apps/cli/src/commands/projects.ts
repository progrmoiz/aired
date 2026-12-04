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
import { projectsArgs } from '../lib/projects-format.js'

/**
 * Projects group pages on the dashboard (the worker's routes/library.ts).
 *   aired projects                        list them, with page counts
 *   aired projects new "Client work"      make one before it has pages
 *   aired projects add "Client work" <id> [id...]   move pages into it (up to 200)
 *   aired projects rename "Old" "New"     a name you already use merges the two
 *   aired projects delete "Old"           the pages stay, under Not in a project
 * Names match whatever their case. Links never change. Signed in (aired login
 * or AIRED_API_KEY); in a team (aired workspace use), the team's projects.
 */

type Project = { name: string; count: number }

function fail(err: unknown, opts: GlobalOpts): never {
  const e = err as Error & { code?: string }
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
const pages = (n: number) => `${n} ${n === 1 ? 'page' : 'pages'}`

export function makeProjectsCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('projects')
    .alias('project')
    .description('Projects that group your pages on the dashboard: list, new, add pages, rename, delete')
    .argument('[args...]', 'list · new <name> · add <name> <page-id...> · rename <old> <new> · delete <name>')
    .addHelpText(
      'after',
      '\nExamples:\n  aired projects\n  aired projects new "Client work"\n  aired projects add "Client work" abc123 def456\n  aired projects rename "Client work" "Acme"\n  aired projects delete "Acme"\n\n' +
        'Names match whatever their case ("acme" is "Acme"). Deleting a project keeps its pages, under Not in a project.\n' +
        'Moving a page never changes its link. New pages: aired page.html --project "Acme" (the git repo name by default).',
    )
    .action(async (args: string[]) => {
      const opts = globalOpts()
      const parsed = projectsArgs(args)
      if (!parsed.ok) bad(parsed.error, opts)
      const jwt = getSession()?.jwt
      if (jwt === undefined && !apiKeyConfigured(opts)) bad("Projects belong to an account: run 'aired login' or set AIRED_API_KEY.", opts)
      const url = resolveApiUrl(opts)
      const path = (n: string) => `/api/me/projects/${encodeURIComponent(n)}`
      try {
        if (parsed.kind === 'list') {
          const r = await withSpinner('Loading...', () => sourcesCall<{ projects: Project[] }>(url, 'GET', '/api/me/projects', undefined, jwt, 'Projects'), opts)
          if (shouldOutputJson(opts)) return json(r)
          if (r.projects.length === 0) return out(['No projects yet. Make one: aired projects new "Client work"'])
          const width = Math.min(40, Math.max(...r.projects.map((p) => clean(p.name).length)))
          return out([...r.projects.map((p) => `${clean(p.name).padEnd(width)}  ${pc.dim(pages(p.count))}`), pc.dim('Pages in one: aired list --project "<name>"')])
        }
        if (parsed.kind === 'new') {
          const r = await withSpinner('Making...', () => sourcesCall<{ name: string; created: boolean }>(url, 'POST', '/api/me/projects', { name: parsed.name }, jwt, 'New project'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out([r.created ? `${pc.green('✓')} Made ${clean(r.name)}.` : `You already have ${clean(r.name)}.`, pc.dim(`Add pages: aired projects add "${clean(r.name)}" <page-id>`)])
        }
        if (parsed.kind === 'add') {
          const r = await withSpinner('Moving...', () => sourcesCall<{ project: string | null; moved: { id: string; from: string | null }[]; skipped: string[] }>(url, 'POST', '/api/me/pages/move', { ids: parsed.ids, project: parsed.name }, jwt, 'Move pages'), opts)
          if (shouldOutputJson(opts)) return json(r)
          const lines = [`${pc.green('✓')} Moved ${pages(r.moved.length)} to ${clean(r.project ?? parsed.name)}.`]
          if (r.skipped.length > 0) lines.push(pc.dim(`Skipped (already there, not yours, or gone): ${r.skipped.join(', ')}`))
          return out(lines)
        }
        if (parsed.kind === 'rename') {
          const r = await withSpinner('Renaming...', () => sourcesCall<{ from: string; name: string; moved: number }>(url, 'PATCH', path(parsed.from), { name: parsed.to }, jwt, 'Rename project'), opts)
          if (shouldOutputJson(opts)) return json(r)
          return out([`${pc.green('✓')} Renamed ${clean(r.from)} to ${clean(r.name)} (${pages(r.moved)}). Links don't change.`])
        }
        const r = await withSpinner('Deleting...', () => sourcesCall<{ name: string; moved: number }>(url, 'DELETE', path(parsed.name), undefined, jwt, 'Delete project'), opts)
        if (shouldOutputJson(opts)) return json(r)
        return out([`${pc.green('✓')} Deleted ${clean(r.name)}.${r.moved > 0 ? ` Its ${pages(r.moved)} stay, under Not in a project.` : ''}`])
      } catch (err) {
        fail(err, opts)
      }
    })
}
