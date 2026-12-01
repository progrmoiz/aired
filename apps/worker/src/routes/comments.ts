import { lockedGateMaterial } from "../lib/room-lock.ts";
import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requireCsrfHeader } from "../middleware/csrf.ts";
import { TIERS } from "../lib/rate-limit-tiers.ts";
import { apiError } from "../lib/errors.ts";
import { pageFor, readJson } from "../lib/pages-service.ts";
import { loadPage, type LoadedPage } from "../lib/page-write.ts";
import { pageGate, usableSecret, verifyCommentToken } from "../lib/collect-token.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { teamPlanEnabled } from "../lib/entitlements.ts";
import { underBurstLimit } from "../lib/burst-limit.ts";
import { networkKey } from "../lib/visitor-key.ts";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { viewsUsedUp } from "../lib/view-counts.ts";
import {
  COMMENT_WRITE_LIMITS,
  REPLIES_PER_THREAD,
  SPAM_COMMENT,
  THREADS_PER_PAGE,
  THREAD_ID,
  commentIsSpam,
  newReplyId,
  newThreadId,
  ownerThread,
  parseAnchor,
  parseBody,
  parseStatus,
  parseViewer,
  viewerThread,
  type Author,
  type ThreadRow,
} from "../lib/comments.ts";
import { later } from "../lib/alert-events.ts";
import { onComment } from "../lib/alert-hooks.ts";
import { commentCounts, deleteThread, getThread, insertReply, insertThread, listThreads, repliesOf, setResolved } from "../lib/comments-store.ts";

/**
 * Comments on a page (lib/comments.ts has the rules).
 *
 * The owner's side, mounted at /api (routes/api-table.ts):
 * - GET  /api/pages/:id/comments?status=open|resolved|all   threads with replies (open by default)
 * - POST /api/pages/:id/comments          { body, anchor? }: a new thread, as the signed-in owner
 * - POST /api/comments/:thread/replies    { body }: reply, as the owner
 * - POST /api/comments/:thread/resolve    mark it resolved
 * - POST /api/comments/:thread/reopen     open it again
 * - DELETE /api/comments/:thread          delete it and its replies (moderation)
 * Signed-in owner only (session, CLI sign-in, API key or OAuth): comments
 * hold viewers' emails, so the update token isn't enough. Someone else's
 * page or thread answers 404, like a missing one.
 *
 * The viewer's side, the comment panel (lib/comment-panel.ts), mounted at
 * the root after the data layer (index.ts), whose /c/* middleware (16 KB
 * bodies, Access-Control-Allow-Origin: *, no-store) it shares:
 * - POST /c/:id/comments/list      { token }
 * - POST /c/:id/comments/new       { token, body, anchor?, name?, email? }
 * - POST /c/:id/comments/reply     { token, thread, body, name?, email? }
 * - POST /c/:id/comments/resolve   { token, thread, resolved }: the owner's token only
 * - POST /c/:id/comments/delete    { token, thread }: the owner's token only
 * Each body is JSON sent as text/plain (a simple request from the page's
 * opaque origin) with the comment token the page was served with
 * (lib/collect-token.ts). No cookies are read.
 *
 * Only .ts imports, so tests run it with app.request().
 */
const comments = new Hono<AppBindings>();
const pageComments = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BODY_MAX = 16 * 1024;

type Ctx = Context<AppBindings>;

const notFound = (c: Ctx) => apiError(c, 404, "not_found", "Page not found");
const threadNotFound = (c: Ctx) => apiError(c, 404, "not_found", "Comment not found");
const unavailable = (c: Ctx) => apiError(c, 503, "unavailable", "Couldn't reach storage. Try again.");

// --- The owner's side --------------------------------------------------------

/** The page, if the signed-in caller owns it; else the error to answer. */
async function ownPage(c: Ctx, id: string, route: string): Promise<LoadedPage | Response> {
  if (!PAGE_ID.test(id)) return notFound(c);
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to read a page's comments.");
  const page = await pageFor(c, id, route);
  if (page instanceof Response) return page;
  if (page.row.ownerId !== user.id) return notFound(c);
  return page;
}

