import { Command } from 'commander'
import { execFile } from 'node:child_process'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { sourcesCall } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { renderTable } from '../lib/table.js'
import { clean } from '../lib/terminal-text.js'
import { collect, sourceBody, sourceRows, toolRows, toolsBody, type SourceFlags, type SourceView, type ToolView } from '../lib/source-flags.js'

export { parseStaleAfter, sourceBody, sourceRows, toolRows, toolsBody } from '../lib/source-flags.js'

type ToolsAnswer = { server: { url: string; host: string; name: string | null }; auth: string; tools: ToolView[]; more: boolean }
type Connection = { id: string; server: string; host: string; status: string; waiting: boolean; last_error: string | null }

/** Open an https link in the browser, without a shell (the link comes from the MCP server's metadata). */
function openLink(url: string): void {
  if (!/^https:\/\//.test(url)) return
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]]
  execFile(cmd as string, args as string[], () => {})
}

function printTools(r: ToolsAnswer & { warnings?: string[] }): void {
  for (const w of r.warnings ?? []) process.stdout.write(pc.yellow(`! ${clean(w)}`) + '\n')
  process.stdout.write(`${pc.bold(clean(r.server.name ?? r.server.host))} ${pc.dim(clean(r.server.url))}\n\n`)
  if (r.tools.length === 0) {
    process.stdout.write('This server lists no tools.\n')
    return
  }
  process.stdout.write(
    renderTable(toolRows(r.tools), [
      { key: 'tool', header: 'Tool' },
      { key: 'read_only', header: 'Read-only' },
      { key: 'args', header: 'Arguments (* required)' },
      { key: 'description', header: 'What it does' },
    ]) + '\n',
  )
  process.stdout.write(pc.dim(`aired calls only read-only tools on a schedule. Unknown: the server doesn't say; add --confirm-read-only if you know it only reads.${r.more ? ' The server has more tools than shown.' : ''} --json shows each tool's input schema.`) + '\n')
}

type RunView = { status: string; rows?: number; error?: string; reason?: string; duration_ms?: number; note?: string }

/**
 * aired source: a page's live data sources (GET/POST/PATCH/DELETE
 * /api/pages/:id/sources). Signed in only. Secrets go in through flags or,
 * better, environment variables (--token-env, --secret-env) so they stay
 * out of shell history; they're stored encrypted and never printed back.
 */

