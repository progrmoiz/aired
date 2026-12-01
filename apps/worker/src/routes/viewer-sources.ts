import { lockedGateMaterial } from "../lib/room-lock.ts";
import { pageBase } from "../lib/pages-origin.ts";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { AppBindings } from "../types.js";
import { pageGate, usableSecret } from "../lib/collect-token.ts";
import { gateMaterial, leadGated, onList } from "../lib/access-list.ts";
import { getAccessEntries } from "../lib/access-store.ts";
import { teamPlanEnabled } from "../lib/entitlements.ts";
import { accessCookieName, verifyAccessCookie } from "../lib/access-code.ts";
import { verifyDbToken, cleanName, type Viewer } from "../lib/viewer-identity.ts";
import { loadPage, type LoadedPage } from "../lib/page-write.ts";
import { networkKey } from "../lib/visitor-key.js";
import { underBurstLimit } from "../lib/burst-limit.js";
import { viewsUsedUp } from "../lib/view-counts.ts";
import { siteOrigin } from "../lib/origin.ts";
import { log } from "../lib/log.ts";
import { getEntitlements } from "../lib/entitlements.js";
import { takeDurableSlot } from "../lib/durable-limit.ts";
import { listSources, getSource, type SourceRow } from "../lib/source-store.ts";
import { sourceHost } from "../lib/source-kinds.ts";
import { sourceLimits, MCP_META_MAX_BYTES, MCP_OAUTH_FLOW_SECONDS } from "../lib/source-limits.ts";
import { redact, sourcesKeySet } from "../lib/source-secrets.ts";
import { checkSourceUrl, dohResolver, plainText, safeFetch, SourceFetchError } from "../lib/source-net.ts";
import { MCP_PROTOCOL_VERSION } from "../lib/source-mcp.ts";
import { authorizeUrl, discoverOAuth, exchangeCode, loadPsl, pkceChallenge, randomToken, registerClient, sameSite, sha256Hex, siteOf } from "../lib/source-oauth.ts";
import {
  clientRedirect,
  completeConnection,
  failFlow,
  getViewerConnection,
  newConnectionId,
  putViewerFlow,
  registerSharedClient,
  sealConnection,
  sealFlow,
  sharedClient,
  type ConnectionRow,
  type Flow,
} from "../lib/source-connections.ts";
import { ownHosts } from "../lib/source-runner.ts";
import {
  connectedViewers,
  getViewerSource,
  isKnownMcpHost,
  isPerViewer,
  openViewerError,
  openViewerRows,
  isStale,
  linkConnection,
  removeViewer,
  revokeConnection,
  rowsMode,
  runViewerSource,
  sourceConsent,
  startViewerSource,
  touchViewerSource,
  viewerIdFor,
  viewerPrincipal,
  type ViewerRunResult,
  type ViewerSourceRow,
} from "../lib/viewer-sources.ts";

/**
 * Per-viewer data sources, the viewer's side (lib/viewer-sources.ts):
 *
 * From the page's code (lib/collect-runtime.ts), with the page's db token,
 * which names the viewer and the page's gate:
 *   POST /c/:id/vsource              { token, name, refresh? } → this viewer's state: connected or
 *                                    not, the link to connect, and (rows mode "page" only) their rows.
 *                                    Runs the tool for them when their rows are older than the cache.
 *   POST /c/:id/vsource/disconnect   { token, name }: their token (revoked at the server) and rows go
 *
 * aired's own pages, which the page's code can't script or read, for the
 * viewer only: the gate's HttpOnly cookie says who they are.
 *   GET  /p/:id/source/:name         what the owner asks, Connect; once connected, their rows,
 *                                    Refresh and Disconnect
 *   POST /p/:id/source/:name         action connect | refresh | disconnect (Origin checked, nonce
 *                                    tied to page, source, viewer and a 10-minute window). Connect
 *                                    starts the server's sign-in: state and PKCE as in owner mode,
 *                                    plus a one-use cookie the callback must find in the same browser.
 *
 * Only pages shared with named people (access "people"): a viewer is an
 * email confirmed with a code, the same person in every browser, and needs
 * no aired account. A db token for any other kind of viewer is refused.
 */
const viewerSources = new Hono<AppBindings>();

const PAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const BODY_MAX = 4096;
/** A started sign-in's browser cookie: the callback finds it only in the browser that started it. */
export const flowCookieName = (connectionId: string) => `aired_vf_${connectionId}`;
/** A viewer's sign-in state starts with this (routes/source-connect.ts forwards it to the pages origin). */
export const VIEWER_STATE_PREFIX = "vw_";
const FLOW_COOKIE_PATH = "/connect/mcp";
/** Sign-ins one viewer may start in an hour, every page together. */
const STARTS_PER_HOUR = { limit: 10, windowSeconds: 3600 } as const;
/** Rows the trusted page shows. */
const VIEW_ROWS = 200;
const VIEW_COLUMNS = 20;

