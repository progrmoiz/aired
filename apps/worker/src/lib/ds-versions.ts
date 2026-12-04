import { getEntitlements, type EntitlementsEnv } from "./entitlements.ts";
import { ALWAYS_KEEP, MOST_VERSIONS, PRUNE_BATCH, VERSION_LIMITS } from "./version-limits.ts";
import { cleanMessage } from "./version-diff.ts";
import { parseComponents, parseTokens, type Component, type SystemTokens } from "./design-system.ts";
import { LOGO_EXT, type LogoRef, type LogoType } from "./brand-kit.ts";
import { ownerCol, ownerVal, planIdOf, type KitOwner } from "./kit-owner.ts";

/**
 * Design system history: D1 `design_system_versions` (migration 0052) and
 * snapshots and logo copies in R2 under ds-versions/<system id>/.
 *
 * Every change to a system is a numbered version. After a write succeeds,
 * the route calls recordSystemVersion: it reads the system's row as it is
 * now, takes a snapshot (name, slug, tokens, README, components, logo refs,
 * share, editing, extras), and in one D1 batch turns the old live row into a
 * kept version, adds the new live row, and stamps the system's last_change
 * ({by, at, via, note}). A write that changed nothing makes no version.
 *
 * Logos: the live logo files (brand/<id>/...) are deleted when a logo is
 * replaced, so a snapshot points at its own copy, ds-versions/<id>/logos/
 * <variant>-<hash>.<ext>, made once per distinct file. A restore copies the
 * bytes back through brand-store's saveLogo.
 *
 * extras: other features attach their own part of a snapshot by name
 * (recordSystemVersion's opts.extras, merged over the previous version's),
 * e.g. { files: { manifest: [...], keys: ["ds-files/<id>/<hash>"] } }. Keys
 * listed in an extras entry's `keys` array are R2 objects the version holds:
 * history never deletes them (they belong to that feature), and that
 * feature must not delete one while keysHeldByVersions still lists it. On
 * restore, the route hands each entry to the restorer registered for it in
 * extrasRestorers.
 *
 * Retention follows the owner's plan like page history (lib/version-limits.ts):
 * the count on every change (trimSystemVersions), the days and leftovers of
 * deleted systems and accounts in hourly housekeeping (pruneSystemVersions).
 *
 * Every read and write is scoped by the owner.
 */

export type Editing = "page" | "code";
export type LastChange = { by: string | null; at: number; via: string; note: string | null };

/** Longest change label, in characters. */
export const DS_MESSAGE_MAX = 60;
/** Longest caller-given `via`, in characters. */
export const DS_VIA_MAX = 40;
/** Snapshots longer than this (characters) go to R2 instead of the row. */
export const INLINE_MAX = 16 * 1024;

/** Every R2 object history owns for a system lives under this prefix. */
export const dsVersionsPrefix = (systemId: string): string => `ds-versions/${systemId}/`;

/** Who made a change, how and why. */
export type ChangeMeta = {
  byUserId: number | null;
  byName: string | null;
  via: string;
  message: string | null;
  /** For a restore: the version whose content this is. */
  restoredFrom?: number | null;
};

/** A system as one version holds it. tokens and components are the stored JSON text. */
export type Snapshot = {
  v: 1;
  name: string;
  slug: string;
  tokens: string;
  readme: string | null;
  components: string;
  logo: { light: LogoRef | null; dark: LogoRef | null };
  share: "private" | "link";
  editing: Editing;
  extras: Record<string, unknown>;
};

export type SystemVersion = {
  systemId: string;
  n: number;
  current: boolean;
  size: number;
  message: string | null;
  summary: string | null;
  byName: string | null;
  via: string | null;
  restoredFrom: number | null;
  createdAt: number;
  keepUntil: number | null;
};

type VersionRow = {
  system_id: string;
  owner_id: number | null;
  workspace_id: string | null;
  n: number;
  current: number;
  snapshot: string | null;
  object_key: string | null;
  size: number;
  hash: string;
  files: string | null;
  message: string | null;
  summary: string | null;
  by_name: string | null;
  via: string | null;
  restored_from: number | null;
  created_at: number;
  keep_until: number | null;
};

const LIST_COLS = "system_id, owner_id, workspace_id, n, current, NULL AS snapshot, object_key, size, hash, files, message, summary, by_name, via, restored_from, created_at, keep_until";
const FULL_COLS = "system_id, owner_id, workspace_id, n, current, snapshot, object_key, size, hash, files, message, summary, by_name, via, restored_from, created_at, keep_until";

type Env = { DB: D1Database; PAGES_BUCKET: R2Bucket };
type PlanEnv = Env & EntitlementsEnv;

function fromRow(r: VersionRow): SystemVersion {
  return {
    systemId: r.system_id,
    n: Number(r.n),
    current: Number(r.current) === 1,
    size: Number(r.size),
    message: cleanMessage(r.message),
    summary: r.summary,
    byName: r.by_name,
    via: r.via,
    restoredFrom: r.restored_from === null ? null : Number(r.restored_from),
    createdAt: Number(r.created_at),
    keepUntil: r.keep_until === null ? null : Number(r.keep_until),
  };
}

// --- Labels, via and who ------------------------------------------------------------------

/** A change label: cleaned, at most DS_MESSAGE_MAX characters. null when absent or empty. */
export function checkMessage(v: unknown): { ok: true; message: string | null } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, message: null };
  if (typeof v !== "string") return { ok: false, error: "message is a short label for this change, as text." };
  const m = cleanMessage(v);
  if (m !== null && [...m].length > DS_MESSAGE_MAX) return { ok: false, error: `message is at most ${DS_MESSAGE_MAX} characters.` };
  return { ok: true, message: m };
}

