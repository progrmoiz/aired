/**
 * "See who opened it": the rules, with no storage. Who counts as an open,
 * the open token a page load carries, visits, the owner's report and the
 * alert email. Storage is lib/opens-store.ts, the beacon script
 * lib/open-beacon.ts, the routes routes/opens.ts.
 *
 * What an open is: a page load on an owned page that ran in a real browser
 * and was visible for at least OPEN_MIN_MS. Three filters:
 *   1. At serve time (isBotAgent, prefetch headers): link unfurlers, crawlers,
 *      email security scanners, headless browsers and HTTP libraries get no
 *      beacon at all. Neither does the page's owner (signed in, or holding
 *      the update token).
 *   2. In the browser (lib/open-beacon.ts): navigator.webdriver, a zero-size
 *      screen and prerendering send nothing; time counts only while visible.
 *   3. At the beacon (routes/opens.ts): the token must be signed for this page
 *      and its current gate, and the user agent is checked again.
 *
 * Privacy: never the IP, the user agent or a cookie. The load id is random
 * per page load, so it can't follow anyone across loads or pages. Country
 * comes from Cloudflare's CF-IPCountry, device is a four-way class. With Do
 * Not Track or Global Privacy Control, the open still counts (as the page's
 * view count does) but no time, slides, country or device are kept.
 *
 * No runtime imports beyond import-free modules, so tests load it directly.
 */

import { OPEN_MAX_MS, VISIT_GAP_MS, type OpenLimits } from "./open-limits.ts";

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** A recipient link's token: the ?r= value and the link's id. */
export const LINK_TOKEN = /^[A-Za-z0-9]{12}$/;
const LOAD_ID = /^[A-Za-z0-9_-]{22}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// --- Who isn't a person -------------------------------------------------------

/**
 * User agents that never count: link unfurlers (Slack, iMessage, which
 * borrows facebookexternalhit/Twitterbot, WhatsApp, Teams, Discord…),
 * crawlers, AI fetchers, email security scanners that open links, uptime
 * checkers, headless browsers and HTTP libraries. Matched case-insensitively
 * anywhere in the string. Real browsers that a scanner drives with a normal
 * user agent are left to the browser-side checks.
 */
const BOT_AGENT = new RegExp(
  [
    // Generic words crawlers and fetchers put in their names.
    "bot\\b", "bot/", "crawl", "spider", "slurp", "scrape", "preview", "unfurl", "fetch", "monitor", "scanner", "validator",
    // Link unfurlers. iMessage borrows facebookexternalhit and Twitterbot. In-app
    // browsers people really read in (LinkedIn, Snapchat, LINE, KakaoTalk…) are not here.
    "facebookexternalhit", "facebot", "twitterbot", "slackbot", "slack-imgproxy", "discordbot", "telegrambot", "whatsapp",
    "linkedinbot", "skypeuri", "microsoftpreview", "ms-office", "microsoft office", "embedly", "iframely", "pinterestbot",
    "redditbot", "applebot", "bingpreview", "google-pagerenderer", "googleimageproxy", "google-inspectiontool", "mediapartners",
    "adsbot", "snap url preview", "kakaotalk-scrap", "vkshare", "nuzzel", "outbrain", "qwantify",
    // Headless and automated browsers, page testers, uptime checks.
    "headlesschrome", "headless", "phantomjs", "puppeteer", "playwright", "selenium", "lighthouse", "pagespeed", "ptst",
    "pingdom", "uptimerobot", "statuscake", "datadog", "newrelic", "site24x7", "gtmetrix",
    // Email security scanners that open every link in a message.
    "mimecast", "proofpoint", "barracuda", "zscaler", "forcepoint", "trendmicro", "trend micro", "sophos", "ironport",
    "fireeye", "paloalto", "checkpoint", "safelinks", "safe links",
    // AI fetchers and search crawlers.
    "gptbot", "chatgpt-user", "oai-searchbot", "claudebot", "claude-user", "claude-searchbot", "anthropic", "perplexity",
    "bytespider", "amazonbot", "meta-externalagent", "ccbot", "cohere", "duckduckbot", "yandexbot", "baiduspider",
    "semrush", "ahrefs", "mj12", "dotbot", "petalbot",
    // HTTP libraries that dress up as browsers.
    "python", "curl/", "wget", "go-http-client", "node-fetch", "undici", "axios", "okhttp", "java/", "libwww", "httrack",
    "httpclient", "aiohttp", "postman", "insomnia",
  ].map((s) => s.replace(/[.*+?^${}()|[\]]/g, (m) => `\\${m}`)).join("|"),
  "i",
);

