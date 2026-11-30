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
import { inviteArgs, saveWorkspace, storedWorkspace } from '../lib/workspace-store.js'

/**
 * Team workspaces (the worker's routes/workspaces.ts):
 *   aired workspace list                      your personal workspace and your teams
 *   aired workspace use <slug|ws_…|personal>  act there from now on (publish, list, update…)
 *   aired workspace create <name> [--slug s]  a new team; you're its Owner
 *   aired workspace invite <email> [--role]   invite someone to the current team (or --link)
 * Creating and inviting need `aired login`: API keys can't manage workspaces.
 */

type Ws = { id: string; kind: 'personal' | 'team'; slug: string; name: string; role: string; plan: string | null }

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
const roleName = (r: string) => r[0]!.toUpperCase() + r.slice(1)

async function listWorkspaces(url: string, jwt: string | undefined): Promise<{ workspaces: Ws[]; team_enabled: boolean }> {
  return sourcesCall(url, 'GET', '/api/workspaces', undefined, jwt, 'Workspaces')
}

/** The team a ref names, among yours. */
function pick(list: Ws[], ref: string): Ws | null {
  const r = ref.trim().toLowerCase()
  return list.find((w) => w.id === r || w.slug === r) ?? null
}

export function makeWorkspaceCommand(globalOpts: () => GlobalOpts): Command {
  const cmd = new Command('workspace')
    .alias('ws')
    .description('Team workspaces: list, switch, create, invite. Commands act in the workspace you pick with `use`.')
    .addHelpText(
      'after',
      '\nExamples:\n  aired workspace list\n  aired workspace create "Acme Design"\n  aired workspace use acme-design\n  aired workspace invite jun@acme.com --role member\n  aired workspace invite --link --role viewer\n  aired workspace use personal\n\n' +
        'AIRED_WORKSPACE=<slug> picks a workspace for one command (CI, agents). An API key always acts in the workspace it was made in.',
    )

  cmd
    .command('list')
    .description('Your personal workspace and the teams you belong to; * marks the current one')
    .action(async () => {
      const opts = globalOpts()
      const url = resolveApiUrl(opts)
      const session = getSession()
      if (session === null && !apiKeyConfigured(opts)) bad("Run 'aired login' first (or set AIRED_API_KEY).", opts)
      try {
        const r = await withSpinner('Fetching...', () => listWorkspaces(url, session?.jwt), opts)
        const current = storedWorkspace()?.id ?? 'personal'
        if (shouldOutputJson(opts)) return json({ ...r, current })
        const lines = r.workspaces.map((w) => `${w.id === current || (current !== 'personal' && w.slug === current) ? pc.green('*') : ' '} ${clean(w.name)}  ${pc.dim(w.kind === 'personal' ? 'personal' : `${w.slug} · ${roleName(w.role)}`)}`)
        if (!r.team_enabled) lines.push(pc.dim('Team workspaces aren\'t open yet. Join the waitlist: https://aired.sh/teams'))
        process.stdout.write(lines.join('\n') + '\n')
      } catch (err) {
        fail(err, opts)
      }
    })

  cmd
    .command('use')
    .description('Act in this workspace from now on: personal, a slug, or a ws_… id')
    .argument('<workspace>', 'personal, a slug or a ws_… id')
    .action(async (ref: string) => {
      const opts = globalOpts()
      if (ref.trim().toLowerCase() === 'personal') {
        saveWorkspace(null)
        if (shouldOutputJson(opts)) return json({ current: 'personal' })
        process.stdout.write(`${pc.green('✓')} Now in your personal workspace.\n`)
        return
      }
      const session = getSession()
      if (session === null) bad("Run 'aired login' first: switching workspace is for your own session (an API key stays in its workspace).", opts)
      try {
        const r = await withSpinner('Checking...', () => listWorkspaces(resolveApiUrl(opts), session.jwt), opts)
        const w = pick(r.workspaces, ref)
        if (w === null || w.kind !== 'team') bad(`You aren't a member of a workspace called "${clean(ref)}". See: aired workspace list`, opts)
        saveWorkspace({ id: w.id, name: w.name })
        if (shouldOutputJson(opts)) return json({ current: w.id, workspace: w })
        process.stdout.write(`${pc.green('✓')} Now in ${clean(w.name)} (${roleName(w.role)}). Publishes, lists and updates happen there until you switch back: aired workspace use personal\n`)
      } catch (err) {
        fail(err, opts)
      }
    })

  cmd
    .command('create')
    .description('Make a team workspace; you become its Owner')
    .argument('<name>', 'The team\'s name')
    .option('--slug <slug>', 'Short name for `use` (default: from the name)')
    .action(async (name: string, o: { slug?: string }) => {
      const opts = globalOpts()
      const session = getSession()
      if (session === null) bad("Creating a workspace needs 'aired login' (API keys can't).", opts)
      try {
        const w = await withSpinner('Creating...', () => sourcesCall<Ws>(resolveApiUrl(opts), 'POST', '/api/workspaces', { name, ...(o.slug !== undefined ? { slug: o.slug } : {}) }, session.jwt, 'Create workspace'), opts)
        if (shouldOutputJson(opts)) return json(w)
        process.stdout.write(`${pc.green('✓')} Created ${clean(w.name)} (${w.slug}). Switch to it: aired workspace use ${w.slug}\n`)
      } catch (err) {
        fail(err, opts)
      }
    })

  cmd
    .command('invite')
    .description('Invite someone to the current team by email, or make a one-use invite link')
    .argument('[email]', 'Their email address')
    .option('--role <role>', 'admin, member or viewer (Viewers are free)', 'member')
    .option('--link', 'Make a one-use invite link instead of sending an email')
    .option('--workspace <ws>', 'Invite to this team instead of the current one')
    .action(async (email: string | undefined, o: { role?: string; link?: boolean; workspace?: string }) => {
      const opts = globalOpts()
      const parsed = inviteArgs(email, o)
      if (!parsed.ok) bad(parsed.error, opts)
      const session = getSession()
      if (session === null) bad("Inviting needs 'aired login' (API keys can't).", opts)
      const ws = o.workspace ?? storedWorkspace()?.id
      if (ws === undefined) bad('Pick a team first (aired workspace use <slug>) or pass --workspace <slug>. Personal workspaces have no members.', opts)
      try {
        const r = await withSpinner(parsed.email === null ? 'Making a link...' : 'Inviting...', () =>
          sourcesCall<{ id: string; kind: 'email' | 'link'; email?: string; role: string; url?: string; expires_at?: string }>(
            resolveApiUrl(opts), 'POST', `/api/workspaces/${encodeURIComponent(ws)}/invites`, { role: parsed.role, ...(parsed.email !== null ? { email: parsed.email } : {}) }, session.jwt, 'Invite'), opts)
        if (shouldOutputJson(opts)) return json(r)
        if (r.kind === 'link') {
          process.stdout.write(`${pc.green('✓')} One-use invite link (${roleName(r.role)}), shown once:\n  ${r.url}\n${pc.dim('It works for one person, for 7 days.')}\n`)
        } else {
          process.stdout.write(`${pc.green('✓')} Invited ${clean(r.email ?? '')} as ${roleName(r.role)}. They accept by signing in with that address (7 days).\n`)
        }
      } catch (err) {
        fail(err, opts)
      }
    })

  return cmd
}
