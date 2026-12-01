/**
 * Closing tools on a page: the rules, in one place.
 *
 * 1. Accept: an "Accept" button on the page opens a panel where the viewer
 *    types their full name, email and signature, ticks "I agree" and
 *    accepts. aired keeps an acceptance record (name, email, typed and
 *    optionally drawn signature, time, the version of the page they had
 *    open, an HMAC of their address) and both sides can download a receipt
 *    PDF. It is an acceptance record, not a qualified electronic signature:
 *    no identity check, no certificate, no audit trail beyond this record.
 * 2. CTA: a button with the owner's words and an https:// link (Calendly,
 *    Cal.com, anything). Clicks are counted per page load under the same
 *    recipient as the load's open, so "who opened it" says who clicked.
 * 3. Lead gate: the page asks for name and email (no code) before it opens,
 *    optionally a company address. Leads are kept per page for the owner
 *    and link to that viewer's opens through their email.
 *
 * The owner turns each on per page (routes/closing.ts; dashboard, CLI and
 * MCP call it). Settings live in pages.closing (packages/core metadata.ts parseClosing
 * reads them). CTA is on every plan, Accept and the lead gate are Pro
 * (lib/closing-limits.ts). Only pages in an account.
 *
 * Viewer input is plain text everywhere: it's escaped in the receipt and
 * emails, set with textContent in the panel and the dashboard, fenced as
 * JSON for agents, and guarded in the CSV export (lib/collect-csv.ts).
 *
 * No Workers-only imports, so tests load it directly.
 */

import {
  CLOSING_LABEL_MAX,
  CLOSING_SIGNERS_MAX,
  DEFAULT_ACCEPT_LABEL,
  closingCtaUrl,
  closingLabel,
  type ClosingAccept,
  type ClosingCta,
  type ClosingLead,
  type ClosingSettings,
} from "@aired/core";
import { isEmail, normalizeEmail, OPEN_DOMAINS, EMAIL_MAX } from "./access-list.ts";
import { b64url, fromB64url, mac, sameBytes, usableSecret } from "./collect-token.ts";

export type { ClosingSettings };

/** A viewer's full name and signature, in characters. */
export const PERSON_NAME_MAX = 100;
export const SIGNATURE_MAX = 100;
/** A drawn signature: strokes in a 300 x 100 box, at most this many strokes and points in all. */
export const DRAWN_WIDTH = 300;
export const DRAWN_HEIGHT = 100;
export const DRAWN_STROKES_MAX = 40;
export const DRAWN_POINTS_MAX = 2000;

/** The sentence the viewer agrees to, shown in the panel, kept with the record and printed on the receipt. */
export const ACCEPT_STATEMENT =
  "I have read this page and I accept it as shown. I agree that the name I typed is my signature on this acceptance record.";

/** What every receipt says about itself. */
export const RECEIPT_NOTE =
  "This is an acceptance record kept by aired. It shows that the person named above typed their name and ticked \"I agree\" on this page. " +
  "aired did not check their identity. It is not a qualified electronic signature or a certificate.";

export const ACCEPTANCE_ID = /^ac_[A-Za-z0-9_-]{16}$/;
export const LEAD_ID = /^ld_[A-Za-z0-9_-]{16}$/;
const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

type Fail = { ok: false; field: string; error: string };
const fail = (field: string, error: string): Fail => ({ ok: false, field, error });

