/**
 * Page settings after publishing: GET /api/pages/:id/details (get_page) and
 * PATCH /api/pages/:id (set_options), in routes/api.ts. What a caller may
 * change, the bounds each value must keep, who may read or change a page,
 * and the details an owner sees. The write itself is setPageOptions in
 * lib/page-write.ts.
 *
 * Its only imports are lib/access-list.ts, lib/embed.ts and
 * lib/app-install.ts, all import-free, so tests load it directly.
 */

import { parseAccess, type AccessInput } from "./access-list.ts";
import { embedRefusal, embedUrl, REFUSAL_TEXT } from "./embed.ts";
import { appUrl, installRefusal, INSTALL_REFUSAL_TEXT } from "./app-install.ts";

/** Longest title, in characters. */
export const TITLE_MAX = 200;
/** PIN length, in characters. */
export const PIN_MIN = 4;
export const PIN_MAX = 64;
/** TTL bounds, in seconds: a minute to a year. Longer than a year: permanent. */
export const TTL_MIN = 60;
export const TTL_MAX = 365 * 24 * 60 * 60;
/** Highest view limit. */
export const READS_MAX = 1_000_000;
/** The TTL `permanent: false` gives a page (DEFAULT_TTL in @aired/core). */
const DEFAULT_TTL_SECONDS = 604800;

const ALLOWED = ["title", "pin", "ttl", "permanent", "reads", "access", "allow_pdf", "allow_embed", "allow_comments", "installable", "project", "update_token"] as const;

/** Longest project name, in characters (MAX_PROJECT_LENGTH in @aired/core). */
export const PROJECT_MAX = 64;
/** The "no project" value the dashboard asks for (UNSORTED_PROJECT in @aired/core); never a name. */
const UNSORTED = "__unsorted__";

/**
 * A validated change. A key that's absent leaves that setting alone; null
 * clears it. `pin` is the PIN as typed, hashed by the caller before writing.
 */
export type OptionsChange = {
  title?: string | null;
  pin?: string | null;
  expiry?: { permanent: true } | { ttlSeconds: number };
  reads?: number | null;
  /** Who may open it (lib/access-list.ts). Plan limits are checked by the route. */
  access?: AccessInput;
  /** Viewers may download the page as a PDF (lib/pdf-export.ts). */
  allowPdf?: boolean;
  /** Other sites may show it in a frame while it's public (lib/embed.ts). */
  allowEmbed?: boolean;
  /** The dashboard project it's in; null takes it out of its project. */
  project?: string | null;
  /** Viewers may leave comments (lib/comments.ts). Only pages in an account; the route checks. */
  allowComments?: boolean;
  /** It may be installed as an app while it's public (lib/app-install.ts). */
  installable?: boolean;
};

export type ParsedOptions = { ok: true; change: OptionsChange } | { ok: false; error: string };

