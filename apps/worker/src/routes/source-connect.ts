import { pagesOriginConfig } from "../lib/pages-origin.ts";
import { VIEWER_STATE_PREFIX } from "./viewer-sources.ts";
import { Hono, type Context } from "hono";
import type { AppBindings } from "../types.js";
import { rateLimit } from "../middleware/rate-limit.js";
import { TIERS } from "../lib/rate-limit-tiers.js";
import { log } from "../lib/log.ts";
import { siteOrigin } from "../lib/origin.ts";
import { redact, SourcesKeyMissing } from "../lib/source-secrets.ts";
import { dohResolver, SourceFetchError } from "../lib/source-net.ts";
import { ownHosts } from "../lib/source-runner.ts";
import { exchangeCode, randomToken, sha256Hex } from "../lib/source-oauth.ts";
import { MCP_META_MAX_BYTES } from "../lib/source-limits.ts";
import { completeConnection, failFlow, openFlow, parkFlow, sealConnection, sealFlow, takeFinish, takeFlow, VIEWER_PRINCIPAL, type ConnectionRow, type Flow } from "../lib/source-connections.ts";
import { finishViewerFlow } from "./viewer-sources.ts";

/**
 * Where a remote MCP server's sign-in comes back to (lib/source-oauth.ts):
 * - GET /connect/mcp/callback/<registration id>, and /connect/mcp/own for a
 *   client id the owner brought: the authorization server's redirect. The
 *   path must be the flow's own, the state (one use, 15 minutes) and the
 *   issuer are checked, the code is
 *   traded with the PKCE verifier. Signed in to aired as the account that
 *   started it: connected. Signed in as someone else: refused, nothing
 *   kept. Not signed in: the tokens wait behind a one-use finish token and
 *   the browser signs in first.
 * - GET /connect/mcp/finish?t=  after signing in, as the same account only.
 * Pages are plain HTML with no scripts, no outside resources and
 * Referrer-Policy no-referrer, so the code in the URL goes nowhere.
 */
const sourceConnect = new Hono<AppBindings>();

/** The one redirect URI aired registers with MCP authorization servers. */
export const CALLBACK_PATH = "/connect/mcp/callback";
/**
 * Where a sign-in with a client id the owner registered comes back. Not under
 * CALLBACK_PATH: a provider that accepts sub-paths of a registered redirect
 * URI must not take a code for one of aired's registrations here, or the
 * other way round. The owner registers <site>/connect/mcp/own with their app.
 */
export const OWN_CALLBACK_PATH = "/connect/mcp/own";
const FINISH_PATH = "/connect/mcp/finish";
/** A parked sign-in waits this long for the owner to sign in to aired. */
const FINISH_SECONDS = 10 * 60;

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function page(c: Context<AppBindings>, status: 200 | 400 | 403 | 410 | 502 | 503, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · aired</title>
<style>body{font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#0a0a0b;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
main{max-width:440px;padding:28px}h1{font-size:19px;margin:0 0 10px}p{color:#aaa;margin:0 0 14px}b{color:#eee}a{color:#fff}</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
    },
  });
}

const hostOf = (row: ConnectionRow) => {
  try {
    return new URL(row.server).hostname;
  } catch {
    return row.server;
  }
};

async function connected(c: Context<AppBindings>, row: ConnectionRow, flow: Flow): Promise<Response> {
  const now = Date.now();
  const clientRef = flow.client_ref ?? null;
  const sealed = await sealConnection(c.env, row.id, row.origin, { tokens: flow.tokens!, client: flow.client, token_endpoint: flow.as.token_endpoint, resource: flow.as.resource, issuer: flow.as.issuer }, clientRef);
  await completeConnection(c.env.DB, row.id, sealed, clientRef, now);
  log("info", "source_connection_ok", { connection: row.id, owner: row.ownerId, host: hostOf(row) });
  return page(c, 200, `Connected ${hostOf(row)}`, `<p>aired can now call <b>${esc(hostOf(row))}</b> as you, for your pages' data sources. Only read-only tools are called.</p><p>You can close this tab and go back to the dashboard or your terminal.</p>`);
}

/**
 * The callback. A shared registration's code comes back to …/callback/<its
 * id>, a client the owner brought to /connect/mcp/own: a flow is only finished on
 * the path its own client was registered with (so a code issued for one
 * registration can't be replayed into another's flow).
 */
