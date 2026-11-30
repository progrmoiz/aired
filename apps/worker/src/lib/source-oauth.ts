/**
 * Signing in to a remote MCP server with OAuth, the way the MCP
 * authorization spec (2025-06-18 and later) has clients do it:
 *
 * 1. Discovery. An unauthenticated initialize answers 401 with
 *    WWW-Authenticate: Bearer resource_metadata="…" (or the well-known
 *    oauth-protected-resource address is tried). That metadata (RFC 9728)
 *    names the resource, which must be this server, and its authorization
 *    server, whose own metadata (RFC 8414, or OpenID discovery) must name
 *    itself as issuer and support PKCE with S256.
 * 2. Dynamic client registration (RFC 7591) as a public client with
 *    aired's one redirect URI, or a client id the owner brings.
 * 3. The owner's browser goes to the authorization endpoint with PKCE
 *    (S256), a random state and the resource indicator (RFC 8707).
 * 4. The code comes back to aired's callback (routes/source-connect.ts),
 *    which checks the state (one use, bound to the owner, short-lived) and
 *    the issuer, and trades the code with the PKCE verifier.
 * 5. Before each run the access token is refreshed when it's about to
 *    expire (and once after a 401). A refresh that fails marks the
 *    connection "reconnect".
 *
 * Every request (metadata, registration, tokens) goes through safeFetch:
 * https, public hosts, never aired itself, redirects re-checked (GETs
 * only), a byte cap and a deadline. The authorization endpoint, which only
 * the browser opens, is checked the same way before aired links to it.
 *
 * No runtime imports beyond source-net, source-mcp and the limits. The
 * public suffix list (tldts) is loaded lazily, only when a sign-in's
 * metadata is checked (loadPsl), so no other route builds it at cold start.
 */

import { checkSourceUrl, safeFetch, SourceFetchError, type SafeFetchOptions } from "./source-net.ts";
import { MCP_PROTOCOL_VERSION } from "./source-mcp.ts";
import { MCP_META_MAX_BYTES } from "./source-limits.ts";

export type OAuthServer = {
  /** The protected resource's identifier, sent as `resource`. */
  resource: string;
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string | null;
  /** RFC 7009 token revocation, when the server offers it (on the issuer's site). */
  revocation_endpoint?: string | null;
  /** The scopes to ask for (space separated): the read ones offered (readScopes), or null for the server's default. */
  scope: string | null;
  /** Every scope the server offered, for the owner to choose from. */
  scopes_offered: string | null;
  /** The server sends iss back on the redirect (RFC 9207): it must match. */
  iss_param: boolean;
  token_auth_methods: string[];
};

export type OAuthClient = { client_id: string; client_secret: string | null; token_auth: "none" | "client_secret_post" | "client_secret_basic" };

export type Tokens = { access_token: string; refresh_token: string | null; expires_at: number | null; scope: string | null };

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random URL-safe string: 32 bytes, 43 characters. */
export function randomToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** PKCE S256: the verifier's SHA-256, base64url. */
export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A WWW-Authenticate header's Bearer parameters (resource_metadata, scope, error). */
export function bearerParams(header: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const m = /\bBearer\b(.*)$/is.exec(header);
  if (!m) return out;
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (let p = re.exec(m[1]!); p !== null; p = re.exec(m[1]!)) out[p[1]!.toLowerCase()] = (p[2] ?? p[3] ?? "").replace(/\\(.)/g, "$1");
  return out;
}

/**
 * The scopes to ask for, least first: only the read ones ("read",
 * "org:read", "issues.read"…) of what the server offers, since aired only
 * ever calls read-only tools. None of them reads: ask for nothing and get
 * the server's default. The owner can ask for more (POST
 * /api/sources/connections scope, aired source connect --scope).
 */
/** An OAuth scope token (RFC 6749: printable ASCII but space, " and \\), at most 100 characters. */
export const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/;

export function readScopes(offered: string | null): string | null {
  if (offered === null) return null;
  const list = offered.split(/\s+/).filter((x) => SCOPE_TOKEN.test(x));
  // "read" as a word of the scope, and nothing that also changes anything (read_write, readwrite, admin:read, read:edit, readupdate…).
  const reads = list.filter((x) => (/(^|[:._\/-])read(only)?($|[:._\/-])/i.test(x) || /^read/i.test(x)) && !/write|admin|manage|delete|edit|update|create|modify/i.test(x));
  return reads.length > 0 ? reads.slice(0, 20).join(" ") : null;
}