const fail = (error: string): ParsedOptions => ({ ok: false, error });
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A PATCH body (or set_options arguments in API form) as a change, or why not. */
export function parseOptions(body: unknown): ParsedOptions {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return fail("Request body must be a JSON object");
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !(ALLOWED as readonly string[]).includes(k));
  if (unknown.length > 0) {
    return fail(`Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. You can change title, pin, ttl, permanent, reads, access, allow_pdf, allow_embed, allow_comments, installable and project.`);
  }

  const change: OptionsChange = {};

  if ("title" in b) {
    if (b.title === null) change.title = null;
    else if (typeof b.title !== "string") return fail("title must be a string, or null to clear it");
    else {
      const t = b.title.trim();
      if (t === "") return fail("title can't be empty: send null to clear it");
      if (t.length > TITLE_MAX) return fail(`title can be at most ${TITLE_MAX} characters`);
      if (CONTROL.test(t)) return fail("title can't contain line breaks or control characters");
      change.title = t;
    }
  }

  if ("pin" in b) {
    if (b.pin === null) change.pin = null;
    else if (typeof b.pin !== "string") return fail("pin must be a string, or null to remove it");
    else {
      if (b.pin.length < PIN_MIN || b.pin.length > PIN_MAX) return fail(`pin must be ${PIN_MIN} to ${PIN_MAX} characters`);
      if (b.pin.trim() !== b.pin || CONTROL.test(b.pin)) return fail("pin can't start or end with spaces or contain control characters");
      change.pin = b.pin;
    }
  }

  const hasTtl = "ttl" in b && b.ttl !== undefined;
  const hasPermanent = "permanent" in b && b.permanent !== undefined;
  if (hasPermanent && typeof b.permanent !== "boolean") return fail("permanent must be true or false");
  if (hasTtl) {
    if (typeof b.ttl !== "number" || !Number.isInteger(b.ttl)) return fail("ttl must be a whole number of seconds");
    if (b.ttl < TTL_MIN || b.ttl > TTL_MAX) return fail(`ttl must be between ${TTL_MIN} seconds and ${TTL_MAX} seconds (a year); use permanent for longer`);
    if (b.permanent === true) return fail("Send ttl or permanent: true, not both");
    change.expiry = { ttlSeconds: b.ttl };
  } else if (hasPermanent) {
    change.expiry = b.permanent === true ? { permanent: true } : { ttlSeconds: DEFAULT_TTL_SECONDS };
  }

  if ("reads" in b) {
    if (b.reads === null) change.reads = null;
    else if (typeof b.reads !== "number" || !Number.isInteger(b.reads) || b.reads < 1 || b.reads > READS_MAX) {
      return fail(`reads must be a whole number from 1 to ${READS_MAX}, or null to remove the view limit`);
    }
    else change.reads = b.reads;
  }

  if ("access" in b) {
    const parsed = parseAccess(b.access);
    if (!parsed.ok) return fail(parsed.error);
    const mode = parsed.access.mode;
    if (typeof change.pin === "string" && mode !== "pin") return fail(`A pin goes with access.mode "pin", not "${mode}"`);
    if (change.pin === null && mode === "pin") return fail('access.mode "pin" needs a pin: send one, or keep the one the page has');
    change.access = parsed.access;
  }

  if ("allow_pdf" in b) {
    if (typeof b.allow_pdf !== "boolean") return fail("allow_pdf must be true or false");
    change.allowPdf = b.allow_pdf;
  }

  if ("allow_embed" in b) {
    if (typeof b.allow_embed !== "boolean") return fail("allow_embed must be true or false");
    change.allowEmbed = b.allow_embed;
  }

  if ("allow_comments" in b) {
    if (typeof b.allow_comments !== "boolean") return fail("allow_comments must be true or false");
    change.allowComments = b.allow_comments;
  }

  if ("installable" in b) {
    if (typeof b.installable !== "boolean") return fail("installable must be true or false");
    change.installable = b.installable;
  }

  if ("project" in b) {
    const parsed = parseProject(b.project);
    if (!parsed.ok) return fail(parsed.error);
    change.project = parsed.project;
  }

  if (Object.keys(change).length === 0) return fail("Nothing to change: send at least one of title, pin, ttl, permanent, reads, access, allow_pdf, allow_embed, allow_comments, installable or project");
  return { ok: true, change };
}

/**
 * A project name as stored: trimmed, 1 to PROJECT_MAX characters, no line
 * breaks. null (or "") means no project. Case is kept.
 */
export function parseProject(v: unknown): { ok: true; project: string | null } | { ok: false; error: string } {
  if (v === null) return { ok: true, project: null };
  if (typeof v !== "string") return { ok: false, error: "project must be a string, or null to take the page out of its project" };
  const t = v.trim();
  if (t === "") return { ok: true, project: null };
  if (t.length > PROJECT_MAX) return { ok: false, error: `project can be at most ${PROJECT_MAX} characters` };
  if (CONTROL.test(t)) return { ok: false, error: "project can't contain line breaks or control characters" };
  if (t === UNSORTED) return { ok: false, error: `"${UNSORTED}" isn't a project name` };
  return { ok: true, project: t };
}

/** A page's settings as its row holds them. */
export type PageSettings = {
  title: string | null;
  /** Stored PIN hash, or null. */
  pin: string | null;
  reads: number | null;
  permanent: boolean;
  /** Unix ms, or null when permanent. */
  expiresAt: number | null;
  /** 'people': only the listed people may open it. */
  access: "people" | null;
  allowPdf: boolean;
  allowEmbed: boolean;
  project: string | null;
  allowComments: boolean;
  installable: boolean;
};

