import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { siteOrigin } from "../lib/origin.ts";
import { billingEnabled, getEntitlements, planLimitError } from "../lib/entitlements.ts";
import { limitPrompt } from "../lib/upgrade-prompts.ts";
import { emailSenderFor, transferDecidedEmail, transferMadeEmail, transferOfferEmail } from "../lib/email-sender.ts";
import { loadPage, refreshCache, type LoadedPage } from "../lib/page-write.ts";
import { metadataFromRow, ownerPlanCounts, releasedRows, transferCapsSql, transferPagesStatement } from "../lib/pages-store.ts";
import { pendingPageRevokes, sendRevokes, type PendingRevoke } from "../lib/source-revoke.ts";
import { detachBrandLogos } from "../lib/transfer-brand.ts";
import { refreshShot } from "../lib/og-render.js";
import {
  TRANSFER_LIMITS,
  acceptStatements,
  acceptWon,
  closeOffer,
  createOffer,
  failOffer,
  hasVerifiedEmail,
  hashCode,
  isOfferCode,
  listOffers,
  maskEmail,
  newOfferCode,
  newTransferId,
  normalizeEmail,
  offerByCode,
  offerById,
  offerItems,
  offerOut,
  offersByOwnerToday,
  offersToAddress,
  oneLine,
  openOffers,
  ownEmails,
  pagesOnOffer,
  removeOffer,
  sourcesToReconnect,
  tooBig,
  unusableTokenHash,
  type TransferItem,
  type TransferRow,
} from "../lib/transfer.ts";

/**
 * Page ownership transfer (rules in lib/transfer.ts).
 *
 *   POST   /api/transfers               {pages: [id…] | page: id, email}: offer pages (the signed-in owner)
 *   GET    /api/transfers               this account's offers, newest first
 *   DELETE /api/transfers/:id           cancel an open offer
 *   POST   /api/transfers/view          {code}: the offer, for the recipient signed in with its address
 *   POST   /api/transfers/accept        {code}: accept (website or CLI session only)
 *   POST   /api/transfers/decline       {code}: decline (the code is enough)
 *   GET    /transfer                    the email's link: hands #<code> to the dashboard
 *
 * Every write is logged as an audit line (event transfer_*), with ids and
 * counts and never an address or a code.
 */
const transfers = new Hono<AppBindings>();
type C = Context<AppBindings>;

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TRANSFER_ID = /^tf_[a-z0-9]{16}$/;
const UNAVAILABLE = "Could not do that right now. Please try again.";

async function body(c: C): Promise<Record<string, unknown> | Response> {
  try {
    const b: unknown = await c.req.json();
    if (typeof b !== "object" || b === null || Array.isArray(b)) return apiError(c, 400, "invalid_input", "Request body must be a JSON object");
    return b as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && err.name === "BodyLimitError") throw err;
    return apiError(c, 400, "invalid_json", "The request body isn't valid JSON.");
  }
}

/**
 * The offering account, or the refusal. Signed in only: an update token
 * (body, header or Bearer) never counts here, and the answer says why.
 */
function offerer(c: C): number | Response {
  const user = c.get("user");
  if (user) return user.id;
  return apiError(
    c,
    401,
    "sign_in_required",
    "Sign in as the page's owner to transfer it (aired login, an API key, or the dashboard). An update token can't: it lets you edit a page's content, but giving the page with its views, recipients and data to another account is the owner's decision.",
  );
}

/** The sender's verified sign-in address: the only thing the offer email says about them. */
async function sender(c: C, uid: number): Promise<{ email: string | null }> {
  return { email: normalizeEmail((await fromOut(c, uid)).email) };
}

/** How old the account is, from its users row (0 when unknown, which counts as new). */
async function accountAgeMs(c: C, uid: number, now: number): Promise<number> {
  const r = await c.env.DB.prepare("SELECT created_at FROM users WHERE id = ?").bind(uid).first<{ created_at: string }>().catch(() => null);
  const at = r ? Date.parse(r.created_at) : NaN;
  return Number.isFinite(at) ? now - at : 0;
}

