import { Hono, type Context, type Next } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppBindings } from "./types.js";
import { pruneVersions } from "./lib/page-versions.ts";
import { pruneSystemVersions, sweepOrphanKeys } from "./lib/ds-versions.ts";
import { collect } from "./routes/collect.ts";
import { dataPanel } from "./routes/data-panel.ts";
import { sourceConnect } from "./routes/source-connect.ts";
import { runDueSources } from "./lib/source-runner.ts";
import { pruneSources } from "./lib/source-store.ts";
import { pruneConnections } from "./lib/source-connections.ts";
import { pageDb } from "./routes/page-db.ts";
import { openBeacon } from "./routes/opens.ts";
import { pruneOpens } from "./lib/opens-store.ts";
import { prunePromptData } from "./lib/upgrade-prompts.ts";
import { pruneWaitlist } from "./lib/team-waitlist.ts";
import { pruneFounding } from "./lib/founding.ts";
import { goPro } from "./routes/upgrade-prompts.ts";
import { runOpenAlerts } from "./lib/open-alerts.ts";
import { runAlertDeliveries } from "./lib/alert-events.ts";
import { runDigests } from "./lib/digest.ts";
import { pruneAlerts } from "./lib/alert-store.ts";
import { digestOff } from "./routes/alerts.ts";
import { viewerSources } from "./routes/viewer-sources.ts";
import { gallerySite } from "./routes/gallery.ts";
import { pruneGallery } from "./lib/gallery.ts";
import { pruneViewerSources } from "./lib/viewer-sources.ts";
import { prunePageDb } from "./lib/db-store.ts";
import { pageComments } from "./routes/comments.ts";
import { closingViewer } from "./routes/closing-viewer.ts";
import { pruneClosing } from "./lib/closing-store.ts";
import { receiptKey } from "./lib/closing-receipt.ts";
import { pruneCollectData } from "./lib/collect-store.ts";
import { viewer } from "./routes/viewer.js";
import { siteServe } from "./routes/site-serve.ts";
import { appRoutes } from "./routes/app.ts";
import { presenter } from "./routes/presenter.ts";
import { pruneAccessData } from "./lib/access-store.ts";
import { pruneLibraryData } from "./lib/library-store.ts";
import { pruneComments } from "./lib/comments-store.ts";
import { pruneTransfers } from "./lib/transfer.ts";
import { transferPage } from "./routes/transfers.ts";
import { documentsSite } from "./routes/documents.ts";
import { roomsSite } from "./routes/rooms.ts";
import { pruneRooms } from "./lib/rooms-store.ts";
import { pushExpiredRoomGates } from "./lib/room-lock.ts";
import { pruneDocFiles } from "./lib/docs-store.ts";
import { ROOM_VIEWS_KEEP_DAYS } from "./lib/doc-limits.ts";
import { dispatch } from "./routes/host-dispatch.ts";
import { runDomainChecks } from "./lib/custom-domains.ts";
import { saasConfig } from "./lib/cf-saas.ts";
import { getEntitlements } from "./lib/entitlements.js";
import { handleMcp } from "./routes/mcp.js";
import { og } from "./routes/og.js";
import { auth } from "./routes/auth.js";
import { dashboard } from "./routes/dashboard.js";
import { upgrade } from "./routes/billing.js";
import { allowedMethods, mountApi, mountMixed } from "./routes/api-table.ts";
import { authWorkos } from "./routes/auth-workos.js";
import { authSso } from "./routes/auth-sso.ts";
import { authDevice, devicePage } from "./routes/auth-device.js";
import { corsMiddleware } from "./middleware/cors.js";
import { authMiddleware } from "./middleware/auth.js";
import { requestIdMiddleware } from "./middleware/request-id.js";
import { apiNotFound, applyApiContract } from "./middleware/api-contract.ts";
import { apiError, codeForStatus } from "./lib/errors.ts";
import { pruneBillingEvents, pruneRateLimits } from "./lib/durable-limit.ts";
import { pruneIdempotencyKeys } from "./lib/idempotency.ts";
import { forgetFeedbackRateKeys } from "./lib/feedback.ts";
import { log, logError } from "./lib/log.js";
import { cachedHealth, checkHealth, publicReport, storageProbes } from "./lib/health.js";
import { countMcpToolCalls, isMcpToolCall } from "./lib/mcp-rpc.js";
import { rateLimit } from "./middleware/rate-limit.js";
import { TIERS } from "./lib/rate-limit-tiers.js";
import { pageIdFromKey, sweepExpiredPages } from "./lib/expired-sweep.js";
import { withAssetCache } from "./lib/asset-cache.js";
import { runDueShots } from "./lib/og-due.ts";
import { parseMetadata } from "@aired/core";
import { preserveSweptFiles, runBackup } from "./lib/backup-bindings.ts";
import { keptPageIds, ownedPagesExpiringBetween } from "./lib/pages-store.ts";
import { pruneDesignSystemViews } from "./lib/design-people.ts";
import { RESTORE_WINDOW_MS } from "./lib/free-limits.ts";
import { WARNED_SECONDS, sendExpiryWarnings, warningRunDue } from "./lib/expiry-warnings.ts";
import { emailSenderFor } from "./lib/email-sender.ts";
import { takeDurableSlot } from "./lib/durable-limit.ts";
import { ownerEmail } from "./lib/opens-store.ts";
import { siteOrigin } from "./lib/origin.ts";
import { API_KEY_PREFIX, kvKeys } from "@aired/core";
import { loadUserRecord, signedInUser } from "./lib/user-record.js";
import { bearerToken } from "./lib/page-token.js";
import {
  MCP_SCOPE,
  mcpChallenge,
  mcpInsufficientScope,
  mcpOAuth,
  mcpResources,
  validateMcpToken,
  withMcpOAuthUser,
} from "./routes/mcp-oauth.js";
import type { Env } from "./types.js";