/** A caller-given via: cleaned, at most DS_VIA_MAX characters. null when absent or empty. */
export function checkVia(v: unknown): { ok: true; via: string | null } | { ok: false; error: string } {
  if (v === undefined || v === null) return { ok: true, via: null };
  if (typeof v !== "string") return { ok: false, error: "via says how the change was made, as text (like \"CI · GitHub Actions\")." };
  const m = cleanMessage(v);
  if (m !== null && [...m].length > DS_VIA_MAX) return { ok: false, error: `via is at most ${DS_VIA_MAX} characters.` };
  return { ok: true, via: m };
}

/** Whether a via names a pipeline: it starts with "CI". */
export const isPipeline = (via: string | null | undefined): boolean => typeof via === "string" && /^CI(\b|$)/.test(via);

/**
 * How a change was made, as history shows it: "dashboard" (a website
 * session), "CLI" (the aired CLI), "MCP" (an aired MCP server, or an OAuth
 * MCP caller), else "API". A caller's own via starting with "CI" is shown as
 * typed; any other is added after the base ("MCP · Claude Code").
 */
export function viaText(input: { authVia: string | null | undefined; userAgent: string | null | undefined; given: string | null }): string {
  const ua = input.userAgent ?? "";
  const base = ua.startsWith("aired-mcp") || input.authVia === "oauth" ? "MCP" : ua.startsWith("aired/") ? "CLI" : input.authVia === "cookie" ? "dashboard" : "API";
  if (input.given === null) return base;
  if (isPipeline(input.given)) return input.given;
  return `${base} · ${input.given}`;
}

/**
 * Who made a change and how, from the request: the account's display name or
 * email (or, for an API key, the key's label), the via and the label.
 */
export async function changeMeta(
  db: D1Database,
  input: {
    user: { id: number; login: string; email: string | null; name: string | null };
    authVia: string | null | undefined;
    apiKeyId: string | null | undefined;
    userAgent: string | null | undefined;
    message: string | null;
    via: string | null;
    restoredFrom?: number | null;
  },
): Promise<ChangeMeta> {
  let byName = input.user.name?.trim() || input.user.email || input.user.login || null;
  if (input.authVia === "key" && typeof input.apiKeyId === "string") {
    try {
      const k = await db.prepare("SELECT name FROM api_keys WHERE id = ? AND user_id = ?").bind(input.apiKeyId, input.user.id).first<{ name: string }>();
      if (k !== null && k.name.trim() !== "") byName = k.name.trim();
    } catch {
      // Keep the account's name.
    }
  }
  return {
    byUserId: input.user.id,
    byName: byName === null ? null : byName.slice(0, 120),
    via: viaText({ authVia: input.authVia, userAgent: input.userAgent, given: input.via }),
    message: input.message,
    ...(input.restoredFrom != null ? { restoredFrom: input.restoredFrom } : {}),
  };
}

/** The stamp stored on a system (brand_kits.last_change), or null. */
export function parseLastChange(json: string | null | undefined): LastChange | null {
  if (typeof json !== "string") return null;
  try {
    const v = JSON.parse(json) as Partial<LastChange>;
    if (typeof v.at !== "number" || typeof v.via !== "string") return null;
    return { by: typeof v.by === "string" ? v.by : null, at: v.at, via: v.via, note: typeof v.note === "string" ? v.note : null };
  } catch {
    return null;
  }
}

export const parseEditing = (v: unknown): Editing => (v === "code" ? "code" : "page");

/** The API's shape of a stamp. */
export const lastChangeOut = (l: LastChange | null) => (l === null ? null : { by: l.by, at: new Date(l.at).toISOString(), via: l.via, note: l.note, pipeline: isPipeline(l.via) });

/**
 * Whether "kept in code" refuses this write: null when it may go ahead.
 * Other features' write paths call it too, with the request's sync flag.
 */
export function codeModeRefusal(editing: Editing, sync: unknown): string | null {
  if (editing !== "code" || sync === true || sync === "true" || sync === "1") return null;
  return 'This design system is kept in code: change it in its repository, which syncs it here. To edit it here instead, set editing to "page" first (PATCH {"editing": "page"}), or send sync: true from a code-sync tool.';
}

// --- Snapshots ----------------------------------------------------------------------------

type KitRow = {
  id: string;
  owner_id: number;
  slug: string | null;
  name: string;
  tokens: string;
  readme: string | null;
  components: string | null;
  logo_light: string | null;
  logo_dark: string | null;
  share: string | null;
  editing: string | null;
};

function parseRef(json: string | null): LogoRef | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as Partial<LogoRef>;
    if (typeof v.key !== "string" || typeof v.type !== "string" || !(v.type in LOGO_EXT) || typeof v.hash !== "string" || !/^[a-f0-9]{4,64}$/.test(v.hash)) return null;
    return { key: v.key, type: v.type as LogoType, bytes: Number(v.bytes) || 0, hash: v.hash, width: typeof v.width === "number" ? v.width : null, height: typeof v.height === "number" ? v.height : null };
  } catch {
    return null;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A snapshot from its stored JSON, or null if it can't be read. */
export function parseSnapshot(text: string | null): Snapshot | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (!isObj(v) || v.v !== 1 || typeof v.tokens !== "string" || typeof v.name !== "string") return null;
    const logo = isObj(v.logo) ? v.logo : {};
    const ref = (x: unknown) => (isObj(x) ? parseRef(JSON.stringify(x)) : null);
    return {
      v: 1,
      name: v.name,
      slug: typeof v.slug === "string" ? v.slug : "brand",
      tokens: v.tokens,
      readme: typeof v.readme === "string" ? v.readme : null,
      components: typeof v.components === "string" ? v.components : "[]",
      logo: { light: ref(logo.light), dark: ref(logo.dark) },
      share: v.share === "link" ? "link" : "private",
      editing: parseEditing(v.editing),
      extras: isObj(v.extras) ? v.extras : {},
    };
  } catch {
    return null;
  }
}