const newId = (prefix: string) => `${prefix}${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;
export const newAcceptanceId = (): string => newId("ac_");
export const newLeadId = (): string => newId("ld_");
export const newLoadKey = (): string => b64url(crypto.getRandomValues(new Uint8Array(12)));

/** A page version as stored: the stored HTML's etag, letters and digits only. */
export function versionOf(etag: string): string {
  return etag.replace(/[^A-Za-z0-9]/g, "").slice(0, 64) || "0";
}

// --- The owner's settings ------------------------------------------------------

export type ClosingChange = { ok: true; next: ClosingSettings | null; changed: Array<"accept" | "cta" | "lead"> } | Fail;

/**
 * PUT /api/pages/:id/closing: {accept?, cta?, lead?}. Each key given
 * replaces that tool (an object turns it on, null or false turns it off);
 * keys left out stay as they are.
 */
export function parseClosingChange(body: Record<string, unknown>, current: ClosingSettings | null): ClosingChange {
  const allowed = new Set(["accept", "cta", "lead", "update_token"]);
  const unknown = Object.keys(body).filter((k) => !allowed.has(k));
  if (unknown.length > 0) return fail(unknown[0]!, `Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Send accept, cta or lead.`);
  const changed: Array<"accept" | "cta" | "lead"> = [];
  let accept: ClosingAccept | null = current?.accept ?? null;
  let cta: ClosingCta | null = current?.cta ?? null;
  let lead: ClosingLead | null = current?.lead ?? null;

  if ("accept" in body) {
    changed.push("accept");
    const a = body.accept;
    if (a === null || a === false) accept = null;
    else if (a === true || (typeof a === "object" && !Array.isArray(a))) {
      const r = (a === true ? {} : a) as Record<string, unknown>;
      const signers = r.signers === undefined ? (accept?.signers ?? 1) : r.signers;
      if (typeof signers !== "number" || !Number.isInteger(signers) || signers < 1 || signers > CLOSING_SIGNERS_MAX) {
        return fail("accept.signers", `accept.signers is how many people may accept: a whole number from 1 to ${CLOSING_SIGNERS_MAX}`);
      }
      if (r.show !== undefined && typeof r.show !== "boolean") return fail("accept.show", "accept.show must be true or false");
      let label = accept?.label ?? DEFAULT_ACCEPT_LABEL;
      if (r.label !== undefined) {
        const l = closingLabel(r.label);
        if (l === null) return fail("accept.label", `accept.label is the button's words, 1 to ${CLOSING_LABEL_MAX} characters`);
        label = l;
      }
      accept = { signers, show: typeof r.show === "boolean" ? r.show : (accept?.show ?? true), label };
    } else return fail("accept", "accept is an object like {\"signers\": 1}, or null to turn it off");
  }

  if ("cta" in body) {
    changed.push("cta");
    const c = body.cta;
    if (c === null || c === false) cta = null;
    else if (typeof c === "object" && !Array.isArray(c)) {
      const r = c as Record<string, unknown>;
      const label = closingLabel(r.label ?? cta?.label);
      if (label === null) return fail("cta.label", `cta.label is the button's words, like "Book a call", 1 to ${CLOSING_LABEL_MAX} characters`);
      const rawUrl = r.url ?? cta?.url;
      if (typeof rawUrl === "string" && /^\s*(?:javascript|data|vbscript|file):/i.test(rawUrl)) return fail("cta.url", "cta.url must be an https:// link");
      const url = closingCtaUrl(rawUrl);
      if (url === null) return fail("cta.url", "cta.url must be a full https:// link, like https://cal.com/you");
      cta = { label, url };
    } else return fail("cta", "cta is an object like {\"label\": \"Book a call\", \"url\": \"https://cal.com/you\"}, or null to turn it off");
  }

  if ("lead" in body) {
    changed.push("lead");
    const l = body.lead;
    if (l === null || l === false) lead = null;
    else if (l === true || (typeof l === "object" && !Array.isArray(l))) {
      const r = (l === true ? {} : l) as Record<string, unknown>;
      if (r.company !== undefined && typeof r.company !== "boolean") return fail("lead.company", "lead.company must be true or false");
      lead = { company: typeof r.company === "boolean" ? r.company : (lead?.company ?? false) };
    } else return fail("lead", "lead is an object like {\"company\": false}, or null to turn it off");
  }

  if (changed.length === 0) return fail("accept", "Nothing to change: send accept, cta or lead");
  const next = accept === null && cta === null && lead === null ? null : { accept, cta, lead };
  return { ok: true, next, changed };
}

/** The settings as the API and MCP show them: every tool, off as null. */
export function closingOut(s: ClosingSettings | null): { accept: ClosingAccept | null; cta: ClosingCta | null; lead: ClosingLead | null } {
  return { accept: s?.accept ?? null, cta: s?.cta ?? null, lead: s?.lead ?? null };
}

// --- What viewers send ---------------------------------------------------------

/** A full name: one line, no control characters, 1 to PERSON_NAME_MAX characters. */
export function parsePersonName(v: unknown, field = "name"): { ok: true; value: string } | Fail {
  if (typeof v !== "string" || v.trim() === "") return fail(field, "Add your full name");
  const s = v.replace(/\s+/g, " ").trim();
  if (CONTROL.test(s)) return fail(field, "Your name can't contain control characters");
  if (Array.from(s).length > PERSON_NAME_MAX) return fail(field, `Your name can be at most ${PERSON_NAME_MAX} characters`);
  return { ok: true, value: s };
}

