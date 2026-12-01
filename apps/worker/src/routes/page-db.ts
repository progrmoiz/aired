import { lockedGateMaterial, withRoomLock } from "../lib/room-lock.ts";
import { roomLockMaterial } from "../lib/rooms-store.ts";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AppBindings } from "../types.js";
import { kvKeys, parseMetadata, type PageMetadata } from "@aired/core";
import { pageGate, usableSecret, verifyViewerToken, verifyWatchToken } from "../lib/collect-token.ts";
import { gateMaterial, leadGated } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { teamPlanEnabled } from "../lib/entitlements.ts";
import { verifyDbToken, consentCookieName, consentCookieValue, consentGrant, consentNonce, verifyConsentCookie, verifyConsentGrant, verifyConsentNonce, cleanName, type Viewer } from "../lib/viewer-identity.ts";
import { pagesOriginConfig } from "../lib/pages-origin.ts";
import { canWrite, readScope, ruleFor, pushAudience, DOC_ID, validCollection, type Resolved, type Actor } from "../lib/db-rules.ts";
import {
  BatchFailed, checkQuery, collectionStamp, decideWrite, deleteRowBatched, getDb, getRow, listRows, newDocId, storedRow, writeRowBatched,
  type DbInfo, type DbRow, type StoredRow, type Where, type WriteInput,
  storedNet,
} from "../lib/db-store.ts";
import { validateDocument } from "../lib/collect-validate.ts";
import { ANONYMOUS_CONNECTIONS, DB_LIST_MAX, DB_NETWORK_WRITES, DB_ROW_MAX_DEPTH, DB_WHERE_MAX, SIGN_IN_CONSENT_SECONDS } from "../lib/db-limits.ts";
import { datasetVersion, readPageDataset, DATASET_NAME } from "../lib/page-data-write.ts";
import { durableSlotStatements, takeDurableSlot, takeDurableSlots, type DurableSlot } from "../lib/durable-limit.ts";
import { getEntitlements, type Entitlements } from "../lib/entitlements.js";
import { loadPage } from "../lib/page-write.ts";
import { ensurePageRow, getPageRow, isLive, type PageRow } from "../lib/pages-store.ts";
import { networkKey } from "../lib/visitor-key.js";
import { underBurstLimit } from "../lib/burst-limit.js";
import { pageViewCounts, viewCountOf, viewsUsedUp } from "../lib/view-counts.ts";
import { pushToRoom, connectRoom, WS_PROTOCOL } from "../lib/room-push.ts";
import { siteOrigin } from "../lib/origin.ts";
import { verifyPinCookie } from "../lib/pin-hash.js";
import { log } from "../lib/log.ts";

/**
 * aired.db from a published page (lib/collect-runtime.ts), the live
 * channel's socket, named datasets, and "save as you":
 *
 *   POST /c/:id/db/{list,get,add,set,update,delete,version}   { token, c, id?, data?, q? }
 *   POST /c/:id/dataset                                         { token, name, since }
 *   GET  /c/:id/ws   Sec-WebSocket-Protocol: aired.v1, <db or watch token>   WebSocket to the page's room
 *   GET  /p/:id/as-me, POST /p/:id/as-me                        "save as you" consent
 *   GET  /p/:id/as-me/accept?g=<grant>                          the pages origin takes it over (lib/pages-origin.ts)
 *
 * Every db call carries the db token (lib/viewer-identity.ts); it alone
 * says who the viewer is, and nothing in the body can name another viewer,
 * another page or the owner. The rules (lib/db-rules.ts) are checked here,
 * on the server, against the row as stored. Checks, cheapest first: the
 * per-network guard (COLLECT_BURST), the token, the page (D1: live, has an
 * owner, views left by the D1 count, same gate), its rules, then the
 * durable write limits (per viewer, network and page, per minute).
 *
 * Text/plain JSON (no preflight, no cookies), answers with
 * Access-Control-Allow-Origin: * and never credentials, like routes/collect.ts.
 */
const pageDb = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Bigger than collect's: a Pro document is up to 32 KB. */
const BODY_MAX = 48 * 1024;

type Status = 400 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 503;
const problem = (c: Context<AppBindings>, status: Status, code: string, error: string): Response => c.json({ error, code }, status);
const unavailable = (c: Context<AppBindings>) => problem(c, 503, "unavailable", "Couldn't reach storage. Try again.");

pageDb.use("/c/:id/db/*", cors);
pageDb.use("/c/:id/dataset", cors);

async function cors(c: Context<AppBindings>, next: () => Promise<void>): Promise<void> {
  const t = startTimer();
  timers.set(c.req.raw, t);
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
  // Where the time went (read, write, push, total), for curl -i and the
  // logs. Not exposed to the page's scripts: no Access-Control-Expose-Headers
  // or Timing-Allow-Origin, so the steps of a call stay with us.
  c.res.headers.set("Server-Timing", t.header());
  if (t.total() >= SLOW_MS) log("info", "db_slow", { path: new URL(c.req.url).pathname, status: c.res.status, timing: t.header() });
}

