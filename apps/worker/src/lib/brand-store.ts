import {
  LOGO_EXT,
  logoDataUri,
  logoFor,
  shortHash,
  type BrandKit,
  type LogoRef,
  type LogoType,
  type LogoVariant,
  type RenderBrand,
} from "./brand-kit.ts";
import {
  parseComponents,
  parseTokens,
  pickTheme,
  settingsFor,
  systemFonts,
  typeCss,
  type Component,
  type SystemTokens,
} from "./design-system.ts";
// History, the lastChange stamp and "kept in code" (lib/ds-versions.ts).
import { deleteOwnerVersions, deleteSystemVersions, parseEditing, parseLastChange, type Editing, type LastChange } from "./ds-versions.ts";
import { deleteOwnerFiles, deleteSystemFiles } from "./ds-files.ts";
import { deleteLive, deleteOwnerLive } from "./design-components-store.ts";

/**
 * Design systems in storage: rows in D1 `brand_kits` (migrations 0032 and
 * 0034), the owner's default choice in `design_system_prefs`, and logo
 * files in R2 under `brand/<system id>/`. Every read and write is scoped by
 * the owner, so one account can never read or change another's system;
 * the only unscoped reads are the public ones by an unguessable id or share
 * token (a logo, a shared brand book).
 *
 * The owner is an account (owner_id) or a team workspace (workspace_id,
 * migration 0032's column, holding the workspace's numeric id as text).
 * `KitOwner` says which; every scoped query goes through ownerCol/ownerVal,
 * so a team's systems and a person's never mix. Who in a team may read or
 * change them is lib/design-people.ts (systemLevel).
 *
 * Defaults: at most one system per owner is the default (a partial unique
 * index). An owner is in one of three states: a default is set; none is set
 * (agents ask which to use when there are several); or the owner chose "no
 * default" (design_system_prefs.no_default), and nothing is applied unless
 * a publish names a system.
 */

export type KitOwner = { kind: "user"; id: number } | { kind: "workspace"; id: number };
/**
 * private: the owner (a team's members); people: also those invited by
 * email (lib/design-people.ts); link: also anyone with the share link.
 */
export type Share = "private" | "people" | "link";

/** The column that holds this owner, and the value it holds (workspace ids are stored as text). */
export const ownerCol = (o: KitOwner): "owner_id" | "workspace_id" => (o.kind === "user" ? "owner_id" : "workspace_id");
export const ownerVal = (o: KitOwner): number | string => (o.kind === "user" ? o.id : String(o.id));
/** The owner a stored row belongs to. */
function ownerOfRow(r: { owner_id: number | null; workspace_id: string | null }): KitOwner {
  if (r.owner_id !== null) return { kind: "user", id: r.owner_id };
  return { kind: "workspace", id: Number(r.workspace_id) };
}
export const sameOwner = (a: KitOwner, b: KitOwner): boolean => a.kind === b.kind && a.id === b.id;

/** A design system as the routes see it. */
export type DesignSystem = {
  id: string;
  /** Who it belongs to: a person or a team workspace. */
  owner: KitOwner;
  slug: string;
  isDefault: boolean;
  tokens: SystemTokens;
  readme: string | null;
  components: Component[];
  logo: { light: LogoRef | null; dark: LogoRef | null };
  share: Share;
  shareToken: string | null;
  /** Anyone with the share link may comment on the book (lib/design-comments.ts). */
  linkComments: boolean;
  source: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  /** Who changed it last, how and why (set by lib/ds-versions.ts recordSystemVersion). */
  lastChange: LastChange | null;
  /** "page": edited here; "code": kept in a repository, read-only here (lib/ds-versions.ts). */
  editing: Editing;
};

type Row = {
  id: string;
  owner_id: number | null;
  workspace_id: string | null;
  link_comments: number | null;
  slug: string | null;
  name: string;
  is_default: number;
  tokens: string;
  readme: string | null;
  components: string | null;
  logo_light: string | null;
  logo_dark: string | null;
  share: string | null;
  share_token: string | null;
  source: string | null;
  created_at: number;
  updated_at: number;
  last_change: string | null;
  editing: string | null;
};