const app = new Hono<AppBindings>();

// Error handler. HTTPExceptions are deliberate answers; anything else is a
// bug, logged with the request id and path (not the query string, which can
// carry tokens) and answered with a generic 500.
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return apiError(c, err.status, codeForStatus(err.status), err.message);
  }
  // A streamed body past its cap: bodyLimit (middleware/api-contract.ts)
  // replaces this with its own 413, so it isn't a bug to log.
  if (err.name === "BodyLimitError") return apiError(c, 413, "payload_too_large", "Request body too large");
  logError("unhandled_error", err, { method: c.req.method, path: new URL(c.req.url).pathname }, c.get("requestId"));
  return apiError(c, 500, "internal_error", "Internal Server Error");
});

// Global middleware: request id first (so every later log line has it),
// then CORS, then auth inside the API contract: error codes around it (so
// its own 401s get one), body limits and CSRF after (middleware/api-contract.ts).
app.use("*", requestIdMiddleware);
app.use("*", corsMiddleware);
applyApiContract(app, authMiddleware);

// Health check: probes KV, D1 and R2 (lib/health.ts). 503 when any fails.
const health = cachedHealth();
app.get("/health", async (c) => {
  const { report: pending, fresh } = health(() => checkHealth(storageProbes(c.env)));
  const report = await pending;
  if (fresh && report.status !== "ok") {
    const failed = Object.fromEntries(
      Object.entries(report.checks).filter(([, r]) => !r.ok).map(([name, r]) => [name, r.error ?? "failed"]),
    );
    log("error", "health_check_failed", { failed }, c.get("requestId"));
  }
  c.header("Cache-Control", "no-store");
  return c.json(publicReport(report), report.status === "ok" ? 200 : 503);
});

// MCP Streamable HTTP endpoints (/mcp and /mcp/account).
// OAuth for the remote MCP: metadata, /oauth/* (token, registration) and
// the /authorize consent page.
app.route("/", mcpOAuth);

/**
 * Who is calling the MCP. An API key was already checked by authMiddleware.
 * Any other bearer token must be an OAuth token for this resource (else 401
 * with the sign-in challenge). /mcp/account also challenges callers with no
 * credentials, which is how connector clients start signing in; /mcp lets
 * them through as anonymous.
 */