export const snapshotTokens = (s: Snapshot): SystemTokens => parseTokens(s.tokens, s.name || undefined);
export const snapshotComponents = (s: Snapshot): Component[] => parseComponents(s.components);

/** The R2 keys an extras value holds: each entry's `keys` list. */
function extrasKeys(extras: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(extras)) {
    if (!isObj(v) || !Array.isArray(v.keys)) continue;
    for (const k of v.keys.slice(0, 2000)) if (typeof k === "string" && k.length > 0 && k.length < 512) out.push(k);
  }
  return out;
}

async function sha(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomKey(systemId: string): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return `${dsVersionsPrefix(systemId)}${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}.json`;
}

/** A logo's history copy: made once per distinct file. null when the live file is gone. */
async function keepLogo(env: Env, systemId: string, variant: "light" | "dark", ref: LogoRef | null): Promise<LogoRef | null> {
  if (ref === null) return null;
  const key = `${dsVersionsPrefix(systemId)}logos/${variant}-${ref.hash}.${LOGO_EXT[ref.type]}`;
  if (ref.key === key) return ref;
  if ((await env.PAGES_BUCKET.head(key)) !== null) return { ...ref, key };
  const obj = await env.PAGES_BUCKET.get(ref.key);
  if (obj === null) return null;
  await env.PAGES_BUCKET.put(key, new Uint8Array(await obj.arrayBuffer()), { httpMetadata: { contentType: ref.type } });
  return { ...ref, key };
}

async function currentRow(db: D1Database, systemId: string): Promise<VersionRow | null> {
  return db.prepare(`SELECT ${FULL_COLS} FROM design_system_versions WHERE system_id = ? AND current = 1`).bind(systemId).first<VersionRow>();
}

async function rowSnapshot(env: Env, r: VersionRow): Promise<Snapshot | null> {
  if (r.snapshot !== null) return parseSnapshot(r.snapshot);
  if (r.object_key === null) return null;
  const obj = await env.PAGES_BUCKET.get(r.object_key);
  return obj === null ? null : parseSnapshot(await obj.text());
}

/** Plan of the owner, for retention. */
async function planOf(env: PlanEnv, owner: KitOwner): Promise<"free" | "pro"> {
  try {
    return (await getEntitlements(env, planIdOf(owner))).paid ? "pro" : "free";
  } catch {
    return "free";
  }
}

/** Things another feature does to put its extras entry back on restore. */
export type ExtrasRestorer = (env: PlanEnv, owner: KitOwner, systemId: string, value: unknown) => Promise<void>;
/** Restorers by extras entry name; other features add theirs when their module loads. */
export const extrasRestorers = new Map<string, ExtrasRestorer>();

/**
 * Providers by extras entry name: a feature's part of a snapshot as the
 * system has it now (null: nothing). recordSystemVersion asks each one on
 * every change, so a version always lists what the system held then, even
 * when the change was to something else (tokens, a logo).
 */
export type ExtrasProvider = (db: D1Database, systemId: string) => Promise<unknown | null>;
export const extrasProviders = new Map<string, ExtrasProvider>();

/**
 * Bytes another feature keeps in R2 for a system, which versions may list
 * (extras `keys`). `live` says which of some keys a live row still points
 * at. Version pruning deletes a dropped version's keys that no other
 * version and no live row needs; the housekeeping sweep (sweepOrphanKeys)
 * finds keys under `root` that nothing lists at all.
 */
export type KeyOwner = {
  /** The R2 prefix every such key starts with, e.g. "ds/". */
  root: string;
  /** The system a key belongs to, or null when it isn't one of these. */
  systemOf: (key: string) => string | null;
  live: (db: D1Database, systemId: string, keys: readonly string[]) => Promise<Set<string>>;
};
export const keyOwners: KeyOwner[] = [];

export type RecordOpts = {
  /** This feature's part of the snapshot, by name; merged over the previous version's (null removes one). */
  extras?: Record<string, unknown>;
  /** Use `extras` as the whole extras, not merged (a restore). */
  replaceExtras?: boolean;
  now?: number;
};

/**
 * Record the system's state as a new version, after a write. Returns the
 * live version's number and whether a new one was made (false when nothing
 * changed since the last one); null when the system isn't the owner's.
 * `opts.extras` merges over the previous version's extras (null removes an
 * entry). Never throws for a lost race on the version number: it tries again.
 */
