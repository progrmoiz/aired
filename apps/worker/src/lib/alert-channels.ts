/**
 * Alerts beyond email: the rules, with no storage. Which URLs a Slack or
 * webhook channel may have, the event payload, how a webhook is signed, the
 * Slack message, and one delivery attempt. Storage is lib/alert-store.ts, the
 * queue and cron lib/alert-events.ts, the routes routes/alerts.ts.
 *
 * A delivery never reaches what it shouldn't (server-side request forgery):
 * it goes through lib/source-net.ts safeFetch, which checks the URL before
 * sending (https, port 443, no credentials, a public name or IP, never
 * loopback, private, link-local or metadata addresses, never aired itself),
 * resolves the name and refuses one that points at a private address, and
 * refuses any redirect on a POST. Each attempt has a short deadline and
 * reads at most a few KB of the answer, which is never stored or shown.
 *
 * Webhook signature (Stripe-style, works in Zapier/Make/n8n code steps):
 *   X-Aired-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * The secret (whsec_…) is shown once when the webhook is made or rotated.
 *
 * Runtime imports: lib/source-net.ts and the limits, both import-free beyond
 * their own limits, so tests load this directly.
 */

import { checkSourceUrl, safeFetch, SourceFetchError, type Resolver } from "./source-net.ts";
import { ALERT_EVENTS, DELIVERY_READ_BYTES, DELIVERY_TIMEOUT_MS, type AlertEvent } from "./alert-limits.ts";

export type ChannelKind = "slack" | "webhook";

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ALPHANUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function randomChars(n: number): string {
  // Rejection sampling: 248 = 62 * 4, so every character is equally likely.
  let out = "";
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 248 && out.length < n) out += ALPHANUM[b % 62];
    }
  }
  return out;
}

