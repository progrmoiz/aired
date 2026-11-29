import { Command } from 'commander'
import { readFileSync, writeFileSync } from 'node:fs'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { clearPageDb, exportPageDb, getPageDb, listPageDbRows, putPageDbRules, type PageDbRow } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { renderTable } from '../lib/table.js'

/**
 * aired data <id> [rules|list|export|clear]: a page's database (aired.db)
 * from the terminal. Signed-in owner only (aired login or AIRED_API_KEY),
 * like the dashboard's Data view.
 *
 *   aired data <id>                         rules, collections with row counts, datasets
 *   aired data <id> rules                   the rules; --set '<json>' or --file rules.json replaces them, --off removes them
 *   aired data <id> list <collection>       rows, newest first (--limit)
 *   aired data <id> export [collection]     JSON, or --csv for one collection; -o to a file
 *   aired data <id> clear <collection>      delete its rows (--all for every collection); asks unless --yes
 */

/** Visitor text on a terminal: no control characters (escape sequences), one line. */
/** Many lines of visitor text (an export) on a terminal: control characters out, line breaks kept. */
export function terminalSafeLines(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
}

export function terminalSafe(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
}

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'AUTH', message: "A page's data is for its owner: sign in with 'aired login' or set AIRED_API_KEY." }, opts)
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

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

