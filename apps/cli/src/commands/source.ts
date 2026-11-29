import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { renderTable } from '../lib/table.js'
import { collect, sourceBody, sourceRows, type SourceFlags, type SourceView } from '../lib/source-flags.js'

export { parseStaleAfter, sourceBody, sourceRows } from '../lib/source-flags.js'

type RunView = { status: string; rows?: number; error?: string; reason?: string; duration_ms?: number; note?: string }

/**
 * aired source: a page's live data sources (GET/POST/PATCH/DELETE
 * /api/pages/:id/sources). Signed in only. Secrets go in through flags or,
 * better, environment variables (--token-env, --secret-env) so they stay
 * out of shell history; they're stored encrypted and never printed back.
 */

function runLine(name: string, r: RunView): string {
  if (r.status === 'ok') return `${pc.green('✓')} ${name}: ${r.rows} rows${r.duration_ms !== undefined ? pc.dim(` in ${r.duration_ms} ms`) : ''}${r.note ? pc.dim(` · ${r.note}`) : ''}`
  if (r.status === 'error') return `${pc.red('✗')} ${name}: ${r.error}`
  return `${pc.yellow('–')} ${name}: skipped (${r.reason})`
}

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Data sources need sign-in. Run 'aired login' or set AIRED_API_KEY." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
}

function fail(err: unknown, opts: GlobalOpts): never {
  const error = err as NodeJS.ErrnoException & Error
  if (error.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: error.message }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: 'API', message: error.message }, opts)
  process.exit(ExitCode.API_ERROR)
}

const out = (data: unknown): void => {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n')
}
const page = (id: string) => `/api/pages/${encodeURIComponent(id)}/sources`

/** A source id from an id or a name, looked up on the page. */
async function sourceId(baseUrl: string, id: string, ref: string, jwt: string | undefined): Promise<string> {
  if (/^src_[A-Za-z0-9_-]{12}$/.test(ref)) return ref
  const list = await sourcesCall<{ sources: SourceView[] }>(baseUrl, 'GET', page(id), undefined, jwt, 'List sources')
  const found = list.sources.find((s) => s.name === ref)
  if (!found) throw new Error(`Page '${id}' has no source named '${ref}'. Run 'aired source list ${id}'.`)
  return found.id
}

function addFlags(cmd: Command): Command {
  return cmd
    .option('--kind <kind>', `url, google_sheet, airtable, notion, github or postgres_http (default url)`)
    .option('--description <text>', 'What the numbers are, shown in the page\'s Data panel')
    .option('--url <url>', 'url: the JSON or CSV URL; google_sheet: the sheet link; supabase: https://<project>.supabase.co')
    .option('--format <format>', 'url: auto, json or csv')
    .option('--header <"Name: value">', 'url: a secret header (repeat for more)', collect)
    .option('--param <name=value>', 'url: a secret query parameter (repeat for more)', collect)
    .option('--base <id>', 'airtable: the base id (app…)')
    .option('--table <name>', 'airtable: table name or id; supabase: table or view')
    .option('--view <name>', 'airtable: view name or id')
    .option('--database <id>', 'notion: database id or URL')
    .option('--filter <filter>', 'notion: a filter as JSON; supabase: PostgREST filters like status=eq.open')
    .option('--repo <owner/name>', 'github: the repository')
    .option('--resource <what>', 'github: stats, issues or releases (default stats)')
    .option('--state <state>', 'github issues: open, closed or all')
    .option('--provider <name>', 'postgres_http: neon or supabase')
    .option('--sql <query>', 'neon: one read-only SELECT')
    .option('--select <columns>', 'supabase: columns, like id,name,total')
    .option('--token <value>', 'The token (airtable, notion, github), connection string (neon) or key (supabase)')
    .option('--token-env <VAR>', 'Read the token from this environment variable instead (keeps it out of shell history)')
    .option('--secret <name=value>', 'Any other secret (repeat for more)', collect)
    .option('--secret-env <name=VAR>', 'A secret read from an environment variable (repeat for more)', collect)
    .option('--transform <json>', 'A declarative transform: { root, filter, group, fields, rename, sort, limit }')
    .option('--transform-file <file>', 'The transform from a JSON file')
}