/** True for user agents that are never a person reading the page, and for a missing or empty one. */
export function isBotAgent(ua: string | null | undefined): boolean {
  if (typeof ua !== "string") return true;
  const s = ua.trim();
  if (s.length < 10 || s.length > 1000) return true;
  // Every browser people read pages with says Mozilla/5.0 first.
  if (!/^Mozilla\/5\.0 /.test(s)) return true;
  // Cubot is a phone maker, not a bot.
  return BOT_AGENT.test(s.replace(/cubot/gi, ""));
}

/** Request headers: only `get` is used. */
type HeaderReader = { get(name: string): string | null };

/** A prefetch or prerender the browser started on its own: not an open yet. */
export function isPrefetch(headers: HeaderReader): boolean {
  const purpose = `${headers.get("Sec-Purpose") ?? ""} ${headers.get("Purpose") ?? ""} ${headers.get("X-Moz") ?? ""}`.toLowerCase();
  return /prefetch|prerender/.test(purpose);
}

/** Do Not Track or Global Privacy Control, from the request's headers. */
export function privacySignal(headers: HeaderReader): boolean {
  return (headers.get("Sec-GPC") ?? "").trim() === "1" || (headers.get("DNT") ?? "").trim() === "1";
}

export type Device = "desktop" | "mobile" | "tablet" | "other";

/** The device class, and nothing else of the user agent. */
export function deviceOf(ua: string | null | undefined): Device {
  if (typeof ua !== "string" || ua === "") return "other";
  // Android with no "Mobile" after it is a tablet. Compared by last positions,
  // not /Android(?!.*Mobile)/, whose lookahead scanned to the end of the
  // header from every "Android" in it.
  const lower = ua.toLowerCase();
  if (/iPad|Tablet|PlayBook|Silk|Kindle/i.test(ua) || (lower.includes("android") && lower.lastIndexOf("android") > lower.lastIndexOf("mobile"))) return "tablet";
  if (/Mobi|iPhone|iPod|Android|Windows Phone|IEMobile/i.test(ua)) return "mobile";
  if (/Windows|Macintosh|Mac OS X|X11|Linux|CrOS/i.test(ua)) return "desktop";
  return "other";
}

const COUNTRY = /^[A-Z0-9]{2}$/;
export function countryOf(headers: HeaderReader): string {
  const raw = (headers.get("CF-IPCountry") ?? "").trim().toUpperCase();
  return COUNTRY.test(raw) && raw !== "XX" ? raw : "";
}

// --- Recipients ---------------------------------------------------------------

/** A new recipient link token: 12 random letters and digits (about 71 bits). */
export function newLinkToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let out = "";
  for (const b of bytes) {
    // 248 = 4 × 62: reject the top values so every letter is equally likely.
    if (b >= 248) continue;
    out += ALPHABET[b % 62];
    if (out.length === 12) return out;
  }
  return out.length === 12 ? out : newLinkToken();
}

/** A random page-load id, 22 characters. */
export function newLoadId(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * A recipient link's name: one line, no control or direction-changing
 * characters, spaces collapsed, at most 80 characters. Null when nothing is
 * left. It goes in emails, the dashboard and the CLI, so it's cleaned once
 * here, on the way in.
 */
export function cleanLinkName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s === "") return null;
  return [...s].slice(0, 80).join("").trim();
}

/**
 * Who an open is under: a recipient link, a confirmed email ("only these
 * people"), or an email typed at the lead gate (lib/lead-gate.ts), which is
 * not verified and so kept apart (`d:`): it never sets off alerts for a
 * confirmed address and shares the anonymous budgets.
 */
export type RecipientKey = { kind: "link"; token: string } | { kind: "email"; email: string } | { kind: "typed"; email: string };