type Env = { DB: D1Database; PAGES_BUCKET: R2Bucket };

const COLS = "id, owner_id, workspace_id, link_comments, slug, name, is_default, tokens, readme, components, logo_light, logo_dark, share, share_token, source, created_at, updated_at, last_change, editing";

function parseLogo(json: string | null): LogoRef | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as Partial<LogoRef>;
    if (typeof v.key !== "string" || !v.key.startsWith("brand/") || typeof v.type !== "string" || !(v.type in LOGO_EXT) || typeof v.hash !== "string") return null;
    return { key: v.key, type: v.type as LogoType, bytes: Number(v.bytes) || 0, hash: v.hash, width: typeof v.width === "number" ? v.width : null, height: typeof v.height === "number" ? v.height : null };
  } catch {
    return null;
  }
}

function parseSource(json: string | null): Record<string, unknown> | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function systemFromRow(r: Row): DesignSystem {
  const tokens = parseTokens(r.tokens, r.name || undefined);
  return {
    id: r.id,
    owner: ownerOfRow(r),
    slug: r.slug ?? "brand",
    isDefault: r.is_default === 1,
    tokens,
    readme: r.readme,
    components: parseComponents(r.components),
    logo: { light: parseLogo(r.logo_light), dark: parseLogo(r.logo_dark) },
    share: r.share === "link" && r.share_token !== null ? "link" : r.share === "people" ? "people" : "private",
    shareToken: r.share === "link" ? r.share_token : null,
    linkComments: r.link_comments === 1,
    source: parseSource(r.source),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastChange: parseLastChange(r.last_change),
    editing: parseEditing(r.editing),
  };
}

/** A system as the brand kit API (GET /api/brand) and older clients see it: its first theme's settings. */
export function kitOf(s: DesignSystem): BrandKit {
  return { id: s.id, ...settingsFor(s.tokens), logo: s.logo, createdAt: s.createdAt, updatedAt: s.updatedAt };
}

export const tokensJsonText = (t: SystemTokens): string => JSON.stringify(t);

// --- Reads ------------------------------------------------------------------------------

/** The owner's systems, the default first, then oldest first. */
export async function listSystems(db: D1Database, owner: KitOwner): Promise<DesignSystem[]> {
  const { results } = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE ${ownerCol(owner)} = ? ORDER BY is_default DESC, created_at, id LIMIT 100`).bind(ownerVal(owner)).all<Row>();
  return results.map(systemFromRow);
}

export async function getSystem(db: D1Database, owner: KitOwner, slug: string): Promise<DesignSystem | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE ${ownerCol(owner)} = ? AND slug = ?`).bind(ownerVal(owner), slug).first<Row>();
  return r === null ? null : systemFromRow(r);
}

export async function getSystemById(db: D1Database, owner: KitOwner, id: string): Promise<DesignSystem | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE ${ownerCol(owner)} = ? AND id = ?`).bind(ownerVal(owner), id).first<Row>();
  return r === null ? null : systemFromRow(r);
}

/** The owner's default system, or null. */
export async function getDefaultSystem(db: D1Database, owner: KitOwner): Promise<DesignSystem | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE ${ownerCol(owner)} = ? AND is_default = 1`).bind(ownerVal(owner)).first<Row>();
  return r === null ? null : systemFromRow(r);
}

/** The owner's default system in the brand kit shape, or null. */
export async function getDefaultKit(db: D1Database, owner: KitOwner): Promise<BrandKit | null> {
  const s = await getDefaultSystem(db, owner);
  return s === null ? null : kitOf(s);
}