function mcpCaller(which: "open" | "account") {
  return async (c: Context<AppBindings>, next: Next): Promise<Response | void> => {
    const resource = mcpResources(c.env)[which];
    const bearer = bearerToken(c.req.header("Authorization"));
    if (bearer !== null && !bearer.startsWith(API_KEY_PREFIX)) {
      let found: Awaited<ReturnType<typeof validateMcpToken>>;
      try {
        found = await validateMcpToken(c.env, resource, bearer);
      } catch (err) {
        logError("mcp_token_check_failed", err, {}, c.get("requestId"));
        return c.json({ error: "Could not check the access token. Please try again." }, 503);
      }
      if (found === null) return mcpChallenge(c, resource, "invalid_token");
      if (!found.scope.includes(MCP_SCOPE)) return mcpInsufficientScope(c, resource);
      const record = await loadUserRecord(c.env.PAGES_KV, found.userId);
      if (record === null) return mcpChallenge(c, resource, "invalid_token");
      // A grant can't outlive the account that approved it, even if revoking it on deletion failed.
      const created = Date.parse(record.createdAt ?? "");
      if (!isNaN(created) && (found.issuedAt === null || found.issuedAt * 1000 < created - 60_000)) {
        return mcpChallenge(c, resource, "invalid_token");
      }
      c.set("user", signedInUser(record));
      c.set("jti", null);
      c.set("via", "oauth");
    } else if (which === "account" && c.get("via") !== "key") {
      return mcpChallenge(c, resource);
    }
    await next();
  };
}

// Every JSON-RPC message is a POST, so only tool calls (publishes) are
// rate-limited; initialize, tools/list and notifications pass through.
async function mcpPostLimits(c: Context<AppBindings>, next: Next): Promise<Response | void> {
  let body: unknown = null;
  try {
    body = await c.req.raw.clone().json();
  } catch {
    // Malformed body: let the MCP handler return the JSON-RPC error.
  }
  // One tool call per request: limits count requests, not calls in a batch.
  if (countMcpToolCalls(body) > 1) {
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one tool call per request." } },
      400,
    );
  }
  if (isMcpToolCall(body)) {
    // A flood guard on every tool call: per account for signed-in callers
    // (key or OAuth), per IP for everyone else. Publishes go through the
    // API in-process (routes/mcp.ts), which counts them against the same
    // publish limit as any other publish, anonymous ones by IP.
    const via = c.get("via");
    if (via === "key" || via === "oauth") return rateLimit(TIERS.mcp_key)(c, next);
    return rateLimit(TIERS.mcp_anon)(c, next);
  }
  await next();
}

const mcpFetch = (c: Context<AppBindings>) => (req: Request, asUser?: number) =>
  app.fetch(req, asUser === undefined ? c.env : withMcpOAuthUser(c.env, asUser), c.executionCtx);

for (const [path, which] of [["/mcp", "open"], ["/mcp/account", "account"]] as const) {
  app.post(path, mcpCaller(which), mcpPostLimits, (c) => handleMcp(c, mcpFetch(c), path));
  app.on(["GET", "DELETE"], path, mcpCaller(which), (c) => handleMcp(c, mcpFetch(c), path));
  app.on("OPTIONS", path, (c) => handleMcp(c, mcpFetch(c), path));
}

// OG image route
app.route("/", og);

// Mount auth routes (WorkOS first: /auth/login and /auth/workos/callback;
// then aired's device sign-in: POST /auth/device and /auth/device/approve)
app.route("/auth", authWorkos);
app.route("/auth", authSso);
app.route("/auth", authDevice);
app.route("/auth", auth);

// Every /api router, longer prefixes first (routes/api-table.ts, which the
// OpenAPI test reads): admin, billing, me/keys, me/analytics, favicon, me,
// then the page routes, the spec, publish and the rest of /api.
mountApi(app);

// GET /upgrade — sign in if needed, then redirect to checkout
app.route("/", upgrade);
// GET /go/pro — an upgrade prompt's counted "Get Pro" link (routes/upgrade-prompts.ts)
app.route("/", goPro);

// Mount dashboard route (authenticated HTML shell)
app.route("/", dashboard);
// The link in an ownership transfer email (/transfer#<code>): hands the code to the dashboard.
app.route("/", transferPage);
// The digest email's turn-off link: GET asks, POST turns it off (routes/alerts.ts).
app.route("/", digestOff);
// The CLI device sign-in page (served with no-framing headers)
app.get("/device", devicePage);

// Where a remote MCP server's sign-in comes back to, for mcp data sources (routes/source-connect.ts)
app.route("/", sourceConnect);

