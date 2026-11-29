import { spawn, exec } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Command } from 'commander'
import * as p from '@clack/prompts'
import pc from 'picocolors'
import type { GlobalOpts } from '../lib/config.js'
import { outputError, shouldOutputJson, ExitCode } from '../lib/output.js'
import { isInteractive } from '../lib/tty.js'
import { getSession } from '../core/session.js'
import { apiKeyConfigured } from '../lib/api-key-env.js'
import {
  actionable,
  applyChange,
  parseToolNames,
  planSetup,
  systemEnv,
  tilde,
  TOOLS,
  type SetupEnv,
  type Change,
  type ToolPlan,
  type Transport,
} from '../core/setup.js'

/** The skills folder that ships with the CLI: next to dist/ in the package, or apps/cli/skills in the repo. */
function skillsSource(): string | null {
  const here = typeof __dirname === 'string' ? __dirname : process.cwd()
  for (const dir of [join(here, '..', 'skills'), join(here, '..', '..', 'skills')]) {
    if (existsSync(join(dir, 'aired', 'SKILL.md'))) return dir
  }
  return null
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? `open "${url}"` : process.platform === 'win32' ? `start "" "${url}"` : `xdg-open "${url}"`
  exec(cmd, () => undefined)
}

const mark: Record<Change['action'], string> = {
  add: pc.green('+'),
  update: pc.green('~'),
  skip: pc.dim('='),
  manual: pc.cyan('→'),
  error: pc.red('!'),
}

function printPlan(plans: ToolPlan[], dryRun: boolean, e: SetupEnv): void {
  const out = (s: string) => process.stderr.write(s + '\n')
  for (const plan of plans) {
    if (!plan.found && plan.changes.length === 0) {
      out(pc.dim(`  ${plan.name}: not found`))
      continue
    }
    out(`  ${pc.bold(plan.name)} ${pc.dim(plan.found ? `(${plan.via})` : '(not found, set up because you asked)')}`)
    for (const c of plan.changes) {
      out(`    ${mark[c.action]} ${c.summary}`)
      if (!dryRun) continue
      if (c.action === 'add' && c.kind === 'mcp') {
        if (c.command !== undefined) out(pc.dim(`        runs: ${c.command.join(' ')}`))
        else if (c.snippet !== undefined) out(pc.dim(`        adds: ${c.snippet.trim().split('\n').join('\n              ')}`))
        if (c.backup !== undefined) out(pc.dim(`        backup: ${tilde(e, c.backup)}`))
      }
      if (c.action === 'manual' && c.url !== undefined) out(pc.dim(`        link: ${c.url}`))
      if ((c.action === 'add' || c.action === 'update') && c.kind === 'skill') {
        for (const [, to] of c.files ?? []) out(pc.dim(`        writes: ${tilde(e, to)}`))
      }
    }
  }
}

function signedIn(opts: GlobalOpts): boolean {
  return apiKeyConfigured(opts) || getSession() !== null
}

/** Runs `aired login` with this same CLI, in the foreground. */
function runLogin(): Promise<number> {
  return new Promise((resolve) => {
    const script = process.argv[1]
    const child = spawn(process.execPath, script !== undefined ? [script, 'login'] : ['login'], { stdio: 'inherit' })
    child.on('close', (code) => resolve(code ?? 1))
    child.on('error', () => resolve(1))
  })
}

function serializeChange(c: Change) {
  return {
    tool: c.tool,
    kind: c.kind,
    action: c.action,
    summary: c.summary,
    ...(c.transport !== undefined ? { transport: c.transport } : {}),
    ...(c.path !== undefined ? { path: c.path } : {}),
    ...(c.backup !== undefined ? { backup: c.backup } : {}),
    ...(c.command !== undefined ? { command: c.command } : {}),
    ...(c.url !== undefined ? { url: c.url } : {}),
    ...(c.snippet !== undefined ? { snippet: c.snippet } : {}),
    ...(c.files !== undefined ? { files: c.files.map(([, to]) => to) } : {}),
  }
}

function serialize(plans: ToolPlan[]) {
  return plans.map((plan) => ({ id: plan.id, name: plan.name, found: plan.found, via: plan.via, changes: plan.changes.map(serializeChange) }))
}