/**
 * Whether a protected resource's identifier covers the server aired was
 * given: the same origin, and the server's path under the resource's.
 */
export function resourceCovers(resource: string, server: string): boolean {
  let r: URL, s: URL;
  try {
    r = new URL(resource);
    s = new URL(server);
  } catch {
    return false;
  }
  if (r.origin !== s.origin || r.search !== "" || r.hash !== "") return false;
  const rp = r.pathname.endsWith("/") ? r.pathname : `${r.pathname}/`;
  const sp = s.pathname.endsWith("/") ? s.pathname : `${s.pathname}/`;
  return sp.startsWith(rp);
}

type Fetch = SafeFetchOptions;

async function getJson(url: string, opts: Fetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await safeFetch(url, { headers: { Accept: "application/json", "User-Agent": "aired-data-sources", "MCP-Protocol-Version": MCP_PROTOCOL_VERSION } }, { ...opts, maxBytes: Math.min(opts.maxBytes, MCP_META_MAX_BYTES) });
    const j: unknown = JSON.parse(res.text);
    return typeof j === "object" && j !== null && !Array.isArray(j) ? (j as Record<string, unknown>) : null;
  } catch (err) {
    if (err instanceof SourceFetchError && (err.code === "blocked_url" || err.code === "timeout")) throw err;
    return null;
  }
}

// Shared hosts the public suffix list doesn't have yet: every host under them is a site of its own.
const UNLISTED_SHARED = ["on.aws", "azurecontainerapps.io", "modal.run", "replit.dev", "repl.co", "ngrok-free.dev", "lovable.app", "val.run"];

/**
 * Providers whose customers get subdomains, where the public suffix list
 * lags behind (new AWS regions under execute-api, Azure Front Door's
 * z01.azurefd.net, railway.app, cloudflareaccess.com, glitch.me…): when the
 * registrable domain comes out as one of these provider domains or anything
 * under one, the full host is its own site, never one site with every
 * other customer.
 */
const BARE_PROVIDER_DOMAINS = new Set([
  "amazonaws.com", "awsapprunner.com", "amplifyapp.com", "elasticbeanstalk.com", "on.aws",
  "azurefd.net", "azureedge.net", "azure-api.net", "azurewebsites.net", "azurestaticapps.net", "cloudapp.net", "cloudapp.azure.com", "azure.com", "windows.net", "trafficmanager.net",
  "railway.app", "cloudflareaccess.com", "workers.dev", "pages.dev", "glitch.me", "herokuapp.com", "onrender.com", "fly.dev", "vercel.app", "netlify.app",
  "appspot.com", "cloudfunctions.net", "run.app", "firebaseapp.com", "web.app", "ondigitalocean.app", "digitaloceanspaces.com", "github.io", "gitlab.io", "ngrok.app", "ngrok.io",
]);

/**
 * Pairs of hosts one provider uses for its consent page and its token
 * endpoint on different registrable domains, which the same-site rule
 * would otherwise refuse (Google: accounts.google.com and
 * oauth2.googleapis.com). Exact hosts, both ways.
 */
const KNOWN_PROVIDER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["accounts.google.com", "oauth2.googleapis.com"],
  ["accounts.google.com", "www.googleapis.com"],
  ["accounts.google.com", "openidconnect.googleapis.com"],
];

/** The public suffix list's registrable-domain lookup (tldts). */
export type Psl = (host: string, opts: { allowPrivateDomains: boolean }) => string | null;

/** Load the public suffix list: only when a sign-in's metadata is checked. */
export async function loadPsl(): Promise<Psl> {
  return (await import("tldts")).getDomain;
}

/**
 * A host's site: its registrable domain by the public suffix list, private
 * section included, so tenants of a shared host (a.workers.dev,
 * b.workers.dev; x.a.run.app; an azurewebsites.net app) are different sites.
 * A host under a shared suffix the list lacks, one whose registrable domain
 * comes out as a bare provider domain, an IP address, or a name with no
 * registrable domain is a site of its own.
 */
export function siteOf(host: string, psl: Psl): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  if (UNLISTED_SHARED.some((s) => h === s || h.endsWith(`.${s}`))) return h;
  const d = psl(h, { allowPrivateDomains: true });
  // A provider domain, or a shard of one the list stops at (z01.azurefd.net): the host alone.
  if (d === null || [...BARE_PROVIDER_DOMAINS].some((p) => d === p || d.endsWith(`.${p}`))) return h;
  return d;
}