type C = Context<AppBindings>;
type Status = 400 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 503;
const problem = (c: C, status: Status, code: string, error: string): Response => c.json({ error, code }, status);

viewerSources.use("/c/:id/vsource", cors);
viewerSources.use("/c/:id/vsource/*", cors);

async function cors(c: C, next: () => Promise<void>): Promise<void> {
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
  c.res.headers.delete("Access-Control-Allow-Credentials");
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("X-Robots-Tag", "noindex");
}

async function network(c: C): Promise<string> {
  return networkKey(c.env.SESSION_SECRET, c.req.header("CF-Connecting-IP") ?? "unknown");
}

async function readBody(c: C): Promise<Record<string, unknown> | Response> {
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

/** The page's per-viewer source by name, its owner's own. */
async function perViewerSource(db: D1Database, page: LoadedPage, name: unknown): Promise<SourceRow | null> {
  if (typeof name !== "string" || !NAME.test(name)) return null;
  const s = (await listSources(db, page.row.id)).find((x) => x.name === name);
  return s !== undefined && isPerViewer(s) && s.ownerId === page.row.ownerId ? s : null;
}

const hostOf = (s: SourceRow) => sourceHost(s.kind, s.config);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

// --- From the page's code ------------------------------------------------------

type TokenViewer = { page: LoadedPage; viewer: Viewer & { email: string }; body: Record<string, unknown> };

/**
 * The db token's viewer on this page, checked as aired.db checks it: signed,
 * this page, unexpired, the page live with views left and the same gate.
 * Then: a page shared with named people, an email viewer, still on the list.
 */
async function tokenViewer(c: C): Promise<TokenViewer | Response> {
  const id = c.req.param("id") ?? "";
  if (!PAGE_ID.test(id)) return problem(c, 404, "not_found", "Page not found");
  if (!(await underBurstLimit(c.env.COLLECT_BURST, await network(c)))) {
    c.header("Retry-After", "60");
    return problem(c, 429, "rate_limited", "Too many requests. Wait a minute and try again.");
  }
  if (!usableSecret(c.env.SESSION_SECRET)) return problem(c, 503, "unavailable", "This isn't set up on this server.");
  const body = await readBody(c);
  if (body instanceof Response) return body;
  const check = await verifyDbToken(c.env.SESSION_SECRET, id, body.token, Math.floor(Date.now() / 1000));
  if (!check.ok) return problem(c, 403, check.reason === "expired" ? "expired" : "forbidden", "Reload the page and try again.");
  let page: LoadedPage | null;
  let entries: string[] = [];
  try {
    page = await loadPage(c.env, id);
    if (page === null || page.row.ownerId === null) return problem(c, 410, "gone", "This page is gone.");
    if (await viewsUsedUp(c.env.DB, id, page.row.reads, page.kv?.readCount ?? 0)) return problem(c, 410, "gone", "This page is gone.");
    if (page.row.access === "people") entries = await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env));
    if ((await pageGate(c.env.SESSION_SECRET, id, await lockedGateMaterial(c.env.DB, id, gateMaterial(page.row.pin, page.row.access, entries, leadGated(page.row))))) !== check.gate) return problem(c, 403, "expired", "This page's access changed. Reload it to keep going.");
  } catch {
    return problem(c, 503, "unavailable", "Couldn't reach storage. Try again.");
  }
  if (page.row.access !== "people") return problem(c, 403, "named_people_only", "Only pages shared with named people let each viewer connect their own account.");
  const v = check.viewer;
  if (v.kind !== "email" || v.email === null || !onList(v.email, entries)) return problem(c, 403, "named_people_only", "Only the people this page is shared with can connect their own account.");
  // The id must be the one this email gets on this page: a token can't name one person and act as another.
  if ((await viewerIdFor(c.env, id, v.email)) !== v.id) return problem(c, 403, "forbidden", "Reload the page and try again.");
  return { page, viewer: { ...v, email: v.email }, body };
}

/** What the page's code gets: rows only in rows mode "page"; never anyone else's, never the owner's view. */
function stateView(origin: string, page: LoadedPage, s: SourceRow, row: ViewerSourceRow | null, run: ViewerRunResult | null, opened: { rows: unknown[]; meta: Record<string, unknown> | null } | null, lastError: string | null) {
  const mode = rowsMode(s.config);
  const connected = row !== null && row.connectionId !== null && row.status !== "reconnect";
  const out: Record<string, unknown> = {
    name: s.name,
    per_viewer: true,
    app: hostOf(s),
    tool: s.config.tool,
    rows_mode: mode,
    connected,
    // Private: whether a run worked is itself a fact about the viewer's data, so the page's code only learns connected or not.
    status: mode === "private" ? (connected ? "connected" : "not_connected") : row === null || row.connectionId === null ? "not_connected" : row.status,
    updated_at: mode === "private" ? null : iso(row?.lastOkAt ?? null),
    version: mode === "private" ? 0 : (row?.version ?? 0),
    connect_url: `${origin}/p/${encodeURIComponent(page.row.id)}/source/${encodeURIComponent(s.name)}`,
  };
  if (mode === "page") {
    out.rows = connected && opened !== null ? opened.rows : null;
    out.meta = connected && opened !== null ? opened.meta : null;
    out.error = row !== null && (row.status === "error" || row.status === "reconnect") ? lastError : null;
  } else {
    // Private: the page's code learns only whether this viewer is connected. aired's own page shows the rows.
    out.rows = null;
    out.meta = null;
    out.error = null;
  }
  if (run !== null && run.status === "skipped" && run.reason !== "not_connected") out.refresh = { status: "skipped", reason: run.reason };
  return out;
}

