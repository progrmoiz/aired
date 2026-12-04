/**
 * Who may open or change a design system besides its owner: the people it's
 * shared with by email (D1 design_system_people, migration 0053) and, for a
 * team's system, the team's members. The rules are one pure function
 * (levelFor) so every route and test asks the same question; the D1 reads
 * are below it. Only type imports, so tests run the real SQL over node:sqlite.
 *
 * Levels:
 *   admin  everything: change, share, set the default, delete. The owner of
 *          a personal system; a team's Owners and Admins on the team's systems.
 *   edit   change tokens, README, components and logos, and resolve comments.
 *          A team's Members; people invited as editors.
 *   view   open the brand book and comment. A team's Viewers; people invited
 *          as viewers.
 *
 * Invited people count only while the system is shared with people or by
 * link (brand_kits.share 'people' or 'link'); a private system keeps its list
 * but lets nobody in through it. They're matched on the verified email of
 * their aired account (signed in, any credential but a team API key), by
 * exact address or by "@domain". Every request reads the list, so removing
 * someone ends their access at once.
 */

import type { KitOwner, Share } from "./brand-store.ts";
import type { MemberRole } from "./workspace-roles.ts";

export type PersonRole = "viewer" | "editor";
export type SystemLevel = "admin" | "edit" | "view";
export type Person = { email: string; role: PersonRole; invitedBy: number; createdAt: number };

/** People (and @domains) one system can be shared with. */
export const PEOPLE_PER_SYSTEM = 50;
/** Entries one request can add. */
export const PEOPLE_PER_REQUEST = 20;

const RANK: Record<SystemLevel, number> = { view: 1, edit: 2, admin: 3 };
export const levelAtLeast = (level: SystemLevel | null, need: SystemLevel): boolean => level !== null && RANK[level] >= RANK[need];

export function parsePersonRole(v: unknown): PersonRole | null {
  return v === "viewer" || v === "editor" ? v : null;
}

/**
 * A caller's level on a system, or null for none.
 *
 * - A team API key (keyWorkspace > 0) reaches only its own team's systems,
 *   by the key person's live role there; never a personal system, never
 *   through an invite.
 * - A personal API key (keyWorkspace 0) never acts as a team member; an
 *   invite to the person still counts.
 * - A personal system's owner has admin.
 * - On a team's system, the member's role decides; someone who isn't a
 *   member (or a Viewer) may still have more through an invite.
 * - An invite counts only while the system is shared (people or link).
 */
export function levelFor(input: {
  system: { owner: KitOwner; share: Share };
  userId: number;
  /** undefined: a session or OAuth; 0: a personal API key; n: a key scoped to team n. */
  keyWorkspace?: number;
  /** The caller's active role in the system's team (null for a personal system or a non-member). */
  teamRole: MemberRole | null;
  /** The best role an invite gives the caller's verified email, or null. */
  invited: PersonRole | null;
}): SystemLevel | null {
  const { system, userId, keyWorkspace, teamRole, invited } = input;
  const o = system.owner;
  if (keyWorkspace !== undefined && keyWorkspace > 0) {
    if (o.kind !== "workspace" || o.id !== keyWorkspace) return null;
    return teamLevel(teamRole);
  }
  let level: SystemLevel | null = null;
  if (o.kind === "user" && o.id === userId) return "admin";
  // A personal key never acts as a team member (as with pages); an invite to the person still counts.
  if (o.kind === "workspace" && keyWorkspace !== 0) level = teamLevel(teamRole);
  if (system.share === "people" || system.share === "link") {
    const viaInvite: SystemLevel | null = invited === "editor" ? "edit" : invited === "viewer" ? "view" : null;
    if (viaInvite !== null && (level === null || RANK[viaInvite] > RANK[level])) level = viaInvite;
  }
  return level;
}

function teamLevel(role: MemberRole | null): SystemLevel | null {
  if (role === "owner" || role === "admin") return "admin";
  if (role === "member") return "edit";
  if (role === "viewer") return "view";
  return null;
}

/** The domain entry an email falls under ("@client.com"), or null. */
function domainOf(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(at) : null;
}

// --- D1 ----------------------------------------------------------------------

type PersonRow = { email: string; role: string; invited_by: number; created_at: number };

/** Everyone a system is shared with, emails first then domains, alphabetically. */
export async function listPeople(db: D1Database, systemId: string): Promise<Person[]> {
  const { results } = await db
    .prepare("SELECT email, role, invited_by, created_at FROM design_system_people WHERE system_id = ? ORDER BY substr(email, 1, 1) = '@', email")
    .bind(systemId)
    .all<PersonRow>();
  return results.map((r) => ({ email: r.email, role: r.role === "editor" ? "editor" : "viewer", invitedBy: r.invited_by, createdAt: r.created_at }));
}

/**
 * Share with these entries (lowercase emails and "@domains", already
 * checked). An entry already there gets the new role. New entries go in
 * only while the system has fewer than `max`: the count is in the insert,
 * so two requests at once can't pass it. Returns which entries are new, and
 * which didn't fit.
 */