/**
 * The columns a change writes, and only those: two set_options calls at
 * once that change different settings both stick. `pinHash` is the hashed
 * `change.pin` (unused when pin isn't set). Expiry always writes permanent
 * and expiresAt together.
 */
export function settingsChange(
  change: OptionsChange,
  pinHash: string | null,
  now: number,
  /** The page as it is: a new PIN on an "only these people" page makes it a PIN page. */
  current: { access: "people" | null } = { access: null },
): Partial<PageSettings> {
  const next: Partial<PageSettings> = {};
  if (change.title !== undefined) next.title = change.title;
  if (change.pin !== undefined) next.pin = change.pin === null ? null : pinHash;
  // One way in at a time: the list, a PIN, or neither.
  if (change.access !== undefined) {
    next.access = change.access.mode === "people" ? "people" : null;
    if (change.access.mode !== "pin") next.pin = null;
  } else if (typeof change.pin === "string" && current.access === "people") {
    next.access = null;
  }
  if (change.reads !== undefined) next.reads = change.reads;
  if (change.allowPdf !== undefined) next.allowPdf = change.allowPdf;
  if (change.allowEmbed !== undefined) next.allowEmbed = change.allowEmbed;
  if (change.project !== undefined) next.project = change.project;
  if (change.allowComments !== undefined) next.allowComments = change.allowComments;
  if (change.installable !== undefined) next.installable = change.installable;
  if (change.expiry !== undefined) {
    if ("permanent" in change.expiry) {
      next.permanent = true;
      next.expiresAt = null;
    } else {
      next.permanent = false;
      next.expiresAt = now + change.expiry.ttlSeconds * 1000;
    }
  }
  return next;
}

/** What the write did, for the response: names of settings that changed. */
export function changedSettings(change: OptionsChange): string[] {
  const out: string[] = [];
  if (change.title !== undefined) out.push("title");
  if (change.pin !== undefined) out.push("pin");
  if (change.expiry !== undefined) out.push("expiry");
  if (change.reads !== undefined) out.push("reads");
  if (change.access !== undefined) out.push("access");
  if (change.allowPdf !== undefined) out.push("allow_pdf");
  if (change.allowEmbed !== undefined) out.push("allow_embed");
  if (change.project !== undefined) out.push("project");
  if (change.allowComments !== undefined) out.push("allow_comments");
  if (change.installable !== undefined) out.push("installable");
  return out;
}

/**
 * Who may read a page's details or change its settings: its update token,
 * or the signed-in owner (session, CLI sign-in or API key). Anyone else
 * gets an error; another account's page is refused like a wrong token.
 * `tokenMatches` is false when no token was sent.
 */
export type AccessDecision =
  | { ok: true; viaToken: boolean }
  | { ok: false; status: 401 | 403; code: "token_required" | "invalid_token" | "not_owner"; error: string };

export function pageAccess(input: {
  ownerId: number | null;
  userId: number | null;
  tokenSent: boolean;
  tokenMatches: boolean;
}): AccessDecision {
  if (input.tokenSent && input.tokenMatches) return { ok: true, viaToken: true };
  if (input.userId !== null && input.ownerId !== null && input.ownerId === input.userId) return { ok: true, viaToken: false };
  if (input.tokenSent) return { ok: false, status: 403, code: "invalid_token", error: "Invalid update token" };
  if (input.userId !== null) return { ok: false, status: 403, code: "not_owner", error: "This page isn't in your account. Use its update token instead." };
  return { ok: false, status: 401, code: "token_required", error: "Sign in (API key or aired login) or send the page's update token" };
}