export async function recordSystemVersion(
  env: PlanEnv,
  owner: KitOwner,
  systemId: string,
  meta: ChangeMeta,
  opts: RecordOpts = {},
): Promise<{ n: number; created: boolean } | null> {
  const now = opts.now ?? Date.now();
  const col = ownerCol(owner);
  const val = ownerVal(owner);
  const row = await env.DB
    .prepare(`SELECT id, owner_id, slug, name, tokens, readme, components, logo_light, logo_dark, share, editing FROM brand_kits WHERE id = ? AND ${col} = ?`)
    .bind(systemId, val)
    .first<KitRow>();
  if (row === null) return null;
  const prevRow = await currentRow(env.DB, systemId);
  const prev = prevRow === null ? null : await rowSnapshot(env, prevRow);
  const extras: Record<string, unknown> = opts.replaceExtras === true ? {} : { ...(prev?.extras ?? {}) };
  for (const [k, v] of Object.entries(opts.extras ?? {})) {
    if (v === null || v === undefined) delete extras[k];
    else extras[k] = v;
  }
  // Each feature's part as the system holds it now (files, components …), unless the caller sent it.
  for (const [k, provide] of extrasProviders) {
    if (opts.extras !== undefined && k in opts.extras) continue;
    const v = await provide(env.DB, systemId);
    if (v === null || v === undefined) delete extras[k];
    else extras[k] = v;
  }
  const snap: Snapshot = {
    v: 1,
    name: row.name,
    slug: row.slug ?? "brand",
    tokens: row.tokens,
    readme: row.readme,
    components: row.components ?? "[]",
    logo: { light: await keepLogo(env, systemId, "light", parseRef(row.logo_light)), dark: await keepLogo(env, systemId, "dark", parseRef(row.logo_dark)) },
    share: row.share === "link" ? "link" : "private",
    editing: parseEditing(row.editing),
    extras,
  };
  const text = JSON.stringify(snap);
  const hash = await sha(text);
  if (prevRow !== null && prevRow.hash === hash) return { n: Number(prevRow.n), created: false };

  const summary = diffSnapshots(prev, snap).summary;
  const files = [snap.logo.light?.key, snap.logo.dark?.key, ...extrasKeys(extras)].filter((k): k is string => typeof k === "string");
  const big = text.length > INLINE_MAX;
  const objectKey = big ? randomKey(systemId) : null;
  if (objectKey !== null) await env.PAGES_BUCKET.put(objectKey, text, { httpMetadata: { contentType: "application/json; charset=utf-8" } });
  const plan = await planOf(env, owner);
  const days = VERSION_LIMITS[plan].days;
  const keepUntil = days === null ? null : now + days * 86_400_000;
  const stamp: LastChange = { by: meta.byName, at: now, via: meta.via, note: meta.message };
  const db = env.DB;
  let n: number | null = null;
  for (let attempt = 0; attempt < 3 && n === null; attempt++) {
    try {
      const [, inserted] = await db.batch([
        db.prepare(`UPDATE design_system_versions SET current = 0, keep_until = ? WHERE system_id = ? AND ${col} = ? AND current = 1`).bind(keepUntil, systemId, val),
        db
          .prepare(
            `INSERT INTO design_system_versions (system_id, owner_id, workspace_id, n, current, snapshot, object_key, size, hash, files, message, summary, by_user_id, by_name, via, restored_from, created_at)
             SELECT k.id, k.owner_id, k.workspace_id, (SELECT COALESCE(MAX(n), 0) + 1 FROM design_system_versions WHERE system_id = ?), 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             FROM brand_kits k WHERE k.id = ? AND k.${col} = ?
             RETURNING n`,
          )
          .bind(systemId, big ? null : text, objectKey, text.length, hash, JSON.stringify(files), meta.message, summary, meta.byUserId, meta.byName, meta.via, meta.restoredFrom ?? null, now, systemId, val),
        db.prepare(`UPDATE brand_kits SET last_change = ? WHERE id = ? AND ${col} = ?`).bind(JSON.stringify(stamp), systemId, val),
      ]);
      const got = (inserted?.results?.[0] as { n?: number } | undefined)?.n;
      if (got === undefined) {
        // The system went while this ran.
        if (objectKey !== null) await env.PAGES_BUCKET.delete(objectKey).catch(() => {});
        return null;
      }
      n = Number(got);
    } catch (err) {
      if (attempt < 2 && /UNIQUE|PRIMARY/i.test(String(err))) continue;
      if (objectKey !== null) await env.PAGES_BUCKET.delete(objectKey).catch(() => {});
      throw err;
    }
  }
  if (n === null) {
    if (objectKey !== null) await env.PAGES_BUCKET.delete(objectKey).catch(() => {});
    throw new Error("design system version kept colliding");
  }
  // The oldest past the plan's count go; housekeeping retries a failure.
  try {
    await trimSystemVersions(env, owner, systemId, VERSION_LIMITS[plan].versions);
  } catch (err) {
    console.error({ event: "ds_version_trim_failed", system: systemId, error: String(err) });
  }
  return { n, created: true };
}

/**
 * recordSystemVersion for routes: never fails the write that came before it.
 * A failure is logged and the answer goes on (the change itself is saved).
 */
export async function recordSafely(env: PlanEnv, owner: KitOwner, systemId: string, meta: ChangeMeta, opts: RecordOpts = {}): Promise<{ n: number; created: boolean } | null> {
  try {
    return await recordSystemVersion(env, owner, systemId, meta, opts);
  } catch (err) {
    console.error({ event: "ds_version_record_failed", system: systemId, error: String(err) });
    return null;
  }
}

// --- Reads --------------------------------------------------------------------------------

/** A system's versions, newest first. */
export async function listSystemVersions(db: D1Database, owner: KitOwner, systemId: string): Promise<SystemVersion[]> {
  const { results } = await db
    .prepare(`SELECT ${LIST_COLS} FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ? ORDER BY n DESC LIMIT 200`)
    .bind(systemId, ownerVal(owner))
    .all<VersionRow>();
  return results.map(fromRow);
}

/** One version and its snapshot, or null (not the owner's, gone, or its snapshot can't be read). */
export async function getSystemVersion(env: Env, owner: KitOwner, systemId: string, n: number): Promise<{ version: SystemVersion; snapshot: Snapshot } | null> {
  if (!Number.isSafeInteger(n) || n < 1) return null;
  const r = await env.DB.prepare(`SELECT ${FULL_COLS} FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ? AND n = ?`).bind(systemId, ownerVal(owner), n).first<VersionRow>();
  if (r === null) return null;
  const snapshot = await rowSnapshot(env, r);
  return snapshot === null ? null : { version: fromRow(r), snapshot };
}

/** The version kept just before n (the newest with a smaller number), or null. */
export async function previousSystemVersion(env: Env, owner: KitOwner, systemId: string, n: number): Promise<{ version: SystemVersion; snapshot: Snapshot } | null> {
  const r = await env.DB
    .prepare(`SELECT n FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ? AND n < ? ORDER BY n DESC LIMIT 1`)
    .bind(systemId, ownerVal(owner), n)
    .first<{ n: number }>();
  return r === null ? null : getSystemVersion(env, owner, systemId, Number(r.n));
}

