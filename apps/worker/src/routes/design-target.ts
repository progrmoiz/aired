import type { Context } from "hono";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { loadUserRecord } from "../lib/user-record.ts";
import { deleteOwnerKits, getSystem, systemByIdUnscoped, systemByShareToken, type DesignSystem, type KitOwner } from "../lib/brand-store.ts";
import { designActor, systemLevel, type DesignActor } from "../lib/design-access.ts";
import { levelAtLeast, type SystemLevel } from "../lib/design-people.ts";
import { getSystemVersion, snapshotComponents, snapshotTokens } from "../lib/ds-versions.ts";

/**
 * Who may reach a design system, shared by every design system route: the
 * system API (routes/design-systems.ts), its files (routes/design-files.ts),
 * live components (routes/design-components.ts) and history
 * (routes/ds-versions.ts).
 *
 *   target(c, actor, level)  a system by slug (the acting person's or team's)
 *                            or ds_<id> reference (anyone it's shared with),
 *                            with the caller's level; 404 without access,
 *                            403 with too little. Read routes ask "view",
 *                            changes "edit", sharing and deleting "admin".
 *   book(c)                  a system by book key (its id, or its share token
 *                            while shared by link) and the viewer's level.
 *
 * Every query after this goes through the system's own owner (ownerCol/
 * ownerVal), so a lookup by system id is only made once access is proven.
 */

type C = Context<AppBindings>;

export const signIn = (c: C) => apiError(c, 401, "unauthorized", "Sign in to use design systems: they belong to an aired account.");

/**
 * Who's asking and whose systems they work with: the person, or the team
 * the request acts in (lib/design-access.ts). Signed out answers 401.
 */
export async function actor(c: C): Promise<DesignActor | Response> {
  const a = await designActor(c);
  return a === null ? signIn(c) : a;
}

/** The signed-in caller's account still exists (deleting it removes their systems; a write racing it is undone by gone()). */
export const accountExists = async (c: C, _o?: KitOwner): Promise<boolean> => {
  const uid = c.get("user")?.id;
  return uid !== undefined && (await loadUserRecord(c.env.PAGES_KV, uid)) !== null;
};
export const gone = async (c: C, o: KitOwner): Promise<Response> => {
  if (o.kind === "user" && o.id === c.get("user")?.id) await deleteOwnerKits(c.env, o).catch((err) => console.error("design system cleanup after account deletion failed", err));
  return signIn(c);
};

/** What a level can't do, in words. */
export function levelError(c: C, have: SystemLevel, need: SystemLevel): Response {
  if (need === "admin") return apiError(c, 403, "role_forbidden", have === "edit" ? "Only the owner (or a team's Owners and Admins) can do that: share it, choose the default, rename or delete it." : "You can view this design system but not change it.");
  return apiError(c, 403, "role_forbidden", "You can view this design system but not change it. Ask its owner to make you an editor.");
}


/** A `ds_<id>` reference: a system by id, for anyone with access to it (people it's shared with, a team's members). */
export const REF = /^ds_([A-Za-z0-9]{8,32})$/;
export const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type Target = { system: DesignSystem; level: SystemLevel; owner: KitOwner };

/**
 * The system the path names, and the caller's level on it, if at least
 * `need`. A slug is looked up in the acting owner's systems (the person's,
 * or the team's), with the caller's level there; a ds_<id> reference finds
 * any system and checks access to it (lib/design-access.ts systemLevel).
 * No access answers 404, like a missing one; too little answers 403. Writes
 * then go through the system's own owner, so every query stays scoped.
 */
export async function target(c: C, a: DesignActor, need: SystemLevel): Promise<Target | Response> {
  const raw = c.req.param("slug") ?? "";
  const ref = REF.exec(raw);
  if (ref !== null) {
    const s = await systemByIdUnscoped(c.env.DB, ref[1]!);
    const level = s === null ? null : await systemLevel(c, s);
    if (s === null || level === null) return apiError(c, 404, "not_found", "No design system by that reference, or it isn't shared with you.");
    if (!levelAtLeast(level, need)) return levelError(c, level, need);
    return { system: s, level, owner: s.owner };
  }
  if (!SLUG.test(raw)) return apiError(c, 404, "not_found", "No design system by that name.");
  const s = await getSystem(c.env.DB, a.owner, raw);
  if (s === null) return apiError(c, 404, "not_found", a.workspace !== null ? `${a.workspace.name} has no design system called "${raw}".` : `You have no design system called "${raw}".`);
  if (!levelAtLeast(a.level, need)) return levelError(c, a.level, need);
  return { system: s, level: a.level, owner: s.owner };
}


