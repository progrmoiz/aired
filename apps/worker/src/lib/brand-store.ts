import {
  DEFAULT_SETTINGS,
  LOGO_EXT,
  logoDataUri,
  logoFor,
  parseSettings,
  shortHash,
  type BrandKit,
  type BrandSettings,
  type LogoRef,
  type LogoType,
  type LogoVariant,
  type RenderBrand,
} from "./brand-kit.ts";

/**
 * Brand kits in storage: the row in D1 `brand_kits`
 * (migrations/0032_brand_kits.sql) and the logo files in R2 under
 * `brand/<kit id>/`. Every read and write is scoped by the owner, so one
 * account can never read or change another's kit; routes/brand.ts and
 * lib/pages-service.ts are the only callers.
 *
 * The owner is an account id today. A kit's `owner` is written as a tagged
 * value so a workspace can own one later (workspace_id) without callers
 * changing shape.
 */

export type KitOwner = { kind: "user"; id: number };

type Row = {
  id: string;
  name: string;
  tokens: string;
  logo_light: string | null;
  logo_dark: string | null;
  created_at: number;
  updated_at: number;
};

type Env = { DB: D1Database; PAGES_BUCKET: R2Bucket };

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

function kitFromRow(r: Row): BrandKit {
  const s = parseSettings(r.tokens);
  return { id: r.id, ...s, name: r.name || s.name, logo: { light: parseLogo(r.logo_light), dark: parseLogo(r.logo_dark) }, createdAt: r.created_at, updatedAt: r.updated_at };
}

const settingsJson = (s: BrandSettings): string => JSON.stringify({ name: s.name, colors: s.colors, fonts: s.fonts, footer: s.footer, radius: s.radius, density: s.density });

/** The owner's default kit, or null when they have none. */
export async function getDefaultKit(db: D1Database, owner: KitOwner): Promise<BrandKit | null> {
  const r = await db
    .prepare("SELECT id, name, tokens, logo_light, logo_dark, created_at, updated_at FROM brand_kits WHERE owner_id = ? AND is_default = 1")
    .bind(owner.id)
    .first<Row>();
  return r === null ? null : kitFromRow(r);
}

/** Every logo key the owner's kits hold, for cleaning up R2. */
export async function ownerLogoKeys(db: D1Database, owner: KitOwner): Promise<string[]> {
  const { results } = await db.prepare("SELECT logo_light, logo_dark FROM brand_kits WHERE owner_id = ?").bind(owner.id).all<{ logo_light: string | null; logo_dark: string | null }>();
  return results.flatMap((r) => [parseLogo(r.logo_light), parseLogo(r.logo_dark)]).filter((l): l is LogoRef => l !== null).map((l) => l.key);
}

/**
 * Save the owner's default kit's settings: a new kit (from the defaults)
 * the first time, else an update. `newId` makes the id of a new kit.
 * Two first saves at once can't make two defaults (the partial unique
 * index); the loser updates the winner's row instead.
 */
export async function saveKitSettings(db: D1Database, owner: KitOwner, settings: BrandSettings, newId: () => string, now = Date.now()): Promise<BrandKit> {
  const json = settingsJson(settings);
  const updated = await db
    .prepare("UPDATE brand_kits SET name = ?, tokens = ?, updated_at = ? WHERE owner_id = ? AND is_default = 1")
    .bind(settings.name, json, now, owner.id)
    .run();
  if ((updated.meta?.changes ?? 0) === 0) {
    await db
      .prepare(
        "INSERT INTO brand_kits (id, owner_id, workspace_id, name, is_default, tokens, logo_light, logo_dark, created_at, updated_at) VALUES (?, ?, NULL, ?, 1, ?, NULL, NULL, ?, ?) " +
          "ON CONFLICT (owner_id) WHERE owner_id IS NOT NULL AND is_default = 1 DO UPDATE SET name = excluded.name, tokens = excluded.tokens, updated_at = excluded.updated_at",
      )
      .bind(newId(), owner.id, settings.name, json, now, now)
      .run();
  }
  const kit = await getDefaultKit(db, owner);
  if (kit === null) throw new Error("brand kit vanished after save");
  return kit;
}

/**
 * Store a checked logo (lib/brand-kit.ts checkLogo) for the owner's
 * default kit, creating the kit from the defaults if there's none yet. The
 * file goes to R2 first under a name with its hash, then the row points at
 * it, but only if the row still points where it did when this started; then
 * the file it replaced is deleted. Two uploads at once: the one that loses
 * that check deletes its own file and tries again on the new state, so no
 * file is left in R2 that no row points at. A row write that fails removes
 * the new file too.
 */
