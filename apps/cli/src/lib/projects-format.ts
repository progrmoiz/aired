// What `aired projects` takes (commands/projects.ts), checked before any request.
// No imports, so tests load it directly.

export type ProjectsArgs =
  | { ok: true; kind: 'list' }
  | { ok: true; kind: 'new'; name: string }
  | { ok: true; kind: 'add'; name: string; ids: string[] }
  | { ok: true; kind: 'rename'; from: string; to: string }
  | { ok: true; kind: 'delete'; name: string }
  | { ok: false; error: string }

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/
const USAGE = 'Use: aired projects [list] · new <name> · add <name> <page-id...> · rename <old> <new> · delete <name>'

/** The words after `aired projects`, checked. */
export function projectsArgs(args: string[]): ProjectsArgs {
  const [verb = 'list', ...rest] = args
  const name = (v: string | undefined) => (v ?? '').trim()
  switch (verb) {
    case 'list':
    case 'ls':
      return rest.length === 0 ? { ok: true, kind: 'list' } : { ok: false, error: USAGE }
    case 'new':
    case 'create':
      return rest.length === 1 && name(rest[0]) ? { ok: true, kind: 'new', name: name(rest[0]) } : { ok: false, error: 'Use: aired projects new "<name>"' }
    case 'add':
    case 'move': {
      const [project, ...ids] = rest
      if (!name(project) || ids.length === 0) return { ok: false, error: 'Use: aired projects add "<name>" <page-id> [page-id...]' }
      const bad = ids.find((id) => !PAGE_ID.test(id))
      if (bad !== undefined) return { ok: false, error: `'${bad}' isn't a page id. Run aired list to see yours.` }
      if (ids.length > 200) return { ok: false, error: 'Up to 200 pages at a time.' }
      return { ok: true, kind: 'add', name: name(project), ids: [...new Set(ids)] }
    }
    case 'rename':
      return rest.length === 2 && name(rest[0]) && name(rest[1]) ? { ok: true, kind: 'rename', from: name(rest[0]), to: name(rest[1]) } : { ok: false, error: 'Use: aired projects rename "<old>" "<new>"' }
    case 'delete':
    case 'rm':
    case 'remove':
      return rest.length === 1 && name(rest[0]) ? { ok: true, kind: 'delete', name: name(rest[0]) } : { ok: false, error: 'Use: aired projects delete "<name>"' }
    default:
      return { ok: false, error: USAGE }
  }
}