/** An email, normalised; with `company`, not a webmail address. */
export function parsePersonEmail(v: unknown, company = false): { ok: true; value: string } | Fail {
  if (typeof v !== "string" || v.trim() === "") return fail("email", "Add your email");
  const e = normalizeEmail(v);
  if (e.length > EMAIL_MAX || !isEmail(e)) return fail("email", "That doesn't look like an email address");
  if (company && isWebmail(e)) return fail("email", "Use your work email (not Gmail, Outlook or similar)");
  return { ok: true, value: e };
}

/** A personal webmail domain (lib/access-list.ts OPEN_DOMAINS), or a subdomain of one. */
export function isWebmail(email: string): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  for (const d of OPEN_DOMAINS) if (domain === d || domain.endsWith(`.${d}`)) return true;
  return false;
}

/** A drawn signature: strokes of integer x,y pairs inside the box. Undefined/null: none. */
export function parseDrawn(v: unknown): { ok: true; value: number[][] | null } | Fail {
  if (v === undefined || v === null) return { ok: true, value: null };
  const bad = fail("drawn", `drawn is a list of strokes, each a flat list of whole x,y numbers inside ${DRAWN_WIDTH} x ${DRAWN_HEIGHT}`);
  if (!Array.isArray(v) || v.length === 0 || v.length > DRAWN_STROKES_MAX) return bad;
  let points = 0;
  const out: number[][] = [];
  for (const stroke of v) {
    if (!Array.isArray(stroke) || stroke.length < 2 || stroke.length % 2 !== 0) return bad;
    points += stroke.length / 2;
    if (points > DRAWN_POINTS_MAX) return bad;
    const s: number[] = [];
    for (let i = 0; i < stroke.length; i++) {
      const n = stroke[i];
      const max = i % 2 === 0 ? DRAWN_WIDTH : DRAWN_HEIGHT;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > max) return bad;
      s.push(n);
    }
    out.push(s);
  }
  return { ok: true, value: out };
}

export type AcceptInput = { name: string; email: string; signature: string; drawn: number[][] | null };

/** The accept call's body: name, email, signature (typed), agree: true, drawn (optional). */
export function parseAcceptInput(b: Record<string, unknown>): { ok: true; value: AcceptInput } | Fail {
  const name = parsePersonName(b.name);
  if (!name.ok) return name;
  const email = parsePersonEmail(b.email);
  if (!email.ok) return email;
  if (typeof b.signature !== "string" || b.signature.trim() === "") return fail("signature", "Type your name to sign");
  const signature = b.signature.replace(/\s+/g, " ").trim();
  if (CONTROL.test(signature)) return fail("signature", "Your signature can't contain control characters");
  if (Array.from(signature).length > SIGNATURE_MAX) return fail("signature", `Your signature can be at most ${SIGNATURE_MAX} characters`);
  if (b.agree !== true) return fail("agree", "Tick \"I agree\" to accept");
  const drawn = parseDrawn(b.drawn);
  if (!drawn.ok) return drawn;
  return { ok: true, value: { name: name.value, email: email.value, signature, drawn: drawn.value } };
}

/** The lead form: name, email (a company address when the owner asks for one). */
export function parseLeadInput(b: Record<string, unknown>, company: boolean): { ok: true; name: string; email: string } | Fail {
  const name = parsePersonName(b.name);
  if (!name.ok) return name;
  const email = parsePersonEmail(b.email, company);
  if (!email.ok) return email;
  return { ok: true, name: name.value, email: email.value };
}

/** A drawn signature as SVG path data, from validated strokes only (never from stored text as-is). */
export function drawnPath(strokes: number[][]): string {
  return strokes
    .map((s) => {
      const parts: string[] = [];
      for (let i = 0; i + 1 < s.length; i += 2) parts.push(`${i === 0 ? "M" : "L"}${s[i]} ${s[i + 1]}`);
      if (s.length === 2) parts.push(`l0.1 0`);
      return parts.join(" ");
    })
    .join(" ");
}

/** A stored drawn signature, re-checked on the way out. Null when absent or not valid. */
export function storedDrawn(raw: string | null): number[][] | null {
  if (raw === null) return null;
  try {
    const r = parseDrawn(JSON.parse(raw));
    return r.ok ? r.value : null;
  } catch {
    return null;
  }
}

// --- Tokens ----------------------------------------------------------------------

