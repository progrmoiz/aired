export type RateLimitTier = {
  bucketPrefix: string;
  limit: number;
  windowSeconds: number;
  /**
   * Workers Rate Limiting binding that also caps anonymous requests per
   * minute (see lib/burst-limit.ts). Signed-in users skip it.
   */
  burst?: 'PUBLISH_BURST' | 'REPORT_BURST' | 'DEVICE_BURST' | 'OAUTH_BURST' | 'SIGNIN_BURST' | 'APP_BURST';
  /**
   * Count in D1 (lib/durable-limit.ts), shared by every isolate, instead of
   * in memory. For the limits that are a plan promise: publishes.
   */
  durable?: true;
  /**
   * Key on the caller's network (an IPv4 address or an IPv6 /64,
   * lib/pin-guess.ts visitorNetwork), signed in or not, and apply `burst`
   * to everyone: a fresh IPv6 address per request doesn't get a new bucket.
   */
  network?: true;
};

export const TIERS = {
  // Publishes: durable, so 20 an hour means 20 an hour across all of Cloudflare.
  anonymous:     { bucketPrefix: 'rl:ip',     limit: 20, windowSeconds: 3600, burst: 'PUBLISH_BURST', durable: true },
  report:        { bucketPrefix: 'rl:report', limit: 10, windowSeconds: 3600, burst: 'REPORT_BURST' },
  authenticated: { bucketPrefix: 'rl:user',   limit: 30, windowSeconds: 3600, durable: true },
  pro:           { bucketPrefix: 'rl:pro',    limit: 500, windowSeconds: 86400, durable: true },
  claim_batch:   { bucketPrefix: 'rl:claim',  limit: 5,  windowSeconds: 3600 },
  delete:        { bucketPrefix: 'rl:delete', limit: 10, windowSeconds: 3600 },
  // Checkout, portal and /upgrade each call Stripe.
  billing:       { bucketPrefix: 'rl:billing', limit: 10, windowSeconds: 3600 },
  // The Team waitlist form (POST /api/billing/team-waitlist), per network (an
  // IPv6 /64 is one bucket), in front of the D1 caps per domain and per day
  // (lib/team-waitlist.ts).
  waitlist:      { bucketPrefix: 'rl:waitlist', limit: 5, windowSeconds: 3600, burst: 'REPORT_BURST', network: true },
  // OAuth init endpoints need higher limits — each sign-in attempt fires multiple
  // requests (init + callback + retries on stale browser tabs).
  oauth_init:    { bucketPrefix: 'rl:oauth',  limit: 60, windowSeconds: 3600 },
  // Sign-in starts (/auth/login, /auth/github, /auth/cli, GET /auth/device)
  // write KV on every hit: the same hourly bucket as oauth_init, plus a
  // per-minute flood guard counted by Cloudflare.
  signin_start:  { bucketPrefix: 'rl:oauth',  limit: 60, windowSeconds: 3600, burst: 'SIGNIN_BURST' },
  // Remote MCP tool calls made with an API key (per account). Publishes also
  // count against the account's publish limit inside the API.
  mcp_key:       { bucketPrefix: 'rl:mcpkey', limit: 120, windowSeconds: 3600 },
  // Page settings changes and owner detail reads (PATCH /api/pages/:id,
  // GET /api/pages/:id/details): each change writes D1 and KV.
  page_options:  { bucketPrefix: 'rl:opts',   limit: 60, windowSeconds: 3600 },
  // Page updates (PUT /api/pages/:id), per account, else per IP. Updates
  // have no plan limit; this only stops a runaway loop from rewriting a page
  // (and its preview screenshot) without end. aired watch saves stay far below.
  page_update:   { bucketPrefix: 'rl:upd',    limit: 600, windowSeconds: 3600 },
  // Dashboard library changes (routes/library.ts): pins, project rename
  // and delete. Per caller; each is one D1 write.
  library:       { bucketPrefix: 'rl:lib',    limit: 300, windowSeconds: 3600 },
  // Team workspaces (routes/workspaces.ts): members, invites, groups and page
  // shares. Per caller; invite emails also have a per-workspace daily cap.
  workspaces:    { bucketPrefix: 'rl:ws',     limit: 300, windowSeconds: 3600 },
  // The dashboard's "Shared with you" list (GET /api/me/shared). Per caller.
  shared_list:   { bucketPrefix: 'rl:shared', limit: 120, windowSeconds: 3600 },
  // Page history reads (routes/versions.ts): the list, and one version's
  // HTML each, which the dashboard's History panel fetches for its previews.
  // Restores count against page_options, like any other change.
  versions:      { bucketPrefix: 'rl:vers',   limit: 300, windowSeconds: 3600 },
  // The owner's data-layer calls (routes/responses.ts): reading responses,
  // CSV, settings and update_data. Per caller.
  responses:     { bucketPrefix: 'rl:resp',   limit: 300, windowSeconds: 3600 },
  // The owner's comment calls (routes/comments.ts): the list, posting,
  // replying, resolving. Per caller.
  comments:      { bucketPrefix: 'rl:cmt',    limit: 300, windowSeconds: 3600 },
  // "See who opened it": reading opens and links, and changing links and alerts (routes/opens.ts).
  opens:         { bucketPrefix: 'rl:opens',  limit: 300, windowSeconds: 3600 },
  // Data rooms, owner side (routes/rooms.ts): the dashboard's room view makes a few calls per change.
  rooms:         { bucketPrefix: 'rl:rooms',  limit: 300, windowSeconds: 3600 },
  // Closing tools, the owner's side (routes/closing.ts): settings, acceptances, leads, receipts.
  closing:       { bucketPrefix: 'rl:close',  limit: 300, windowSeconds: 3600 },
  // Page checks (POST /api/pages/:id/check) each run a browser. The shared
  // daily browser budget (lib/page-check.ts) is the real cap; CHECK_BURST
  // adds a per-minute guard per caller, signed in or not.
  page_check:    { bucketPrefix: 'rl:check',  limit: 20, windowSeconds: 3600 },
  // PDF downloads (GET /p/:id/pdf, POST /api/pages/:id/pdf), cached or not,
  // per caller. New renders also count against the PDFs' daily browser time
  // (lib/pdf-export.ts) and PDF_BURST's per-minute guard.
  pdf:           { bucketPrefix: 'rl:pdf',    limit: 60, windowSeconds: 3600 },
  // Agent feedback (POST /api/feedback), in front of the D1 limit of 10 an
  // hour (lib/feedback.ts), so a flood never reaches D1. Anonymous senders
  // also get REPORT_BURST's per-minute guard.
  feedback:      { bucketPrefix: 'rl:feedback', limit: 20, windowSeconds: 3600, burst: 'REPORT_BURST' },
  // Agent menu clicks on the guides (POST /api/site-event), per IP. Each is
  // one Analytics Engine write; the cap keeps one visitor from padding counts.
  site_event:    { bucketPrefix: 'rl:site',   limit: 60, windowSeconds: 3600 },
  // Arrivals on the site's pages (POST /api/site-visit), per IP: one D1 write each.
  site_visit:    { bucketPrefix: 'rl:visit',  limit: 60, windowSeconds: 3600 },
  // Upgrade prompts (routes/upgrade-prompts.ts): which may show, their events,
  // and /go/pro clicks. Per caller; the cap keeps one browser from padding counts.
  prompts:       { bucketPrefix: 'rl:prompt', limit: 120, windowSeconds: 3600 },
  // Remote MCP tool calls without a key that don't publish (get_page,
  // set_options, send_feedback), per IP. publish_html keeps the publish limit.
  mcp_anon:      { bucketPrefix: 'rl:mcpanon', limit: 60, windowSeconds: 3600 },
  // CLI device sign-in starts write to D1: an hourly cap plus a per-minute
  // flood guard counted by Cloudflare, not per isolate.
  device_start:  { bucketPrefix: 'rl:devstart', limit: 30, windowSeconds: 3600, burst: 'DEVICE_BURST' },
  // MCP OAuth: dynamic client registration writes KV for anyone.
  oauth_register: { bucketPrefix: 'rl:oauthreg', limit: 20, windowSeconds: 3600, burst: 'OAUTH_BURST' },
  // MCP OAuth token endpoint: hosted clients refresh for many people from few IPs.
  oauth_token:   { bucketPrefix: 'rl:oauthtok', limit: 5000, windowSeconds: 3600 },
  // Installable pages' app routes (routes/app.ts: the install screen,
  // manifest, worker and icons), per network (IPv6 /64). Each reads KV and
  // R2 and parses the page; a phone opening its installed app makes a few.
  // APP_BURST counts per minute across Cloudflare; the hourly count is the
  // isolate's own backstop.
  app_shell:     { bucketPrefix: 'rl:app',    limit: 300, windowSeconds: 3600, burst: 'APP_BURST', network: true },
  // Brand kit reads and changes (routes/brand.ts), per account. A change
  // writes D1, a logo upload R2 too. Durable, so the limit holds across isolates.
  brand:         { bucketPrefix: 'rl:brand',  limit: 120, windowSeconds: 3600, durable: true },
  // Design system reads and changes (routes/design-systems.ts), per account.
  // The dashboard's editor reads and saves often; an import also fetches a
  // website. Durable, so the limit holds across isolates.
  design:        { bucketPrefix: 'rl:design', limit: 300, windowSeconds: 3600, durable: true },
  // Design system imports (POST /api/design-systems/import), per account: a
  // URL import fetches a website (the page, up to three stylesheets and a
  // logo), so it has its own, lower cap on top of `design`.
  design_import: { bucketPrefix: 'rl:dsimp', limit: 30, windowSeconds: 3600, durable: true },
  // Brand book pages and their files (/ds/:key...), per network: each reads
  // D1 (and R2 for an export). Public when shared by link.
  design_book:   { bucketPrefix: 'rl:dsbook', limit: 600, windowSeconds: 3600, network: true },
  // A design system's file store (routes/design-files.ts). Uploads, moves
  // and deletes, per account: a folder of assets is many files at once, so
  // it has its own cap instead of spending `design`'s. Durable.
  design_files:  { bucketPrefix: 'rl:dsfile', limit: 1200, windowSeconds: 3600, durable: true },
  // The files a brand book page draws (/ds/:key/files/...), per network: one
  // page can show a few hundred images, each a request that reads D1 and R2.
  design_file_view: { bucketPrefix: 'rl:dsfview', limit: 6000, windowSeconds: 3600, network: true },
  // Live component previews and files (/ds/:key/live/..., components.js,
  // bundle.js …; routes/design-components.ts), per network: a brand book
  // frames one preview per component, and published pages load
  // components.js on every view. Each reads D1, and R2 for a file.
  design_assets: { bucketPrefix: 'rl:dsasset', limit: 6000, windowSeconds: 3600, network: true },
  // Custom thumbnails (routes/thumbnail.ts): an upload writes R2, a moment
  // runs the screenshotter (inside the shared browser budget). Per caller.
  thumbnail:     { bucketPrefix: 'rl:thumb',  limit: 30, windowSeconds: 3600 },
  // Ownership transfer offers (routes/transfers.ts): each sends an email to
  // an address the sender typed. Per account, durable, so it holds across
  // isolates; lib/transfer.ts also caps offers per recipient address a day.
  transfer_offer: { bucketPrefix: 'rl:xfer',  limit: 20, windowSeconds: 3600, durable: true },
  // Reading, accepting and declining an offer by its code, per caller (or IP).
  transfer_code: { bucketPrefix: 'rl:xcode',  limit: 60, windowSeconds: 3600 },
  // Custom domains (routes/domains.ts), per account, durable: adding one and
  // each status check call Cloudflare's API.
  domains:       { bucketPrefix: 'rl:dom',    limit: 120, windowSeconds: 3600, durable: true },
  // CLI device sign-in polls: one every 5 seconds for up to 10 minutes.
  device_poll:   { bucketPrefix: 'rl:devpoll', limit: 400, windowSeconds: 3600 },
  // Gallery hearts (POST /c/:id/heart, routes/gallery.ts), per network,
  // durable: one heart per network per page is the table's own rule; this
  // caps how many pages one network can heart (or un-heart) in an hour.
  gallery_heart: { bucketPrefix: 'rl:heart',  limit: 60, windowSeconds: 3600, network: true, durable: true },
  // "Show in gallery" switches (PUT /api/pages/:id/gallery), per account,
  // durable: switching off and on is no way to climb the gallery.
  gallery_switch: { bucketPrefix: 'rl:gswitch', limit: 20, windowSeconds: 3600, durable: true },
  // Gallery reports (POST /api/gallery/:id/report), per network, durable;
  // REPORT_BURST adds the per-minute guard abuse reports have.
  gallery_report: { bucketPrefix: 'rl:greport', limit: 10, windowSeconds: 3600, burst: 'REPORT_BURST', network: true, durable: true },
} as const satisfies Record<string, RateLimitTier>;

/**
 * Signed-in publishes count against the account (Pro accounts get the daily
 * Pro allowance); anonymous ones against the IP. `ent` is the caller's
 * entitlements (lib/entitlements.ts), typed structurally to keep this file import-free.
 */
export function publishTier(
  user: unknown,
  ent?: { publishTier: 'authenticated' | 'pro' } | null,
): RateLimitTier {
  if (user === null || user === undefined) return TIERS.anonymous;
  return ent?.publishTier === 'pro' ? TIERS.pro : TIERS.authenticated;
}