/** The live version's number, or null before the first one. */
export async function currentVersionNumber(db: D1Database, owner: KitOwner, systemId: string): Promise<number | null> {
  const r = await db.prepare(`SELECT n FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ? AND current = 1`).bind(systemId, ownerVal(owner)).first<{ n: number }>();
  return r === null ? null : Number(r.n);
}

/** A logo copy's bytes, for a restore. */
export async function snapshotLogoBytes(env: Env, systemId: string, ref: LogoRef | null): Promise<Uint8Array | null> {
  if (ref === null || !ref.key.startsWith(dsVersionsPrefix(systemId))) return null;
  const obj = await env.PAGES_BUCKET.get(ref.key);
  return obj === null ? null : new Uint8Array(await obj.arrayBuffer());
}

/** Every R2 key the owner's versions of a system hold (logo copies and extras keys). */
export async function keysHeldByVersions(db: D1Database, owner: KitOwner, systemId: string): Promise<Set<string>> {
  const { results } = await db.prepare(`SELECT files FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).all<{ files: string | null }>();
  const out = new Set<string>();
  for (const r of results) for (const k of parseFiles(r.files)) out.add(k);
  return out;
}

function parseFiles(json: string | null): string[] {
  if (json === null) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

// --- Removing -----------------------------------------------------------------------------

type DropRow = { system_id: string; n: number; object_key: string | null; files: string | null };
const DROP_COLS = "system_id, n, object_key, files";

/**
 * Delete these versions: first the R2 objects only they held (under the
 * system's history prefix, and other features' keys that no remaining
 * version or live row needs: keyOwners), then the rows. Rows whose files
 * couldn't go stay, for the next try.
 */
async function dropRows(env: Env, rows: DropRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const bySystem = new Map<string, DropRow[]>();
  for (const r of rows) bySystem.set(r.system_id, [...(bySystem.get(r.system_id) ?? []), r]);
  for (const [systemId, list] of bySystem) {
    const prefix = dsVersionsPrefix(systemId);
    const dropped = new Set(list.map((r) => Number(r.n)));
    const { results } = await env.DB.prepare("SELECT n, files FROM design_system_versions WHERE system_id = ?").bind(systemId).all<{ n: number; files: string | null }>();
    const held = new Set<string>();
    for (const r of results) if (!dropped.has(Number(r.n))) for (const k of parseFiles(r.files)) held.add(k);
    const keys = new Set<string>();
    for (const r of list) {
      if (r.object_key !== null && r.object_key.startsWith(prefix)) keys.add(r.object_key);
      for (const k of parseFiles(r.files)) if (k.startsWith(prefix) && !held.has(k)) keys.add(k);
    }
    // Other features' keys only these versions listed: gone too, unless a live row still points at them.
    const extra = new Set<string>();
    for (const r of list) for (const k of parseFiles(r.files)) if (!k.startsWith(prefix) && !held.has(k)) extra.add(k);
    for (const owner of keyOwners) {
      const mine = [...extra].filter((k) => k.startsWith(owner.root) && owner.systemOf(k) === systemId);
      if (mine.length === 0) continue;
      const live = await owner.live(env.DB, systemId, mine);
      for (const k of mine) if (!live.has(k)) keys.add(k);
    }
    const all = [...keys];
    for (let i = 0; i < all.length; i += 1000) await env.PAGES_BUCKET.delete(all.slice(i, i + 1000));
    for (let i = 0; i < list.length; i += 50) {
      await env.DB.batch(list.slice(i, i + 50).map((r) => env.DB.prepare("DELETE FROM design_system_versions WHERE system_id = ? AND n = ?").bind(r.system_id, r.n)));
    }
  }
  return rows.length;
}

/** Keep only the newest `keep` earlier versions of a system (its plan's count, after every change). */
export async function trimSystemVersions(env: Env, owner: KitOwner, systemId: string, keep: number): Promise<number> {
  const { results } = await env.DB
    .prepare(`SELECT ${DROP_COLS} FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ? AND current = 0 ORDER BY n DESC LIMIT -1 OFFSET ?`)
    .bind(systemId, ownerVal(owner), keep)
    .all<DropRow>();
  return dropRows(env, results);
}

/** Everything under a prefix in R2 (a sweep after the rows' own keys went). */
async function sweepPrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const list = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
    if (list.objects.length > 0) await bucket.delete(list.objects.map((o) => o.key));
    cursor = list.truncated ? list.cursor : undefined;
    if (cursor === undefined) break;
  }
}

/** A deleted system's history: its R2 objects, then its rows. */
export async function deleteSystemVersions(env: Env, owner: KitOwner, systemId: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT ${DROP_COLS} FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).all<DropRow>();
  const prefix = dsVersionsPrefix(systemId);
  const keys = [...new Set(results.flatMap((r) => [r.object_key, ...parseFiles(r.files)]).filter((k): k is string => typeof k === "string" && k.startsWith(prefix)))];
  for (let i = 0; i < keys.length; i += 1000) await env.PAGES_BUCKET.delete(keys.slice(i, i + 1000));
  await sweepPrefix(env.PAGES_BUCKET, prefix);
  await env.DB.prepare(`DELETE FROM design_system_versions WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).run();
}

/** A deleted account's history, every system. */
export async function deleteOwnerVersions(env: Env, owner: KitOwner): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT DISTINCT system_id FROM design_system_versions WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)).all<{ system_id: string }>();
  for (const r of results) await deleteSystemVersions(env, owner, r.system_id);
}

/**
 * Hourly housekeeping (index.ts): versions of systems that are gone (or
 * changed owner), earlier versions past their plan's days (never the newest
 * ALWAYS_KEEP), and any system over the largest plan's count. At most
 * PRUNE_BATCH rows of each kind per run.
 */