// --- Timing -------------------------------------------------------------------
//
// Each step's wall time, as a Server-Timing header. In a Worker the clock
// moves only across I/O, which is what these steps are: "read" is the page,
// its rules and the row (one D1 round trip, side by side), "write" the
// batch, "push" the room. A call over SLOW_MS is logged with them.

const SLOW_MS = 1_000;

type Timer = { lap(name: string): void; header(): string; total(): number };

function startTimer(): Timer {
  const start = Date.now();
  let last = start;
  const laps: string[] = [];
  return {
    lap(name) {
      const now = Date.now();
      laps.push(`${name};dur=${now - last}`);
      last = now;
    },
    header: () => [...laps, `total;dur=${Date.now() - start}`].join(", "),
    total: () => Date.now() - start,
  };
}

const timers = new WeakMap<Request, Timer>();
const NO_TIMER: Timer = { lap() {}, header: () => "", total: () => 0 };
const timerOf = (c: Context<AppBindings>): Timer => timers.get(c.req.raw) ?? NO_TIMER;

async function network(c: Context<AppBindings>): Promise<string> {
  return networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
}

async function readBody(c: Context<AppBindings>): Promise<Record<string, unknown> | Response> {
  if (Number(c.req.header("Content-Length") ?? "0") > BODY_MAX) return problem(c, 413, "too_large", "Request body too large.");
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return problem(c, 400, "invalid_json", "Send a JSON object.");
  }
  if (text.length > BODY_MAX) return problem(c, 413, "too_large", "Request body too large.");
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  return problem(c, 400, "invalid_json", "Send a JSON object.");
}

/** The page's gate as tokens are tied to it (same as routes/collect.ts). Throws on a D1 error. */
async function currentGate(c: Context<AppBindings>, id: string, pin: string | null, access: "people" | null | undefined, lead: boolean): Promise<string> {
  const entries = access === "people" ? await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env)) : [];
  return pageGate(c.env.SESSION_SECRET, id, await lockedGateMaterial(c.env.DB, id, gateMaterial(pin, access, entries, lead)));
}


const GATE_CHANGED = (c: Context<AppBindings>) => problem(c, 403, "expired", "This page's access changed. Reload it to keep going.");

/** A read sent early, alongside the others; awaited (and its error thrown) only where it's needed. */
type Early<T> = () => Promise<T>;

function early<T>(p: Promise<T>): Early<T> {
  const settled = p.then((v) => ({ ok: true as const, v }), (err: unknown) => ({ ok: false as const, err }));
  return async () => {
    const r = await settled;
    if (!r.ok) throw r.err;
    return r.v;
  };
}

/** The row a get, set, update or delete names, as each needs it. */
type EarlyRow = { kind: "row"; row: DbRow | null } | { kind: "stored"; stored: StoredRow | null };

type DbCaller = {
  id: string;
  viewer: Viewer;
  ownerId: number;
  body: Record<string, unknown>;
  /** The page's database (rules and counters), read alongside the page. */
  info: Early<DbInfo | null>;
  /** The row the call names, read alongside the page; null when it names none. */
  row: Early<EarlyRow> | null;
  /** The owner's plan. */
  ent: () => Promise<Entitlements>;
};

/** The row the call names, if it names a valid one; started before anything is checked. */
function earlyRow(db: D1Database, op: string, pageId: string, viewer: Viewer, body: Record<string, unknown>): Promise<EarlyRow> | null {
  const collection = body.c;
  const id = docId(body.id);
  if (!validCollection(collection) || id === null) return null;
  if (op === "get") return getRow(db, pageId, collection, id, viewer.id).then((row) => ({ kind: "row", row }));
  if (op === "set" || op === "update" || op === "delete") return storedRow(db, pageId, collection, id, viewer.id).then((stored) => ({ kind: "stored", stored }));
  return null;
}

/**
 * The checks every db call makes; the caller, or the answer to give.
 *
 * Every read the call needs goes out at once, before any of it is checked:
 * the page (KV and D1), its database, and the row the call names; the view
 * count and the people list as soon as the KV copy says the page has them.
 * Far from the D1 primary that's one round trip instead of up to five. D1
 * still decides: the checks run on its row in the same order as before, a
 * guess the KV copy got wrong is read again, and nothing read early is used
 * by a call that fails them.
 */
