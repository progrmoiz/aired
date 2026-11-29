/**
 * Comments on a page: the rules, in one place. People leave them from the
 * viewer's comment panel (lib/comment-panel.ts, POST /c/:id/comments/*);
 * the owner and their agents read, answer and resolve them (the API in
 * routes/comments.ts, MCP list_comments / reply_comment / resolve_comment,
 * `aired comments`, the dashboard). Stored in D1 (lib/comments-store.ts,
 * migrations/0022_page_comments.sql).
 *
 * Who can comment: the owner turns comments on per page (allow_comments,
 * off by default; only pages in an account). Then anyone who can open the
 * page can comment: the panel's token is minted when the page is served,
 * after its PIN or people gate, and is tied to that gate, so a PIN or list
 * change ends it. A view-limited page that has used up its views takes no
 * more. Viewers give a name and an email; the email is only ever shown to
 * the owner. The signed-in owner viewing their own page comments as
 * themself. A signed-in visitor who isn't the owner is treated like anyone
 * else: their account is never put in a page someone else wrote.
 *
 * Bodies go through the anonymous-publish content filter (lib/spam.ts),
 * whoever writes them.
 *
 * Only import-free imports, so tests load it directly.
 */

import { detectSpam } from "./spam.ts";

/** Longest comment, in characters. */
export const COMMENT_BODY_MAX = 2_000;
/** A viewer's name, and their email. */
export const COMMENT_NAME_MAX = 80;
export const COMMENT_EMAIL_MAX = 254;
/** The selected text a comment can point at. */
export const COMMENT_QUOTE_MAX = 300;
/** Highest slide number an anchor can name (lib/deck.ts MAX_SLIDES is lower). */
export const COMMENT_SLIDE_MAX = 300;
/** Threads one page can hold, and replies one thread can hold. */
export const THREADS_PER_PAGE = 500;
export const REPLIES_PER_THREAD = 100;
/** How long a page's comment token lasts, in seconds: a day. Reloading gets a new one. */
export const COMMENT_TOKEN_SECONDS = 24 * 60 * 60;

/**
 * Write limits for viewers, the same on every plan, durable in D1
 * rate_limits (lib/durable-limit.ts). On top of COMMENT_BURST, Cloudflare's
 * per-minute guard per network (wrangler.toml).
 *   networkPage: one address on one page.
 *   network: one address across every page.
 *   page: everyone on one page, in a day.
 */
export const COMMENT_WRITE_LIMITS = {
  networkPage: { limit: 20, windowSeconds: 60 * 60 },
  network: { limit: 60, windowSeconds: 60 * 60 },
  page: { limit: 300, windowSeconds: 24 * 60 * 60 },
} as const;

/** Thread and reply ids: cm_ and rp_ with 12 random characters. */
export const THREAD_ID = /^cm_[A-Za-z0-9]{12}$/;
export const REPLY_ID = /^rp_[A-Za-z0-9]{12}$/;

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
function randomPart(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let s = "";
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return s;
}
export const newThreadId = (): string => `cm_${randomPart()}`;
export const newReplyId = (): string => `rp_${randomPart()}`;

export type Anchor = { slide: number | null; quote: string | null };

/** Who wrote a comment. A signed-in author has a user id; a viewer, a name and an email. */
export type Author = { userId: number; name: string | null } | { userId: null; name: string; email: string };

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_ANY = /[\u0000-\u001f\u007f]/;
/** C1 control characters (U+0080–U+009F): some terminals read U+009B as an escape. */
const C1 = /[\u0080-\u009f]/;
/**
 * Plain addresses only: letters, digits and . _ + - before the @, a host
 * name after it. No ? & = % # / or quotes, so an address can't turn a
 * mailto: link into one with a subject, body or extra recipients.
 */
