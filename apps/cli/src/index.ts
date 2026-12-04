import { Command } from 'commander'
import { VERSION, CLI_NAME } from './lib/constants.js'
import type { GlobalOpts } from './lib/config.js'
import { resolveApiUrl } from './lib/config.js'
import { useSessionFor } from './core/session.js'
import { banner } from './lib/banner.js'
import { makePublishCommand } from './commands/publish.js'
import { makeUpdateCommand } from './commands/update.js'
import { makeDeleteCommand } from './commands/delete.js'
import { makeDuplicateCommand } from './commands/duplicate.js'
import { makeInfoCommand } from './commands/info.js'
import { makeTokensCommand } from './commands/tokens.js'
import { makeDoctorCommand } from './commands/doctor.js'
import { makeLoginCommand } from './commands/login.js'
import { makeLogoutCommand } from './commands/logout.js'
import { makeWhoamiCommand } from './commands/whoami.js'
import { makeClaimCommand } from './commands/claim.js'
import { makeSetCommand } from './commands/set.js'
import { makeFeedbackCommand } from './commands/feedback.js'
import { makeCheckCommand } from './commands/check.js'
import { makePdfCommand } from './commands/pdf.js'
import { makeExportCommand } from './commands/export.js'
import { makeEmbedCommand } from './commands/embed.js'
import { makeCommentsCommand } from './commands/comments.js'
import { makeLinksCommand, makeOpensCommand, makeAlertsCommand } from './commands/links.js'
import { makeClosingCommand, makeAcceptancesCommand, makeLeadsCommand } from './commands/closing.js'
import { makeNewCommand } from './commands/new.js'
import { makeBrandCommand } from './commands/brand.js'
import { normalizeBrandArgv } from './lib/brand-format.js'
import { makeRestoreCommand, makeVersionsCommand } from './commands/versions.js'
import { makeDataCommand } from './commands/data.js'
import { makeListCommand } from './commands/list.js'
import { makeProjectsCommand } from './commands/projects.js'
import { makePullCommand } from './commands/pull.js'
import { makeWatchCommand } from './commands/watch.js'
import { makeSetupCommand } from './commands/setup.js'
import { makeSourceCommand } from './commands/source.js'
import { makePushCommand, makeScheduleCommand } from './commands/schedule.js'
import { makeTransferCommand } from './commands/transfer.js'
import { makeThumbnailCommand } from './commands/thumbnail.js'
import { makeRoomCommand } from './commands/room.js'
import { makeDomainCommand } from './commands/domain.js'
import { makeWorkspaceCommand } from './commands/workspace.js'
import { makeWebhooksCommand, makeSlackCommand, makeDigestCommand, makeReadingCommand } from './commands/webhooks.js'