/** A thread on a live page the signed-in caller owns; else the error to answer. */
async function ownThread(c: Ctx): Promise<{ thread: ThreadRow; page: LoadedPage; userId: number } | Response> {
  const tid = c.req.param("thread") ?? "";
  const user = c.get("user");
  if (user === null || user === undefined) return apiError(c, 401, "unauthorized", "Sign in (aired login, an API key or the dashboard) to answer comments.");
  if (!THREAD_ID.test(tid)) return threadNotFound(c);
  let thread: ThreadRow | null;
  try {
    thread = await getThread(c.env.DB, tid);
  } catch (err) {
    console.error({ event: "comment_lookup_failed", thread: tid, error: String(err) });
    return unavailable(c);
  }
  // Another account's thread answers like a missing one.
  if (thread === null || thread.ownerId !== user.id) return threadNotFound(c);
  const page = await pageFor(c, thread.pageId, "comments");
  if (page instanceof Response) return page.status === 404 ? threadNotFound(c) : page;
  if (page.row.ownerId !== user.id) return threadNotFound(c);
  return { thread, page, userId: user.id };
}

async function threadOut(c: Ctx, thread: ThreadRow) {
  return ownerThread(thread, await repliesOf(c.env.DB, thread.id), thread.ownerId);
}

const ownerAuthor = (c: Ctx): Author => {
  const user = c.get("user")!;
  return { userId: user.id, name: user.name };
};

comments.get("/pages/:id/comments", rateLimit(TIERS.comments), async (c) => {
  const id = c.req.param("id") ?? "";
  const status = parseStatus(c.req.query("status"));
  if (status === null) return apiError(c, 400, "invalid_input", "status must be open, resolved or all", { field: "status" });
  const page = await ownPage(c, id, "comments");
  if (page instanceof Response) return page;
  c.header("Cache-Control", "private, no-store");
  try {
    const [threads, counts] = await Promise.all([listThreads(c.env.DB, id, status, page.row.ownerId!), commentCounts(c.env.DB, id, page.row.ownerId!)]);
    return c.json({
      id,
      allow_comments: page.row.allowComments,
      status,
      counts,
      threads: threads.map((t) => ownerThread(t.thread, t.replies, page.row.ownerId!)),
    });
  } catch (err) {
    console.error({ event: "comments_list_failed", id, error: String(err) });
    return unavailable(c);
  }
});

comments.post("/pages/:id/comments", requireCsrfHeader, rateLimit(TIERS.comments), async (c) => {
  const id = c.req.param("id") ?? "";
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const b = (json.body ?? {}) as Record<string, unknown>;
  if (typeof b !== "object" || Array.isArray(b)) return apiError(c, 400, "invalid_input", "Send a JSON object with body");
  const body = parseBody(b.body);
  if (!body.ok) return apiError(c, 400, "invalid_input", body.error, { field: body.field });
  const anchor = parseAnchor(b.anchor);
  if (!anchor.ok) return apiError(c, 400, "invalid_input", anchor.error, { field: anchor.field });
  const page = await ownPage(c, id, "comments");
  if (page instanceof Response) return page;
  if (commentIsSpam(body.body)) return apiError(c, 400, "content_rejected", SPAM_COMMENT);
  try {
    const thread = await insertThread(
      c.env.DB,
      { id: newThreadId(), pageId: id, ownerId: page.row.ownerId!, anchor: anchor.anchor, author: ownerAuthor(c), body: body.body, now: Date.now() },
      THREADS_PER_PAGE,
    );
    if (thread === null) return apiError(c, 409, "comments_full", `This page holds the most comments it can (${THREADS_PER_PAGE}).`);
    return c.json(ownerThread(thread, [], thread.ownerId), 201);
  } catch (err) {
    console.error({ event: "comment_write_failed", id, error: String(err) });
    return unavailable(c);
  }
});