export const BOOK_KEY = /^[A-Za-z0-9]{8,32}$/;
export const bookNotFound = () =>
  new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

/** An earlier version a book shows (?v=<n>, for people who can edit the system). */
export type BookVersion = { n: number; at: number; by: string | null; via: string | null; note: string | null; extras: Record<string, unknown> };

/**
 * The system a book key opens, and who's looking:
 *   - a share token (while shared by link): anyone, read-only; a signed-in
 *     caller with more (the owner, a team member, an invited person) keeps it;
 *   - the system's id: only someone with access (lib/design-access.ts), signed in.
 * `owner` is admin (the owner, a team's Owners and Admins). Anything else
 * answers 404, like a missing book. `signInPage`: a signed-out visit by id
 * gets a page asking them to sign in instead (whatever the key, so it
 * doesn't tell whether the book exists). `?v=<n>` shows that version,
 * read-only, to people who can edit it (lib/ds-versions.ts); anyone else
 * gets a 404 (`versions: false` leaves ?v alone).
 */
export type BookAccess = { system: DesignSystem; owner: boolean; key: string; level: SystemLevel | null; viaLink: boolean; version: BookVersion | null };

export async function book(c: C, opts: { signInPage?: boolean; versions?: boolean } = {}): Promise<BookAccess | Response> {
  const key = c.req.param("key") ?? "";
  if (!BOOK_KEY.test(key)) return bookNotFound();
  const user = c.get("user");
  try {
    let found: Omit<BookAccess, "version">;
    const shared = await systemByShareToken(c.env.DB, key);
    if (shared !== null) {
      const level = user === null || user === undefined ? null : await systemLevel(c, shared);
      found = { system: shared, owner: level === "admin", key, level, viaLink: true };
    } else {
      if (user === null || user === undefined) return opts.signInPage === true ? bookSignIn(key) : bookNotFound();
      const s = await systemByIdUnscoped(c.env.DB, key);
      const level = s === null ? null : await systemLevel(c, s);
      if (s === null || level === null) return bookNotFound();
      found = { system: s, owner: level === "admin", key, level, viaLink: false };
    }
    // versions: false for routes whose ?v is a file's cache tag, not a version (a stored file's bytes).
    const vq = opts.versions === false ? undefined : c.req.query("v");
    if (vq === undefined) return { ...found, version: null };
    if (!levelAtLeast(found.level, "edit") || !/^[1-9][0-9]{0,8}$/.test(vq)) return bookNotFound();
    const got = await getSystemVersion(c.env, found.system.owner, found.system.id, Number(vq));
    if (got === null) return bookNotFound();
    const snap = got.snapshot;
    const system: DesignSystem = { ...found.system, slug: snap.slug, tokens: snapshotTokens(snap), readme: snap.readme, components: snapshotComponents(snap), logo: snap.logo, share: snap.share, editing: snap.editing };
    return { ...found, system, version: { n: got.version.n, at: got.version.createdAt, by: got.version.byName, via: got.version.via, note: got.version.message, extras: snap.extras } };
  } catch (err) {
    console.error("brand book read failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

/** A signed-out visit to a book by id: sign in (an email code works) and come back. */
export function bookSignIn(key: string): Response {
  const back = `/auth/login?return=${encodeURIComponent(`/ds/${key}`)}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Sign in · aired</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f7f7f8;color:#111113}@media (prefers-color-scheme:dark){body{background:#0a0a0b;color:#ededef}.card{background:#111113!important;border-color:#26262a!important}}
.card{max-width:380px;margin:16px;padding:28px;background:#fff;border:1px solid #e4e4e7;border-radius:14px}h1{font-size:19px;margin:0 0 8px}p{margin:0 0 18px;color:#5b5b63}a.btn{display:inline-block;padding:9px 16px;border-radius:9px;background:#1971c2;color:#fff;text-decoration:none;font-weight:500}</style></head>
<body><main class="card"><h1>Sign in to open this design system</h1><p>It was shared with specific people. Sign in to aired with the email it was shared with. An email code works; you don't need a password.</p><a class="btn" href="${back}">Sign in</a></main></body></html>`;
  return new Response(html, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
}
