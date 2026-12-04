import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { generateId } from "@aired/core";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import {
  BRAND_LIMITS,
  DEFAULT_SETTINGS,
  DENSITIES,
  FONTS,
  LOGO_VARIANTS,
  SYSTEM_FONTS,
  brandCss,
  checkLogo,
  fontsHref,
  logoFromBase64,
  logoUrl,
  mergeSettings,
  type BrandKit,
  type LogoRef,
  type LogoVariant,
} from "../lib/brand-kit.ts";
import { loadUserRecord } from "../lib/user-record.ts";
import {
  brandForPublish,
  deleteOwnerKits,
  deleteSystem,
  getDefaultSystem,
  kitOf,
  listSystems,
  logoObject,
  noDefaultChosen,
  removeLogo,
  saveLogo,
  updateSystem,
  type DesignSystem,
  type KitOwner,
} from "../lib/brand-store.ts";
import { renderMarkdownPage } from "../lib/doc-render.ts";
import { applyTokens, defaultTokens } from "../lib/design-system.ts";
import { listFonts, uploadedFamilies } from "../lib/ds-files.ts";
import { changeOf, createDesignSystem, keptInCode } from "./design-systems.ts";
// History and "kept in code" for the brand kit's writes too (lib/ds-versions.ts).
import { codeModeRefusal, recordSafely } from "../lib/ds-versions.ts";

/**
 * The brand kit API (lib/brand-kit.ts, lib/brand-store.ts), kept for the
 * CLIs, agents and dashboards written before design systems: "the brand
 * kit" is the account's default design system (routes/design-systems.ts),
 * read and changed in the brand kit's simple shape (its first theme).
 *
 *   GET    /api/brand                the kit (or null), with CSS variables ready to paste
 *   PUT    /api/brand                change settings; fields left out stay;
 *                                    logo_light / logo_dark as base64 or a data: URI, null removes
 *   DELETE /api/brand                delete the kit and its logos
 *   PUT    /api/brand/logo/:variant  a logo file as the raw body (or JSON {data}); variant light|dark
 *   DELETE /api/brand/logo/:variant
 *   GET    /api/brand/fonts          the fonts a kit may use
 *   GET    /brand/:kit/:variant      a kit's logo, public (it's on published pages)
 *
 * Signed in, any credential (website, CLI, API key, connected AI tool): the
 * kit is always the caller's own. The CSRF header rule for browsers is the
 * API contract's (middleware/api-contract.ts).
 */
const brand = new Hono<AppBindings>();
type C = Context<AppBindings>;

const UNAVAILABLE = "Could not reach the brand kit store. Please try again.";
const KIT_ID = /^[A-Za-z0-9]{8,32}$/;

const owner = (c: C): KitOwner | null => {
  const u = c.get("user");
  return u === null || u === undefined ? null : { kind: "user", id: u.id };
};
const signIn = (c: C) => apiError(c, 401, "unauthorized", "Sign in to use a brand kit: brand kits belong to an aired account.");

/**
 * Whether the caller's account still exists. Account deletion removes the
 * kit rows, then the account's record (routes/me.ts), then sweeps kits again;
 * a write checks before and after, and one that lands after the record is
 * gone removes what it wrote, so no kit outlives its account.
 */
const accountExists = async (c: C, o: KitOwner): Promise<boolean> => (await loadUserRecord(c.env.PAGES_KV, o.id)) !== null;
const gone = async (c: C, o: KitOwner): Promise<Response> => {
  await deleteOwnerKits(c.env, o).catch((err) => console.error("brand kit cleanup after account deletion failed", err));
  return signIn(c);
};
const newKitId = () => generateId(16);

/** The answer when an account has systems but no default: these calls need one. */
const noDefault = async (c: C, o: KitOwner) => {
  const slugs = (await listSystems(c.env.DB, o)).map((s) => s.slug);
  const chosen = await noDefaultChosen(c.env.DB, o);
  return apiError(c, 409, "no_default", `${chosen ? "You chose no default design system" : "There's no default design system"}. Name one with /api/design-systems/<slug> (or set_design_system with slug), or make one the default. Systems: ${slugs.join(", ")}.`, { systems: slugs });
};

/**
 * The default system, making a first one when the account has none: a
 * plain brand kit (no README or components), so the old DELETE /api/brand
 * can still remove it. "no_default" when there are systems and none is the default.
 */
