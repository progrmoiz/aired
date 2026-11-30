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
import { parseTtl } from '../lib/duration.js'

/**
 * Data rooms (routes/rooms.ts), signed in only:
 *   aired room                                   your rooms
 *   aired room create <name> [--add a,b] [access options]
 *   aired room <id>                              its link, access and items
 *   aired room <id> add <page...>                add pages at the end
 *   aired room <id> rm <page>                    take one out
 *   aired room <id> move <page> <position>       reorder (1 is first)
 *   aired room <id> set [access options] [--name]
 *   aired room <id> lock|unlock <page>           only through rooms, or by its own rule again
 *   aired room <id> activity [--days 30]         who looked at what, how long
 *   aired room <id> delete                       the link stops working; pages stay
 * Access options: --public, --pin <pin>, --email (anyone, after a code), --people <emails and @domains>,
 * --download / --no-download, --ttl <duration>, --permanent.
 */

type Room = {
  id: string; name: string; url: string; access: string; has_pin?: boolean; allow_download: boolean; expires_at: string | null; expired?: boolean
  items: Array<{ id: string; title: string | null; kind: string; pages: number | null; url: string; room_only?: boolean; exposed?: boolean }>
  unavailable?: string[]
  exposed_items?: string[]
  people?: { emails: string[]; domains: string[] }
}
type RoomList = { rooms: Array<{ id: string; name: string; url: string; access: string; items: number; visits_30d: number; expired: boolean }>; limits: { rooms: number; items: number }; plan: string; upgrade_url: string | null }
type Activity = {
  days: number; totals: { visits: number; people: number; total_seconds: number }
  items: Array<{ id: string; title: string | null; visits: number; seconds: number }>
  people: Array<{ email: string | null; visits: number; last_at: string; total_seconds: number; items: Array<{ id: string; title: string | null; seconds: number }> }>
}

const ROOM_ID = /^[A-Za-z0-9]{12}$/
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/

function signedIn(opts: GlobalOpts): string | undefined {
  const session = getSession()
  if (session === null && !apiKeyConfigured(opts)) {
    outputError({ code: 'VALIDATION', message: "Data rooms need sign-in. Run 'aired login' or set AIRED_API_KEY." }, opts)
    process.exit(ExitCode.VALIDATION_ERROR)
  }
  return session?.jwt
}

function bad(message: string, opts: GlobalOpts): never {
  outputError({ code: 'VALIDATION', message }, opts)
  process.exit(ExitCode.VALIDATION_ERROR)
}

function fail(err: unknown, opts: GlobalOpts): never {
  const e = err as Error & { code?: string; status?: number }
  if (e.code === 'RATE_LIMITED') {
    outputError({ code: 'RATE_LIMIT', message: clean(e.message) }, opts)
    process.exit(ExitCode.RATE_LIMITED)
  }
  outputError({ code: e.status === 402 ? 'PLAN_LIMIT' : 'API', message: clean(e.message) }, opts)
  process.exit(ExitCode.API_ERROR)
}

const json = (data: unknown): void => void process.stdout.write(JSON.stringify(data, null, 2) + '\n')

function secs(s: number): string {
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** The access fields a command's options ask for (only the ones given). */
export function accessBody(o: Record<string, unknown>, opts: GlobalOpts): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  const modes = [o.public === true, typeof o.pin === 'string', o.email === true, typeof o.people === 'string'].filter(Boolean).length
  if (modes > 1) bad('Pick one of --public, --pin, --email or --people.', opts)
  if (o.public === true) body.access = 'public'
  if (typeof o.pin === 'string') { body.access = 'pin'; body.pin = o.pin }
  if (o.email === true) body.access = 'email'
  if (typeof o.people === 'string') {
    const parts = o.people.split(/[\s,]+/).map((p) => p.trim()).filter(Boolean)
    body.access = 'people'
    body.emails = parts.filter((p) => !p.startsWith('@'))
    body.domains = parts.filter((p) => p.startsWith('@'))
  }
  if (o.download === true) body.allow_download = true
  if (o.download === false) body.allow_download = false
  if (o.permanent === true) body.permanent = true
  else if (typeof o.ttl === 'string') {
    const ttl = parseTtl(o.ttl)
    if (ttl === null || ttl <= 0) bad(`Invalid --ttl value '${o.ttl}'. Use formats like 1h, 24h, 7d, 30d`, opts)
    body.ttl = ttl
  }
  return body
}