export const CHANNEL_ID = /^ch_[A-Za-z0-9]{16}$/;
export const newChannelId = (): string => `ch_${randomChars(16)}`;
export const newEventId = (): string => `evt_${randomChars(20)}`;
/** A webhook signing secret: whsec_ and 32 random bytes. */
export const newSigningSecret = (): string => `whsec_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;

// --- URLs ---------------------------------------------------------------------------

export type ChannelUrlCheck = { ok: true; url: string; hint: string } | { ok: false; error: string };

/** What the dashboard shows of a URL that is a secret in itself: host, then the last 4 characters. */
export function urlHint(url: URL): string {
  const tail = (url.pathname + url.search).replace(/\/+$/, "");
  return `${url.hostname}/…${tail.slice(-4)}`;
}

/**
 * A Slack channel's URL: an incoming webhook (or a Workflow Builder
 * trigger) on https://hooks.slack.com, nothing else.
 */
export function checkSlackUrl(raw: unknown): ChannelUrlCheck {
  if (typeof raw !== "string" || raw.length > 500) return { ok: false, error: "Paste the Slack incoming webhook URL (https://hooks.slack.com/services/…)." };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: "That isn't a URL. Paste the Slack incoming webhook URL (https://hooks.slack.com/services/…)." };
  }
  if (url.protocol !== "https:" || url.hostname !== "hooks.slack.com" || (url.port !== "" && url.port !== "443") || url.username !== "" || url.password !== "") {
    return { ok: false, error: "A Slack URL starts with https://hooks.slack.com/." };
  }
  if (!/^\/(services|triggers|workflows)\/[A-Za-z0-9/_-]{8,300}$/.test(url.pathname) || url.search !== "" || url.hash !== "") {
    return { ok: false, error: "That isn't a Slack incoming webhook URL (https://hooks.slack.com/services/T…/B…/…)." };
  }
  return { ok: true, url: url.toString(), hint: urlHint(url) };
}

/**
 * A webhook's URL: https, a public host (lib/source-net.ts checkSourceUrl,
 * before any network), at most 1,000 characters. The name's addresses are
 * checked again on every delivery.
 */
export function checkWebhookUrl(raw: unknown, ownHosts: readonly string[]): ChannelUrlCheck {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: "Give the endpoint's https:// URL." };
  if (raw.length > 1000) return { ok: false, error: "That URL is over 1,000 characters." };
  const check = checkSourceUrl(raw.trim(), ownHosts);
  if (!check.ok) return { ok: false, error: check.error.replace(/fetched/g, "used for a webhook").replace("A source can't fetch aired itself.", "A webhook can't point at aired itself.") };
  if (check.url.hash !== "") check.url.hash = "";
  return { ok: true, url: check.url.toString(), hint: urlHint(check.url) };
}

/** The events a channel listens to, checked; all of them when left out. */
export function parseEvents(raw: unknown): { ok: true; events: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, events: [...ALERT_EVENTS] };
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ALERT_EVENTS.length * 2) return { ok: false, error: `events is a list of: ${ALERT_EVENTS.join(", ")}.` };
  const out = new Set<string>();
  for (const e of raw) {
    if (typeof e !== "string" || !(ALERT_EVENTS as readonly string[]).includes(e)) return { ok: false, error: `events is a list of: ${ALERT_EVENTS.join(", ")}.` };
    out.add(e);
  }
  return { ok: true, events: ALERT_EVENTS.filter((e) => out.has(e)) };
}

/** A channel's name: one line, 1–60 characters, or the default. */
export function cleanChannelName(raw: unknown, fallback: string): string | null {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  if (s === "") return null;
  const chars = [...s];
  return chars.length > 60 ? chars.slice(0, 60).join("") : s;
}

// --- The event ------------------------------------------------------------------------

export type AlertPayload = {
  id: string;
  type: AlertEvent;
  created_at: string;
  page: { id: string; title: string; url: string; dashboard_url: string } | null;
  data: Record<string, unknown>;
};

/** The event as JSON, at most 16 KB: a bigger `data` is replaced by a note (the dashboard has it all). */
export function payloadJson(p: AlertPayload): string {
  const s = JSON.stringify(p);
  if (s.length <= 16_384) return s;
  return JSON.stringify({ ...p, data: { truncated: true } });
}

// --- Signing ------------------------------------------------------------------------------

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
  let hex = "";
  for (const b of sig) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** The X-Aired-Signature header for a body sent at `tSec`. */
export async function signatureHeader(secret: string, body: string, tSec: number): Promise<string> {
  return `t=${tSec},v1=${await hmacHex(secret, `${tSec}.${body}`)}`;
}

/**
 * Check an X-Aired-Signature header, as a receiver would (docs and tests):
 * the HMAC must match and t be within `toleranceSec` of now.
 */
export async function verifySignature(secret: string, header: string | null, body: string, nowSec: number, toleranceSec = 300): Promise<boolean> {
  if (typeof header !== "string" || header.length > 1000) return false;
  let t = NaN;
  const sigs: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2);
    if (k?.trim() === "t") t = Number(v);
    else if (k?.trim() === "v1" && v !== undefined) sigs.push(v.trim());
  }
  if (!Number.isInteger(t) || Math.abs(nowSec - t) > toleranceSec) return false;
  const want = await hmacHex(secret, `${t}.${body}`);
  // Constant time over the expected length.
  return sigs.some((s) => {
    if (s.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= s.charCodeAt(i) ^ want.charCodeAt(i);
    return diff === 0;
  });
}

// --- Slack -----------------------------------------------------------------------------------

/** Text for Slack's mrkdwn: &, < and > escaped, so nothing can make a link or a mention (<!channel>). One line, capped. */
export function slackEscape(v: string, max = 300): string {
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  const chars = [...s];
  const cut = chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : s;
  return cut.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Words a visitor wrote (or a name they gave), for Slack: escaped as above, and
 * with a zero-width space after "://" and after each dot between letters or
 * digits (any script), so Slack doesn't turn a bare address or domain into a link.
 */
export function slackVisitor(v: string, max = 300): string {
  return slackEscape(v, max).replace(/:\/\//g, ":\u200b//").replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, ".\u200b");
}

/** A link Slack shows as text: the URL is ours (https, no |, < or >), the label escaped. */
function slackLink(url: string, label: string): string {
  if (!/^https:\/\/[^\s|<>]+$/.test(url)) return slackEscape(label);
  return `<${url}|${slackEscape(label, 120)}>`;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The Slack message for an event: plain text with mrkdwn, everything from people escaped. */
export function slackMessage(p: AlertPayload): { text: string; unfurl_links: false; unfurl_media: false } {
  const page = p.page === null ? "your page" : slackLink(p.page.url, p.page.title || "your page");
  const d = p.data;
  let line: string;
  switch (p.type) {
    case "page.opened": {
      const r = d.recipient as { name?: unknown } | null | undefined;
      const who = str(r?.name) ?? "Someone";
      const where = [str(d.country), str(d.device)].filter(Boolean).join(", ");
      line = `:eyes: *${slackVisitor(who, 80)}* opened ${page}${where ? ` (${slackEscape(where, 60)})` : ""}`;
      break;
    }
    case "comment.created": {
      const who = str(d.author) ?? "Someone";
      const body = str(d.body) ?? "";
      line = `:speech_balloon: *${slackVisitor(who, 80)}* ${d.reply === true ? "replied" : "commented"} on ${page}${body ? `: “${slackVisitor(body, 280)}”` : ""}`;
      break;
    }
    case "response.created":
      line = `:inbox_tray: New response on ${page}${str(d.summary) ? `: ${slackVisitor(str(d.summary)!, 280)}` : ""}`;
      break;
    case "page.accepted": {
      const who = str(d.name) ?? str(d.email) ?? "Someone";
      line = `:white_check_mark: *${slackVisitor(who, 80)}* accepted ${page}`;
      break;
    }
    default:
      line = ":wave: aired is connected. You'll get opens, comments, responses and acceptances here.";
  }
  const dash = p.page !== null ? `  ${slackLink(p.page.dashboard_url, "See it on aired")}` : "";
  return { text: `${line}${dash}`, unfurl_links: false, unfurl_media: false };
}

// --- One delivery ------------------------------------------------------------------------------

export type DeliveryResult = { ok: boolean; status: number; error: string | null; ms: number; permanent: boolean };

export type DeliveryNet = { fetcher: typeof fetch; resolve: Resolver; ownHosts: readonly string[] };

/**
 * Send one event to one channel. Never throws. `permanent` means retrying
 * won't help: the URL is refused, or the endpoint said it's gone (410), or
 * Slack said the webhook or channel is gone.
 */
export async function deliver(
  channel: { kind: ChannelKind; url: string; secret: string | null },
  p: AlertPayload,
  net: DeliveryNet,
  nowMs = Date.now(),
): Promise<DeliveryResult> {
  const started = Date.now();
  const body = channel.kind === "slack" ? JSON.stringify(slackMessage(p)) : payloadJson(p);
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "aired-webhooks/1" };
  if (channel.kind === "webhook") {
    headers["X-Aired-Event"] = p.type;
    headers["X-Aired-Delivery"] = p.id;
    if (channel.secret !== null) headers["X-Aired-Signature"] = await signatureHeader(channel.secret, body, Math.floor(nowMs / 1000));
  }
  // A Slack URL must still be Slack's at send time (it was checked when saved).
  if (channel.kind === "slack" && !checkSlackUrl(channel.url).ok) return { ok: false, status: 0, error: "Not a Slack webhook URL.", ms: 0, permanent: true };
  try {
    const res = await safeFetch(channel.url, { method: "POST", headers, body }, {
      deadline: started + DELIVERY_TIMEOUT_MS,
      maxBytes: DELIVERY_READ_BYTES,
      ownHosts: net.ownHosts,
      resolve: net.resolve,
      fetcher: net.fetcher,
    });
    return { ok: true, status: res.status, error: null, ms: Date.now() - started, permanent: false };
  } catch (err) {
    const ms = Date.now() - started;
    if (err instanceof SourceFetchError) {
      const status = err.status ?? 0;
      switch (err.code) {
        case "blocked_url":
          return { ok: false, status: 0, error: err.message.replace(/fetched/g, "used"), ms, permanent: true };
        case "dns":
          return { ok: false, status: 0, error: "The endpoint's name didn't resolve.", ms, permanent: false };
        case "timeout":
          return { ok: false, status: 0, error: `No answer within ${DELIVERY_TIMEOUT_MS / 1000} s.`, ms, permanent: false };
        case "too_large":
          // A 2xx whose answer was long: it was delivered.
          return { ok: true, status: 200, error: null, ms, permanent: false };
        case "http_error":
          if (status >= 300 && status < 400) return { ok: false, status, error: "The endpoint answered with a redirect; webhooks don't follow redirects.", ms, permanent: false };
          return { ok: false, status, error: `The endpoint answered ${status}.`, ms, permanent: status === 410 || (channel.kind === "slack" && (status === 403 || status === 404)) };
        default:
          return { ok: false, status, error: "Couldn't reach the endpoint.", ms, permanent: false };
      }
    }
    return { ok: false, status: 0, error: "Couldn't reach the endpoint.", ms, permanent: false };
  }
}
