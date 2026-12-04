/**
 * Live components in storage (migration 0050): which bundle and previews
 * are current in D1, the files themselves in R2 under content-hashed keys
 * (`design/<system id>/components/<sha256>.<ext>`), so a key never changes
 * what it holds. lib/design-components.ts checks what's stored;
 * routes/design-components.ts serves it.
 *
 * Every write is scoped by the owner and the system's id, both checked by
 * the caller (routes/design-components.ts finds the system by the owner's
 * slug first). The one unscoped read is by a system's components key
 * (serve_key): random and unguessable, it's how published pages load the
 * components without a cookie.
 *
 * Writes put the file in R2 first, then point the row at it, but only if the
 * row still holds what it held when the write started (compare-and-set);
 * then a file no row points at any more is deleted. Two writes at once: the
 * one that loses deletes its own new files and tries again, so R2 keeps no
 * file nothing points at. A file a version of the system still lists
 * (lib/ds-versions.ts keysHeldByVersions) counts as pointed at: history
 * keeps it until pruning or the housekeeping sweep finds nothing needs it.
 */

import { ownerCol, ownerPair, ownerTag, ownerVal, type KitOwner } from "./kit-owner.ts";
import { extrasProviders, extrasRestorers, keyOwners, keysHeldByVersions } from "./ds-versions.ts";
import { LIVE_LIMITS, type BundleChange, type ComponentChange } from "./design-components.ts";

type Env = { DB: D1Database; PAGES_BUCKET: R2Bucket };

export type FileKind = "js" | "css" | "dts" | "html";
export type FileRef = { hash: string; bytes: number };

export type LiveBundle = {
  systemId: string;
  namespace: string;
  serveKey: string;
  js: FileRef | null;
  css: FileRef | null;
  dts: FileRef | null;
  updatedAt: number;
};

export type LiveComponent = {
  name: string;
  position: number;
  group: string;
  height: number;
  subtitle: string;
  readme: string | null;
  preview: FileRef | null;
  updatedAt: number;
};

export type LiveState = { bundle: LiveBundle | null; components: LiveComponent[] };

const EXT: Record<FileKind, string> = { js: "js", css: "css", dts: "d.ts", html: "html" };
const TYPE: Record<FileKind, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  dts: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
};
export const fileType = (k: FileKind): string => TYPE[k];

const HASH = /^[0-9a-f]{64}$/;
const SYSTEM_ID = /^[A-Za-z0-9]{8,32}$/;

/** The R2 key of one file: under the system's id, named by its content's hash. */
export function fileKey(systemId: string, kind: FileKind, hash: string): string {
  if (!SYSTEM_ID.test(systemId) || !HASH.test(hash)) throw new Error("bad component file key");
  return `${prefixOf(systemId)}${hash}.${EXT[kind]}`;
}

/** Every component file of one system lives under this prefix. */
export const prefixOf = (systemId: string): string => `design/${systemId}/components/`;

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}

type BundleRow = {
  system_id: string;
  namespace: string;
  serve_key: string;
  js_hash: string | null;
  js_bytes: number | null;
  css_hash: string | null;
  css_bytes: number | null;
  dts_hash: string | null;
  dts_bytes: number | null;
  updated_at: number;
};

type ComponentRow = {
  name: string;
  position: number;
  grp: string;
  height: number;
  subtitle: string;
  readme: string | null;
  preview_hash: string | null;
  preview_bytes: number | null;
  updated_at: number;
};

const ref = (hash: string | null, bytes: number | null): FileRef | null => (hash !== null && HASH.test(hash) ? { hash, bytes: Number(bytes) || 0 } : null);

function bundleOf(r: BundleRow): LiveBundle {
  return { systemId: r.system_id, namespace: r.namespace, serveKey: r.serve_key, js: ref(r.js_hash, r.js_bytes), css: ref(r.css_hash, r.css_bytes), dts: ref(r.dts_hash, r.dts_bytes), updatedAt: r.updated_at };
}

function componentOf(r: ComponentRow): LiveComponent {
  return { name: r.name, position: r.position, group: r.grp, height: r.height, subtitle: r.subtitle, readme: r.readme, preview: ref(r.preview_hash, r.preview_bytes), updatedAt: r.updated_at };
}

