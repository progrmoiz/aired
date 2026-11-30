/**
 * A small Cloudflare for SaaS client: custom hostnames on the aired.sh zone
 * (create, get, delete), for custom domains (lib/custom-domains.ts).
 *
 * Off unless both secrets are set:
 *   CF_SAAS_ZONE_ID    the aired.sh zone id
 *   CF_SAAS_API_TOKEN  an API token with "SSL and Certificates: Edit" on that zone only
 * Optional:
 *   CF_SAAS_CNAME_TARGET  what customers point their CNAME at (default customers.aired.sh)
 *   CF_API_BASE           the API origin, for tests (default https://api.cloudflare.com/client/v4)
 *
 * The owner's setup steps: docs/plan/custom-domains-setup.md.
 * No imports, so tests load it directly.
 */

export type SaasEnv = {
  CF_SAAS_ZONE_ID?: string;
  CF_SAAS_API_TOKEN?: string;
  CF_SAAS_CNAME_TARGET?: string;
  CF_API_BASE?: string;
};

export type SaasConfig = { zoneId: string; token: string; apiBase: string; cnameTarget: string };

export const DEFAULT_CNAME_TARGET = "customers.aired.sh";
const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 10_000;

/** The config, or null when custom domains are off (either secret unset). */
export function saasConfig(env: SaasEnv): SaasConfig | null {
  const zoneId = (env.CF_SAAS_ZONE_ID ?? "").trim();
  const token = (env.CF_SAAS_API_TOKEN ?? "").trim();
  if (zoneId === "" || token === "") return null;
  // A zone id is 32 hex characters; anything else is a mistake in the secret.
  if (!/^[0-9a-f]{32}$/.test(zoneId)) return null;
  return {
    zoneId,
    token,
    apiBase: (env.CF_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, ""),
    cnameTarget: (env.CF_SAAS_CNAME_TARGET || DEFAULT_CNAME_TARGET).trim().toLowerCase(),
  };
}

/** What aired keeps from Cloudflare's custom hostname object. */
export type CfHostname = {
  id: string;
  hostname: string;
  status: string;
  sslStatus: string | null;
  /** Hostname pre-validation: a TXT record at _cf-custom-hostname.<host>. */
  ownershipTxt: { name: string; value: string } | null;
  /** Certificate DCV TXT records (_acme-challenge), when Cloudflare asks for them. */
  dcvTxt: Array<{ name: string; value: string }>;
  errors: string[];
  /** Unix ms, or null when Cloudflare didn't say. */
  createdAt: number | null;
};

/** A Cloudflare API answer that wasn't a success. `code` is Cloudflare's first error code, if any. */
export class CfError extends Error {
  readonly status: number;
  readonly code: number | null;
  constructor(message: string, status: number, code: number | null) {
    super(message);
    this.name = "CfError";
    this.status = status;
    this.code = code;
  }
}

/** Cloudflare's error code for a hostname that already exists on the zone. */
export const CF_DUPLICATE_HOSTNAME = 1406;

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** Cloudflare's result object, read defensively: anything missing is null or empty. */
export function parseHostname(raw: unknown): CfHostname | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r["id"]);
  const hostname = str(r["hostname"]);
  if (id === null || hostname === null) return null;
  const ssl = (typeof r["ssl"] === "object" && r["ssl"] !== null ? r["ssl"] : {}) as Record<string, unknown>;
  const ov = (typeof r["ownership_verification"] === "object" && r["ownership_verification"] !== null ? r["ownership_verification"] : {}) as Record<string, unknown>;
  const ovName = str(ov["name"]);
  const ovValue = str(ov["value"]);
  const dcvTxt: Array<{ name: string; value: string }> = [];
  for (const rec of Array.isArray(ssl["validation_records"]) ? ssl["validation_records"] : []) {
    if (typeof rec !== "object" || rec === null) continue;
    const name = str((rec as Record<string, unknown>)["txt_name"]);
    const value = str((rec as Record<string, unknown>)["txt_value"]);
    if (name !== null && value !== null) dcvTxt.push({ name, value });
  }
  const errors: string[] = [];
  for (const e of Array.isArray(r["verification_errors"]) ? r["verification_errors"] : []) {
    if (typeof e === "string" && e !== "") errors.push(e.slice(0, 300));
  }
  for (const e of Array.isArray(ssl["validation_errors"]) ? ssl["validation_errors"] : []) {
    const m = typeof e === "object" && e !== null ? str((e as Record<string, unknown>)["message"]) : null;
    if (m !== null) errors.push(m.slice(0, 300));
  }
  return {
    id,
    hostname,
    status: str(r["status"]) ?? "pending",
    sslStatus: str(ssl["status"]),
    ownershipTxt: ovName !== null && ovValue !== null && (str(ov["type"]) ?? "txt") === "txt" ? { name: ovName, value: ovValue } : null,
    dcvTxt,
    errors: errors.slice(0, 10),
    createdAt: typeof r["created_at"] === "string" && !Number.isNaN(Date.parse(r["created_at"])) ? Date.parse(r["created_at"]) : null,
  };
}

