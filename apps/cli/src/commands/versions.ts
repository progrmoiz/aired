import { Command } from 'commander'
import { restoreExpired } from './restore.js'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { diffVersions, listVersions, nameVersion, restoreVersion, type PageVersionInfo } from '../core/client.js'
import { diffPair, renderDiff, versionNote, type DiffColors } from '../lib/version-diff-view.js'
import { clean } from '../lib/terminal-text.js'
import { getToken } from '../core/store.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import { renderTable } from '../lib/table.js'

/** The stored token and session for a page, or exit when there's neither (as set and check do). */
function credentials(id: string, opts: GlobalOpts): { token: string; jwt?: string } {
  const token = getToken(id)
  const session = getSession()
  if (token === null && session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: `No token found for page '${id}'. Run 'aired tokens' to list stored tokens, or sign in with 'aired login'.` }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return { token: token ?? '', ...(session !== null ? { jwt: session.jwt } : {}) }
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

/** "3 Nov, 14:05", or "before history" for content published before versions were kept. */
function when(iso: string | null): string {
  if (iso === null) return 'before history'
  return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function who(v: PageVersionInfo): string {
  if (v.actor === 'unknown') return ''
  return v.client !== null ? `${v.actor} (${v.client})` : v.actor
}

/** One table row per version, the live one marked. */
export function versionRows(versions: PageVersionInfo[]): Record<string, string>[] {
  return versions.map((v) => ({
    version: `${v.version}${v.current ? ' live' : ''}`,
    when: when(v.created_at),
    by: who(v),
    size: v.size >= 1024 ? `${Math.round(v.size / 1024)} KB` : `${v.size} B`,
    note: versionNote(v),
  }))
}

const colors: DiffColors = { red: pc.red, green: pc.green, dim: pc.dim, bold: pc.bold, strikethrough: pc.strikethrough }

type VersionsOpts = { name?: string; diff?: string[] | boolean; source?: boolean }

export function makeVersionsCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('versions')
    .description("List a page's history: every version kept, newest first. Name one with --name, see what changed with --diff")
    .argument('<id>', 'Page ID')
    .argument('[name]', 'With --name: the new name ("" clears it)')
    .option('--name <version>', 'Name a version, like a commit message: aired versions <id> --name 3 "Fixed Q3 numbers"')
    .option('--diff [versions...]', 'What changed: none for the live version against the one before, one for that version against the one before, two for from and to')
    .option('--source', 'With --diff: compare the HTML (or Markdown) line by line instead of the visible text')
    .action(async (id: string, name: string | undefined, cmdOpts: VersionsOpts) => {
      const opts = globalOpts()
      const baseUrl = resolveApiUrl(opts)
      if (cmdOpts.name !== undefined && cmdOpts.diff !== undefined) {
        outputError({ code: 'VALIDATION', message: 'Use --name or --diff, not both.' }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      if (cmdOpts.name !== undefined) {
        const n = Number(cmdOpts.name)
        if (!Number.isInteger(n) || n < 1) {
          outputError({ code: 'VALIDATION', message: `Invalid version '${cmdOpts.name}'. Use a number from 'aired versions ${id}'.` }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        if (name === undefined) {
          outputError({ code: 'VALIDATION', message: `Give the name too: aired versions ${id} --name ${n} "Fixed Q3 numbers" ("" clears it).` }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        if (name.length > 200) {
          outputError({ code: 'VALIDATION', message: 'A version name can be at most 200 characters.' }, opts)
          process.exit(ExitCode.VALIDATION_ERROR)
        }
        const { token, jwt } = credentials(id, opts)
        try {
          const v = await withSpinner('Saving...', () => nameVersion(baseUrl, id, n, name.trim() === '' ? null : name, { token, ...(jwt !== undefined ? { jwt } : {}) }), opts)
          if (shouldOutputJson(opts)) {
            process.stdout.write(JSON.stringify(v, null, 2) + '\n')
            return
          }
          process.stdout.write(v.message !== null ? pc.green('Named ') + `version ${v.version} "${clean(v.message)}"\n` : pc.green('Cleared ') + `the name of version ${v.version}\n`)
        } catch (err) {
          fail(err, opts)
        }
        return
      }
      if (name !== undefined) {
        outputError({ code: 'VALIDATION', message: `Unexpected '${name}'. To name a version: aired versions ${id} --name <version> "name".` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const { token, jwt } = credentials(id, opts)
      try {
        const result = await withSpinner('Loading...', () => listVersions(baseUrl, id, token, jwt), opts)
        if (cmdOpts.diff !== undefined) {
          const pair = diffPair(result, Array.isArray(cmdOpts.diff) ? cmdOpts.diff : [])
          if (typeof pair === 'string') {
            outputError({ code: 'VALIDATION', message: pair }, opts)
            process.exit(ExitCode.VALIDATION_ERROR)
          }
          const d = await withSpinner('Comparing...', () => diffVersions(baseUrl, id, pair.from, pair.to, { token, ...(jwt !== undefined ? { jwt } : {}) }), opts)
          if (shouldOutputJson(opts)) {
            process.stdout.write(JSON.stringify(d, null, 2) + '\n')
            return
          }
          process.stdout.write(renderDiff(d, { source: cmdOpts.source === true, colors }) + '\n')
          return
        }
        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify(result, null, 2) + '\n')
          return
        }
        process.stdout.write(pc.bold(result.url) + '\n\n')
        process.stdout.write(
          renderTable(versionRows(result.versions), [
            { key: 'version', header: 'Version' },
            { key: 'when', header: 'Published' },
            { key: 'by', header: 'By' },
            { key: 'size', header: 'Size' },
            { key: 'note', header: 'Name or changes' },
          ]) + '\n\n',
        )
        process.stdout.write(pc.dim(result.kept.summary) + '\n')
        const older = result.versions.find((v) => !v.current)
        if (older !== undefined) {
          process.stdout.write(pc.dim(`See what changed: aired versions ${id} --diff · Name one: aired versions ${id} --name ${result.current ?? older.version} "…"`) + '\n')
          process.stdout.write(pc.dim(`Put one back: aired restore ${id} ${older.version}`) + '\n')
        }
      } catch (err) {
        fail(err, opts)
      }
    })
}

export function makeRestoreCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('restore')
    .description('Put an earlier version of a page back (it goes live as a new version, so this can be undone the same way). With no version: bring back an expired page published without an account, for 30 more days')
    .argument('<id>', 'Page ID')
    .argument('[version]', "Version number, from 'aired versions'. Leave it out to restore an expired page")
    .option('-m, --message <note>', "A short note kept with this version in the page's history")
    .option('--token <token>', "With no version: the page's update token (default: the one stored when you published it)")
    .action(async (id: string, version: string | undefined, cmdOpts: { message?: string; token?: string }) => {
      const opts = globalOpts()
      // No version: an expired page without an account, back by its token (commands/restore.ts).
      if (version === undefined) return restoreExpired(id, cmdOpts.token, opts)
      const baseUrl = resolveApiUrl(opts)
      const n = Number(version)
      if (!Number.isInteger(n) || n < 1) {
        outputError({ code: 'VALIDATION', message: `Invalid version '${version}'. Use a number from 'aired versions ${id}'.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const { token, jwt } = credentials(id, opts)
      try {
        const result = await withSpinner('Restoring...', () => restoreVersion(baseUrl, id, n, { token, ...(jwt !== undefined ? { jwt } : {}), message: cmdOpts.message }), opts)
        if (shouldOutputJson(opts)) {
          process.stdout.write(JSON.stringify(result, null, 2) + '\n')
          return
        }
        process.stdout.write(pc.green('Restored ') + `version ${result.restored_from}` + (result.version !== null ? ` as version ${result.version}` : '') + ' ' + pc.bold(result.url) + '\n')
        process.stdout.write(pc.dim(`The version it replaced is kept. Undo: aired restore ${id} ${result.version !== null ? result.version - 1 : '<version>'}`) + '\n')
      } catch (err) {
        fail(err, opts)
      }
    })
}
