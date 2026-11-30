/**
 * Custom domains: a Pro account serves its pages at its own subdomain, e.g.
 * share.yourco.com/<path> or share.yourco.com/<page-id>.
 *
 * A row is one account's claim on a hostname, with its own token. The
 * customer adds two DNS records: a CNAME to customers.aired.sh and the TXT
 * record _aired.<hostname> = aired-domain-verification=<token>.
 *   1. Several accounts may claim the same hostname. The first whose TXT
 *      record holds its token wins it (D1's holder index lets only one), and
 *      only then is the hostname added at Cloudflare for SaaS (lib/cf-saas.ts).
 *      The others' claims fail. So an unverified claim never blocks the real
 *      owner, and a CNAME left pointing at aired proves nothing on its own.
 *   2. It serves pages once Cloudflare also reports the hostname and its
 *      certificate active (Cloudflare's own check of the CNAME).
 *   3. If it goes moved or failed, the proof is cleared: coming back needs
 *      the TXT again. Moved, failed and lapsed domains are removed after a
 *      while; so are claims that never verify (PENDING_DAYS).
 * The request's Host header never proves anything: it only picks which
 * active domain's pages to look up (routes/custom-host.ts).
 *
 * Imports only lib/cf-saas.ts (and tldts, lazily), so tests load it directly.
 */
import {
  CF_DUPLICATE_HOSTNAME,
  CfError,
  createCustomHostname,
  deleteCustomHostname,
  getCustomHostname,
  listCustomHostnames,
  type CfHostname,
  type SaasConfig,
} from "./cf-saas.ts";

export type DomainStatus = "pending" | "active" | "failed" | "moved" | "suspended" | "removing";

export type DnsRecord = { type: "CNAME" | "TXT"; name: string; value: string; purpose: "routing" | "ownership" | "certificate" };

export type DomainRow = {
  id: string;
  userId: number | null;
  hostname: string;
  verifyToken: string;
  cfId: string | null;
  status: DomainStatus;
  statusAt: number;
  cfStatus: string | null;
  sslStatus: string | null;
  records: DnsRecord[];
  errors: string[];
  defaultPageId: string | null;
  createdAt: number;
  checkedAt: number | null;
  verifiedAt: number | null;
  lapsedAt: number | null;
  suspendedAt: number | null;
  suspendedReason: string | null;
};

/** Claims that haven't proved their TXT in this long are removed, and so are domains at Cloudflare that never went live (cron). */
export const PENDING_DAYS = 3;
/** Moved or failed domains at Cloudflare are removed after this long. */
export const GONE_DAYS = 14;
/** Domains whose owner's plan stopped including them are removed after this long. */
export const LAPSED_DAYS = 30;
/** Open claims one hostname can have at once. */
export const MAX_CLAIMS = 10;
/** Paths one domain can map. */
export const MAX_PATHS = 500;
/** How often the dashboard's or CLI's status check may ask Cloudflare again. */
export const CHECK_MIN_MS = 10_000;
/** A claim that just won is being added at Cloudflare: removing it waits this long. */
export const CLAIM_BUSY_MS = 60_000;

const DAY = 86_400_000;

// ---------------------------------------------------------------------------
// Hostnames

export type HostnameCheck = { ok: true; hostname: string } | { ok: false; reason: string };

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** Hosts aired itself answers on, which nobody may add: the site's host and every subdomain of it. */
export function ownZones(siteHost: string, extra: string[] = []): string[] {
  const zones = new Set(["aired.sh", "aired.page", siteHost.toLowerCase().replace(/:\d+$/, ""), ...extra.map((h) => h.toLowerCase().replace(/:\d+$/, ""))]);
  return [...zones].filter((z) => z !== "");
}

const isUnder = (host: string, zone: string): boolean => host === zone || host.endsWith(`.${zone}`);

/**
 * Lowercase ASCII, IDNs in punycode, no trailing dot, or why not.
 * Takes a bare hostname; a leading https:// and a trailing slash are
 * forgiven. Refuses ports, paths, IP addresses, localhost and single-label
 * names. Whether it's an apex (no subdomain) needs the public suffix list:
 * see checkHostname.
 */
