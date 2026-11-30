-- Custom domains (lib/custom-domains.ts, routes/domains.ts, routes/custom-host.ts):
-- a Pro account serves its pages at its own subdomain, e.g. share.yourco.com.
-- Each hostname is a Cloudflare for SaaS custom hostname on the aired.sh zone
-- (lib/cf-saas.ts). Ownership is proven only by Cloudflare's own checks
-- (the TXT record or the CNAME): a row serves pages only once Cloudflare
-- reports the hostname and its certificate active.
CREATE TABLE custom_domains (
  -- 'dom_' + random.
  id TEXT PRIMARY KEY,
  -- The account. NULL only while status = 'removing' after the account was
  -- deleted: the cron deletes the Cloudflare hostname, then the row.
  user_id INTEGER,
  -- Lowercase ASCII, IDNs in punycode, no trailing dot (lib/custom-domains.ts
  -- normalizeHostname). One hostname belongs to one account.
  hostname TEXT NOT NULL UNIQUE,
  -- Cloudflare's custom hostname id; NULL until the create call returns.
  cf_id TEXT,
  -- pending (waiting for DNS), active (serving), failed (Cloudflare gave up
  -- or blocked it), moved (was active, DNS no longer points here) or
  -- removing (being deleted at Cloudflare). Only active serves pages.
  status TEXT NOT NULL,
  -- Cloudflare's own words, for the dashboard: hostname status, certificate status.
  cf_status TEXT,
  ssl_status TEXT,
  -- JSON: the DNS records to add, [{type, name, value}].
  records TEXT NOT NULL DEFAULT '[]',
  -- JSON: Cloudflare's verification errors, [string].
  errors TEXT NOT NULL DEFAULT '[]',
  -- The page served at the domain's root, or NULL (the root answers 404).
  default_page_id TEXT,
  -- Unix milliseconds.
  created_at INTEGER NOT NULL,
  checked_at INTEGER,
  verified_at INTEGER
);

CREATE INDEX custom_domains_user ON custom_domains (user_id) WHERE user_id IS NOT NULL;
-- The cron's queue: pending and removing rows, least recently checked first.
CREATE INDEX custom_domains_check ON custom_domains (status, checked_at);

-- Paths on a domain that show a page: share.yourco.com/<path> -> page.
CREATE TABLE custom_domain_paths (
  domain_id TEXT NOT NULL,
  -- Lowercase slug, [a-z0-9-], 1 to 64 characters.
  path TEXT NOT NULL,
  page_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (domain_id, path)
);

-- Detach a page's paths when it is deleted or changes hands.
CREATE INDEX custom_domain_paths_page ON custom_domain_paths (page_id);