async function dbCaller(c: Context<AppBindings>, op: string): Promise<DbCaller | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return problem(c, 404, "not_found", "Page not found");
  if (!(await underBurstLimit(c.env.COLLECT_BURST, await network(c)))) {
    c.header("Retry-After", "60");
    return problem(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  }
  if (!usableSecret(c.env.SESSION_SECRET)) return problem(c, 503, "unavailable", "The page database isn't set up on this server.");
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const check = await verifyDbToken(c.env.SESSION_SECRET, id, body.token, Math.floor(Date.now() / 1000));
  if (!check.ok) {
    return check.reason === "expired"
      ? problem(c, 403, "expired", "This page has been open too long. Reload it to keep going.")
      : problem(c, 403, "forbidden", "Reload the page and try again.");
  }
  const env = c.env;
  const now = Date.now();
  const kvRead = early(env.PAGES_KV.get(kvKeys.page(id)).then((raw) => (raw === null ? null : parseMetadata(raw))));
  const pageRead = early(getPageRow(env.DB, id));
  const info = early(getDb(env.DB, id));
  const rowRead = earlyRow(env.DB, op, id, check.viewer, body);
  const row = rowRead === null ? null : early(rowRead);
  const countsRead = early(kvRead().then((kv) => (kv !== null && kv.reads !== null ? pageViewCounts(env.DB, [id]) : null)));
  const entriesRead = early(kvRead().then((kv) => (kv?.access === "people" ? getAccessEntries(env.DB, id, teamPlanEnabled(env)) : null)));
  // A page locked to data rooms folds its rooms into the gate (lib/room-lock.ts): read alongside the rest.
  const lockRead = early(roomLockMaterial(env.DB, id, now));
  const entRead = early(kvRead().then(async (kv) => (kv !== null && kv.ownerId !== null ? { ownerId: kv.ownerId, ent: await getEntitlements(env, kv.ownerId) } : null)));

  // As loadPage (lib/page-write.ts) has it, with the KV and D1 reads side by side.
  let page: { row: PageRow; kv: PageMetadata | null } | null;
  try {
    const kv = await kvRead();
    const found = await pageRead();
    const r = found !== null || kv === null || kv.id !== id ? found : await ensurePageRow(env.DB, kv, now);
    page = r === null || !isLive(r, now) ? null : { row: r, kv };
  } catch {
    return unavailable(c);
  }
  if (page === null) return problem(c, 410, "gone", "This page is gone.");
  const ownerId = page.row.ownerId;
  if (ownerId === null) return problem(c, 403, "sign_in_required", "Only pages published from an aired account have a database.");
  try {
    const { reads, pin, access } = page.row;
    const kvCount = page.kv?.readCount ?? 0;
    if (reads !== null) {
      const counts = await countsRead();
      if (counts !== null ? viewCountOf(counts, id, kvCount) >= reads : await viewsUsedUp(env.DB, id, reads, kvCount)) return problem(c, 410, "gone", "This page is gone.");
    }
    const entries = access === "people" ? ((await entriesRead()) ?? (await getAccessEntries(env.DB, id, teamPlanEnabled(env)))) : [];
    const lock = await lockRead();
    const material = withRoomLock(gateMaterial(pin, access, entries, leadGated(page.row)), lock);
    if ((await pageGate(env.SESSION_SECRET, id, material)) !== check.gate) return GATE_CHANGED(c);
  } catch {
    return unavailable(c);
  }
  return {
    id, viewer: check.viewer, ownerId, body, info, row,
    ent: async () => {
      const guess = await entRead().catch(() => null);
      return guess !== null && guess.ownerId === ownerId ? guess.ent : getEntitlements(env, ownerId);
    },
  };
}

/** The page's rules and the one for this collection; an answer when there's none. */
async function collectionRule(c: Context<AppBindings>, who: DbCaller): Promise<{ resolved: Resolved; collection: string } | Response> {
  const collection = who.body.c;
  if (!validCollection(collection)) {
    return problem(c, 422, "invalid", 'collection() takes a name like "tasks" or "me/checklist": a letter, then letters, digits, _ or -.');
  }
  let info: DbInfo | null;
  try {
    info = await who.info();
  } catch {
    return unavailable(c);
  }
  if (info === null || info.ownerId !== who.ownerId || Object.keys(info.rules).length === 0) {
    return problem(c, 403, "closed", "This page has no database. Its owner turns it on by setting rules.");
  }
  const resolved = ruleFor(info.rules, collection);
  if (resolved === null) return problem(c, 403, "forbidden", `This page's rules don't name "${collection}".`);
  return { resolved, collection };
}

/**
 * A row as a page sees it: who wrote it first (author) and last (editor),
 * each as a per-page id and kind, with a name only for an aired viewer who
 * chose to show it. Never an email.
 */
export function viewerRow(r: DbRow) {
  return {
    id: r.id,
    data: r.data,
    author: { id: r.author, kind: r.authorKind, ...(r.authorKind === "aired" && r.authorName ? { name: r.authorName } : {}) },
    editor: { id: r.editor.sub, kind: r.editor.kind, ...(r.editor.kind === "aired" && r.editor.name ? { name: r.editor.name } : {}) },
    created_at: new Date(r.createdAt).toISOString(),
    updated_at: new Date(r.updatedAt).toISOString(),
  };
}

function actorOf(v: Viewer): Actor {
  return { kind: "viewer", sub: v.id };
}

/** The write limits, in the order they're taken: per viewer and per page from the plan, per network on every plan. */
function writeSlots(who: DbCaller, limits: Entitlements["db"], net: string): DurableSlot[] {
  return [
    [`db:v:${who.id}:${who.viewer.id}`, { limit: limits.viewerWritesPerMinute, windowSeconds: 60 }],
    [`db:n:${who.id}:${net}`, DB_NETWORK_WRITES],
    [`db:p:${who.id}`, { limit: limits.pageWritesPerMinute, windowSeconds: 60 }],
  ];
}

