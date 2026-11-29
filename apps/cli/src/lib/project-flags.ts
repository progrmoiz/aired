/**
 * `aired set --project <name>` and `--clear-project` as the PATCH body's
 * `project` (the server checks the name again). No imports, so tests load it
 * directly.
 */
export function projectFromFlags(o: { project?: string; clearProject?: boolean }): { project?: string | null } | { error: string } {
  if (o.project !== undefined && o.clearProject) return { error: 'Use --project or --clear-project, not both.' }
  if (o.clearProject) return { project: null }
  if (o.project === undefined) return {}
  const name = o.project.trim()
  if (name === '') return { error: 'Give --project a name, or use --clear-project to take the page out of its project.' }
  return { project: name }
}