const BUNDLE_COLS = "system_id, namespace, serve_key, js_hash, js_bytes, css_hash, css_bytes, dts_hash, dts_bytes, updated_at";
const COMPONENT_COLS = "name, position, grp, height, subtitle, readme, preview_hash, preview_bytes, updated_at";

// --- Reads ------------------------------------------------------------------------------

/** A system's bundle and live components, in display order. The caller has checked the system is one the reader may see. */
export async function loadLive(db: D1Database, systemId: string): Promise<LiveState> {
  const [b, c] = await Promise.all([
    db.prepare(`SELECT ${BUNDLE_COLS} FROM design_system_bundles WHERE system_id = ?`).bind(systemId).first<BundleRow>(),
    db.prepare(`SELECT ${COMPONENT_COLS} FROM design_system_components WHERE system_id = ? ORDER BY position, name LIMIT ${LIVE_LIMITS.components}`).bind(systemId).all<ComponentRow>(),
  ]);
  return { bundle: b === null ? null : bundleOf(b), components: c.results.map(componentOf) };
}

/** Just the bundle (a publish asks whether there are components to load). */
export async function loadBundle(db: D1Database, systemId: string): Promise<LiveBundle | null> {
  const b = await db.prepare(`SELECT ${BUNDLE_COLS} FROM design_system_bundles WHERE system_id = ?`).bind(systemId).first<BundleRow>();
  return b === null ? null : bundleOf(b);
}

/** The system a components key names, or null. Public: the key is random and unguessable, and only opens the component files. */
export async function systemForServeKey(db: D1Database, key: string): Promise<{ systemId: string } | null> {
  const r = await db.prepare("SELECT system_id FROM design_system_bundles WHERE serve_key = ?").bind(key).first<{ system_id: string }>();
  return r === null ? null : { systemId: r.system_id };
}

/** One file's text from R2, or null when it's gone. */
export async function readFile(env: Env, systemId: string, kind: FileKind, f: FileRef | null): Promise<string | null> {
  if (f === null) return null;
  const obj = await env.PAGES_BUCKET.get(fileKey(systemId, kind, f.hash));
  return obj === null ? null : obj.text();
}

/** One file as an R2 object to stream, or null. */
export async function fileObject(env: Env, systemId: string, kind: FileKind, f: FileRef | null): Promise<R2ObjectBody | null> {
  if (f === null) return null;
  return env.PAGES_BUCKET.get(fileKey(systemId, kind, f.hash));
}

// --- Writes -----------------------------------------------------------------------------

async function putFile(env: Env, owner: KitOwner, systemId: string, kind: FileKind, text: string): Promise<FileRef> {
  const hash = await sha256Hex(text);
  const bytes = new TextEncoder().encode(text);
  await env.PAGES_BUCKET.put(fileKey(systemId, kind, hash), bytes, { httpMetadata: { contentType: TYPE[kind] }, customMetadata: { owner: ownerTag(owner) } });
  return { hash, bytes: bytes.length };
}

/** Whether any row of this system still points at a file with this hash and kind. */
async function referenced(db: D1Database, systemId: string, kind: FileKind, hash: string): Promise<boolean> {
  const sql =
    kind === "html"
      ? "SELECT 1 AS n FROM design_system_components WHERE system_id = ? AND preview_hash = ? LIMIT 1"
      : `SELECT 1 AS n FROM design_system_bundles WHERE system_id = ? AND ${kind}_hash = ? LIMIT 1`;
  return (await db.prepare(sql).bind(systemId, hash).first<{ n: number }>()) !== null;
}