/** Whether the owner chose "no default". */
export async function noDefaultChosen(db: D1Database, owner: KitOwner): Promise<boolean> {
  const r = await db.prepare(`SELECT no_default FROM design_system_prefs WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)).first<{ no_default: number }>();
  return r?.no_default === 1;
}

/**
 * A system by its book key, for the brand book page and its files: the
 * owner's own by id, or anyone's by share token while it's shared. The
 * token is checked as a whole value against an indexed column; ids and
 * tokens are random, so neither can be guessed. Who else may open a
 * system by its id (a team's members, people invited by email) is decided
 * by the caller (routes/design-systems.ts, lib/design-people.ts).
 */
export async function systemForBook(db: D1Database, key: string, viewer: KitOwner | null): Promise<{ system: DesignSystem; owner: boolean } | null> {
  const shared = await systemByShareToken(db, key);
  if (shared !== null) return { system: shared, owner: viewer !== null && sameOwner(shared.owner, viewer) };
  if (viewer === null) return null;
  const own = await getSystemById(db, viewer, key);
  return own === null ? null : { system: own, owner: true };
}

/** A system shared by link, by its share token. Public: the token is the link. */
export async function systemByShareToken(db: D1Database, token: string): Promise<DesignSystem | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE share_token = ? AND share = 'link'`).bind(token).first<Row>();
  return r === null ? null : systemFromRow(r);
}

/**
 * A system by id, whoever owns it. Only for callers that check access
 * themselves before showing or changing anything (lib/design-people.ts
 * systemLevel): a `ds_<id>` reference, the brand book by id.
 */
export async function systemByIdUnscoped(db: D1Database, id: string): Promise<DesignSystem | null> {
  const r = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE id = ?`).bind(id).first<Row>();
  return r === null ? null : systemFromRow(r);
}

/** Systems by id, whoever owns them (the "Shared with you" list, after its own access check). */
export async function systemsByIds(db: D1Database, ids: readonly string[]): Promise<DesignSystem[]> {
  const out: DesignSystem[] = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    if (chunk.length === 0) continue;
    const { results } = await db.prepare(`SELECT ${COLS} FROM brand_kits WHERE id IN (${chunk.map(() => "?").join(", ")}) ORDER BY created_at, id`).bind(...chunk).all<Row>();
    out.push(...results.map(systemFromRow));
  }
  return out;
}

/** Every logo key the owner's systems hold, for cleaning up R2. */
export async function ownerLogoKeys(db: D1Database, owner: KitOwner): Promise<string[]> {
  const { results } = await db.prepare(`SELECT logo_light, logo_dark FROM brand_kits WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)).all<{ logo_light: string | null; logo_dark: string | null }>();
  return results.flatMap((r) => [parseLogo(r.logo_light), parseLogo(r.logo_dark)]).filter((l): l is LogoRef => l !== null).map((l) => l.key);
}

// --- Writes -----------------------------------------------------------------------------

export type CreateInput = {
  slug: string;
  tokens: SystemTokens;
  readme: string | null;
  components: Component[];
  source?: Record<string, unknown> | null;
};

export type CreateResult = { ok: true; system: DesignSystem } | { ok: false; reason: "limit" | "slug_taken" };

/**
 * A new system, if the owner has fewer than `limit`. The count and the
 * insert are one statement, so two creates at once can't pass the limit.
 * It becomes the default when it's the owner's first and they haven't
 * chosen "no default". A taken slug answers slug_taken; the caller picks
 * another (freeSlug).
 */
