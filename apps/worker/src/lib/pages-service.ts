import { pageBase } from "./pages-origin.ts";
import { canonicalProject } from "./library-store.ts";
import type { Context } from "hono";
import type { AppBindings } from "../types.js";
import { parseRules, rulesOut, type Rules } from "./db-rules.ts";
import { setRules } from "./db-store.ts";
import {
  capTitle,
  extractTitle,
  generateId,
  generateToken,
  hashToken,
  normalizeProject,
  validateHtml,
  verifyToken,
  DEFAULT_TTL,
  MAX_SIZE,
  PRO_MAX_SIZE,
} from "@aired/core";
import type { PageMetadata, PublishBody, UpdateBody } from "@aired/core";
import { loadStats, saveStats } from "./stats.js";
import { detectSpam, SPAM_REJECTION } from "./spam.js";
import { claimUrl } from "./claim-url.js";
import { hashPin } from "./pin-hash.js";
import { readUpdateToken } from "./page-token.js";
import { createPage, loadPage, PlanLimitReached, StorageUnavailable, updatePage, type LoadedPage } from "./page-write.ts";
import { OWNER_REQUIRED_MESSAGE, pageAccess, replaceAllowed } from "./page-options.ts";
import { pageHasResponses } from "./collect-store.ts";
import { billingEnabled, getEntitlements, planLimitError, upgradeUrl, type Entitlements } from "./entitlements.js";
import { siteOrigin } from "./origin.ts";
import { cliPromptText, limitPrompt, promptClickUrl, promptState, recordMark, type LimitPlace } from "./upgrade-prompts.ts";
import { ownerPlanCounts, type PlanCaps } from "./pages-store.ts";
import { ANON_PIN_MESSAGE, SIGN_IN_REQUIRED, anonKeepNote, anonTtl, livePagesMessage, protectedPagesMessage } from "./free-limits.ts";
import { refreshShot } from "./og-render.js";
import { apiError } from "./errors.ts";
import { buildContent, contentFields, type PageContent } from "./page-content.ts";
import { embedUrlFor, type EmbedPage } from "./embed.ts";
import { versionAuthor, type VersionAuthor } from "./page-versions.ts";
import { publishOrigin, publishPoint, type PublishOrigin } from "./publish-source.ts";
import { agentName, claimedAgent } from "./agent-name.ts";
import { countSite, visitSource } from "./site-counts.ts";
import { visitPage } from "./site-visit.ts";
import { brandForPublish, publishWith, systemByIdUnscoped } from "./brand-store.ts";
import { publishKitOwner, systemLevel } from "./design-access.ts";
import { logoUrl } from "./brand-kit.ts";
import { brandAsk, type BrandAsk, type ContentBrand } from "./page-content.ts";
import { fontWeightsOf, tokenVarsFor, typeClassesCss } from "./design-system.ts";
import { fontFaceCss, listFonts, uploadedFamilies } from "./ds-files.ts";
import { componentTags } from "./design-components.ts";
import { loadBundle } from "./design-components-store.ts";
import { pageActor, publishOwner } from "./workspace-access.ts";
import { auditStatement } from "./workspace-store.ts";
import type { Level } from "./workspace-roles.ts";

/**
 * The pages service: the rules every page write and owner read follows,
 * whoever calls. The REST routes (routes/api.ts publish, PUT, PATCH, DELETE
 * and details; the history, check, source, PDF, responses and access
 * routes) call these, and the remote MCP's tools (routes/mcp.ts) call
 * those same routes in-process, signed in or anonymous, so a rule can't
 * differ between the API and the MCP. Storage itself (D1 first, then R2,
 * then the KV cache) is lib/page-write.ts.
 *
 * Each function takes the request's context (caller, bindings, waitUntil)
 * and answers either its result or the error Response to send, in the API's
 * error shape (lib/errors.ts).
 */

type C = Context<AppBindings>;

const CREDENTIALS_UNAVAILABLE = "Could not check this page's credentials. Please try again.";
const STORAGE_FULL = "Service temporarily unavailable — storage write limit reached. Try again later.";

/**
 * The live page and the owner and token hash that count for it, from its D1
 * row (lib/page-write.ts loadPage), never from the KV record, which can be
 * written back stale. A D1 error answers 503: fail closed rather than trust
 * a possibly stale hash.
 */