function tooManyWrites(c: Context<AppBindings>): Response {
  c.header("Retry-After", "60");
  return problem(c, 429, "rate_limited", "Too many writes. Wait a minute and try again.");
}

const saveFailed = (c: Context<AppBindings>) => problem(c, 503, "unavailable", "Couldn't save right now. Try again.");

async function pushRow(c: Context<AppBindings>, pageId: string, r: Resolved, collection: string, op: "put" | "del", id: string, author: string, row: DbRow | null, version: number | null): Promise<void> {
  const audience = pushAudience(r);
  if (audience === "nobody") return;
  await pushToRoom(c.env, pageId, {
    t: "db", c: collection, op, id, ...(row !== null ? { row: viewerRow(row) } : {}), v: version ?? 0,
    audience: audience === "author" ? "author" : "all", author,
  });
}

function docId(v: unknown): string | null {
  return typeof v === "string" && DOC_ID.test(v) ? v : null;
}

const WRITE_PROBLEMS: Record<string, [Status, string]> = {
  forbidden: [403, "forbidden"], not_yours: [403, "not_yours"], wrong_id: [403, "wrong_id"], not_found: [404, "not_found"],
  exists: [409, "exists"], limit: [409, "limit"], busy: [409, "busy"], too_large: [413, "too_large"], invalid_record: [422, "invalid"], blocked: [422, "blocked"],
};

const writeProblem = (c: Context<AppBindings>, res: { code: string; error: string }) => {
  const [status, code] = WRITE_PROBLEMS[res.code] ?? [403, "forbidden"];
  return problem(c, status, code, res.error);
};