export async function saveLogo(
  env: Env,
  owner: KitOwner,
  variant: LogoVariant,
  logo: { type: LogoType; bytes: Uint8Array; width: number | null; height: number | null },
  newId: () => string,
  now = Date.now(),
): Promise<BrandKit> {
  const hash = await shortHash(logo.bytes);
  const column = variant === "light" ? "logo_light" : "logo_dark";
  for (let attempt = 0; attempt < 3; attempt++) {
    const kit = (await getDefaultKit(env.DB, owner)) ?? (await saveKitSettings(env.DB, owner, DEFAULT_SETTINGS, newId, now));
    const old = kit.logo[variant];
    const ref: LogoRef = { key: `brand/${kit.id}/${variant}-${hash}.${LOGO_EXT[logo.type]}`, type: logo.type, bytes: logo.bytes.length, hash, width: logo.width, height: logo.height };
    if (old !== null && old.key === ref.key) return kit; // the same file is already there
    await env.PAGES_BUCKET.put(ref.key, logo.bytes, { httpMetadata: { contentType: logo.type }, customMetadata: { owner: String(owner.id) } });
    let changed: number;
    try {
      const r = await env.DB.prepare(`UPDATE brand_kits SET ${column} = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND coalesce(json_extract(${column}, '$.key'), '') = ?`)
        .bind(JSON.stringify(ref), now, kit.id, owner.id, old?.key ?? "")
        .run();
      changed = r.meta?.changes ?? 0;
    } catch (err) {
      await env.PAGES_BUCKET.delete(ref.key).catch(() => {});
      throw err;
    }
    if (changed === 0) {
      // Another upload (or a removal) got there first: ours goes, and we look again.
      await env.PAGES_BUCKET.delete(ref.key).catch(() => {});
      continue;
    }
    if (old !== null) await env.PAGES_BUCKET.delete(old.key).catch(() => {});
    return (await getDefaultKit(env.DB, owner))!;
  }
  throw new Error("brand logo kept changing during the upload");
}

/** Remove one logo from the owner's default kit. False when there was none. */
export async function removeLogo(env: Env, owner: KitOwner, variant: LogoVariant, now = Date.now()): Promise<boolean> {
  const kit = await getDefaultKit(env.DB, owner);
  const old = kit?.logo[variant] ?? null;
  if (kit === null || old === null) return false;
  const column = variant === "light" ? "logo_light" : "logo_dark";
  await env.DB.prepare(`UPDATE brand_kits SET ${column} = NULL, updated_at = ? WHERE id = ? AND owner_id = ?`).bind(now, kit.id, owner.id).run();
  await env.PAGES_BUCKET.delete(old.key).catch(() => {});
  return true;
}

/** Delete the owner's default kit and its logo files. False when there was none. */
export async function clearKit(env: Env, owner: KitOwner): Promise<boolean> {
  const kit = await getDefaultKit(env.DB, owner);
  if (kit === null) return false;
  await env.DB.prepare("DELETE FROM brand_kits WHERE id = ? AND owner_id = ?").bind(kit.id, owner.id).run();
  const keys = [kit.logo.light?.key, kit.logo.dark?.key].filter((k): k is string => typeof k === "string");
  if (keys.length > 0) await env.PAGES_BUCKET.delete(keys).catch(() => {});
  return true;
}

/**
 * Every kit the owner has and their logo files: account deletion runs it
 * once more after the account's record is gone (routes/me.ts), so a kit an
 * in-flight request wrote meanwhile doesn't outlive the account.
 */
export async function deleteOwnerKits(env: Env, owner: KitOwner): Promise<void> {
  const keys = await ownerLogoKeys(env.DB, owner);
  await env.DB.prepare("DELETE FROM brand_kits WHERE owner_id = ?").bind(owner.id).run();
  if (keys.length > 0) await env.PAGES_BUCKET.delete(keys);
}

/** A served logo: the R2 object of a kit's current logo, by kit id and variant. Public (it's on published pages). */
export async function logoObject(env: Env, kitId: string, variant: LogoVariant): Promise<{ ref: LogoRef; body: ReadableStream | ArrayBuffer | string } | null> {
  const r = await env.DB.prepare("SELECT logo_light, logo_dark FROM brand_kits WHERE id = ?").bind(kitId).first<{ logo_light: string | null; logo_dark: string | null }>();
  if (r === null) return null;
  const ref = parseLogo(variant === "light" ? r.logo_light : r.logo_dark);
  if (ref === null) return null;
  const obj = await env.PAGES_BUCKET.get(ref.key);
  if (obj === null) return null;
  return { ref, body: obj.body as ReadableStream };
}

/**
 * What a publish with `brand: true` needs (lib/pages-service.ts): the kit's
 * settings and, for Markdown that aired draws, the logo for its background
 * as a data: URI, so the page carries it and keeps working if the kit
 * changes later. `withLogo: false` skips the R2 read (HTML pages get no logo).
 */
export async function brandForPublish(env: Env, owner: KitOwner, withLogo: boolean): Promise<{ kit: BrandKit; render: RenderBrand } | null> {
  const kit = await getDefaultKit(env.DB, owner);
  if (kit === null) return null;
  let logo: string | null = null;
  const ref = withLogo ? logoFor(kit.colors.background, kit.logo) : null;
  if (ref !== null) {
    try {
      const obj = await env.PAGES_BUCKET.get(ref.key);
      if (obj !== null) logo = logoDataUri(ref.type, new Uint8Array(await obj.arrayBuffer()));
    } catch (err) {
      console.error({ event: "brand_logo_read_failed", kit: kit.id, error: String(err) });
    }
  }
  return { kit, render: { settings: kit, logo } };
}