export async function createSystem(db: D1Database, owner: KitOwner, input: CreateInput, newId: () => string, limit: number, now = Date.now()): Promise<CreateResult> {
  const id = newId();
  const col = ownerCol(owner);
  const v = ownerVal(owner);
  try {
    const r = await db
      .prepare(
        `INSERT INTO brand_kits (id, owner_id, workspace_id, slug, name, is_default, tokens, readme, components, logo_light, logo_dark, share, share_token, source, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?,
           CASE WHEN NOT EXISTS (SELECT 1 FROM brand_kits WHERE ${col} = ?) AND NOT EXISTS (SELECT 1 FROM design_system_prefs WHERE ${col} = ? AND no_default = 1) THEN 1 ELSE 0 END,
           ?, ?, ?, NULL, NULL, 'private', NULL, ?, ?, ?
         WHERE (SELECT count(*) FROM brand_kits WHERE ${col} = ?) < ?`,
      )
      .bind(
        id, owner.kind === "user" ? owner.id : null, owner.kind === "workspace" ? String(owner.id) : null, input.slug, input.tokens.name,
        v, v,
        tokensJsonText(input.tokens), input.readme, JSON.stringify(input.components), input.source ? JSON.stringify(input.source) : null, now, now,
        v, limit,
      )
      .run();
    if ((r.meta?.changes ?? 0) === 0) return { ok: false, reason: "limit" };
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) return { ok: false, reason: "slug_taken" };
    throw err;
  }
  const s = await getSystemById(db, owner, id);
  if (s === null) throw new Error("design system vanished after create");
  return { ok: true, system: s };
}

/** A slug the owner doesn't use yet: the one asked for, else with -2, -3 … */
export async function freeSlug(db: D1Database, owner: KitOwner, want: string, exceptId?: string): Promise<string> {
  const { results } = await db.prepare(`SELECT id, slug FROM brand_kits WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)).all<{ id: string; slug: string | null }>();
  const taken = new Set(results.filter((r) => r.id !== exceptId).map((r) => r.slug));
  if (!taken.has(want)) return want;
  for (let n = 2; n < 200; n++) {
    const s = `${want.slice(0, 36)}-${n}`;
    if (!taken.has(s)) return s;
  }
  return `${want.slice(0, 30)}-${Date.now().toString(36)}`;
}

export type SystemPatch = {
  tokens?: SystemTokens;
  readme?: string | null;
  components?: Component[];
  slug?: string;
  share?: Share;
  shareToken?: string | null;
  /** "kept in code" on or off (lib/ds-versions.ts). */
  editing?: Editing;
  linkComments?: boolean;
};

/** Change a system the owner has. False when it isn't theirs (or is gone). A taken slug throws "slug_taken". */
export async function updateSystem(db: D1Database, owner: KitOwner, id: string, patch: SystemPatch, now = Date.now()): Promise<boolean> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.tokens !== undefined) { sets.push("tokens = ?", "name = ?"); args.push(tokensJsonText(patch.tokens), patch.tokens.name); }
  if (patch.readme !== undefined) { sets.push("readme = ?"); args.push(patch.readme); }
  if (patch.components !== undefined) { sets.push("components = ?"); args.push(JSON.stringify(patch.components)); }
  if (patch.slug !== undefined) { sets.push("slug = ?"); args.push(patch.slug); }
  if (patch.share !== undefined) { sets.push("share = ?", "share_token = ?"); args.push(patch.share, patch.share === "link" ? (patch.shareToken ?? null) : null); }
  if (patch.editing !== undefined) { sets.push("editing = ?"); args.push(patch.editing); }
  if (patch.linkComments !== undefined) { sets.push("link_comments = ?"); args.push(patch.linkComments ? 1 : 0); }
  sets.push("updated_at = ?");
  args.push(now, id, ownerVal(owner));
  try {
    const r = await db.prepare(`UPDATE brand_kits SET ${sets.join(", ")} WHERE id = ? AND ${ownerCol(owner)} = ?`).bind(...args).run();
    return (r.meta?.changes ?? 0) > 0;
  } catch (err) {
    if (/UNIQUE/i.test(String(err))) throw new Error("slug_taken");
    throw err;
  }
}

/**
 * Make one of the owner's systems the default (and clear "no default"), or
 * with null choose "no default". One batch, so there's never a moment with
 * two defaults (the unique index would refuse it anyway). False when the
 * system isn't the owner's.
 */
export async function setDefault(db: D1Database, owner: KitOwner, id: string | null, now = Date.now()): Promise<boolean> {
  const col = ownerCol(owner);
  const v = ownerVal(owner);
  if (id !== null) {
    const own = await db.prepare(`SELECT 1 AS ok FROM brand_kits WHERE id = ? AND ${col} = ?`).bind(id, v).first<{ ok: number }>();
    if (own === null) return false;
  }
  await db.batch([
    db.prepare(`UPDATE brand_kits SET is_default = 0 WHERE ${col} = ? AND is_default = 1`).bind(v),
    ...(id !== null ? [db.prepare(`UPDATE brand_kits SET is_default = 1, updated_at = ? WHERE id = ? AND ${col} = ?`).bind(now, id, v)] : []),
    db
      .prepare(
        "INSERT INTO design_system_prefs (owner_id, workspace_id, no_default, updated_at) VALUES (?, ?, ?, ?) " +
          `ON CONFLICT (${col}) WHERE ${col} IS NOT NULL DO UPDATE SET no_default = excluded.no_default, updated_at = excluded.updated_at`,
      )
      .bind(owner.kind === "user" ? owner.id : null, owner.kind === "workspace" ? String(owner.id) : null, id === null ? 1 : 0, now),
  ]);
  return true;
}

/**
 * Delete one of the owner's systems, its logo files and its file store. When it was the
 * default and exactly one other system is left (and the owner hasn't chosen
 * "no default"), that one becomes the default; with several left, none is
 * (agents will ask). False when it isn't theirs.
 */
export async function deleteSystem(env: Env, owner: KitOwner, id: string): Promise<boolean> {
  const s = await getSystemById(env.DB, owner, id);
  if (s === null) return false;
  const col = ownerCol(owner);
  const v = ownerVal(owner);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM brand_kits WHERE id = ? AND ${col} = ?`).bind(id, v),
    ...systemPeopleDeletes(env.DB, [id]),
  ]);
  const keys = [s.logo.light?.key, s.logo.dark?.key].filter((k): k is string => typeof k === "string");
  if (keys.length > 0) await env.PAGES_BUCKET.delete(keys).catch(() => {});
  // Its history goes too; housekeeping retries a failure (lib/ds-versions.ts).
  await deleteSystemVersions(env, owner, id).catch((err) => console.error({ event: "ds_versions_delete_failed", system: id, error: String(err) }));
  // The system's file store (lib/ds-files.ts): assets, fonts, cover, sections.
  await deleteSystemFiles(env, owner.id, id);
  // Its live components, bundle and their files (lib/design-components-store.ts).
  await deleteLive(env, owner, id).catch((err) => console.error({ event: "design_components_delete_failed", system: id, error: String(err) }));
  if (s.isDefault && !(await noDefaultChosen(env.DB, owner))) {
    await env.DB.prepare(
      `UPDATE brand_kits SET is_default = 1 WHERE ${col} = ? AND (SELECT count(*) FROM brand_kits WHERE ${col} = ?) = 1 AND NOT EXISTS (SELECT 1 FROM brand_kits WHERE ${col} = ? AND is_default = 1)`,
    )
      .bind(v, v, v)
      .run();
  }
  return true;
}