const parses = (raw: string): boolean => {
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
};

/** Whether an endpoint belongs with another (the issuer, or the sign-in page): its origin, the same site, or a known provider pair. */
export function sameSite(endpoint: string, other: string, psl: Psl): boolean {
  const e = new URL(endpoint);
  const i = new URL(other);
  if (e.origin === i.origin) return true;
  if (KNOWN_PROVIDER_PAIRS.some(([a, b]) => (e.hostname === a && i.hostname === b) || (e.hostname === b && i.hostname === a))) return true;
  return siteOf(e.hostname, psl) === siteOf(i.hostname, psl);
}

/** An endpoint the metadata names: https and public, or the sign-in can't go on. */
function endpoint(raw: unknown, what: string, ownHosts: readonly string[]): string {
  if (typeof raw !== "string") throw new SourceFetchError("http_error", `The authorization server's metadata has no ${what}.`);
  const c = checkSourceUrl(raw, ownHosts);
  if (!c.ok) throw new SourceFetchError("blocked_url", `The authorization server's ${what} can't be used: ${c.error}`);
  return c.url.toString();
}

function revocationAt(raw: unknown, home: string, psl: Psl, ownHosts: readonly string[]): string | null {
  if (typeof raw !== "string" || !parses(raw) || !parses(home) || !sameSite(raw, home, psl)) return null;
  const c = checkSourceUrl(raw, ownHosts);
  return c.ok ? c.url.toString() : null;
}

/** The well-known addresses for an issuer's metadata, RFC 8414 first. */
export function metadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, "");
  if (path === "") return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  return [`${u.origin}/.well-known/oauth-authorization-server${path}`, `${u.origin}/.well-known/openid-configuration${path}`, `${u.origin}${path}/.well-known/openid-configuration`];
}

/**
 * Find how a server signs in. `challenge` is the 401's WWW-Authenticate
 * header, when there was one. The authorization, token and registration
 * endpoints must be on the issuer's own site, or a server could point the
 * owner's consent at an honest provider while collecting the code at its
 * own token endpoint (a mix-up); a client id the owner brings (`ownClient`)
 * lifts that, since the owner chose that provider themselves.
 */
