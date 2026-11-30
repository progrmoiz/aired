-- Closing tools on a page (lib/closing.ts, routes/closing.ts,
-- routes/closing-viewer.ts): an "Accept" button with a typed signature, a
-- book-a-call button, and "ask for name and email before viewing".
--
-- pages.closing: the owner's settings as JSON, NULL when every tool is off:
--   {"accept":{"signers":1,"show":true,"label":"Accept proposal"},
--    "cta":{"label":"Book a call","url":"https://cal.com/you"},
--    "lead":{"company":false}}
-- On the row because every KV cache record is rebuilt from it
-- (metadataFromRow), like allow_comments. Only pages in an account use it.
ALTER TABLE pages ADD COLUMN closing TEXT;

-- One row per acceptance: an acceptance record, not a legal e-signature.
--   owner_id: the page's owner when it was accepted. Lists are scoped to the
--     current owner, and account deletion removes the account's rows in one
--     statement.
--   signature: the name as the viewer typed it to sign.
--   drawn: an optional drawn signature, JSON strokes of integer points
--     ([[x,y,x,y,...],...] in a 300x100 box), never markup.
--   version: the version of the page the viewer had open (its stored HTML's
--     hash), so the record says what was accepted.
--   ip_key: an HMAC of the viewer's address keyed with the server secret
--     (lib/visitor-key.ts addressKey). The address itself is never stored.
--   statement: the exact sentence the viewer agreed to.
CREATE TABLE page_acceptances (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  signature TEXT NOT NULL,
  drawn TEXT,
  version TEXT NOT NULL,
  ip_key TEXT NOT NULL,
  statement TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX page_acceptances_email ON page_acceptances (page_id, email);
CREATE INDEX page_acceptances_page ON page_acceptances (page_id, created_at);
CREATE INDEX page_acceptances_owner ON page_acceptances (owner_id);

-- People who gave their name and email before viewing (the lead gate). One
-- row per page and email; a return visit updates last_at and visits.
-- Nothing is verified: the email is what they typed.
CREATE TABLE page_leads (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  visits INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX page_leads_email ON page_leads (page_id, email);
CREATE INDEX page_leads_page ON page_leads (page_id, created_at);
CREATE INDEX page_leads_owner ON page_leads (owner_id);

-- Clicks on the book-a-call button: at most one per page load, under the
-- same recipient key as the load's open ('' anonymous, 'l:<link>' a
-- recipient link, 'e:<email>' a confirmed or lead email), so "who opened
-- it" can say who clicked. Kept as long as opens (90 days).
CREATE TABLE page_cta_clicks (
  page_id TEXT NOT NULL,
  load_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  recipient TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  PRIMARY KEY (page_id, load_id)
);
CREATE INDEX page_cta_clicks_owner ON page_cta_clicks (owner_id);