const EMAIL = /^[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

type Fail = { ok: false; error: string; field: string };
const fail = (field: string, error: string): Fail => ({ ok: false, error, field });

/** A comment body: trimmed, 1 to COMMENT_BODY_MAX characters, line breaks kept. */
export function parseBody(v: unknown): { ok: true; body: string } | Fail {
  if (typeof v !== "string") return fail("body", "body must be the comment's text");
  const body = v.replace(/\r\n?/g, "\n").trim();
  if (body === "") return fail("body", "The comment is empty");
  if (body.length > COMMENT_BODY_MAX) return fail("body", `A comment can be at most ${COMMENT_BODY_MAX} characters`);
  if (CONTROL.test(body) || C1.test(body)) return fail("body", "The comment can't contain control characters");
  return { ok: true, body };
}

/** Where a comment points: `{ slide?, quote? }`, either or both, or nothing. */
export function parseAnchor(v: unknown): { ok: true; anchor: Anchor } | Fail {
  if (v === undefined || v === null) return { ok: true, anchor: { slide: null, quote: null } };
  if (typeof v !== "object" || Array.isArray(v)) return fail("anchor", "anchor must be an object with slide and/or quote");
  const a = v as Record<string, unknown>;
  const unknown = Object.keys(a).filter((k) => k !== "slide" && k !== "quote");
  if (unknown.length > 0) return fail("anchor", `anchor takes slide and quote, not ${unknown.join(", ")}`);
  let slide: number | null = null;
  if (a.slide !== undefined && a.slide !== null) {
    if (typeof a.slide !== "number" || !Number.isInteger(a.slide) || a.slide < 1 || a.slide > COMMENT_SLIDE_MAX) {
      return fail("anchor", `anchor.slide must be a slide number from 1 to ${COMMENT_SLIDE_MAX}`);
    }
    slide = a.slide;
  }
  let quote: string | null = null;
  if (a.quote !== undefined && a.quote !== null) {
    if (typeof a.quote !== "string") return fail("anchor", "anchor.quote must be text from the page");
    const q = a.quote.replace(/[\t\n\r\f\v ]+/g, " ").trim();
    if (CONTROL_ANY.test(q) || C1.test(q)) return fail("anchor", "anchor.quote can't contain control characters");
    if (q.length > COMMENT_QUOTE_MAX) return fail("anchor", `anchor.quote can be at most ${COMMENT_QUOTE_MAX} characters`);
    quote = q === "" ? null : q;
  }
  return { ok: true, anchor: { slide, quote } };
}

/** A viewer's name and email, both required. */
export function parseViewer(name: unknown, email: unknown): { ok: true; name: string; email: string } | Fail {
  if (typeof name !== "string" || name.trim() === "") return fail("name", "Add your name");
  const n = name.replace(/\s+/g, " ").trim();
  if (n.length > COMMENT_NAME_MAX) return fail("name", `Your name can be at most ${COMMENT_NAME_MAX} characters`);
  if (CONTROL_ANY.test(n) || C1.test(n)) return fail("name", "Your name can't contain control characters");
  if (typeof email !== "string" || email.trim() === "") return fail("email", "Add your email, so the page's owner can reply");
  const e = email.trim().toLowerCase();
  if (e.length > COMMENT_EMAIL_MAX || !EMAIL.test(e)) return fail("email", "That doesn't look like an email address");
  return { ok: true, name: n, email: e };
}

/**
 * The anonymous-publish filter (lib/spam.ts) over a comment: its links are
 * made into anchors so the filter sees them as it would in a page. True
 * when the comment should be refused.
 */
export function commentIsSpam(...texts: string[]): boolean {
  const joined = texts.join("\n");
  const html = joined.replace(/(?:https?:)?\/\/[^\s<>"']+/gi, (u) => ` <a href="${u.replace(/"/g, "")}">${u}</a> `);
  return detectSpam(html, null).spam;
}

export const SPAM_COMMENT = "This comment looks like gambling promotion, which aired.sh doesn't host.";

// --- What each side sees ----------------------------------------------------

export type ThreadRow = {
  id: string;
  pageId: string;
  ownerId: number;
  anchorSlide: number | null;
  anchorQuote: string | null;
  authorUserId: number | null;
  authorName: string | null;
  authorEmail: string | null;
  body: string;
  createdAt: number;
  resolvedAt: number | null;
  resolvedBy: number | null;
  replyCount: number;
  lastActivityAt: number;
};

export type ReplyRow = {
  id: string;
  threadId: string;
  pageId: string;
  ownerId: number;
  authorUserId: number | null;
  authorName: string | null;
  authorEmail: string | null;
  body: string;
  createdAt: number;
};

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const anchorOf = (r: ThreadRow) => (r.anchorSlide === null && r.anchorQuote === null ? null : { slide: r.anchorSlide, quote: r.anchorQuote });

/** The name a comment shows: a viewer's own, the owner's account name, or "Page owner". */
function shownName(r: { authorUserId: number | null; authorName: string | null }, ownerId: number): string {
  if (r.authorUserId !== null) return r.authorName ?? (r.authorUserId === ownerId ? "Page owner" : "aired user");
  return r.authorName ?? "Someone";
}

/** An author as the owner sees them: with the viewer's email. */
function ownerAuthor(r: { authorUserId: number | null; authorName: string | null; authorEmail: string | null }, ownerId: number) {
  return { name: shownName(r, ownerId), email: r.authorEmail, user_id: r.authorUserId, is_owner: r.authorUserId !== null && r.authorUserId === ownerId };
}

/** An author as a viewer sees them: a name, and whether it's the page's owner. Never an email or id. */
function viewerAuthor(r: { authorUserId: number | null; authorName: string | null }, ownerId: number) {
  return { name: shownName(r, ownerId), is_owner: r.authorUserId !== null && r.authorUserId === ownerId };
}

export function ownerReply(r: ReplyRow, ownerId: number) {
  return { id: r.id, thread_id: r.threadId, author: ownerAuthor(r, ownerId), body: r.body, created_at: iso(r.createdAt)! };
}

export function ownerThread(t: ThreadRow, replies: ReplyRow[], ownerId: number) {
  return {
    id: t.id,
    page_id: t.pageId,
    status: t.resolvedAt === null ? ("open" as const) : ("resolved" as const),
    anchor: anchorOf(t),
    author: ownerAuthor(t, ownerId),
    body: t.body,
    created_at: iso(t.createdAt)!,
    resolved_at: iso(t.resolvedAt),
    resolved_by: t.resolvedBy,
    reply_count: t.replyCount,
    last_activity_at: iso(t.lastActivityAt)!,
    replies: replies.map((r) => ownerReply(r, ownerId)),
  };
}

export type OwnerThread = ReturnType<typeof ownerThread>;

export function viewerThread(t: ThreadRow, replies: ReplyRow[], ownerId: number) {
  return {
    id: t.id,
    status: t.resolvedAt === null ? ("open" as const) : ("resolved" as const),
    anchor: anchorOf(t),
    author: viewerAuthor(t, ownerId),
    body: t.body,
    created_at: iso(t.createdAt)!,
    resolved_at: iso(t.resolvedAt),
    replies: replies.map((r) => ({ id: r.id, author: viewerAuthor(r, ownerId), body: r.body, created_at: iso(r.createdAt)! })),
  };
}

/** `?status=` on the owner's list: open (the default), resolved or all. */
export type StatusFilter = "open" | "resolved" | "all";
export function parseStatus(v: string | undefined): StatusFilter | null {
  if (v === undefined || v === "") return "open";
  return v === "open" || v === "resolved" || v === "all" ? v : null;
}