/** Delete files that no row points at any more. Best effort: a failure leaves a file, never a broken row. */
async function dropUnreferenced(env: Env, owner: KitOwner, systemId: string, files: Array<[FileKind, string | null | undefined]>): Promise<void> {
  const keys: string[] = [];
  for (const [kind, hash] of files) {
    if (typeof hash !== "string" || !HASH.test(hash)) continue;
    if (!(await referenced(env.DB, systemId, kind, hash))) keys.push(fileKey(systemId, kind, hash));
  }
  if (keys.length === 0) return;
  // A version still holding a file keeps it (lib/ds-versions.ts); pruning or the sweep removes it later.
  let held: Set<string>;
  try {
    held = await keysHeldByVersions(env.DB, owner, systemId);
  } catch {
    return;
  }
  const gone = keys.filter((k) => !held.has(k));
  if (gone.length > 0) await env.PAGES_BUCKET.delete(gone).catch(() => {});
}

export type SaveBundleResult = { ok: true; bundle: LiveBundle } | { ok: false; reason: "namespace_required" };

/**
 * Set a system's bundle: each file sent replaces that file (null removes
 * it), files left out stay, the namespace changes when sent. The first save
 * makes the system's components key.
 */
export async function saveBundle(env: Env, owner: KitOwner, systemId: string, change: BundleChange, newServeKey: () => string, now = Date.now()): Promise<SaveBundleResult> {
  const files: Partial<Record<"js" | "css" | "dts", FileRef | null>> = {};
  for (const k of ["js", "css", "dts"] as const) {
    const v = change[k];
    if (v === undefined) continue;
    files[k] = v === null ? null : await putFile(env, owner, systemId, k, v);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await loadBundle(env.DB, systemId);
    const namespace = change.namespace ?? cur?.namespace ?? null;
    if (namespace === null) {
      await dropUnreferenced(env, owner, systemId, Object.entries(files).map(([k, f]) => [k as FileKind, f?.hash]));
      return { ok: false, reason: "namespace_required" };
    }
    const next = (k: "js" | "css" | "dts"): FileRef | null => (files[k] !== undefined ? files[k]! : (cur?.[k] ?? null));
    const [js, css, dts] = [next("js"), next("css"), next("dts")];
    let changed = 0;
    if (cur === null) {
      const r = await env.DB.prepare(
        `INSERT INTO design_system_bundles (system_id, owner_id, workspace_id, namespace, serve_key, js_hash, js_bytes, css_hash, css_bytes, dts_hash, dts_bytes, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?)
         ON CONFLICT (system_id) DO NOTHING`,
      )
        .bind(systemId, ...ownerPair(owner), namespace, newServeKey(), js?.hash ?? null, js?.bytes ?? null, css?.hash ?? null, css?.bytes ?? null, dts?.hash ?? null, dts?.bytes ?? null, now, systemId, ownerVal(owner))
        .run();
      changed = r.meta?.changes ?? 0;
    } else {
      const r = await env.DB.prepare(
        `UPDATE design_system_bundles SET namespace = ?, js_hash = ?, js_bytes = ?, css_hash = ?, css_bytes = ?, dts_hash = ?, dts_bytes = ?, updated_at = ?
         WHERE system_id = ? AND ${ownerCol(owner)} = ? AND coalesce(js_hash, '') = ? AND coalesce(css_hash, '') = ? AND coalesce(dts_hash, '') = ? AND namespace = ?`,
      )
        .bind(namespace, js?.hash ?? null, js?.bytes ?? null, css?.hash ?? null, css?.bytes ?? null, dts?.hash ?? null, dts?.bytes ?? null, now, systemId, ownerVal(owner), cur.js?.hash ?? "", cur.css?.hash ?? "", cur.dts?.hash ?? "", cur.namespace)
        .run();
      changed = r.meta?.changes ?? 0;
    }
    if (changed === 0) {
      if (cur === null && (await loadBundle(env.DB, systemId)) === null) {
        // Not the owner's system (or it's gone): nothing to point at the new files.
        await dropUnreferenced(env, owner, systemId, Object.entries(files).map(([k, f]) => [k as FileKind, f?.hash]));
        throw new Error("design system not found");
      }
      continue;
    }
    if (cur !== null) await dropUnreferenced(env, owner, systemId, [["js", cur.js?.hash], ["css", cur.css?.hash], ["dts", cur.dts?.hash]]);
    const after = await loadBundle(env.DB, systemId);
    if (after === null) throw new Error("bundle vanished after save");
    return { ok: true, bundle: after };
  }
  await dropUnreferenced(env, owner, systemId, Object.entries(files).map(([k, f]) => [k as FileKind, f?.hash]));
  throw new Error("the bundle kept changing during the save");
}

