import { Hono } from "hono";
import type { Context } from "hono";
import type { AppBindings } from "../types.js";
import { requireAuth, requireWebSession } from "../middleware/auth.js";
import { requireCsrfHeader } from "../middleware/csrf.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { apiError } from "../lib/errors.ts";
import { billingEnabled, getEntitlements } from "../lib/entitlements.js";
import {
  PRO_PRICE_LINE,
  PROMPT_PLACES,
  countableClick,
  foundingOffer,
  isClientEvent,
  isPromptPlace,
  promptState,
  recordAnonymousClick,
  recordMark,
  type PromptPlace,
} from "../lib/upgrade-prompts.ts";

/**
 * Upgrade prompts for signed-in Free accounts (lib/upgrade-prompts.ts):
 * which places may show one now, the events the dashboard and home page
 * send, and /go/pro, the counted link the CLI and home page use.
 */
const upgradePrompts = new Hono<AppBindings>();

/** Signed in, billing on, and on Free: the only accounts that ever see a prompt. */
export async function promptsApply(c: Context<AppBindings>): Promise<boolean> {
  const user = c.get("user");
  if (user === null || !billingEnabled(c.env)) return false;
  return (await getEntitlements(c.env, user.id)).plan === "free";
}

// GET /api/upgrade-prompts — { eligible, places: { <place>: { show } }, price, offer }.
// eligible is false for Pro, or with billing off: then every show is false.
upgradePrompts.get("/upgrade-prompts", requireAuth, rateLimit(TIERS.prompts), async (c) => {
  const eligible = await promptsApply(c);
  const places = {} as Record<PromptPlace, { show: boolean }>;
  if (eligible) {
    const state = await promptState(c.env.DB, c.get("user")!.id, Date.now());
    for (const p of PROMPT_PLACES) places[p] = { show: state[p].show };
  } else {
    for (const p of PROMPT_PLACES) places[p] = { show: false };
  }
  return c.json({ eligible, places, price: PRO_PRICE_LINE, offer: eligible ? foundingOffer(c.env) : null });
});

// POST /api/upgrade-prompts/events — { place, event } from the dashboard or home page.
// 204 either way; nothing is kept for Pro or with billing off.
upgradePrompts.post("/upgrade-prompts/events", requireWebSession, requireCsrfHeader, rateLimit(TIERS.prompts), async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return apiError(c, 400, "bad_request", "Invalid JSON body");
  }
  const { place, event } = (typeof body === "object" && body !== null ? body : {}) as { place?: unknown; event?: unknown };
  if (!isPromptPlace(place)) return apiError(c, 400, "bad_request", `place must be one of: ${PROMPT_PLACES.join(", ")}`);
  if (!isClientEvent(event)) return apiError(c, 400, "bad_request", "event must be shown, dismissed, clicked or alert_on");
  if (await promptsApply(c)) await recordMark(c.env.DB, c.get("user")!.id, place, event, Date.now());
  return c.body(null, 204);
});

/**
 * GET /go/pro?from=<place> — a prompt's "Get Pro" link outside the
 * dashboard (the CLI's line, the home page). Counts a real click
 * (countableClick: no prefetches, no other site clicking for a signed-in
 * account, no anonymous hit without a user activation): by account as
 * `clicked` when the browser is signed in on Free, as a bare `clicked_anon`
 * when it isn't signed in. Then goes to the pricing page either way.
 */
const goPro = new Hono<AppBindings>();

goPro.get("/go/pro", rateLimit(TIERS.prompts), async (c) => {
  const from = c.req.query("from");
  const place = isPromptPlace(from) ? from : null;
  if (place !== null) {
    try {
      const user = c.get("user");
      const h = (name: string) => c.req.header(name);
      if (!countableClick(h, user !== null)) {
        // a prefetch, a scanner, or another site: redirect without counting
      } else if (user === null) {
        await recordAnonymousClick(c.env.DB, place, Date.now());
      } else if (await promptsApply(c)) {
        await recordMark(c.env.DB, user.id, place, "clicked", Date.now());
      }
    } catch (err) {
      console.error({ event: "upgrade_funnel_write_failed", step: "go_pro", error: String(err) });
    }
  }
  return c.redirect(place !== null ? `/pricing?ref=prompt-${place}` : "/pricing", 302);
});

export { upgradePrompts, goPro };