const bytes = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`)

const who = (a: PageDbRow['author']) => (a.kind === 'owner' ? 'owner' : a.email ?? a.name ?? `${a.kind} ${a.id.slice(0, 8)}`)

/** One table row per database row: who wrote it and its fields, cut to fit. */
export function dbRowCells(rows: PageDbRow[]): Record<string, string>[] {
  return rows.map((r) => ({
    id: terminalSafe(r.id),
    by: terminalSafe(who(r.author) + (r.editor && r.editor.id !== r.author.id ? `, edited by ${who(r.editor)}` : '')),
    updated: new Date(r.updated_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
    data: r.data === null ? '(private)' : terminalSafe(JSON.stringify(r.data)).slice(0, 80),
  }))
}

export function makeDataCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('data')
    .description("A page's database (aired.db): rules, rows, export and clear")
    .argument('<id>', 'Page ID')
    .argument('[action]', 'rules, list, export or clear (leave out for an overview)')
    .argument('[collection]', 'A collection, like tasks or me/checklist')
    .option('--set <json>', 'rules: replace the rules with this JSON')
    .option('--file <path>', 'rules: replace the rules with this JSON file')
    .option('--off', 'rules: remove every rule (rows stay until cleared)')
    .option('--limit <n>', 'list: rows to show (default 50, at most 500)')
    .option('--csv', 'export: CSV instead of JSON (one collection)')
    .option('-o, --output <file>', 'export: write to this file')
    .option('--all', 'clear: every collection')
    .option('-y, --yes', "clear: don't ask")
    .action(async (id: string, action: string | undefined, collection: string | undefined, cmd: Record<string, unknown>) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)
      const jwt = signedIn(opts)
      try {
        if (action === undefined) {
          const db = await withSpinner('Loading...', () => getPageDb(baseUrl, id, jwt), opts)
          if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(db, null, 2) + '\n')
          process.stdout.write(pc.bold(db.url) + '\n')
          if (!db.on) process.stdout.write(pc.dim("No database: set rules with 'aired data " + id + " rules --set'.") + '\n')
          else process.stdout.write(`${db.usage.rows} rows, ${bytes(db.usage.bytes)} of ${bytes(db.limits.stored_bytes ?? 0)}\n`)
          const rules = Object.entries(db.rules)
          if (rules.length) {
            process.stdout.write('\n' + pc.bold('Rules') + '\n')
            for (const [k, r] of rules) process.stdout.write(`  ${k}  read ${r.read}, write ${r.write}${r.private ? ', private' : ''}\n`)
          }
          if (db.collections.length) {
            process.stdout.write('\n' + renderTable(db.collections.map((c) => ({ collection: c.collection, rows: String(c.rows), size: bytes(c.bytes), rule: c.rule ?? '(none: closed)' })), [
              { key: 'collection', header: 'Collection' }, { key: 'rows', header: 'Rows' }, { key: 'size', header: 'Size' }, { key: 'rule', header: 'Rule' },
            ]) + '\n')
          }
          if (db.datasets.length) {
            process.stdout.write('\n' + pc.bold('Datasets') + '\n')
            for (const d of db.datasets) process.stdout.write(`  ${d.name}  v${d.version}, ${bytes(d.size)}${d.rows !== null ? `, ${d.rows} rows` : ''}\n`)
          }
          return
        }
        if (action === 'rules') {
          if (cmd.set !== undefined || cmd.file !== undefined || cmd.off === true) {
            let rules: unknown = {}
            if (cmd.off !== true) {
              const text = cmd.file !== undefined ? readFileSync(String(cmd.file), 'utf8') : String(cmd.set)
              try {
                rules = JSON.parse(text)
              } catch {
                bad('The rules must be JSON, like {"tasks":{"read":"viewer","write":"viewer"}}', opts)
              }
            }
            const out = await withSpinner('Saving...', () => putPageDbRules(baseUrl, id, rules, jwt), opts)
            if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(out, null, 2) + '\n')
            process.stdout.write(out.on ? pc.green('Rules saved.') + '\n' : 'The database is off. Rows stay until you clear them.\n')
            for (const [k, r] of Object.entries(out.rules)) process.stdout.write(`  ${k}  read ${r.read}, write ${r.write}${r.private ? ', private' : ''}\n`)
            return
          }
          const db = await withSpinner('Loading...', () => getPageDb(baseUrl, id, jwt), opts)
          return void process.stdout.write(JSON.stringify(db.rules, null, 2) + '\n')
        }
        if (action === 'list') {
          if (collection === undefined) bad('Name a collection: aired data ' + id + ' list tasks', opts)
          const limit = cmd.limit !== undefined ? Number(cmd.limit) : undefined
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) bad('--limit takes a whole number', opts)
          const out = await withSpinner('Loading...', () => listPageDbRows(baseUrl, id, collection!, { ...(limit !== undefined ? { limit } : {}), ...(jwt !== undefined ? { jwt } : {}) }), opts)
          if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(out, null, 2) + '\n')
          process.stdout.write(`${out.total} rows in ${collection}${out.private ? ' (private: contents stay with their authors)' : ''}\n\n`)
          if (out.rows.length) {
            process.stdout.write(renderTable(dbRowCells(out.rows), [{ key: 'id', header: 'Id' }, { key: 'by', header: 'By' }, { key: 'updated', header: 'Updated' }, { key: 'data', header: 'Data' }]) + '\n')
          }
          if (out.cursor) process.stdout.write(pc.dim('More rows: use --json or the dashboard to page through.') + '\n')
          return
        }
        if (action === 'export') {
          const csv = cmd.csv === true
          if (csv && collection === undefined) bad('CSV is one collection at a time: aired data ' + id + ' export tasks --csv', opts)
          const text = await withSpinner('Exporting...', () => exportPageDb(baseUrl, id, { ...(collection !== undefined ? { collection } : {}), csv, ...(jwt !== undefined ? { jwt } : {}) }), opts)
          if (cmd.output !== undefined) {
            writeFileSync(String(cmd.output), text)
            process.stderr.write(pc.green(`Saved ${cmd.output}`) + '\n')
          } else {
            // Rows are what visitors typed: no escape sequences on a terminal.
            const shown = process.stdout.isTTY ? terminalSafeLines(text) : text
            process.stdout.write(shown.endsWith('\n') ? shown : shown + '\n')
          }
          return
        }
        if (action === 'clear') {
          const all = cmd.all === true
          if (!all && collection === undefined) bad('Name a collection to clear, or pass --all', opts)
          if (cmd.yes !== true) {
            if (!process.stdin.isTTY) bad('Clearing deletes rows for good: pass --yes to confirm', opts)
            const p = await import('@clack/prompts')
            const ok = await p.confirm({ message: `Delete every row in ${all ? 'every collection' : collection} on ${id}? This can't be undone.` })
            if (ok !== true) return void process.stderr.write('Nothing deleted.\n')
          }
          const out = await withSpinner('Clearing...', () => clearPageDb(baseUrl, id, all ? null : collection!, jwt), opts)
          if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(out, null, 2) + '\n')
          process.stdout.write(`Deleted ${out.deleted} rows.\n`)
          return
        }
        bad(`Unknown action '${action}'. Use rules, list, export or clear.`, opts)
      } catch (err) {
        fail(err, opts)
      }
    })
}