function runLine(name: string, r: RunView): string {
  // Errors and notes can carry a source's own words: no control characters reach the terminal.
  if (r.status === 'ok') return `${pc.green('✓')} ${name}: ${r.rows} rows${r.duration_ms !== undefined ? pc.dim(` in ${r.duration_ms} ms`) : ''}${r.note ? pc.dim(` · ${clean(r.note)}`) : ''}`
  if (r.status === 'error') return `${pc.red('✗')} ${name}: ${clean(r.error ?? '')}`
  return `${pc.yellow('–')} ${name}: skipped (${clean(r.reason ?? '')})`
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
    outputError({ code: 'RATE_LIMIT', message: clean(error.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: 'API', message: clean(error.message) }, opts)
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
    .option('--kind <kind>', `url, google_sheet, airtable, notion, github, postgres_http or mcp (default url)`)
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
    .option('--server <url>', 'mcp: the MCP server\'s https address (Streamable HTTP, often ending in /mcp)')
    .option('--tool <name>', 'mcp: the tool to call (list them with --list-tools)')
    .option('--args <json>', 'mcp: the tool\'s arguments as JSON')
    .option('--args-file <file>', 'mcp: the tool\'s arguments from a JSON file')
    .option('--result <mode>', 'mcp: which part of the answer becomes rows: auto, structured, json or csv')
    .option('--oauth', 'mcp: sign in with your OAuth connection to this server (aired source connect <server> first)')
    .option('--connection <id>', 'mcp: a connection id (con_…) instead of picking it by the server')
    .option('--confirm-read-only', "mcp: the server doesn't mark the tool read-only, and you confirm it only reads")
    .option('--per-viewer', 'mcp: each viewer connects their own account and sees only their own rows (pages shared with named people)')
    .option('--viewer-rows <mode>', "mcp --per-viewer: private (default: only aired's own page shows a viewer's rows) or page (the page's code gets them too)")
    .option('--viewer-scope <scopes>', 'mcp --per-viewer: the OAuth scopes viewers are asked for (default: only the read scopes the server offers)')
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
    .option('--list-tools', "mcp: list the server's tools (and whether each only reads) instead of adding")
    .action(async (id: string, f: SourceFlags) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const baseUrl = resolveApiUrl(opts)
      if (f.listTools) {
        let tb: Record<string, unknown>
        try {
          tb = toolsBody(f.server ?? f.url, f)
        } catch (err) {
          outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        try {
          const r = await withSpinner('Listing tools...', () => sourcesCall<ToolsAnswer>(baseUrl, 'POST', '/api/sources/mcp/tools', tb, jwt, 'List tools'), opts)
          if (shouldOutputJson(opts)) return out(r)
          printTools(r)
        } catch (err) {
          fail(err, opts)
        }
        return
      }
      let body: Record<string, unknown>
      try {
        body = sourceBody(f)
      } catch (err) {
        outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      try {
        if (f.test) {
          const t = await withSpinner('Fetching...', () => sourcesCall<{ summary: string; columns: string[]; row_count: number; rows: Record<string, unknown>[]; duration_ms: number; note?: string }>(baseUrl, 'POST', `${page(id)}/test`, body, jwt, 'Test'), opts)
          if (shouldOutputJson(opts)) return out(t)
          process.stdout.write(`${pc.green('✓')} ${clean(t.summary)}: ${t.row_count} rows, ${t.columns.length} columns ${pc.dim(`in ${t.duration_ms} ms`)}\n\n`)
          const cols = t.columns.slice(0, 8)
          if (t.rows.length > 0) {
            process.stdout.write(renderTable(t.rows.slice(0, 10).map((r) => Object.fromEntries(cols.map((c) => [clean(c), clean(String(r[c] ?? '')).slice(0, 30)]))), cols.map((c) => ({ key: clean(c), header: clean(c) }))) + '\n')
          }
          if (t.note) process.stdout.write(pc.dim(clean(t.note)) + '\n')
          return
        }
        const r = await withSpinner(body.run === false ? 'Adding...' : 'Adding and fetching...', () => sourcesCall<{ source: SourceView; run: RunView | null }>(baseUrl, 'POST', page(id), body, jwt, 'Add source'), opts)
        if (shouldOutputJson(opts)) return out(r)
        process.stdout.write(`${pc.green('Added')} ${pc.bold(r.source.name)} · ${clean(r.source.summary)} · ${r.source.schedule_text}\n`)
        for (const w of r.source.mcp?.warnings ?? []) process.stdout.write(pc.yellow(`! ${clean(w)}`) + '\n')
        if (r.run !== null) process.stdout.write(runLine(r.source.name, r.run) + '\n')
        process.stdout.write(pc.dim(`The page reads it with aired.data.subscribe("${r.source.name}", rows => …). Refresh now: aired source refresh ${id} ${r.source.name}`) + '\n')
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('tools')
    .description("List a remote MCP server's tools, each with whether it only reads, to choose one for --kind mcp")
    .argument('<server>', "The MCP server's https address, like https://mcp.linear.app/mcp")
    .option('--oauth', 'Sign in with your OAuth connection to this server')
    .option('--connection <id>', 'A connection id (con_…)')
    .option('--header <"Name: value">', 'A secret header (repeat for more)', collect)
    .option('--token <value>', 'A token, sent as Authorization: Bearer')
    .option('--token-env <VAR>', 'Read the token from this environment variable instead')
    .action(async (server: string, f: SourceFlags) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      let body: Record<string, unknown>
      try {
        body = toolsBody(server, f)
      } catch (err) {
        outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      try {
        const r = await withSpinner('Listing tools...', () => sourcesCall<ToolsAnswer>(resolveApiUrl(opts), 'POST', '/api/sources/mcp/tools', body, jwt, 'List tools'), opts)
        if (shouldOutputJson(opts)) return out(r)
        printTools(r)
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('connect')
    .description('Sign in to a remote MCP server with OAuth, so your mcp sources call it as you. Prints a link to open in your browser')
    .argument('<server>', "The MCP server's https address")
    .option('--client-id <id>', "A client id you registered, when the server doesn't let apps register themselves (its redirect URI: <aired site>/connect/mcp/own)")
    .option('--client-secret-env <VAR>', 'That client\'s secret, from an environment variable')
    .option('--scope <scopes>', 'OAuth scopes to ask for (default: only the read scopes the server offers)')
    .option('--no-open', "Don't open the browser, just print the link")
    .option('--no-wait', "Don't wait for the sign-in to finish")
    .action(async (server: string, f: { clientId?: string; clientSecretEnv?: string; scope?: string; open?: boolean; wait?: boolean }) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const baseUrl = resolveApiUrl(opts)
      const body: Record<string, unknown> = { server }
      if (f.clientId) body.client_id = f.clientId
      if (f.scope) body.scope = f.scope
      if (f.clientSecretEnv) {
        const v = process.env[f.clientSecretEnv]
        if (!v) {
          outputError({ code: 'VALIDATION', message: `$${f.clientSecretEnv} is empty` }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        body.client_secret = v
      }
      try {
        const r = await sourcesCall<{ connection: Connection; authorize_url: string; expires_at: string }>(baseUrl, 'POST', '/api/sources/connections', body, jwt, 'Connect')
        if (shouldOutputJson(opts) && f.wait === false) return out(r)
        process.stderr.write(`\nOpen this link in a browser where you're signed in to aired, and approve:\n\n  ${r.authorize_url}\n\n`)
        if (f.open !== false) openLink(r.authorize_url)
        if (f.wait === false) {
          process.stdout.write(`Connection ${r.connection.id}. Check it with: aired source connections\n`)
          return
        }
        process.stderr.write(pc.dim('Waiting for you to approve (up to 15 minutes)...') + '\n')
        const until = Date.parse(r.expires_at)
        for (;;) {
          await new Promise((res) => setTimeout(res, 2000))
          const c = await sourcesCall<{ connection: Connection }>(baseUrl, 'GET', `/api/sources/connections/${r.connection.id}`, undefined, jwt, 'Connection')
          if (!c.connection.waiting) {
            if (shouldOutputJson(opts)) return out(c)
            if (c.connection.status === 'ok' && c.connection.last_error === null) {
              process.stdout.write(`${pc.green('✓')} Connected ${c.connection.host} ${pc.dim(`(${c.connection.id})`)}\n`)
              process.stdout.write(pc.dim(`Next: aired source tools ${server} --oauth`) + '\n')
              return
            }
            outputError({ code: 'API', message: `Not connected: ${clean(c.connection.last_error ?? 'the sign-in didn\'t finish')}` }, opts)
            process.exit(ExitCode.API_ERROR)
          }
          if (Date.now() > until) {
            outputError({ code: 'API', message: 'The sign-in link expired. Run aired source connect again.' }, opts)
            process.exit(ExitCode.API_ERROR)
          }
        }
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('connections')
    .description('Your OAuth sign-ins to MCP servers')
    .action(async () => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      try {
        const r = await sourcesCall<{ connections: Connection[] }>(resolveApiUrl(opts), 'GET', '/api/sources/connections', undefined, jwt, 'Connections')
        if (shouldOutputJson(opts)) return out(r)
        if (r.connections.length === 0) {
          process.stdout.write('No MCP sign-ins yet. Add one: aired source connect <server>\n')
          return
        }
        process.stdout.write(
          renderTable(
            r.connections.map((c) => ({ id: c.id, host: c.host, status: c.waiting ? `${c.status} (waiting for approval)` : c.status === 'reconnect' ? 'reconnect: aired source connect ' + c.server : c.status, error: clean(c.last_error ?? '').slice(0, 60) })),
            [
              { key: 'host', header: 'Server' },
              { key: 'status', header: 'Status' },
              { key: 'id', header: 'Id' },
              { key: 'error', header: 'Last error' },
            ],
          ) + '\n',
        )
      } catch (err) {
        fail(err, opts)
      }
    })

  source
    .command('disconnect')
    .description('Forget an MCP sign-in and its tokens; sources that used it ask to reconnect')
    .argument('<connection>', 'The connection id (con_…)')
    .action(async (cid: string) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      try {
        const r = await sourcesCall<{ id: string; removed: boolean }>(resolveApiUrl(opts), 'DELETE', `/api/sources/connections/${encodeURIComponent(cid)}`, undefined, jwt, 'Disconnect')
        if (shouldOutputJson(opts)) return out(r)
        process.stdout.write(`${pc.green('Removed')} ${r.id}\n`)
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
            r.runs.map((x) => ({ when: new Date(x.started_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), why: x.trigger, status: x.status, rows: x.rows ?? '', ms: x.duration_ms, error: clean(x.error ?? '').slice(0, 80) })),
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