export async function pruneSystemVersions(env: Env, now: number): Promise<{ gone: number; old: number; over: number }> {
  const db = env.DB;
  const goneRows = (
    await db
      .prepare(
        `SELECT v.system_id, v.n, v.object_key, v.files FROM design_system_versions v
         LEFT JOIN brand_kits k ON k.id = v.system_id AND k.owner_id IS v.owner_id AND k.workspace_id IS v.workspace_id
         WHERE k.id IS NULL LIMIT ?`,
      )
      .bind(PRUNE_BATCH)
      .all<DropRow>()
  ).results;
  const gone = await dropRows(env, goneRows);
  const ranked = (where: string) =>
    `SELECT ${DROP_COLS} FROM (
       SELECT ${DROP_COLS}, keep_until, ROW_NUMBER() OVER (PARTITION BY system_id ORDER BY n DESC) AS rn
       FROM design_system_versions WHERE current = 0 AND system_id IN (${where})
     )`;
  const old = await dropRows(
    env,
    (
      await db
        .prepare(
          `${ranked("SELECT system_id FROM design_system_versions WHERE keep_until IS NOT NULL AND keep_until <= ? AND current = 0")}
           WHERE keep_until IS NOT NULL AND keep_until <= ? AND rn > ? LIMIT ?`,
        )
        .bind(now, now, ALWAYS_KEEP, PRUNE_BATCH)
        .all<DropRow>()
    ).results,
  );
  const over = await dropRows(
    env,
    (
      await db
        .prepare(`${ranked("SELECT system_id FROM design_system_versions WHERE current = 0 GROUP BY system_id HAVING COUNT(*) > ?")} WHERE rn > ? LIMIT ?`)
        .bind(MOST_VERSIONS, MOST_VERSIONS, PRUNE_BATCH)
        .all<DropRow>()
    ).results,
  );
  return { gone, old, over };
}

/** How many R2 objects one sweep looks at, per feature. */
export const SWEEP_BATCH = 500;
/** Objects younger than this are never swept: an upload may still be writing its row. */
export const SWEEP_MIN_AGE_MS = 6 * 3_600_000;

/**
 * Hourly housekeeping (index.ts): delete R2 objects under each feature's
 * root (keyOwners) that no live row and no version lists, older than
 * SWEEP_MIN_AGE_MS. Bounded: SWEEP_BATCH objects per feature per run, going
 * on from where the last run stopped (the cursor kept in `kv`).
 */
export async function sweepOrphanKeys(env: Env & { PAGES_KV?: KVNamespace }, now: number): Promise<number> {
  let deleted = 0;
  for (const owner of keyOwners) {
    const cursorKey = `dssweep:${owner.root}`;
    const cursor = (await env.PAGES_KV?.get(cursorKey).catch(() => null)) ?? undefined;
    const list = await env.PAGES_BUCKET.list({ prefix: owner.root, limit: SWEEP_BATCH, ...(cursor ? { cursor } : {}) });
    const bySystem = new Map<string, string[]>();
    for (const o of list.objects) {
      if (now - o.uploaded.getTime() < SWEEP_MIN_AGE_MS) continue;
      const id = owner.systemOf(o.key);
      if (id !== null) bySystem.set(id, [...(bySystem.get(id) ?? []), o.key]);
    }
    const gone: string[] = [];
    for (const [systemId, keys] of bySystem) {
      const held = new Set<string>();
      const { results } = await env.DB.prepare("SELECT files FROM design_system_versions WHERE system_id = ?").bind(systemId).all<{ files: string | null }>();
      for (const r of results) for (const k of parseFiles(r.files)) held.add(k);
      const live = await owner.live(env.DB, systemId, keys.filter((k) => !held.has(k)));
      for (const k of keys) if (!held.has(k) && !live.has(k)) gone.push(k);
    }
    for (let i = 0; i < gone.length; i += 1000) await env.PAGES_BUCKET.delete(gone.slice(i, i + 1000));
    deleted += gone.length;
    const next = list.truncated ? (list as { cursor?: string }).cursor : undefined;
    if (env.PAGES_KV !== undefined) {
      if (next !== undefined) await env.PAGES_KV.put(cursorKey, next, { expirationTtl: 7 * 86_400 }).catch(() => {});
      else await env.PAGES_KV.delete(cursorKey).catch(() => {});
    }
  }
  return deleted;
}

// --- What changed -------------------------------------------------------------------------

export type VersionChange = {
  /** colors, type, spacing, radii, shadows, themes, roles, fonts, components, readme, logo, name, slug, footer, share, editing, or another token family. */
  area: string;
  name: string | null;
  change: "added" | "removed" | "changed";
  before: string | null;
  after: string | null;
};

export type VersionDiff = { summary: string; changes: VersionChange[] };

const NOUNS: Record<string, [string, string]> = {
  colors: ["colour", "colours"],
  type: ["type style", "type styles"],
  spacing: ["spacing value", "spacing values"],
  radii: ["corner radius", "corner radii"],
  shadows: ["shadow", "shadows"],
  themes: ["theme", "themes"],
  roles: ["colour role", "colour roles"],
  fonts: ["font", "fonts"],
  components: ["component", "components"],
  files: ["file", "files"],
  "live components": ["live component", "live components"],
};

const short = (s: string, max = 120): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** A token's value in a line: colours per theme, a type style's font and size, a scale's px. */
function tokenValue(area: string, item: Record<string, unknown>): string {
  if (area === "colors" && isObj(item.value)) return short(Object.entries(item.value).map(([t, v]) => `${t} ${String(v)}`).join(" / "));
  if (area === "type") return short(`${String(item.family)} ${String(item.size)}px / ${String(item.weight)}`);
  if ((area === "spacing" || area === "radii") && typeof item.value === "number") return `${item.value}px`;
  if (typeof item.value === "string" || typeof item.value === "number") return short(String(item.value));
  const { name: _n, ...rest } = item;
  return short(JSON.stringify(rest));
}

