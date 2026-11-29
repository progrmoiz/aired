/** Paths a folder watch ignores: version control, dependencies, editor swap files. */
export function ignoredPath(rel: string): boolean {
  const parts = rel.split(/[\\/]/)
  if (parts.some((p) => p === '.git' || p === 'node_modules' || p === '.DS_Store')) return true
  const name = parts[parts.length - 1] ?? ''
  return name.endsWith('~') || name.endsWith('.swp') || name.endsWith('.swx') || name.startsWith('.#') || name === '4913'
}

/** Folders a project build writes to or caches in: changes there don't mean the source changed. */
const BUILD_FOLDERS = new Set(['.next', '.svelte-kit', '.astro', '.output', '.nuxt', '.react-router', '.turbo', '.cache', '.vite', '.parcel-cache', 'coverage'])

/** Paths a project watch ignores: the above, plus the project's own output folders. */
export function ignoredProjectPath(rel: string, outDirs: string[]): boolean {
  if (ignoredPath(rel)) return true
  const parts = rel.split(/[\\/]/)
  const first = parts[0] ?? ''
  if (BUILD_FOLDERS.has(first)) return true
  if (outDirs.some((d) => d.split('/')[0] === first)) return true
  return rel.endsWith('.tsbuildinfo')
}