async function defaultOrFirst(c: C, o: KitOwner, name?: string): Promise<DesignSystem | "no_default" | Response> {
  const def = await getDefaultSystem(c.env.DB, o);
  if (def !== null) return def;
  if ((await listSystems(c.env.DB, o)).length > 0) return "no_default";
  // A plain brand kit, as the old API made: no README or components until the owner adds them.
  const fresh = applyTokens(defaultTokens(name ?? DEFAULT_SETTINGS.name), {});
  const made = await createDesignSystem(c, o, { name: name ?? DEFAULT_SETTINGS.name, tokens: fresh.ok ? fresh.tokens : defaultTokens(), readme: null, components: [] });
  if (made instanceof Response) return made;
  return made.system;
}

function logoOut(origin: string, kitId: string, variant: LogoVariant, ref: LogoRef | null) {
  if (ref === null) return null;
  return { url: logoUrl(origin, kitId, variant, ref)!, type: ref.type, bytes: ref.bytes, width: ref.width, height: ref.height };
}

/** A kit as every caller sees it: settings, logo URLs, and the CSS variables block. */
export function kitOut(origin: string, system: DesignSystem | BrandKit) {
  const kit: BrandKit = "tokens" in system ? kitOf(system) : system;
  const slug = "tokens" in system ? system.slug : null;
  const light = logoOut(origin, kit.id, "light", kit.logo.light);
  const dark = logoOut(origin, kit.id, "dark", kit.logo.dark);
  return {
    id: kit.id,
    name: kit.name,
    colors: kit.colors,
    fonts: kit.fonts,
    footer: kit.footer,
    radius: kit.radius,
    density: kit.density,
    logo: { light, dark },
    css: brandCss(kit, { light: light?.url ?? null, dark: dark?.url ?? null }),
    fonts_href: fontsHref([kit.fonts.heading, kit.fonts.body]),
    updated_at: new Date(kit.updatedAt).toISOString(),
    ...(slug !== null ? { slug, book_url: `${origin}/ds/${kit.id}` } : {}),
  };
}

brand.get("/api/brand/fonts", (c) =>
  c.json({
    fonts: Object.entries(FONTS).map(([name, category]) => ({ name, category, source: "google" })),
    system: Object.keys(SYSTEM_FONTS).map((name) => ({ name, category: name.slice(7), source: "system" })),
    densities: DENSITIES,
    limits: { name: BRAND_LIMITS.nameMax, footer: BRAND_LIMITS.footerMax, chart: BRAND_LIMITS.chartMax, radius: BRAND_LIMITS.radiusMax, logo_bytes: BRAND_LIMITS.logoMaxBytes },
  }),
);

