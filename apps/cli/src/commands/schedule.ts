import { Command } from 'commander'
import { readFileSync } from 'node:fs'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { AGENTS, cronFor, scheduleSnippets, type ScheduleSnippets } from '../lib/schedule-snippets.js'

export { agentPrompt, cronFor, scheduleSnippets, shellQuote } from '../lib/schedule-snippets.js'

/**
 * aired push: push live data to a page (PUT /api/pages/:id/data), the CLI's
 * update_data; with --dataset, one named dataset. aired schedule: print a ready-to-paste cron line, GitHub
 * Actions workflow or Claude routine that runs an agent on a schedule and
 * then pushes what it made with aired push, for numbers an AI has to
 * produce (data sources cover numbers an app already has).
 */

/** JSON from a file or stdin ("-"). With --dataset, the rows go under that name in the page's data. */
function readJson(file: string): unknown {
  const text = file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8')
  return JSON.parse(text)
}

export function makePushCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('push')
    .description("Push live data to your page (update_data): open tabs show it within about 15 seconds")
    .argument('<id>', 'Page ID')
    .argument('<file>', 'A JSON file, or - for stdin. The whole value replaces the page\'s data')
    .option('--dataset <name>', 'Push a list of rows as this one dataset (aired.data.get(name)), leaving the page\'s other datasets as they are')
    .action(async (id: string, file: string, f: { dataset?: string }) => {
      const opts = globalOpts()
      const session = getSession()
      if (session === null && !apiKeyConfigured(opts)) {
        outputError({ code: 'VALIDATION', message: "Live data needs sign-in. Run 'aired login' or set AIRED_API_KEY." }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      let data: unknown
      try {
        data = readJson(file)
      } catch (err) {
        outputError({ code: 'VALIDATION', message: `Couldn't read JSON from ${file === '-' ? 'stdin' : file}: ${(err as Error).message}` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      let path = `/api/pages/${encodeURIComponent(id)}/data`
      let body: unknown = { data }
      if (f.dataset !== undefined) {
        // A list of rows, or an object holding it under the dataset's name.
        const rows = Array.isArray(data) ? data : data && typeof data === 'object' ? (data as Record<string, unknown>)[f.dataset] : undefined
        if (!Array.isArray(rows)) {
          outputError({ code: 'VALIDATION', message: `With --dataset, the JSON is a list of rows (or an object with "${f.dataset}": [ … ]).` }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        path = `/api/pages/${encodeURIComponent(id)}/datasets/${encodeURIComponent(f.dataset)}`
        body = { rows }
      }
      try {
        const r = await withSpinner('Pushing...', () => sourcesCall<{ url: string; version: number; size: number }>(resolveApiUrl(opts), 'PUT', path, body, session?.jwt, 'Push data'), opts)
        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify(r, null, 2) + '\n')
          return
        }
        process.stdout.write(`${pc.green('Pushed')} version ${r.version} (${r.size} bytes) to ${pc.bold(r.url)}\n`)
      } catch (err) {
        const error = err as NodeJS.ErrnoException & Error
        outputError({ code: error.code === 'RATE_LIMITED' ? 'RATE_LIMIT' : 'API', message: error.message }, opts)
        process.exit(error.code === 'RATE_LIMITED' ? ExitCode.RATE_LIMITED : ExitCode.API_ERROR)
      }
    })
}

export function makeScheduleCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('schedule')
    .description('Print a cron line, GitHub Actions workflow or Claude routine that runs an agent on a schedule and pushes the result to a page')
    .argument('<id>', 'Page ID')
    .requiredOption('--task <text>', 'What the agent should work out, e.g. "Summarise this week\'s support tickets by topic"')
    .option('--every <when>', '15m, 30m, hourly, daily or weekly (default daily)')
    .option('--at <HH:MM>', 'daily and weekly: the UTC time')
    .option('--day <weekday>', 'weekly: mon … sun')
    .option('--cron <expr>', 'A cron expression instead of --every (UTC)')
    .option('--agent <name>', 'claude, codex or gemini (default claude)')
    .option('--dataset <name>', 'Put the rows under this name, for aired.data.subscribe(name, fn) and the Data panel')
    .option('--format <which>', 'cron, github, routine or all (default all)')
    .action((id: string, f: { task: string; every?: string; at?: string; day?: string; cron?: string; agent?: string; dataset?: string; format?: string }) => {
      const opts = globalOpts()
      let cron: string
      try {
        cron = cronFor(f.every, f.at, f.day, f.cron)
        if (f.agent !== undefined && !(f.agent in AGENTS)) throw new Error(`--agent is one of ${Object.keys(AGENTS).join(', ')}`)
        if (f.dataset !== undefined && !/^[a-z][a-z0-9_]{0,39}$/.test(f.dataset)) throw new Error('--dataset is a-z, 0-9 and _, starting with a letter')
        if (f.format !== undefined && !['cron', 'github', 'routine', 'all'].includes(f.format)) throw new Error('--format is cron, github, routine or all')
      } catch (err) {
        outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const s = scheduleSnippets({ id, task: f.task, cron, agent: f.agent ?? 'claude', ...(f.dataset ? { dataset: f.dataset } : {}), apiUrl: resolveApiUrl(opts) })
      const which = f.format ?? 'all'
      if (shouldOutputJson(opts)) {
        process.stdout.write(JSON.stringify(which === 'all' ? { expression: cron, ...s } : { expression: cron, [which]: s[which as keyof ScheduleSnippets] }, null, 2) + '\n')
        return
      }
      const parts: Array<[string, string]> = [
        ['Cron (your machine)', s.cron],
        ['GitHub Actions', s.github],
        ['Claude routine', s.routine],
      ]
      for (const [title, text] of parts.filter((_, i) => which === 'all' || ['cron', 'github', 'routine'][i] === which)) {
        process.stdout.write(pc.bold(title) + '\n' + text + '\n\n')
      }
      process.stdout.write(pc.dim(`Data an app already has (a sheet, Airtable, an API)? Let aired fetch it instead: aired source add ${id} --name …`) + '\n')
    })
}