// Handle --mcp flag before Commander parses
if (process.argv.includes('--mcp')) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { spawn } = require('node:child_process') as typeof import('node:child_process')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require('node:path') as typeof import('node:path')

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs')
  // Published package: dist/mcp.cjs next to dist/cli.cjs. Monorepo dev build: apps/mcp/dist.
  const bundled = path.resolve(__dirname, 'mcp.cjs')
  const mcpEntry = fs.existsSync(bundled) ? bundled : path.resolve(__dirname, '../../mcp/dist/index.js')

  const child = spawn(process.execPath, [mcpEntry], {
    stdio: 'inherit',
    env: process.env,
  })

  child.on('error', (err: Error) => {
    process.stderr.write(`MCP server failed to start: ${err.message}\n`)
    process.stderr.write(`Could not start ${mcpEntry}. Reinstall with: npm i -g aired@latest\n`)
    process.exit(1)
  })

  child.on('exit', (code: number | null) => {
    process.exit(code ?? 0)
  })
} else {
  const program = new Command()
    .name(CLI_NAME)
    .version(VERSION, '-v, --version')
    .description('Publish HTML, Markdown docs and slide decks to shareable URLs instantly')
    .option('--api-url <url>', 'Custom API URL (default: https://aired.sh)')
    .option('--json', 'Force JSON output')
    .option('-q, --quiet', 'Suppress stderr, implies --json')
    .option('--verbose', 'Show extended output')
    .option('--force-session', 'Send your session to --api-url even if you signed in on another server (local dev)')

  function getGlobalOpts(): GlobalOpts {
    const opts = program.opts()
    return {
      apiUrl: opts.apiUrl,
      json: opts.json,
      quiet: opts.quiet,
      verbose: opts.verbose,
    }
  }

  // Register commands
  program.addCommand(makePublishCommand(getGlobalOpts), { isDefault: true })
  program.addCommand(makeUpdateCommand(getGlobalOpts))
  program.addCommand(makeDeleteCommand(getGlobalOpts))
  program.addCommand(makeDuplicateCommand(getGlobalOpts))
  program.addCommand(makeInfoCommand(getGlobalOpts))
  program.addCommand(makeListCommand(getGlobalOpts))
  program.addCommand(makeProjectsCommand(getGlobalOpts))
  program.addCommand(makePullCommand(getGlobalOpts))
  program.addCommand(makeWatchCommand(getGlobalOpts))
  program.addCommand(makeTokensCommand(getGlobalOpts))
  program.addCommand(makeDoctorCommand(getGlobalOpts))
  program.addCommand(makeSetupCommand(getGlobalOpts))
  program.addCommand(makeLoginCommand(getGlobalOpts))
  program.addCommand(makeLogoutCommand(getGlobalOpts))
  program.addCommand(makeWhoamiCommand(getGlobalOpts))
  program.addCommand(makeClaimCommand(getGlobalOpts))
  program.addCommand(makeSetCommand(getGlobalOpts))
  program.addCommand(makeCheckCommand(getGlobalOpts))
  program.addCommand(makePdfCommand(getGlobalOpts))
  program.addCommand(makeExportCommand(getGlobalOpts))
  program.addCommand(makeEmbedCommand(getGlobalOpts))
  program.addCommand(makeCommentsCommand(getGlobalOpts))
  program.addCommand(makeLinksCommand(getGlobalOpts))
  program.addCommand(makeOpensCommand(getGlobalOpts))
  program.addCommand(makeAlertsCommand(getGlobalOpts))
  program.addCommand(makeClosingCommand(getGlobalOpts))
  program.addCommand(makeAcceptancesCommand(getGlobalOpts))
  program.addCommand(makeLeadsCommand(getGlobalOpts))
  program.addCommand(makeReadingCommand(getGlobalOpts))
  program.addCommand(makeWebhooksCommand(getGlobalOpts))
  program.addCommand(makeSlackCommand(getGlobalOpts))
  program.addCommand(makeDigestCommand(getGlobalOpts))
  program.addCommand(makeFeedbackCommand(getGlobalOpts))
  program.addCommand(makeNewCommand(getGlobalOpts))
  program.addCommand(makeBrandCommand(getGlobalOpts))
  program.addCommand(makeVersionsCommand(getGlobalOpts))
  program.addCommand(makeRestoreCommand(getGlobalOpts))
  program.addCommand(makeDataCommand(getGlobalOpts))
  program.addCommand(makeSourceCommand(getGlobalOpts))
  program.addCommand(makePushCommand(getGlobalOpts))
  program.addCommand(makeScheduleCommand(getGlobalOpts))
  program.addCommand(makeTransferCommand(getGlobalOpts))
  program.addCommand(makeThumbnailCommand(getGlobalOpts))
  program.addCommand(makeRoomCommand(getGlobalOpts))
  program.addCommand(makeDomainCommand(getGlobalOpts))
  program.addCommand(makeWorkspaceCommand(getGlobalOpts))

  // Before any command: the session token only goes to the server it was made
  // on (core/session.ts), unless --force-session says otherwise.
  program.hook('preAction', () => {
    const opts = program.opts()
    useSessionFor(resolveApiUrl(getGlobalOpts()), { force: opts.forceSession === true, quiet: opts.quiet === true })
  })

  if (process.argv.length <= 2) {
    useSessionFor(resolveApiUrl(getGlobalOpts()), { quiet: true })
    process.stderr.write(banner(getGlobalOpts()) + '\n')
    program.help()
  } else {
    program.parse(normalizeBrandArgv(process.argv))
  }
}