viewerSources.post("/c/:id/vsource", async (c) => {
  const who = await tokenViewer(c);
  if (who instanceof Response) return who;
  let s: SourceRow | null;
  try {
    s = await perViewerSource(c.env.DB, who.page, who.body.name);
  } catch {
    return problem(c, 503, "unavailable", "Couldn't reach storage. Try again.");
  }
  if (s === null) return problem(c, 404, "not_found", "This page has no per-viewer source by that name.");
  const now = Date.now();
  let row = await getViewerSource(c.env.DB, who.page.row.id, s.id, who.viewer.id);
  let run: ViewerRunResult | null = null;
  if (row !== null) {
    await touchViewerSource(c.env.DB, who.page.row.id, s.id, who.viewer.id, now).catch(() => {});
    const refresh = who.body.refresh === true;
    if (row.connectionId !== null && row.status !== "reconnect" && (refresh || isStale(row, s, now))) {
      run = await runViewerSource(c.env, s, who.viewer.id, refresh ? "manual" : "open").catch((): ViewerRunResult => ({ status: "error", code: "failed", error: "The run failed.", durationMs: 0 }));
      row = await getViewerSource(c.env.DB, who.page.row.id, s.id, who.viewer.id);
    }
  }
  // Rows are opened only for this viewer, and only when the page's code may have them.
  const pageMode = row !== null && rowsMode(s.config) === "page";
  const opened = pageMode && row !== null ? await openViewerRows(c.env, row) : null;
  const lastError = pageMode && row !== null ? await openViewerError(c.env, row) : null;
  return c.json(stateView(siteOrigin(c.env), who.page, s, row, run, opened, lastError));
});

viewerSources.post("/c/:id/vsource/disconnect", async (c) => {
  const who = await tokenViewer(c);
  if (who instanceof Response) return who;
  const s = await perViewerSource(c.env.DB, who.page, who.body.name).catch(() => null);
  if (s === null) return problem(c, 404, "not_found", "This page has no per-viewer source by that name.");
  const removed = await removeViewer(c.env, who.page.row.id, s.id, who.viewer.id).catch(() => false);
  return c.json({ name: s.name, disconnected: removed });
});

// --- aired's own page for the viewer -----------------------------------------------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function htmlHeaders(): Headers {
  return new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
    // Opened from the page's code (aired.sources.connect): no handle back to this tab, so that code can't later send it somewhere else.
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
}

