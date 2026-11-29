import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

export type Framework = 'vite' | 'create-react-app' | 'next' | 'astro' | 'sveltekit' | 'nuxt' | 'react-router' | 'other'

const FRAMEWORK_NAMES: Record<Framework, string> = {
  vite: 'Vite',
  'create-react-app': 'Create React App',
  next: 'Next.js',
  astro: 'Astro',
  sveltekit: 'SvelteKit',
  nuxt: 'Nuxt',
  'react-router': 'React Router',
  other: 'JavaScript',
}

/** A folder with a package.json that has a build script, and how to build it. */
export interface ProjectBuild {
  dir: string
  framework: Framework
  /** "Vite", "Next.js", ... */
  frameworkName: string
  packageManager: PackageManager
  /** The build script as written in package.json. */
  script: string
  /** The command that runs it, e.g. ['pnpm', 'run', 'build']. */
  command: string[]
  /** Extra environment for the build. */
  env: Record<string, string>
  /** Folders the build writes to, relative to `dir`, most likely first. */
  outDirs: string[]
  /** Set when the build makes a server app rather than a static site: don't build, show this. */
  problem: string | null
  /** Whether node_modules is there (in the folder or a workspace root above it). */
  installed: boolean
}

interface PackageJson {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  packageManager?: string
}

const LOCKFILES: Array<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]

function readJson(path: string): PackageJson | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')) as PackageJson
  } catch {
    return null
  }
}

