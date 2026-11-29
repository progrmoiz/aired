import { statSync } from 'node:fs'
import { join, relative } from 'node:path'
import * as p from '@clack/prompts'
import pc from 'picocolors'
import type { GlobalOpts } from './config.js'
import { shouldOutputJson } from './output.js'
import { isInteractive } from './tty.js'
import {
  commandLine,
  detectProjectBuild,
  findBuildOutput,
  installCommand,
  missingOutputMessage,
  runCommand,
  type ProjectBuild,
} from '../core/build.js'
import { inspectOutput } from '../core/bundler.js'

/** The folder to bundle, after building the project when that's what was asked. */
export interface FolderSource {
  /** The folder whose index.html is published. */
  dir: string
  /** The project, when the folder had a package.json with a build script. */
  build: ProjectBuild | null
  /** Whether this run built the project. */
  built: boolean
}

function ago(ms: number): string {
  const min = Math.round(ms / 60000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`
  const h = Math.round(min / 60)
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`
  return `${Math.round(h / 24)} days ago`
}

function rel(from: string, to: string): string {
  return (relative(from, to) || '.') + '/'
}

/**
 * Works out what to publish for a folder. A folder with a package.json build
 * script (Vite, Create React App, Next static export, Astro, SvelteKit static)
 * is built and its output folder published: with `build` true without asking,
 * with `build` false never (the last build output is used if there is one),
 * and otherwise after asking, or, with no one to ask, from the last build.
 */
export async function resolveFolder(dir: string, build: boolean | undefined, opts: GlobalOpts): Promise<FolderSource> {
  const project = detectProjectBuild(dir)
  if (project === null) return { dir, build: null, built: false }
  const json = shouldOutputJson(opts)
  const say = (line: string) => {
    if (!json) process.stderr.write(line + '\n')
  }
  const existing = findBuildOutput(project)
  const cmd = commandLine(project.command)

  if (build === false) return { dir: existing ?? dir, build: project, built: false }

  if (build === undefined) {
    if (isInteractive() && !json) {
      if (project.problem !== null) throw new Error(project.problem)
      const where = existing !== null ? rel(dir, existing) : `${project.outDirs[0]}/`
      const answer = await p.confirm({
        message: `This is a ${project.frameworkName} project. Run \`${cmd}\` and publish ${where}?`,
        initialValue: true,
      })
      if (p.isCancel(answer)) process.exit(0)
      if (answer !== true) return { dir: existing ?? dir, build: project, built: false }
    } else if (existing !== null) {
      const age = Date.now() - statSync(join(existing, 'index.html')).mtimeMs
      say(pc.dim(`Publishing the existing ${rel(dir, existing)} (built ${ago(age)}). Add --build to build it again first.`))
      return { dir: existing, build: project, built: false }
    } else {
      if (project.problem !== null) throw new Error(project.problem)
      throw new Error(
        `This folder is a ${project.frameworkName} project that hasn't been built yet. ` +
          'Run again with --build to build it and publish the result, or --no-build to publish the folder as it is.',
      )
    }
  }

  if (project.problem !== null) throw new Error(project.problem)

  if (!project.installed) {
    const install = commandLine(installCommand(project.packageManager))
    if (!(isInteractive() && !json)) throw new Error(`This project's dependencies aren't installed. Run \`${install}\` first, then try again.`)
    const answer = await p.confirm({ message: `Dependencies aren't installed. Run \`${install}\` first?`, initialValue: true })
    if (p.isCancel(answer) || answer !== true) throw new Error(`Run \`${install}\`, then try again.`)
    say(pc.dim(`$ ${install}`))
    await runCommand(installCommand(project.packageManager), { cwd: project.dir, stream: true })
  }

  await buildProject(project, !json)
  const output = findBuildOutput(project)
  if (output === null) throw new Error(missingOutputMessage(project))
  return { dir: output, build: project, built: true }
}

/** Runs the project's build script, streaming its output to stderr when `stream` is set. */
export async function buildProject(project: ProjectBuild, stream: boolean): Promise<void> {
  if (stream) process.stderr.write(pc.dim(`$ ${commandLine(project.command)}`) + '\n')
  await runCommand(project.command, { cwd: project.dir, env: project.env, stream })
}

/** Plain-words warnings about what a build output loses as one page. */
export async function outputWarnings(outDir: string): Promise<string[]> {
  const report = await inspectOutput(outDir)
  const warnings: string[] = []
  if (report.otherPages.length > 0) {
    const names = report.otherPages.slice(0, 3).join(', ') + (report.otherPages.length > 3 ? ', ...' : '')
    warnings.push(`Only index.html is published. The other ${report.otherPages.length} page${report.otherPages.length === 1 ? '' : 's'} (${names}) aren't included.`)
  }
  if (report.lazyScripts.length > 0) {
    const n = report.lazyScripts.length
    warnings.push(
      `This build loads ${n} more script file${n === 1 ? '' : 's'} later (code splitting). ` +
        "They can't be part of one page, so parts of the app may not load. To build one file, see https://aired.sh/share-vite-app",
    )
  }
  return warnings
}