/** Remove a system's bundle (its files too). Components stay; they won't render without one. */
export async function removeBundle(env: Env, owner: KitOwner, systemId: string): Promise<boolean> {
  const cur = await loadBundle(env.DB, systemId);
  if (cur === null) return false;
  const r = await env.DB.prepare(`DELETE FROM design_system_bundles WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).run();
  if ((r.meta?.changes ?? 0) === 0) return false;
  await dropUnreferenced(env, owner, systemId, [["js", cur.js?.hash], ["css", cur.css?.hash], ["dts", cur.dts?.hash]]);
  return true;
}

export type SaveComponentResult = { ok: true; component: LiveComponent; created: boolean } | { ok: false; reason: "limit" | "name_taken" };

/**
 * Make or change one live component by name: fields sent replace, the rest
 * stay. A new one goes at the end, if the system has fewer than 200. A
 * name that differs only in case from another is name_taken.
 */
export async function saveComponent(env: Env, owner: KitOwner, systemId: string, name: string, change: ComponentChange, now = Date.now()): Promise<SaveComponentResult> {
  const preview = change.preview === undefined ? undefined : change.preview === null ? null : await putFile(env, owner, systemId, "html", change.preview);
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await env.DB.prepare(`SELECT ${COMPONENT_COLS} FROM design_system_components WHERE system_id = ? AND name = ?`).bind(systemId, name).first<ComponentRow>();
    if (cur === null) {
      const p = preview ?? null;
      let changed: number;
      try {
        const r = await env.DB.prepare(
          `INSERT INTO design_system_components (system_id, owner_id, workspace_id, name, position, grp, height, subtitle, readme, preview_hash, preview_bytes, created_at, updated_at)
           SELECT ?, ?, ?, ?, (SELECT coalesce(max(position), -1) + 1 FROM design_system_components WHERE system_id = ?), ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?)
             AND (SELECT count(*) FROM design_system_components WHERE system_id = ?) < ?`,
        )
          .bind(systemId, ...ownerPair(owner), name, systemId, change.group ?? "", change.height ?? LIVE_LIMITS.defaultHeight, change.subtitle ?? "", change.readme ?? null, p?.hash ?? null, p?.bytes ?? null, now, now, systemId, ownerVal(owner), systemId, LIVE_LIMITS.components)
          .run();
        changed = r.meta?.changes ?? 0;
      } catch (err) {
        if (/UNIQUE/i.test(String(err))) {
          // Someone made the same name meanwhile (try again: it's an update now), or another case of it exists.
          const exact = await env.DB.prepare("SELECT 1 AS n FROM design_system_components WHERE system_id = ? AND name = ?").bind(systemId, name).first();
          if (exact !== null) continue;
          await dropUnreferenced(env, owner, systemId, [["html", p?.hash]]);
          return { ok: false, reason: "name_taken" };
        }
        throw err;
      }
      if (changed === 0) {
        await dropUnreferenced(env, owner, systemId, [["html", p?.hash]]);
        const own = await env.DB.prepare(`SELECT 1 AS n FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).first();
        if (own === null) throw new Error("design system not found");
        return { ok: false, reason: "limit" };
      }
      const made = await env.DB.prepare(`SELECT ${COMPONENT_COLS} FROM design_system_components WHERE system_id = ? AND name = ?`).bind(systemId, name).first<ComponentRow>();
      return { ok: true, component: componentOf(made!), created: true };
    }
    const next = {
      group: change.group ?? cur.grp,
      height: change.height ?? cur.height,
      subtitle: change.subtitle ?? cur.subtitle,
      readme: change.readme !== undefined ? change.readme : cur.readme,
      preview: preview !== undefined ? preview : ref(cur.preview_hash, cur.preview_bytes),
    };
    const r = await env.DB.prepare(
      `UPDATE design_system_components SET grp = ?, height = ?, subtitle = ?, readme = ?, preview_hash = ?, preview_bytes = ?, updated_at = ?
       WHERE system_id = ? AND name = ? AND ${ownerCol(owner)} = ? AND coalesce(preview_hash, '') = ? AND updated_at = ?`,
    )
      .bind(next.group, next.height, next.subtitle, next.readme, next.preview?.hash ?? null, next.preview?.bytes ?? null, now, systemId, name, ownerVal(owner), cur.preview_hash ?? "", cur.updated_at)
      .run();
    if ((r.meta?.changes ?? 0) === 0) continue;
    if (preview !== undefined && cur.preview_hash !== (preview?.hash ?? null)) await dropUnreferenced(env, owner, systemId, [["html", cur.preview_hash]]);
    const after = await env.DB.prepare(`SELECT ${COMPONENT_COLS} FROM design_system_components WHERE system_id = ? AND name = ?`).bind(systemId, name).first<ComponentRow>();
    return { ok: true, component: componentOf(after!), created: false };
  }
  await dropUnreferenced(env, owner, systemId, [["html", preview?.hash]]);
  throw new Error("the component kept changing during the save");
}

