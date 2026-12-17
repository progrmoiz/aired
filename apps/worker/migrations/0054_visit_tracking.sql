-- How aired.sh itself is used: visits to the site's own pages and publishes
-- from its forms, as daily totals by page and where the visit came from
-- (lib/site-visit.ts, lib/site-counts.ts). Nothing about the visitor: no IP,
-- cookie, user agent, country or id, and no way to tie two rows together.
--
-- Also the AI tool a page came from, when it says so (lib/agent-name.ts), and
-- which way in a new account used (lib/signup-via.ts).
--
-- Additive: a rollback restores code, not D1.
CREATE TABLE site_counts (
  -- UTC day, YYYY-MM-DD.
  day TEXT NOT NULL,
  -- visit: arrived from outside aired.sh. publish: made a page with a form on the site.
  step TEXT NOT NULL,
  -- home, html-to-link, pricing... or other.
  page TEXT NOT NULL,
  -- google, chatgpt, a site's host, tag:x-launch, aired-page, direct, inside, unknown or other.
  source TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, step, page, source)
) WITHOUT ROWID;

-- claude-code, chatgpt, curl... NULL: it didn't say, or before this.
ALTER TABLE pages ADD COLUMN agent TEXT;
-- keep_page, terminal, connector, pro, shared_page, template, company or site. NULL: before this.
ALTER TABLE users ADD COLUMN signup_via TEXT;
