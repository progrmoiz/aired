/**
 * Custom domains: a Pro account serves its pages at its own subdomain, e.g.
 * share.yourco.com/<path> or share.yourco.com/<page-id>.
 *
 * Each hostname is a Cloudflare for SaaS custom hostname (lib/cf-saas.ts).
 * The customer adds two DNS records: a CNAME to customers.aired.sh and a TXT
 * record with Cloudflare's ownership token. A domain serves pages only once
 *   1. Cloudflare reports the hostname and its certificate active, and
 *   2. the first time, the TXT record holds the token Cloudflare issued for
 *      this row. Cloudflare also accepts a CNAME alone as proof, so without
 *      this a CNAME left pointing at aired after its owner removed the domain
 *      would let anyone claim it.
 * The request's Host header never proves anything: it only picks which
 * active domain's pages to look up (routes/custom-host.ts).
 *
 * One hostname belongs to one account (UNIQUE in D1). Pending domains that
 * never verify are removed after PENDING_DAYS, so nobody can squat one.
 *
 * Imports only lib/cf-saas.ts (and tldts, lazily), so tests load it directly.
 */
import {
  CF_DUPLICATE_HOSTNAME,
  CfError,
  createCustomHostname,
  deleteCustomHostname,
  getCustomHostname,
  type CfHostname,
  type SaasConfig,
} from "./cf-saas.ts";

export type DomainStatus = "pending" | "active" | "failed" | "moved" | "removing";

export type DnsRecord = { type: "CNAME" | "TXT"; name: string; value: string; purpose: "routing" | "ownership" | "certificate" };

export type DomainRow = {
  id: string;
  userId: number | null;
  hostname: string;
  cfId: string | null;
  status: DomainStatus;
  cfStatus: string | null;
  sslStatus: string | null;
  records: DnsRecord[];
  errors: string[];
  defaultPageId: string | null;
  createdAt: number;
  checkedAt: number | null;
  verifiedAt: number | null;
};

/** Pending domains that haven't verified in this long are removed (cron). */
export const PENDING_DAYS = 7;
/** Paths one domain can map. */
export const MAX_PATHS = 500;
/** How often the dashboard's or CLI's status check may ask Cloudflare again. */
export const CHECK_MIN_MS = 10_000;

// ---------------------------------------------------------------------------
// Hostnames