function shell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · aired</title>
<style>body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#0a0a0b;color:#eee;margin:0;display:flex;justify-content:center}
main{max-width:760px;width:100%;padding:32px 24px}h1{font-size:20px;margin:0 0 12px}p{color:#aaa;margin:0 0 14px}b{color:#eee}a{color:#fff}
.lead{font-size:17px;color:#eee}.warn{border:1px solid #6b4a1a;background:#1f160a;color:#f0c987;padding:10px 12px;border-radius:8px}
.row{display:flex;gap:8px;flex-wrap:wrap;margin:18px 0}button,a.btn{font:inherit;padding:9px 15px;border-radius:8px;border:0;cursor:pointer;text-decoration:none;display:inline-block}
.go{background:#fff;color:#0a0a0b}.no{background:#222;color:#eee}.meta{font-size:13px;color:#888}
table{border-collapse:collapse;width:100%;font-size:13px;margin-top:8px;display:block;overflow:auto}th,td{border-bottom:1px solid #222;padding:6px 8px;text-align:left;vertical-align:top;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis}th{color:#aaa;font-weight:500}</style></head><body><main>${body}</main></body></html>`;
}

function htmlPage(status: 200 | 400 | 403 | 404 | 409 | 410 | 429 | 502 | 503, title: string, body: string, extra?: Headers): Response {
  const h = htmlHeaders();
  extra?.forEach((v, k) => h.append(k, v));
  return new Response(shell(title, body), { status, headers: h });
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function formMac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(`aired-vsource-form:${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg))).subarray(0, 18));
}

/** A form nonce for this page, source and viewer, good for this 10-minute window and the one before. */
export async function formNonce(secret: string, pageId: string, sourceId: string, viewerId: string, nowSec: number): Promise<string> {
  const win = Math.floor(nowSec / 600);
  return `${win}.${await formMac(secret, `${pageId}\n${sourceId}\n${viewerId}\n${win}`)}`;
}

async function checkNonce(secret: string, pageId: string, sourceId: string, viewerId: string, nonce: unknown, nowSec: number): Promise<boolean> {
  if (typeof nonce !== "string") return false;
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{24})$/.exec(nonce);
  if (m === null) return false;
  const win = Number(m[1]);
  const cur = Math.floor(nowSec / 600);
  if (win !== cur && win !== cur - 1) return false;
  const want = await formMac(secret, `${pageId}\n${sourceId}\n${viewerId}\n${win}`);
  const a = enc.encode(m[2]!);
  const b = enc.encode(want);
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

type CookieViewer = { kind: "viewer"; page: LoadedPage; email: string; viewerId: string } | { kind: "owner"; page: LoadedPage };

/**
 * Who is on aired's own page: the signed-in owner, or the person the gate's
 * HttpOnly cookie names, still on the list. Anyone else goes to the page's
 * gate. Never the db token: page code holds that, and could hand it to
 * someone else's browser.
 */
async function cookieViewer(c: C, id: string): Promise<CookieViewer | Response> {
  if (!PAGE_ID.test(id) || !usableSecret(c.env.SESSION_SECRET)) return htmlPage(404, "Not found", "<h1>Not found</h1>");
  let page: LoadedPage | null;
  try {
    page = await loadPage(c.env, id);
  } catch {
    return htmlPage(503, "Try again", "<h1>This page can't be opened right now</h1><p>Try again in a minute.</p>");
  }
  if (page === null || page.row.ownerId === null) return htmlPage(404, "Not found", "<h1>Not found</h1>");
  // A page past its view limit is gone for its viewers here too.
  if (await viewsUsedUp(c.env.DB, id, page.row.reads, page.kv?.readCount ?? 0).catch(() => true)) return htmlPage(410, "Gone", "<h1>This page is gone</h1>");
  if (page.row.access !== "people") return htmlPage(404, "Not found", "<h1>Not found</h1><p>Only pages shared with named people let each person connect their own account.</p>");
  const user = c.get("user");
  if (user !== null && user !== undefined && user.id === page.row.ownerId) return { kind: "owner", page };
  const email = await verifyAccessCookie(c.env.SESSION_SECRET, id, getCookie(c, accessCookieName(id)), Math.floor(Date.now() / 1000));
  if (email === null) return c.redirect(`/p/${encodeURIComponent(id)}`, 303);
  const entries = await getAccessEntries(c.env.DB, id, teamPlanEnabled(c.env)).catch(() => null);
  if (entries === null) return htmlPage(503, "Try again", "<h1>This page can't be opened right now</h1><p>Try again in a minute.</p>");
  if (!onList(email, entries)) return c.redirect(`/p/${encodeURIComponent(id)}`, 303);
  return { kind: "viewer", page, email, viewerId: await viewerIdFor(c.env, id, email) };
}

async function ownerName(db: D1Database, ownerId: number): Promise<string> {
  const r = await db.prepare("SELECT name, login FROM users WHERE id = ?").bind(ownerId).first<{ name: string | null; login: string }>().catch(() => null);
  return cleanName(r?.name) ?? (r?.login ? plainText(r.login).slice(0, 80) : "The page's owner");
}

function pageTitle(page: LoadedPage): string {
  return plainText(page.row.title ?? page.kv?.title ?? "this page").slice(0, 120) || "this page";
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

function rowsTable(rows: unknown[]): string {
  const list = rows.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && !Array.isArray(r)).slice(0, VIEW_ROWS);
  if (list.length === 0) return "<p>No rows.</p>";
  const cols: string[] = [];
  for (const r of list) for (const k of Object.keys(r)) if (!cols.includes(k) && cols.length < VIEW_COLUMNS) cols.push(k);
  const head = cols.map((k) => `<th>${esc(plainText(k).slice(0, 64))}</th>`).join("");
  const body = list.map((r) => `<tr>${cols.map((k) => `<td title="${esc(cellText(r[k]))}">${esc(cellText(r[k]))}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${rows.length > VIEW_ROWS ? `<p class="meta">Showing ${VIEW_ROWS} of ${rows.length} rows.</p>` : ""}`;
}

/** The server's registrable domain (lib/source-oauth.ts siteOf): who receives the viewer's access. */
async function serverDomain(s: SourceRow): Promise<string> {
  const host = hostOf(s);
  try {
    return siteOf(host, await loadPsl());
  } catch {
    return host;
  }
}

/**
 * The words a viewer agrees to: who asks, who receives access to their
 * account (the server's domain, which the owner chose and aired can't
 * vouch for), what aired calls, and who aired shows the rows to.
 */
function consentText(owner: string, s: SourceRow, domain: string): string {
  const host = hostOf(s);
  const app = esc(host);
  const ask = `<p class="lead"><b>${esc(owner)}</b> asks to show your <b>${app}</b> data on this page.</p>`;
  const access = `<p class="lead"><b>${esc(domain)}</b> receives access to your <b>${app}</b> account each time this page refreshes. aired can't control what ${esc(domain)} does with it.</p>`;
  const trust = isKnownMcpHost(host)
    ? `<p class="meta">${app} is the provider's own MCP server, as far as aired knows.</p>`
    : `<p class="warn"><b>Unverified app.</b> aired doesn't know who runs <b>${app}</b>. ${esc(owner)} chose it, and whoever runs ${esc(domain)} gets access to your account there, and sees your data. Connect only if you know and trust who runs ${esc(domain)}.</p>`;
  const args = JSON.stringify(s.config.arguments ?? {}, null, 2);
  const details = `<p class="meta">Access asked for: ${typeof s.config.scope === "string" ? `<code>${esc(s.config.scope)}</code>` : "only the read scopes the server offers"}${s.transform ? " · The rows are reshaped before they're shown" : ""}. Arguments sent with every call:</p><pre style="max-height:220px;overflow:auto;background:#141416;border:1px solid #222;border-radius:8px;padding:10px;font-size:12px;color:#ddd;white-space:pre-wrap;word-break:break-all">${esc(args)}</pre>`;
  const what = `<p>aired will call <b>${esc(String(s.config.tool))}</b> on <b>${app}</b> with your account when you open this page or refresh it. It only calls a tool that ${app} itself marks read-only, with settings ${esc(owner)} chose and can't change without asking you again.</p>${details}`;
  const airedSide = `<p>aired itself never shows your rows to ${esc(owner)} or to anyone else on the list${rowsMode(s.config) === "page" ? "" : ", and doesn't hand them to the page's own code: only this aired page shows them, to you"}. Disconnect any time and aired deletes your sign-in.</p>`;
  const pageCode = rowsMode(s.config) === "page"
    ? `<p class="warn">This page's own code, which ${esc(owner)} wrote, gets your rows to draw them in your browser. Like any web page's code, it could send what it shows you elsewhere. Connect only if you trust ${esc(owner)} with this data.</p>`
    : "";
  return `${ask}${access}${trust}${what}${airedSide}${pageCode}`;
}

viewerSources.get("/p/:id/source/:name", async (c) => {
  const id = c.req.param("id") ?? "";
  const who = await cookieViewer(c, id);
  if (who instanceof Response) return who;
  const s = await perViewerSource(c.env.DB, who.page, c.req.param("name")).catch(() => null);
  if (s === null) return htmlPage(404, "Not found", "<h1>Not found</h1><p>This page has no source by that name that each person connects to.</p>");
  const back = `<a class="btn no" href="/p/${esc(encodeURIComponent(id))}">Back to the page</a>`;
  const title = `${hostOf(s)} on “${pageTitle(who.page)}”`;
  if (who.kind === "owner") {
    return htmlPage(200, title, `<h1>${esc(title)}</h1><p>This is where each person on the page's list connects their own <b>${esc(hostOf(s))}</b> account. Their rows are theirs: you see how many people connected and whether their last runs worked, in the dashboard, never what came back.</p><div class="row">${back}</div>`);
  }
  const owner = await ownerName(c.env.DB, who.page.row.ownerId!);
  const now = Date.now();
  const row = await getViewerSource(c.env.DB, id, s.id, who.viewerId);
  const nonce = await formNonce(c.env.SESSION_SECRET, id, s.id, who.viewerId, Math.floor(now / 1000));
  const form = (action: string, label: string, cls: string) => `<form method="post" style="display:inline"><input type="hidden" name="nonce" value="${esc(nonce)}"><input type="hidden" name="action" value="${action}"><button class="${cls}" type="submit">${label}</button></form>`;
  const you = `<p class="meta">You: ${esc(who.email)}</p>`;
  const connected = row !== null && row.connectionId !== null && row.status !== "reconnect";
  if (!connected) {
    const again = row !== null && row.status === "reconnect" ? `<p class="warn">Your sign-in expired, was revoked, or the page's owner changed what's asked. Connect again to keep seeing your data.</p>` : "";
    return htmlPage(200, title, `<h1>${esc(title)}</h1>${you}${again}${consentText(owner, s, await serverDomain(s))}<div class="row">${form("connect", `Connect ${esc(hostOf(s))}`, "go")}${back}</div>`);
  }
  if (row !== null && row.connectionId !== null && isStale(row, s, now)) {
    await runViewerSource(c.env, s, who.viewerId, "open").catch(() => null);
  }
  const fresh = (await getViewerSource(c.env.DB, id, s.id, who.viewerId)) ?? row!;
  await touchViewerSource(c.env.DB, id, s.id, who.viewerId, now).catch(() => {});
  const mineRows = await openViewerRows(c.env, fresh);
  const status = fresh.status === "error" ? `<p class="warn">The last refresh failed: ${esc((await openViewerError(c.env, fresh)) ?? "unknown error")}</p>` : "";
  const when = fresh.lastOkAt !== null ? `Updated ${esc(new Date(fresh.lastOkAt).toISOString().replace("T", " ").slice(0, 16))} UTC · ${fresh.rowCount ?? 0} ${fresh.rowCount === 1 ? "row" : "rows"}` : "Not loaded yet";
  const justNow = c.req.query("connected") === "1" ? `<p class="lead">Connected. You can close this tab: the page shows your data now.</p>` : "";
  const domain = await serverDomain(s);
  const shown = rowsMode(s.config) === "page"
    ? `aired shows these rows only to you. The page's code gets them too, to draw them, and <b>${esc(domain)}</b> holds access to your account.`
    : `aired shows these rows only to you, not to the page's owner or its code. <b>${esc(domain)}</b> holds access to your account while you stay connected.`;
  return htmlPage(
    200,
    title,
    `<h1>${esc(title)}</h1>${you}${justNow}<p>Your <b>${esc(hostOf(s))}</b> account is connected. ${shown}</p>${status}<p class="meta">${when} · <b>${esc(String(s.config.tool))}</b></p>
<div class="row">${form("refresh", "Refresh", "go")}${form("disconnect", "Disconnect", "no")}${back}</div>${mineRows !== null ? rowsTable(mineRows.rows) : ""}`,
  );
});

viewerSources.post("/p/:id/source/:name", async (c) => {
  const id = c.req.param("id") ?? "";
  // Only aired's own form, here or on the pages origin (lib/pages-origin.ts): the page's sandboxed code sends Origin: null.
  const from = c.req.header("Origin");
  if (from !== siteOrigin(c.env) && from !== pageBase(c.env, siteOrigin(c.env))) return c.text("Forbidden", 403);
  const who = await cookieViewer(c, id);
  if (who instanceof Response) return who;
  if (who.kind !== "viewer") return c.text("Forbidden", 403);
  const s = await perViewerSource(c.env.DB, who.page, c.req.param("name")).catch(() => null);
  if (s === null) return htmlPage(404, "Not found", "<h1>Not found</h1>");
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.text("Bad request", 400);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (!(await checkNonce(c.env.SESSION_SECRET, id, s.id, who.viewerId, form.get("nonce"), nowSec))) return htmlPage(403, "Expired", "<h1>This form expired</h1><p>Go back and try again.</p>");
  const here = `/p/${encodeURIComponent(id)}/source/${encodeURIComponent(s.name)}`;
  const action = form.get("action");
  if (action === "disconnect") {
    await removeViewer(c.env, id, s.id, who.viewerId).catch((err) => log("warn", "viewer_source_disconnect_failed", { page: id, err: redact(String(err)) }));
    return c.redirect(here, 303);
  }
  if (action === "refresh") {
    await runViewerSource(c.env, s, who.viewerId, "manual").catch(() => null);
    return c.redirect(here, 303);
  }
  if (action !== "connect") return c.text("Bad request", 400);
  return startConnect(c, who.page, s, who.email, who.viewerId);
});

function connectError(status: 400 | 409 | 429 | 502 | 503, s: SourceRow, page: LoadedPage, message: string): Response {
  return htmlPage(status, "Not connected", `<h1>Not connected</h1><p>${esc(message)}</p><div class="row"><a class="btn no" href="/p/${esc(encodeURIComponent(page.row.id))}/source/${esc(encodeURIComponent(s.name))}">Back</a></div>`);
}

/**
 * Start the viewer's sign-in at the server: the same discovery, shared
 * registration, PKCE and one-use state as the owner's, with two more rules.
 * The server's authorization server must be on the server's own site (a
 * server pointing viewers at another provider's sign-in would receive their
 * tokens for it on every run), and the flow is bound to this browser by a
 * one-use cookie whose hash rides in the sealed flow.
 */
async function startConnect(c: C, page: LoadedPage, s: SourceRow, email: string, viewerId: string): Promise<Response> {
  const now = Date.now();
  const ownerId = page.row.ownerId!;
  if (!sourcesKeySet(c.env)) return connectError(503, s, page, "This server can't store sign-ins right now.");
  const limits = sourceLimits((await getEntitlements(c.env, ownerId)).plan);
  const connected = await connectedViewers(c.env.DB, page.row.id);
  if (!connected.includes(viewerId) && connected.length >= limits.viewersPerPage) {
    return connectError(409, s, page, `This page has room for ${limits.viewersPerPage} people's own accounts on its owner's plan, and they're all taken.`);
  }
  try {
    if (!(await takeDurableSlot(c.env.DB, `vsrc:start:${page.row.id}:${viewerId}`, STARTS_PER_HOUR, now))) return connectError(429, s, page, "Too many sign-ins started. Try again in an hour.");
  } catch {
    return connectError(503, s, page, "Couldn't check the limit. Try again.");
  }
  const server = String(s.config.server);
  const origin = new URL(server).origin;
  const opts = { deadline: now + limits.timeoutMs, maxBytes: MCP_META_MAX_BYTES, ownHosts: ownHosts(c.env), resolve: dohResolver() };
  const site = siteOrigin(c.env);
  try {
    let challenge: string | undefined;
    try {
      await safeFetch(server, {
        method: "POST",
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", "User-Agent": "aired-data-sources" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aired", version: "1.0.0" } } }),
      }, { ...opts, maxBytes: 64 * 1024, stopWhen: (t) => t.length > 0 });
      return connectError(409, s, page, `${hostOf(s)} answers without sign-in, so there's no account of yours to connect.`);
    } catch (err) {
      if (!(err instanceof SourceFetchError) || err.status !== 401) throw err;
      challenge = err.challenge;
    }
    const as = await discoverOAuth(server, challenge, opts, typeof s.config.scope === "string" ? s.config.scope : undefined, false);
    const psl = await loadPsl();
    if (!sameSite(as.issuer, server, psl)) {
      return connectError(409, s, page, `${hostOf(s)} sends sign-ins to another site (${new URL(as.issuer).hostname}), so aired won't connect your account through it.`);
    }
    // Without a read scope to ask for, the server would grant its default access, often read-write: never on someone else's account.
    if (as.scope === null) {
      return connectError(409, s, page, as.scopes_offered === null
        ? `${hostOf(s)} doesn't say what access it grants, so aired can't ask it for read-only access to your account. The page's owner can set the read scopes viewers are asked for.`
        : `${hostOf(s)} offers no read-only scope. The page's owner needs to choose the read scopes viewers are asked for.`);
    }
    const authCheck = checkSourceUrl(as.authorization_endpoint, ownHosts(c.env));
    if (!authCheck.ok) return connectError(502, s, page, `The server's sign-in page can't be used: ${authCheck.error}`);
    const shared = (await sharedClient(c.env, origin, as.issuer)) ?? (await registerSharedClient(c.env, { origin, issuer: as.issuer, site }, (uri) => registerClient(as, uri, opts), now));
    if (shared.redirect_uri !== clientRedirect(site, shared.id)) return connectError(409, s, page, "aired's registration with this server was made for another address.");
    const cid = newConnectionId();
    const verifier = randomToken();
    // Marked as a viewer's, so aired.sh can send its callback on to the pages origin, where this browser's cookie is.
    const state = VIEWER_STATE_PREFIX + randomToken();
    const binding = randomToken();
    const consent = await sourceConsent(s);
    const expiresAt = now + MCP_OAUTH_FLOW_SECONDS * 1000;
    const flow: Flow = {
      verifier, client: shared.client, client_ref: shared.id, as, redirect_uri: shared.redirect_uri,
      viewer: { page: page.row.id, source: s.id, viewer: viewerId, email, consent, binding: await sha256Hex(binding) },
    };
    await startViewerSource(c.env.DB, { pageId: page.row.id, sourceId: s.id, viewerId, ownerId, email, consent, host: hostOf(s) }, now);
    await putViewerFlow(c.env.DB, { id: cid, ownerId, principalId: viewerPrincipal(page.row.id, s.id, viewerId), server, origin }, { stateHash: await sha256Hex(state), sealed: await sealFlow(c.env, cid, origin, flow), expiresAt }, now);
    log("info", "viewer_source_connect_started", { page: page.row.id, source: s.id, host: hostOf(s) });
    const headers = new Headers({
      Location: authorizeUrl(as, shared.client, { redirectUri: shared.redirect_uri, state, challenge: await pkceChallenge(verifier) }),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    headers.append("Set-Cookie", `${flowCookieName(cid)}=${binding}; Path=${FLOW_COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${MCP_OAUTH_FLOW_SECONDS}`);
    return new Response(null, { status: 303, headers });
  } catch (err) {
    const msg = err instanceof SourceFetchError ? plainText(err.message) : "Couldn't start the sign-in.";
    log("info", "viewer_source_connect_start_failed", { page: page.row.id, host: hostOf(s), error: msg });
    return connectError(502, s, page, msg);
  }
}

/**
 * The server sent a viewer's browser back with a code (routes/source-connect.ts
 * found the flow by its state, on its registration's path, with the right
 * issuer). Finished only in the browser that started it, for a viewer still
 * on the list, a source still asking exactly what they agreed to. Then their
 * rows are fetched once, and the browser goes to aired's page for them.
 */
export async function finishViewerFlow(c: C, row: ConnectionRow, flow: Flow, code: string): Promise<Response> {
  const now = Date.now();
  const vf = flow.viewer;
  const refuse = async (status: 400 | 403 | 409 | 410 | 502, message: string, internal: string) => {
    await failFlow(c.env.DB, row.id, internal, now);
    const h = new Headers();
    h.append("Set-Cookie", `${flowCookieName(row.id)}=; Path=${FLOW_COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    return htmlPage(status, "Not connected", `<h1>Not connected</h1><p>${esc(message)}</p><p>Nothing was saved. Start again from the page.</p>`, h);
  };
  if (vf === undefined || row.principalId !== viewerPrincipal(vf.page, vf.source, vf.viewer)) return refuse(400, "This sign-in can't be finished.", "The flow names another viewer.");
  // The browser that started it holds the cookie; a link someone else sent never finishes it.
  const binding = getCookie(c, flowCookieName(row.id)) ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(binding) || (await sha256Hex(binding)) !== vf.binding) {
    return refuse(403, "This sign-in was started in another browser, or by someone else.", "The sign-in came back to a browser that didn't start it.");
  }
  const page = await loadPage(c.env, vf.page).catch(() => null);
  if (page === null || page.row.ownerId !== row.ownerId || page.row.access !== "people") return refuse(410, "This page isn't shared with you any more.", "The page is gone or not shared with named people.");
  const entries = await getAccessEntries(c.env.DB, vf.page, teamPlanEnabled(c.env)).catch(() => [] as string[]);
  if (!onList(vf.email, entries) || (await viewerIdFor(c.env, vf.page, vf.email)) !== vf.viewer) return refuse(403, "This page isn't shared with you any more.", "The viewer isn't on the list.");
  const s = await getSource(c.env.DB, vf.page, vf.source).catch(() => null);
  if (s === null || !isPerViewer(s) || s.ownerId !== row.ownerId || (await sourceConsent(s)) !== vf.consent) {
    return refuse(409, "The page's owner changed what this source asks while you were signing in.", "The source changed during the sign-in.");
  }
  let tokens;
  try {
    tokens = await exchangeCode(flow.as, flow.client, { code, verifier: flow.verifier, redirectUri: flow.redirect_uri }, {
      deadline: now + 15_000,
      maxBytes: MCP_META_MAX_BYTES,
      ownHosts: ownHosts(c.env),
      resolve: dohResolver(),
    });
  } catch (err) {
    const msg = err instanceof SourceFetchError ? err.message : "The token request failed.";
    return refuse(502, redact(plainText(msg), [code, flow.verifier]), msg);
  }
  const sealed = await sealConnection(c.env, row.id, row.origin, { tokens, client: flow.client, token_endpoint: flow.as.token_endpoint, resource: flow.as.resource, issuer: flow.as.issuer, revocation_endpoint: flow.as.revocation_endpoint ?? null }, flow.client_ref);
  await completeConnection(c.env.DB, row.id, sealed, flow.client_ref, now);
  // The plan's viewers per page, again: two sign-ins started at once can't both take the last place.
  const limits = sourceLimits((await getEntitlements(c.env, row.ownerId)).plan);
  const others = (await connectedViewers(c.env.DB, vf.page)).filter((v) => v !== vf.viewer);
  if (others.length >= limits.viewersPerPage) {
    const mine = await getViewerConnection(c.env.DB, row.id, row.principalId);
    if (mine !== null) await revokeConnection(c.env, mine).catch(() => false);
    await c.env.DB.prepare("DELETE FROM source_connections WHERE id = ? AND principal_kind = 'viewer'").bind(row.id).run();
    return refuse(409, `This page has room for ${limits.viewersPerPage} people's own accounts on its owner's plan, and they're all taken.`, "The page is full.");
  }
  const old = await linkConnection(c.env.DB, { pageId: vf.page, sourceId: vf.source, viewerId: vf.viewer, connectionId: row.id, consent: vf.consent }, now);
  const linked = await getViewerSource(c.env.DB, vf.page, vf.source, vf.viewer);
  if (linked === null || linked.connectionId !== row.id) {
    // The viewer's row went while they signed in (they left the list, the source was removed): keep nothing.
    const mine = await getViewerConnection(c.env.DB, row.id, row.principalId);
    if (mine !== null) await revokeConnection(c.env, mine).catch(() => false);
    await c.env.DB.prepare("DELETE FROM source_connections WHERE id = ? AND principal_kind = 'viewer'").bind(row.id).run();
    return refuse(410, "This page isn't shared with you any more.", "The viewer's row is gone.");
  }
  if (old !== null) {
    const prev = await getViewerConnection(c.env.DB, old, row.principalId);
    if (prev !== null) await revokeConnection(c.env, prev).catch(() => false);
    await c.env.DB.prepare("DELETE FROM source_connections WHERE id = ? AND principal_kind = 'viewer' AND principal_id = ?").bind(old, row.principalId).run();
  }
  log("info", "viewer_source_connected", { page: vf.page, source: vf.source, host: hostOf(s) });
  await runViewerSource(c.env, s, vf.viewer, "connect").catch(() => null);
  const headers = new Headers({ Location: `/p/${encodeURIComponent(vf.page)}/source/${encodeURIComponent(s.name)}?connected=1`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  headers.append("Set-Cookie", `${flowCookieName(row.id)}=; Path=${FLOW_COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
  return new Response(null, { status: 303, headers });
}

export { viewerSources };