/**
 * The page load's closing token, minted when the page is served (after its
 * PIN, people or lead gate) and sent back by the panel's calls:
 *   k1.<page>.<load>.<who>.<exp>.<gate>.<version>.<recipient b64url|->.<sig>
 * load: random per page load (one CTA click counted per load). who: "o"
 * when the signed-in owner is looking (nothing they do is counted), else
 * "v". gate: the page's PIN/list gate (lib/collect-token.ts pageGate), so
 * a PIN or list change ends it. version: the HTML they were shown.
 * recipient: the open's recipient key ('l:<link>' or 'e:<email>').
 */
export async function mintClosingToken(
  secret: string,
  t: { pageId: string; load: string; owner: boolean; expSec: number; gate: string; version: string; recipient: string },
): Promise<string> {
  const who = t.recipient === "" ? "-" : b64url(new TextEncoder().encode(t.recipient));
  const body = `k1.${t.pageId}.${t.load}.${t.owner ? "o" : "v"}.${t.expSec}.${t.gate}.${t.version}.${who}`;
  return `${body}.${b64url(await mac(secret, "closing", body))}`;
}

export type ClosingTokenCheck =
  | { ok: true; load: string; owner: boolean; exp: number; gate: string; version: string; recipient: string }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_page" };

export async function verifyClosingToken(secret: string, pageId: string, token: unknown, nowSec: number): Promise<ClosingTokenCheck> {
  if (typeof token !== "string" || token.length > 900) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 9 || parts[0] !== "k1") return { ok: false, reason: "malformed" };
  const [, page, load, who, exp, gate, version, rec, sig] = parts as [string, string, string, string, string, string, string, string, string];
  if (
    !PAGE_ID.test(page) || !/^[A-Za-z0-9_-]{16}$/.test(load) || (who !== "o" && who !== "v") || !/^\d{1,12}$/.test(exp) ||
    !/^[A-Za-z0-9_-]{11}$/.test(gate) || !/^[A-Za-z0-9]{1,64}$/.test(version) || !/^(?:-|[A-Za-z0-9_-]{1,500})$/.test(rec)
  ) {
    return { ok: false, reason: "malformed" };
  }
  const given = fromB64url(sig);
  if (given === null) return { ok: false, reason: "malformed" };
  const want = await mac(secret, "closing", parts.slice(0, 8).join("."));
  if (!sameBytes(given, want)) return { ok: false, reason: "bad_signature" };
  if (page !== pageId) return { ok: false, reason: "wrong_page" };
  if (Number(exp) <= nowSec) return { ok: false, reason: "expired" };
  let recipient = "";
  if (rec !== "-") {
    const bytes = fromB64url(rec);
    if (bytes === null) return { ok: false, reason: "malformed" };
    recipient = new TextDecoder().decode(bytes);
  }
  return { ok: true, load, owner: who === "o", exp: Number(exp), gate, version, recipient };
}

/** The lead cookie's name: one per page, Path=/p/<id>. */
export const leadCookieName = (pageId: string): string => `lead_${pageId}`;

/** The lead cookie: <email b64url>.<exp>.<sig>, tying the email to this page until exp. */
export async function leadCookieValue(secret: string, pageId: string, email: string, expSec: number): Promise<string> {
  const e = b64url(new TextEncoder().encode(email));
  return `${e}.${expSec}.${b64url(await mac(secret, "lead-cookie", `${pageId}.${e}.${expSec}`))}`;
}

/** The email a valid lead cookie for this page carries, else null. */
export async function verifyLeadCookie(secret: string | undefined, pageId: string, value: string | undefined, nowSec: number): Promise<string | null> {
  if (!usableSecret(secret) || typeof value !== "string" || value.length > 600) return null;
  const parts = value.split(".");
  if (parts.length !== 3) return null;
  const [e, exp, sig] = parts as [string, string, string];
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(e) || !/^\d{1,12}$/.test(exp) || Number(exp) <= nowSec) return null;
  const given = fromB64url(sig);
  if (given === null || !sameBytes(given, await mac(secret, "lead-cookie", `${pageId}.${e}.${exp}`))) return null;
  const bytes = fromB64url(e);
  if (bytes === null) return null;
  const email = new TextDecoder().decode(bytes);
  return isEmail(email) ? email : null;
}