export function makeSetupCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('setup')
    .description('Connect aired to your AI tools: Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Codex and Gemini CLI')
    .option('-y, --yes', 'Make every change without asking')
    .option('--tool <names...>', `Only these tools (${TOOLS.map((t) => t.id).join(', ')})`)
    .option('--transport <kind>', "local (npx aired --mcp, shares 'aired login') or hosted (aired.sh/mcp/account, sign in in the app). Default: what aired.sh/connect uses for each tool")
    .option('--no-skills', "Don't install the aired skills")
    .option('--dry-run', 'Print the exact changes and write nothing')
    .addHelpText(
      'after',
      '\nEvery other server in a config is kept, aired is only added once, and a changed file is copied to <file>.bak first.\n',
    )
    .action(async (cmdOpts: { yes?: boolean; tool?: string[]; transport?: string; skills?: boolean; dryRun?: boolean }) => {
      const opts = globalOpts()
      const json = shouldOutputJson(opts)
      const interactive = isInteractive() && !json && cmdOpts.yes !== true && cmdOpts.dryRun !== true

      let transport: Transport | undefined
      let tools: ReturnType<typeof parseToolNames> | undefined
      try {
        tools = cmdOpts.tool !== undefined ? parseToolNames(cmdOpts.tool) : undefined
        if (cmdOpts.transport !== undefined) {
          if (cmdOpts.transport !== 'local' && cmdOpts.transport !== 'hosted') throw new Error("--transport must be 'local' or 'hosted'")
          transport = cmdOpts.transport
        }
      } catch (err) {
        outputError({ code: 'VALIDATION', message: (err as Error).message }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      const env = systemEnv()
      const plans = planSetup(env, {
        ...(tools !== undefined ? { only: tools } : {}),
        ...(transport !== undefined ? { transport } : {}),
        skillsSource: cmdOpts.skills === false ? null : skillsSource(),
      })
      const todo = actionable(plans)
      const loggedIn = signedIn(opts)

      // Without --yes and no one to ask, only say what would change.
      const dryRun = cmdOpts.dryRun === true || (!interactive && cmdOpts.yes !== true)

      if (dryRun) {
        if (json) {
          process.stdout.write(JSON.stringify({ dry_run: true, tools: serialize(plans), signed_in: loggedIn }, null, 2) + '\n')
        } else {
          process.stderr.write(pc.bold('aired setup') + pc.dim(' (dry run: nothing is written)') + '\n\n')
          printPlan(plans, true, env)
          process.stderr.write('\n')
          if (todo.length === 0) process.stderr.write('Nothing to change: aired is set up in every tool found.\n')
          else process.stderr.write(pc.dim(`Run ${cmdOpts.dryRun === true ? '`aired setup`' : '`aired setup --yes`'} to make ${todo.length === 1 ? 'this change' : 'these changes'}.\n`))
          if (!loggedIn) process.stderr.write(pc.dim('Not signed in: run `aired login` so pages go to your account.\n'))
        }
        return
      }

      let chosen: Change[] = todo
      if (interactive) {
        p.intro(pc.bold('aired setup'))
        printPlan(plans, false, env)
        if (todo.length === 0) {
          p.log.success('aired is already set up in every tool found.')
        } else {
          const picked = await p.multiselect({
            message: 'Make these changes? (space to toggle, enter to confirm)',
            options: todo.map((c, i) => ({
              value: i,
              label: `${TOOLS.find((t) => t.id === c.tool)!.name}: ${c.action === 'manual' ? 'open the "Add to Claude" page in your browser' : c.summary}`,
            })),
            // A page to open isn't ticked: setup can't tell whether it was done before, so it would open on every run.
            initialValues: todo.flatMap((c, i) => (c.action === 'manual' ? [] : [i])),
            required: false,
          })
          if (p.isCancel(picked)) {
            p.cancel('Nothing changed.')
            process.exit(0)
          }
          chosen = (picked as number[]).map((i) => todo[i]!)
        }
      }

      const results: Change[] = []
      for (const change of chosen) {
        if (change.action === 'manual') {
          if (interactive && change.url !== undefined) openBrowser(change.url)
          results.push(change)
          continue
        }
        try {
          results.push(applyChange(change, env))
        } catch (err) {
          results.push({ ...change, action: 'error', summary: `${change.summary}: ${(err as Error).message}` })
        }
      }

      const failed = results.filter((r) => r.action === 'error')
      if (json) {
        process.stdout.write(
          JSON.stringify({ dry_run: false, tools: serialize(plans), applied: results.map(serializeChange), signed_in: loggedIn }, null, 2) + '\n',
        )
        if (failed.length > 0) process.exit(ExitCode.VALIDATION_ERROR)
        return
      }

      const say = (s: string) => process.stderr.write(s + '\n')
      for (const r of results) {
        const name = TOOLS.find((t) => t.id === r.tool)!.name
        if (r.action === 'error') say(`${pc.red('✗')} ${name}: ${r.summary}`)
        else if (r.action === 'manual') say(`${pc.cyan('→')} ${name}: ${r.summary}\n  ${r.url ?? ''}`)
        else if (r.action === 'skip') say(`${pc.dim('=')} ${name}: ${r.summary}`)
        else say(`${pc.green('✓')} ${name}: ${r.summary.replace(/^Add /, 'Added ').replace(/^Install /, 'Installed ').replace(/^Update /, 'Updated ')}${r.backup !== undefined ? pc.dim(` (backup: ${tilde(env, r.backup)})`) : ''}`)
      }
      if (results.some((r) => r.kind === 'mcp' && r.action === 'add')) say(pc.dim('Restart those apps, or start a new session, so they load aired.'))

      if (!loggedIn) {
        if (interactive) {
          const answer = await p.confirm({ message: 'Sign in to aired now, so pages your AI publishes go to your account?', initialValue: true })
          if (!p.isCancel(answer) && answer === true) {
            await runLogin()
          } else {
            say(pc.dim('Sign in any time with `npx aired login`.'))
          }
        } else {
          say(pc.dim('Not signed in: run `npx aired login` so pages go to your account (without it they expire after 7 days).'))
        }
      }
      if (interactive) p.outro(failed.length > 0 ? 'Done, with errors above.' : 'Done. Ask your AI to "publish this as a link".')
      if (failed.length > 0) process.exit(ExitCode.VALIDATION_ERROR)
    })
}