/**
 * Copy a system's logo files to another system of the same owner (for
 * duplicate). Each copy gets its own R2 key under the new system's id, so
 * deleting one system never removes the other's file.
 */
export async function copyLogos(env: Env, owner: KitOwner, from: DesignSystem, toId: string, now = Date.now()): Promise<void> {
  for (const variant of ["light", "dark"] as const) {
    const ref = from.logo[variant];
    if (ref === null) continue;
    const obj = await env.PAGES_BUCKET.get(ref.key);
    if (obj === null) continue;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    await saveLogo(env, owner, toId, variant, { type: ref.type, bytes, width: ref.width, height: ref.height }, now);
  }
}

/**
 * Store a checked logo (lib/brand-kit.ts checkLogo) for one of the owner's
 * systems. The file goes to R2 first under a name with its hash, then the
 * row points at it, but only if the row still points where it did when
 * this started; then the file it replaced is deleted. Two uploads at once:
 * the one that loses that check deletes its own file and tries again, so no
 * file is left in R2 that no row points at. Null when the system isn't theirs.
 */
export async function saveLogo(
  env: Env,
  owner: KitOwner,
  systemId: string,
  variant: LogoVariant,
  logo: { type: LogoType; bytes: Uint8Array; width: number | null; height: number | null },
  now = Date.now(),
): Promise<DesignSystem | null> {
  const hash = await shortHash(logo.bytes);
  const column = variant === "light" ? "logo_light" : "logo_dark";
  for (let attempt = 0; attempt < 3; attempt++) {
    const s = await getSystemById(env.DB, owner, systemId);
    if (s === null) return null;
    const old = s.logo[variant];
    const ref: LogoRef = { key: `brand/${s.id}/${variant}-${hash}.${LOGO_EXT[logo.type]}`, type: logo.type, bytes: logo.bytes.length, hash, width: logo.width, height: logo.height };
    if (old !== null && old.key === ref.key) return s;
    await env.PAGES_BUCKET.put(ref.key, logo.bytes, { httpMetadata: { contentType: logo.type }, customMetadata: { owner: owner.kind === "user" ? String(owner.id) : `ws_${owner.id}` } });
    let changed: number;
    try {
      const r = await env.DB.prepare(`UPDATE brand_kits SET ${column} = ?, updated_at = ? WHERE id = ? AND ${ownerCol(owner)} = ? AND coalesce(json_extract(${column}, '$.key'), '') = ?`)
        .bind(JSON.stringify(ref), now, s.id, ownerVal(owner), old?.key ?? "")
        .run();
      changed = r.meta?.changes ?? 0;
    } catch (err) {
      await env.PAGES_BUCKET.delete(ref.key).catch(() => {});
      throw err;
    }
    if (changed === 0) {
      await env.PAGES_BUCKET.delete(ref.key).catch(() => {});
      continue;
    }
    if (old !== null) await env.PAGES_BUCKET.delete(old.key).catch(() => {});
    return getSystemById(env.DB, owner, s.id);
  }
  throw new Error("logo kept changing during the upload");
}