/** Remove one live component and its preview file. False when there's none by that name. */
export async function removeComponent(env: Env, owner: KitOwner, systemId: string, name: string): Promise<boolean> {
  const cur = await env.DB.prepare(`SELECT preview_hash FROM design_system_components WHERE system_id = ? AND name = ? AND ${ownerCol(owner)} = ?`).bind(systemId, name, ownerVal(owner)).first<{ preview_hash: string | null }>();
  if (cur === null) return false;
  await env.DB.prepare(`DELETE FROM design_system_components WHERE system_id = ? AND name = ? AND ${ownerCol(owner)} = ?`).bind(systemId, name, ownerVal(owner)).run();
  await dropUnreferenced(env, owner, systemId, [["html", cur.preview_hash]]);
  return true;
}

/** Put components in this order (names not listed keep their place after the listed ones). */
export async function reorderComponents(db: D1Database, owner: KitOwner, systemId: string, names: string[]): Promise<void> {
  const stmts = names.slice(0, LIVE_LIMITS.components).map((n, i) => db.prepare(`UPDATE design_system_components SET position = ? WHERE system_id = ? AND name = ? AND ${ownerCol(owner)} = ?`).bind(i, systemId, n, ownerVal(owner)));
  if (stmts.length > 0) await db.batch(stmts);
}

// --- Whole systems --------------------------------------------------------------------------

/** Delete every R2 object under a system's component prefix, page by page. */
async function deletePrefix(bucket: R2Bucket, systemId: string): Promise<void> {
  if (!SYSTEM_ID.test(systemId)) return;
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const list = await bucket.list({ prefix: prefixOf(systemId), ...(cursor !== undefined ? { cursor } : {}) });
    const keys = list.objects.map((o) => o.key).filter((k) => k.startsWith(prefixOf(systemId)));
    if (keys.length > 0) await bucket.delete(keys);
    if (!list.truncated) return;
    cursor = (list as { cursor?: string }).cursor;
    if (cursor === undefined) return;
  }
}

/** A system's live components, bundle and files, when the system is deleted (lib/brand-store.ts deleteSystem). */
export async function deleteLive(env: Env, owner: KitOwner, systemId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM design_system_components WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)),
    env.DB.prepare(`DELETE FROM design_system_bundles WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)),
  ]);
  await deletePrefix(env.PAGES_BUCKET, systemId);
}

/** The ids of every system of the owner's that has component rows (read before an account's rows go, to find its files). */
export async function ownerLiveSystemIds(db: D1Database, owner: KitOwner): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT system_id FROM design_system_bundles WHERE ${ownerCol(owner)} = ? UNION SELECT system_id FROM design_system_components WHERE ${ownerCol(owner)} = ?`)
    .bind(ownerVal(owner), ownerVal(owner))
    .all<{ system_id: string }>();
  return results.map((r) => r.system_id);
}

/** The files under these systems' prefixes (account deletion, after the rows went). */
export async function deleteSystemsFiles(bucket: R2Bucket, systemIds: string[]): Promise<void> {
  for (const id of systemIds) await deletePrefix(bucket, id);
}

