-- Custom domains (lib/custom-domains.ts, routes/domains.ts, routes/custom-host.ts):
-- a Pro account serves its pages at its own subdomain, e.g. share.yourco.com.
--
-- Each row is one account's claim on a hostname, with its own TXT token.
-- Several accounts may claim the same hostname; the first whose TXT record
-- (_aired.<hostname>) holds its token wins it, and only then is the hostname
-- added at Cloudflare for SaaS (lib/cf-saas.ts). It serves pages once
-- Cloudflare also reports the hostname and its certificate active. So an
-- unverified claim never blocks the real owner, and a CNAME left pointing
-- at aired proves nothing on its own.
CREATE TABLE custom_domains (
  -- 'dom_' + random.
  id TEXT PRIMARY KEY,
  -- The account. NULL only while status = 'removing' after the account was
  -- deleted: the cron deletes the Cloudflare hostname, then the row.
  user_id INTEGER,
  -- Lowercase ASCII, IDNs in punycode, no trailing dot (lib/custom-domains.ts
  -- normalizeHostname).
  hostname TEXT NOT NULL,
  -- This claim's proof: the TXT record _aired.<hostname> must hold
  -- 'aired-domain-verification=<token>'.
  verify_token TEXT NOT NULL,
  -- Cloudflare's custom hostname id, once this claim won the hostname.
  cf_id TEXT,
  -- pending (waiting for DNS), active (serving), failed (Cloudflare gave up,
  -- or another account proved the domain first), moved (was active, DNS no
  -- longer points here), suspended (an operator stopped it) or removing
  -- (being deleted at Cloudflare). Only active serves pages.
  status TEXT NOT NULL,
  -- When status last changed, for expiring moved and failed rows.
  status_at INTEGER NOT NULL,
  -- Cloudflare's own words, for the dashboard: hostname status, certificate status.
  cf_status TEXT,
  ssl_status TEXT,
  -- JSON: the DNS records to add, [{type, name, value, purpose}].
  records TEXT NOT NULL DEFAULT '[]',
  -- JSON: what's wrong, for the dashboard, [string].
  errors TEXT NOT NULL DEFAULT '[]',
  -- The page served at the domain's root, or NULL (the root answers 404).
  default_page_id TEXT,
  -- Unix milliseconds.
  created_at INTEGER NOT NULL,
  checked_at INTEGER,
  -- When the TXT record last proved this claim. Set: this row holds the
  -- hostname. Cleared when the domain goes moved or failed, so coming back
  -- needs the TXT again.
  verified_at INTEGER,
  -- When the cron found the owner's plan no longer includes custom domains.
  lapsed_at INTEGER,
  -- An operator's suspension (routes/admin.ts), and why.
  suspended_at INTEGER,
  suspended_reason TEXT
);

-- One claim per account per hostname.
CREATE UNIQUE INDEX custom_domains_claim ON custom_domains (hostname, user_id) WHERE user_id IS NOT NULL;
-- One holder per hostname: the claim that proved it (or is at Cloudflare).
CREATE UNIQUE INDEX custom_domains_holder ON custom_domains (hostname) WHERE cf_id IS NOT NULL OR verified_at IS NOT NULL;
CREATE INDEX custom_domains_user ON custom_domains (user_id) WHERE user_id IS NOT NULL;
-- The cron's queue, least recently checked first.
CREATE INDEX custom_domains_check ON custom_domains (status, checked_at);
CREATE INDEX custom_domains_cf ON custom_domains (cf_id) WHERE cf_id IS NOT NULL;

-- Every hostname aired asked Cloudflare to create, written before the call.
-- The hourly reconcile (lib/custom-domains.ts reconcileOrphans) only ever
-- deletes Cloudflare hostnames listed here that no domain holds, never one
-- someone added to the zone by hand. A row goes once aired deleted it there.
CREATE TABLE custom_hostname_ledger (
  hostname TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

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
