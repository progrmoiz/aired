import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { getSystemById, removeLogo, saveLogo, updateSystem, type DesignSystem, type KitOwner } from "../lib/brand-store.ts";
import { planIdOf } from "../lib/kit-owner.ts";
import { levelAtLeast, type SystemLevel } from "../lib/design-people.ts";
import { accountExists, actor, signIn, target } from "./design-target.ts";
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
import { changeOf, designSystemFull, keptInCode } from "./design-systems.ts";

/**
 * A design system's history (lib/ds-versions.ts), signed in, for anyone who
 * may open the system (routes/design-target.ts): viewers read it (without
 * who made each change), editors restore:
 *
 *   GET  /api/design-systems/:slug/versions              every version, newest first
 *   GET  /api/design-systems/:slug/versions/:n           one: the system as it was, and what changed
 *                                                        (from the version before, or ?from=<m>)
 *   POST /api/design-systems/:slug/versions/:n/restore   put it back as a new version
 *                                                        ({message?, via?, sync?})
 *
 * The brand book shows a version read-only at /ds/<id>?v=<n> (people who
 * can edit it, routes/design-target.ts book).
 */
const dsv = new Hono<AppBindings>();
type C = Context<AppBindings>;

const UNAVAILABLE = "Could not reach the design system store. Please try again.";

/** The system the path names and the caller's level (routes/design-target.ts): reading history needs view, restoring edit. */
async function system(c: C, need: SystemLevel): Promise<{ s: DesignSystem; o: KitOwner; level: SystemLevel } | Response> {
  const a = await actor(c);
  if (a instanceof Response) return a;
  const t = await target(c, a, need);
  return t instanceof Response ? t : { s: t.system, o: t.owner, level: t.level };
}

/** Who made a version is shown to people who can edit the system; viewers see when and how, not who. */
const versionFor = (level: SystemLevel, v: Record<string, unknown>) => (levelAtLeast(level, "edit") ? v : { ...v, by: null });

function versionNumber(c: C, raw: string | undefined): number | Response {
  if (raw === undefined || !/^[1-9][0-9]{0,8}$/.test(raw)) return apiError(c, 400, "invalid_input", "n is a version number, like 3 (the versions list shows them).", { field: "n" });
  return Number(raw);
}

const bookAt = (origin: string, s: DesignSystem, n: number) => `${origin}/ds/${s.id}?v=${n}`;

dsv.get("/api/design-systems/:slug/versions", rateLimit(TIERS.design), async (c) => {
  c.header("Cache-Control", "private, no-store");
  try {
    const t = await system(c, "view");
    if (t instanceof Response) return t;
    const { s, o, level } = t;
    const [versions, ent] = await Promise.all([listSystemVersions(c.env.DB, o, s.id), getEntitlements(c.env, planIdOf(o))]);
    const origin = siteOrigin(c.env);
    return c.json({
      slug: s.slug,
      current: versions.find((v) => v.current)?.n ?? null,
      versions: versions.map((v) => versionFor(level, { ...systemVersionOut(v), book_url: bookAt(origin, s, v.n) })),
      keeps: retentionText(ent.paid ? "pro" : "free"),
      editing: s.editing,
    });
  } catch (err) {
    console.error("design system versions failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dsv.get("/api/design-systems/:slug/versions/:n", rateLimit(TIERS.design), async (c) => {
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
    const t = await system(c, "view");
    if (t instanceof Response) return t;
    const { s, o, level } = t;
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
      version: versionFor(level, { ...systemVersionOut(got.version), book_url: bookAt(siteOrigin(c.env), s, n) }),
      system: snapshotOut(got.snapshot),
      diff: { from: base?.version.n ?? null, to: n, summary: diff.summary, changes: diff.changes },
    });
  } catch (err) {
    console.error("design system version read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

dsv.post("/api/design-systems/:slug/versions/:n/restore", rateLimit(TIERS.design), async (c) => {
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
    if (!(await accountExists(c))) return signIn(c);
    const t = await system(c, "edit");
    if (t instanceof Response) return t;
    const { s, o } = t;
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
    const after = (await getSystemById(c.env.DB, o, s.id)) ?? s;
    return c.json({ system: designSystemFull(siteOrigin(c.env), after), restored_from: n, version: rec?.n ?? null, changed: rec?.created ?? false, notes });
  } catch (err) {
    console.error("design system restore failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

export { dsv as designSystemVersions };