comments.post("/comments/:thread/replies", requireCsrfHeader, rateLimit(TIERS.comments), async (c) => {
  const json = await readJson(c);
  if (json instanceof Response) return json;
  const b = (json.body ?? {}) as Record<string, unknown>;
  const body = parseBody(typeof b === "object" && b !== null ? b.body : undefined);
  if (!body.ok) return apiError(c, 400, "invalid_input", body.error, { field: body.field });
  const own = await ownThread(c);
  if (own instanceof Response) return own;
  if (commentIsSpam(body.body)) return apiError(c, 400, "content_rejected", SPAM_COMMENT);
  try {
    const reply = await insertReply(
      c.env.DB,
      { id: newReplyId(), threadId: own.thread.id, pageId: own.thread.pageId, ownerId: own.thread.ownerId, author: ownerAuthor(c), body: body.body, now: Date.now() },
      REPLIES_PER_THREAD,
    );
    if (reply === null) return apiError(c, 409, "comments_full", `This thread holds the most replies it can (${REPLIES_PER_THREAD}).`);
    const thread = await getThread(c.env.DB, own.thread.id);
    if (thread === null) return threadNotFound(c);
    return c.json(await threadOut(c, thread), 201);
  } catch (err) {
    console.error({ event: "comment_write_failed", thread: own.thread.id, error: String(err) });
    return unavailable(c);
  }
});

for (const [path, resolve] of [["/comments/:thread/resolve", true], ["/comments/:thread/reopen", false]] as const) {
  comments.post(path, requireCsrfHeader, rateLimit(TIERS.comments), async (c) => {
    const own = await ownThread(c);
    if (own instanceof Response) return own;
    try {
      const thread = await setResolved(c.env.DB, own.thread.id, resolve ? { userId: own.userId, now: Date.now() } : null);
      if (thread === null) return threadNotFound(c);
      return c.json(await threadOut(c, thread));
    } catch (err) {
      console.error({ event: "comment_resolve_failed", thread: own.thread.id, error: String(err) });
      return unavailable(c);
    }
  });
}

comments.delete("/comments/:thread", requireCsrfHeader, rateLimit(TIERS.comments), async (c) => {
  const own = await ownThread(c);
  if (own instanceof Response) return own;
  try {
    await deleteThread(c.env.DB, own.thread.id);
    return c.json({ id: own.thread.id, page_id: own.thread.pageId, deleted: true });
  } catch (err) {
    console.error({ event: "comment_delete_failed", thread: own.thread.id, error: String(err) });
    return unavailable(c);
  }
});

// --- The viewer's side: the comment panel -----------------------------------

async function readBody(c: Ctx): Promise<Record<string, unknown> | Response> {
  const tooLarge = () => apiError(c, 413, "too_large", "Request body too large.");
  if (Number(c.req.header("Content-Length") ?? "0") > BODY_MAX) return tooLarge();
  const text = await c.req.text();
  if (text.length > BODY_MAX) return tooLarge();
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return apiError(c, 400, "invalid_json", "Send a JSON object.");
}

type Visit = {
  id: string;
  page: LoadedPage;
  ownerId: number;
  /** The token was minted for the page's signed-in owner. */
  isOwner: boolean;
  /** The email the visitor confirmed at an "only these people" page's gate, from the token. */
  verifiedEmail: string | null;
  body: Record<string, unknown>;
  network: string;
};

/**
 * The checks every panel call makes, cheapest first: the per-network guard
 * (COMMENT_BURST), the token, then the page: live, in an account, comments
 * on, views left, and the same gate as when the token was minted.
 */