// A deck's speaker view, for its owner (routes/presenter.ts)
app.route("/", presenter);
// PDF export: GET /p/:id/pdf and POST /api/pages/:id/pdf (routes/pdf.ts);
// PNG, PowerPoint, Markdown and HTML: GET /p/:id/png|pptx|source and
// POST /api/pages/:id/export (routes/exports.ts);
// "only these people": the gate's two steps and the owner's list (routes/access.ts).
mountMixed(app);
// The Data panel and its downloads (routes/data-panel.ts), before the data
// layer so its 16 KB body cap doesn't apply to a table being downloaded.
app.route("/", dataPanel);
// The open beacon (POST /c/:id/open, routes/opens.ts), with its own body cap
// and CORS headers, before the data layer's /c/* routes.
app.route("/", openBeacon);
// Per-viewer data sources: the page's calls (POST /c/:id/vsource*) and aired's
// own page where each viewer connects their account (routes/viewer-sources.ts).
app.route("/", viewerSources);
// Gallery hearts from a page's aired bar (POST /c/:id/heart) and the /gallery
// and /trending listings (routes/gallery.ts), before the data layer's /c/* routes.
app.route("/", gallerySite);
// aired.db, datasets, the live channel's socket and "save as you"
// (routes/page-db.ts), before collect's catch-all for /c/:id/:op.
app.route("/", pageDb);
// The data layer's calls from published pages (POST /c/:id/*)
app.route("/", collect);
// The comment panel's calls (POST /c/:id/comments/*), after the data layer,
// whose /c/* middleware (body cap, CORS, no-store) they share (routes/comments.ts).
app.route("/", pageComments);
// The closing bar's calls (POST /c/:id/closing/*), the receipt link and the
// lead gate's form (POST /p/:id/lead), before the viewer (routes/closing-viewer.ts).
app.route("/", closingViewer);

// PDF documents: the file behind a document (GET /p/:id/doc.pdf) and pdf.js
// (/vendor/pdfjs/...), and data rooms (/r/:id and its gate and beacon).
app.route("/", documentsSite);
app.route("/", roomsSite);
// Installable pages: manifest, app shell, service worker and icons under
// /p/:id/ (routes/app.ts), before the viewer.
app.route("/", appRoutes);
// Multi-file sites: /p/:id/<path> and /embed/:id/<path> (routes/site-serve.ts),
// after every other /p/:id/... route and before the viewer.
app.route("/", siteServe);
// Mount viewer routes
app.route("/", viewer);

// Static assets fallback — serve web/ files (index.html, style.css, app.js)
// Cloudflare ASSETS binding handles routing to the correct file.
app.notFound(async (c) => {
  // The API answers in JSON, including for paths it doesn't have.
  const apiMissing = apiNotFound(c, allowedMethods);
  if (apiMissing !== null) return apiMissing;
  if (c.env.ASSETS) {
    return withAssetCache(await c.env.ASSETS.fetch(c.req.raw), new URL(c.req.url).pathname);
  }
  return c.text("Not found", 404);
});

/**
 * Cron Trigger (wrangler.toml [triggers]): delete the R2 files of expired
 * pages, a batch per run (lib/expired-sweep.ts). The cursor and candidates
 * live in D1, not KV, to stay clear of KV's daily write limit.
 */
