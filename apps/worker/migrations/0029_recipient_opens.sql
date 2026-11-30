-- "See who opened it" (lib/opens.ts, lib/opens-store.ts, routes/opens.ts).
-- Owner-only data: nothing here is ever shown to a viewer, and rows of a
-- page go when it's deleted or changes owner, and with the owner's account.

-- Recipient links: one named link per person a page is sent to. token is the
-- ?r= part of /p/<id>?r=<token>: 12 random letters and digits, also the link's
-- id in the API. A revoked link (revoked_at) still opens the page but stops
-- counting, like any unknown token: the page id is in the link, so blocking
-- it would only break the link, not protect the page (PIN or "only these
-- people" do that). Unix ms.
CREATE TABLE recipient_links (
  page_id TEXT NOT NULL,
  token TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (page_id, token)
) WITHOUT ROWID;
CREATE INDEX recipient_links_owner ON recipient_links (owner_id);

-- Opens: one row per page load that ran in a real browser and stayed visible
-- for at least OPEN_MIN_MS (the open beacon, lib/open-beacon.ts). Bots, link
-- unfurlers, headless browsers and the page's owner never get the beacon.
--   load_id    random per page load; no cookie, never reused on another load or page
--   recipient  'l:<token>' a recipient link, 'e:<email>' an "only these people"
--              visitor's confirmed email, '' anyone else
--   ms         visible time on the page; slides JSON {"<n>": ms} for decks
--   country    CF-IPCountry; device desktop|mobile|tablet|other
--   limited    1 when the browser sent Do Not Track or Global Privacy Control:
--              the open counts, but no time, slides, country or device are kept
--   updates    beacons after the open, capped per load (OPEN_UPDATES_PER_LOAD)
-- Never the IP address, the user agent or a cookie. Kept 90 days.
CREATE TABLE page_opens (
  page_id TEXT NOT NULL,
  load_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  opened_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  ms INTEGER NOT NULL DEFAULT 0,
  slides TEXT,
  country TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  limited INTEGER NOT NULL DEFAULT 0,
  updates INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (page_id, load_id)
) WITHOUT ROWID;
CREATE INDEX page_opens_page ON page_opens (page_id, opened_at);
CREATE INDEX page_opens_recipient ON page_opens (page_id, recipient, last_at);
CREATE INDEX page_opens_owner ON page_opens (owner_id);
CREATE INDEX page_opens_time ON page_opens (opened_at);

-- "Email me when it's opened". scope '' is the whole page, else one recipient
-- ('l:<token>' or 'e:<email>'). mode 'first' fires once (fired_at), on the
-- first open after it was set; 'every' on each new visit. digest 1 (set for
-- the whole page): at most one email for the page an hour.
CREATE TABLE open_alerts (
  page_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  mode TEXT NOT NULL,
  digest INTEGER NOT NULL DEFAULT 0,
  fired_at INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, scope)
) WITHOUT ROWID;
CREATE INDEX open_alerts_owner ON open_alerts (owner_id);

-- Opens whose alert is waiting to be sent. The cron sends once the visit has
-- gone quiet, so the email can say how long it lasted and which slides were
-- seen, and folds a page's waiting opens into one email. not_before: when the
-- page is next worth looking at (its visit still going, or its email window
-- still closed), so pages that have to wait don't hold up pages that are due.
CREATE TABLE open_alert_queue (
  page_id TEXT NOT NULL,
  load_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  queued_at INTEGER NOT NULL,
  not_before INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (page_id, load_id)
) WITHOUT ROWID;
CREATE INDEX open_alert_queue_time ON open_alert_queue (not_before, queued_at);
