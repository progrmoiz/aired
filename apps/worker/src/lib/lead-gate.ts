/**
 * "Ask for name and email before viewing" (lib/closing.ts), the check:
 * for the viewer (routes/viewer.ts), and for anything else that hands out
 * the page's content to a visitor, like downloads (routes/pdf.ts
 * viewerUnlocked). The form's own route is in routes/closing-viewer.ts.
 *
 * The gate applies to a page in an account whose owner turned it on and is
 * on Pro, unless the page is "only these people" (that gate already knows
 * who's looking). The signed-in owner always gets in. Anyone else needs the
 * lead_<id> cookie the form sets.
 *
 * A lead gate isn't an access control: anyone can type any name. It asks,
 * and records what it was told.
 */

import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { ClosingSettings } from "@aired/core";
import type { AppBindings } from "../types.js";
import { getEntitlements } from "./entitlements.ts";
import { leadCookieName, verifyLeadCookie } from "./closing.ts";
import { gateHeaders, leadGatePage, newNonce } from "./closing-gate.ts";

type Ctx = Context<AppBindings>;

type GatedPage = { id: string; title: string | null; ownerId: number | null; access?: "people" | null; closing?: ClosingSettings | null };

/** Whether this page's lead gate is on now: set, in an account on Pro, not a people-only page. */
export async function leadGateOn(c: Ctx, page: GatedPage): Promise<boolean> {
  if (page.closing == null || page.closing.lead === null || page.ownerId === null || page.access === "people") return false;
  try {
    return (await getEntitlements(c.env, page.ownerId)).closing.leads;
  } catch {
    // The plan can't be read: ask anyway, as the owner set it.
    return true;
  }
}

/**
 * For the viewer: null when the page has no lead gate (or it's the owner),
 * the email of a visitor who already gave theirs, or the gate page to send.
 */
export async function leadGate(c: Ctx, page: GatedPage): Promise<Response | { email: string } | null> {
  if (!(await leadGateOn(c, page))) return null;
  const user = c.get("user");
  if (user !== null && user !== undefined && user.id === page.ownerId) return null;
  const email = await verifyLeadCookie(c.env.SESSION_SECRET, page.id, getCookie(c, leadCookieName(page.id)), Math.floor(Date.now() / 1000));
  if (email !== null) return { email };
  const nonce = newNonce();
  return new Response(leadGatePage({ id: page.id, title: page.title ?? "", company: page.closing?.lead?.company === true, nonce }), { status: 200, headers: gateHeaders(nonce) });
}

/** For downloads: whether this visitor is past the lead gate (true when there is none). */
export async function leadUnlocked(c: Ctx, page: GatedPage): Promise<boolean> {
  const r = await leadGate(c, page);
  return !(r instanceof Response);
}