async function visit(c: Ctx): Promise<Visit | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return notFound(c);
  const network = await networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (!(await underBurstLimit(c.env.COMMENT_BURST, network))) {
    c.header("Retry-After", "60");
    return apiError(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  }
  if (!usableSecret(c.env.SESSION_SECRET)) return apiError(c, 503, "unavailable", "Comments aren't set up on this server.");
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const check = await verifyCommentToken(c.env.SESSION_SECRET, id, body.token, Math.floor(Date.now() / 1000));
  if (!check.ok) {
    return check.reason === "expired"
      ? apiError(c, 403, "expired", "This page has been open a while. Reload it to keep commenting.")
      : apiError(c, 403, "forbidden", "Reload the page and try again.");
  }
  let page: LoadedPage | null;
  try {
    page = await loadPage(c.env, id);
  } catch {
    return unavailable(c);
  }
  if (page === null) return apiError(c, 410, "gone", "This page is gone.");
  try {
    if (await viewsUsedUp(c.env.DB, id, page.row.reads, page.kv?.readCount ?? 0)) return apiError(c, 410, "gone", "This page is gone.");
  } catch {
    return unavailable(c);
  }
  if (page.row.ownerId === null || !page.row.allowComments) return apiError(c, 403, "comments_off", "Comments are off for this page.");
  let gate: string;
  try {
    const entries = page.row.access === "people" ? await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env)) : [];
    gate = await pageGate(c.env.SESSION_SECRET, id, await lockedGateMaterial(c.env.DB, id, gateMaterial(page.row.pin, page.row.access, entries, leadGated(page.row))));
  } catch {
    return unavailable(c);
  }
  if (gate !== check.gate) return apiError(c, 403, "expired", "This page's access changed. Reload it to keep going.");
  const isOwner = check.userId !== 0 && check.userId === page.row.ownerId;
  // An "only these people" visitor comments as the email they confirmed, never one they type.
  if (page.row.access === "people" && !isOwner && check.email === null) return apiError(c, 403, "expired", "Reload the page to keep commenting.");
  return { id, page, ownerId: page.row.ownerId, isOwner, verifiedEmail: check.email, body, network };
}

/** Who's writing: the owner as themself, or a viewer with the name and email they gave. */
async function writer(c: Ctx, v: Visit): Promise<Author | Response> {
  if (v.isOwner) {
    const row = await c.env.DB.prepare("SELECT name FROM users WHERE id = ?").bind(v.ownerId).first<{ name: string | null }>().catch(() => null);
    return { userId: v.ownerId, name: row?.name ?? null };
  }
  const who = parseViewer(v.body.name, v.verifiedEmail ?? v.body.email);
  if (!who.ok) return apiError(c, 400, "invalid_input", who.error, { field: who.field });
  return { userId: null, name: who.name, email: who.email };
}

/** The viewer write limits; a Response when one is used up or can't be checked. The owner has none here. */
async function writeAllowed(c: Ctx, v: Visit): Promise<Response | null> {
  if (v.isOwner) return null;
  const now = Date.now();
  try {
    for (const [bucket, rule] of [
      [`comments:np:${v.id}:${v.network}`, COMMENT_WRITE_LIMITS.networkPage],
      [`comments:n:${v.network}`, COMMENT_WRITE_LIMITS.network],
      [`comments:p:${v.id}`, COMMENT_WRITE_LIMITS.page],
    ] as const) {
      if (!(await takeDurableSlot(c.env.DB, bucket, rule, now))) {
        c.header("Retry-After", "60");
        return apiError(c, 429, "rate_limited", "Too many comments. Wait a while and try again.");
      }
    }
  } catch {
    return unavailable(c);
  }
  return null;
}

async function viewerList(c: Ctx, v: Visit) {
  const threads = await listThreads(c.env.DB, v.id, "all", v.ownerId);
  return threads.map((t) => viewerThread(t.thread, t.replies, v.ownerId));
}

pageComments.use("/c/:id/comments/*", async (c, next) => {
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
});

pageComments.post("/c/:id/comments/list", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  try {
    return c.json({ threads: await viewerList(c, v), owner: v.isOwner });
  } catch {
    return unavailable(c);
  }
});

pageComments.post("/c/:id/comments/new", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  const body = parseBody(v.body.body);
  if (!body.ok) return apiError(c, 400, "invalid_input", body.error, { field: body.field });
  const anchor = parseAnchor(v.body.anchor);
  if (!anchor.ok) return apiError(c, 400, "invalid_input", anchor.error, { field: anchor.field });
  const author = await writer(c, v);
  if (author instanceof Response) return author;
  if (commentIsSpam(body.body, author.name ?? "", anchor.anchor.quote ?? "")) return apiError(c, 400, "content_rejected", SPAM_COMMENT);
  const limited = await writeAllowed(c, v);
  if (limited !== null) return limited;
  try {
    const thread = await insertThread(
      c.env.DB,
      { id: newThreadId(), pageId: v.id, ownerId: v.ownerId, anchor: anchor.anchor, author, body: body.body, now: Date.now() },
      THREADS_PER_PAGE,
    );
    if (thread === null) return apiError(c, 409, "comments_full", "This page can't take more comments.");
    if (!v.isOwner) later(c, onComment(c.env, { pageId: v.id, ownerId: v.ownerId, threadId: thread.id, author: author.name, body: body.body, quote: anchor.anchor.quote ?? null, reply: false }));
    return c.json({ thread: viewerThread(thread, [], v.ownerId) }, 201);
  } catch {
    return unavailable(c);
  }
});

