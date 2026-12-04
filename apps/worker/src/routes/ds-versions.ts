import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { getSystem, removeLogo, saveLogo, updateSystem, type DesignSystem, type KitOwner } from "../lib/brand-store.ts";
import {
  codeModeRefusal,
  currentVersionNumber,
  diffSnapshots,
  extrasRestorers,
  getSystemVersion,
  listSystemVersions,
  previousSystemVersion,
  recordSafely,
  snapshotComponents,
  snapshotLogoBytes,
  snapshotOut,
  snapshotTokens,
  systemVersionOut,
} from "../lib/ds-versions.ts";
import { retentionText } from "../lib/version-limits.ts";
import { getEntitlements } from "../lib/entitlements.js";
import { loadUserRecord } from "../lib/user-record.ts";
import { changeOf, designSystemFull, keptInCode } from "./design-systems.ts";

/**
 * A design system's history (lib/ds-versions.ts), signed in, the owner's own:
 *
 *   GET  /api/design-systems/:slug/versions              every version, newest first
 *   GET  /api/design-systems/:slug/versions/:n           one: the system as it was, and what changed
 *                                                        (from the version before, or ?from=<m>)
 *   POST /api/design-systems/:slug/versions/:n/restore   put it back as a new version
 *                                                        ({message?, via?, sync?})
 *
 * The brand book shows a version read-only at /ds/<id>?v=<n> (owner only,
 * routes/design-systems.ts).
 */
const dsv = new Hono<AppBindings>();
type C = Context<AppBindings>;

const UNAVAILABLE = "Could not reach the design system store. Please try again.";

const owner = (c: C): KitOwner | null => {
  const u = c.get("user");
  return u === null || u === undefined ? null : { kind: "user", id: u.id };
};
const signIn = (c: C) => apiError(c, 401, "unauthorized", "Sign in to use design systems: they belong to an aired account.");

async function mine(c: C, o: KitOwner): Promise<DesignSystem | Response> {
  const slug = c.req.param("slug") ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(slug)) return apiError(c, 404, "not_found", "No design system by that name.");
  const s = await getSystem(c.env.DB, o, slug);
  return s ?? apiError(c, 404, "not_found", `You have no design system called "${slug}".`);
}

function versionNumber(c: C, raw: string | undefined): number | Response {
  if (raw === undefined || !/^[1-9][0-9]{0,8}$/.test(raw)) return apiError(c, 400, "invalid_input", "n is a version number, like 3 (the versions list shows them).", { field: "n" });
  return Number(raw);
}

const bookAt = (origin: string, s: DesignSystem, n: number) => `${origin}/ds/${s.id}?v=${n}`;