function roomLines(r: Room): string[] {
  const access = r.access === 'pin' ? 'PIN' : r.access === 'email' ? 'any email, after a code' : r.access === 'people' ? `only ${[...(r.people?.emails ?? []), ...(r.people?.domains ?? []).map((d) => '@' + d.replace(/^@/, ''))].join(', ') || 'the list'}` : 'anyone with the link'
  const lines = [
    pc.bold(clean(r.name)) + '  ' + r.url,
    pc.dim('Access:    ') + access,
    pc.dim('Downloads: ') + (r.allow_download ? 'on (where the page allows)' : 'off'),
    pc.dim('Closes:    ') + (r.expires_at === null ? 'never' : r.expires_at.slice(0, 16).replace('T', ' ') + ' UTC' + (r.expired ? ' (expired)' : '')),
    '',
  ]
  if (r.items.length === 0) lines.push(pc.dim(`No items yet. Add pages: aired room ${r.id} add <page id>`))
  r.items.forEach((i, n) => lines.push(`${String(n + 1).padStart(3)}. ${clean(i.title ?? 'Untitled')} ${pc.dim(`${i.id}${i.kind === 'pdf' ? ` · PDF${i.pages ? `, ${i.pages} pages` : ''}` : ''}${i.room_only ? ' · only in rooms' : ''}`)}${i.exposed ? pc.yellow(' · its own link opens it without the room\'s rule') : ''}`))
  if ((r.exposed_items ?? []).length > 0) lines.push(pc.yellow(`     Lock them to the room: aired room ${r.id} lock <page id>`))
  for (const id of r.unavailable ?? []) lines.push(pc.yellow(`     ${id} is no longer live in your account: visitors don't see it`))
  return lines
}

function activityLines(a: Activity): string[] {
  const lines = [`${a.totals.visits} visit${a.totals.visits === 1 ? '' : 's'}, ${a.totals.people} named ${a.totals.people === 1 ? 'person' : 'people'}, ${secs(a.totals.total_seconds)} in all (last ${a.days} days)`, '']
  for (const p of a.people) {
    lines.push(`${pc.bold(p.email !== null ? clean(p.email) : 'Anonymous visit')}  ${p.visits} visit${p.visits === 1 ? '' : 's'} · ${secs(p.total_seconds)} · last ${p.last_at.slice(0, 16).replace('T', ' ')} UTC`)
    for (const i of p.items) lines.push(pc.dim(`    ${secs(i.seconds).padStart(8)}  `) + clean(i.title ?? i.id))
  }
  if (a.people.length === 0) lines.push(pc.dim('Nobody has opened it yet.'))
  return lines
}