async function runExpiredSweep(env: Env): Promise<void> {
  const name = "expired_pages";
  const result = await sweepExpiredPages(
    {
      list: async (cursor, limit) => {
        const res = await env.PAGES_BUCKET.list({ prefix: "pages/", limit, ...(cursor ? { cursor } : {}) });
        return {
          objects: res.objects.map((o) => ({ key: o.key, uploaded: o.uploaded, etag: o.etag })),
          truncated: res.truncated,
          cursor: res.truncated ? res.cursor : null,
        };
      },
      pageExists: async (id) => (await env.PAGES_KV.get(kvKeys.page(id))) !== null,
      // Live pages, and expired pages without an account still in their
      // 30-day restore window (lib/free-limits.ts), keep their files.
      livePages: (ids) => { const now = Date.now(); return keptPageIds(env.DB, ids, now, now - RESTORE_WINDOW_MS); },
      // Copied to the backup bucket first (trash/, 14 days): a KV record lost
      // by mistake must not take the only copy of a page with it.
      preserve: (files) => preserveSweptFiles(env, files),
      deleteKeys: async (keys) => {
        await env.PAGES_BUCKET.delete(keys);
        // The page is gone: its tile placeholder in D1 goes with its HTML.
        const ids = keys.filter((k) => k.endsWith("/index.html")).map((k) => pageIdFromKey(k)!);
        if (ids.length > 0) {
          await env.DB.batch(ids.map((id) => env.DB.prepare("DELETE FROM page_shots WHERE id = ?").bind(id)));
        }
      },
      loadCursor: async () =>
        (await env.DB.prepare("SELECT cursor FROM sweep_state WHERE name = ?").bind(name).first<{ cursor: string | null }>())?.cursor ?? null,
      saveCursor: async (cursor, passDone) => {
        const now = Date.now();
        const prev = await env.DB
          .prepare("SELECT pass_started_at FROM sweep_state WHERE name = ?")
          .bind(name)
          .first<{ pass_started_at: number | null }>();
        const started = prev?.pass_started_at ?? now;
        if (passDone) {
          log("info", "expired_sweep_pass_done", { hours: Math.round((now - started) / 3_600_000) });
        }
        await env.DB
          .prepare(
            "INSERT INTO sweep_state (name, cursor, updated_at, pass_started_at) VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at, pass_started_at = excluded.pass_started_at",
          )
          .bind(name, cursor, now, passDone ? now : started)
          .run();
      },
      loadCandidates: async (keys) => {
        const found = new Map<string, { etag: string; firstSeen: number }>();
        if (keys.length === 0) return found;
        const { results } = await env.DB
          .prepare(`SELECT key, etag, first_seen FROM sweep_candidates WHERE key IN (${keys.map(() => "?").join(", ")})`)
          .bind(...keys)
          .all<{ key: string; etag: string; first_seen: number }>();
        for (const r of results) found.set(r.key, { etag: r.etag, firstSeen: r.first_seen });
        return found;
      },
      saveCandidates: async (put, drop) => {
        const stmts = [
          ...[...put].map(([key, c]) =>
            env.DB
              .prepare("INSERT INTO sweep_candidates (key, etag, first_seen) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET etag = excluded.etag, first_seen = excluded.first_seen")
              .bind(key, c.etag, c.firstSeen),
          ),
          ...drop.map((key) => env.DB.prepare("DELETE FROM sweep_candidates WHERE key = ?").bind(key)),
        ];
        if (stmts.length > 0) await env.DB.batch(stmts);
      },
      log: ({ event, ...fields }) => log("warn", String(event), fields),
    },
    Date.now(),
  );
  log("info", "expired_sweep", { scanned: result.scanned, marked: result.marked, deleted: result.deleted.length });
}

/**
 * Old rows out of D1: rate-limit windows no request reads any more,
 * webhook dedupe ids past 30 days (lib/durable-limit.ts), publish
 * Idempotency-Keys past 24 hours (lib/idempotency.ts), and data-layer
 * entries past retention or left by deleted pages (lib/collect-store.ts),
 * and page versions past their plan's limits or left by deleted pages and
 * accounts (lib/page-versions.ts). Once an hour, in the first cron run
 * after the hour.
 */