export function makeSourceCommand(globalOpts: () => GlobalOpts): Command {
  const source = new Command('source').description("A page's live data sources: aired fetches them on a schedule and pushes the rows to the page")

  source
    .command('list')
    .description("List a page's data sources: where each comes from, status, rows and when it last updated")
    .argument('<id>', 'Page ID')
    .action(async (id: string) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      try {
        const r = await withSpinner('Loading...', () => sourcesCall<{ url: string; sources: SourceView[]; settings: { data_panel: string; allow_table_download: boolean }; limits: { plan: string; sources_per_page: number } }>(resolveApiUrl(opts), 'GET', page(id), undefined, jwt, 'List sources'), opts)
        if (shouldOutputJson(opts)) return out(r)
        if (r.sources.length === 0) {
          process.stdout.write(`No data sources on ${r.url} yet.\n` + pc.dim(`Add one: aired source add ${id} --name sales --kind url --url https://…/data.json`) + '\n')
          return
        }
        process.stdout.write(pc.bold(r.url) + '\n\n')
        process.stdout.write(
          renderTable(sourceRows(r.sources), [
            { key: 'name', header: 'Name' },
            { key: 'from', header: 'From' },
            { key: 'status', header: 'Status' },
            { key: 'rows', header: 'Rows' },
            { key: 'updated', header: 'Updated' },
            { key: 'schedule', header: 'Schedule' },
            { key: 'id', header: 'Id' },
          ]) + '\n\n',
        )
        process.stdout.write(pc.dim(`${r.sources.length} of ${r.limits.sources_per_page} on this page (${r.limits.plan}). Data button: ${r.settings.data_panel}. Table downloads: ${r.settings.allow_table_download ? 'on' : 'off'}.`) + '\n')
      } catch (err) {
        fail(err, opts)
      }
    })

  addFlags(
    source
      .command('add')
      .description('Attach a data source to a page; it runs once now. The page reads it with aired.data.get(name)')
      .argument('<id>', 'Page ID')
      .requiredOption('--name <name>', 'The dataset the page reads: a-z, 0-9 and _ (like sales)'),
  )
    .option('--schedule <when>', 'manual, daily, weekly (Free and Pro), or 5m, 15m, hourly (Pro). Default manual')
    .option('--at <HH:MM>', 'daily and weekly: the UTC time (default 06:00)')
    .option('--day <weekday>', 'weekly: mon … sun (default mon)')
    .option('--stale-after <age>', 'Refresh when someone opens the page and the data is older than this (30m, 1h, 1d)')
    .option('--no-run', "Don't fetch it now")
    .option('--test', 'Only try it: fetch and show the first rows, save nothing')
    .action(async (id: string, f: SourceFlags) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      let body: Record<string, unknown>
      try {
        body = sourceBody(f)
      } catch (err) {
        outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const baseUrl = resolveApiUrl(opts)
      try {
        if (f.test) {
          const t = await withSpinner('Fetching...', () => sourcesCall<{ summary: string; columns: string[]; row_count: number; rows: Record<string, unknown>[]; duration_ms: number; note?: string }>(baseUrl, 'POST', `${page(id)}/test`, body, jwt, 'Test'), opts)
          if (shouldOutputJson(opts)) return out(t)
          process.stdout.write(`${pc.green('✓')} ${t.summary}: ${t.row_count} rows, ${t.columns.length} columns ${pc.dim(`in ${t.duration_ms} ms`)}\n\n`)
          const cols = t.columns.slice(0, 8)
          if (t.rows.length > 0) {
            process.stdout.write(renderTable(t.rows.slice(0, 10).map((r) => Object.fromEntries(cols.map((c) => [c, String(r[c] ?? '').slice(0, 30)]))), cols.map((c) => ({ key: c, header: c }))) + '\n')
          }
          if (t.note) process.stdout.write(pc.dim(t.note) + '\n')
          return
        }
        const r = await withSpinner(body.run === false ? 'Adding...' : 'Adding and fetching...', () => sourcesCall<{ source: SourceView; run: RunView | null }>(baseUrl, 'POST', page(id), body, jwt, 'Add source'), opts)
        if (shouldOutputJson(opts)) return out(r)
        process.stdout.write(`${pc.green('Added')} ${pc.bold(r.source.name)} · ${r.source.summary} · ${r.source.schedule_text}\n`)
        if (r.run !== null) process.stdout.write(runLine(r.source.name, r.run) + '\n')
        process.stdout.write(pc.dim(`The page reads it with aired.data.subscribe("${r.source.name}", rows => …). Refresh now: aired source refresh ${id} ${r.source.name}`) + '\n')
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('refresh')
    .description("Fetch a page's sources now (or one of them) and push the rows to open pages")
    .argument('<id>', 'Page ID')
    .argument('[source]', 'A source id or name (default: all of them)')
    .action(async (id: string, ref: string | undefined) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const baseUrl = resolveApiUrl(opts)
      try {
        if (ref === undefined) {
          const r = await withSpinner('Refreshing...', () => sourcesCall<{ results: Array<{ name: string; run: RunView }> }>(baseUrl, 'POST', `${page(id)}/refresh`, undefined, jwt, 'Refresh'), opts)
          if (shouldOutputJson(opts)) return out(r)
          if (r.results.length === 0) process.stdout.write(`Page '${id}' has no data sources.\n`)
          for (const x of r.results) process.stdout.write(runLine(x.name, x.run) + '\n')
          if (r.results.some((x) => x.run.status === 'error')) process.exitCode = ExitCode.API_ERROR
          return
        }
        const sid = await sourceId(baseUrl, id, ref, jwt)
        const r = await withSpinner('Refreshing...', () => sourcesCall<{ source: SourceView; run: RunView }>(baseUrl, 'POST', `${page(id)}/${sid}/refresh`, undefined, jwt, 'Refresh'), opts)
        if (shouldOutputJson(opts)) return out(r)
        process.stdout.write(runLine(r.source.name, r.run) + '\n')
        if (r.run.status === 'error') process.exitCode = ExitCode.API_ERROR
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('runs')
    .description("A source's recent runs: when, why, status, rows and errors")
    .argument('<id>', 'Page ID')
    .argument('<source>', 'A source id or name')
    .action(async (id: string, ref: string) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const baseUrl = resolveApiUrl(opts)
      try {
        const sid = await sourceId(baseUrl, id, ref, jwt)
        const r = await sourcesCall<{ name: string; runs: Array<{ started_at: string; trigger: string; status: string; rows: number | null; duration_ms: number; error: string | null }> }>(baseUrl, 'GET', `${page(id)}/${sid}/runs`, undefined, jwt, 'Runs')
        if (shouldOutputJson(opts)) return out(r)
        if (r.runs.length === 0) {
          process.stdout.write('No runs yet.\n')
          return
        }
        process.stdout.write(
          renderTable(
            r.runs.map((x) => ({ when: new Date(x.started_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), why: x.trigger, status: x.status, rows: x.rows ?? '', ms: x.duration_ms, error: (x.error ?? '').slice(0, 80) })),
            [
              { key: 'when', header: 'When' },
              { key: 'why', header: 'Why' },
              { key: 'status', header: 'Status' },
              { key: 'rows', header: 'Rows' },
              { key: 'ms', header: 'ms' },
              { key: 'error', header: 'Error' },
            ],
          ) + '\n',
        )
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('rm')
    .alias('remove')
    .description('Remove a data source and its stored secrets; its rows leave the page too')
    .argument('<id>', 'Page ID')
    .argument('<source>', 'A source id or name')
    .option('--keep-data', 'Keep the last rows on the page')
    .action(async (id: string, ref: string, f: { keepData?: boolean }) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const baseUrl = resolveApiUrl(opts)
      try {
        const sid = await sourceId(baseUrl, id, ref, jwt)
        const r = await sourcesCall<{ name: string; data_removed: boolean }>(baseUrl, 'DELETE', `${page(id)}/${sid}${f.keepData ? '?keep_data=1' : ''}`, undefined, jwt, 'Remove')
        if (shouldOutputJson(opts)) return out(r)
        process.stdout.write(`${pc.green('Removed')} ${r.name}${r.data_removed ? ' and its data' : ' (its last rows stay on the page)'}\n`)
      } catch (err) {
        fail(err, opts)
      }
    })

  return source
}