function namedDiff(area: string, before: unknown[], after: unknown[], key: "name" | "slug" = "name"): VersionChange[] {
  const a = new Map<string, Record<string, unknown>>();
  const b = new Map<string, Record<string, unknown>>();
  for (const x of before) if (isObj(x) && typeof x[key] === "string") a.set(x[key] as string, x);
  for (const x of after) if (isObj(x) && typeof x[key] === "string") b.set(x[key] as string, x);
  const out: VersionChange[] = [];
  for (const [name, x] of b) {
    const old = a.get(name);
    if (old === undefined) out.push({ area, name, change: "added", before: null, after: area === "components" ? null : tokenValue(area, x) });
    else if (JSON.stringify(old) !== JSON.stringify(x)) {
      const bv = area === "components" ? null : tokenValue(area, old);
      const av = area === "components" ? null : tokenValue(area, x);
      out.push({ area, name, change: "changed", before: bv, after: av === bv && area !== "components" ? `${av} (notes or group changed)` : av });
    }
  }
  for (const [name, x] of a) if (!b.has(name)) out.push({ area, name, change: "removed", before: area === "components" ? null : tokenValue(area, x), after: null });
  return out;
}

function tokensDiff(a: SystemTokens, b: SystemTokens): VersionChange[] {
  const out: VersionChange[] = [];
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(ra), ...Object.keys(rb)])].filter((k) => k !== "v" && k !== "name");
  for (const k of keys) {
    const x = ra[k];
    const y = rb[k];
    if (JSON.stringify(x) === JSON.stringify(y)) continue;
    if (Array.isArray(x) || Array.isArray(y)) {
      const xs = Array.isArray(x) ? x : [];
      const ys = Array.isArray(y) ? y : [];
      const named = [...xs, ...ys].every((i) => isObj(i) && typeof (i.name ?? i.id) === "string");
      if (named) {
        const norm = (l: unknown[]) => l.map((i) => (isObj(i) && typeof i.name !== "string" && typeof i.id === "string" ? { ...i, name: i.id } : i));
        out.push(...namedDiff(k, norm(xs), norm(ys)));
      } else out.push({ area: k, name: null, change: "changed", before: short(JSON.stringify(x ?? null)), after: short(JSON.stringify(y ?? null)) });
    } else if (isObj(x) || isObj(y)) {
      const xo = isObj(x) ? x : {};
      const yo = isObj(y) ? y : {};
      for (const sub of new Set([...Object.keys(xo), ...Object.keys(yo)])) {
        if (JSON.stringify(xo[sub]) === JSON.stringify(yo[sub])) continue;
        const bv = xo[sub] === undefined || xo[sub] === null ? null : short(String(xo[sub]));
        const av = yo[sub] === undefined || yo[sub] === null ? null : short(String(yo[sub]));
        out.push({ area: k, name: sub, change: bv === null ? "added" : av === null ? "removed" : "changed", before: bv, after: av });
      }
    } else {
      out.push({ area: k, name: null, change: x === undefined || x === null ? "added" : y === undefined || y === null ? "removed" : "changed", before: x === undefined || x === null ? null : short(String(x)), after: y === undefined || y === null ? null : short(String(y)) });
    }
  }
  return out;
}

const SINGLE: Record<string, string> = { footer: "Footer", radius: "Corner radius", density: "Density", bundle: "Components bundle", "asset groups": "Asset groups" };

/** The plain-words line for a list of changes: "3 colours changed, 1 added; README edited". */
export function summarize(changes: VersionChange[]): string {
  if (changes.length === 0) return "No changes";
  const parts: string[] = [];
  const order: string[] = [];
  for (const c of changes) if (!order.includes(c.area)) order.push(c.area);
  for (const area of order) {
    const list = changes.filter((c) => c.area === area);
    if (area === "name") { parts.push(`Renamed to ${list[0]!.after ?? ""}`); continue; }
    if (area === "slug") { parts.push(`Slug changed to ${list[0]!.after ?? ""}`); continue; }
    if (area === "readme") { const c = list[0]!.change; parts.push(c === "added" ? "README added" : c === "removed" ? "README removed" : "README edited"); continue; }
    if (area === "share") { parts.push(list[0]!.after === "link" ? "Shared by link" : "Made private"); continue; }
    if (area === "editing") { parts.push(list[0]!.after === "code" ? "Now kept in code" : "Now edited here"); continue; }
    if (area === "logo") {
      for (const c of list) parts.push(`${c.name === "dark" ? "Dark" : "Light"} logo ${c.change === "added" ? "added" : c.change === "removed" ? "removed" : "replaced"}`);
      continue;
    }
    const word = (c: VersionChange) => (c.change === "removed" ? "removed" : c.change === "added" ? "added" : "changed");
    if (SINGLE[area] !== undefined) { parts.push(`${SINGLE[area]} ${word(list[0]!)}`); continue; }
    // Another feature's part (extras) or an unnamed token family: its name and what happened.
    if (list.every((c) => c.name === null)) { parts.push(`${area[0]!.toUpperCase()}${area.slice(1)} ${word(list[0]!)}`); continue; }
    const [one, many] = NOUNS[area] ?? [area, area];
    const counts: Array<[number, string]> = [
      [list.filter((c) => c.change === "changed").length, "changed"],
      [list.filter((c) => c.change === "added").length, "added"],
      [list.filter((c) => c.change === "removed").length, "removed"],
    ];
    const bits = counts.filter(([n]) => n > 0).map(([n, word], i) => (i === 0 ? `${n} ${n === 1 ? one : many} ${word}` : `${n} ${word}`));
    parts.push(bits.join(", "));
  }
  return parts.join("; ");
}

/**
 * The files and live components parts, item by item: files by path (with
 * their size), live components by name, plus "bundle" when bundle.js,
 * bundle.css or index.d.ts changed. Null for any other part.
 */