async function runHousekeeping(env: Env, now = Date.now()): Promise<void> {
  if (new Date(now).getUTCMinutes() >= 5) return;
  const rateLimits = await pruneRateLimits(env.DB, now);
  const billingEvents = await pruneBillingEvents(env.DB, now);
  const idempotencyKeys = await pruneIdempotencyKeys(env.DB, now);
  // Data-layer entries past their plan's retention, or of pages that are gone.
  const responses = await pruneCollectData(env.DB, now);
  // Page history: removed accounts, gone pages, past the plan's days or count.
  const versions = await pruneVersions(env, now);
  // Spent "only these people" codes, and lists and visit logs of pages that are gone.
  const access = await pruneAccessData(env.DB, now);
  // aired.db rows, rules and datasets of pages that are gone or changed hands.
  const pageDbRows = await prunePageDb(env.DB, now);
  // Dashboard pins and "Has form" markers of pages that are gone or changed owner.
  const library = await pruneLibraryData(env.DB, now);
  // Comments on pages that are gone or changed owner.
  const comments = await pruneComments(env.DB, now);
  // Data sources of pages that are gone or changed owner, and their history.
  const sources = await pruneSources(env.DB, now);
  // MCP sign-ins that were started and never finished.
  const connections = await pruneConnections(env.DB, now);
  // Opens past 90 days, and recipient links, opens and alerts of pages that are gone or changed owner.
  const opens = await pruneOpens(env.DB, now);
  // Alert deliveries past 30 days, stale outbox rows, and reading-map rows whose open is gone (after pruneOpens).
  const alerts = await pruneAlerts(env.DB, now).catch((err) => {
    log("error", "alerts_prune_failed", { err: String(err) });
    return 0;
  });
  // Upgrade prompt marks past 30 days, and their anonymous totals past 400.
  const prompts = await prunePromptData(env.DB, now);
  // Team waitlist entries past 12 months (lib/team-waitlist.ts, privacy policy).
  const waitlist = await pruneWaitlist(env.DB, now).catch((err) => {
    log("error", "waitlist_prune_failed", { err: String(err) });
    return 0;
  });
  // Founding Pro holds after the offer, and deleted accounts' hashes a year later (lib/founding.ts).
  const founding = await pruneFounding(env.DB, now).catch((err) => {
    log("error", "founding_prune_failed", { err: String(err) });
    return 0;
  });
  // Viewers' own sign-ins and rows: pages, sources or people gone, or unused for a month.
  const viewerSourceRows = await pruneViewerSources(env, now).catch((err) => {
    log("error", "viewer_sources_prune_failed", { err: String(err) });
    return 0;
  });
  // Feedback rate keys past the hour they count (lib/feedback.ts).
  const feedbackKeys = await forgetFeedbackRateKeys(env.DB, now).catch((err) => {
    log("error", "feedback_keys_prune_failed", { err: String(err) });
    return 0;
  });
  // Ownership transfer offers decided or expired a month ago (lib/transfer.ts).
  const transfers = await pruneTransfers(env.DB, now).catch((err) => {
    log("error", "transfers_prune_failed", { err: String(err) });
    return 0;
  });
  // Data rooms: visits past 90 days, deleted rooms, items whose page is gone; document rows of gone pages.
  const rooms = await pruneRooms(env.DB, now, ROOM_VIEWS_KEEP_DAYS * 86_400_000).catch((err) => {
    log("error", "rooms_prune_failed", { err: String(err) });
    return 0;
  });
  const docFiles = await pruneDocFiles(env.DB, now).catch((err) => {
    log("error", "doc_files_prune_failed", { err: String(err) });
    return 0;
  });
  // Gallery rows of pages that are gone, old networks-seen rows and old reports (lib/gallery.ts).
  const gallery = await pruneGallery(env.DB, now).catch((err) => {
    log("error", "gallery_prune_failed", { err: String(err) });
    return 0;
  });
  // Acceptances, leads and CTA clicks of pages that are gone or changed owner, and clicks past 90 days;
  // the receipt files of the acceptances removed go first, then their rows.
  const closingRows = await pruneClosing(env.DB, now, async (gone) => {
    await env.PAGES_BUCKET.delete(gone.map((x) => receiptKey(x.pageId, x.id)));
  }).catch((err) => {
      log("error", "closing_prune_failed", { err: String(err) });
      return 0;
    });
  // Design system history: deleted systems and accounts, past the plan's days or count (lib/ds-versions.ts).
  const dsVersions = await pruneSystemVersions(env, now).catch((err) => {
    log("error", "ds_versions_prune_failed", { err: String(err) });
    return null;
  });
  // Brand book view counts past 90 days (lib/design-people.ts).
  const bookViewRows = await pruneDesignSystemViews(env.DB, now).catch((err) => {
    log("error", "book_views_prune_failed", { err: String(err) });
    return 0;
  });
  // Design system files and component files nothing lists any more, a bounded batch a run (lib/ds-versions.ts).
  const dsOrphans = await sweepOrphanKeys(env, now).catch((err) => {
    log("error", "ds_orphans_sweep_failed", { err: String(err) });
    return null;
  });
  log("info", "housekeeping", { dsVersions, dsOrphans, bookViewRows, alerts, closingRows, rooms, docFiles, transfers, feedbackKeys, rateLimits, billingEvents, idempotencyKeys, responses, access, versions, comments, library, pageDbRows, sources, connections, opens, prompts, waitlist, founding, viewerSourceRows, gallery });
}

