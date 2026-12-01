/**
 * The daily or weekly digest email: who opened what since the last one.
 * Free on every plan (Pro names the people; Free gets counts per page). Off
 * until the owner turns it on in Settings (or the API, CLI or MCP); every
 * email has a turn-off link, signed for that account, that asks once before
 * turning it off (so a mail scanner following links can't).
 *
 * Sent by the 5-minute cron when due (next_at), in the owner's hour and time
 * zone. Nothing happened, no email: the schedule just moves on. Only to the
 * account's own email, plain text and escaped HTML, no images or tracking.
 */

import { emailSenderFor, type EmailEnv, type EmailSender } from "./email-sender.ts";
import { getEntitlements, type EntitlementsEnv } from "./entitlements.ts";
import { siteOrigin } from "./origin.ts";
import { durationWords, oneLine, parseRecipientKey } from "./opens.ts";
import { ownerEmail } from "./opens-store.ts";
import { DIGEST_PAGES_MAX, DIGEST_PEOPLE_MAX, DIGEST_RUN_BUDGET_MS, DIGESTS_PER_RUN } from "./alert-limits.ts";
import { advanceDigest, dueDigests, type DigestFrequency } from "./alert-store.ts";

export type DigestEnv = EmailEnv & EntitlementsEnv & { DB: D1Database; SESSION_SECRET: string; SITE_ORIGIN?: string };

// --- The schedule -------------------------------------------------------------------

/** Whether a time zone name is one Intl knows. */
export function validTimezone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Hour (0–23) and weekday (0 Sunday) of an instant in a time zone. */
function localParts(ms: number, tz: string): { hour: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23", weekday: "short" }).formatToParts(new Date(ms));
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const weekday = WEEKDAYS.indexOf(parts.find((p) => p.type === "weekday")?.value ?? "Sun");
  return { hour, weekday: weekday < 0 ? 0 : weekday };
}

/**
 * The next time the digest is due after `after`: the next whole UTC hour at
 * which it is `hour` o'clock in `tz` (and `weekday`, for weekly). Steps an
 * hour at a time, at most 8 days of hours, so it's linear and bounded, and
 * handles time zones off by 30 or 45 minutes by checking whole UTC hours
 * plus the zone's offset minute.
 */
export function nextDigestAt(after: number, frequency: Exclude<DigestFrequency, "off">, hour: number, weekday: number, tz: string): number {
  const zone = validTimezone(tz) ? tz : "UTC";
  // The zone's minute offset (e.g. India :30) so we land on its whole hour.
  const minute = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, minute: "numeric" }).format(new Date(after))) || 0;
  const offsetMin = (minute - new Date(after).getUTCMinutes() + 60) % 60;
  let t = Math.floor(after / 3_600_000) * 3_600_000 + offsetMin * 60_000;
  if (t <= after) t += 3_600_000;
  for (let i = 0; i < 24 * 8 + 2; i++, t += 3_600_000) {
    const p = localParts(t, zone);
    if (p.hour === hour && (frequency === "daily" || p.weekday === weekday)) return t;
  }
  return after + (frequency === "daily" ? 86_400_000 : 7 * 86_400_000);
}

// --- Turning it off from the email ------------------------------------------------------