/** A receipt link for the person who accepted: r1.<page>.<acceptance>.<exp>.<sig>. */
export async function receiptLinkToken(secret: string, pageId: string, acceptanceId: string, expSec: number): Promise<string> {
  const body = `r1.${pageId}.${acceptanceId}.${expSec}`;
  return `${body}.${b64url(await mac(secret, "receipt-link", body))}`;
}

export async function readReceiptLinkToken(secret: string, pageId: string, token: unknown, nowSec: number): Promise<string | null> {
  if (typeof token !== "string" || token.length > 300) return null;
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== "r1" || parts[1] !== pageId) return null;
  const [, , acc, exp, sig] = parts as [string, string, string, string, string];
  if (!ACCEPTANCE_ID.test(acc) || !/^\d{1,12}$/.test(exp) || Number(exp) <= nowSec) return null;
  const given = fromB64url(sig);
  if (given === null || !sameBytes(given, await mac(secret, "receipt-link", parts.slice(0, 4).join(".")))) return null;
  return acc;
}

/** What the receipt's fingerprint covers, in a fixed order. */
export type AcceptanceFacts = {
  id: string;
  pageId: string;
  name: string;
  email: string;
  signature: string;
  drawn: string | null;
  version: string;
  ipKey: string;
  statement: string;
  createdAt: number;
};

/**
 * The receipt's fingerprint: an HMAC of the record's facts with the server
 * secret, so aired can tell a receipt it issued from an edited one. 32 hex
 * characters, shown in groups of four.
 */
export async function receiptFingerprint(secret: string, f: AcceptanceFacts): Promise<string> {
  const canonical = JSON.stringify([f.id, f.pageId, f.name, f.email, f.signature, f.drawn, f.version, f.ipKey, f.statement, f.createdAt]);
  const bytes = await mac(secret, "receipt", canonical);
  return [...bytes.subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * How a viewer's name shows on the page once they accepted: the first name
 * and the last name's initial ("Dana C."), never the full name or email.
 */
export function shortName(name: string): string {
  // Letters only (with ' and - inside a name): no digits, dots, slashes or
  // other marks, so a "name" can't put a link or an instruction on the page.
  const words = name.normalize("NFC").split(/\s+/).map((w) => w.replace(/[^\p{L}\p{M}'’-]/gu, "").replace(/^['’-]+|['’-]+$/g, "")).filter((w) => /\p{L}/u.test(w));
  if (words.length === 0) return "";
  const first = Array.from(words[0]!).slice(0, 20).join("");
  if (words.length === 1) return first;
  const initial = (words[words.length - 1]!.match(/\p{L}/u) ?? [""])[0]!;
  return `${first} ${initial.toUpperCase()}.`;
}

/** How long the accept window's form token lasts, in seconds: two hours. */
export const ACCEPT_FORM_SECONDS = 2 * 60 * 60;

/**
 * The accept window's form token (routes/closing-viewer.ts GET /p/:id/accept),
 * minted on aired's own origin and never given to the page:
 *   a1.<page>.<version>.<exp>.<gate>.<sig>
 * version: the HTML the window describes; gate: the page's gate material
 * (lib/collect-token.ts pageGate), so a PIN, list or lead change ends it.
 */
export async function mintAcceptFormToken(secret: string, t: { pageId: string; version: string; expSec: number; gate: string }): Promise<string> {
  const body = `a1.${t.pageId}.${t.version}.${t.expSec}.${t.gate}`;
  return `${body}.${b64url(await mac(secret, "accept-form", body))}`;
}

export async function verifyAcceptFormToken(secret: string, pageId: string, token: unknown, nowSec: number): Promise<{ ok: true; version: string; gate: string } | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_page" }> {
  if (typeof token !== "string" || token.length > 400) return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 6 || parts[0] !== "a1") return { ok: false, reason: "malformed" };
  const [, page, version, exp, gate, sig] = parts as [string, string, string, string, string, string];
  if (!PAGE_ID.test(page) || !/^[A-Za-z0-9]{1,64}$/.test(version) || !/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{11}$/.test(gate)) return { ok: false, reason: "malformed" };
  const given = fromB64url(sig);
  if (given === null) return { ok: false, reason: "malformed" };
  if (!sameBytes(given, await mac(secret, "accept-form", parts.slice(0, 5).join(".")))) return { ok: false, reason: "bad_signature" };
  if (page !== pageId) return { ok: false, reason: "wrong_page" };
  if (Number(exp) <= nowSec) return { ok: false, reason: "expired" };
  return { ok: true, version, gate };
}