pageDb.post("/c/:id/db/:op", async (c) => {
  const op = c.req.param("op");
  if (!["list", "get", "add", "set", "update", "delete", "version"].includes(op)) return problem(c, 404, "not_found", "Unknown call.");
  const t = timerOf(c);
  const who = await dbCaller(c, op);
  if (who instanceof Response) return who;

  // What a polling tab compares: a stamp per collection it watches and may
  // read (its own rows only where it reads only its own). Collections it
  // can't read, or that no rule names, get nothing.
  if (op === "version") {
    const asked = Array.isArray(who.body.c) ? who.body.c.filter(validCollection).slice(0, 20) : [];
    try {
      const info = await who.info();
      t.lap("read");
      const rules = info !== null && info.ownerId === who.ownerId ? info.rules : {};
      const stamped = await Promise.all([...new Set(asked)].map(async (col) => {
        const r = ruleFor(rules, col);
        const scope = r === null ? "none" : readScope(r, actorOf(who.viewer));
        return scope === "all" || scope === "own" ? ([col, await collectionStamp(c.env.DB, who.id, col, scope === "own" ? who.viewer.id : null)] as const) : null;
      }));
      t.lap("stamps");
      return c.json({ stamps: Object.fromEntries(stamped.filter((s) => s !== null)) });
    } catch {
      return unavailable(c);
    }
  }

  const rule = await collectionRule(c, who);
  if (rule instanceof Response) return rule;
  const { resolved, collection } = rule;
  const actor = actorOf(who.viewer);
  t.lap("read");

  if (op === "list" || op === "get") {
    const scope = readScope(resolved, actor);
    if (scope === "none" || scope === "counts") return problem(c, 403, "forbidden", "This page's rules don't let you read here.");
    try {
      if (op === "get") {
        const id = docId(who.body.id);
        if (id === null) return problem(c, 422, "invalid", "get() takes a row id.");
        const read = who.row === null ? null : await who.row();
        const r = read?.kind === "row" ? read.row : await getRow(c.env.DB, who.id, collection, id, who.viewer.id);
        const visible = r !== null && (scope === "all" || r.author === who.viewer.id);
        return c.json({ row: visible ? viewerRow(r) : null });
      }
      const q = (typeof who.body.q === "object" && who.body.q !== null ? who.body.q : {}) as Record<string, unknown>;
      const where = Array.isArray(q.where) ? (q.where as Where[]) : [];
      if (where.length > DB_WHERE_MAX) return problem(c, 422, "invalid_query", `A query can have at most ${DB_WHERE_MAX} where() clauses.`);
      const orderBy = typeof q.orderBy === "object" && q.orderBy !== null ? (q.orderBy as { field: string; dir: "asc" | "desc" }) : null;
      const checked = checkQuery({ where: where.map((w) => ({ field: (w as Where)?.field, op: (w as Where)?.op, value: (w as Where)?.value })), orderBy });
      if (!checked.ok) return problem(c, 422, "invalid_query", checked.error);
      const limitRaw = typeof q.limit === "number" && Number.isInteger(q.limit) && q.limit > 0 ? q.limit : DB_LIST_MAX;
      const rows = await listRows(c.env.DB, who.id, collection, {
        author: scope === "own" ? who.viewer.id : null, where, orderBy, limit: Math.min(limitRaw, DB_LIST_MAX),
      });
      t.lap("rows");
      return c.json({ rows: rows.map(viewerRow) });
    } catch {
      return unavailable(c);
    }
  }

  // Writes. The slots (per viewer, network and page) come first, as they
  // always have: every answer from here on, a refusal included, counts
  // against them. A write sends them in the same batch as the write itself
  // (lib/db-store.ts); anything else takes them on their own, then answers.
  const ent = await who.ent();
  const net = await network(c);
  const slots = writeSlots(who, ent.db, net);
  const now = Date.now();
  const afterSlots = async (answer: () => Response): Promise<Response> => {
    try {
      if ((await takeDurableSlots(c.env.DB, slots, now)) !== null) return tooManyWrites(c);
    } catch {
      return saveFailed(c);
    }
    t.lap("write");
    return answer();
  };
  /** The row as it was read alongside the page (or now, if it wasn't). */
  const stored = async (id: string): Promise<StoredRow | null> => {
    const read = who.row === null ? null : await who.row();
    return read?.kind === "stored" ? read.stored : storedRow(c.env.DB, who.id, collection, id, who.viewer.id);
  };
  const author = {
    sub: who.viewer.id, kind: who.viewer.kind, name: who.viewer.kind === "aired" ? who.viewer.name : null, email: who.viewer.email,
    // Stored keyed, with its prefix (lib/db-store.ts storedNet).
    userId: who.viewer.kind === "aired" ? who.viewer.userId ?? null : null, net: storedNet(net),
  };

  if (op === "delete") {
    const id = docId(who.body.id);
    if (id === null) return afterSlots(() => problem(c, 422, "invalid", "delete() takes a row id."));
    const input = { pageId: who.id, collection, id, author: who.viewer.id, check: (existing: string) => canWrite(resolved, actor, id, existing), now };
    let storedAuthor: string | null;
    try {
      storedAuthor = (await stored(id))?.author ?? null;
    } catch {
      return afterSlots(() => unavailable(c));
    }
    if (storedAuthor === null) return afterSlots(() => c.json({ deleted: false }));
    const allowed = input.check(storedAuthor);
    if (!allowed.ok) return afterSlots(() => writeProblem(c, allowed));
    let res: Awaited<ReturnType<typeof deleteRowBatched>>;
    try {
      res = await deleteRowBatched(c.env.DB, input, storedAuthor, durableSlotStatements(c.env.DB, slots, now));
    } catch (err) {
      // A failed batch took no slots with it: take them, as a failed delete always did.
      return err instanceof BatchFailed ? afterSlots(() => unavailable(c)) : unavailable(c);
    }
    t.lap("write");
    if ("held" in res) return tooManyWrites(c);
    if (!res.ok) return writeProblem(c, res);
    if (res.deleted) {
      await pushRow(c, who.id, resolved, collection, "del", id, who.viewer.id, null, res.version);
      t.lap("push");
    }
    return c.json({ deleted: res.deleted });
  }

  const data = who.body.data;
  let id: string | null;
  if (op === "add") id = resolved.perViewer ? null : newDocId();
  else id = docId(who.body.id);
  if (id === null) {
    const error = op === "add" ? "Each viewer has one row here: use set(data) instead of add()." : `${op}() takes a row id (letters, digits and _ . : -).`;
    return afterSlots(() => problem(c, 422, "invalid", error));
  }
  const rowId = id;
  if (op === "update" && (typeof data !== "object" || data === null || Array.isArray(data))) return afterSlots(() => problem(c, 422, "invalid", "update() takes an object of fields to change."));
  const validate = (value: unknown) => {
    const v = validateDocument(value, { maxBytes: ent.db.rowBytes, maxDepth: DB_ROW_MAX_DEPTH, fromViewer: true });
    if (!v.ok && v.code === "blocked") log("warn", "db_blocked", { pageId: who.id, ownerId: who.ownerId });
    return v.ok ? v : { ok: false as const, code: v.code, error: v.error };
  };
  const input: WriteInput = {
    pageId: who.id, ownerId: who.ownerId, collection, id: rowId, author,
    mode: op === "add" ? "create" : op === "set" ? "replace" : "merge",
    prepare: (existing) => validate(op === "update" ? { ...(existing as Record<string, unknown> ?? {}), ...(data as Record<string, unknown>) } : data),
    check: (existingAuthor) => canWrite(resolved, actor, rowId, existingAuthor),
    limits: { rows: ent.db.rows, storedBytes: ent.db.storedBytes, perAuthor: ent.db.rowsPerViewer, perNetwork: ent.db.rowsPerNetwork },
    private: resolved.rule.private,
    now,
  };
  // add() names a fresh random id: there's no row to read.
  let current: StoredRow | null;
  try {
    current = op === "add" ? null : await stored(rowId);
  } catch (err) {
    console.error("db write failed", { id: who.id, err: String(err) });
    return afterSlots(() => saveFailed(c));
  }
  const decided = decideWrite(input, current);
  if (!decided.ok) return afterSlots(() => writeProblem(c, decided));
  let res: Awaited<ReturnType<typeof writeRowBatched>>;
  try {
    res = await writeRowBatched(c.env.DB, input, current, decided.doc, durableSlotStatements(c.env.DB, slots, now));
  } catch (err) {
    console.error("db write failed", { id: who.id, err: String(err) });
    // A failed batch took no slots with it: take them, as a failed write always did.
    return err instanceof BatchFailed ? afterSlots(() => saveFailed(c)) : saveFailed(c);
  }
  t.lap("write");
  if ("held" in res) return tooManyWrites(c);
  if (!res.ok) {
    if (res.code === "limit") log("info", "db_limit", { pageId: who.id, ownerId: who.ownerId, plan: ent.plan });
    return writeProblem(c, res);
  }
  await pushRow(c, who.id, resolved, collection, "put", res.row.id, res.row.author, res.row, res.version);
  t.lap("push");
  // A writer who may not read the row (write viewer, read owner/self/none)
  // gets its id back, never its contents: update() merges the stored fields in.
  const scope = readScope(resolved, actor);
  const mayRead = scope === "all" || (scope === "own" && res.row.author === who.viewer.id);
  return c.json({ row: mayRead ? viewerRow(res.row) : { ...viewerRow(res.row), data: null }, created: res.created });
});

