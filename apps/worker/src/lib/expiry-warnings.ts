/**
 * "Your page expires in 7 days": one email to the owner of a page in an
 * account a week before it expires (lib/free-limits.ts EXPIRY_WARNING_DAYS).
 *
 * Which pages: in an account (a page without one has no address to write
 * to; it is warned on its own badge and at publish time instead), not
 * permanent, expiring 6 to 7 days from now, and set to last at least two
 * weeks (an expiry its owner chose for a day or a week needs no warning).
 * That covers Free accounts past their 25 pages that never expire, pages
 * claimed past that limit, and anyone who set a long expiry.
 *
 * Once per page: a D1 slot (lib/durable-limit.ts) keyed by the page, for
 * longer than the window, so the hourly runs that see it again skip it.
 * One email per owner per run, listing their pages. The cron runs every
 * five minutes; this job looks once an hour.
 *
 * Dependencies come in, so tests run it with fakes.
 */

import { EXPIRY_WARNING_MS, daysLeft } from "./free-limits.ts";

/** Pages looked at per run. */
export const WARN_BATCH = 200;
/** The window a page is looked for in: expiring between 6 and 7 days from now. */
export const WARN_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Pages that ran less than this get no warning. */
export const WARN_MIN_SPAN_MS = 14 * 24 * 60 * 60 * 1000;
/** How long a page's "warned" slot lasts: past its expiry. */
export const WARNED_SECONDS = 10 * 24 * 60 * 60;
/** Most pages listed in one email. */
const LIST_MAX = 20;

export type ExpiringPage = { id: string; ownerId: number; title: string | null; expiresAt: number };

export type WarnDeps = {
  expiring: (from: number, to: number, minSpanMs: number, limit: number) => Promise<ExpiringPage[]>;
  /** True the first time for this page (and records it). */
  firstWarning: (pageId: string) => Promise<boolean>;
  ownerEmail: (ownerId: number) => Promise<string | null>;
  /** Null when mail isn't set up. */
  send: ((m: { to: string; subject: string; text: string; html: string }) => Promise<void>) | null;
  origin: string;
  log?: (entry: Record<string, unknown>) => void;
};

/** Whether this cron run (every five minutes) is the hour's look. */
export function warningRunDue(nowMs: number): boolean {
  return new Date(nowMs).getUTCMinutes() < 5;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const oneLine = (s: string, max: number) => {
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The email for one owner's expiring pages. */
export function expiryWarningEmail(to: string, pages: ExpiringPage[], origin: string, nowMs: number): { to: string; subject: string; text: string; html: string } {
  const shown = pages.slice(0, LIST_MAX);
  const more = pages.length - shown.length;
  const name = (p: ExpiringPage) => oneLine(p.title || "Untitled page", 80);
  const when = (p: ExpiringPage) => new Date(p.expiresAt).toISOString().slice(0, 10);
  const first = shown[0]!;
  const subject = pages.length === 1
    ? oneLine(`“${name(first)}” expires in ${daysLeft(first.expiresAt, nowMs)} days`, 150)
    : `${pages.length} of your aired pages expire in a week`;
  const dashboard = `${origin}/dashboard`;
  const lines = shown.map((p) => `${name(p)}: expires ${when(p)} (${origin}/p/${p.id})`);
  if (more > 0) lines.push(`…and ${more} more.`);
  const keep = "To keep a page, open it on your dashboard and set it to never expire. Free keeps 25 pages that never expire; Pro keeps as many as you like.";
  const text = [
    pages.length === 1 ? "This page expires in a week:" : "These pages expire in a week:",
    "",
    ...lines.map((l) => `- ${l}`),
    "",
    keep,
    `Dashboard: ${dashboard}`,
    "",
    "After it expires, the link stops working.",
    "",
    "aired · aired.sh",
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 14px;font-size:15px;line-height:1.5">${pages.length === 1 ? "This page expires in a week:" : "These pages expire in a week:"}</p>
<ul style="margin:0 0 18px;padding-left:18px;font-size:14px;line-height:1.6;color:#3f3f46">${shown.map((p) => `<li><a href="${esc(`${origin}/p/${p.id}`)}" style="color:#18181b">${esc(name(p))}</a>: expires ${when(p)}</li>`).join("")}${more > 0 ? `<li>…and ${more} more.</li>` : ""}</ul>
<p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#3f3f46">${esc(keep)}</p>
<p style="margin:0 0 20px"><a href="${esc(dashboard)}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-size:14px;padding:9px 14px;border-radius:8px">Open your dashboard</a></p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#71717a">After it expires, the link stops working.</p>
</div></body></html>`;
  return { to, subject, text, html };
}

/** One run: find pages entering their warning week, and email each owner once per page. */
export async function sendExpiryWarnings(deps: WarnDeps, nowMs: number): Promise<{ looked: number; emailed: number; pages: number }> {
  if (deps.send === null) return { looked: 0, emailed: 0, pages: 0 };
  const to = nowMs + EXPIRY_WARNING_MS;
  const found = await deps.expiring(to - WARN_WINDOW_MS, to, WARN_MIN_SPAN_MS, WARN_BATCH);
  const byOwner = new Map<number, ExpiringPage[]>();
  for (const p of found) {
    if (!(await deps.firstWarning(p.id))) continue;
    byOwner.set(p.ownerId, [...(byOwner.get(p.ownerId) ?? []), p]);
  }
  let emailed = 0;
  let pages = 0;
  for (const [ownerId, list] of byOwner) {
    const address = await deps.ownerEmail(ownerId);
    if (address === null) continue;
    try {
      await deps.send(expiryWarningEmail(address, list, deps.origin, nowMs));
      emailed++;
      pages += list.length;
    } catch (err) {
      deps.log?.({ event: "expiry_warning_send_failed", owner: ownerId, err: String(err) });
    }
  }
  return { looked: found.length, emailed, pages };
}
