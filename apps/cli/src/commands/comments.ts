import { Command } from 'commander'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { resolveApiUrl } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'
import { withSpinner } from '../lib/spinner.js'
import { deleteComment, listComments, replyComment, resolveComment } from '../core/client.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import type { CommentAuthor, CommentList, CommentThread } from '../core/types.js'
import { clean } from '../lib/terminal-text.js'

const THREAD_ID = /^cm_[A-Za-z0-9]{12}$/

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`
  return iso.slice(0, 10)
}

const who = (a: CommentAuthor): string => (a.is_owner ? `${clean(a.name)} ${pc.dim('(you)')}` : a.email ? `${clean(a.name)} ${pc.dim(`<${clean(a.email)}>`)}` : clean(a.name))

/** One thread for a person to read: id, status, where it points, who, what, then its replies. */
export function threadLines(t: CommentThread): string {
  const where = [t.anchor?.slide ? `slide ${t.anchor.slide}` : null, t.anchor?.quote ? `"${clean(t.anchor.quote)}"` : null].filter(Boolean).join(' · ')
  const status = t.status === 'open' ? pc.yellow('open') : pc.green('resolved')
  const out = [`${pc.bold(t.id)}  ${status}  ${who(t.author)}  ${pc.dim(ago(t.created_at))}`]
  if (where) out.push(pc.dim(`  on ${where}`))
  for (const line of clean(t.body, true).split('\n')) out.push(`  ${line}`)
  for (const r of t.replies) {
    out.push(`  ${pc.dim('↳')} ${who(r.author)}  ${pc.dim(ago(r.created_at))}`)
    for (const line of clean(r.body, true).split('\n')) out.push(`    ${line}`)
  }
  return out.join('\n')
}

export function listLines(c: CommentList, id: string): string {
  const head = `${c.counts.open} open, ${c.counts.resolved} resolved` + (c.allow_comments ? '' : pc.dim(`  (comments are off: aired set ${id} --allow-comments)`))
  if (c.threads.length === 0) return `${head}\n\n${pc.dim(c.status === 'open' ? 'No open comments.' : 'No comments to show.')}\n`
  return `${head}\n\n${c.threads.map(threadLines).join('\n\n')}\n\n${pc.dim('Resolve one with: aired comments resolve <id>')}\n`
}

function needSignIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Comments are for your own pages. Sign in with 'aired login' (or set AIRED_API_KEY) first." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
}

function fail(err: unknown, opts: GlobalOpts, notFound: string): never {
  const e = err as Error & { status?: number; code?: string }
  if (e.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: e.message }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: 'API', message: e.status === 404 ? notFound : e.message }, opts)
  process.exit(ExitCode.API_ERROR)
}

function threadCommand(name: 'resolve' | 'reopen', globalOpts: () => GlobalOpts): Command {
  return new Command(name)
    .description(name === 'resolve' ? 'Mark a comment thread resolved' : 'Open a resolved comment thread again')
    .argument('<thread>', 'Thread id (cm_…), from aired comments <id>')
    .action(async (thread: string) => {
      const opts = globalOpts()
      if (!THREAD_ID.test(thread)) {
        outputError({ code: 'VALIDATION', message: `'${thread}' isn't a thread id. They look like cm_ and 12 letters or digits; aired comments <page id> lists them.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const jwt = needSignIn(opts)
      try {
        const t = await withSpinner('Saving...', () => resolveComment(resolveApiUrl(opts), thread, name === 'resolve', jwt), opts)
        if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(t, null, 2) + '\n')
        process.stdout.write(pc.green(name === 'resolve' ? 'Resolved ' : 'Reopened ') + t.id + '\n')
      } catch (err) {
        fail(err, opts, `Comment '${thread}' not found on any of your pages.`)
      }
    })
}

function deleteCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('delete')
    .description('Delete a comment thread and its replies for good (spam, abuse)')
    .argument('<thread>', 'Thread id (cm_…), from aired comments <id>')
    .action(async (thread: string) => {
      const opts = globalOpts()
      if (!THREAD_ID.test(thread)) {
        outputError({ code: 'VALIDATION', message: `'${thread}' isn't a thread id. aired comments <page id> lists them.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const jwt = needSignIn(opts)
      try {
        const out = await withSpinner('Deleting...', () => deleteComment(resolveApiUrl(opts), thread, jwt), opts)
        if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(out, null, 2) + '\n')
        process.stdout.write(pc.green('Deleted ') + thread + pc.dim(' and its replies') + '\n')
      } catch (err) {
        fail(err, opts, `Comment '${thread}' not found on any of your pages.`)
      }
    })
}

function replyCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('reply')
    .description('Reply to a comment thread as the page owner (everyone who can open the page sees it)')
    .argument('<thread>', 'Thread id (cm_…), from aired comments <id>')
    .argument('<text...>', 'Your reply')
    .action(async (thread: string, text: string[]) => {
      const opts = globalOpts()
      if (!THREAD_ID.test(thread)) {
        outputError({ code: 'VALIDATION', message: `'${thread}' isn't a thread id. aired comments <page id> lists them.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      const jwt = needSignIn(opts)
      try {
        const t = await withSpinner('Sending...', () => replyComment(resolveApiUrl(opts), thread, text.join(' '), jwt), opts)
        if (shouldOutputJson(opts)) return void process.stdout.write(JSON.stringify(t, null, 2) + '\n')
        process.stdout.write(pc.green('Replied') + '\n\n' + threadLines(t) + '\n')
      } catch (err) {
        fail(err, opts, `Comment '${thread}' not found on any of your pages.`)
      }
    })
}

export function makeCommentsCommand(globalOpts: () => GlobalOpts): Command {
  const cmd = new Command('comments')
    .description("Read the comments people left on one of your pages (open ones by default); resolve, reopen, reply to or delete them")
    .argument('<id>', 'Page ID')
    .option('--open', 'Only open threads (the default)')
    .option('--resolved', 'Only resolved threads')
    .option('--all', 'Open and resolved threads')
    .action(async (id: string, cmdOpts: { open?: boolean; resolved?: boolean; all?: boolean }) => {
      const opts = globalOpts()
      const status = cmdOpts.all ? 'all' : cmdOpts.resolved ? 'resolved' : 'open'
      const jwt = needSignIn(opts)
      try {
        const list = await withSpinner('Fetching...', () => listComments(resolveApiUrl(opts), id, status, jwt), opts)
        process.stdout.write(shouldOutputJson(opts) ? JSON.stringify(list, null, 2) + '\n' : '\n' + listLines(list, id))
      } catch (err) {
        fail(err, opts, `Page '${id}' not found in your account, or it expired.`)
      }
    })
  cmd.addCommand(threadCommand('resolve', globalOpts))
  cmd.addCommand(threadCommand('reopen', globalOpts))
  cmd.addCommand(replyCommand(globalOpts))
  cmd.addCommand(deleteCommand(globalOpts))
  return cmd
}