export function makeRoomCommand(globalOpts: () => GlobalOpts): Command {
  return new Command('room')
    .alias('rooms')
    .description('Data rooms: your pages and PDFs behind one link and one access rule, with who looked at what. create, add, rm, move, set, activity, delete')
    .argument('[id]', 'Room id, or "create"')
    .argument('[action]', 'show (the default), add, rm, move, lock, unlock, set, activity or delete')
    .argument('[args...]', 'add <page...> · rm <page> · move <page> <position> · create <name>')
    .option('--add <pages>', 'create: page ids to put in, comma-separated')
    .option('--name <name>', 'set: a new name')
    .option('--public', 'Anyone with the link')
    .option('--pin <pin>', 'A PIN')
    .option('--email', 'Anyone, after a code sent to their email (you see who)')
    .option('--people <list>', 'Only these emails and @domains, after a code')
    .option('--download', 'Allow downloads in the room')
    .option('--no-download', 'No downloads in the room')
    .option('--ttl <duration>', 'Close the room after: 1h, 7d, 30d')
    .option('--permanent', 'Never close')
    .option('--days <n>', 'activity: 7, 30 or 90', '30')
    .addHelpText('after', '\nExamples:\n  aired room create "Acme – Series A" --email --add abc123,def456\n  aired room Xk3pQ9aB2cDe add ghi789\n  aired room Xk3pQ9aB2cDe activity\n\nA page keeps its own PIN or list inside a room. Free: 1 room of 3 items; Pro: 100 rooms of 200.')
    .action(async (id: string | undefined, action: string | undefined, args: string[], cmdOpts: Record<string, unknown>) => {
      const opts = globalOpts()
      const jwt = signedIn(opts)
      const url = resolveApiUrl(opts)
      try {
        if (id === undefined || id === 'list' || id === 'ls') {
          const r = await withSpinner('Fetching...', () => sourcesCall<RoomList>(url, 'GET', '/api/rooms', undefined, jwt, 'Rooms'), opts)
          if (shouldOutputJson(opts)) return json(r)
          if (r.rooms.length === 0) process.stdout.write('\nNo data rooms yet. Make one: aired room create "Acme – Series A" --add <page id>\n')
          else process.stdout.write('\n' + r.rooms.map((x) => `${pc.bold(clean(x.name))}  ${x.url}\n${pc.dim(`  ${x.id} · ${x.access} · ${x.items} item${x.items === 1 ? '' : 's'} · ${x.visits_30d} visit${x.visits_30d === 1 ? '' : 's'} in 30 days${x.expired ? ' · expired' : ''}`)}`).join('\n') + '\n')
          if (r.upgrade_url) process.stdout.write(pc.dim(`\nFree keeps ${r.limits.rooms} room of ${r.limits.items} items. Pro: 100 rooms of 200 items. ${r.upgrade_url}\n`))
          return
        }
        if (id === 'create' || id === 'new') {
          const name = [action ?? '', ...args].join(' ').trim()
          if (name === '') bad('Give the room a name: aired room create "Acme – Series A"', opts)
          const body: Record<string, unknown> = { name, ...accessBody(cmdOpts, opts) }
          if (typeof cmdOpts.add === 'string') body.items = cmdOpts.add.split(/[\s,]+/).filter(Boolean)
          const r = await withSpinner('Making the room...', () => sourcesCall<Room>(url, 'POST', '/api/rooms', body, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + pc.green('Room ready. ') + 'Send this link: ' + pc.bold(r.url) + '\n\n' + roomLines(r).join('\n') + '\n')
          return
        }
        if (!ROOM_ID.test(id)) bad(`'${id}' isn't a room id (12 letters and digits). aired room lists yours.`, opts)
        const path = `/api/rooms/${id}`
        if (action === undefined || action === 'show' || action === 'info') {
          const r = await withSpinner('Fetching...', () => sourcesCall<Room>(url, 'GET', path, undefined, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + roomLines(r).join('\n') + '\n')
          return
        }
        if (action === 'add') {
          if (args.length === 0 || !args.every((p) => PAGE_ID.test(p))) bad(`Name the pages to add: aired room ${id} add <page id> [more...]`, opts)
          let r: Room | null = null
          for (const page of args) r = await withSpinner(`Adding ${page}...`, () => sourcesCall<Room>(url, 'POST', `${path}/items`, { page_id: page }, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + roomLines(r!).join('\n') + '\n')
          return
        }
        if (action === 'rm' || action === 'remove') {
          const page = args[0]
          if (page === undefined || !PAGE_ID.test(page)) bad(`Name the page to take out: aired room ${id} rm <page id>`, opts)
          const r = await withSpinner('Updating...', () => sourcesCall<Room>(url, 'DELETE', `${path}/items/${encodeURIComponent(page)}`, undefined, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + roomLines(r).join('\n') + '\n')
          return
        }
        if (action === 'move') {
          const [page, pos] = args
          const n = Number(pos)
          if (page === undefined || !PAGE_ID.test(page) || !Number.isInteger(n) || n < 1) bad(`aired room ${id} move <page id> <position, 1 is first>`, opts)
          const current = await sourcesCall<Room>(url, 'GET', path, undefined, jwt, 'Room')
          const ids = [...current.items.map((i) => i.id), ...(current.unavailable ?? [])]
          if (!ids.includes(page)) bad(`${page} isn't in this room.`, opts)
          const rest = ids.filter((x) => x !== page && !(current.unavailable ?? []).includes(x))
          rest.splice(Math.min(n - 1, rest.length), 0, page)
          const r = await withSpinner('Reordering...', () => sourcesCall<Room>(url, 'PATCH', path, { items: rest }, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + roomLines(r).join('\n') + '\n')
          return
        }
        if (action === 'set') {
          const body = accessBody(cmdOpts, opts)
          if (typeof cmdOpts.name === 'string') body.name = cmdOpts.name
          if (Object.keys(body).length === 0) bad('Nothing to change: use --name, --public, --pin, --email, --people, --download/--no-download, --ttl or --permanent.', opts)
          const r = await withSpinner('Saving...', () => sourcesCall<Room>(url, 'PATCH', path, body, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + roomLines(r).join('\n') + '\n')
          return
        }
        if (action === 'lock' || action === 'unlock') {
          const page = args[0]
          if (page === undefined || !PAGE_ID.test(page)) bad(`aired room ${id} ${action} <page id>`, opts)
          const r = await withSpinner('Saving...', () => sourcesCall<Room>(url, 'PATCH', `${path}/items/${encodeURIComponent(page)}`, { room_only: action === 'lock' }, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json(r)
          process.stdout.write('\n' + roomLines(r).join('\n') + '\n')
          return
        }
        if (action === 'activity' || action === 'stats') {
          const days = Number(cmdOpts.days)
          if (![7, 30, 90].includes(days)) bad('--days must be 7, 30 or 90', opts)
          const a = await withSpinner('Fetching...', () => sourcesCall<Activity>(url, 'GET', `${path}/activity?days=${days}`, undefined, jwt, 'Activity'), opts)
          if (shouldOutputJson(opts)) return json(a)
          process.stdout.write('\n' + activityLines(a).join('\n') + '\n')
          return
        }
        if (action === 'delete' || action === 'rm-room') {
          await withSpinner('Deleting...', () => sourcesCall<{ ok: boolean }>(url, 'DELETE', path, undefined, jwt, 'Room'), opts)
          if (shouldOutputJson(opts)) return json({ ok: true, id })
          process.stdout.write(pc.green('Deleted.') + ' The link no longer works; the pages in it stay.\n')
          return
        }
        bad(`Unknown action '${action}'. Use add, rm, move, lock, unlock, set, activity or delete.`, opts)
      } catch (err) {
        fail(err, opts)
      }
    })
}