export async function discoverOAuth(server: string, challenge: string | undefined, opts: Fetch, wantScope?: string, ownClient = false): Promise<OAuthServer> {
  const s = new URL(server);
  const params = bearerParams(challenge);
  const candidates: string[] = [];
  if (params.resource_metadata) candidates.push(params.resource_metadata);
  const path = s.pathname.replace(/\/+$/, "");
  if (path !== "") candidates.push(`${s.origin}/.well-known/oauth-protected-resource${path}`);
  candidates.push(`${s.origin}/.well-known/oauth-protected-resource`);
  let prm: Record<string, unknown> | null = null;
  for (const url of candidates) {
    prm = await getJson(url, opts);
    if (prm !== null) break;
  }
  let issuer: string;
  let resource: string;
  // Scope names are the server's words: only well-formed scope tokens, at most 20.
  const scopeTokens = (list: unknown[]): string | null => {
    const ok = list.filter((x): x is string => typeof x === "string" && SCOPE_TOKEN.test(x)).slice(0, 20);
    return ok.length > 0 ? ok.join(" ") : null;
  };
  let scopes: string | null = params.scope ? scopeTokens(params.scope.split(/\s+/)) : null;
  if (prm !== null) {
    if (typeof prm.resource !== "string" || !resourceCovers(prm.resource, server)) {
      throw new SourceFetchError("http_error", "The server's protected resource metadata is for another address, so aired won't sign in to it.");
    }
    resource = prm.resource;
    const servers = Array.isArray(prm.authorization_servers) ? prm.authorization_servers.filter((x): x is string => typeof x === "string") : [];
    if (servers.length === 0) throw new SourceFetchError("http_error", "The server's metadata names no authorization server.");
    issuer = servers[0]!;
    if (scopes === null && Array.isArray(prm.scopes_supported)) scopes = scopeTokens(prm.scopes_supported);
  } else {
    // Servers from before protected resource metadata: the server's origin is its authorization server.
    issuer = s.origin;
    resource = server;
  }
  const iss = checkSourceUrl(issuer, opts.ownHosts);
  if (!iss.ok) throw new SourceFetchError("blocked_url", `The authorization server can't be used: ${iss.error}`);
  let meta: Record<string, unknown> | null = null;
  for (const url of metadataUrls(issuer)) {
    meta = await getJson(url, opts);
    if (meta !== null) break;
  }
  if (meta === null) throw new SourceFetchError("http_error", "Couldn't find the authorization server's metadata, so aired can't sign in to this server. Use a token instead.");
  const norm = (x: string) => x.replace(/\/+$/, "");
  if (typeof meta.issuer !== "string" || norm(meta.issuer) !== norm(issuer)) throw new SourceFetchError("http_error", "The authorization server's metadata names another issuer, so aired won't use it.");
  const methods = Array.isArray(meta.code_challenge_methods_supported) ? meta.code_challenge_methods_supported : [];
  if (!methods.includes("S256")) throw new SourceFetchError("http_error", "The authorization server doesn't support PKCE (S256), so aired won't sign in with it.");
  const psl = await loadPsl();
  if (!ownClient) {
    for (const [what, raw] of [["authorization endpoint", meta.authorization_endpoint], ["token endpoint", meta.token_endpoint], ["registration endpoint", meta.registration_endpoint]] as const) {
      if (typeof raw === "string" && parses(raw) && !sameSite(raw, meta.issuer, psl)) {
        throw new SourceFetchError("http_error", `The authorization server's ${what} is on another site than the server itself (${new URL(raw).hostname}), so aired won't sign in with it. If you registered an app there yourself, pass its client id.`);
      }
    }
  } else if (typeof meta.authorization_endpoint === "string" && parses(meta.authorization_endpoint)) {
    // The owner's own app lives where its consent page is: the code, the verifier and the client's
    // secret only ever go to that same site, never to a token endpoint the server picked elsewhere.
    for (const [what, raw] of [["token endpoint", meta.token_endpoint], ["registration endpoint", meta.registration_endpoint]] as const) {
      if (typeof raw === "string" && parses(raw) && !sameSite(raw, meta.authorization_endpoint, psl)) {
        throw new SourceFetchError("http_error", `The authorization server's ${what} (${new URL(raw).hostname}) isn't on the same site as its sign-in page (${new URL(meta.authorization_endpoint).hostname}), so aired won't send your app's code or secret there.`);
      }
    }
  }
  const authMethods = Array.isArray(meta.token_endpoint_auth_methods_supported) ? meta.token_endpoint_auth_methods_supported.filter((x): x is string => typeof x === "string") : ["client_secret_basic"];
  return {
    resource,
    issuer: meta.issuer,
    authorization_endpoint: endpoint(meta.authorization_endpoint, "authorization endpoint", opts.ownHosts),
    token_endpoint: endpoint(meta.token_endpoint, "token endpoint", opts.ownHosts),
    registration_endpoint: meta.registration_endpoint === undefined ? null : endpoint(meta.registration_endpoint, "registration endpoint", opts.ownHosts),
    // Only one on the same site as the sign-in (tokens are never sent anywhere else); otherwise none.
    revocation_endpoint: revocationAt(meta.revocation_endpoint, ownClient && typeof meta.authorization_endpoint === "string" ? meta.authorization_endpoint : meta.issuer, psl, opts.ownHosts),
    scope: wantScope !== undefined ? wantScope : readScopes(scopes),
    scopes_offered: scopes,
    iss_param: meta.authorization_response_iss_parameter_supported === true,
    token_auth_methods: authMethods,
  };
}

/** Register aired as a client (public, PKCE) with its one redirect URI. */
export async function registerClient(as: OAuthServer, redirectUri: string, opts: Fetch): Promise<OAuthClient> {
  if (as.registration_endpoint === null) throw new SourceFetchError("http_error", "The authorization server doesn't let apps register themselves. Pass a client id you registered (client_id, client_secret).");
  const res = await safeFetch(
    as.registration_endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "aired-data-sources" },
      body: JSON.stringify({
        client_name: "aired data sources",
        client_uri: new URL(redirectUri).origin,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(as.scope ? { scope: as.scope } : {}),
      }),
    },
    { ...opts, maxBytes: Math.min(opts.maxBytes, MCP_META_MAX_BYTES) },
  );
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(res.text) as Record<string, unknown>;
  } catch {
    throw new SourceFetchError("http_error", "The authorization server's registration answer wasn't JSON.");
  }
  if (typeof j.client_id !== "string" || j.client_id === "" || j.client_id.length > 500) throw new SourceFetchError("http_error", "The authorization server didn't give aired a client id.");
  const secret = typeof j.client_secret === "string" && j.client_secret !== "" ? j.client_secret.slice(0, 1000) : null;
  const method = j.token_endpoint_auth_method;
  const tokenAuth: OAuthClient["token_auth"] = secret === null ? "none" : method === "client_secret_post" ? "client_secret_post" : "client_secret_basic";
  return { client_id: j.client_id, client_secret: secret, token_auth: tokenAuth };
}