async function call(cfg: SaasConfig, method: string, path: string, body?: unknown, fetcher: typeof fetch = fetch, info?: { totalPages: number }): Promise<unknown> {
  const res = await fetcher(`${cfg.apiBase}/zones/${cfg.zoneId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  const env = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
  if (!res.ok || env["success"] === false) {
    const first = Array.isArray(env["errors"]) && typeof env["errors"][0] === "object" && env["errors"][0] !== null ? (env["errors"][0] as Record<string, unknown>) : {};
    const code = typeof first["code"] === "number" ? first["code"] : null;
    // Cloudflare's message, never the token: the request carries it only in a header.
    const message = (str(first["message"]) ?? `Cloudflare answered ${res.status}`).slice(0, 300);
    throw new CfError(message, res.status, code);
  }
  const ri = env["result_info"];
  if (info !== undefined && typeof ri === "object" && ri !== null && typeof (ri as Record<string, unknown>)["total_pages"] === "number") {
    info.totalPages = (ri as Record<string, number>)["total_pages"]!;
  }
  return env["result"];
}

/**
 * Add a hostname. HTTP certificate validation: once the customer's CNAME
 * points at the target, Cloudflare answers the certificate check itself,
 * so the customer adds two records (the CNAME and the ownership TXT).
 */
export async function createCustomHostname(cfg: SaasConfig, hostname: string, fetcher?: typeof fetch): Promise<CfHostname> {
  const result = await call(cfg, "POST", "/custom_hostnames", { hostname, ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } }, fetcher);
  const parsed = parseHostname(result);
  if (parsed === null) throw new CfError("Cloudflare's answer had no hostname id", 502, null);
  return parsed;
}

/** One hostname, or null if Cloudflare no longer has it. */
export async function getCustomHostname(cfg: SaasConfig, id: string, fetcher?: typeof fetch): Promise<CfHostname | null> {
  try {
    return parseHostname(await call(cfg, "GET", `/custom_hostnames/${encodeURIComponent(id)}`, undefined, fetcher));
  } catch (err) {
    if (err instanceof CfError && err.status === 404) return null;
    throw err;
  }
}

/** Delete a hostname (and revoke its certificate). One Cloudflare no longer has counts as deleted. */
export async function deleteCustomHostname(cfg: SaasConfig, id: string, fetcher?: typeof fetch): Promise<void> {
  try {
    await call(cfg, "DELETE", `/custom_hostnames/${encodeURIComponent(id)}`, undefined, fetcher);
  } catch (err) {
    if (err instanceof CfError && err.status === 404) return;
    throw err;
  }
}

/** One page (1-based, 50 a page) of the zone's custom hostnames, and how many pages there are. */
export async function listCustomHostnames(cfg: SaasConfig, page: number, fetcher?: typeof fetch): Promise<{ hostnames: CfHostname[]; totalPages: number }> {
  const info = { totalPages: 1 };
  const result = await call(cfg, "GET", `/custom_hostnames?page=${Math.max(1, Math.floor(page))}&per_page=50`, undefined, fetcher, info);
  const hostnames = (Array.isArray(result) ? result : []).map(parseHostname).filter((h): h is CfHostname => h !== null);
  return { hostnames, totalPages: info.totalPages };
}