export function recipientKey(r: RecipientKey | null): string {
  if (r === null) return "";
  return r.kind === "link" ? `l:${r.token}` : r.kind === "typed" ? `d:${r.email}` : `e:${r.email}`;
}

export function parseRecipientKey(key: string): RecipientKey | null {
  if (key.startsWith("l:") && LINK_TOKEN.test(key.slice(2))) return { kind: "link", token: key.slice(2) };
  if (key.startsWith("e:") && key.length > 4 && key.length <= 322) return { kind: "email", email: key.slice(2) };
  if (key.startsWith("d:") && key.length > 4 && key.length <= 322) return { kind: "typed", email: key.slice(2) };
  return null;
}

// --- The open token -----------------------------------------------------------

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

async function mac(secret: string, message: string): Promise<Uint8Array> {
  if (typeof secret !== "string" || secret.length < 16) throw new Error("SESSION_SECRET is missing or too short");
  // Its own purpose string: no other token signed with the secret can pass for this one.
  const key = await crypto.subtle.importKey("raw", enc.encode(`aired-opens:open:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * The token one page load sends with its open beacons: the page, a random
 * load id, the recipient (base64url, "-" for none), an expiry and the page's
 * gate (lib/collect-token.ts pageGate), signed. The recipient is decided at
 * serve time, so the page can't name someone else.
 * Format: o1.<page>.<load>.<recipient>.<exp>.<gate>.<sig>.
 */
export async function mintOpenToken(secret: string, pageId: string, loadId: string, recipient: string, expSec: number, gate: string): Promise<string> {
  const who = recipient === "" ? "-" : b64url(enc.encode(recipient));
  const body = `o1.${pageId}.${loadId}.${who}.${expSec}.${gate}`;
  return `${body}.${b64url(await mac(secret, body))}`;
}

export type OpenTokenCheck =
  | { ok: true; loadId: string; recipient: string; gate: string; exp: number }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_page" };

export async function verifyOpenToken(secret: string, pageId: string, token: unknown, nowSec: number): Promise<OpenTokenCheck> {
  if (typeof token !== "string" || token.length > 900) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 7 || parts[0] !== "o1") return { ok: false, reason: "malformed" };
  const [, tokenPage, load, who, exp, gate, sig] = parts as [string, string, string, string, string, string, string];
  if (!PAGE_ID.test(tokenPage) || !LOAD_ID.test(load) || !/^(?:-|[A-Za-z0-9_-]{4,450})$/.test(who) || !/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{11}$/.test(gate)) {
    return { ok: false, reason: "malformed" };
  }
  const given = fromB64url(sig);
  if (given === null) return { ok: false, reason: "malformed" };
  if (!sameBytes(given, await mac(secret, `o1.${tokenPage}.${load}.${who}.${exp}.${gate}`))) return { ok: false, reason: "bad_signature" };
  // Signature first, so a forged token learns nothing from the other checks.
  if (tokenPage !== pageId) return { ok: false, reason: "wrong_page" };
  if (Number(exp) <= nowSec) return { ok: false, reason: "expired" };
  let recipient = "";
  if (who !== "-") {
    const bytes = fromB64url(who);
    if (bytes === null) return { ok: false, reason: "malformed" };
    recipient = new TextDecoder().decode(bytes);
  }
  return { ok: true, loadId: load, recipient, gate, exp: Number(exp) };
}

/** Keyed hashes for bucket names live in lib/visitor-key.ts; re-exported for the opens routes. */
export { keyedHash } from "./visitor-key.ts";

// --- The beacon's fields --------------------------------------------------------

export type Beacon = { phase: "open" | "ping" | "end"; ms: number; slides: Record<string, number> | null; limited: boolean };

const MAX_SLIDE = 300;

/** A beacon body, checked. Slide times are whole ms, each at most the load's visible time. */
export function parseOpenBeacon(body: Record<string, unknown>): { ok: true; beacon: Beacon } | { ok: false; error: string } {
  const phase = body.phase;
  if (phase !== "open" && phase !== "ping" && phase !== "end") return { ok: false, error: "phase must be open, ping or end." };
  const ms = body.ms;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return { ok: false, error: "ms must be a number of milliseconds." };
  const total = Math.min(Math.round(ms), OPEN_MAX_MS);
  const limited = body.gpc === true;
  let slides: Record<string, number> | null = null;
  if (!limited && body.slides !== undefined && body.slides !== null) {
    const raw = body.slides;
    if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "slides must be an object of slide numbers to milliseconds." };
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > MAX_SLIDE) return { ok: false, error: `slides can name at most ${MAX_SLIDE} slides.` };
    slides = {};
    for (const [k, v] of entries) {
      const n = Number(k);
      if (!/^\d{1,3}$/.test(k) || !Number.isInteger(n) || n < 1 || n > MAX_SLIDE) return { ok: false, error: "slides keys must be slide numbers from 1." };
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { ok: false, error: "slides values must be milliseconds." };
      const t = Math.min(Math.round(v), total);
      if (t > 0) slides[String(n)] = t;
    }
  }
  return { ok: true, beacon: { phase, ms: limited ? 0 : total, slides, limited } };
}

/**
 * A beacon's times can't be more than the page load has existed: the token says when it was
 * minted (at serve time), so the load's visible time, and each slide's, is capped at the time
 * since then plus a little slack.
 */
export function capBeacon(b: Beacon, maxMs: number): Beacon {
  const cap = Math.max(0, Math.floor(maxMs));
  const ms = Math.min(b.ms, cap);
  let slides: Record<string, number> | null = null;
  if (b.slides !== null) {
    slides = {};
    for (const [k, v] of Object.entries(b.slides)) slides[k] = Math.min(v, ms);
  }
  return { ...b, ms, slides };
}

// --- Visits and the report ------------------------------------------------------

/** One open as stored (lib/opens-store.ts). */
export type OpenRow = {
  loadId: string;
  recipient: string;
  openedAt: number;
  lastAt: number;
  ms: number;
  slides: Record<string, number> | null;
  country: string;
  device: string;
  limited: boolean;
};

export type Visit = {
  startedAt: number;
  endedAt: number;
  opens: number;
  ms: number;
  slides: Record<string, number> | null;
  countries: string[];
  devices: string[];
  limited: boolean;
};

/** Parse the stored slides JSON, dropping anything that isn't slide → ms. */
export function parseSlides(raw: string | null): Record<string, number> | null {
  if (raw === null || raw === "") return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const out: Record<string, number> = {};
    for (const [k, n] of Object.entries(v as Record<string, unknown>)) if (/^\d{1,3}$/.test(k) && typeof n === "number" && n > 0) out[k] = n;
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

function addSlides(into: Record<string, number> | null, from: Record<string, number> | null): Record<string, number> | null {
  if (from === null) return into;
  const out = { ...(into ?? {}) };
  for (const [k, v] of Object.entries(from)) out[k] = (out[k] ?? 0) + v;
  return out;
}

/**
 * One recipient's opens as visits: opens within VISIT_GAP_MS of the visit's
 * last activity join it. Anonymous opens ('' recipient) are each their own
 * visit, since nothing tells two people apart. Oldest first in, newest first out.
 */
export function visitsOf(rows: ReadonlyArray<OpenRow>, anonymous: boolean): Visit[] {
  const sorted = [...rows].sort((a, b) => a.openedAt - b.openedAt);
  const out: Visit[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (!anonymous && last !== undefined && r.openedAt - last.endedAt <= VISIT_GAP_MS) {
      last.endedAt = Math.max(last.endedAt, r.lastAt);
      last.opens += 1;
      last.ms += r.ms;
      last.slides = addSlides(last.slides, r.slides);
      if (r.country && !last.countries.includes(r.country)) last.countries.push(r.country);
      if (r.device && !last.devices.includes(r.device)) last.devices.push(r.device);
      last.limited = last.limited && r.limited;
      continue;
    }
    out.push({
      startedAt: r.openedAt, endedAt: Math.max(r.openedAt, r.lastAt), opens: 1, ms: r.ms, slides: r.slides,
      countries: r.country ? [r.country] : [], devices: r.device ? [r.device] : [], limited: r.limited,
    });
  }
  return out.reverse();
}

export type LinkInfo = { token: string; name: string; createdAt: number; revokedAt: number | null };

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const secs = (ms: number): number => Math.round(ms / 1000);

function slideList(s: Record<string, number> | null): Array<{ slide: number; seconds: number }> | null {
  if (s === null) return null;
  return Object.entries(s)
    .map(([k, v]) => ({ slide: Number(k), seconds: Math.max(1, secs(v)) }))
    .sort((a, b) => a.slide - b.slide);
}

function tally(values: string[]): Array<{ value: string; opens: number }> {
  const m = new Map<string, number>();
  for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m].map(([value, opens]) => ({ value, opens })).sort((a, b) => b.opens - a.opens || a.value.localeCompare(b.value));
}

export type VisitOut = {
  started_at: string;
  ended_at: string;
  opens: number;
  seconds: number | null;
  country: string | null;
  device: string | null;
  slides: Array<{ slide: number; seconds: number }> | null;
  /** Do Not Track / GPC: the open counted, nothing else was kept. */
  limited: boolean;
};

export type RecipientOut = {
  key: string;
  /** typed: an email given at the lead gate, not verified. */
  kind: "link" | "email" | "typed";
  name: string;
  link_id: string | null;
  /** The recipient link was turned off (it no longer counts). */
  revoked: boolean;
  first_opened_at: string | null;
  last_opened_at: string | null;
  opens: number;
  visits: number;
  total_seconds: number | null;
  slides: Array<{ slide: number; seconds: number }> | null;
  /** Most recent first, at most VISITS_SHOWN. */
  visit_list: VisitOut[];
};

export type LinkOut = {
  id: string;
  name: string;
  url: string;
  created_at: string;
  revoked_at: string | null;
  opens: number | null;
  last_opened_at: string | null;
};

export type OpensReport = {
  id: string;
  days: number;
  /** Which parts this account's plan shows (lib/open-limits.ts); the rest are null. */
  plan: { per_recipient: boolean; time_on_page: boolean; slides: boolean; links_per_page: number; every_visit_alerts: boolean; recipient_alerts: boolean };
  totals: {
    opens: number;
    visits: number;
    recipients: number;
    first_opened_at: string | null;
    last_opened_at: string | null;
    total_seconds: number | null;
    average_visit_seconds: number | null;
    countries: Array<{ country: string; opens: number }> | null;
    devices: Array<{ device: string; opens: number }> | null;
    /** Opens without a recipient link or confirmed email. */
    others: { opens: number; total_seconds: number | null };
    /**
     * Decks and PDF documents: how many opens saw each slide or page (on every
     * plan: which page people reached; seconds per page are `slides`, Pro).
     * Null for pages with no slides seen.
     */
    reached: Array<{ slide: number; opens: number }> | null;
  };
  recipients: RecipientOut[] | null;
  links: LinkOut[];
};

/** Visits each recipient lists in the report. */
export const VISITS_SHOWN = 20;

export function linkUrl(origin: string, pageId: string, token: string): string {
  return `${origin}/p/${encodeURIComponent(pageId)}?r=${token}`;
}

/**
 * The owner's report from a page's opens and links. What the plan doesn't
 * include is null, never made up or partly shown: Free sees how many opens
 * and visits, when, and how many recipients, not who.
 */
export function buildReport(input: { id: string; origin: string; days: number; rows: ReadonlyArray<OpenRow>; links: ReadonlyArray<LinkInfo>; limits: OpenLimits }): OpensReport {
  const { rows, limits } = input;
  const byRecipient = new Map<string, OpenRow[]>();
  for (const r of rows) {
    const list = byRecipient.get(r.recipient);
    if (list) list.push(r);
    else byRecipient.set(r.recipient, [r]);
  }
  const linkBy = new Map(input.links.map((l) => [l.token, l]));
  let visits = 0;
  let visitMs = 0;
  const recipients: RecipientOut[] = [];
  for (const [key, list] of byRecipient) {
    const anon = key === "";
    const vs = visitsOf(list, anon);
    visits += vs.length;
    visitMs += vs.reduce((n, v) => n + v.ms, 0);
    if (anon) continue;
    const parsed = parseRecipientKey(key);
    if (parsed === null) continue;
    const link = parsed.kind === "link" ? linkBy.get(parsed.token) : undefined;
    // A link that was deleted outright: its opens still count in the totals.
    if (parsed.kind === "link" && link === undefined) continue;
    const opened = list.map((r) => r.openedAt);
    const all = vs.reduce<Record<string, number> | null>((acc, v) => addSlides(acc, v.slides), null);
    recipients.push({
      key,
      kind: parsed.kind,
      name: parsed.kind === "link" ? link!.name : parsed.email,
      link_id: parsed.kind === "link" ? parsed.token : null,
      revoked: link?.revokedAt != null,
      first_opened_at: iso(Math.min(...opened)),
      last_opened_at: iso(Math.max(...list.map((r) => r.lastAt))),
      opens: list.length,
      visits: vs.length,
      total_seconds: limits.timeOnPage ? secs(list.reduce((n, r) => n + r.ms, 0)) : null,
      slides: limits.slides ? slideList(all) : null,
      visit_list: vs.slice(0, VISITS_SHOWN).map((v) => ({
        started_at: iso(v.startedAt)!,
        ended_at: iso(v.endedAt)!,
        opens: v.opens,
        seconds: limits.timeOnPage && !v.limited ? secs(v.ms) : null,
        country: limits.timeOnPage ? (v.countries[0] ?? null) : null,
        device: limits.timeOnPage ? (v.devices[0] ?? null) : null,
        slides: limits.slides && !v.limited ? slideList(v.slides) : null,
        limited: v.limited,
      })),
    });
  }
  recipients.sort((a, b) => (b.last_opened_at ?? "").localeCompare(a.last_opened_at ?? ""));

  // Links that were never opened are recipients too, with nothing yet.
  for (const l of input.links) {
    const key = `l:${l.token}`;
    if (byRecipient.has(key)) continue;
    recipients.push({ key, kind: "link", name: l.name, link_id: l.token, revoked: l.revokedAt !== null, first_opened_at: null, last_opened_at: null, opens: 0, visits: 0, total_seconds: limits.timeOnPage ? 0 : null, slides: null, visit_list: [] });
  }

  const others = byRecipient.get("") ?? [];
  const known = rows.filter((r) => !r.limited);
  const linkStats = new Map<string, { opens: number; last: number }>();
  for (const r of rows) {
    if (!r.recipient.startsWith("l:")) continue;
    const s = linkStats.get(r.recipient.slice(2)) ?? { opens: 0, last: 0 };
    s.opens += 1;
    s.last = Math.max(s.last, r.lastAt);
    linkStats.set(r.recipient.slice(2), s);
  }
  const totalMs = rows.reduce((n, r) => n + r.ms, 0);
  const reachedBy = new Map<number, number>();
  for (const r of rows) if (r.slides !== null) for (const k of Object.keys(r.slides)) reachedBy.set(Number(k), (reachedBy.get(Number(k)) ?? 0) + 1);
  return {
    id: input.id,
    days: input.days,
    plan: {
      per_recipient: limits.perRecipient, time_on_page: limits.timeOnPage, slides: limits.slides, links_per_page: limits.linksPerPage,
      every_visit_alerts: limits.everyVisitAlerts, recipient_alerts: limits.recipientAlerts,
    },
    totals: {
      opens: rows.length,
      visits,
      recipients: recipients.filter((r) => r.opens > 0).length,
      first_opened_at: rows.length ? iso(Math.min(...rows.map((r) => r.openedAt))) : null,
      last_opened_at: rows.length ? iso(Math.max(...rows.map((r) => r.lastAt))) : null,
      total_seconds: limits.timeOnPage ? secs(totalMs) : null,
      average_visit_seconds: limits.timeOnPage && visits > 0 ? secs(visitMs / visits) : null,
      countries: limits.timeOnPage ? tally(known.map((r) => r.country)).map((t) => ({ country: t.value, opens: t.opens })) : null,
      devices: limits.timeOnPage ? tally(known.map((r) => r.device)).map((t) => ({ device: t.value, opens: t.opens })) : null,
      others: { opens: others.length, total_seconds: limits.timeOnPage ? secs(others.reduce((n, r) => n + r.ms, 0)) : null },
      reached: reachedBy.size === 0 ? null : [...reachedBy].sort((a, b) => a[0] - b[0]).map(([slide, opens]) => ({ slide, opens })),
    },
    recipients: limits.perRecipient ? recipients : null,
    links: input.links.map((l) => {
      const s = linkStats.get(l.token);
      return {
        id: l.token,
        name: l.name,
        url: linkUrl(input.origin, input.id, l.token),
        created_at: iso(l.createdAt)!,
        revoked_at: iso(l.revokedAt),
        opens: limits.perRecipient ? (s?.opens ?? 0) : null,
        last_opened_at: limits.perRecipient && s ? iso(s.last) : null,
      };
    }),
  };
}

// --- The alert email -------------------------------------------------------------

/**
 * One line of text for an email: no CR, LF or other control characters (a
 * name or title can't add a header or fake a line), no direction overrides,
 * at most `max` characters.
 */
export function oneLine(v: string, max: number): string {
  const s = v
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function durationWords(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  if (m < 60) return s > 0 && m < 10 ? `${m} min ${s} s` : `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function countryName(code: string): string {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
    return name && name !== code ? name : code;
  } catch {
    return code;
  }
}

/** "1–4, 6" from slide numbers. */
export function slideRanges(nums: number[]): string {
  const s = [...new Set(nums)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    out.push(j > i ? `${s[i]}–${s[j]}` : String(s[i]));
    i = j;
  }
  return out.join(", ");
}

export type AlertItem = {
  /** Recipient name, confirmed email, or null for someone without a recipient link. */
  who: string | null;
  startedAt: number;
  opens: number;
  /** Null: not on this plan, or Do Not Track. */
  seconds: number | null;
  slides: number[] | null;
  country: string | null;
  device: string | null;
};

function when(ms: number): string {
  const d = new Date(ms);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()];
  return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

function itemLine(i: AlertItem): string {
  const who = i.who === null ? "Someone" : oneLine(i.who, 80);
  const parts = [`${who} opened it ${when(i.startedAt)}`];
  if (i.opens > 1) parts.push(`${i.opens} times`);
  if (i.seconds !== null && i.seconds > 0) parts.push(`for ${durationWords(i.seconds)}`);
  const where = [i.country ? countryName(i.country) : null, i.device && i.device !== "other" ? i.device : null].filter(Boolean).join(", ");
  if (where) parts.push(`(${where})`);
  let line = parts.join(" ");
  if (i.slides !== null && i.slides.length > 0) line += `. Slides seen: ${slideRanges(i.slides)}`;
  return line;
}

/**
 * The alert email. Plain words and one link to the dashboard; no images,
 * tracking pixels or tracked links. Names and the title are cut to one line
 * each, and escaped in the HTML.
 */
export function openAlertEmail(opts: { to: string; pageTitle: string; pageUrl: string; dashboardUrl: string; items: AlertItem[]; more: number }): { to: string; subject: string; text: string; html: string } {
  const title = oneLine(opts.pageTitle || "your page", 80);
  const first = opts.items[0];
  const total = opts.items.length + opts.more;
  const subject = oneLine(
    total === 1 && first !== undefined
      ? `${first.who === null ? "Someone" : oneLine(first.who, 60)} opened “${title}”`
      : `${total} visits to “${title}”`,
    150,
  );
  const lines = opts.items.map(itemLine);
  if (opts.more > 0) lines.push(`…and ${opts.more} more.`);
  const text = [
    `“${title}” was opened on aired.`,
    ``,
    ...lines.map((l) => `- ${l}`),
    ``,
    `See every visit: ${opts.dashboardUrl}`,
    `Page: ${opts.pageUrl}`,
    ``,
    `You get this because you turned on open alerts for this page. Change or turn them off on the same dashboard page.`,
    ``,
    `aired · aired.sh`,
  ].join("\n");
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#18181b">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:14px;font-weight:500">aired</p>
<p style="margin:0 0 14px;font-size:15px;line-height:1.5">“${esc(title)}” was opened.</p>
<ul style="margin:0 0 18px;padding-left:18px;font-size:14px;line-height:1.6;color:#3f3f46">${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>
<p style="margin:0 0 20px"><a href="${esc(opts.dashboardUrl)}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;font-size:14px;padding:9px 14px;border-radius:8px">See every visit</a></p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#71717a">You get this because you turned on open alerts for this page. Change or turn them off on the same dashboard page.</p>
</div></body></html>`;
  return { to: opts.to, subject, text, html };
}