function extrasDiff(k: string, x: unknown, y: unknown): VersionChange[] | null {
  const list = (v: unknown, field: string): unknown[] => (isObj(v) && Array.isArray(v[field]) ? (v[field] as unknown[]) : []);
  if (k === "files") {
    const norm = (v: unknown) => list(v, "manifest").map((m) => (isObj(m) ? { name: String(m.path), value: `${Math.ceil(Number(m.size) / 1024)} KB`, key: m.key, meta: m.meta, group: m.group } : m));
    const out = namedDiff("files", norm(x), norm(y));
    const g = (v: unknown) => JSON.stringify(list(v, "groups"));
    if (g(x) !== g(y)) out.push({ area: "asset groups", name: null, change: "changed", before: null, after: null });
    return out.length > 0 ? out : null;
  }
  if (k === "components") {
    const norm = (v: unknown) => list(v, "items").map((c) => (isObj(c) ? { name: String(c.name), value: String(c.group ?? ""), rest: c } : c));
    const out = namedDiff("live components", norm(x), norm(y));
    const bundle = (v: unknown) => JSON.stringify(isObj(v) ? (v.bundle ?? null) : null);
    if (bundle(x) !== bundle(y)) out.push({ area: "bundle", name: null, change: bundle(x) === "null" ? "added" : bundle(y) === "null" ? "removed" : "changed", before: null, after: null });
    return out.length > 0 ? out : null;
  }
  return null;
}

/** What changed from `a` to `b`, in plain words and as a list. With no `a` (the first version): "First version". */
export function diffSnapshots(a: Snapshot | null, b: Snapshot): VersionDiff {
  if (a === null) return { summary: "First version", changes: [] };
  const changes: VersionChange[] = [];
  if (a.name !== b.name) changes.push({ area: "name", name: null, change: "changed", before: short(a.name), after: short(b.name) });
  if (a.slug !== b.slug) changes.push({ area: "slug", name: null, change: "changed", before: a.slug, after: b.slug });
  changes.push(...tokensDiff(snapshotTokens(a), snapshotTokens(b)).filter((c) => !(c.area === "name")));
  if ((a.readme ?? "") !== (b.readme ?? "")) {
    const before = (a.readme ?? "").trim() === "" ? null : `${(a.readme ?? "").split("\n").length} lines`;
    const after = (b.readme ?? "").trim() === "" ? null : `${(b.readme ?? "").split("\n").length} lines`;
    changes.push({ area: "readme", name: null, change: before === null ? "added" : after === null ? "removed" : "changed", before, after });
  }
  changes.push(...namedDiff("components", snapshotComponents(a), snapshotComponents(b), "slug").map((c) => ({ ...c, name: c.name })));
  for (const variant of ["light", "dark"] as const) {
    const x = a.logo[variant];
    const y = b.logo[variant];
    if ((x?.hash ?? null) === (y?.hash ?? null)) continue;
    changes.push({ area: "logo", name: variant, change: x === null ? "added" : y === null ? "removed" : "changed", before: x === null ? null : `${x.type.slice(6)} · ${Math.ceil(x.bytes / 1024)} KB`, after: y === null ? null : `${y.type.slice(6)} · ${Math.ceil(y.bytes / 1024)} KB` });
  }
  if (a.share !== b.share) changes.push({ area: "share", name: null, change: "changed", before: a.share, after: b.share });
  if (a.editing !== b.editing) changes.push({ area: "editing", name: null, change: "changed", before: a.editing, after: b.editing });
  for (const k of new Set([...Object.keys(a.extras), ...Object.keys(b.extras)])) {
    if (JSON.stringify(a.extras[k] ?? null) === JSON.stringify(b.extras[k] ?? null)) continue;
    const named = extrasDiff(k, a.extras[k], b.extras[k]);
    if (named !== null) { changes.push(...named); continue; }
    changes.push({ area: k, name: null, change: a.extras[k] === undefined ? "added" : b.extras[k] === undefined ? "removed" : "changed", before: null, after: null });
  }
  return { summary: summarize(changes), changes: changes.slice(0, 500) };
}

// --- API shapes ---------------------------------------------------------------------------

/** A version in an API answer (routes/ds-versions.ts), snake_case. */
export function systemVersionOut(v: SystemVersion): Record<string, unknown> {
  return {
    n: v.n,
    current: v.current,
    created_at: new Date(v.createdAt).toISOString(),
    by: v.byName,
    via: v.via,
    pipeline: isPipeline(v.via),
    message: v.message,
    summary: v.summary,
    restored_from: v.restoredFrom,
    kept_until: v.current || v.keepUntil === null ? null : new Date(v.keepUntil).toISOString(),
    size: v.size,
  };
}

/** A snapshot in an API answer: everything but the R2 keys. */
export function snapshotOut(s: Snapshot): Record<string, unknown> {
  const logo = (r: LogoRef | null) => (r === null ? null : { type: r.type, bytes: r.bytes, hash: r.hash, width: r.width, height: r.height });
  const t = snapshotTokens(s);
  return {
    name: s.name,
    slug: s.slug,
    tokens: { themes: t.themes, colors: t.colors, roles: t.roles, type: t.type, families: t.families, font_files: t.fontFiles, spacing: t.spacing, radii: t.radii, shadows: t.shadows, extras: t.extras, notes: t.notes, fonts: t.fonts, footer: t.footer, radius: t.radius, density: t.density },
    readme: s.readme,
    components: snapshotComponents(s).map((c) => ({ name: c.name, slug: c.slug, group: c.group, html: c.html, css: c.css, usage: c.usage, height: c.height })),
    logo: { light: logo(s.logo.light), dark: logo(s.logo.dark) },
    share: s.share,
    editing: s.editing,
    extras: Object.keys(s.extras),
  };
}