/** Every live component, bundle and file the owner has (account deletion; lib/brand-store.ts deleteOwnerKits). */
export async function deleteOwnerLive(env: Env, owner: KitOwner): Promise<void> {
  const ids = await ownerLiveSystemIds(env.DB, owner);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM design_system_components WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)),
    env.DB.prepare(`DELETE FROM design_system_bundles WHERE ${ownerCol(owner)} = ?`).bind(ownerVal(owner)),
  ]);
  await deleteSystemsFiles(env.PAGES_BUCKET, ids);
}

/**
 * Copy a system's bundle, components and files to another system of the same
 * owner (duplicate). Files are copied under the new system's prefix, so
 * deleting one system never removes the other's; the copy gets its own
 * components key, so pages of one never load the other's.
 */
export async function copyLive(env: Env, owner: KitOwner, fromId: string, toId: string, newServeKey: () => string, now = Date.now()): Promise<void> {
  const live = await loadLive(env.DB, fromId);
  const copy = async (kind: FileKind, f: FileRef | null): Promise<FileRef | null> => {
    if (f === null) return null;
    const obj = await env.PAGES_BUCKET.get(fileKey(fromId, kind, f.hash));
    if (obj === null) return null;
    await env.PAGES_BUCKET.put(fileKey(toId, kind, f.hash), new Uint8Array(await obj.arrayBuffer()), { httpMetadata: { contentType: TYPE[kind] }, customMetadata: { owner: ownerTag(owner) } });
    return f;
  };
  const stmts: D1PreparedStatement[] = [];
  if (live.bundle !== null) {
    const [js, css, dts] = [await copy("js", live.bundle.js), await copy("css", live.bundle.css), await copy("dts", live.bundle.dts)];
    stmts.push(
      env.DB.prepare(
        `INSERT INTO design_system_bundles (system_id, owner_id, workspace_id, namespace, serve_key, js_hash, js_bytes, css_hash, css_bytes, dts_hash, dts_bytes, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?)`,
      ).bind(toId, ...ownerPair(owner), live.bundle.namespace, newServeKey(), js?.hash ?? null, js?.bytes ?? null, css?.hash ?? null, css?.bytes ?? null, dts?.hash ?? null, dts?.bytes ?? null, now, toId, ownerVal(owner)),
    );
  }
  for (const c of live.components) {
    const p = await copy("html", c.preview);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO design_system_components (system_id, owner_id, workspace_id, name, position, grp, height, subtitle, readme, preview_hash, preview_bytes, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?)`,
      ).bind(toId, ...ownerPair(owner), c.name, c.position, c.group, c.height, c.subtitle, c.readme, p?.hash ?? null, p?.bytes ?? null, now, now, toId, ownerVal(owner)),
    );
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
}

/** What a system's ZIP export holds of its live components (lib/design-zip.ts exportEntries), files read from R2. Null when it has none. */
export type LiveExport = {
  namespace: string | null;
  js: string | null;
  css: string | null;
  dts: string | null;
  components: Array<{ name: string; group: string; height: number; subtitle: string; preview: string | null; readme: string | null }>;
};

export async function liveExport(env: Env, systemId: string, state?: LiveState): Promise<LiveExport | null> {
  const live = state ?? (await loadLive(env.DB, systemId));
  if (live.bundle === null && live.components.length === 0) return null;
  const b = live.bundle;
  const [js, css, dts] = b === null ? [null, null, null] : await Promise.all([readFile(env, systemId, "js", b.js), readFile(env, systemId, "css", b.css), readFile(env, systemId, "dts", b.dts)]);
  const components: LiveExport["components"] = [];
  for (const c of live.components) components.push({ name: c.name, group: c.group, height: c.height, subtitle: c.subtitle, preview: await readFile(env, systemId, "html", c.preview), readme: c.readme });
  return { namespace: b?.namespace ?? null, js, css, dts, components };
}

// --- The components key ---------------------------------------------------------------------

/**
 * Give a system's components a new key (serve_key): every components.js
 * and components.css link made with the old one stops working at once.
 * Published pages pick up the new key when they're published again.
 * False when the system has no bundle (there's no key yet).
 */
export async function rotateServeKey(db: D1Database, owner: KitOwner, systemId: string, newServeKey: () => string): Promise<boolean> {
  const r = await db.prepare(`UPDATE design_system_bundles SET serve_key = ? WHERE system_id = ? AND ${ownerCol(owner)} = ?`).bind(newServeKey(), systemId, ownerVal(owner)).run();
  return (r.meta?.changes ?? 0) > 0;
}

// --- History (lib/ds-versions.ts) ------------------------------------------------------------
//
// Every version lists the system's bundle and live components as they were:
// the files by content hash (their R2 keys never change what they hold),
// and each component's group, height, subtitle and README.

type ItemOut = { name: string; position: number; group: string; height: number; subtitle: string; readme: string | null; preview: FileRef | null };
export type ComponentsExtras = { bundle: { namespace: string; js: FileRef | null; css: FileRef | null; dts: FileRef | null } | null; items: ItemOut[]; keys: string[] };

/** The system's bundle and components as a version's `components` part; null when it has none. */
export async function componentsExtras(db: D1Database, systemId: string): Promise<ComponentsExtras | null> {
  const live = await loadLive(db, systemId);
  if (live.bundle === null && live.components.length === 0) return null;
  const b = live.bundle;
  const keys: string[] = [];
  if (b !== null) for (const k of ["js", "css", "dts"] as const) if (b[k] !== null) keys.push(fileKey(systemId, k, b[k]!.hash));
  for (const c of live.components) if (c.preview !== null) keys.push(fileKey(systemId, "html", c.preview.hash));
  return {
    bundle: b === null ? null : { namespace: b.namespace, js: b.js, css: b.css, dts: b.dts },
    items: live.components.map((c) => ({ name: c.name, position: c.position, group: c.group, height: c.height, subtitle: c.subtitle, readme: c.readme, preview: c.preview })),
    keys,
  };
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refIn = (v: unknown): FileRef | null => (isRec(v) && typeof v.hash === "string" && HASH.test(v.hash) ? { hash: v.hash, bytes: Number(v.bytes) || 0 } : null);
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A version's bundle and components, read defensively from its extras (a stored snapshot). */
export function versionLive(systemId: string, extras: Record<string, unknown>): LiveState {
  const v = extras.components;
  if (!isRec(v)) return { bundle: null, components: [] };
  const b = isRec(v.bundle) && typeof v.bundle.namespace === "string" && NAME.test(v.bundle.namespace) ? v.bundle : null;
  const components: LiveComponent[] = [];
  for (const c of Array.isArray(v.items) ? v.items.slice(0, LIVE_LIMITS.components) : []) {
    if (!isRec(c) || typeof c.name !== "string" || !NAME.test(c.name)) continue;
    components.push({
      name: c.name,
      position: Number(c.position) || components.length,
      group: typeof c.group === "string" ? c.group.slice(0, 60) : "",
      height: Math.min(4000, Math.max(40, Number(c.height) || LIVE_LIMITS.defaultHeight)),
      subtitle: typeof c.subtitle === "string" ? c.subtitle.slice(0, 120) : "",
      readme: typeof c.readme === "string" ? c.readme.slice(0, LIVE_LIMITS.readmeBytes) : null,
      preview: refIn(c.preview),
      updatedAt: 0,
    });
  }
  return {
    bundle: b === null ? null : { systemId, namespace: b.namespace as string, serveKey: "", js: refIn(b.js), css: refIn(b.css), dts: refIn(b.dts), updatedAt: 0 },
    components,
  };
}

/**
 * Put a version's bundle and components back (a restore). The components
 * key stays (pages keep loading by it); files whose bytes are gone are left
 * out. Files the live rows let go of are dropped unless a version holds them.
 */
export async function restoreLive(env: Env, owner: KitOwner, systemId: string, value: unknown, newServeKey: () => string, now = Date.now()): Promise<void> {
  const own = await env.DB.prepare(`SELECT 1 AS n FROM brand_kits WHERE id = ? AND ${ownerCol(owner)} = ?`).bind(systemId, ownerVal(owner)).first();
  if (own === null) return;
  const want = versionLive(systemId, { components: value });
  const exists = async (kind: FileKind, f: FileRef | null): Promise<FileRef | null> => (f !== null && (await env.PAGES_BUCKET.head(fileKey(systemId, kind, f.hash)).catch(() => null)) !== null ? f : null);
  const before = await loadLive(env.DB, systemId);
  const col = ownerCol(owner);
  const val = ownerVal(owner);
  const stmts: D1PreparedStatement[] = [];
  if (want.bundle !== null) {
    const [js, css, dts] = [await exists("js", want.bundle.js), await exists("css", want.bundle.css), await exists("dts", want.bundle.dts)];
    if (before.bundle !== null) {
      stmts.push(env.DB.prepare(`UPDATE design_system_bundles SET namespace = ?, js_hash = ?, js_bytes = ?, css_hash = ?, css_bytes = ?, dts_hash = ?, dts_bytes = ?, updated_at = ? WHERE system_id = ? AND ${col} = ?`)
        .bind(want.bundle.namespace, js?.hash ?? null, js?.bytes ?? null, css?.hash ?? null, css?.bytes ?? null, dts?.hash ?? null, dts?.bytes ?? null, now, systemId, val));
    } else {
      stmts.push(env.DB.prepare(
        `INSERT OR IGNORE INTO design_system_bundles (system_id, owner_id, workspace_id, namespace, serve_key, js_hash, js_bytes, css_hash, css_bytes, dts_hash, dts_bytes, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(systemId, ...ownerPair(owner), want.bundle.namespace, newServeKey(), js?.hash ?? null, js?.bytes ?? null, css?.hash ?? null, css?.bytes ?? null, dts?.hash ?? null, dts?.bytes ?? null, now));
    }
  } else if (before.bundle !== null) {
    // The version had no bundle: its files go, the key and namespace stay for when one comes back.
    stmts.push(env.DB.prepare(`UPDATE design_system_bundles SET js_hash = NULL, js_bytes = NULL, css_hash = NULL, css_bytes = NULL, dts_hash = NULL, dts_bytes = NULL, updated_at = ? WHERE system_id = ? AND ${col} = ?`).bind(now, systemId, val));
  }
  stmts.push(env.DB.prepare(`DELETE FROM design_system_components WHERE system_id = ? AND ${col} = ?`).bind(systemId, val));
  for (const c of want.components) {
    const p = await exists("html", c.preview);
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO design_system_components (system_id, owner_id, workspace_id, name, position, grp, height, subtitle, readme, preview_hash, preview_bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(systemId, ...ownerPair(owner), c.name, c.position, c.group, c.height, c.subtitle, c.readme, p?.hash ?? null, p?.bytes ?? null, now, now));
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  const old: Array<[FileKind, string | null | undefined]> = [];
  if (before.bundle !== null) old.push(["js", before.bundle.js?.hash], ["css", before.bundle.css?.hash], ["dts", before.bundle.dts?.hash]);
  for (const c of before.components) old.push(["html", c.preview?.hash]);
  await dropUnreferenced(env, owner, systemId, old);
}

/** Which of these component file keys a live row of the system still points at. */
export async function liveComponentKeys(db: D1Database, systemId: string, keys: readonly string[]): Promise<Set<string>> {
  const live = await loadLive(db, systemId);
  const now = new Set<string>();
  if (live.bundle !== null) for (const k of ["js", "css", "dts"] as const) if (live.bundle[k] !== null) now.add(fileKey(systemId, k, live.bundle[k]!.hash));
  for (const c of live.components) if (c.preview !== null) now.add(fileKey(systemId, "html", c.preview.hash));
  return new Set(keys.filter((k) => now.has(k)));
}

const randomServeKey = (): string => {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(b, (x) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[x % 62]).join("").slice(0, 24);
};

extrasProviders.set("components", componentsExtras);
extrasRestorers.set("components", (env, owner, systemId, value) => restoreLive(env, owner, systemId, value, randomServeKey));
keyOwners.push({
  root: "design/",
  systemOf: (key) => /^design\/([A-Za-z0-9]{8,32})\/components\//.exec(key)?.[1] ?? null,
  live: liveComponentKeys,
});