brand.get("/api/brand", rateLimit(TIERS.brand), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  c.header("Cache-Control", "private, no-store");
  try {
    const def = await getDefaultSystem(c.env.DB, o);
    const count = def === null ? (await listSystems(c.env.DB, o)).length : undefined;
    return c.json({
      kit: def === null ? null : kitOut(siteOrigin(c.env), def),
      defaults: def === null ? DEFAULT_SETTINGS : undefined,
      ...(count !== undefined && count > 0 ? { note: `No default design system; this account has ${count}. list_design_systems names them.` } : {}),
    });
  } catch (err) {
    console.error("brand kit read failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

brand.put("/api/brand", rateLimit(TIERS.brand), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Send the brand kit as a JSON object.", { field: "body" });
  const b = body as Record<string, unknown>;

  // Logos sent inline are checked before anything is written.
  const logos: Array<[LogoVariant, ReturnType<typeof checkLogo> | null]> = [];
  for (const variant of LOGO_VARIANTS) {
    const v = b[`logo_${variant}`];
    if (v === undefined) continue;
    if (v === null || v === "") { logos.push([variant, null]); continue; }
    if (typeof v !== "string") return apiError(c, 400, "invalid_input", `logo_${variant} must be the image as base64 or a data: URI, or null to remove it.`, { field: `logo_${variant}` });
    const bytes = logoFromBase64(v);
    if (bytes === null) return apiError(c, 400, "invalid_input", `logo_${variant} isn't valid base64 or a data: URI.`, { field: `logo_${variant}` });
    const checked = checkLogo(bytes);
    if (!checked.ok) return apiError(c, 400, "invalid_input", checked.error, { field: `logo_${variant}` });
    logos.push([variant, checked]);
  }

  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const before = await getDefaultSystem(c.env.DB, o);
    const target = before ?? (await defaultOrFirst(c, o, typeof b.name === "string" ? b.name : undefined));
    if (target instanceof Response) return target;
    if (target === "no_default") return noDefault(c, o);
    const why = codeModeRefusal(target.editing, b.sync);
    if (why !== null) return keptInCode(c, why);
    const change = await changeOf(c, b);
    if (change instanceof Response) return change;
    // The system's uploaded font families count as font names (lib/ds-files.ts).
    const uploadedFonts = uploadedFamilies(await listFonts(c.env.DB, target.id).catch(() => []));
    const merged = applyTokens(target.tokens, b, uploadedFonts.length > 0 ? { uploadedFonts } : {});
    if (!merged.ok) return apiError(c, 400, "invalid_input", merged.error, { field: merged.field });
    await updateSystem(c.env.DB, o, target.id, { tokens: merged.tokens });
    for (const [variant, logo] of logos) {
      if (logo === null) await removeLogo(c.env, o, target.id, variant);
      else if (logo.ok) await saveLogo(c.env, o, target.id, variant, logo);
    }
    await recordSafely(c.env, o, target.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    const after = (await getDefaultSystem(c.env.DB, o)) ?? target;
    return c.json({ kit: kitOut(siteOrigin(c.env), after), warnings: merged.warnings, created: before === null });
  } catch (err) {
    console.error("brand kit save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

brand.delete("/api/brand", rateLimit(TIERS.brand), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  try {
    const def = await getDefaultSystem(c.env.DB, o);
    if (def === null) return c.json({ ok: true, cleared: false });
    // A default that is still just a brand kit (no README, no components) goes as before.
    // One that has grown into a design system isn't deleted by an older client's "clear".
    if ((def.readme !== null && def.readme.trim() !== "") || def.components.length > 0) {
      return apiError(c, 409, "design_system", `Your brand kit is now the design system "${def.slug}", with a README and components, so it isn't deleted this way. Delete it with aired brand delete ${def.slug} --yes, DELETE /api/design-systems/${def.slug}, or the dashboard.`, { system: def.slug });
    }
    return c.json({ ok: true, cleared: await deleteSystem(c.env, o, def.id) });
  } catch (err) {
    console.error("brand kit clear failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

const PREVIEW_DECK = `# Quarterly update

Q3 2026 · the numbers and what's next

---

## What we shipped

- Checkout in **two steps** instead of five
- A [new dashboard](#) for account managers
- 14 fixes from customer feedback

> "Support tickets halved." — a retail customer
`;

const PREVIEW_DOC = `# Monthly report

Prepared for Acme Co · 1 December 2026

## Summary

Visits grew **18%** on October, mostly from [search](#). Sign-ups followed, up 11%.

| | October | November |
| --- | ---: | ---: |
| Visits | 24,180 | 28,530 |
| Sign-ups | 612 | 680 |

- [x] Agree December priorities
- [ ] Test a simpler pricing page

> Next month: the pricing page, where most visitors leave.
`;

/**
 * The dashboard's live preview: a sample deck or doc drawn by the real
 * renderer (lib/doc-render.ts) in draft settings, not saved, with the
 * kit's saved logo. The dashboard shows it in a sandboxed frame.
 */
brand.post("/api/brand/preview", rateLimit(TIERS.brand), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
  const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  try {
    const saved = await brandForPublish(c.env, o, true, typeof b.slug === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(b.slug) ? b.slug : null);
    const merged = mergeSettings(saved.kind === "ok" ? saved.render.settings : DEFAULT_SETTINGS, b.settings ?? {});
    if (!merged.ok) return apiError(c, 400, "invalid_input", merged.error, { field: merged.field });
    const deck = b.kind !== "doc";
    const page = renderMarkdownPage(deck ? PREVIEW_DECK : PREVIEW_DOC, {
      deck,
      brand: { settings: merged.settings, logo: saved.kind === "ok" ? saved.render.logo : null, ...(saved.kind === "ok" ? { fonts: saved.render.fonts, typeCss: saved.render.typeCss } : {}) },
    });
    return c.json({ html: page.html, warnings: merged.warnings });
  } catch (err) {
    console.error("brand preview failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

const variantOf = (c: C): LogoVariant | null => {
  const v = c.req.param("variant");
  return v === "light" || v === "dark" ? v : null;
};

brand.put("/api/brand/logo/:variant", rateLimit(TIERS.brand), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const variant = variantOf(c);
  if (variant === null) return apiError(c, 404, "not_found", "The logo variant is light or dark.");
  let bytes: Uint8Array | null;
  if ((c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch (err) {
      if (err instanceof Error && err.name === "BodyLimitError") throw err;
      return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
    }
    const data = typeof body === "object" && body !== null ? (body as Record<string, unknown>).data : undefined;
    bytes = typeof data === "string" ? logoFromBase64(data) : null;
    if (bytes === null) return apiError(c, 400, "invalid_input", "Send the image as the raw body, or JSON {\"data\": \"<base64 or data: URI>\"}.", { field: "data" });
  } else {
    bytes = new Uint8Array(await c.req.arrayBuffer());
  }
  const checked = checkLogo(bytes);
  if (!checked.ok) return apiError(c, checked.error.includes("KB") ? 413 : 415, checked.error.includes("KB") ? "payload_too_large" : "unsupported_media_type", checked.error);
  try {
    if (!(await accountExists(c, o))) return signIn(c);
    const target = await defaultOrFirst(c, o);
    if (target instanceof Response) return target;
    if (target === "no_default") return noDefault(c, o);
    const why = codeModeRefusal(target.editing, c.req.query("sync"));
    if (why !== null) return keptInCode(c, why);
    const change = await changeOf(c, {});
    if (change instanceof Response) return change;
    const after = await saveLogo(c.env, o, target.id, variant, checked);
    await recordSafely(c.env, o, target.id, change);
    if (!(await accountExists(c, o))) return gone(c, o);
    return c.json({ kit: kitOut(siteOrigin(c.env), after ?? target) });
  } catch (err) {
    console.error("brand logo save failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

brand.delete("/api/brand/logo/:variant", rateLimit(TIERS.brand), async (c) => {
  const o = owner(c);
  if (o === null) return signIn(c);
  const variant = variantOf(c);
  if (variant === null) return apiError(c, 404, "not_found", "The logo variant is light or dark.");
  try {
    const def = await getDefaultSystem(c.env.DB, o);
    if (def !== null) {
      const why = codeModeRefusal(def.editing, c.req.query("sync"));
      if (why !== null) return keptInCode(c, why);
    }
    const removed = def === null ? false : await removeLogo(c.env, o, def.id, variant);
    if (def !== null && removed) {
      const change = await changeOf(c, {});
      if (!(change instanceof Response)) await recordSafely(c.env, o, def.id, change);
    }
    const after = def === null ? null : await getDefaultSystem(c.env.DB, o);
    return c.json({ ok: true, removed, kit: after === null ? null : kitOut(siteOrigin(c.env), after) });
  } catch (err) {
    console.error("brand logo remove failed", err);
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/**
 * A kit's logo, for pages and agents that link it. Public: whoever has the
 * link sees the image, as on the pages it's drawn on. Served as an image
 * only, never a document: nosniff, a CSP that runs nothing and sandboxes
 * it, the type from what was checked at upload.
 */
brand.get("/brand/:kit/:variant", async (c) => {
  const kitId = c.req.param("kit");
  const variant = variantOf(c);
  const none = () => new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  if (!KIT_ID.test(kitId) || variant === null) return none();
  let found: Awaited<ReturnType<typeof logoObject>>;
  try {
    found = await logoObject(c.env, kitId, variant);
  } catch (err) {
    console.error("brand logo read failed", err);
    return new Response("Unavailable", { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (found === null) return none();
  // ?v=<hash> names this exact file, so it can be cached for good; without it, briefly.
  const fresh = c.req.query("v") === found.ref.hash;
  return new Response(found.body as BodyInit, {
    headers: {
      "Content-Type": found.ref.type,
      "Cache-Control": fresh ? "public, max-age=31536000, immutable" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Content-Disposition": "inline",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Access-Control-Allow-Origin": "*",
    },
  });
});

export { brand };