// A named dataset (lib/page-data-write.ts), for aired.data.get(name).
// Like /c/:id/data: the viewer token, the page and its gate; any viewer
// may read a page's datasets. "since" answers "unchanged" cheaply.
pageDb.post("/c/:id/dataset", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return problem(c, 404, "not_found", "Page not found");
  if (!(await underBurstLimit(c.env.COLLECT_BURST, await network(c)))) {
    c.header("Retry-After", "60");
    return problem(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  }
  if (!usableSecret(c.env.SESSION_SECRET)) return problem(c, 503, "unavailable", "Datasets aren't set up on this server.");
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const check = await verifyViewerToken(c.env.SESSION_SECRET, id, body.token, Math.floor(Date.now() / 1000));
  if (!check.ok) return problem(c, 403, check.reason === "expired" ? "expired" : "forbidden", "Reload the page and try again.");
  const name = body.name;
  if (typeof name !== "string" || !DATASET_NAME.test(name)) return problem(c, 422, "invalid", "get(name) takes a dataset name: letters, digits and _ . -");
  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const live = raw === null ? null : parseMetadata(raw);
  if (live === null || live.ownerId === null || (live.expiresAt !== null && Date.parse(live.expiresAt) <= Date.now())) return problem(c, 410, "gone", "This page is gone.");
  try {
    if (await viewsUsedUp(c.env.DB, id, live.reads, live.readCount)) return problem(c, 410, "gone", "This page is gone.");
    if ((await currentGate(c, id, live.pin, live.access, leadGated(live))) !== check.gate) return GATE_CHANGED(c);
    // A per-viewer source (lib/viewer-sources.ts) has no page dataset: the runtime asks /c/:id/vsource for this viewer's own state.
    const perViewer = await c.env.DB.prepare("SELECT 1 AS y FROM page_sources WHERE page_id = ? AND name = ? AND kind = 'mcp' AND json_extract(config, '$.per_viewer') = 1").bind(id, name).first<{ y: number }>();
    if (perViewer !== null) return c.json({ version: 0, value: null, meta: null, updated_at: null, per_viewer: true });
    const since = typeof body.since === "number" ? body.since : -1;
    if (since >= 0 && (await datasetVersion(c.env.DB, id, name)) === since) return c.json({ version: since, changed: false });
    const ds = await readPageDataset(c.env.DB, id, name);
    if (ds === null) return c.json({ version: 0, value: null, meta: null, updated_at: null });
    return c.json({ version: ds.version, value: ds.value, meta: ds.meta, updated_at: new Date(ds.updatedAt).toISOString() });
  } catch {
    return unavailable(c);
  }
});

