/**
 * The access rules of a page's database (aired.db), checked on the server
 * only. The owner sets them per path, at publish time (`db_rules`) or later
 * (PUT /api/pages/:id/db/rules, set_db_rules, `aired data rules`). A page
 * with no rules has no database; a collection no rule names is closed.
 *
 * A rule: { "read": <who>, "write": <who>, "private"?: true }, who one of
 *   owner   only the page's owner, from their account (dashboard, API, MCP,
 *           CLI). Never the page itself, even when the owner opens it: a
 *           page script can't act as the owner.
 *   viewer  anyone who can open the page.
 *   self    read: only the rows the viewer wrote. write: anyone can add
 *           rows, and only a row's author can change or delete it.
 *   none    nobody on the page. A write: none collection is frozen for
 *           the owner's account too (it can still be cleared).
 * The owner's account always reads every row, except rows of a rule with
 * "private": true (only with read: self), whose contents only their
 * author sees; the owner gets counts.
 *
 * Paths (rule keys):
 *   tasks           the collection "tasks"
 *   votes/{viewer}  the collection "votes", one row per viewer: the row's
 *                   id is the viewer's id, so a vote can be changed but
 *                   not cast twice. write must be self, owner or none.
 *   me/checklist    a per-viewer collection: every viewer has their own
 *                   rows, which only they (and the owner, unless private)
 *                   read. read is always self; write self or none.
 *   me/*            every me/ collection not named on its own.
 * Collection names: a letter, then letters, digits, _ or -, up to 64.
 *
 * No imports, so tests load it directly.
 */

export type Who = "owner" | "viewer" | "self" | "none";
export type Rule = { read: Who; write: Who; private: boolean };
export type Rules = Record<string, Rule>;

const WHO = new Set<Who>(["owner", "viewer", "self", "none"]);
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** A document id: letters, digits and _ . : - up to 64 (viewer ids fit). */
export const DOC_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A collection as the page names it: "tasks" or "me/tasks". */
export function validCollection(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 67) return false;
  const parts = path.split("/");
  if (parts.length === 1) return NAME.test(parts[0]!) && parts[0] !== "me";
  return parts.length === 2 && parts[0] === "me" && NAME.test(parts[1]!);
}

export const isMine = (collection: string): boolean => collection.startsWith("me/");

/** What a rule key names: its collection (or me/* for all), and whether rows are one per viewer. */
function parseKey(key: string): { collection: string; perViewer: boolean } | null {
  if (key === "me/*") return { collection: "me/*", perViewer: false };
  if (key.endsWith("/{viewer}")) {
    const name = key.slice(0, -"/{viewer}".length);
    return NAME.test(name) && name !== "me" ? { collection: name, perViewer: true } : null;
  }
  return validCollection(key) ? { collection: key, perViewer: false } : null;
}

export type ParsedRules = { ok: true; rules: Rules } | { ok: false; error: string };

/**
 * A rules object as sent, checked and normalized; `max` is the plan's cap
 * on paths. `{}` (or null) is valid: no database.
 */
export function parseRules(v: unknown, max: number): ParsedRules {
  if (v === null || v === undefined) return { ok: true, rules: {} };
  if (typeof v !== "object" || Array.isArray(v)) {
    return { ok: false, error: 'rules must be an object like { "tasks": { "read": "viewer", "write": "viewer" } }' };
  }
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > max) return { ok: false, error: `A page's rules can name at most ${max} paths on this plan.` };
  const rules: Rules = {};
  const seen = new Map<string, string>();
  for (const [key, raw] of entries) {
    const parsed = parseKey(key);
    if (parsed === null) {
      return { ok: false, error: `"${key.slice(0, 80)}" isn't a path. Use a name ("tasks"), a name/{viewer} ("votes/{viewer}"), me/name or me/*. Names start with a letter: letters, digits, _ or -.` };
    }
    const other = seen.get(parsed.collection);
    if (other !== undefined) return { ok: false, error: `"${key}" and "${other}" name the same collection. Keep one.` };
    seen.set(parsed.collection, key);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: `The rule for "${key}" must be an object with read and write.` };
    const r = raw as Record<string, unknown>;
    const extra = Object.keys(r).filter((k) => k !== "read" && k !== "write" && k !== "private");
    if (extra.length > 0) return { ok: false, error: `Unknown field in the rule for "${key}": ${extra.join(", ")}. Use read, write and private.` };
    const mine = parsed.collection.startsWith("me/");
    const read = r.read ?? (mine ? "self" : undefined);
    const write = r.write;
    if (!WHO.has(read as Who) || !WHO.has(write as Who)) {
      return { ok: false, error: `The rule for "${key}" needs read and write, each "owner", "viewer", "self" or "none".` };
    }
    if (r.private !== undefined && typeof r.private !== "boolean") return { ok: false, error: `private in the rule for "${key}" must be true or false.` };
    const priv = r.private === true;
    if (mine && read !== "self") return { ok: false, error: `Rows under me/ are only ever read by the viewer who wrote them: "${key}" needs read "self".` };
    if (mine && write !== "self" && write !== "none") return { ok: false, error: `"${key}" is per viewer: write must be "self" or "none".` };
    if (parsed.perViewer && write === "viewer") return { ok: false, error: `"${key}" gives each viewer one row: write must be "self", "owner" or "none".` };
    if (priv && read !== "self") return { ok: false, error: `private needs read "self" (in "${key}").` };
    rules[key] = { read: read as Who, write: write as Who, private: priv };
  }
  return { ok: true, rules };
}

