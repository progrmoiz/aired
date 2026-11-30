import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Command } from 'commander'
import pc from 'picocolors'
import { brandedContent, getTemplate, TEMPLATE_CATEGORIES, TEMPLATES } from '@aired/core'
import type { GlobalOpts } from '../lib/config.js'
import { shouldOutputJson, outputError, ExitCode } from '../lib/output.js'

/**
 * `aired new [template] [file]` (or `aired new --template <name> [file]`):
 * write a starter (a proposal, a report, a deck, an invoice…) to fill in and
 * publish. The same templates as the MCP get_template tool, the dashboard's
 * "Start from a template" and aired.sh/templates (@aired/core templates.ts).
 */
export function makeNewCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('new')
    .description('Start from a template: a proposal, report, invoice, pitch deck, launch page, event invite with RSVP and more (omit the name to list them)')
    .argument('[template]', 'Template name (omit to list them)')
    .argument('[file]', 'Where to write it (default: the template\'s own file name)')
    .option('-t, --template <name>', 'Template name (the same as the first argument; then the first argument is the file)')
    .option('--stdout', 'Print the template instead of writing a file')
    .option('-f, --force', 'Overwrite the file if it exists')
    .option('--brand', 'Set it to use your brand kit when published (aired brand): brand: true in Markdown front matter, a meta tag in HTML')
    .action((first: string | undefined, second: string | undefined, cmdOpts: { template?: string; stdout?: boolean; force?: boolean; brand?: boolean }) => {
      const opts = globalOpts()
      const json = shouldOutputJson(opts)
      // --template <name> [file], or <name> [file].
      const name = cmdOpts.template ?? first
      const file = cmdOpts.template !== undefined ? first : second

      if (name === undefined) {
        if (json) {
          process.stdout.write(JSON.stringify({ templates: TEMPLATES.map(({ name, title, description, format, deck, filename, category }) => ({ name, title, description, format, deck, filename, category })) }, null, 2) + '\n')
          return
        }
        process.stdout.write(pc.bold('Templates') + pc.dim('  (previews: https://aired.sh/templates)') + '\n')
        const width = Math.max(...TEMPLATES.map((t) => t.name.length))
        for (const [cat, label] of Object.entries(TEMPLATE_CATEGORIES)) {
          const group = TEMPLATES.filter((t) => t.category === cat)
          if (group.length === 0) continue
          process.stdout.write('\n' + pc.dim(label) + '\n')
          for (const t of group) process.stdout.write(`  ${t.name.padEnd(width)}  ${t.description}\n`)
        }
        process.stdout.write('\n' + pc.dim('Start one:  ') + 'aired new proposal' + pc.dim('   or   ') + 'aired new --template pitch-deck deck.html\n')
        return
      }

      const template = getTemplate(name)
      if (template === null) {
        outputError({ code: 'VALIDATION', message: `No template called '${name}'. Try one of: ${TEMPLATES.map((t) => t.name).join(', ')}` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }

      const content = cmdOpts.brand === true ? brandedContent(template) : template.content
      if (cmdOpts.stdout === true) {
        process.stdout.write(content)
        return
      }

      const target = resolve(file ?? template.filename)
      if (existsSync(target) && cmdOpts.force !== true) {
        outputError({ code: 'VALIDATION', message: `${file ?? template.filename} already exists. Pass --force to overwrite it, or give another file name.` }, opts)
        process.exit(ExitCode.VALIDATION_ERROR)
      }
      writeFileSync(target, content)

      const shown = file ?? template.filename
      const publish = `aired ${shown}`
      if (json) {
        process.stdout.write(JSON.stringify({ template: template.name, file: target, format: template.format, deck: template.deck, brand: cmdOpts.brand === true, publish }, null, 2) + '\n')
        return
      }
      process.stdout.write(pc.green('Created ') + pc.bold(shown) + pc.dim(`  (${template.title})`) + '\n\n')
      for (const rule of template.rules.slice(0, 4)) process.stdout.write(pc.dim('- ') + rule + '\n')
      if (cmdOpts.brand === true) process.stdout.write(pc.dim('- ') + 'Uses your brand kit when published signed in (see it: aired brand)\n')
      process.stdout.write('\n' + pc.dim('Edit it, then publish:  ') + publish + '\n')
    })
}