dsv.get("/api/design-systems/:slug/versions", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  c.header("Cache-Control", "private, no-store");
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const [versions, ent] = await Promise.all([listSystemVersions(c.env.DB, o, s.id), getEntitlements(c.env, o.id)]);
    const origin = siteOrigin(c.env);
    return c.json({
      slug: s.slug,
      current: versions.find((v) => v.current)?.n ?? null,
      versions: versions.map((v) => ({ ...systemVersionOut(v), book_url: bookAt(origin, s, v.n) })),
      keeps: retentionText(ent.paid ? "pro" : "free"),
      editing: s.editing,
    });
  } catch (err) {
    console.error("design system versions failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dsv.get("/api/design-systems/:slug/versions/:n", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  c.header("Cache-Control", "private, no-store");
  const n = versionNumber(c, c.req.param("n"));
  if (n instanceof Response) return n;
  const fromRaw = c.req.query("from");
  let from: number | "current" | null = null;
  if (fromRaw === "current") from = "current";
  else if (fromRaw !== undefined) {
    const m = versionNumber(c, fromRaw);
    if (m instanceof Response) return apiError(c, 400, "invalid_input", 'from is another version number, or "current".', { field: "from" });
    from = m;
  }
  try {
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const got = await getSystemVersion(c.env, o, s.id, n);
    if (got === null) return apiError(c, 404, "not_found", `There's no version ${n} of "${s.slug}" (it may be past what your plan keeps).`, { field: "n" });
    let base: Awaited<ReturnType<typeof getSystemVersion>>;
    if (from === null) base = await previousSystemVersion(c.env, o, s.id, n);
    else {
      const m = from === "current" ? await currentVersionNumber(c.env.DB, o, s.id) : from;
      base = m === null ? null : await getSystemVersion(c.env, o, s.id, m);
      if (base === null) return apiError(c, 404, "not_found", `There's no version ${String(fromRaw)} to compare with.`, { field: "from" });
    }
    const diff = diffSnapshots(base?.snapshot ?? null, got.snapshot);
    return c.json({
      version: { ...systemVersionOut(got.version), book_url: bookAt(siteOrigin(c.env), s, n) },
      system: snapshotOut(got.snapshot),
      diff: { from: base?.version.n ?? null, to: n, summary: diff.summary, changes: diff.changes },
    });
  } catch (err) {
    console.error("design system version read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dsv.post("/api/design-systems/:slug/versions/:n/restore", rateLimit(TIERS.design), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const n = versionNumber(c, c.req.param("n"));
  if (n instanceof Response) return n;
  let b: Record<string, unknown> = {};
  const text = await c.req.text();
  if (text.trim() !== "") {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return apiError(c, 400, "invalid_input", "Send a JSON object, or nothing.", { field: "body" });
      b = parsed as Record<string, unknown>;
    } catch {
      return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
    }
  }
  try {
    if ((await loadUserRecord(c.env.PAGES_KV, o.id)) === null) return signIn(c);
    const s = await mine(c, o);
    if (s instanceof Response) return s;
    const why = codeModeRefusal(s.editing, b.sync);
    if (why !== null) return keptInCode(c, why);
    const change = await changeOf(c, b, { restoredFrom: n, message: `Restored version ${n}` });
    if (change instanceof Response) return change;
    const got = await getSystemVersion(c.env, o, s.id, n);
    if (got === null) return apiError(c, 404, "not_found", `There's no version ${n} of "${s.slug}" (it may be past what your plan keeps).`, { field: "n" });
    const snap = got.snapshot;
    // The content comes back: name and tokens, README, components, logos and
    // other features' parts. The slug, sharing and "kept in code" stay as they are now.
    await updateSystem(c.env.DB, o, s.id, { tokens: snapshotTokens(snap), readme: snap.readme, components: snapshotComponents(snap) });
    const notes: string[] = [];
    for (const variant of ["light", "dark"] as const) {
      const want = snap.logo[variant];
      if ((want?.hash ?? null) === (s.logo[variant]?.hash ?? null)) continue;
      if (want === null) {
        await removeLogo(c.env, o, s.id, variant);
        continue;
      }
      const bytes = await snapshotLogoBytes(c.env, s.id, want);
      if (bytes === null) { notes.push(`The ${variant} logo of version ${n} is no longer stored, so the current one stays.`); continue; }
      await saveLogo(c.env, o, s.id, variant, { type: want.type, bytes, width: want.width, height: want.height });
    }
    for (const [name, value] of Object.entries(snap.extras)) {
      const restore = extrasRestorers.get(name);
      if (restore === undefined) continue;
      try {
        await restore(c.env, o, s.id, value);
      } catch (err) {
        console.error({ event: "ds_extras_restore_failed", system: s.id, part: name, error: String(err) });
        notes.push(`Couldn't put back ${name}.`);
      }
    }
    const rec = await recordSafely(c.env, o, s.id, change, { extras: snap.extras, replaceExtras: true });
    const after = (await getSystem(c.env.DB, o, s.slug)) ?? s;
    return c.json({ system: designSystemFull(siteOrigin(c.env), after), restored_from: n, version: rec?.n ?? null, changed: rec?.created ?? false, notes });
  } catch (err) {
    console.error("design system restore failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

export { dsv as designSystemVersions };