// The live channel (lib/live-channel.ts): a WebSocket to the page's room
// (lib/page-room.ts). Checked here, in full, before the room sees it: the
// per-network guard (LIVE_BURST), the token (a db token names the viewer;
// a watch token only gets reload and data signals), the page from D1 (live,
// view count, gate), and the plan's cap on open tabs. The room then closes
// the socket when the token or the page expires (an alarm), and page-write
// tells it to on access, view-limit and expiry changes. Cookies are never
// read: the owner's session can't ride into the page's socket.
pageDb.get("/c/:id/ws", async (c) => {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return problem(c, 404, "not_found", "Page not found");
  if ((c.req.header("Upgrade") ?? "").toLowerCase() !== "websocket") return problem(c, 400, "invalid", "This is a WebSocket endpoint.");
  if (!(await underBurstLimit(c.env.LIVE_BURST, await network(c)))) return problem(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  if (!usableSecret(c.env.SESSION_SECRET)) return problem(c, 503, "unavailable", "Live updates aren't set up on this server.");
  // The token comes as the second subprotocol (lib/live-channel.ts), never in the URL.
  const protocols = (c.req.header("Sec-WebSocket-Protocol") ?? "").split(",").map((p) => p.trim());
  if (!protocols.includes(WS_PROTOCOL)) return problem(c, 400, "invalid", `Ask for the ${WS_PROTOCOL} subprotocol.`);
  const token = protocols.find((p) => p.startsWith("d1.") || p.startsWith("w1.")) ?? "";
  const nowSec = Math.floor(Date.now() / 1000);
  let gate: string;
  let exp: number;
  let viewer: Viewer | null = null;
  if (token.startsWith("d1.")) {
    const check = await verifyDbToken(c.env.SESSION_SECRET, id, token, nowSec);
    if (!check.ok) return problem(c, 403, "forbidden", "Reload the page.");
    ({ gate, exp, viewer } = check);
  } else {
    const check = await verifyWatchToken(c.env.SESSION_SECRET, id, token, nowSec);
    if (!check.ok) return problem(c, 403, "forbidden", "Reload the page.");
    ({ gate, exp } = check);
  }
  // The page as D1 has it now, never the KV copy the edge may hold for a
  // minute: a PIN, list or view-limit change takes effect at once.
  let page: Awaited<ReturnType<typeof loadPage>>;
  try {
    page = await loadPage(c.env, id);
    if (page === null) return problem(c, 410, "gone", "This page is gone.");
    if (await viewsUsedUp(c.env.DB, id, page.row.reads, page.kv?.readCount ?? 0)) return problem(c, 410, "gone", "This page is gone.");
    if ((await currentGate(c, id, page.row.pin, page.row.access, leadGated(page.row))) !== gate) return GATE_CHANGED(c);
  } catch {
    return unavailable(c);
  }
  const max = page.row.ownerId === null ? ANONYMOUS_CONNECTIONS : (await getEntitlements(c.env, page.row.ownerId)).db.connections;
  // The room closes the socket when the token or the page runs out.
  const closeAt = Math.min(exp * 1000, page.row.expiresAt ?? Number.POSITIVE_INFINITY);
  return connectRoom(
    c.env, id,
    viewer === null ? { sub: null, kind: null, name: null } : { sub: viewer.id, kind: viewer.kind, name: viewer.kind === "aired" ? viewer.name : null },
    { max, closeAt, net: await network(c) },
  );
});

// --- "Save as you" ----------------------------------------------------------
//
// aired.viewer.requireSignIn() sends the viewer here, a real aired.sh page
// the published page can't script or frame. Signed in, they see what the
// page and its other viewers will see (their name) and what the owner will
// (their email), and agree with a button: a POST from aired.sh itself
// (Origin checked, with a nonce tied to page, account and a 10-minute
// window). Then the cookie aired_me_<id> (lib/viewer-identity.ts) makes
// them the aired kind on that page only. "Stop" takes it away.

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function consentHeaders(): Headers {
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
    "X-Robots-Tag": "noindex",
  });
}