/** The rules as the API shows them: private only when true. */
export function rulesOut(rules: Rules): Record<string, { read: Who; write: Who; private?: true }> {
  const out: Record<string, { read: Who; write: Who; private?: true }> = {};
  for (const [k, r] of Object.entries(rules)) out[k] = r.private ? { read: r.read, write: r.write, private: true } : { read: r.read, write: r.write };
  return out;
}

/** Stored rules (JSON from page_db.rules) back as Rules; bad JSON is no rules. */
export function rulesFromJson(json: string | null | undefined): Rules {
  if (!json) return {};
  try {
    const parsed = parseRules(JSON.parse(json), Number.MAX_SAFE_INTEGER);
    return parsed.ok ? parsed.rules : {};
  } catch {
    return {};
  }
}

export type Resolved = {
  /** The rule key that matched. */
  key: string;
  rule: Rule;
  /** Rows are one per viewer: a row's id is its author's viewer id. */
  perViewer: boolean;
  /** A me/ collection: every viewer only ever sees their own rows. */
  mine: boolean;
};

/** The rule a collection falls under, or null when none names it (closed). */
export function ruleFor(rules: Rules, collection: string): Resolved | null {
  if (!validCollection(collection)) return null;
  const mine = isMine(collection);
  if (rules[collection]) return { key: collection, rule: rules[collection]!, perViewer: false, mine };
  if (!mine && rules[`${collection}/{viewer}`]) return { key: `${collection}/{viewer}`, rule: rules[`${collection}/{viewer}`]!, perViewer: true, mine: false };
  if (mine && rules["me/*"]) return { key: "me/*", rule: rules["me/*"]!, perViewer: false, mine: true };
  return null;
}

/** Who is asking: a viewer on the page (by their per-page id), or the owner from their account. */
export type Actor = { kind: "viewer"; sub: string } | { kind: "owner" };

/**
 * Which rows a read may see: all of them, only the actor's own, or none.
 * "counts" is the owner on a private rule: how many, not what.
 */
export function readScope(r: Resolved, actor: Actor): "all" | "own" | "none" | "counts" {
  if (actor.kind === "owner") return r.rule.private ? "counts" : "all";
  if (r.mine) return r.rule.read === "self" ? "own" : "none";
  switch (r.rule.read) {
    case "viewer":
      return "all";
    case "self":
      return "own";
    default:
      return "none";
  }
}

export type WriteCheck = { ok: true } | { ok: false; code: "forbidden" | "not_yours" | "wrong_id"; error: string };

const FORBIDDEN: WriteCheck = { ok: false, code: "forbidden", error: "This page's rules don't let you write here." };

/**
 * Whether the actor may write one row. `existingAuthor` is the row's author
 * when it exists (an update, replace or delete), else null (a new row).
 */
export function canWrite(r: Resolved, actor: Actor, docId: string, existingAuthor: string | null): WriteCheck {
  if (actor.kind === "owner") return r.rule.write === "none" ? { ok: false, code: "forbidden", error: "This collection is frozen (write: none). Change its rule to write to it." } : { ok: true };
  const w = r.rule.write;
  if (w === "owner" || w === "none") return FORBIDDEN;
  if (r.perViewer && docId !== actor.sub) return { ok: false, code: "wrong_id", error: "Each viewer has one row here, under their own id (aired.viewer.id)." };
  if (r.mine) return existingAuthor === null || existingAuthor === actor.sub ? { ok: true } : { ok: false, code: "not_yours", error: "That row isn't yours." };
  if (w === "viewer") return { ok: true };
  // self: anyone adds; only the author changes or deletes.
  return existingAuthor === null || existingAuthor === actor.sub ? { ok: true } : { ok: false, code: "not_yours", error: "Only the viewer who wrote that row can change it." };
}

/**
 * Who should get a pushed change to a row in this collection: every open
 * tab that watches it, only the author's tabs, or nobody.
 */
export function pushAudience(r: Resolved): "all" | "author" | "nobody" {
  if (r.mine) return r.rule.read === "self" ? "author" : "nobody";
  if (r.rule.read === "viewer") return "all";
  if (r.rule.read === "self") return "author";
  return "nobody";
}