/**
 * Data sources that are due (lib/source-runner.ts): a batch per run, a few
 * at a time, each with its own deadline, so one slow source can't hold up
 * the others or the jobs before it.
 */
/**
 * "Your page expires in a week" (lib/expiry-warnings.ts): once an hour,
 * one email per owner for pages in an account entering their last week.
 */
async function runExpiryWarnings(env: Env): Promise<void> {
  const now = Date.now();
  if (!warningRunDue(now)) return;
  const sender = emailSenderFor(env);
  const result = await sendExpiryWarnings(
    {
      expiring: (from, to, minSpan, limit) => ownedPagesExpiringBetween(env.DB, from, to, minSpan, limit),
      firstWarning: (id) => takeDurableSlot(env.DB, `expwarn:${id}`, { limit: 1, windowSeconds: WARNED_SECONDS }, Date.now()),
      ownerEmail: (ownerId) => ownerEmail(env.DB, ownerId),
      send: sender === null ? null : (m) => sender.send(m),
      origin: siteOrigin(env),
      log: (entry) => log("warn", String(entry.event), entry),
    },
    now,
  );
  if (result.looked > 0) log("info", "expiry_warnings", result);
}

async function runDataSources(env: Env): Promise<void> {
  const result = await runDueSources(env);
  if (result.due > 0) log("info", "data_sources", result);
}

/**
 * Every cron run does each job in turn: the expired-page sweep, then the
 * nightly backup's next few chunks (lib/backup.ts; it does nothing until a
 * snapshot is due), then hourly housekeeping. One job failing doesn't stop
 * the others. A throw is logged as scheduled_failed (an alert event,
 * lib/log.ts) with the cron expression and job, then rethrown so Cloudflare
 * still records the run as failed.
 */
async function runScheduled(cron: string, env: Env): Promise<void> {
  const jobs: Array<[string, (env: Env) => Promise<void>]> = [
    ["expired_sweep", runExpiredSweep],
    ["backup", runBackup],
    ["housekeeping", runHousekeeping],
    ["data_sources", runDataSources],
    // "Your page expires in a week" to owners (lib/expiry-warnings.ts), hourly.
    ["expiry_warnings", runExpiryWarnings],
    // "Email me when it's opened": visits that have gone quiet (lib/open-alerts.ts).
    ["open_alerts", (e) => runOpenAlerts(e).then(() => undefined)],
    // Data rooms that expired since the last run: their pages' open tabs re-check their gate (lib/room-lock.ts).
    ["room_expiry", (e) => pushExpiredRoomGates(e).then(() => undefined)],
    // Slack and webhook deliveries that are due, with retries (lib/alert-events.ts).
    ["alert_deliveries", (e) => runAlertDeliveries(e).then(() => undefined)],
    // Daily and weekly digest emails that are due (lib/digest.ts).
    ["digests", (e) => runDigests(e).then(() => undefined)],
    // Link-preview screenshots put off by a burst of updates (lib/og-render.ts).
    ["og_shots_due", (e) => runDueShots(e, parseMetadata).then(() => undefined)],
    // Custom domains: pending ones checked with Cloudflare, removals finished (lib/custom-domains.ts).
    ["custom_domains", async (e) => {
      const r = await runDomainChecks(e.DB, saasConfig(e), Date.now(), { planAllows: async (uid) => (await getEntitlements(e, uid)).customDomains > 0 });
      if (r.checked + r.removed + r.expired + r.pruned + r.orphans > 0) log("info", "custom_domains", r);
    }],
  ];
  let failure: unknown = null;
  for (const [job, run] of jobs) {
    try {
      await run(env);
    } catch (err) {
      logError("scheduled_failed", err, { cron, job });
      failure ??= err;
    }
  }
  if (failure !== null) throw failure;
}

// The per-page room for pushed updates (lib/page-room.ts, wrangler.toml durable_objects).
export { PageRoom } from "./lib/page-room.ts";

export default {
  // By host (routes/host-dispatch.ts): the pages origin and owners' custom
  // domains get only page routes, never the site's middleware or cookies.
  fetch(req: Request, env: Env, ctx: ExecutionContext) {
    return dispatch(req, env, ctx, (r, e, x) => app.fetch(r, e, x));
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduled(controller.cron, env));
  },
};