function consentPage(o: { id: string; title: string; name: string; email: string | null; nonce: string; on: boolean }): string {
  const t = escapeHtml(o.title);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Save as you · aired</title>
<style>body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#0a0a0b;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{max-width:420px;padding:28px}h1{font-size:19px;margin:0 0 10px}p{color:#aaa;margin:0 0 14px}b{color:#eee}
button,a.btn{font:inherit;padding:10px 16px;border-radius:8px;border:0;cursor:pointer;margin-right:8px;text-decoration:none;display:inline-block}
.go{background:#fff;color:#0a0a0b}.no{background:#222;color:#eee}</style></head><body><main>
<h1>${o.on ? "You're saving as yourself" : "Save as you"} on “${t}”?</h1>
<p>This page will know you as <b>${escapeHtml(o.name)}</b>${o.email ? ` (<b>${escapeHtml(o.email)}</b>)` : ""}. People using it see your name next to what you save. The page's code, written by its owner, sees your email too and could show it or send it elsewhere.</p>
<p>This is for this page only. Other pages still see you as an anonymous visitor.</p>
<form method="post"><input type="hidden" name="nonce" value="${escapeHtml(o.nonce)}">
${o.on ? `<input type="hidden" name="action" value="stop"><button class="no" type="submit">Stop saving as me</button><a class="btn go" href="/p/${escapeHtml(o.id)}">Back to the page</a>`
    : `<input type="hidden" name="action" value="allow"><button class="go" type="submit">Save as me</button><a class="btn no" href="/p/${escapeHtml(o.id)}">Not now</a>`}
</form></main></body></html>`;
}

/** The page, if a viewer may see its title here: live, owned, and (for a PIN page) unlocked in this browser. */
async function consentTarget(c: Context<AppBindings>, id: string): Promise<{ title: string } | Response> {
  if (!PAGE_ID.test(id)) return c.text("Not found", 404);
  const raw = await c.env.PAGES_KV.get(`page:${id}`);
  const meta = raw === null ? null : parseMetadata(raw);
  if (meta === null || meta.ownerId === null || (meta.expiresAt !== null && Date.parse(meta.expiresAt) <= Date.now())) return c.text("Not found", 404);
  // People pages already know who you are; a locked PIN page shows nothing until it's unlocked.
  if (meta.access === "people") return c.redirect(`/p/${id}`, 303);
  if (meta.pin !== null && !(await verifyPinCookie(c.env.SESSION_SECRET, id, getCookie(c, `pin_${id}`), Math.floor(Date.now() / 1000)))) {
    // With pages on their own origin the PIN was entered there, out of reach of aired.sh: ask without naming the page.
    if (pagesOriginConfig(c.env) !== null) return { title: "this page" };
    return c.redirect(`/p/${id}`, 303);
  }
  return { title: meta.title ?? "this page" };
}

pageDb.get("/p/:id/as-me", async (c) => {
  const id = c.req.param("id") ?? "";
  const target = await consentTarget(c, id);
  if (target instanceof Response) return target;
  const user = c.get("user");
  if (user === null || user === undefined) return c.redirect(`/auth/login?return=${encodeURIComponent(`/p/${id}/as-me`)}`, 302);
  if (!usableSecret(c.env.SESSION_SECRET)) return c.text("Not available on this server", 503);
  const nowSec = Math.floor(Date.now() / 1000);
  const on = await verifyConsentCookie(c.env.SESSION_SECRET, id, user.id, getCookie(c, consentCookieName(id)), nowSec);
  const html = consentPage({ id, title: target.title, name: cleanName(user.name) ?? user.login, email: user.email, nonce: await consentNonce(c.env.SESSION_SECRET, id, user.id, nowSec), on });
  return new Response(html, { status: 200, headers: consentHeaders() });
});

pageDb.post("/p/:id/as-me", async (c) => {
  const id = c.req.param("id") ?? "";
  // Only aired.sh's own form: a page (opaque origin) sends Origin: null.
  if (c.req.header("Origin") !== siteOrigin(c.env)) return c.text("Forbidden", 403);
  const target = await consentTarget(c, id);
  if (target instanceof Response) return target;
  const user = c.get("user");
  if (user === null || user === undefined) return c.text("Sign in first", 401);
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.text("Bad request", 400);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (!(await verifyConsentNonce(c.env.SESSION_SECRET, id, user.id, form.get("nonce"), nowSec))) return c.text("This form expired. Go back and try again.", 403);
  const headers = new Headers({ Location: `/p/${id}`, "Cache-Control": "no-store" });
  // Pages on their own origin: the cookie belongs there, so hand the choice over (one use, two minutes).
  const pages = pagesOriginConfig(c.env);
  if (pages !== null) {
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const grant = await consentGrant(c.env.SESSION_SECRET, id, user.id, form.get("action") === "stop" ? "stop" : "allow", nowSec + 120, nonce);
    headers.set("Location", `${pages.origin}/p/${encodeURIComponent(id)}/as-me/accept?g=${encodeURIComponent(grant)}`);
    headers.set("Referrer-Policy", "no-referrer");
  }
  if (form.get("action") === "stop") {
    headers.append("Set-Cookie", `${consentCookieName(id)}=; Path=/p/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  } else {
    const exp = nowSec + SIGN_IN_CONSENT_SECONDS;
    headers.append("Set-Cookie", `${consentCookieName(id)}=${await consentCookieValue(c.env.SESSION_SECRET, id, user.id, exp)}; Path=/p/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=${SIGN_IN_CONSENT_SECONDS}`);
  }
  return new Response(null, { status: 303, headers });
});

// GET /p/:id/as-me/accept — on the pages origin, the "save as you" choice
// aired.sh signed (POST /p/:id/as-me above): sets or clears the cookie here.
pageDb.get("/p/:id/as-me/accept", async (c) => {
  const id = c.req.param("id") ?? "";
  if (pagesOriginConfig(c.env) === null || !PAGE_ID.test(id) || !usableSecret(c.env.SESSION_SECRET)) return c.text("Not found", 404);
  const nowSec = Math.floor(Date.now() / 1000);
  const g = await verifyConsentGrant(c.env.SESSION_SECRET, id, c.req.query("g"), nowSec);
  if (g === null) return c.text("This link expired. Go back to the page and choose again.", 403);
  // One use: a copied link does nothing.
  const fresh = await takeDurableSlot(c.env.DB, `asme:${g.nonce}`, { limit: 1, windowSeconds: 300 }, Date.now()).catch(() => false);
  if (!fresh) return c.text("This link was already used. Go back to the page.", 403);
  const headers = new Headers({ Location: `/p/${encodeURIComponent(id)}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (g.action === "stop") {
    headers.append("Set-Cookie", `${consentCookieName(id)}=; Path=/p/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  } else {
    const exp = nowSec + SIGN_IN_CONSENT_SECONDS;
    headers.append("Set-Cookie", `${consentCookieName(id)}=${await consentCookieValue(c.env.SESSION_SECRET, id, g.userId, exp)}; Path=/p/${id}; HttpOnly; Secure; SameSite=Lax; Max-Age=${SIGN_IN_CONSENT_SECONDS}`);
  }
  return new Response(null, { status: 303, headers });
});

export { pageDb };