/** A page as its owner sees it (get_page, set_options). Never the PIN or token. */
export type PageDetails = {
  id: string;
  url: string;
  title: string | null;
  size: number;
  readCount: number;
  reads: number | null;
  hasPin: boolean;
  /** Who may open it: anyone, anyone with the PIN, or only the listed people. */
  access: "public" | "pin" | "people";
  permanent: boolean;
  createdAt: string;
  /** When its content or settings last changed. */
  updatedAt?: string;
  expiresAt: string | null;
  project: string | null;
  /** Viewers may download a PDF (the owner always can). */
  allowPdf: boolean;
  /** The owner's switch: other sites may frame it while it's public. */
  allowEmbed: boolean;
  /** Where to frame it from (/embed/<id>), or null when it can't be embedded now. */
  embedUrl: string | null;
  /** Why it can't be embedded now ("it needs a PIN"), or null when it can. */
  embedBlocked: string | null;
  /** Viewers may leave comments from the page's comment panel (off by default). */
  allowComments: boolean;
  /** The owner's switch: it may be installed as an app while it's public (on for new pages; off for pages from before the feature). */
  installable: boolean;
  /** The install link (/p/<id>/app), or null when it can't be installed now. */
  appUrl: string | null;
  /** Why it can't be installed now ("it needs a PIN"), or null when it can. */
  appBlocked: string | null;
};

/** A page's access mode from its row. */
export function accessMode(row: { pin: string | null; access?: "people" | null }): "public" | "pin" | "people" {
  if (row.access === "people") return "people";
  return row.pin !== null ? "pin" : "public";
}

export function pageDetails(
  row: { id: string; title: string | null; size: number; pin: string | null; reads: number | null; permanent: boolean; createdAt: number; expiresAt: number | null; project: string | null; access?: "people" | null; allowPdf?: boolean; allowEmbed?: boolean; allowComments?: boolean; installable?: boolean; ownerId?: number | null; updatedAt?: number; closing?: { lead: unknown } | null },
  readCount: number,
  origin: string,
  nowMs = Date.now(),
  /** Where the page itself opens (lib/pages-origin.ts pageBase); the site's origin when left out. */
  pagesBase: string = origin,
): PageDetails {
  const refusal = embedRefusal(
    { pin: row.pin, access: row.access ?? null, reads: row.reads, permanent: row.permanent, expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(), allowEmbed: row.allowEmbed !== false, closing: row.closing ?? null },
    nowMs,
  );
  // Rows always carry ownerId; a caller that leaves it out is treated as anonymous.
  const install = installRefusal(
    { ownerId: row.ownerId ?? null, pin: row.pin, access: row.access ?? null, reads: row.reads, permanent: row.permanent, expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(), installable: row.installable === true, closing: row.closing ?? null },
    nowMs,
  );
  return {
    id: row.id,
    url: `${pagesBase}/p/${row.id}`,
    title: row.title,
    size: row.size,
    readCount,
    reads: row.reads,
    hasPin: row.pin !== null,
    access: accessMode(row),
    permanent: row.permanent,
    createdAt: new Date(row.createdAt).toISOString(),
    ...(typeof row.updatedAt === "number" ? { updatedAt: new Date(row.updatedAt).toISOString() } : {}),
    expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt).toISOString(),
    project: row.project,
    allowPdf: row.allowPdf === true,
    allowEmbed: row.allowEmbed !== false,
    embedUrl: refusal === null ? embedUrl(origin, row.id) : null,
    embedBlocked: refusal === null ? null : REFUSAL_TEXT[refusal],
    allowComments: row.allowComments === true,
    installable: row.installable === true,
    appUrl: install === null ? appUrl(origin, row.id) : null,
    appBlocked: install === null ? null : INSTALL_REFUSAL_TEXT[install],
  };
}

/**
 * Whether a caller may replace a page's content. A page that has collected
 * responses (aired.collect) can only be replaced by its signed-in owner:
 * an update token alone isn't enough, so whoever holds the token can't swap
 * in a script that sends returning viewers' own entries somewhere else.
 */
export function replaceAllowed(input: { ownerId: number | null; userId: number | null; hasResponses: boolean }): boolean {
  if (!input.hasResponses) return true;
  return input.ownerId !== null && input.userId !== null && input.ownerId === input.userId;
}

export const OWNER_REQUIRED_MESSAGE =
  "This page has collected responses, so only its owner, signed in (aired login, an API key or the dashboard), can replace its content.";