/** The address the owner's browser opens to consent. */
export function authorizeUrl(as: OAuthServer, client: OAuthClient, p: { redirectUri: string; state: string; challenge: string }): string {
  const u = new URL(as.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", client.client_id);
  u.searchParams.set("redirect_uri", p.redirectUri);
  u.searchParams.set("state", p.state);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("resource", as.resource);
  if (as.scope) u.searchParams.set("scope", as.scope);
  return u.toString();
}

async function tokenRequest(tokenEndpoint: string, client: OAuthClient, form: Record<string, string>, opts: Fetch, now: number): Promise<Tokens> {
  const body = new URLSearchParams(form);
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "aired-data-sources" };
  if (client.client_secret !== null && client.token_auth === "client_secret_basic") {
    headers.Authorization = `Basic ${btoa(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`)}`;
  } else {
    body.set("client_id", client.client_id);
    if (client.client_secret !== null) body.set("client_secret", client.client_secret);
  }
  const res = await safeFetch(tokenEndpoint, { method: "POST", headers, body: body.toString() }, { ...opts, maxBytes: Math.min(opts.maxBytes, MCP_META_MAX_BYTES) });
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(res.text) as Record<string, unknown>;
  } catch {
    throw new SourceFetchError("http_error", "The token endpoint's answer wasn't JSON.");
  }
  if (typeof j.access_token !== "string" || j.access_token === "" || j.access_token.length > 8000) throw new SourceFetchError("http_error", "The token endpoint gave no access token.");
  if (typeof j.token_type === "string" && j.token_type.toLowerCase() !== "bearer") throw new SourceFetchError("http_error", "The token endpoint gave a token that isn't a Bearer token.");
  const expiresIn = typeof j.expires_in === "number" && j.expires_in > 0 ? Math.min(j.expires_in, 365 * 86_400) : null;
  return {
    access_token: j.access_token,
    refresh_token: typeof j.refresh_token === "string" && j.refresh_token !== "" && j.refresh_token.length <= 8000 ? j.refresh_token : null,
    expires_at: expiresIn === null ? null : now + expiresIn * 1000,
    scope: typeof j.scope === "string" ? j.scope.slice(0, 1000) : null,
  };
}

/** Trade the authorization code for tokens, with the PKCE verifier. */
export function exchangeCode(as: Pick<OAuthServer, "token_endpoint" | "resource">, client: OAuthClient, p: { code: string; verifier: string; redirectUri: string }, opts: Fetch, now = Date.now()): Promise<Tokens> {
  return tokenRequest(as.token_endpoint, client, { grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier, resource: as.resource }, opts, now);
}

/** A new access token from the refresh token. Keeps the old refresh token when the server doesn't rotate it. */
export async function refreshTokens(tokenEndpoint: string, resource: string, client: OAuthClient, refreshToken: string, opts: Fetch, now = Date.now()): Promise<Tokens> {
  const t = await tokenRequest(tokenEndpoint, client, { grant_type: "refresh_token", refresh_token: refreshToken, resource }, opts, now);
  return { ...t, refresh_token: t.refresh_token ?? refreshToken };
}

/**
 * RFC 7009: ask the authorization server to forget a token. Best effort:
 * a server that doesn't answer 200 still loses the token on aired's side,
 * since aired deletes its copy either way.
 */
export async function revokeToken(revocationEndpoint: string, client: OAuthClient, token: string, hint: "access_token" | "refresh_token", opts: Fetch): Promise<boolean> {
  const body = new URLSearchParams({ token, token_type_hint: hint });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "aired-data-sources" };
  if (client.client_secret !== null && client.token_auth === "client_secret_basic") {
    headers.Authorization = `Basic ${btoa(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`)}`;
  } else {
    body.set("client_id", client.client_id);
    if (client.client_secret !== null) body.set("client_secret", client.client_secret);
  }
  try {
    await safeFetch(revocationEndpoint, { method: "POST", headers, body: body.toString() }, { ...opts, maxBytes: 64 * 1024 });
    return true;
  } catch {
    return false;
  }
}
