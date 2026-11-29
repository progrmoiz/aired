-- Data sources (lib/source-store.ts): named feeds attached to a page that
-- aired fetches on the server with the owner's access, transforms, caches
-- and pushes to every open page (lib/page-data-write.ts).
--
-- Only pages with an owner have sources. owner_id is copied onto every row
-- so account deletion can remove them in one statement.

-- One row per source.
--   name: the dataset it writes (aired.data.get(name)), unique per page.
--   kind: url, google_sheet, airtable, notion, github, postgres_http.
--   config: the kind's settings as JSON, nothing secret in it.
--   secrets: the kind's secrets (tokens, headers, keys) as AES-GCM
--     ciphertext (lib/source-secrets.ts). Never returned by the API.
--   transform: the declarative transform as JSON, or NULL.
--   schedule: manual, 5m, 15m, hourly, daily@HH:MM, weekly@D@HH:MM (UTC).
--   stale_after: seconds; a page opened when the last good run is older
--     than this asks for a refresh. NULL: never on open.
--   next_run_at: unix ms the cron runs it next, NULL for manual (or paused).
--   lease_until: unix ms a run holds it until, so two runs never overlap.
--   fail_count: consecutive failed runs (backoff, then a pause).
--   day, day_runs: the UTC day ('2026-11-29') and the runs in it, for the
--     plan's refreshes per day.
CREATE TABLE page_sources (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  config TEXT NOT NULL,
  secrets TEXT,
  transform TEXT,
  schedule TEXT NOT NULL DEFAULT 'manual',
  stale_after INTEGER,
  paused INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER,
  lease_until INTEGER,
  last_run_at INTEGER,
  last_ok_at INTEGER,
  last_status TEXT,
  last_error TEXT,
  last_rows INTEGER,
  last_bytes INTEGER,
  last_duration_ms INTEGER,
  columns TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL DEFAULT '',
  day_runs INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX page_sources_page_name ON page_sources (page_id, name);
CREATE INDEX page_sources_owner ON page_sources (owner_id);
-- The cron's "what's due" query.
CREATE INDEX page_sources_due ON page_sources (next_run_at) WHERE next_run_at IS NOT NULL;

-- Run history, newest first per source; housekeeping keeps the last few.
--   trigger: cron, manual (API, MCP, CLI, dashboard), open (a page opened
--     with stale data) or create.
CREATE TABLE source_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  rows INTEGER,
  bytes INTEGER,
  error TEXT
);

CREATE INDEX source_runs_source ON source_runs (source_id, id DESC);
CREATE INDEX source_runs_owner ON source_runs (owner_id);

-- Per-page data settings.
--   data_panel: everyone (default), owner (only the signed-in owner sees the
--     Data button) or hidden.
--   allow_tables: 1 adds CSV/XLSX download to every <table> for viewers.
CREATE TABLE page_data_settings (
  page_id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  data_panel TEXT NOT NULL DEFAULT 'everyone',
  allow_tables INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX page_data_settings_owner ON page_data_settings (owner_id);
