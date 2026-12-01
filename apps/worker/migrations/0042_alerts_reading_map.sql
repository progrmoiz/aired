-- Alerts beyond email (lib/alert-*.ts, routes/alerts.ts) and the reading map
-- (lib/reading-map.ts). Owner-only data, deleted with the owner's account.

-- Where an account's alerts go besides email: a Slack incoming webhook or any
-- https endpoint (Zapier, Make, n8n, your own server). Pro.
--   id          'ch_' + 16 random letters/digits
--   kind        'slack' | 'webhook'
--   sealed      the URL, and for webhooks the signing secret, AES-GCM sealed
--               with SOURCES_KEY (lib/source-secrets.ts, the channel id as
--               additional data). Never handed back.
--   url_hint    what the dashboard shows: host and the last few characters
--   events      comma list: page.opened, comment.created, response.created, page.accepted
--   status      'active' | 'paused' (by the owner, or after repeated failures)
--   failures    failed attempts in a row; reset by a success or a resume
-- Unix ms.
CREATE TABLE alert_channels (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  sealed TEXT NOT NULL,
  url_hint TEXT NOT NULL,
  events TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  paused_reason TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_success_at INTEGER,
  last_failure_at INTEGER
);
CREATE INDEX alert_channels_owner ON alert_channels (owner_id);

-- Events waiting to be delivered to a channel, one row per channel. Retried
-- with backoff (lib/alert-limits.ts DELIVERY_BACKOFF_MS) until delivered or
-- out of attempts. next_at doubles as a lease while an attempt is running.
CREATE TABLE alert_outbox (
  id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, id)
) WITHOUT ROWID;
CREATE INDEX alert_outbox_due ON alert_outbox (next_at);
CREATE INDEX alert_outbox_owner ON alert_outbox (owner_id);

-- Recent delivery attempts, for the dashboard: the newest DELIVERIES_KEPT per
-- channel. status is the HTTP status (0: no answer); error is our own words,
-- never the endpoint's body.
CREATE TABLE alert_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  event TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  status INTEGER NOT NULL,
  error TEXT,
  ms INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX alert_deliveries_channel ON alert_deliveries (channel_id, id);
CREATE INDEX alert_deliveries_owner ON alert_deliveries (owner_id);

-- The daily or weekly digest email: who opened what. Free. Off until turned
-- on. hour (0-23) and weekday (0 Sunday … 6) in timezone (IANA, default UTC);
-- next_at is when the next one is due.
CREATE TABLE digest_settings (
  owner_id INTEGER PRIMARY KEY,
  frequency TEXT NOT NULL,
  hour INTEGER NOT NULL DEFAULT 8,
  weekday INTEGER NOT NULL DEFAULT 1,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  next_at INTEGER,
  last_sent_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX digest_settings_due ON digest_settings (frequency, next_at);

-- The reading map: for one counted open (page_opens row, same page and load),
-- which sections of the page it reached and the time on each. One row per page
-- load, rewritten by its beacons: the browser sums the time, no raw events are
-- kept. Only for opens that aren't limited (Do Not Track / GPC), only while the
-- owner is on Pro. Goes when its page_opens row goes (housekeeping).
--   kind         'h' headings, 's' <section>s, 'b' viewport-height bands
--   outline      JSON array of section titles as the browser saw them ('b': [])
--   outline_key  hash of kind + titles, to pick the outline most visits agree on
--   ms           JSON array, ms per section; -1 for a section never reached
CREATE TABLE page_reading (
  page_id TEXT NOT NULL,
  load_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  outline TEXT NOT NULL,
  outline_key TEXT NOT NULL,
  ms TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, load_id)
) WITHOUT ROWID;
CREATE INDEX page_reading_owner ON page_reading (owner_id);