async function callback(c: Context<AppBindings>, ref: string | null): Promise<Response> {
  const state = c.req.query("state") ?? "";
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(state)) return page(c, 400, "That sign-in link isn't complete", "<p>Start connecting the server again from the dashboard or with <b>aired source connect</b>.</p>");
  // A person's own sign-in started on the pages origin (lib/pages-origin.ts): their browser's
  // cookie is there, so the code goes on there, before the one-use state is taken. Same path.
  const pages = pagesOriginConfig(c.env);
  if (pages !== null && ref !== null && state.startsWith(VIEWER_STATE_PREFIX) && new URL(c.req.url).host !== pages.host) {
    return new Response(null, { status: 302, headers: { Location: `${pages.origin}${c.req.path}${new URL(c.req.url).search}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  const now = Date.now();
  const row = await takeFlow(c.env.DB, await sha256Hex(state), now);
  if (row === null) return page(c, 410, "This sign-in has expired or was already used", "<p>Start connecting the server again from the dashboard or with <b>aired source connect</b>.</p>");
  let flow: Flow | null;
  try {
    flow = await openFlow(c.env, row);
  } catch (err) {
    if (err instanceof SourcesKeyMissing) return page(c, 503, "Can't connect right now", "<p>This server can't store sign-ins (its SOURCES_KEY isn't set).</p>");
    flow = null;
  }
  if (flow === null) return page(c, 410, "This sign-in can't be finished", "<p>Start connecting the server again.</p>");
  const here = `${siteOrigin(c.env)}${c.req.path}`;
  if ((flow.client_ref ?? null) !== ref || flow.redirect_uri !== here) {
    await failFlow(c.env.DB, row.id, "The sign-in came back to the wrong address for its app.", now);
    return page(c, 400, "Not connected", "<p>The sign-in came back to a different address than the one it was started for. Nothing was saved.</p>");
  }
  const error = c.req.query("error");
  if (error !== undefined) {
    const why = /^[A-Za-z0-9_.-]{1,64}$/.test(error) ? error : "error";
    await failFlow(c.env.DB, row.id, `The server's sign-in answered ${why}.`, now);
    return page(c, 400, "Not connected", `<p>The server's sign-in answered <b>${esc(why)}</b>. Nothing was saved.</p>`);
  }
  // RFC 9207: a server that sends its issuer back must send its own.
  const iss = c.req.query("iss");
  if ((flow.as.iss_param && iss === undefined) || (iss !== undefined && iss.replace(/\/+$/, "") !== flow.as.issuer.replace(/\/+$/, ""))) {
    await failFlow(c.env.DB, row.id, "The sign-in came back from another server.", now);
    return page(c, 400, "Not connected", "<p>The sign-in came back from a different server than the one aired sent you to. Nothing was saved.</p>");
  }
  const code = c.req.query("code") ?? "";
  if (code === "" || code.length > 4000) return page(c, 400, "Not connected", "<p>The server sent no code back. Start again.</p>");
  // A viewer's own sign-in (routes/viewer-sources.ts): bound to the browser and person that started it, never to an aired account.
  if (row.principalKind === VIEWER_PRINCIPAL || flow.viewer !== undefined) {
    if (row.principalKind !== VIEWER_PRINCIPAL || flow.viewer === undefined) {
      await failFlow(c.env.DB, row.id, "The sign-in's principal doesn't match its flow.", now);
      return page(c, 400, "Not connected", "<p>This sign-in can't be finished. Nothing was saved.</p>");
    }
    return finishViewerFlow(c, row, flow, code);
  }
  // Someone else signed in to aired: their browser never finishes this owner's sign-in.
  const user = c.get("user");
  const viaBrowser = c.get("via") === "cookie";
  if (user !== null && viaBrowser && user.id !== row.ownerId) {
    await failFlow(c.env.DB, row.id, "The sign-in was finished by another aired account.", now);
    return page(c, 403, "Not connected", "<p>This sign-in was started by another aired account than the one signed in here. Nothing was saved.</p>");
  }
  try {
    flow.tokens = await exchangeCode(flow.as, flow.client, { code, verifier: flow.verifier, redirectUri: flow.redirect_uri }, {
      deadline: now + 15_000,
      maxBytes: MCP_META_MAX_BYTES,
      ownHosts: ownHosts(c.env),
      resolve: dohResolver(),
    });
  } catch (err) {
    const msg = err instanceof SourceFetchError ? err.message : "The token request failed.";
    await failFlow(c.env.DB, row.id, msg, now);
    log("warn", "source_connection_failed", { connection: row.id, error: redact(String(msg), [code, flow.verifier]) });
    return page(c, 502, "Not connected", `<p>${esc(redact(msg, [code, flow.verifier]))}</p><p>Start connecting the server again.</p>`);
  }
  if (user !== null && viaBrowser) return connected(c, row, flow);
  // Not signed in here: keep the tokens for the owner, behind a one-use finish token.
  const finish = randomToken();
  await parkFlow(c.env.DB, row.id, await sealFlow(c.env, row.id, row.origin, flow), await sha256Hex(finish), now + FINISH_SECONDS * 1000, now);
  return c.redirect(`/auth/login?return=${encodeURIComponent(`${FINISH_PATH}?t=${finish}`)}`, 302);
}

sourceConnect.get(OWN_CALLBACK_PATH, rateLimit(TIERS.oauth_init), (c) => callback(c, null));
sourceConnect.get(`${CALLBACK_PATH}/:ref{ocl_[A-Za-z0-9_-]{12}}`, rateLimit(TIERS.oauth_init), (c) => callback(c, c.req.param("ref") ?? null));

sourceConnect.get(FINISH_PATH, rateLimit(TIERS.oauth_init), async (c) => {
  const t = c.req.query("t") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(t)) return page(c, 400, "That link isn't complete", "<p>Start connecting the server again.</p>");
  const user = c.get("user");
  if (user === null || c.get("via") !== "cookie") return c.redirect(`/auth/login?return=${encodeURIComponent(`${FINISH_PATH}?t=${t}`)}`, 302);
  const now = Date.now();
  const row = await takeFinish(c.env.DB, await sha256Hex(t), user.id, now);
  if (row === null) return page(c, 410, "Not connected", "<p>This sign-in has expired, was already finished, or was started by another aired account. Start connecting the server again.</p>");
  const flow = await openFlow(c.env, row).catch(() => null);
  if (flow === null || flow.tokens === undefined) return page(c, 410, "Not connected", "<p>Start connecting the server again.</p>");
  return connected(c, row, flow);
});

export { sourceConnect };