export async function pageFor(c: C, id: string, route: string): Promise<LoadedPage | Response> {
  try {
    return (await loadPage(c.env, id)) ?? apiError(c, 404, "not_found", "Page not found");
  } catch (err) {
    console.error("pages lookup failed", { route, id, err });
    return apiError(c, 503, "unavailable", CREDENTIALS_UNAVAILABLE);
  }
}

/**
 * The request's JSON body, or the 400 to answer when it isn't JSON. A body
 * sent without Content-Length that runs past the size cap is rethrown, so
 * bodyLimit (middleware/api-contract.ts) answers its 413.
 */
export async function readJson(c: C): Promise<{ body: unknown } | Response> {
  try {
    return { body: await c.req.json() };
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
}

/** A body that failed its schema: `field` names the field when there is one. */
export function invalidInput(c: C, error: string, field: string | null): Response {
  return apiError(c, 400, "invalid_input", error, field !== null ? { field } : {});
}

export const invalidToken = (c: C): Response => apiError(c, 403, "invalid_token", "Invalid update token");

/**
 * No working credential for a page write (PUT, DELETE): 401 when the caller
 * sent nothing at all, 403 when they're signed in but it isn't their page.
 * Same rule as the details and PATCH routes (lib/page-options.ts pageAccess).
 */
export function noCredential(c: C): Response {
  if (c.get("user") !== null) {
    return apiError(c, 403, "not_owner", "This page isn't in your account. Use its update token instead.");
  }
  return apiError(c, 401, "token_required", "Send the page's update_token (in the body or as Authorization: Bearer <update_token>), or sign in as its owner.");
}

/** Whether a write by this caller to a page with this owner (null: anonymous, or a new page) is screened for spam. */
export function spamScreened(c: C, pageOwnerId: number | null): boolean {
  return c.get("user") === null || pageOwnerId === null;
}

/**
 * The spam screen. Signed-in publishers are accountable and skip it, except
 * on an anonymous page, so a clean page can't be swapped for spam; anonymous
 * callers are always screened. Null when the write may go ahead.
 */
export function spamRefusal(c: C, html: string, title: string | null, route: string, pageOwnerId: number | null = null): Response | null {
  if (!spamScreened(c, pageOwnerId)) return null;
  const verdict = detectSpam(html, title);
  if (!verdict.spam) return null;
  console.log({ event: "spam_rejected", route, reason: verdict.reason });
  return apiError(c, 422, "spam_rejected", SPAM_REJECTION);
}

/**
 * The update token a request carries: the body's update_token, else
 * X-Update-Token (for API key callers, whose Authorization holds the key),
 * else a non-key Bearer token.
 */
export function sentUpdateToken(c: C, bodyToken?: unknown): string | null {
  const header = c.req.header("X-Update-Token");
  if (typeof bodyToken === "string" && bodyToken !== "") return bodyToken;
  if (header !== undefined && header.trim() !== "") return header.trim();
  return readUpdateToken(undefined, c.req.header("Authorization"));
}

/** Who is publishing or updating, for the page's history (lib/page-versions.ts). */
export function authorOf(c: C, viaToken: boolean, message?: string, restoredFrom?: number): VersionAuthor {
  return versionAuthor({ viaToken, via: c.get("via") ?? null, userAgent: c.req.header("User-Agent"), message: message ?? null, restoredFrom: restoredFrom ?? null });
}

/** Where this publish came from (lib/publish-source.ts). */
export function originOf(c: C): PublishOrigin {
  return publishOrigin({
    userAgent: c.req.header("User-Agent"),
    via: c.get("via") ?? null,
    sourceHeader: c.req.header("X-Aired-Source"),
    origin: c.req.header("Origin"),
    site: siteOrigin(c.env),
  });
}

/**
 * The AI tool or script behind a publish (lib/agent-name.ts). A person at
 * one of aired's own forms has none, and aired's own clients have one only
 * when they pass it on.
 */
function agentOf(c: C, o: PublishOrigin): string | null {
  if (o.source === "home" || o.source === "viewer" || o.source === "guide" || o.source === "web") return null;
  const header = c.req.header("X-Aired-Agent");
  return o.source === "http" ? agentName({ header, userAgent: c.req.header("User-Agent") }) : claimedAgent(header);
}

/** The site page whose form made this publish, or null when it wasn't one. */
function formPage(o: PublishOrigin): string | null {
  if (o.source === "home") return "home";
  if (o.source === "viewer") return "html-viewer";
  return o.source === "guide" ? visitPage(`/${o.guide}`) : null;
}

/** One more publish today from that page, under the visit that led to it (X-Aired-From, apps/web/app.js). */
async function countFormPublish(c: C, page: string): Promise<void> {
  const raw = c.req.header("X-Aired-From");
  const from = new URLSearchParams((raw ?? "").slice(0, 500));
  // The comparison pages have the form too, and publish as "home": the page itself says which it was.
  const named = visitPage(from.get("page"));
  const source = raw === undefined
    ? "unknown"
    : await visitSource(c.env.DB, { from: from.get("from"), utm: from.get("utm"), ref: from.get("ref") }, new URL(siteOrigin(c.env)).hostname);
  await countSite(c.env.DB, { step: "publish", page: named === "other" ? page : named, source }, Date.now());
}

/**
 * Counts a publish or update by source and OS, after the response: one
 * Analytics Engine point, and on create the page row's source, os and agent,
 * and the site's own form totals. Never fails the publish.
 */
function recordPublish(c: C, id: string, kind: "create" | "update", bytes: number): void {
  try {
    const o = originOf(c);
    c.env.PUBLISHES?.writeDataPoint(publishPoint(o, kind, bytes, c.get("user") != null, Date.now()));
    if (kind === "create") {
      c.executionCtx.waitUntil(
        c.env.DB.prepare("UPDATE pages SET source = ?, os = ? WHERE id = ?").bind(o.source, o.os, id).run()
          .then(() => undefined)
          .catch((err: unknown) => console.error("publish source write failed", { id, err: String(err) })),
      );
      const agent = agentOf(c, o);
      if (agent !== null) {
        c.executionCtx.waitUntil(
          c.env.DB.prepare("UPDATE pages SET agent = ? WHERE id = ?").bind(agent, id).run()
            .then(() => undefined)
            .catch((err: unknown) => console.error("publish agent write failed", { id, err: String(err) })),
        );
      }
      const page = formPage(o);
      if (page !== null) {
        c.executionCtx.waitUntil(
          countFormPublish(c, page).catch((err: unknown) => console.error("site publish count failed", { err: String(err) })),
        );
      }
    }
  } catch (err) {
    console.error("publish source failed", { id, err: String(err) });
  }
}

/** null when this caller may replace the page's content; else the refusal (see replaceAllowed). */
export async function replaceRefusal(c: C, page: LoadedPage): Promise<Response | null> {
  if (page.row.ownerId === null) return null; // anonymous pages can't collect responses
  let hasResponses: boolean;
  try {
    hasResponses = await pageHasResponses(c.env.DB, page.row.id);
  } catch (err) {
    console.error("responses lookup failed before replace", { id: page.row.id, err });
    return apiError(c, 503, "unavailable", "Could not check this page. Please try again.");
  }
  const userId = await pageActor(c, page.row, "edit");
  return replaceAllowed({ ownerId: page.row.ownerId, userId, hasResponses }) ? null : apiError(c, 403, "owner_required", OWNER_REQUIRED_MESSAGE);
}

/**
 * The token or signed-in owner check for owner reads and settings (lib/page-options.ts pageAccess).
 * Signed in, "owner" means the page's owner or, on a team page, anyone with
 * `need` on it (lib/workspace-access.ts): Full access unless the route says less.
 */
export async function ownerAccess(c: C, page: LoadedPage, token: string | null, need: Level = "full") {
  return pageAccess({
    ownerId: page.row.ownerId,
    userId: await pageActor(c, page.row, need),
    tokenSent: token !== null,
    tokenMatches: token !== null && (await verifyToken(token, page.row.tokenHash)),
  });
}

/**
 * What happened to `brand` (a design system: lib/design-system.ts), for the
 * publish answer: applied, or why not. Never refuses the publish: a page
 * without the brand is better than no page, and the answer says how to fix
 * it (and, when the agent must choose, which systems there are).
 */
export type BrandOutcome =
  | { applied: true; kit: string; system: string; theme: string }
  | {
      applied: false;
      reason: "sign_in_required" | "no_brand_kit" | "no_default" | "choose_system" | "not_found" | "unavailable";
      message: string;
      systems?: string[];
    };

/** Content ready to store: the HTML, its sidecar, the title it gets, and the caller's plan (null when anonymous). */
export type PreparedContent = {
  content: PageContent;
  html: string;
  title: string | null;
  ent: Entitlements | null;
  brand?: BrandOutcome;
  /** A multi-file site's file set, already written; the page write makes it live (routes/sites.ts). */
  site?: { set: string };
};

const slugList = (slugs: string[]) => slugs.slice(0, 20).join(", ");

/**
 * The caller's design system for a publish that asked for one: by slug, or
 * the default. Signed-in callers only (systems belong to an account);
 * Markdown gets the logo too, read from R2 once here and carried in the
 * page. With no default, nothing is applied and the answer lists the
 * systems, so the agent can ask the person once and publish again with a
 * slug. A D1 or R2 failure publishes without the brand and says so.
 */
async function brandFor(c: C, ask: BrandAsk, wantsLogo: boolean): Promise<{ brand: ContentBrand | null; outcome: BrandOutcome }> {
  const user = c.get("user");
  const origin = siteOrigin(c.env);
  if (user === null || user === undefined) {
    return { brand: null, outcome: { applied: false, reason: "sign_in_required", message: "Published without a design system: design systems belong to an aired account. Sign in (aired login, or connect aired with an API key) and make one." } };
  }
  try {
    // A team page uses the team's systems and default (Claude's organization default); a personal one, the person's.
    // A ds_<id> reference names a system shared with the caller: people who can edit it may publish with it.
    const ref = ask.slug !== null ? /^ds_([A-Za-z0-9]{8,32})$/.exec(ask.slug) : null;
    let found: Awaited<ReturnType<typeof brandForPublish>>;
    if (ref !== null) {
      const shared = await systemByIdUnscoped(c.env.DB, ref[1]!);
      const level = shared === null ? null : await systemLevel(c, shared);
      found = shared !== null && (level === "edit" || level === "admin") ? await publishWith(c.env, shared, wantsLogo, ask.theme) : { kind: "not_found", slug: ask.slug!, slugs: [] };
    } else found = await brandForPublish(c.env, await publishKitOwner(c, user.id), wantsLogo, ask.slug, ask.theme);
    if (found.kind === "none_saved") {
      return { brand: null, outcome: { applied: false, reason: "no_brand_kit", message: `Published without a design system: this account has none yet. Make one with set_design_system, aired brand create, or at ${origin}/dashboard#brand.` } };
    }
    if (found.kind === "not_found") {
      return { brand: null, outcome: { applied: false, reason: "not_found", systems: found.slugs, message: `Published without a design system: there's none called "${found.slug}". This account has: ${slugList(found.slugs) || "none"}.` } };
    }
    if (found.kind === "no_default") {
      return found.chosen
        ? { brand: null, outcome: { applied: false, reason: "no_default", systems: found.slugs, message: `Published without a design system: the owner chose no default. Name one to use it (brand: "<slug>"): ${slugList(found.slugs)}.` } }
        : { brand: null, outcome: { applied: false, reason: "choose_system", systems: found.slugs, message: `Published without a design system: there's no default. Ask the person which to use, once, then publish again with brand: "<slug>". Systems: ${slugList(found.slugs)}.` } };
    }
    const { system, render, themeId } = found;
    // Uploaded fonts (lib/ds-files.ts): @font-face blocks linking aired's public font URLs (served with CORS).
    const fontFiles = await listFonts(c.env.DB, system.id).catch(() => []);
    const faces = fontFaceCss(system.id, fontFiles, origin);
    const uploadedFonts = uploadedFamilies(fontFiles);
    // Live components: an HTML page gets components.js and components.css by the system's components key,
    // which needs no cookie (the page runs sandboxed). Markdown pages draw no components.
    // (wantsLogo is true for Markdown, which carries its logo inline.)
    const bundle = !wantsLogo ? await loadBundle(c.env.DB, system.id).catch(() => null) : null;
    return {
      brand: {
        ...render,
        ...(uploadedFonts.length > 0 ? { uploadedFonts } : {}),
        ...(faces !== "" ? { typeCss: { doc: faces + (render.typeCss?.doc ?? ""), deck: faces + (render.typeCss?.deck ?? "") } } : {}),
        logoUrls: { light: logoUrl(origin, system.id, "light", system.logo.light), dark: logoUrl(origin, system.id, "dark", system.logo.dark) },
        vars: faces + tokenVarsFor(system.tokens, themeId) + typeClassesCss(system.tokens),
        fontWeights: fontWeightsOf(system.tokens),
        system: system.slug,
        ...(bundle !== null && bundle.js !== null ? { components: componentTags(origin, bundle.serveKey) } : {}),
      },
      outcome: { applied: true, kit: system.tokens.name, system: system.slug, theme: themeId },
    };
  } catch (err) {
    console.error("design system read failed on publish", { err: String(err) });
    return { brand: null, outcome: { applied: false, reason: "unavailable", message: "Published without the design system: it couldn't be read just now. Publish again to apply it." } };
  }
}

/**
 * A publish or update's content, rendered (Markdown, decks: lib/page-content.ts)
 * and checked against the caller's plan size limit. A signed-in free user
 * whose page would fit on Pro gets a 402 upgrade prompt when billing is on;
 * everyone else gets the size error as a 400. The title is the one sent,
 * else the Markdown's, else the HTML's <title>, cut to 200 characters.
 */
export async function prepareContent(c: C, data: PublishBody | UpdateBody, update: { id: string } | null = null): Promise<PreparedContent | Response> {
  const ask = brandAsk(data);
  const branding = ask !== null ? await brandFor(c, ask, typeof data.markdown === "string") : null;
  const content = buildContent(data, branding?.brand ?? null);
  const html = content.html;
  const user = c.get("user");
  // The plan that counts: for a new page, the publishing workspace's (the
  // person's, or the acting team's); for an update, a team page's own team's
  // whatever the request's workspace header says, else the caller's as before.
  let planOwner: number | null = null;
  if (user !== null && update === null) {
    const owner = await publishOwner(c);
    if (owner instanceof Response) return owner;
    planOwner = owner.ownerId ?? user.id;
  } else if (user !== null) {
    const row = await c.env.DB.prepare("SELECT owner_id FROM pages WHERE id = ?").bind(update!.id).first<{ owner_id: number | null }>().catch(() => null);
    planOwner = row !== null && row.owner_id !== null && row.owner_id < 0 ? row.owner_id : user.id;
  }
  const ent = user !== null ? await getEntitlements(c.env, planOwner) : null;
  const maxBytes = ent !== null ? ent.maxBytes : MAX_SIZE;
  const validation = validateHtml(html, maxBytes);
  if (!validation.ok) {
    if (ent !== null && ent.plan === "free" && billingEnabled(c.env)) {
      const size = new TextEncoder().encode(html).byteLength;
      if (size > maxBytes && size <= PRO_MAX_SIZE) return c.json(planLimitError("page_size", siteOrigin(c.env)), 402);
    }
    return apiError(c, 400, "invalid_html", validation.error);
  }
  const title = capTitle(data.title) ?? capTitle(content.title) ?? capTitle(extractTitle(html));
  return { content, html, title, ent, ...(branding !== null ? { brand: branding.outcome } : {}) };
}

/**
 * The `upgrade` key for a successful publish/update response: only a signed-in
 * free-plan caller with billing on sees the offer to remove the badge.
 */
function upgradeHint(c: C, ent: Entitlements | null): { upgrade: { reason: "badge"; url: string } } | Record<string, never> {
  if (ent === null || ent.plan !== "free" || !billingEnabled(c.env)) return {};
  return { upgrade: { reason: "badge", url: upgradeUrl(siteOrigin(c.env), "publish") } };
}

/**
 * The Free plan's page limits (lib/free-limits.ts), for a signed-in owner
 * about to have one more page that never expires and/or one more with a
 * PIN. Null when it may; else the 402, which is that limit's upgrade prompt
 * (lib/upgrade-prompts.ts limitPrompt). Only with billing on, like every
 * upgrade prompt: with billing off no one could buy their way past it. A
 * D1 error answers 503 rather than let the page through unchecked.
 */
export async function planPageRefusal(
  c: C,
  ownerId: number,
  want: { permanent: boolean; protected: boolean },
  ent?: Entitlements | null,
): Promise<Response | null> {
  const caps = await planCaps(c, ownerId, want, ent);
  if (caps === null) return null;
  let counts: { permanent: number; protected: number };
  try {
    counts = await ownerPlanCounts(c.env.DB, ownerId, Date.now());
  } catch (err) {
    console.error("plan page count failed", { ownerId, err: String(err) });
    return apiError(c, 503, "unavailable", "Could not check your plan's page limits. Please try again.");
  }
  const full = (caps.protectedPages !== null && counts.protected >= caps.protectedPages) || (caps.livePages !== null && counts.permanent >= caps.livePages);
  return full ? capRefusal(c, caps, counts) : null;
}

/**
 * The caps a write must hold inside itself (lib/pages-store.ts PlanCaps):
 * for a Free account with billing on, the limits of the kinds this write
 * adds. Null when nothing is capped. The count above (planPageRefusal)
 * gives the clear answer; the write's own guard is what holds when many
 * requests arrive at once.
 */
export async function planCaps(c: C, ownerId: number, want: { permanent: boolean; protected: boolean }, ent?: Entitlements | null): Promise<PlanCaps | null> {
  if ((!want.permanent && !want.protected) || !billingEnabled(c.env)) return null;
  const plan = ent ?? (await getEntitlements(c.env, ownerId));
  const livePages = want.permanent ? plan.livePages : null;
  const protectedPages = want.protected ? plan.protectedPages : null;
  return livePages === null && protectedPages === null ? null : { ownerId, livePages, protectedPages };
}

/**
 * The 402 for a write its caps stopped: which limit (a PIN past the 3
 * first, then pages that never expire), as that limit's upgrade prompt
 * (lib/upgrade-prompts.ts limitPrompt).
 */
export async function capRefusal(c: C, caps: PlanCaps, counts?: { permanent: number; protected: number }): Promise<Response> {
  const have = counts ?? (await ownerPlanCounts(c.env.DB, caps.ownerId, Date.now()).catch(() => null));
  const pinHit = caps.protectedPages !== null && (caps.livePages === null || (have !== null && have.protected >= caps.protectedPages));
  const hit: { place: LimitPlace; limit: number; message: string } = pinHit
    ? { place: "protected_pages", limit: caps.protectedPages!, message: protectedPagesMessage(caps.protectedPages!) }
    : { place: "live_pages", limit: caps.livePages!, message: livePagesMessage(caps.livePages!) };
  const url = await limitPrompt(c.env.DB, caps.ownerId, hit.place, siteOrigin(c.env), Date.now());
  return c.json({ ...planLimitError(hit.place, siteOrigin(c.env)), error: hit.message, upgrade_url: url, max: hit.limit }, 402);
}

/** The refusal for a PIN on a page without an account: sign in first. */
export const anonPinRefusal = (c: C): Response => apiError(c, 403, SIGN_IN_REQUIRED, ANON_PIN_MESSAGE, { field: "pin" });

/**
 * A new page from a publish: its id and update token, its expiry (signed-in
 * publishers default to permanent; an explicit `permanent: false` or a `ttl`
 * opts back into expiring; without an account, 30 days at most:
 * lib/free-limits.ts), PIN hash and view limit, then storage. Answers
 * the publish response. A PIN needs an account, and a Free account's
 * page limits are checked here (planPageRefusal).
 */
export async function createFromPublish(
  c: C,
  data: PublishBody,
  prepared: PreparedContent,
  route: string,
  /** Who may open it, carried over as stored (a duplicate keeps its original's PIN hash or "only these people"). */
  carry: { pinHash?: string | null; access?: "people" | null; id?: string } = {},
): Promise<Response> {
  const spam = spamRefusal(c, prepared.html, prepared.title, route);
  if (spam !== null) return spam;
  // Personal, or the acting team workspace (lib/workspace-access.ts): Viewers can't publish there.
  const owner = await publishOwner(c);
  if (owner instanceof Response) return owner;
  const { ttl, pin, reads, permanent, project, message } = data;
  const { content, html, ent } = prepared;
  const user = c.get("user");
  const origin = pageBase(c.env, new URL(c.req.url).origin);

  // aired.db rules at publish time (lib/db-rules.ts): checked before
  // anything is written; only a signed-in owner's page has a database.
  const dbRulesRaw = (data as Record<string, unknown>).db_rules;
  let dbRules: Rules | null = null;
  if (dbRulesRaw !== undefined && dbRulesRaw !== null) {
    if (user === null) return apiError(c, 400, "invalid_input", "db_rules need a signed-in owner: only pages published from an aired account have a database.", { field: "db_rules" });
    const parsed = parseRules(dbRulesRaw, (ent ?? (await getEntitlements(c.env, owner.ownerId ?? user.id))).db.rules);
    if (!parsed.ok) return apiError(c, 400, "invalid_input", parsed.error, { field: "db_rules" });
    dbRules = parsed.rules;
  }

  const wantsPin = (typeof pin === "string" && pin.length > 0) || (typeof carry.pinHash === "string" && carry.pinHash !== "");
  // No password without an account (lib/free-limits.ts): sign in first.
  if (user === null && wantsPin) return anonPinRefusal(c);
  const anon = user === null ? anonTtl({ ttl, permanent }) : null;
  const isPermanent = anon === null && (permanent === true || (permanent !== false && (typeof ttl !== "number" || ttl <= 0)));
  let caps: PlanCaps | null = null;
  if (user !== null) {
    const refusal = await planPageRefusal(c, user.id, { permanent: isPermanent, protected: wantsPin }, ent);
    if (refusal !== null) return refusal;
    caps = await planCaps(c, user.id, { permanent: isPermanent, protected: wantsPin }, ent);
  }

  // A site's files are written under its id before the page is (routes/sites.ts).
  const id = carry.id ?? generateId();
  const token = generateToken();
  const tokenHash = await hashToken(token);
  const ttlSeconds = isPermanent ? null : anon !== null ? anon.ttlSeconds : typeof ttl === "number" && ttl > 0 ? Math.floor(ttl) : DEFAULT_TTL;
  const now = new Date();
  const expiresAt = ttlSeconds !== null ? new Date(now.getTime() + ttlSeconds * 1000).toISOString() : null;

  const metadata: PageMetadata = {
    id,
    title: prepared.title,
    size: new TextEncoder().encode(html).byteLength,
    tokenHash,
    // Stored as a salted PBKDF2 hash (lib/pin-hash.ts), never as typed.
    pin: typeof pin === "string" && pin.length > 0 ? await hashPin(pin) : null,
    // A duplicate keeps its original's PIN, already hashed.
    ...(carry.pinHash !== undefined ? { pin: carry.pinHash } : {}),
    reads: typeof reads === "number" && reads > 0 ? Math.floor(reads) : null,
    readCount: 0,
    permanent: isPermanent,
    createdAt: now.toISOString(),
    expiresAt,
    ownerId: owner.ownerId,
    ...(owner.createdBy !== null ? { createdBy: owner.createdBy } : {}),
    // A name the owner already has in another case is that project (lib/library-store.ts).
    project: await canonicalProject(c.env.DB, owner.ownerId, normalizeProject(project)),
    ...(carry.access === "people" ? { access: "people" as const } : {}),
    // Installable as an app while it's public (lib/app-install.ts): on for
    // every page published from now on; pages from before stay off.
    installable: true,
  };

  // D1 row, R2 HTML and KV cache record, or nothing (lib/page-write.ts).
  let htmlObj: R2Object | null;
  try {
    // The caps are held in the insert itself: requests at the same moment can't all pass.
    htmlObj = await createPage(c.env, metadata, html, now.getTime(), content.sidecar, authorOf(c, false, message), caps, prepared.site ?? null);
  } catch (err) {
    if (err instanceof PlanLimitReached && caps !== null) return capRefusal(c, caps);
    if (err instanceof StorageUnavailable) {
      console.error("publish storage write failed", { id, err: err.message });
      return apiError(c, 503, "storage_unavailable", STORAGE_FULL);
    }
    throw err;
  }

  if (dbRules !== null && user !== null && Object.keys(dbRules).length > 0) {
    try {
      await setRules(c.env.DB, id, owner.ownerId ?? user.id, dbRules, now.getTime());
    } catch (err) {
      console.error("db rules write failed on publish", { id, err: String(err) });
      return apiError(c, 503, "storage_unavailable", "The page was published, but its database rules couldn't be saved. Set them with PUT /api/pages/" + id + "/db/rules.");
    }
  }

  // A team page's publish goes in its workspace's audit log (lib/workspace-store.ts).
  if (owner.ownerId !== null && owner.ownerId < 0) {
    c.executionCtx.waitUntil(
      auditStatement(c.env.DB, { workspaceId: -owner.ownerId, at: now.getTime(), actorId: user?.id ?? null, action: "page.published", targetType: "page", targetId: id, detail: prepared.title !== null ? { title: prepared.title } : undefined })
        .run().then(() => undefined).catch((err: unknown) => console.error("audit write failed", { id, err: String(err) })),
    );
  }
  // The publish counter and the link-preview screenshot, after the response (lib/og-render.ts).
  c.executionCtx.waitUntil(
    (async () => {
      const stats = await loadStats(c.env.PAGES_KV);
      stats.publishes += 1;
      await saveStats(c.env.PAGES_KV, stats);
    })().catch(() => {}),
  );
  c.executionCtx.waitUntil(refreshShot(c.env, id, metadata, html, htmlObj?.etag ?? null, { replacing: false }));
  recordPublish(c, id, "create", metadata.size);

  return c.json({
    id,
    url: `${origin}/p/${id}`,
    update_token: token,
    expiresAt,
    version: 1,
    ...contentFields(new URL(c.req.url).origin, id, content.sidecar),
    ...embedField(origin, id, metadata),
    ...(dbRules !== null && Object.keys(dbRules).length > 0 ? { db: { on: true, rules: rulesOut(dbRules) } } : {}),
    // Anonymous creates get a link to attach the page to an account later,
    // and the line saying why: 30 days at most without one.
    ...(user === null ? { claim_url: claimUrl(siteOrigin(c.env), id, token), expiry_note: anonKeepNote(anon?.capped === true) } : {}),
    ...(prepared.brand !== undefined ? { brand: prepared.brand } : {}),
    ...upgradeHint(c, ent),
    ...(await cliPrompt(c, ent)),
  });
}

/**
 * The CLI's once-a-day line after a publish (lib/upgrade-prompts.ts). Only
 * when the CLI asked (X-Aired-Prompt: cli, which it sends only when it will
 * print the line: a terminal, not --json, not turned off), for a signed-in
 * Free account with billing on that hasn't had it today. Showing it is
 * recorded here, so the day's cap holds across machines. A failure leaves
 * the publish answer as it was.
 */
async function cliPrompt(c: C, ent: Entitlements | null): Promise<{ prompt: { place: "cli"; text: string; url: string } } | Record<string, never>> {
  const user = c.get("user");
  if (c.req.header("X-Aired-Prompt") !== "cli" || user === null || ent === null || ent.plan !== "free" || !billingEnabled(c.env)) return {};
  try {
    const now = Date.now();
    if (!(await promptState(c.env.DB, user.id, now)).cli.show) return {};
    if (!(await recordMark(c.env.DB, user.id, "cli", "shown", now))) return {};
    return { prompt: { place: "cli", text: cliPromptText(), url: promptClickUrl(siteOrigin(c.env), "cli") } };
  } catch (err) {
    console.error({ event: "upgrade_funnel_write_failed", step: "cli_prompt", error: String(err) });
    return {};
  }
}

/**
 * New content for a page the caller may write (by its update token or as
 * its signed-in owner, checked by the route): the responses rule, the spam
 * screen, then storage, keeping what it replaces as a version. Both ways of
 * updating answer through this: POST /api/publish with id and update_token,
 * and PUT /api/pages/:id. `token` is the update token used, echoed back;
 * null when the signed-in owner wrote without one.
 */
export async function replaceContent(
  c: C,
  page: LoadedPage,
  prepared: PreparedContent,
  opts: { token: string | null; message?: string; route: string },
): Promise<Response> {
  const refusal = await replaceRefusal(c, page);
  if (refusal !== null) return refusal;
  const spam = spamRefusal(c, prepared.html, prepared.title, opts.route, page.row.ownerId);
  if (spam !== null) return spam;

  const id = page.row.id;
  const { content, html } = prepared;
  const author = authorOf(c, opts.token !== null, opts.message);
  const { metadata: updated, expiresAt, htmlEtag, version } = await updatePage(c.env, page, html, prepared.title, Date.now(), content.sidecar, author, prepared.site ?? null);
  // Link-preview screenshot, after the response (lib/og-render.ts).
  c.executionCtx.waitUntil(refreshShot(c.env, id, updated, html, htmlEtag, { replacing: true }));
  recordPublish(c, id, "update", new TextEncoder().encode(html).byteLength);

  const origin = pageBase(c.env, new URL(c.req.url).origin);
  return c.json({
    id,
    url: `${origin}/p/${id}`,
    ...(opts.token !== null ? { update_token: opts.token } : {}),
    expiresAt,
    ...(version !== null ? { version } : {}),
    ...contentFields(new URL(c.req.url).origin, id, content.sidecar),
    ...embedField(origin, id, updated),
    ...(prepared.brand !== undefined ? { brand: prepared.brand } : {}),
    ...upgradeHint(c, prepared.ent),
  });
}

/** embed_url on a publish or update answer, when the page can be embedded (lib/embed.ts). */
function embedField(origin: string, id: string, page: EmbedPage): { embed_url?: string } {
  const url = embedUrlFor(origin, id, page, Date.now());
  return url === null ? {} : { embed_url: url };
}