pageComments.post("/c/:id/comments/reply", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  const tid = v.body.thread;
  if (typeof tid !== "string" || !THREAD_ID.test(tid)) return apiError(c, 404, "not_found", "That comment is gone.");
  const body = parseBody(v.body.body);
  if (!body.ok) return apiError(c, 400, "invalid_input", body.error, { field: body.field });
  const author = await writer(c, v);
  if (author instanceof Response) return author;
  if (commentIsSpam(body.body, author.name ?? "")) return apiError(c, 400, "content_rejected", SPAM_COMMENT);
  const limited = await writeAllowed(c, v);
  if (limited !== null) return limited;
  try {
    const reply = await insertReply(
      c.env.DB,
      { id: newReplyId(), threadId: tid, pageId: v.id, ownerId: v.ownerId, author, body: body.body, now: Date.now() },
      REPLIES_PER_THREAD,
    );
    const thread = await getThread(c.env.DB, tid);
    if (thread === null || thread.pageId !== v.id) return apiError(c, 404, "not_found", "That comment is gone.");
    if (reply === null) return apiError(c, 409, "comments_full", "This thread can't take more replies.");
    if (!v.isOwner) later(c, onComment(c.env, { pageId: v.id, ownerId: v.ownerId, threadId: tid, author: author.name, body: body.body, quote: null, reply: true }));
    return c.json({ thread: viewerThread(thread, await repliesOf(c.env.DB, tid), v.ownerId) }, 201);
  } catch {
    return unavailable(c);
  }
});

pageComments.post("/c/:id/comments/resolve", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  if (!v.isOwner) return apiError(c, 403, "owner_required", "Only the page's owner can resolve comments.");
  const tid = v.body.thread;
  if (typeof tid !== "string" || !THREAD_ID.test(tid)) return apiError(c, 404, "not_found", "That comment is gone.");
  if (typeof v.body.resolved !== "boolean") return apiError(c, 400, "invalid_input", "resolved must be true or false", { field: "resolved" });
  try {
    const current = await getThread(c.env.DB, tid);
    if (current === null || current.pageId !== v.id) return apiError(c, 404, "not_found", "That comment is gone.");
    const thread = await setResolved(c.env.DB, tid, v.body.resolved ? { userId: v.ownerId, now: Date.now() } : null);
    if (thread === null) return apiError(c, 404, "not_found", "That comment is gone.");
    return c.json({ thread: viewerThread(thread, await repliesOf(c.env.DB, tid), v.ownerId) });
  } catch {
    return unavailable(c);
  }
});

pageComments.post("/c/:id/comments/delete", async (c) => {
  const v = await visit(c);
  if (v instanceof Response) return v;
  if (!v.isOwner) return apiError(c, 403, "owner_required", "Only the page's owner can delete comments.");
  const tid = v.body.thread;
  if (typeof tid !== "string" || !THREAD_ID.test(tid)) return apiError(c, 404, "not_found", "That comment is gone.");
  try {
    const current = await getThread(c.env.DB, tid);
    if (current === null || current.pageId !== v.id) return apiError(c, 404, "not_found", "That comment is gone.");
    await deleteThread(c.env.DB, tid);
    return c.json({ id: tid, deleted: true });
  } catch {
    return unavailable(c);
  }
});

pageComments.on(["GET", "PUT", "PATCH", "DELETE"], "/c/:id/comments/:op", (c) => apiError(c, 404, "not_found", "Use POST."));

export { comments, pageComments };