/** 128 bits of HMAC-SHA256 over the account id, with a key only for this link. */
export async function digestOffSig(secret: string, ownerId: number): Promise<string> {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`aired-digest-off:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(ownerId))));
  return [...bytes.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function digestOffUrl(env: DigestEnv, ownerId: number): Promise<string> {
  return `${siteOrigin(env)}/digest/off?u=${ownerId}&s=${await digestOffSig(env.SESSION_SECRET, ownerId)}`;
}

export async function checkDigestOff(secret: string, u: unknown, s: unknown): Promise<number | null> {
  if (typeof u !== "string" || !/^[1-9]\d{0,15}$/.test(u) || typeof s !== "string" || !/^[0-9a-f]{32}$/.test(s)) return null;
  const id = Number(u);
  const want = await digestOffSig(secret, id);
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ s.charCodeAt(i);
  return diff === 0 ? id : null;
}

// --- What goes in it ------------------------------------------------------------------------

export type DigestPage = { id: string; title: string; opens: number; people: Array<{ name: string; opens: number; seconds: number | null }>; others: number; comments: number };

/** The owner's pages opened (or commented on) since `since`, busiest first. */
export async function digestPages(db: D1Database, ownerId: number, since: number, names: boolean): Promise<DigestPage[]> {
  const opens = await db
    .prepare(
      `SELECT o.page_id, o.recipient, COUNT(*) AS n, SUM(o.ms) AS ms, MAX(o.limited) AS limited FROM page_opens o
       JOIN pages p ON p.id = o.page_id AND p.owner_id = o.owner_id AND p.deleted_at IS NULL
       WHERE o.owner_id = ? AND o.opened_at >= ? GROUP BY o.page_id, o.recipient LIMIT 5000`,
    )
    .bind(ownerId, since)
    .all<{ page_id: string; recipient: string; n: number; ms: number; limited: number }>();
  const comments = await db
    .prepare(
      `SELECT t.page_id, COUNT(*) AS n FROM comment_threads t JOIN pages p ON p.id = t.page_id AND p.owner_id = t.owner_id AND p.deleted_at IS NULL
       WHERE t.owner_id = ? AND t.created_at >= ? GROUP BY t.page_id LIMIT 1000`,
    )
    .bind(ownerId, since)
    .all<{ page_id: string; n: number }>()
    .catch(() => ({ results: [] as Array<{ page_id: string; n: number }> }));
  const byPage = new Map<string, DigestPage>();
  const get = (id: string) => {
    let p = byPage.get(id);
    if (p === undefined) byPage.set(id, (p = { id, title: "", opens: 0, people: [], others: 0, comments: 0 }));
    return p;
  };
  const linkTokens = new Set<string>();
  for (const r of opens.results ?? []) {
    const p = get(r.page_id);
    p.opens += r.n;
    const key = parseRecipientKey(r.recipient);
    if (!names || key === null) {
      p.others += r.n;
      continue;
    }
    if (key.kind === "link") linkTokens.add(key.token);
    p.people.push({ name: key.kind === "email" ? key.email : key.kind === "typed" ? `${key.email} (typed at the page, not verified)` : `l:${key.token}`, opens: r.n, seconds: r.limited ? null : Math.round((r.ms ?? 0) / 1000) });
  }
  for (const r of comments.results ?? []) get(r.page_id).comments += r.n;
  const ids = [...byPage.keys()];
  if (ids.length === 0) return [];
  // Titles and link names, in chunks under D1's bound-parameter limit.
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const t = await db.prepare(`SELECT id, title FROM pages WHERE id IN (${part.map(() => "?").join(", ")})`).bind(...part).all<{ id: string; title: string | null }>();
    for (const r of t.results ?? []) get(r.id).title = r.title ?? "";
    if (linkTokens.size > 0) {
      const l = await db
        .prepare(`SELECT page_id, token, name FROM recipient_links WHERE owner_id = ? AND page_id IN (${part.map(() => "?").join(", ")})`)
        .bind(ownerId, ...part)
        .all<{ page_id: string; token: string; name: string }>();
      const names = new Map((l.results ?? []).map((r) => [`${r.page_id}|${r.token}`, r.name]));
      for (const id of part) for (const person of get(id).people) if (person.name.startsWith("l:")) person.name = names.get(`${id}|${person.name.slice(2)}`) ?? "A recipient link";
    }
  }
  const out = [...byPage.values()];
  for (const p of out) p.people.sort((a, b) => b.opens - a.opens || a.name.localeCompare(b.name));
  return out.sort((a, b) => b.opens + b.comments - (a.opens + a.comments) || a.id.localeCompare(b.id));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function digestEmail(opts: {
  to: string; frequency: "daily" | "weekly"; pages: DigestPage[]; names: boolean; origin: string; offUrl: string; settingsUrl: string;
}): { to: string; subject: string; text: string; html: string } {
  const shown = opts.pages.slice(0, DIGEST_PAGES_MAX);
  const more = opts.pages.length - shown.length;
  const totalOpens = opts.pages.reduce((n, p) => n + p.opens, 0);
  const span = opts.frequency === "daily" ? "today" : "this week";
  const subject = oneLine(`${totalOpens} open${totalOpens === 1 ? "" : "s"} across ${opts.pages.length} page${opts.pages.length === 1 ? "" : "s"} ${span}`, 150);
  const pageLines = shown.map((p) => {
    const title = oneLine(p.title || "Untitled page", 80);
    const head = `${title}: ${p.opens} open${p.opens === 1 ? "" : "s"}${p.comments > 0 ? `, ${p.comments} new comment${p.comments === 1 ? "" : "s"}` : ""}`;
    const people = p.people.slice(0, DIGEST_PEOPLE_MAX).map((x) => `${oneLine(x.name, 80)} (${x.opens}×${x.seconds !== null && x.seconds > 0 ? `, ${durationWords(x.seconds)}` : ""})`);
    const extra = p.people.length - Math.min(p.people.length, DIGEST_PEOPLE_MAX);
    const who = people.length > 0 ? `${people.join(", ")}${extra > 0 ? ` and ${extra} more` : ""}${p.others > 0 ? `, plus ${p.others} other open${p.others === 1 ? "" : "s"}` : ""}` : "";
    return { head, who, url: `${opts.origin}/dashboard#page/${encodeURIComponent(p.id)}/opens` };
  });
  const text = [
    `Your aired ${opts.frequency} digest.`,
    ``,
    ...pageLines.flatMap((l) => [`- ${l.head}`, ...(l.who ? [`  ${l.who}`] : []), `  ${l.url}`]),
    ...(more > 0 ? [`…and ${more} more pages.`] : []),
    ...(opts.names ? [] : [``, `Pro shows who opened each page and for how long: ${opts.origin}/pricing?ref=digest`]),
    ``,
    `Change the schedule: ${opts.settingsUrl}`,
    `Turn this digest off: ${opts.offUrl}`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired · ${opts.frequency} digest</p>
${pageLines.map((l) => `<div style="margin:0 0 14px"><a href="${esc(l.url)}" style="font-size:15px;color:#18181b;font-weight:500">${esc(l.head)}</a>${l.who ? `<div style="font-size:13px;line-height:1.5;color:#52525b;margin-top:2px">${esc(l.who)}</div>` : ""}</div>`).join("\n")}
${more > 0 ? `<p style="font-size:13px;color:#52525b">…and ${more} more pages.</p>` : ""}
${opts.names ? "" : `<p style="font-size:13px;color:#52525b"><a href="${esc(opts.origin)}/pricing?ref=digest" style="color:#18181b">Pro</a> shows who opened each page and for how long.</p>`}
<p style="margin:20px 0 0;font-size:12px;line-height:1.5;color:#71717a"><a href="${esc(opts.settingsUrl)}" style="color:#71717a">Change the schedule</a> · <a href="${esc(opts.offUrl)}" style="color:#71717a">Turn this digest off</a></p>
</div></body></html>`;
  return { to: opts.to, subject, text, html };
}

// --- The cron job ---------------------------------------------------------------------------

export async function runDigests(env: DigestEnv, now = Date.now(), sender: EmailSender | null = emailSenderFor(env), budgetMs = DIGEST_RUN_BUDGET_MS): Promise<{ due: number; sent: number }> {
  const started = Date.now();
  const due = await dueDigests(env.DB, now, DIGESTS_PER_RUN);
  let sent = 0;
  for (const d of due) {
    if (Date.now() - started >= budgetMs) break;
    if (d.frequency === "off" || d.nextAt === null) continue;
    try {
      if (sender === null) {
        console.error({ event: "digest_email_not_configured" });
        break;
      }
      const next = nextDigestAt(now, d.frequency, d.hour, d.weekday, d.timezone);
      const period = d.frequency === "daily" ? 86_400_000 : 7 * 86_400_000;
      // Since the last one, but never more than one period (plus an hour) back.
      const since = Math.max(d.lastSentAt ?? 0, now - period - 3_600_000);
      // Claim first: only one run moves it on, so only one sends.
      if (!(await advanceDigest(env.DB, d.ownerId, d.nextAt, next, null))) continue;
      const to = await ownerEmail(env.DB, d.ownerId);
      if (to === null) continue;
      const ent = await getEntitlements(env, d.ownerId);
      if (!ent.alerts.digest) continue;
      const pages = await digestPages(env.DB, d.ownerId, since, ent.alerts.digestNames);
      if (pages.length === 0) continue;
      const origin = siteOrigin(env);
      await sender.send(digestEmail({ to, frequency: d.frequency, pages, names: ent.alerts.digestNames, origin, offUrl: await digestOffUrl(env, d.ownerId), settingsUrl: `${origin}/dashboard#settings/alerts` }));
      await env.DB.prepare("UPDATE digest_settings SET last_sent_at = ? WHERE owner_id = ?").bind(now, d.ownerId).run();
      sent++;
    } catch (err) {
      console.error({ event: "digest_failed", owner: d.ownerId, error: String(err) });
    }
  }
  if (due.length > 0) console.log({ event: "digests", due: due.length, sent });
  return { due: due.length, sent };
}
