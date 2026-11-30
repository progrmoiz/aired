import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { capTitle, extractTitle, generateId, parseBody, publishBody, verifyToken, MAX_SIZE } from "@aired/core";
import { publishRateLimit, rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { authorizePageWrite } from "../lib/claim-decision.js";
import { apiError } from "../lib/errors.ts";
import { billingEnabled, getEntitlements, upgradeUrl, type Entitlements } from "../lib/entitlements.ts";
import { siteOrigin } from "../lib/origin.ts";
import { detectSpam, SPAM_REJECTION } from "../lib/spam.js";
import {
  createFromPublish,
  invalidInput,
  invalidToken,
  noCredential,
  ownerAccess,
  pageFor,
  replaceContent,
  replaceRefusal,
  sentUpdateToken,
  spamScreened,
  type PreparedContent,
} from "../lib/pages-service.ts";
import type { LoadedPage } from "../lib/page-write.ts";
import { SITE_LIMITS, type SiteLimits } from "../lib/site-limits.ts";
import { extensionOf, isHtmlPath, vetSiteFiles, type SiteProblem, type SkippedFile } from "../lib/site-files.ts";
import { planZip, unpackZip, type ZipPlan } from "../lib/site-unzip.ts";
import { filesFromMap, optionsFromHeader, pickOptions, SITE_JSON_MAX_BYTES } from "../lib/site-input.ts";
import { rewriteCss, rewriteHtml, siteIndex } from "../lib/site-rewrite.ts";
import { dropSet, dropSets, newSetId, readListing, setOf, SetWriter, STALE_SET_MS } from "../lib/site-store.ts";

/**
 * Multi-file sites: a folder or .zip (index.html plus CSS, JS, images,
 * fonts and other pages) published as one link (lib/site-files.ts has the
 * rules, lib/site-store.ts the storage, routes/site-serve.ts the serving).
 *
 *   POST /api/sites              a new site
 *   PUT  /api/pages/:id/site     new files for a page (site or not), by its
 *                                update token or as its signed-in owner
 *   GET  /api/pages/:id/files    the live file list, for the owner
 *
 * The body is a zip (application/zip, options as base64url JSON in
 * X-Aired-Options), a form (site=@site.zip, options=JSON), or JSON with a
 * `files` map of path to text or { base64 } (lib/site-input.ts).
 *
 * The site is checked before anything is written: names, types, the plan's
 * file count and sizes, an index.html at the top (a zip's central directory
 * says all of that without unpacking). Then each file is unpacked, has its
 * root-relative links made relative (lib/site-rewrite.ts), is spam-screened
 * if it's a page and the caller is, and goes to R2 under a new set id. Only
 * then is the page created or updated, through the same service as any
 * publish (lib/pages-service.ts): token rules, the responses rule, history,
 * the link preview, and the write of index.html that makes the new set
 * live. If that refuses, the set is deleted again; if it succeeds, the old
 * set is.
 *
 * Only .ts imports and type imports beyond the routes it shares, so the
 * HTTP tests run it with app.request().
 */
const sites = new Hono<AppBindings>();

type C = Context<AppBindings>;

type Incoming =
  | { kind: "zip"; zip: Uint8Array; options: Record<string, unknown> }
  | { kind: "files"; files: unknown; options: Record<string, unknown> };

/** The most a zip upload may be for these limits: the site's size, plus room for zip headers and the form around it. */
export const zipBodyCap = (limits: SiteLimits) => limits.bytes + 2 * 1024 * 1024;
/** The same for a JSON files map: base64 makes binary a third bigger. */
export const jsonBodyCap = (limits: SiteLimits) => Math.min(SITE_JSON_MAX_BYTES, Math.ceil((limits.bytes * 4) / 3) + 1024 * 1024);

/** A body over the caller's plan: 402 when Pro would take it and they can upgrade, else 413. Checked before it's read. */
class OverCap {
  readonly length: number;
  readonly json: boolean;
  constructor(length: number, json: boolean) {
    this.length = length;
    this.json = json;
  }
}

/**
 * Reads the request in whichever of the three forms it came. A body over
 * the caller's plan (by Content-Length, or as it's read) is refused before
 * any of it is parsed; the route's bodyLimit holds every plan's ceiling.
 */
async function readIncoming(c: C, limits: SiteLimits): Promise<Incoming | OverCap | Response> {
  const type = (c.req.header("Content-Type") ?? "").toLowerCase();
  const declared = Number(c.req.header("Content-Length") ?? "0");
  if (type.startsWith("application/json")) {
    if (declared > jsonBodyCap(limits)) return new OverCap(declared, true);
    const text = await c.req.text();
    if (text.length > jsonBodyCap(limits)) return new OverCap(text.length, true);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
    return { kind: "files", files: (body as Record<string, unknown>).files, options: pickOptions(body) };
  }
  if (declared > zipBodyCap(limits)) return new OverCap(declared, false);
  if (type.startsWith("multipart/form-data")) {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch (err) {
      if (err instanceof Error && err.name === "BodyLimitError") throw err;
      return apiError(c, 400, "invalid_input", "The form couldn't be read.");
    }
    const file = (form.get("site") ?? form.get("zip") ?? form.get("file")) as File | string | null;
    if (file === null || typeof file === "string") return apiError(c, 400, "invalid_input", "Send the zip as the form's `site` file (curl -F site=@site.zip).", { field: "site" });
    let options: Record<string, unknown> = {};
    const raw = form.get("options");
    if (typeof raw === "string" && raw.trim() !== "") {
      try {
        options = pickOptions(JSON.parse(raw));
      } catch {
        return apiError(c, 400, "invalid_input", "options must be JSON.", { field: "options" });
      }
    }
    if (file.size > zipBodyCap(limits)) return new OverCap(file.size, false);
    return { kind: "zip", zip: new Uint8Array(await file.arrayBuffer()), options };
  }
  if (type === "" || type.startsWith("application/zip") || type.startsWith("application/x-zip") || type.startsWith("application/octet-stream")) {
    const options = optionsFromHeader(c.req.header("X-Aired-Options"));
    if (typeof options === "string") return apiError(c, 400, "invalid_input", options);
    const zip = new Uint8Array(await c.req.arrayBuffer());
    if (zip.byteLength > zipBodyCap(limits)) return new OverCap(zip.byteLength, false);
    return { kind: "zip", zip, options };
  }
  return apiError(c, 415, "unsupported_media_type", "Send a zip (Content-Type: application/zip), a form with the zip as `site`, or JSON with a `files` map.");
}

/** A site that didn't fit: the plan's 402 when Pro would take it and the caller can upgrade, else the problem. */
function refuse(c: C, problem: SiteProblem, ent: Entitlements | null, fitsPro: () => boolean): Response {
  const limit = problem.code === "site_too_large" || problem.code === "too_many_files";
  if (limit && ent !== null && ent.plan === "free" && billingEnabled(c.env) && fitsPro()) {
    return c.json(
      { error: "This needs Pro", code: "plan_limit", limit: problem.code === "too_many_files" ? "site_files" : "site_size", message: problem.message, upgrade_url: upgradeUrl(siteOrigin(c.env), "site") },
      402,
    );
  }
  return apiError(c, limit ? 413 : 400, problem.code, problem.message, problem.path !== undefined ? { path: problem.path } : {});
}

class SpamFound extends Error {}

/** A file inside the site that isn't what it says: a .lottie whose zip holds what a site can't. */
class BadFile extends Error {
  readonly problem: SiteProblem;
  constructor(problem: SiteProblem) {
    super(problem.message);
    this.problem = problem;
  }
}

const dec = new TextDecoder();
const enc = new TextEncoder();

/**
 * One file on its way to R2: root-relative links made relative in pages and
 * stylesheets (kept as uploaded if that would more than double it), and
 * pages spam-screened when the caller is.
 */
function fileStore(writer: SetWriter, has: ReadonlySet<string>, limits: SiteLimits, screened: boolean, entry: { html: string | null }) {
  return async (path: string, bytes: Uint8Array, contentType: string) => {
    let out = bytes;
    const html = isHtmlPath(path);
    // SVG and XML can be documents with links and scripts of their own: screened like pages.
    const ext = extensionOf(path);
    // A .lottie is a zip: its entries go through the same rules as a site's (no programs, no
    // climbing paths, no symlinks), without needing an index.html.
    if (ext === "lottie") {
      const inner = planZip(bytes, { files: limits.files, bytes: limits.fileBytes, fileBytes: limits.fileBytes }, { requireIndex: false });
      if (!inner.ok) throw new BadFile({ code: inner.problem.code === "file_type_not_allowed" ? "file_type_not_allowed" : "invalid_zip", message: `${path}: ${inner.problem.message}`, path });
    }
    if (screened && (ext === "svg" || ext === "xml") && detectSpam(dec.decode(bytes), null).spam) throw new SpamFound();
    if (html || extensionOf(path) === "css") {
      const text = dec.decode(bytes);
      const rewritten = html ? rewriteHtml(text, path, has) : rewriteCss(text, path, has);
      if (rewritten !== text) {
        const next = enc.encode(rewritten);
        if (next.byteLength <= limits.fileBytes && next.byteLength <= bytes.byteLength * 2 + 1024) out = next;
      }
      if (html && screened && detectSpam(text, null).spam) throw new SpamFound();
      if (path === "index.html") entry.html = out === bytes ? text : rewritten;
    }
    await writer.add(path, out, contentType);
  };
}

async function publishSite(c: C, existingId: string | null): Promise<Response> {
  const user = c.get("user");
  const ent = user ? await getEntitlements(c.env, user.id) : null;
  const limits = ent?.sites ?? SITE_LIMITS.free;

  // An update's page and credentials are checked before the body is read: the
  // token comes in X-Update-Token or Authorization: Bearer, never the body.
  let page: LoadedPage | null = null;
  let token: string | null = null;
  if (existingId !== null) {
    const found = await pageFor(c, existingId, "site_update");
    if (found instanceof Response) return found;
    page = found;
    token = sentUpdateToken(c);
    const sent = token;
    const auth = await authorizePageWrite({
      ownerId: page.row.ownerId,
      tokenHash: page.row.tokenHash,
      token: sent,
      userId: user?.id ?? null,
      allowSession: true,
      matches: (hash) => verifyToken(sent as string, hash),
    });
    if (!auth.ok) return auth.reason === "bad_token" ? invalidToken(c) : noCredential(c);
    if (!auth.viaToken) token = null;
    const refusal = await replaceRefusal(c, page);
    if (refusal !== null) return refusal;
  }

  const incoming = await readIncoming(c, limits);
  if (incoming instanceof Response) return incoming;
  if (incoming instanceof OverCap) {
    const pro = incoming.json ? jsonBodyCap(SITE_LIMITS.pro) : zipBodyCap(SITE_LIMITS.pro);
    return refuse(c, { code: "site_too_large", message: `The upload is over ${Math.round((incoming.json ? jsonBodyCap(limits) : zipBodyCap(limits)) / 1024 / 1024)} MB, more than this plan's sites can be.` }, ent, () => incoming.length <= pro);
  }
  const options = incoming.options;

  // The options, checked as a publish's are (the HTML is filled in once index.html is read).
  const parsed = parseBody(publishBody, { ...options, html: "<!doctype html>", update_token: undefined });
  if (!parsed.ok) return invalidInput(c, parsed.error, parsed.field);

  // Everything about the site that can be known before unpacking it.
  let zipPlan: ZipPlan | null = null;
  let loose: Array<{ path: string; bytes: Uint8Array; contentType: string }> | null = null;
  let skipped: SkippedFile[];
  let paths: string[];
  if (incoming.kind === "zip") {
    const zip = incoming.zip;
    const planned = planZip(zip, limits);
    if (!planned.ok) return refuse(c, planned.problem, ent, () => planZip(zip, SITE_LIMITS.pro).ok);
    zipPlan = planned.plan;
    skipped = planned.plan.skipped;
    paths = planned.plan.files.map((f) => f.path);
  } else {
    const files = incoming.files;
    const mapped = filesFromMap(files, limits);
    if (!mapped.ok) return refuse(c, mapped.problem, ent, () => {
      const pro = filesFromMap(files, SITE_LIMITS.pro);
      return pro.ok && vetSiteFiles(pro.files, SITE_LIMITS.pro).ok;
    });
    const vetted = vetSiteFiles(mapped.files, limits);
    if (!vetted.ok) return refuse(c, vetted.problem, ent, () => vetSiteFiles(mapped.files, SITE_LIMITS.pro).ok);
    loose = vetted.files;
    skipped = vetted.skipped;
    paths = vetted.files.map((f) => f.path);
  }

  const id = existingId ?? generateId();
  const writer = new SetWriter(c.env.PAGES_BUCKET, id, newSetId());
  const entry: { html: string | null } = { html: null };
  const store = fileStore(writer, siteIndex(paths), limits, spamScreened(c, page?.row.ownerId ?? null), entry);
  try {
    if (zipPlan !== null && incoming.kind === "zip") {
      const unpacked = await unpackZip(incoming.zip, zipPlan, limits, (f) => store(f.path, f.bytes, f.contentType));
      if (!unpacked.ok) {
        await writer.abort();
        return refuse(c, unpacked.problem, ent, () => false);
      }
    } else if (loose !== null) {
      for (const f of loose) await store(f.path, f.bytes, f.contentType);
    }
  } catch (err) {
    await writer.abort();
    if (err instanceof BadFile) return refuse(c, err.problem, ent, () => false);
    if (err instanceof SpamFound) {
      console.log({ event: "spam_rejected", route: "api_sites", reason: "site_page" });
      return apiError(c, 422, "spam_rejected", SPAM_REJECTION);
    }
    throw err;
  }

  const html = entry.html ?? "";
  // index.html is the page: the plan's page size applies to it (the relative
  // links a site's page has are what makes it a site, so the single-page
  // check against them doesn't).
  const maxBytes = ent !== null ? ent.maxBytes : MAX_SIZE;
  const htmlBytes = enc.encode(html).byteLength;
  if (htmlBytes > maxBytes || html.trim() === "") {
    await writer.abort();
    return apiError(c, 400, "invalid_html", html.trim() === "" ? "index.html is empty." : `index.html is ${(htmlBytes / 1024 / 1024).toFixed(2)} MB; a page can be at most ${maxBytes / 1024 / 1024} MB on this plan.`);
  }

  let listing;
  try {
    listing = await writer.finish(Date.now());
  } catch (err) {
    await writer.abort();
    console.error("site files write failed", { id, err: String(err) });
    return apiError(c, 503, "storage_unavailable", "The site's files couldn't be saved. Try again in a minute.");
  }

  const title = capTitle(parsed.data.title) ?? capTitle(extractTitle(html));
  const prepared: PreparedContent = {
    content: { html, title: null, kind: "page", sidecar: null },
    html,
    title,
    ent,
    site: { set: writer.set },
  };
  // The set live right now: once the new one replaces it, only it goes. A set another
  // update is still writing is left alone (the stale sweep below takes leftovers later).
  let previous: string | null = null;
  if (page !== null) previous = setOf(await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`).catch(() => null));
  let res: Response;
  try {
    res =
      page !== null
        ? await replaceContent(c, page, prepared, { token, ...(parsed.data.message !== undefined ? { message: parsed.data.message } : {}), route: "api_site_update" })
        : await createFromPublish(c, parsed.data, prepared, "api_sites", { id });
  } catch (err) {
    await writer.abort();
    throw err;
  }
  if (res.status !== 200) {
    await writer.abort();
    return res;
  }
  const body = (await res.json()) as Record<string, unknown>;
  // The new set is live: the one it replaced goes after the answer, and sets left over from
  // failed or replaced uploads once they're older than any upload could still be running.
  // Never the set the page points at when the cleanup runs: a restore or another update may
  // have pointed it somewhere since (lib/page-write.ts keeps the live set on a restore).
  c.executionCtx.waitUntil(
    (async () => {
      const live = setOf(await c.env.PAGES_BUCKET.head(`pages/${id}/index.html`));
      if (previous !== null && previous !== writer.set && previous !== live) await dropSet(c.env.PAGES_BUCKET, id, previous);
      if (live !== null) await dropSets(c.env.PAGES_BUCKET, id, live, Date.now() - STALE_SET_MS);
    })().catch((err) => console.error("old site files cleanup failed", { id, err: String(err) })),
  );
  return c.json({
    ...body,
    url: typeof body.url === "string" ? `${body.url}/` : body.url,
    site: {
      files: listing.files.length,
      bytes: listing.bytes,
      ...(skipped.length > 0 ? { skipped: skipped.slice(0, 50) } : {}),
    },
  });
}

// POST /api/sites — a new multi-file site.
sites.post("/sites", publishRateLimit, (c) => publishSite(c, null));

// PUT /api/pages/:id/site — new files for an existing page.
sites.put("/pages/:id/site", rateLimit(TIERS.page_update), (c) => publishSite(c, c.req.param("id") ?? ""));

// GET /api/pages/:id/files — the live site's files (path, size, type), for its
// owner or with its update token. A single-file page answers site: false.
sites.get("/pages/:id/files", rateLimit(TIERS.page_options), async (c) => {
  const id = c.req.param("id") ?? "";
  const page = await pageFor(c, id, "site_files");
  if (page instanceof Response) return page;
  const access = await ownerAccess(c, page, sentUpdateToken(c));
  if (!access.ok) return apiError(c, access.status, access.code, access.error);
  let found;
  try {
    found = await readListing(c.env.PAGES_BUCKET, id);
  } catch (err) {
    console.error("site listing read failed", { id, err: String(err) });
    return apiError(c, 503, "unavailable", "The file list couldn't be read. Try again in a minute.");
  }
  if (found === null) return c.json({ id, site: false, files: [], bytes: 0 });
  return c.json({ id, site: true, files: found.listing.files, bytes: found.listing.bytes, count: found.listing.files.length });
});

export { sites };