// POST /api/transfers — offer one or more pages to an address.
transfers.post("/transfers", rateLimit(TIERS.transfer_offer), async (c) => {
  const uid = offerer(c);
  if (uid instanceof Response) return uid;
  const b = await body(c);
  if (b instanceof Response) return b;

  const email = normalizeEmail(b.email);
  if (email === null) return apiError(c, 400, "invalid_input", "email must be one plain email address, like name@example.com", { field: "email" });
  const raw = Array.isArray(b.pages) ? b.pages : typeof b.page === "string" ? [b.page] : null;
  if (raw === null || raw.length === 0) return apiError(c, 400, "invalid_input", "pages is a list of page ids (or page: one id)", { field: "pages" });
  const ids = [...new Set(raw.filter((x): x is string => typeof x === "string"))];
  if (ids.length !== raw.length && ids.length === 0) return apiError(c, 400, "invalid_input", "pages is a list of page ids", { field: "pages" });
  if (ids.length > TRANSFER_LIMITS.maxPages) return apiError(c, 400, "invalid_input", `Up to ${TRANSFER_LIMITS.maxPages} pages in one offer`, { field: "pages" });

  const now = Date.now();
  try {
    if ((await ownEmails(c.env.DB, uid)).includes(email)) {
      return apiError(c, 400, "invalid_input", "That's your own address. Enter the address of the account you're giving the pages to.", { field: "email" });
    }
    // Every page live and this account's: anything else is "not found", as for any page that isn't yours.
    const pages: LoadedPage[] = [];
    for (const id of ids) {
      const page = PAGE_ID.test(id) ? await loadPage(c.env, id, now) : null;
      if (page === null || page.row.ownerId !== uid) return apiError(c, 404, "not_found", `Page not found in your account: ${id}`, { field: "pages", page: id });
      pages.push(page);
    }
    const offered = await pagesOnOffer(c.env.DB, ids, now);
    if (offered.length > 0) {
      return apiError(c, 409, "already_offered", `Already in an open transfer offer: ${offered.join(", ")}. Cancel that offer first (aired transfer list, or the dashboard).`, { pages: offered });
    }
    if ((await openOffers(c.env.DB, uid, now)) >= TRANSFER_LIMITS.pendingPerOwner) {
      return apiError(c, 429, "too_many_offers", `You have ${TRANSFER_LIMITS.pendingPerOwner} open transfer offers. Cancel some, or wait for them to be answered or expire.`);
    }
    if ((await offersToAddress(c.env.DB, email, now)) >= TRANSFER_LIMITS.perAddressDay) {
      return apiError(c, 429, "too_many_offers", "That address has had as many transfer offers as it can get today. Try again tomorrow.");
    }
    // A day's offers per account: fewer on Free and in an account's first week.
    const limited = (await getEntitlements(c.env, uid)).plan !== "pro" || (await accountAgeMs(c, uid, now)) < TRANSFER_LIMITS.newAccountMs;
    const daily = limited ? TRANSFER_LIMITS.perOwnerDayLimited : TRANSFER_LIMITS.perOwnerDay;
    if ((await offersByOwnerToday(c.env.DB, uid, now)) >= daily) {
      return apiError(c, 429, "too_many_offers", `You've sent ${daily} transfer offers today, the most ${limited ? "a Free or new account" : "an account"} can send in a day. Try again tomorrow.`);
    }
    // The email names the sender by their verified address and nothing else they chose.
    const from = await sender(c, uid);
    if (from.email === null) {
      return apiError(c, 403, "verified_email_required", "Transfer offers name you by your verified sign-in email, and your account doesn't have one. Sign in to aired with an email address, then try again.");
    }
    // Made outside the website (an API key, the CLI, an MCP app): it waits 24 hours, and the owner is told.
    const via = c.get("via");
    const hold = via !== "cookie";

    const mailer = emailSenderFor(c.env);
    if (mailer === null) return apiError(c, 503, "email_unavailable", "Email isn't set up on this server, so transfer offers can't be sent.");

    const id = newTransferId();
    const code = newOfferCode();
    const offer = await createOffer(c.env.DB, {
      id,
      fromOwner: uid,
      email,
      codeHash: await hashCode(code),
      pages: pages.map((p) => ({ id: p.row.id, title: p.row.title, size: p.row.size })),
      now,
      hold,
    });
    const fromEmail = from.email;
    try {
      await mailer.send(
        transferOfferEmail({
          to: email,
          fromEmail,
          count: pages.length,
          link: `${siteOrigin(c.env)}/transfer#${code}`,
          code,
          days: Math.round(TRANSFER_LIMITS.ttlMs / 86_400_000),
          availableAt: hold ? offer.acceptAfter : null,
        }),
      );
    } catch (err) {
      await removeOffer(c.env.DB, id).catch(() => {});
      console.error({ event: "transfer_email_failed", transfer: id, err: String(err) });
      return apiError(c, 503, "email_unavailable", "The offer email couldn't be sent, so nothing was offered. Please try again.");
    }
    console.log({ event: "transfer_offered", transfer: id, from: uid, pages: pages.length, via: c.get("via") });
    // Made without the website (an API key, the CLI, a connected app): the owner hears at once, to cancel within the hold if it wasn't them.
    if (hold) {
      const by = via === "key" ? "an API key" : via === "oauth" ? "a connected app (MCP)" : "the aired CLI";
      c.executionCtx.waitUntil(
        mailer.send(transferMadeEmail({ to: fromEmail, recipient: email, count: pages.length, via: by, dashboard: `${siteOrigin(c.env)}/dashboard#pages`, availableAt: offer.acceptAfter })).catch((err) => console.error({ event: "transfer_notice_failed", transfer: id, err: String(err) })),
      );
    }
    const items: TransferItem[] = pages.map((p) => ({ pageId: p.row.id, title: p.row.title, size: p.row.size, moved: false }));
    // The same answer whether or not the address has an aired account.
    return c.json(
      {
        transfer: offerOut(offer, items),
        message: `Offer sent to ${email}. Nothing moves until someone signed in to aired with that address accepts. It's open for ${Math.round(TRANSFER_LIMITS.ttlMs / 86_400_000)} days; you can cancel it until then.` +
          (hold ? ` Because it was made outside the aired website, it can't be accepted for 24 hours, and you've been emailed about it.` : ""),
      },
      201,
    );
  } catch (err) {
    console.error("transfer offer failed", { uid, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// GET /api/transfers — this account's offers.
transfers.get("/transfers", rateLimit(TIERS.transfer_code), async (c) => {
  const uid = offerer(c);
  if (uid instanceof Response) return uid;
  try {
    const list = await listOffers(c.env.DB, uid, Date.now());
    return c.json({ transfers: list.map((t) => offerOut(t, t.items)) });
  } catch (err) {
    console.error("transfer list failed", { uid, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// DELETE /api/transfers/:id — cancel an open offer.
transfers.delete("/transfers/:id", rateLimit(TIERS.transfer_code), async (c) => {
  const uid = offerer(c);
  if (uid instanceof Response) return uid;
  const id = c.req.param("id") ?? "";
  if (!TRANSFER_ID.test(id)) return apiError(c, 404, "not_found", "Transfer offer not found");
  try {
    const now = Date.now();
    const t = await offerById(c.env.DB, id, now);
    if (t === null || t.fromOwner !== uid) return apiError(c, 404, "not_found", "Transfer offer not found");
    if (!(await closeOffer(c.env.DB, id, "cancelled", now, uid))) {
      return apiError(c, 409, "not_open", `This offer is ${t.status} and can't be cancelled.`, { status: t.status });
    }
    console.log({ event: "transfer_cancelled", transfer: id, from: uid });
    return c.json({ ok: true, transfer: offerOut({ ...t, status: "cancelled", decidedAt: now }, await offerItems(c.env.DB, id)) });
  } catch (err) {
    console.error("transfer cancel failed", { id, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** What a code holder hears about an offer that isn't open any more. */
function notOpen(c: C, t: TransferRow): Response {
  const words: Record<string, string> = {
    expired: "This transfer offer has expired. Ask the sender to send a new one.",
    cancelled: "The sender cancelled this transfer offer.",
    declined: "This transfer offer was declined.",
    accepted: "This transfer offer was already accepted.",
    failed: "This transfer offer can't be accepted any more: its pages were deleted or expired.",
  };
  return apiError(c, 410, "offer_closed", words[t.status] ?? "This transfer offer is closed.", { status: t.status });
}

/**
 * The offer behind a code, for the recipient: signed in, and with the
 * offer's address as a verified sign-in email. Anyone else holding the code
 * hears only which address to sign in with, masked.
 */
async function recipientOffer(c: C, code: unknown): Promise<{ t: TransferRow; items: TransferItem[]; uid: number } | Response> {
  if (!isOfferCode(code)) return apiError(c, 404, "not_found", "That transfer code isn't valid. Copy the whole code from the email (it starts with tr_).");
  const user = c.get("user");
  if (!user) return apiError(c, 401, "sign_in_required", "Sign in to aired with the address the offer was sent to, then open the link again.");
  const now = Date.now();
  const t = await offerByCode(c.env.DB, code, now);
  if (t === null) return apiError(c, 404, "not_found", "That transfer code isn't valid. Copy the whole code from the email (it starts with tr_).");
  if (!(await hasVerifiedEmail(c.env.DB, user.id, t.toEmail))) {
    return apiError(c, 403, "wrong_account", `This offer was sent to ${maskEmail(t.toEmail)}. Sign in to aired with that address to accept it.`, { email: maskEmail(t.toEmail) });
  }
  if (t.fromOwner === user.id) return apiError(c, 400, "own_offer", "This is your own offer. Send it to someone else's address.");
  return { t, items: await offerItems(c.env.DB, t.id), uid: user.id };
}

/** Who the offer is from, as the recipient sees it. */
async function fromOut(c: C, uid: number): Promise<{ name: string | null; email: string | null }> {
  const r = await c.env.DB
    .prepare("SELECT u.name, u.login, (SELECT lower(email) FROM identities WHERE user_id = u.id AND email_verified = 1 AND email IS NOT NULL ORDER BY created_at LIMIT 1) AS email FROM users u WHERE u.id = ?")
    .bind(uid)
    .first<{ name: string | null; login: string; email: string | null }>()
    .catch(() => null);
  return { name: r?.name ? oneLine(r.name, 60) : null, email: r?.email ?? null };
}

// POST /api/transfers/view — the offer, for its recipient.
transfers.post("/transfers/view", rateLimit(TIERS.transfer_code), async (c) => {
  const b = await body(c);
  if (b instanceof Response) return b;
  try {
    const found = await recipientOffer(c, b.code);
    if (found instanceof Response) return found;
    const { t, items, uid } = found;
    const ent = await getEntitlements(c.env, uid);
    const movable = t.status === "pending" ? await stillMovable(c, t, items) : null;
    const live = movable !== null ? movable.map((r) => r.id) : items.map((i) => i.pageId);
    // Sizes as the pages are now: one may have grown since the offer.
    const size = new Map(movable?.map((r) => [r.id, r.size]) ?? []);
    const current = items.map((i) => ({ ...i, size: size.get(i.pageId) ?? i.size }));
    const big = tooBig(current.filter((i) => live.includes(i.pageId)), ent.maxBytes);
    return c.json({
      transfer: {
        id: t.id,
        status: t.status,
        email: t.toEmail,
        expires_at: new Date(t.expiresAt).toISOString(),
        from: await fromOut(c, t.fromOwner),
        ...(t.acceptAfter > Date.now() ? { available_at: new Date(t.acceptAfter).toISOString() } : {}),
      },
      warning: CODE_WARNING,
      pages: current.map((i) => ({ id: i.pageId, title: i.title, size: i.size, available: live.includes(i.pageId), fits: i.size <= ent.maxBytes })),
      plan: { name: ent.plan, max_bytes: ent.maxBytes },
      ...(big.length > 0 ? { blocked: { reason: "page_size", message: tooBigMessage(big, ent.maxBytes), upgrade_url: planLimitError("page_size", siteOrigin(c.env), "transfer").upgrade_url } } : {}),
    });
  } catch (err) {
    console.error("transfer view failed", { err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** Of the offer's pages, those that can still move (live and still the sender's), as they are now. */
/**
 * Whether taking these pages would put a Free account past its pages that
 * never expire or with a PIN (lib/free-limits.ts). The 402 (that limit's
 * upgrade prompt) keeps the offer open. Only with billing on, like every limit.
 */
async function transferOverPlan(
  c: C,
  uid: number,
  ent: Awaited<ReturnType<typeof getEntitlements>>,
  rows: Array<{ permanent: boolean; pin: boolean }>,
  /** The accept's own guard already refused: name the limit even if the count has moved since. */
  refused = false,
): Promise<Response | null> {
  if (!billingEnabled(c.env)) return null;
  const incoming = { permanent: rows.filter((r) => r.permanent).length, protected: rows.filter((r) => r.pin).length };
  const pinCapped = ent.protectedPages !== null && incoming.protected > 0;
  const liveCapped = ent.livePages !== null && incoming.permanent > 0;
  if (!pinCapped && !liveCapped) return null;
  const have = await ownerPlanCounts(c.env.DB, uid, Date.now());
  const pinOver = pinCapped && have.protected + incoming.protected > ent.protectedPages!;
  const liveOver = liveCapped && have.permanent + incoming.permanent > ent.livePages!;
  // Over a cap now; or, when the guard already refused, the capped kind it brings (live first).
  const place: "live_pages" | "protected_pages" | null = pinOver ? "protected_pages" : liveOver ? "live_pages" : refused ? (liveCapped ? "live_pages" : "protected_pages") : null;
  const hit: { place: "live_pages" | "protected_pages"; message: string; max: number } | null =
    place === "protected_pages"
      ? { place, max: ent.protectedPages!, message: `These pages would give you ${have.protected + incoming.protected} password-protected pages. Your Free plan keeps ${ent.protectedPages}. Remove a PIN from some of yours first, or get Pro for unlimited.` }
      : place === "live_pages"
        ? { place, max: ent.livePages!, message: `These pages would give you ${have.permanent + incoming.permanent} pages that never expire. Your Free plan keeps ${ent.livePages}. Delete or set an expiry on some of yours first, or get Pro for unlimited.` }
        : null;
  if (hit === null) return null;
  const url = await limitPrompt(c.env.DB, uid, hit.place, siteOrigin(c.env), Date.now());
  return c.json({ ...planLimitError(hit.place, siteOrigin(c.env), "transfer"), error: hit.message, upgrade_url: url, max: hit.max }, 402);
}

async function stillMovable(c: C, t: TransferRow, items: TransferItem[]): Promise<Array<{ id: string; title: string | null; size: number; permanent: boolean; pin: boolean }>> {
  const out: Array<{ id: string; title: string | null; size: number; permanent: boolean; pin: boolean }> = [];
  const now = Date.now();
  for (const i of items) {
    const page = await loadPage(c.env, i.pageId, now);
    if (page !== null && page.row.ownerId === t.fromOwner) out.push({ id: page.row.id, title: page.row.title, size: page.row.size, permanent: page.row.permanent, pin: page.row.pin !== null });
  }
  return out;
}

const metadataOf = (page: LoadedPage) => metadataFromRow(page.row, page.kv?.readCount ?? 0);

/** Said on the offer and after accepting: the pages run code someone else wrote. */
const CODE_WARNING = "These pages were written by the sender. Their code runs for everyone who opens them and can send what they collect anywhere: check them before you share them.";

function tooBigMessage(big: Array<{ title: string | null; size: number }>, max: number): string {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
  const names = big.slice(0, 3).map((b) => `“${oneLine(b.title, 60) || "Untitled page"}” (${mb(b.size)})`).join(", ");
  return `Your plan holds pages up to ${mb(max)}, and ${names}${big.length > 3 ? ` and ${big.length - 3} more` : ""} ${big.length === 1 ? "is" : "are"} bigger. Upgrade to Pro and accept again, or decline and ask the sender to leave ${big.length === 1 ? "it" : "them"} out.`;
}

// POST /api/transfers/accept — the recipient accepts; everything moves in one batch.
transfers.post("/transfers/accept", rateLimit(TIERS.transfer_code), async (c) => {
  // Never an agent: an API key or a connected app (MCP) can offer as the owner, never accept for anyone.
  const via = c.get("via");
  if (c.get("user") && via !== "cookie" && via !== "cli") {
    return apiError(c, 403, "accept_in_person", "Accept a transfer from the link in the email, the dashboard or `aired transfer accept` while signed in. API keys and connected apps can't accept for you.");
  }
  const b = await body(c);
  if (b instanceof Response) return b;
  let found: Awaited<ReturnType<typeof recipientOffer>>;
  try {
    found = await recipientOffer(c, b.code);
  } catch (err) {
    console.error("transfer accept lookup failed", { err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
  if (found instanceof Response) return found;
  const { t, items, uid } = found;
  if (t.status !== "pending") return notOpen(c, t);
  if (t.acceptAfter > Date.now()) {
    const at = new Date(t.acceptAfter).toISOString();
    return apiError(c, 409, "on_hold", `This offer can be accepted from ${at.slice(0, 16).replace("T", " ")} UTC. It was made outside the aired website, so its owner has 24 hours to cancel it.`, { available_at: at });
  }

  try {
    const rows = await stillMovable(c, t, items);
    const movable = rows.map((r) => r.id);
    if (movable.length === 0) {
      await failOffer(c.env.DB, t.id, Date.now());
      return notOpen(c, { ...t, status: "failed" });
    }
    // The plan: a page bigger than it holds blocks the accept (the offer stays open).
    const ent = await getEntitlements(c.env, uid);
    // Sizes from the pages as they are now, not as they were offered.
    const big = tooBig(rows.map((r) => ({ pageId: r.id, title: r.title, size: r.size })), ent.maxBytes);
    if (big.length > 0) {
      return c.json({ ...planLimitError("page_size", siteOrigin(c.env), "transfer"), error: tooBigMessage(big, ent.maxBytes), pages: big.map((p) => p.pageId) }, 402);
    }
    // The Free plan's page limits (lib/free-limits.ts): pages that never expire, and with a PIN.
    const over = await transferOverPlan(c, uid, ent, rows);
    if (over !== null) return over;

    // Read before the batch: what to tell the new owner, and viewers' tokens to revoke after.
    const reconnect = await sourcesToReconnect(c.env.DB, movable);
    let revokes: PendingRevoke[] = [];
    for (const id of movable) revokes = revokes.concat(await pendingPageRevokes(c.env, id).catch(() => []));

    const now = Date.now();
    const nonce = crypto.randomUUID();
    const tokenHash = unusableTokenHash();
    // The Free plan's caps, held in the batch's first statement: two accepts at once can't both pass.
    const caps = billingEnabled(c.env) && (ent.livePages !== null || ent.protectedPages !== null) ? { ownerId: uid, livePages: ent.livePages, protectedPages: ent.protectedPages } : null;
    const results = await c.env.DB.batch(
      acceptStatements(c.env.DB, { transfer: t, toUser: uid, nonce, pageIds: movable, reconnect, tokenHash, now }, (moved, args) => transferPagesStatement(c.env.DB, uid, tokenHash, now, moved, args), transferCapsSql(caps, movable, now)),
    );
    if (!(await acceptWon(c.env.DB, t.id, nonce))) {
      // Still pending: the caps stopped it (another write took the last place). That's the
      // plan-limit 402, never a conflict, even if the count has moved again since.
      if (caps !== null) {
        const pending = await offerById(c.env.DB, t.id, Date.now());
        if (pending !== null && pending.status === "pending") {
          return (await transferOverPlan(c, uid, ent, rows, true)) ?? apiError(c, 409, "conflict", "The offer changed while accepting. Open the link again.");
        }
      }
      const after = await offerById(c.env.DB, t.id, Date.now());
      return after !== null && after.status !== "pending" ? notOpen(c, after) : apiError(c, 409, "conflict", "The offer changed while accepting. Open the link again.");
    }
    const moved = releasedRows(results[results.length - 1], now);
    for (const row of moved) await refreshCache(c.env.PAGES_KV, row, now);
    if (revokes.length > 0) c.executionCtx.waitUntil(sendRevokes(c.env, revokes));
    // The previous owner's design-system logos become part of the pages, so they can't change them later.
    let logos = 0;
    for (const row of moved) {
      try {
        if (await detachBrandLogos(c.env, row.id)) {
          logos++;
          const page = await loadPage(c.env, row.id);
          const html = await c.env.PAGES_BUCKET.get(`pages/${row.id}/index.html`);
          if (page !== null && html !== null) c.executionCtx.waitUntil(refreshShot(c.env, row.id, metadataOf(page), await html.text(), html.etag, { replacing: true }));
        }
      } catch (err) {
        console.error({ event: "transfer_logo_copy_failed", transfer: t.id, page: row.id, err: String(err) });
      }
    }
    console.log({ event: "transfer_accepted", transfer: t.id, from: t.fromOwner, to: uid, pages: moved.length, reconnect: reconnect.length, viewer_revokes: revokes.length, logos });
    c.executionCtx.waitUntil(notifySender(c, t, true, moved.length, items.length));

    const movedIds = new Set(moved.map((r) => r.id));
    return c.json({
      ok: true,
      transfer: { id: t.id, status: "accepted" },
      pages: items.map((i) => ({ id: i.pageId, title: i.title, moved: movedIds.has(i.pageId), url: `${siteOrigin(c.env)}/p/${i.pageId}` })),
      logos_copied: logos,
      reconnect: reconnect.filter((s) => movedIds.has(s.pageId)).map((s) => ({ page: s.pageId, source: s.id, name: s.name, kind: s.kind })),
      notes: [
        "The pages, their history, views, recipient links, comments, responses and data are in your account now.",
        ...(reconnect.length > 0 ? ["Data sources that used the previous owner's token or sign-in are paused: reconnect them with your own account (dashboard → Data sources, or aired source)."] : []),
        logos > 0
          ? "The previous owner's design-system logo was copied into the page (a new version), so it no longer depends on their account."
          : "A design system's look stays as published; republish with one of yours to change it.",
        CODE_WARNING,
        "The pages' old update tokens no longer work. Update them signed in (aired update, MCP or the dashboard).",
      ],
    });
  } catch (err) {
    console.error("transfer accept failed", { transfer: t.id, err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

// POST /api/transfers/decline — closes the offer; the code alone is enough.
transfers.post("/transfers/decline", rateLimit(TIERS.transfer_code), async (c) => {
  const b = await body(c);
  if (b instanceof Response) return b;
  if (!isOfferCode(b.code)) return apiError(c, 404, "not_found", "That transfer code isn't valid.");
  try {
    const now = Date.now();
    const t = await offerByCode(c.env.DB, b.code, now);
    if (t === null) return apiError(c, 404, "not_found", "That transfer code isn't valid.");
    if (t.status !== "pending") return notOpen(c, t);
    if (!(await closeOffer(c.env.DB, t.id, "declined", now))) {
      const after = await offerById(c.env.DB, t.id, now);
      return notOpen(c, after ?? t);
    }
    console.log({ event: "transfer_declined", transfer: t.id, from: t.fromOwner, by: c.get("user")?.id ?? null });
    const items = await offerItems(c.env.DB, t.id);
    c.executionCtx.waitUntil(notifySender(c, t, false, 0, items.length));
    return c.json({ ok: true, transfer: { id: t.id, status: "declined" }, message: "Declined. The pages stay with the sender." });
  } catch (err) {
    console.error("transfer decline failed", { err: String(err) });
    return apiError(c, 503, "unavailable", UNAVAILABLE);
  }
});

/** Tell the sender what happened, at their own sign-in address. Best-effort. */
async function notifySender(c: C, t: TransferRow, accepted: boolean, moved: number, count: number): Promise<void> {
  try {
    const mailer = emailSenderFor(c.env);
    if (mailer === null) return;
    const r = await c.env.DB
      .prepare("SELECT lower(email) AS email FROM identities WHERE user_id = ? AND email_verified = 1 AND email IS NOT NULL ORDER BY created_at LIMIT 1")
      .bind(t.fromOwner)
      .first<{ email: string }>();
    const to = normalizeEmail(r?.email ?? null);
    if (to === null) return;
    await mailer.send(transferDecidedEmail({ to, recipient: t.toEmail, accepted, moved, count, dashboard: `${siteOrigin(c.env)}/dashboard` }));
  } catch (err) {
    console.error({ event: "transfer_notice_failed", transfer: t.id, err: String(err) });
  }
}

/**
 * GET /transfer — the page the email's buttons open. The code is after "#",
 * so it never reaches this server; the script keeps it in this tab's
 * sessionStorage (so it survives signing in) and opens the dashboard, which
 * shows the offer and asks before doing anything.
 */
const transferPage = new Hono<AppBindings>();
transferPage.get("/transfer", (c) => {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>aired — page transfer</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f6f6f7;color:#18181b}@media (prefers-color-scheme:dark){body{background:#0a0a0b;color:#ededef}}a{color:inherit}</style></head>
<body><p>Opening the transfer… <a href="/dashboard#transfer">Continue</a></p>
<script nonce="${nonce}">(function(){var h=location.hash.slice(1);var m=/^(tr_[A-Za-z0-9_-]{43})(?:\\.(accept|decline))?$/.exec(h);
if(m){try{sessionStorage.setItem("aired.transfer",JSON.stringify({code:m[1],intent:m[2]||null,at:Date.now()}))}catch(e){}}
try{history.replaceState(null,"","/transfer")}catch(e){}location.replace("/dashboard#transfer")})()</script></body></html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
});

export { transfers, transferPage };