export function normalizeHostname(raw: unknown): HostnameCheck {
  if (typeof raw !== "string") return { ok: false, reason: "Send the hostname as a string, like share.yourco.com." };
  let s = raw.trim();
  if (s.length === 0 || s.length > 300) return { ok: false, reason: "Send a hostname like share.yourco.com." };
  s = s.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  // Anything that would make it more than a hostname: a port, path, query, userinfo or wildcard.
  if (/[\s/\\?#@:*%\[\]]/.test(s)) return { ok: false, reason: "Send just the hostname, like share.yourco.com: no port, path or wildcard." };
  let host: string;
  try {
    host = new URL(`http://${s}`).hostname;
  } catch {
    return { ok: false, reason: "That isn't a valid hostname." };
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (host.length === 0 || host.length > 253) return { ok: false, reason: "That isn't a valid hostname." };
  if (host.startsWith("[") || /^[0-9.]+$/.test(host) || /^0x/i.test(host)) return { ok: false, reason: "IP addresses can't be custom domains. Use a hostname like share.yourco.com." };
  const labels = host.split(".");
  if (labels.some((l) => !LABEL.test(l))) return { ok: false, reason: "That isn't a valid hostname." };
  if (labels.length < 3) return { ok: false, reason: "Use a subdomain, like share.yourco.com. Apex domains (yourco.com) aren't supported." };
  const tld = labels[labels.length - 1]!;
  if (/^[0-9]+$/.test(tld)) return { ok: false, reason: "IP addresses can't be custom domains. Use a hostname like share.yourco.com." };
  if (labels.includes("localhost") || ["local", "localhost", "internal", "test", "example", "invalid", "home", "lan", "arpa"].includes(tld)) {
    return { ok: false, reason: "That hostname isn't on the public internet." };
  }
  return { ok: true, hostname: host };
}

type GetDomain = (host: string) => { domain: string | null; isIp: boolean | null; publicSuffix: string | null; isIcann: boolean | null };
let tldtsParse: GetDomain | null = null;
async function parseHost(host: string): Promise<ReturnType<GetDomain>> {
  if (tldtsParse === null) {
    const mod = await import("tldts");
    tldtsParse = (h) => mod.parse(h, { allowPrivateDomains: false });
  }
  return tldtsParse(host);
}

/** normalizeHostname, then the rules that need the site's host and the public suffix list. */
export async function checkHostname(raw: unknown, siteHost: string, extraZones: string[] = []): Promise<HostnameCheck> {
  const n = normalizeHostname(raw);
  if (!n.ok) return n;
  const host = n.hostname;
  for (const zone of ownZones(siteHost, extraZones)) {
    if (isUnder(host, zone)) return { ok: false, reason: `${zone} and its subdomains can't be custom domains.` };
  }
  if (isUnder(host, "workers.dev") || isUnder(host, "pages.dev")) return { ok: false, reason: "That hostname belongs to Cloudflare. Use your own domain." };
  const p = await parseHost(host);
  if (p.isIp === true) return { ok: false, reason: "IP addresses can't be custom domains. Use a hostname like share.yourco.com." };
  if (p.domain === null || p.publicSuffix === null || p.isIcann !== true) return { ok: false, reason: "That hostname isn't under a public domain." };
  if (p.domain === host) return { ok: false, reason: "Use a subdomain, like share.yourco.com. Apex domains (yourco.com) aren't supported." };
  return { ok: true, hostname: host };
}

// ---------------------------------------------------------------------------
// Paths

const PATH = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** A mapped path: a lowercase slug, 1 to 64 characters. A leading slash is forgiven. */
export function normalizePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
  return PATH.test(s) ? s : null;
}

/** A page id as aired makes them (packages/core generateId): letters and digits. */
export const isPageId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(s);

// ---------------------------------------------------------------------------
// Status and records

const FAILED_HOST = new Set(["blocked", "pending_blocked", "test_blocked", "test_failed"]);
const GONE_HOST = new Set(["moved", "deleted", "pending_deletion"]);
const FAILED_SSL = new Set(["initializing_timed_out", "validation_timed_out", "issuance_timed_out", "deployment_timed_out", "expired", "deleted", "deactivating", "inactive"]);

/**
 * What Cloudflare's answer makes of a domain. Pending until both the
 * hostname and its certificate are active. A domain that was active keeps
 * serving through certificate renewals; it stops if Cloudflare says the
 * DNS moved away, blocked it, or its certificate lapsed.
 */
export function statusFrom(prev: DomainStatus, cf: Pick<CfHostname, "status" | "sslStatus">): "pending" | "active" | "failed" | "moved" {
  if (FAILED_HOST.has(cf.status)) return "failed";
  if (GONE_HOST.has(cf.status)) return prev === "active" || prev === "moved" ? "moved" : "pending";
  if (cf.sslStatus !== null && FAILED_SSL.has(cf.sslStatus)) return prev === "active" ? "moved" : "failed";
  if (cf.status === "active" && cf.sslStatus === "active") return "active";
  if (prev === "active" && cf.status === "active") return "active";
  return "pending";
}

/** The TXT record that proves a claim. */
export const proofRecord = (hostname: string, token: string) => ({ name: `_aired.${hostname}`, value: `aired-domain-verification=${token}` });

/** The records to show: the CNAME, this claim's TXT, and any certificate TXT Cloudflare asks for. */
export function recordsFor(cfg: Pick<SaasConfig, "cnameTarget">, hostname: string, token: string, cf: CfHostname | null = null): DnsRecord[] {
  const proof = proofRecord(hostname, token);
  return [
    { type: "CNAME", name: hostname, value: cfg.cnameTarget, purpose: "routing" },
    { type: "TXT", name: proof.name, value: proof.value, purpose: "ownership" },
    ...(cf?.dcvTxt ?? []).map((r) => ({ type: "TXT" as const, name: r.name, value: r.value, purpose: "certificate" as const })),
  ];
}

/** Looks a TXT record up; null when the lookup itself failed (try again later). */
export type TxtLookup = (name: string) => Promise<string[] | null>;

/** TXT lookups over Cloudflare's DNS-over-HTTPS, no cache. */
export function dohTxt(fetcher: typeof fetch = fetch): TxtLookup {
  return async (name) => {
    try {
      const res = await fetcher(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { Status?: number; Answer?: Array<{ type?: number; data?: string }> };
      // NXDOMAIN is an answer: no record.
      if (body.Status === 3) return [];
      if (body.Status !== 0) return null;
      return (body.Answer ?? [])
        .filter((a) => a.type === 16 && typeof a.data === "string")
        .map((a) => (a.data as string).replace(/"\s*"/g, "").replace(/^"|"$/g, ""));
    } catch {
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// D1

type DbRow = {
  id: string;
  user_id: number | null;
  hostname: string;
  verify_token: string;
  cf_id: string | null;
  status: string;
  status_at: number;
  cf_status: string | null;
  ssl_status: string | null;
  records: string;
  errors: string;
  default_page_id: string | null;
  created_at: number;
  checked_at: number | null;
  verified_at: number | null;
  lapsed_at: number | null;
  suspended_at: number | null;
  suspended_reason: string | null;
};

const COLUMNS =
  "id, user_id, hostname, verify_token, cf_id, status, status_at, cf_status, ssl_status, records, errors, default_page_id, created_at, checked_at, verified_at, lapsed_at, suspended_at, suspended_reason";
const STATUSES: DomainStatus[] = ["pending", "active", "failed", "moved", "suspended", "removing"];

function jsonArray<T>(s: string): T[] {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function fromDb(r: DbRow): DomainRow {
  return {
    id: r.id,
    userId: r.user_id,
    hostname: r.hostname,
    verifyToken: r.verify_token,
    cfId: r.cf_id,
    status: (STATUSES as string[]).includes(r.status) ? (r.status as DomainStatus) : "pending",
    statusAt: r.status_at,
    cfStatus: r.cf_status,
    sslStatus: r.ssl_status,
    records: jsonArray<DnsRecord>(r.records),
    errors: jsonArray<string>(r.errors),
    defaultPageId: r.default_page_id,
    createdAt: r.created_at,
    checkedAt: r.checked_at,
    verifiedAt: r.verified_at,
    lapsedAt: r.lapsed_at,
    suspendedAt: r.suspended_at,
    suspendedReason: r.suspended_reason,
  };
}

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
export const newDomainId = (): string => "dom_" + hex(12);
const newToken = (): string => hex(16);

async function rowById(db: D1Database, id: string): Promise<DomainRow | null> {
  const r = await db.prepare(`SELECT ${COLUMNS} FROM custom_domains WHERE id = ?`).bind(id).first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The account's domains, oldest first (being-removed ones left out). */
export async function listDomains(db: D1Database, userId: number): Promise<DomainRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM custom_domains WHERE user_id = ? AND status != 'removing' ORDER BY created_at, id`)
    .bind(userId)
    .all<DbRow>();
  return results.map(fromDb);
}

/** One of the account's domains by hostname, or null. */
export async function getDomain(db: D1Database, userId: number, hostname: string): Promise<DomainRow | null> {
  const r = await db
    .prepare(`SELECT ${COLUMNS} FROM custom_domains WHERE user_id = ? AND hostname = ? AND status != 'removing'`)
    .bind(userId, hostname)
    .first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The hostname's holder (the claim that proved it), whoever it belongs to. For operators. */
export async function holderOf(db: D1Database, hostname: string): Promise<DomainRow | null> {
  const r = await db
    .prepare(`SELECT ${COLUMNS} FROM custom_domains WHERE hostname = ? AND (cf_id IS NOT NULL OR verified_at IS NOT NULL)`)
    .bind(hostname)
    .first<DbRow>();
  return r === null ? null : fromDb(r);
}

/** The domain a request's host names, only while it serves pages. */
export async function activeDomainForHost(db: D1Database, hostname: string): Promise<DomainRow | null> {
  const r = await db
    .prepare(
      `SELECT ${COLUMNS} FROM custom_domains WHERE hostname = ? AND status = 'active' AND user_id IS NOT NULL
         AND cf_id IS NOT NULL AND verified_at IS NOT NULL AND suspended_at IS NULL`,
    )
    .bind(hostname)
    .first<DbRow>();
  return r === null ? null : fromDb(r);
}

export async function pathsFor(db: D1Database, domainId: string): Promise<Array<{ path: string; pageId: string }>> {
  const { results } = await db
    .prepare("SELECT path, page_id FROM custom_domain_paths WHERE domain_id = ? ORDER BY path")
    .bind(domainId)
    .all<{ path: string; page_id: string }>();
  return results.map((r) => ({ path: r.path, pageId: r.page_id }));
}

export async function pageForPath(db: D1Database, domainId: string, path: string): Promise<string | null> {
  const r = await db.prepare("SELECT page_id FROM custom_domain_paths WHERE domain_id = ? AND path = ?").bind(domainId, path).first<{ page_id: string }>();
  return r?.page_id ?? null;
}

/** Whether the page is a live page of this account (pages, the source of truth). */
export async function ownsLivePage(db: D1Database, userId: number, pageId: string, now: number): Promise<boolean> {
  const r = await db
    .prepare("SELECT 1 AS x FROM pages WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
    .bind(pageId, userId, now)
    .first<{ x: number }>();
  return r !== null;
}

/** Map a path to a page; false when the domain already has MAX_PATHS other paths. */
export async function setPath(db: D1Database, domainId: string, path: string, pageId: string, now: number): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT INTO custom_domain_paths (domain_id, path, page_id, created_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM custom_domain_paths WHERE domain_id = ? AND path = ?)
          OR (SELECT COUNT(*) FROM custom_domain_paths WHERE domain_id = ?) < ?
       ON CONFLICT (domain_id, path) DO UPDATE SET page_id = excluded.page_id, created_at = excluded.created_at`,
    )
    .bind(domainId, path, pageId, now, domainId, path, domainId, MAX_PATHS)
    .run();
  return r.meta.changes > 0;
}

export async function removePath(db: D1Database, domainId: string, path: string): Promise<boolean> {
  const r = await db.prepare("DELETE FROM custom_domain_paths WHERE domain_id = ? AND path = ?").bind(domainId, path).run();
  return r.meta.changes > 0;
}

export async function setDefaultPage(db: D1Database, domainId: string, pageId: string | null): Promise<void> {
  await db.prepare("UPDATE custom_domains SET default_page_id = ? WHERE id = ? AND status != 'removing'").bind(pageId, domainId).run();
}

// ---------------------------------------------------------------------------
// The work

export type AddResult =
  | { ok: true; domain: DomainRow }
  | { ok: false; reason: "limit" | "taken" | "yours" | "removing" | "crowded" };

/**
 * A new claim, in D1 only (Cloudflare hears of it once its TXT proves it).
 * One statement checks the plan's count, that nobody holds the hostname,
 * and that it hasn't MAX_CLAIMS open claims; the claim index refuses a
 * second claim by the same account.
 */
export async function addDomain(db: D1Database, cfg: Pick<SaasConfig, "cnameTarget">, userId: number, hostname: string, limit: number, now: number): Promise<AddResult> {
  const id = newDomainId();
  const token = newToken();
  const claimed = await db
    .prepare(
      `INSERT INTO custom_domains (id, user_id, hostname, verify_token, status, status_at, records, errors, created_at)
       SELECT ?, ?, ?, ?, 'pending', ?, ?, '[]', ?
       WHERE (SELECT COUNT(*) FROM custom_domains WHERE user_id = ? AND status != 'removing') < ?
         AND NOT EXISTS (SELECT 1 FROM custom_domains WHERE hostname = ? AND (cf_id IS NOT NULL OR verified_at IS NOT NULL))
         AND (SELECT COUNT(*) FROM custom_domains WHERE hostname = ?) < ?
       ON CONFLICT DO NOTHING`,
    )
    .bind(id, userId, hostname, token, now, JSON.stringify(recordsFor(cfg, hostname, token)), now, userId, limit, hostname, hostname, MAX_CLAIMS)
    .run();
  if (claimed.meta.changes === 1) return { ok: true, domain: (await rowById(db, id))! };
  const mine = await db.prepare("SELECT status FROM custom_domains WHERE hostname = ? AND user_id = ?").bind(hostname, userId).first<{ status: string }>();
  if (mine !== null) return { ok: false, reason: mine.status === "removing" ? "removing" : "yours" };
  const holder = await db
    .prepare("SELECT status FROM custom_domains WHERE hostname = ? AND (cf_id IS NOT NULL OR verified_at IS NOT NULL)")
    .bind(hostname)
    .first<{ status: string }>();
  if (holder !== null) return { ok: false, reason: holder.status === "removing" ? "removing" : "taken" };
  const claims = await db.prepare("SELECT COUNT(*) AS n FROM custom_domains WHERE hostname = ?").bind(hostname).first<{ n: number }>();
  if ((claims?.n ?? 0) >= MAX_CLAIMS) return { ok: false, reason: "crowded" };
  return { ok: false, reason: "limit" };
}

const TXT_MISSING = "Waiting for the TXT record: add it as shown. It proves the domain is yours.";
const TXT_LOOKUP_FAILED = "Couldn't look the TXT record up just now. It's checked again in a few minutes.";
const LOST = "Another aired account proved this domain first. If it's yours, remove it there, then add it here again.";
const CF_GONE = "Cloudflare no longer has this hostname. Remove it and add it again.";
const CF_REFUSED = "Cloudflare didn't accept the domain yet. It's tried again in a few minutes.";

type Deps = { fetcher?: typeof fetch; txt?: TxtLookup };

async function txtProves(row: Pick<DomainRow, "hostname" | "verifyToken">, deps: Deps): Promise<boolean | null> {
  const proof = proofRecord(row.hostname, row.verifyToken);
  const found = await (deps.txt ?? dohTxt(deps.fetcher))(proof.name);
  return found === null ? null : found.includes(proof.value);
}

async function setErrors(db: D1Database, row: DomainRow, errors: string[], now: number, status: DomainStatus = row.status): Promise<DomainRow> {
  await db
    .prepare("UPDATE custom_domains SET errors = ?, checked_at = ?, status = ?, status_at = ? WHERE id = ? AND status NOT IN ('removing', 'suspended')")
    .bind(JSON.stringify(errors), now, status, status === row.status ? row.statusAt : now, row.id)
    .run();
  return { ...row, errors, checkedAt: now, status, statusAt: status === row.status ? row.statusAt : now };
}

/**
 * Where a domain stands, saved. A claim not holding the hostname yet checks
 * its TXT, and if it proves it, wins the hostname and adds it at
 * Cloudflare. A holder asks Cloudflare; going moved or failed clears its
 * proof, and coming back needs the TXT again.
 */
export async function refreshDomain(db: D1Database, cfg: SaasConfig, row: DomainRow, now: number, deps: Deps = {}): Promise<DomainRow> {
  if (row.status === "removing" || row.status === "suspended") return row;

  if (row.cfId === null) {
    // Winning, or won and being added at Cloudflare by another request: leave it.
    if (row.verifiedAt !== null) return row;
    const proven = await txtProves(row, deps);
    if (proven !== true) return setErrors(db, row, [proven === null ? TXT_LOOKUP_FAILED : TXT_MISSING], now, row.status === "failed" ? "pending" : row.status);
    // Win the hostname: the holder index lets only one claim have verified_at.
    let won: D1Result;
    try {
      won = await db
        .prepare("UPDATE custom_domains SET verified_at = ?, status = 'pending', status_at = ?, errors = '[]', checked_at = ? WHERE id = ? AND cf_id IS NULL AND verified_at IS NULL AND status IN ('pending', 'failed')")
        .bind(now, now, now, row.id)
        .run();
    } catch {
      return setErrors(db, row, [LOST], now, "failed");
    }
    if (won.meta.changes !== 1) return (await rowById(db, row.id)) ?? row;
    // The other claims on it lose.
    await db
      .prepare("UPDATE custom_domains SET status = 'failed', status_at = ?, errors = ? WHERE hostname = ? AND id != ? AND cf_id IS NULL AND verified_at IS NULL AND status IN ('pending', 'failed')")
      .bind(now, JSON.stringify([LOST]), row.hostname, row.id)
      .run();
    let cf: CfHostname;
    try {
      // Written first, so a hostname this call leaves behind is known to be aired's (reconcileOrphans).
      await db.prepare("INSERT INTO custom_hostname_ledger (hostname, created_at) VALUES (?, ?) ON CONFLICT (hostname) DO UPDATE SET created_at = excluded.created_at").bind(row.hostname, now).run();
      cf = await createCustomHostname(cfg, row.hostname, deps.fetcher);
    } catch (err) {
      // Let go of the hostname, to try again later. A duplicate is an orphan the cron's reconcile removes.
      await db.prepare("UPDATE custom_domains SET verified_at = NULL, errors = ? WHERE id = ? AND cf_id IS NULL").bind(JSON.stringify([CF_REFUSED]), row.id).run();
      console.error("custom hostname create failed", { id: row.id, duplicate: err instanceof CfError && err.code === CF_DUPLICATE_HOSTNAME, err: err instanceof Error ? err.message : String(err) });
      return { ...row, errors: [CF_REFUSED], checkedAt: now };
    }
    // Only if the claim is still this one, unremoved (an account deletion or a remove may have come in meanwhile).
    const saved = await db
      .prepare(
        `UPDATE custom_domains SET cf_id = ?, cf_status = ?, ssl_status = ?, records = ?, checked_at = ?
         WHERE id = ? AND cf_id IS NULL AND verified_at = ? AND status = 'pending' AND user_id IS NOT NULL`,
      )
      .bind(cf.id, cf.status, cf.sslStatus, JSON.stringify(recordsFor(cfg, row.hostname, row.verifyToken, cf)), now, row.id, now)
      .run()
      .catch(() => ({ meta: { changes: 0 } }));
    if (saved.meta.changes !== 1) {
      if (await deleteCustomHostname(cfg, cf.id, deps.fetcher).then(() => true, (err) => (console.error("orphan custom hostname delete failed", { id: cf.id, err: String(err) }), false))) {
        await forgetHostname(db, row.hostname);
      }
      await db.prepare("UPDATE custom_domains SET verified_at = NULL WHERE id = ? AND cf_id IS NULL").bind(row.id).run().catch(() => undefined);
      return (await rowById(db, row.id)) ?? { ...row, status: "removing" };
    }
    return applyCloudflare(db, cfg, { ...row, cfId: cf.id, verifiedAt: now, status: "pending", statusAt: now }, cf, now, deps);
  }

  const cf = await getCustomHostname(cfg, row.cfId, deps.fetcher);
  if (cf === null) {
    await db
      .prepare("UPDATE custom_domains SET status = 'failed', status_at = ?, verified_at = NULL, errors = ?, checked_at = ? WHERE id = ? AND cf_id = ? AND status NOT IN ('removing', 'suspended')")
      .bind(row.status === "failed" ? row.statusAt : now, JSON.stringify([CF_GONE]), now, row.id, row.cfId)
      .run();
    return { ...row, status: "failed", verifiedAt: null, errors: [CF_GONE], checkedAt: now };
  }
  return applyCloudflare(db, cfg, row, cf, now, deps);
}

async function applyCloudflare(db: D1Database, cfg: SaasConfig, row: DomainRow, cf: CfHostname, now: number, deps: Deps): Promise<DomainRow> {
  let status: DomainStatus = statusFrom(row.status, cf);
  let verifiedAt = row.verifiedAt;
  const errors = [...cf.errors];
  // The proof doesn't outlive the DNS: coming back needs the TXT again.
  if (status === "moved" || status === "failed") verifiedAt = null;
  if (status === "active" && verifiedAt === null) {
    const proven = await txtProves(row, deps);
    if (proven === true) verifiedAt = now;
    else {
      status = row.status === "moved" ? "moved" : "pending";
      errors.unshift(proven === null ? TXT_LOOKUP_FAILED : TXT_MISSING);
    }
  }
  const statusAt = status === row.status ? row.statusAt : now;
  const records = recordsFor(cfg, row.hostname, row.verifyToken, cf);
  await db
    .prepare(
      `UPDATE custom_domains SET status = ?, status_at = ?, cf_status = ?, ssl_status = ?, records = ?, errors = ?, checked_at = ?, verified_at = ?
       WHERE id = ? AND cf_id = ? AND status NOT IN ('removing', 'suspended')`,
    )
    .bind(status, statusAt, cf.status, cf.sslStatus, JSON.stringify(records), JSON.stringify(errors.slice(0, 10)), now, verifiedAt, row.id, row.cfId)
    .run();
  return { ...row, status, statusAt, cfStatus: cf.status, sslStatus: cf.sslStatus, records, errors: errors.slice(0, 10), checkedAt: now, verifiedAt };
}

/** Whether a remove must wait: the claim just won and is being added at Cloudflare. */
export const removalBusy = (row: Pick<DomainRow, "cfId" | "verifiedAt">, now: number): boolean =>
  row.cfId === null && row.verifiedAt !== null && now - row.verifiedAt < CLAIM_BUSY_MS;

/**
 * Stop serving at once (status removing, its paths gone), then delete it at
 * Cloudflare and the row. If Cloudflare can't be reached the row stays
 * 'removing' and the cron finishes the job. True when fully removed.
 */
export async function removeDomain(db: D1Database, cfg: SaasConfig | null, row: Pick<DomainRow, "id" | "cfId">, fetcher?: typeof fetch): Promise<boolean> {
  await db.batch([
    db.prepare("UPDATE custom_domains SET status = 'removing', default_page_id = NULL WHERE id = ?").bind(row.id),
    db.prepare("DELETE FROM custom_domain_paths WHERE domain_id = ?").bind(row.id),
  ]);
  return finishRemoval(db, cfg, row, fetcher);
}

async function finishRemoval(db: D1Database, cfg: SaasConfig | null, row: Pick<DomainRow, "id" | "cfId">, fetcher?: typeof fetch): Promise<boolean> {
  if (row.cfId !== null) {
    if (cfg === null) return false;
    try {
      await deleteCustomHostname(cfg, row.cfId, fetcher);
    } catch (err) {
      console.error("custom hostname delete failed", { id: row.id, err: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }
  const gone = await db.prepare("DELETE FROM custom_domains WHERE id = ? AND status = 'removing' RETURNING hostname").bind(row.id).first<{ hostname: string }>();
  if (row.cfId !== null && gone !== null) await forgetHostname(db, gone.hostname);
  return true;
}

/** Off the ledger once aired deleted it at Cloudflare, unless another row holds it there now. */
async function forgetHostname(db: D1Database, hostname: string): Promise<void> {
  await db
    .prepare("DELETE FROM custom_hostname_ledger WHERE hostname = ? AND NOT EXISTS (SELECT 1 FROM custom_domains WHERE hostname = ? AND (cf_id IS NOT NULL OR verified_at IS NOT NULL))")
    .bind(hostname, hostname)
    .run()
    .catch(() => undefined);
}

/**
 * An operator stops a domain for abuse (routes/admin.ts): it stops serving
 * at once and leaves Cloudflare, but the row stays, holding the hostname,
 * so its account can't remove and add it again. Only an operator's removal
 * frees it.
 */
export async function suspendDomain(db: D1Database, cfg: SaasConfig | null, row: Pick<DomainRow, "id" | "cfId">, reason: string, now: number, fetcher?: typeof fetch): Promise<{ cloudflare: boolean }> {
  await db
    .prepare("UPDATE custom_domains SET status = 'suspended', status_at = ?, suspended_at = ?, suspended_reason = ?, verified_at = COALESCE(verified_at, ?) WHERE id = ?")
    .bind(now, now, reason.slice(0, 300), now, row.id)
    .run();
  if (row.cfId === null) return { cloudflare: true };
  if (cfg === null) return { cloudflare: false };
  try {
    await deleteCustomHostname(cfg, row.cfId, fetcher);
    await db.prepare("UPDATE custom_domains SET cf_id = NULL WHERE id = ? AND status = 'suspended'").bind(row.id).run();
    return { cloudflare: true };
  } catch (err) {
    console.error("suspended custom hostname delete failed", { id: row.id, err: String(err) });
    return { cloudflare: false };
  }
}

export type CronResult = { checked: number; activated: number; removed: number; expired: number; pruned: number; orphans: number };

export type CronDeps = Deps & {
  batch?: number;
  /** Whether the owner's plan still includes custom domains; unknown (a failed read) counts as yes. */
  planAllows?: (userId: number) => Promise<boolean>;
  /** Reconcile Cloudflare's hostnames with D1 this run (default: the first run after each hour). */
  reconcile?: boolean;
};

/**
 * The cron (every 5 minutes): tidy D1, expire what never verified or went
 * away, finish removals, check claims and domains (a few a run, least
 * recently checked first), and once an hour delete Cloudflare hostnames no
 * row knows about. Off without the Cloudflare secrets, apart from the D1
 * tidy-up.
 */
export async function runDomainChecks(db: D1Database, cfg: SaasConfig | null, now: number, deps: CronDeps = {}): Promise<CronResult> {
  const out: CronResult = { checked: 0, activated: 0, removed: 0, expired: 0, pruned: 0, orphans: 0 };
  const batch = deps.batch ?? 10;

  // Paths and default pages whose page is gone or isn't the domain owner's any more.
  const pruned = await db.batch([
    db.prepare(
      `DELETE FROM custom_domain_paths WHERE rowid IN (
         SELECT p.rowid FROM custom_domain_paths p JOIN custom_domains d ON d.id = p.domain_id
         LEFT JOIN pages g ON g.id = p.page_id
         WHERE g.id IS NULL OR g.deleted_at IS NOT NULL OR g.owner_id IS NOT d.user_id LIMIT 200)`,
    ),
    db.prepare(
      `UPDATE custom_domains SET default_page_id = NULL WHERE default_page_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM pages g WHERE g.id = custom_domains.default_page_id AND g.deleted_at IS NULL AND g.owner_id = custom_domains.user_id)`,
    ),
  ]);
  out.pruned = pruned.reduce((n, r) => n + Number((r as { meta?: { changes?: number } }).meta?.changes ?? 0), 0);

  // A win whose Cloudflare call never came back: let go of the hostname (an orphan at Cloudflare is reconciled below).
  await db
    .prepare("UPDATE custom_domains SET verified_at = NULL WHERE cf_id IS NULL AND verified_at IS NOT NULL AND verified_at < ? AND status IN ('pending', 'failed')")
    .bind(now - 10 * 60_000)
    .run();
  // Claims that never proved their TXT: nothing at Cloudflare, so just the row.
  const unproven = await db
    .prepare("DELETE FROM custom_domains WHERE cf_id IS NULL AND verified_at IS NULL AND status IN ('pending', 'failed') AND created_at < ?")
    .bind(now - PENDING_DAYS * DAY)
    .run();
  out.expired += unproven.meta.changes;
  // Removing rows with nothing at Cloudflare.
  await db.prepare("DELETE FROM custom_domains WHERE status = 'removing' AND cf_id IS NULL").run();

  if (cfg === null) return out;

  // At Cloudflare but never live, moved or failed too long, or the plan lapsed too long ago: removed.
  const stale = await db
    .prepare(
      `SELECT id, cf_id FROM custom_domains WHERE cf_id IS NOT NULL AND (
         (status = 'pending' AND status_at < ?) OR (status IN ('moved', 'failed') AND status_at < ?) OR (lapsed_at IS NOT NULL AND lapsed_at < ?)
       ) AND status NOT IN ('removing', 'suspended') LIMIT ?`,
    )
    .bind(now - PENDING_DAYS * DAY, now - GONE_DAYS * DAY, now - LAPSED_DAYS * DAY, batch)
    .all<{ id: string; cf_id: string }>();
  for (const r of stale.results) {
    if (await removeDomain(db, cfg, { id: r.id, cfId: r.cf_id }, deps.fetcher)) out.expired++;
  }

  const removing = await db
    .prepare("SELECT id, cf_id FROM custom_domains WHERE status = 'removing' ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?")
    .bind(batch)
    .all<{ id: string; cf_id: string | null }>();
  for (const r of removing.results) {
    if (await finishRemoval(db, cfg, { id: r.id, cfId: r.cf_id }, deps.fetcher)) out.removed++;
    else await db.prepare("UPDATE custom_domains SET checked_at = ? WHERE id = ?").bind(now, r.id).run();
  }

  // Suspended domains whose Cloudflare delete failed: try again, so they stop routing here.
  const suspended = await db
    .prepare("SELECT id, cf_id FROM custom_domains WHERE status = 'suspended' AND cf_id IS NOT NULL LIMIT ?")
    .bind(batch)
    .all<{ id: string; cf_id: string }>();
  for (const r of suspended.results) {
    try {
      await deleteCustomHostname(cfg, r.cf_id, deps.fetcher);
      await db.prepare("UPDATE custom_domains SET cf_id = NULL WHERE id = ? AND status = 'suspended' AND cf_id = ?").bind(r.id, r.cf_id).run();
      out.removed++;
    } catch (err) {
      console.error("suspended custom hostname delete failed", { id: r.id, err: String(err) });
    }
  }

  const due = await db
    .prepare(
      `SELECT ${COLUMNS} FROM custom_domains
       WHERE user_id IS NOT NULL AND (
         (status = 'pending' AND (checked_at IS NULL OR checked_at < ?))
         OR (status IN ('active', 'moved') AND (checked_at IS NULL OR checked_at < ?))
         OR (status = 'failed' AND cf_id IS NOT NULL AND (checked_at IS NULL OR checked_at < ?)))
       ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?`,
    )
    .bind(now - 60_000, now - DAY, now - DAY, batch)
    .all<DbRow>();
  for (const r of due.results) {
    const row = fromDb(r);
    try {
      const next = await refreshDomain(db, cfg, row, now, deps);
      out.checked++;
      if (next.status === "active" && row.status !== "active") out.activated++;
      if (deps.planAllows !== undefined && row.userId !== null && row.cfId !== null) {
        const allows = await deps.planAllows(row.userId).catch(() => true);
        if (!allows && row.lapsedAt === null) await db.prepare("UPDATE custom_domains SET lapsed_at = ? WHERE id = ?").bind(now, row.id).run();
        if (allows && row.lapsedAt !== null) await db.prepare("UPDATE custom_domains SET lapsed_at = NULL WHERE id = ?").bind(row.id).run();
      }
    } catch (err) {
      // Cloudflare unreachable: try this one again next time.
      await db.prepare("UPDATE custom_domains SET checked_at = ? WHERE id = ?").bind(now, row.id).run();
      console.error("custom domain check failed", { id: row.id, err: err instanceof Error ? err.message : String(err) });
    }
  }

  if (deps.reconcile ?? new Date(now).getUTCMinutes() < 5) out.orphans = await reconcileOrphans(db, cfg, now, deps.fetcher);
  return out;
}

/**
 * Cloudflare hostnames no row knows about (a crash between Cloudflare's
 * answer and D1, say) block their name for good. One page of the zone's
 * custom hostnames a run, in turn: any aired created (custom_hostname_ledger),
 * not in the last 30 minutes, whose id no row holds and whose name no row is
 * adding right now, is deleted. Hostnames someone added by hand are never touched.
 */
export async function reconcileOrphans(db: D1Database, cfg: SaasConfig, now: number, fetcher?: typeof fetch): Promise<number> {
  const state = await db.prepare("SELECT cursor FROM sweep_state WHERE name = 'custom_hostnames'").first<{ cursor: string | null }>();
  const page = Math.max(1, Number(state?.cursor ?? "1") || 1);
  const { hostnames, totalPages } = await listCustomHostnames(cfg, page, fetcher);
  let deleted = 0;
  for (const h of hostnames) {
    if (h.createdAt === null || now - h.createdAt < 30 * 60_000) continue;
    // Only hostnames aired itself asked for; never one an operator added to the zone.
    const ours = await db.prepare("SELECT 1 AS x FROM custom_hostname_ledger WHERE hostname = ?").bind(h.hostname).first<{ x: number }>();
    if (ours === null) continue;
    const known = await db
      .prepare("SELECT 1 AS x FROM custom_domains WHERE cf_id = ? OR (hostname = ? AND cf_id IS NULL AND verified_at IS NOT NULL)")
      .bind(h.id, h.hostname)
      .first<{ x: number }>();
    if (known !== null) continue;
    try {
      await deleteCustomHostname(cfg, h.id, fetcher);
      await forgetHostname(db, h.hostname);
      deleted++;
      console.error("orphan custom hostname deleted", { hostname: h.hostname });
    } catch (err) {
      console.error("orphan custom hostname delete failed", { err: String(err) });
    }
  }
  const next = page >= totalPages ? 1 : page + 1;
  await db
    .prepare("INSERT INTO sweep_state (name, cursor, updated_at) VALUES ('custom_hostnames', ?, ?) ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at")
    .bind(String(next), now)
    .run();
  return deleted;
}

// ---------------------------------------------------------------------------
// Output

const STATUS_TEXT: Record<DomainStatus, string> = {
  pending: "Waiting for DNS. Add the records below; it usually takes a few minutes, sometimes up to a day.",
  active: "Live. Your pages open at this domain.",
  failed: "Not verified. Check the records below.",
  moved: "The DNS records no longer point at aired, so pages aren't served here. Put them back.",
  suspended: "Suspended by aired. Pages aren't served here. Contact support.",
  removing: "Being removed.",
};

/** A domain as the API, CLI, MCP and dashboard see it. */
export function domainOut(d: DomainRow, paths?: Array<{ path: string; pageId: string }>) {
  const base = `https://${d.hostname}`;
  return {
    id: d.id,
    hostname: d.hostname,
    status: d.status,
    status_text: STATUS_TEXT[d.status],
    url: base,
    cloudflare: { hostname_status: d.cfStatus, certificate_status: d.sslStatus },
    records: d.records,
    errors: d.errors,
    default_page_id: d.defaultPageId,
    ...(paths === undefined ? {} : { paths: paths.map((p) => ({ path: p.path, page_id: p.pageId, url: `${base}/${p.path}` })) }),
    created_at: new Date(d.createdAt).toISOString(),
    checked_at: d.checkedAt === null ? null : new Date(d.checkedAt).toISOString(),
    verified_at: d.verifiedAt === null ? null : new Date(d.verifiedAt).toISOString(),
    ...(d.status === "suspended" ? { suspended_reason: d.suspendedReason } : {}),
  };
}