/** Remove one logo from one of the owner's systems. False when there was none. */
export async function removeLogo(env: Env, owner: KitOwner, systemId: string, variant: LogoVariant, now = Date.now()): Promise<boolean> {
  const s = await getSystemById(env.DB, owner, systemId);
  const old = s?.logo[variant] ?? null;
  if (s === null || old === null) return false;
  const column = variant === "light" ? "logo_light" : "logo_dark";
  await env.DB.prepare(`UPDATE brand_kits SET ${column} = NULL, updated_at = ? WHERE id = ? AND ${ownerCol(owner)} = ?`).bind(now, s.id, ownerVal(owner)).run();
  await env.PAGES_BUCKET.delete(old.key).catch(() => {});
  return true;
}

/**
 * Every system the owner has, their logo files and their default choice:
 * account deletion runs it once more after the account's record is gone
 * (routes/me.ts), so a system an in-flight request wrote meanwhile doesn't
 * outlive the account.
 */
export async function deleteOwnerKits(env: Env, owner: KitOwner): Promise<void> {
  const keys = await ownerLogoKeys(env.DB, owner);
  const col = ownerCol(owner);
  const v = ownerVal(owner);
  const ids = `SELECT id FROM brand_kits WHERE ${col} = ?`;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM design_system_people WHERE system_id IN (${ids})`).bind(v),
    env.DB.prepare(`DELETE FROM design_system_comments WHERE system_id IN (${ids})`).bind(v),
    env.DB.prepare(`DELETE FROM design_system_views WHERE system_id IN (${ids})`).bind(v),
    env.DB.prepare(`DELETE FROM brand_kits WHERE ${col} = ?`).bind(v),
    env.DB.prepare(`DELETE FROM design_system_prefs WHERE ${col} = ?`).bind(v),
  ]);
  if (keys.length > 0) await env.PAGES_BUCKET.delete(keys);
  // Their history, rows and files (lib/ds-versions.ts).
  await deleteOwnerVersions(env, owner);
  await deleteOwnerFiles(env, owner.id);
  // Live components, bundles and their files (lib/design-components-store.ts).
  await deleteOwnerLive(env, owner);
}

/** A served logo: the R2 object of a system's current logo, by system id and variant. Public (it's on published pages). */
export async function logoObject(env: Env, kitId: string, variant: LogoVariant): Promise<{ ref: LogoRef; body: ReadableStream | ArrayBuffer | string } | null> {
  const r = await env.DB.prepare("SELECT logo_light, logo_dark FROM brand_kits WHERE id = ?").bind(kitId).first<{ logo_light: string | null; logo_dark: string | null }>();
  if (r === null) return null;
  const ref = parseLogo(variant === "light" ? r.logo_light : r.logo_dark);
  if (ref === null) return null;
  const obj = await env.PAGES_BUCKET.get(ref.key);
  if (obj === null) return null;
  return { ref, body: obj.body as ReadableStream };
}

/** A logo's bytes as a data: URI, or null when it can't be read. */
export async function logoData(env: Env, ref: LogoRef | null, systemId: string): Promise<string | null> {
  if (ref === null) return null;
  try {
    const obj = await env.PAGES_BUCKET.get(ref.key);
    return obj === null ? null : logoDataUri(ref.type, new Uint8Array(await obj.arrayBuffer()));
  } catch (err) {
    console.error({ event: "brand_logo_read_failed", kit: systemId, error: String(err) });
    return null;
  }
}

/** What a publish learns about the system it asked for. */
export type PublishSystem =
  | { kind: "ok"; system: DesignSystem; render: RenderBrand; themeId: string }
  | { kind: "none_saved" }
  | { kind: "no_default"; chosen: boolean; slugs: string[] }
  | { kind: "not_found"; slug: string; slugs: string[] };

/**
 * The system a publish asked for (lib/pages-service.ts): by slug, or the
 * default when `slug` is null. Markdown gets the logo for the chosen
 * theme's background as a data: URI, so the page carries it once and keeps
 * working if the system changes later; `withLogo: false` skips the R2 read.
 * `theme` picks one of the system's themes (front matter `theme:`).
 */
export async function brandForPublish(env: Env, owner: KitOwner, withLogo: boolean, slug: string | null = null, theme?: string | null): Promise<PublishSystem> {
  let system: DesignSystem | null;
  if (slug !== null) {
    system = await getSystem(env.DB, owner, slug);
    if (system === null) return { kind: "not_found", slug, slugs: (await listSystems(env.DB, owner)).map((s) => s.slug) };
  } else {
    system = await getDefaultSystem(env.DB, owner);
    if (system === null) {
      const all = await listSystems(env.DB, owner);
      if (all.length === 0) return { kind: "none_saved" };
      return { kind: "no_default", chosen: await noDefaultChosen(env.DB, owner), slugs: all.map((s) => s.slug) };
    }
  }
  const th = pickTheme(system.tokens, theme ?? null);
  const settings = settingsFor(system.tokens, th.id);
  const logo = withLogo ? await logoData(env, logoFor(settings.colors.background, system.logo), system.id) : null;
  return {
    kind: "ok",
    system,
    themeId: th.id,
    render: { settings, logo, fonts: systemFonts(system.tokens), typeCss: { doc: typeCss(system.tokens, "doc"), deck: typeCss(system.tokens, "deck") } },
  };
}

/** What goes with a deleted system: its invited people, comments and view counts (migration 0052). */
export function systemPeopleDeletes(db: D1Database, ids: readonly string[]): D1PreparedStatement[] {
  return ids.flatMap((id) => [
    db.prepare("DELETE FROM design_system_people WHERE system_id = ?").bind(id),
    db.prepare("DELETE FROM design_system_comments WHERE system_id = ?").bind(id),
    db.prepare("DELETE FROM design_system_views WHERE system_id = ?").bind(id),
  ]);
}