/** Folders from `dir` up to the filesystem root, stopping after a repo root (a folder with .git). */
function upwards(dir: string): string[] {
  const out: string[] = []
  let current = resolve(dir)
  for (;;) {
    out.push(current)
    if (existsSync(join(current, '.git'))) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

/**
 * Which package manager a project uses: the nearest lockfile (a workspace
 * root counts), then package.json's "packageManager" field, else npm.
 */
export function detectPackageManager(dir: string): PackageManager {
  for (const folder of upwards(dir)) {
    for (const [file, pm] of LOCKFILES) {
      if (existsSync(join(folder, file))) return pm
    }
  }
  const field = readJson(join(dir, 'package.json'))?.packageManager
  const name = typeof field === 'string' ? field.split('@')[0] : undefined
  if (name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'npm') return name
  return 'npm'
}

/** The command that installs a project's dependencies. */
export function installCommand(pm: PackageManager): string[] {
  return [pm, 'install']
}

function readFirst(dir: string, names: string[]): string {
  for (const name of names) {
    const path = join(dir, name)
    if (existsSync(path)) {
      try {
        return readFileSync(path, 'utf-8')
      } catch {
        return ''
      }
    }
  }
  return ''
}

function configString(source: string, key: string): string | null {
  const m = new RegExp(`\\b${key}\\s*:\\s*['"\`]([^'"\`]+)['"\`]`).exec(source)
  return m?.[1] ?? null
}

function unique(list: Array<string | null | undefined>): string[] {
  return [...new Set(list.filter((x): x is string => typeof x === 'string' && x !== ''))]
}

/**
 * Looks at a folder for a buildable web project: a package.json with a build
 * script. Returns null when there isn't one, so the folder is published as it is.
 */
export function detectProjectBuild(dir: string): ProjectBuild | null {
  const root = resolve(dir)
  const pkg = readJson(join(root, 'package.json'))
  const script = pkg?.scripts?.['build']
  if (pkg === null || typeof script !== 'string' || script.trim() === '') return null

  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  const has = (name: string) => Object.prototype.hasOwnProperty.call(deps, name)
  const packageManager = detectPackageManager(root)
  const env: Record<string, string> = {}
  let framework: Framework = 'other'
  let outDirs: string[] = ['dist', 'build', 'out']
  let problem: string | null = null

  if (has('next')) {
    framework = 'next'
    const config = readFirst(root, ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs', 'next.config.mts'])
    outDirs = unique([configString(config, 'distDir'), 'out'])
    if (!/\boutput\s*:\s*['"`]export['"`]/.test(config)) {
      problem =
        "This Next.js app builds for a server, so it can't be one page. " +
        "Add output: 'export' to next.config to build a static site, then run this again."
    }
  } else if (has('astro')) {
    framework = 'astro'
    const config = readFirst(root, ['astro.config.mjs', 'astro.config.js', 'astro.config.ts', 'astro.config.mts', 'astro.config.cjs'])
    const out = configString(config, 'outDir')?.replace(/^\.\//, '') ?? 'dist'
    outDirs = unique([out, `${out}/client`])
    const output = configString(config, 'output')
    if (output === 'server' || output === 'hybrid') {
      problem =
        `This Astro site renders pages on a server (output: '${output}'), so it can't be one page. ` +
        "Set output: 'static' (and remove the adapter) to build a static site."
    }
  } else if (has('@sveltejs/kit')) {
    framework = 'sveltekit'
    const config = readFirst(root, ['svelte.config.js', 'svelte.config.mjs', 'svelte.config.ts'])
    const imported = /from\s+['"](@sveltejs\/adapter-[\w-]+)['"]/.exec(config)?.[1]
    const adapter = imported ?? Object.keys(deps).find((d) => d.startsWith('@sveltejs/adapter-')) ?? null
    outDirs = unique([configString(config, 'pages'), 'build'])
    if (adapter !== '@sveltejs/adapter-static') {
      problem =
        `This SvelteKit app uses ${adapter ?? 'no adapter'}, which needs a server, so it can't be one page. ` +
        'Switch to @sveltejs/adapter-static (with a fallback page or prerendering) to build a static site.'
    }
  } else if (has('nuxt')) {
    framework = 'nuxt'
    outDirs = ['.output/public', 'dist']
    if (!/\bnux[ti]\s+generate\b/.test(script)) {
      problem = "Nuxt's build makes a server app, so it can't be one page. Run `npx nuxi generate`, then publish .output/public."
    }
  } else if (has('@react-router/dev') || has('@remix-run/dev')) {
    framework = 'react-router'
    outDirs = ['build/client', 'dist']
  } else if (has('react-scripts')) {
    framework = 'create-react-app'
    outDirs = ['build']
    // Build for the site root whatever "homepage" says: the bundler reads /static/... from the folder.
    env['PUBLIC_URL'] = '/'
  } else if (has('vite') || /\bvite\b/.test(script)) {
    framework = 'vite'
    const config = readFirst(root, ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts', 'vite.config.cjs'])
    outDirs = unique([configString(config, 'outDir')?.replace(/^\.\//, ''), 'dist'])
  }

  const installed = upwards(root).some((folder) => {
    try {
      return statSync(join(folder, 'node_modules')).isDirectory()
    } catch {
      return false
    }
  })

  return {
    dir: root,
    framework,
    frameworkName: FRAMEWORK_NAMES[framework],
    packageManager,
    script,
    command: [packageManager, 'run', 'build'],
    env,
    outDirs,
    problem,
    installed,
  }
}

/** The first of the project's output folders that has an index.html, or null. */
export function findBuildOutput(build: ProjectBuild): string | null {
  for (const rel of build.outDirs) {
    const dir = join(build.dir, rel)
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return null
}

/** The error to show when a build finished without a page to publish. */
export function missingOutputMessage(build: ProjectBuild): string {
  const where = build.outDirs.map((d) => `${d}/`).join(', ')
  const hint =
    build.framework === 'react-router'
      ? ' React Router and Remix render on a server by default: set ssr: false in react-router.config to build a single-page app.'
      : build.framework === 'next'
        ? " Check next.config has output: 'export'."
        : ' If this project renders pages on a server, it can\'t be published as one page.'
  return `The build finished, but there's no index.html in ${where}.${hint}`
}

/** A command as one line, for messages: `pnpm run build`. */
export function commandLine(command: string[]): string {
  return command.join(' ')
}

export interface RunOptions {
  cwd: string
  env?: Record<string, string>
  /** Stream the command's output to stderr. Otherwise it's kept and shown only if the command fails. */
  stream: boolean
}

/** Runs a build or install command. Rejects with the end of its output when it fails. */
export function runCommand(command: string[], options: RunOptions): Promise<void> {
  const [bin, ...args] = command
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin!, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: options.stream ? ['ignore', process.stderr, process.stderr] : ['ignore', 'pipe', 'pipe'],
      // npm, pnpm and yarn are .cmd shims on Windows.
      shell: process.platform === 'win32',
    })
    const chunks: string[] = []
    child.stdout?.on('data', (d: Buffer) => chunks.push(d.toString('utf-8')))
    child.stderr?.on('data', (d: Buffer) => chunks.push(d.toString('utf-8')))
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new Error(`${bin} isn't installed or isn't on your PATH, and this project uses it. Install it, or build the project yourself and publish the output folder.`))
      } else {
        reject(err)
      }
    })
    child.on('close', (code) => {
      if (code === 0) return resolvePromise()
      const tail = chunks.join('').trim().split('\n').slice(-30).join('\n')
      reject(new Error(`\`${commandLine(command)}\` failed (exit ${code ?? 'signal'}).${tail !== '' ? `\n${tail}` : ''}`))
    })
  })
}