export type HostnameCheck = { ok: true; hostname: string } | { ok: false; reason: string };

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** Hosts aired itself answers on, which nobody may add: the site's host and every subdomain of it. */
export function ownZones(siteHost: string): string[] {
  const zones = new Set(["aired.sh", siteHost.toLowerCase().replace(/:\d+$/, "")]);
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
export async function checkHostname(raw: unknown, siteHost: string): Promise<HostnameCheck> {
  const n = normalizeHostname(raw);
  if (!n.ok) return n;
  const host = n.hostname;
  for (const zone of ownZones(siteHost)) {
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
// Status

const FAILED_HOST = new Set(["blocked", "pending_blocked", "test_blocked", "test_failed"]);
const GONE_HOST = new Set(["moved", "deleted", "pending_deletion"]);
const FAILED_SSL = new Set(["initializing_timed_out", "validation_timed_out", "issuance_timed_out", "deployment_timed_out", "expired", "deleted", "deactivating", "inactive"]);

/**
 * What Cloudflare's answer makes of a domain. Pending until both the
 * hostname and its certificate are active. A domain that was active keeps
 * serving through certificate renewals; it stops if Cloudflare says the
 * DNS moved away, blocked it, or its certificate lapsed.
 */
export function statusFrom(prev: DomainStatus, cf: Pick<CfHostname, "status" | "sslStatus">): Exclude<DomainStatus, "removing"> {
  if (FAILED_HOST.has(cf.status)) return "failed";
  if (GONE_HOST.has(cf.status)) return prev === "active" || prev === "moved" ? "moved" : "pending";
  if (cf.sslStatus !== null && FAILED_SSL.has(cf.sslStatus)) return prev === "active" ? "moved" : "failed";
  if (cf.status === "active" && cf.sslStatus === "active") return "active";
  if (prev === "active" && cf.status === "active") return "active";
  return "pending";
}

/** The records to show: the CNAME, Cloudflare's ownership TXT, and any certificate TXT it asks for. */
export function recordsFor(cfg: Pick<SaasConfig, "cnameTarget">, hostname: string, cf: CfHostname | null, prev: DnsRecord[] = []): DnsRecord[] {
  const out: DnsRecord[] = [{ type: "CNAME", name: hostname, value: cfg.cnameTarget, purpose: "routing" }];
  const ownership = cf?.ownershipTxt ?? null;
  // Cloudflare can stop returning the token after activation: keep the one we showed.
  const keep = prev.find((r) => r.purpose === "ownership") ?? null;
  if (ownership !== null) out.push({ type: "TXT", name: ownership.name, value: ownership.value, purpose: "ownership" });
  else if (keep !== null) out.push(keep);
  for (const r of cf?.dcvTxt ?? []) out.push({ type: "TXT", name: r.name, value: r.value, purpose: "certificate" });
  return out;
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
  cf_id: string | null;
  status: string;
  cf_status: string | null;
  ssl_status: string | null;
  records: string;
  errors: string;
  default_page_id: string | null;
  created_at: number;
  checked_at: number | null;
  verified_at: number | null;
};

const COLUMNS = "id, user_id, hostname, cf_id, status, cf_status, ssl_status, records, errors, default_page_id, created_at, checked_at, verified_at";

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
    cfId: r.cf_id,
    status: (["pending", "active", "failed", "moved", "removing"].includes(r.status) ? r.status : "pending") as DomainStatus,
    cfStatus: r.cf_status,
    sslStatus: r.ssl_status,
    records: jsonArray<DnsRecord>(r.records),
    errors: jsonArray<string>(r.errors),
    defaultPageId: r.default_page_id,
    createdAt: r.created_at,
    checkedAt: r.checked_at,
    verifiedAt: r.verified_at,
  };
}

export function newDomainId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return "dom_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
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

/** The domain a request's host names, only while it serves pages. */
export async function activeDomainForHost(db: D1Database, hostname: string): Promise<DomainRow | null> {
  const r = await db
    .prepare(`SELECT ${COLUMNS} FROM custom_domains WHERE hostname = ? AND status = 'active' AND user_id IS NOT NULL AND verified_at IS NOT NULL`)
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

async function saveCheck(db: D1Database, id: string, next: { status: DomainStatus; cf: CfHostname | null; records: DnsRecord[]; errors: string[]; verifiedAt: number | null }, now: number): Promise<void> {
  await db
    .prepare(
      `UPDATE custom_domains SET status = ?, cf_status = ?, ssl_status = ?, records = ?, errors = ?, checked_at = ?, verified_at = ?
       WHERE id = ? AND status != 'removing'`,
    )
    .bind(next.status, next.cf?.status ?? null, next.cf?.sslStatus ?? null, JSON.stringify(next.records), JSON.stringify(next.errors.slice(0, 10)), now, next.verifiedAt, id)
    .run();
}

// ---------------------------------------------------------------------------
// The work

export type AddResult =
  | { ok: true; domain: DomainRow }
  | { ok: false; reason: "limit" | "taken" | "yours" | "removing" | "cloudflare"; message?: string };

/**
 * Claim the hostname for the account in D1 (the claim is atomic: UNIQUE
 * hostname, and the plan's count in the same statement), then add it at
 * Cloudflare. If Cloudflare refuses, the claim is undone.
 */
export async function addDomain(db: D1Database, cfg: SaasConfig, userId: number, hostname: string, limit: number, now: number, fetcher?: typeof fetch): Promise<AddResult> {
  const id = newDomainId();
  const claimed = await db
    .prepare(
      `INSERT INTO custom_domains (id, user_id, hostname, status, records, errors, created_at)
       SELECT ?, ?, ?, 'pending', '[]', '[]', ?
       WHERE (SELECT COUNT(*) FROM custom_domains WHERE user_id = ? AND status != 'removing') < ?
       ON CONFLICT (hostname) DO NOTHING`,
    )
    .bind(id, userId, hostname, now, userId, limit)
    .run();
  if (claimed.meta.changes !== 1) {
    const holder = await db.prepare("SELECT user_id, status FROM custom_domains WHERE hostname = ?").bind(hostname).first<{ user_id: number | null; status: string }>();
    if (holder === null) return { ok: false, reason: "limit" };
    if (holder.status === "removing") return { ok: false, reason: "removing" };
    return { ok: false, reason: holder.user_id === userId ? "yours" : "taken" };
  }
  let cf: CfHostname;
  try {
    cf = await createCustomHostname(cfg, hostname, fetcher);
  } catch (err) {
    await db.prepare("DELETE FROM custom_domains WHERE id = ? AND cf_id IS NULL").bind(id).run();
    if (err instanceof CfError && err.code === CF_DUPLICATE_HOSTNAME) return { ok: false, reason: "taken" };
    return { ok: false, reason: "cloudflare", message: err instanceof Error ? err.message : String(err) };
  }
  const records = recordsFor(cfg, hostname, cf);
  // Never active straight from the create call: the first check confirms the TXT record.
  const status = statusFrom("pending", cf) === "failed" ? "failed" : "pending";
  try {
    await db
      .prepare("UPDATE custom_domains SET cf_id = ?, status = ?, cf_status = ?, ssl_status = ?, records = ?, errors = ?, checked_at = ? WHERE id = ?")
      .bind(cf.id, status, cf.status, cf.sslStatus, JSON.stringify(records), JSON.stringify(cf.errors), now, id)
      .run();
  } catch (err) {
    // Don't leave a hostname at Cloudflare that no row knows about: it would block the name for good.
    await deleteCustomHostname(cfg, cf.id, fetcher).catch(() => undefined);
    await db.prepare("DELETE FROM custom_domains WHERE id = ?").bind(id).run().catch(() => undefined);
    throw err;
  }
  const row = await db.prepare(`SELECT ${COLUMNS} FROM custom_domains WHERE id = ?`).bind(id).first<DbRow>();
  return { ok: true, domain: fromDb(row!) };
}

const TXT_MISSING = "Waiting for the TXT record: add it as shown. It proves the domain is yours.";
const CF_GONE = "Cloudflare no longer has this hostname. Remove it and add it again.";

/**
 * Ask Cloudflare where the domain stands and save it. The first activation
 * also needs the ownership TXT record to hold this row's token.
 */
export async function refreshDomain(db: D1Database, cfg: SaasConfig, row: DomainRow, now: number, deps: { fetcher?: typeof fetch; txt?: TxtLookup } = {}): Promise<DomainRow> {
  if (row.status === "removing" || row.cfId === null) return row;
  const cf = await getCustomHostname(cfg, row.cfId, deps.fetcher);
  if (cf === null) {
    const next = { status: "failed" as const, cf: null, records: row.records, errors: [CF_GONE], verifiedAt: row.verifiedAt };
    await saveCheck(db, row.id, next, now);
    return { ...row, status: "failed", errors: [CF_GONE], checkedAt: now };
  }
  const records = recordsFor(cfg, row.hostname, cf, row.records);
  let status = statusFrom(row.status, cf);
  const errors = [...cf.errors];
  let verifiedAt = row.verifiedAt;
  if (status === "active" && verifiedAt === null) {
    const want = records.find((r) => r.purpose === "ownership") ?? null;
    const found = want === null ? null : await (deps.txt ?? dohTxt(deps.fetcher))(want.name);
    if (want !== null && found !== null && found.includes(want.value)) {
      verifiedAt = now;
    } else {
      status = "pending";
      errors.unshift(TXT_MISSING);
    }
  }
  await saveCheck(db, row.id, { status, cf, records, errors, verifiedAt }, now);
  return { ...row, status, cfStatus: cf.status, sslStatus: cf.sslStatus, records, errors: errors.slice(0, 10), checkedAt: now, verifiedAt };
}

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
  await db.prepare("DELETE FROM custom_domains WHERE id = ? AND status = 'removing'").bind(row.id).run();
  return true;
}

export type CronResult = { checked: number; activated: number; removed: number; expired: number; pruned: number };

/**
 * The cron (every 5 minutes): finish removals, expire pending domains past
 * PENDING_DAYS, check pending ones (a few a run, least recently checked
 * first), re-check active ones daily, and drop paths and default pages of
 * pages that are gone or changed owner. Off without the Cloudflare secrets,
 * apart from the D1 tidy-up.
 */
export async function runDomainChecks(db: D1Database, cfg: SaasConfig | null, now: number, deps: { fetcher?: typeof fetch; txt?: TxtLookup; batch?: number } = {}): Promise<CronResult> {
  const out: CronResult = { checked: 0, activated: 0, removed: 0, expired: 0, pruned: 0 };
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

  // Claims whose create call never came back (no Cloudflare id after 10 minutes).
  await db.prepare("DELETE FROM custom_domains WHERE cf_id IS NULL AND status = 'pending' AND created_at < ?").bind(now - 10 * 60_000).run();

  if (cfg === null) return out;

  // Pending (or failed) too long: removed, so nobody squats a hostname.
  const stale = await db
    .prepare("SELECT id, cf_id FROM custom_domains WHERE status IN ('pending', 'failed') AND verified_at IS NULL AND created_at < ? LIMIT ?")
    .bind(now - PENDING_DAYS * 86_400_000, batch)
    .all<{ id: string; cf_id: string | null }>();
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

  const due = await db
    .prepare(
      `SELECT ${COLUMNS} FROM custom_domains
       WHERE cf_id IS NOT NULL AND (
         (status = 'pending' AND (checked_at IS NULL OR checked_at < ?))
         OR (status IN ('active', 'moved') AND (checked_at IS NULL OR checked_at < ?)))
       ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?`,
    )
    .bind(now - 60_000, now - 86_400_000, batch)
    .all<DbRow>();
  for (const r of due.results) {
    const row = fromDb(r);
    try {
      const next = await refreshDomain(db, cfg, row, now, deps);
      out.checked++;
      if (next.status === "active" && row.status !== "active") out.activated++;
    } catch (err) {
      // Cloudflare unreachable: try this one again next time.
      await db.prepare("UPDATE custom_domains SET checked_at = ? WHERE id = ?").bind(now, row.id).run();
      console.error("custom domain check failed", { id: row.id, err: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Output

const STATUS_TEXT: Record<DomainStatus, string> = {
  pending: "Waiting for DNS. Add the records below; it usually takes a few minutes, sometimes up to a day.",
  active: "Live. Your pages open at this domain.",
  failed: "Cloudflare couldn't verify this domain. Check the records, then remove it and add it again.",
  moved: "The CNAME no longer points at aired, so pages aren't served here. Put the record back.",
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
  };
}