export async function addPeople(
  db: D1Database,
  systemId: string,
  entries: ReadonlyArray<{ email: string; role: PersonRole }>,
  invitedBy: number,
  now: number,
  max = PEOPLE_PER_SYSTEM,
): Promise<{ added: string[]; changed: string[]; full: string[] }> {
  const added: string[] = [];
  const changed: string[] = [];
  const full: string[] = [];
  for (const e of entries) {
    const upd = await db.prepare("UPDATE design_system_people SET role = ? WHERE system_id = ? AND email = ?").bind(e.role, systemId, e.email).run();
    if ((upd.meta?.changes ?? 0) > 0) { changed.push(e.email); continue; }
    const ins = await db
      .prepare(
        `INSERT INTO design_system_people (system_id, email, role, invited_by, created_at)
         SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM design_system_people WHERE system_id = ?) < ?
         ON CONFLICT (system_id, email) DO NOTHING`,
      )
      .bind(systemId, e.email, e.role, invitedBy, now, systemId, max)
      .run();
    if ((ins.meta?.changes ?? 0) > 0) added.push(e.email);
    else full.push(e.email);
  }
  return { added, changed, full };
}

/** Change one person's role. False when they aren't on the list. */
export async function setPersonRole(db: D1Database, systemId: string, email: string, role: PersonRole): Promise<boolean> {
  const r = await db.prepare("UPDATE design_system_people SET role = ? WHERE system_id = ? AND email = ?").bind(role, systemId, email).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** Take someone off the list: their access ends with this write. False when they weren't on it. */
export async function removePerson(db: D1Database, systemId: string, email: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM design_system_people WHERE system_id = ? AND email = ?").bind(systemId, email).run();
  return (r.meta?.changes ?? 0) > 0;
}

/** How many entries a system's list has. */
export async function peopleCount(db: D1Database, systemId: string): Promise<number> {
  const r = await db.prepare("SELECT count(*) AS n FROM design_system_people WHERE system_id = ?").bind(systemId).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

/** The best role an invite gives this verified email on this system (exact address or its @domain), or null. */
export async function invitedRole(db: D1Database, systemId: string, email: string | null): Promise<PersonRole | null> {
  if (email === null) return null;
  const e = email.trim().toLowerCase();
  const d = domainOf(e);
  if (d === null) return null;
  const { results } = await db.prepare("SELECT role FROM design_system_people WHERE system_id = ? AND email IN (?, ?)").bind(systemId, e, d).all<{ role: string }>();
  if (results.some((r) => r.role === "editor")) return "editor";
  return results.length > 0 ? "viewer" : null;
}

/**
 * Systems shared with this verified email (by address or @domain) whose
 * sharing is on (people or link), with the best role each gives. The
 * caller's own systems aren't filtered here; the route leaves them out.
 */
export async function systemsSharedWith(db: D1Database, email: string | null): Promise<Array<{ systemId: string; role: PersonRole }>> {
  if (email === null) return [];
  const e = email.trim().toLowerCase();
  const d = domainOf(e);
  if (d === null) return [];
  const { results } = await db
    .prepare(
      `SELECT p.system_id AS system_id, max(CASE WHEN p.role = 'editor' THEN 1 ELSE 0 END) AS editor
       FROM design_system_people p JOIN brand_kits k ON k.id = p.system_id
       WHERE p.email IN (?, ?) AND k.share IN ('people', 'link')
       GROUP BY p.system_id LIMIT 100`,
    )
    .bind(e, d)
    .all<{ system_id: string; editor: number }>();
  return results.map((r) => ({ systemId: r.system_id, role: r.editor === 1 ? "editor" : "viewer" }));
}

// --- Book views (design_system_views) ------------------------------------------

/** Count one brand book view for today (UTC). */
export async function countBookView(db: D1Database, systemId: string, nowMs: number): Promise<void> {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  await db
    .prepare("INSERT INTO design_system_views (system_id, day, count) VALUES (?, ?, 1) ON CONFLICT (system_id, day) DO UPDATE SET count = count + 1")
    .bind(systemId, day)
    .run();
}

/** Brand book views in the last `days` days, today included. */
export async function bookViews(db: D1Database, systemId: string, nowMs: number, days = 30): Promise<number> {
  const since = new Date(nowMs - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const r = await db.prepare("SELECT coalesce(sum(count), 0) AS n FROM design_system_views WHERE system_id = ? AND day >= ?").bind(systemId, since).first<{ n: number }>();
  return Number(r?.n ?? 0);
}

/** Housekeeping: view rows older than 90 days. */
export async function pruneDesignSystemViews(db: D1Database, nowMs: number): Promise<number> {
  const before = new Date(nowMs - 90 * 86_400_000).toISOString().slice(0, 10);
  const r = await db.prepare("DELETE FROM design_system_views WHERE day < ?").bind(before).run();
  return r.meta?.changes ?? 0;
}
