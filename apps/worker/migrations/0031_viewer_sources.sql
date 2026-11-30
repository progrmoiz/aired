-- Per-viewer mcp data sources (lib/viewer-sources.ts): on a page shared with
-- named people, each viewer connects their own account at the MCP server and
-- aired calls the owner's read-only tool with that viewer's token. The rows
-- are that viewer's alone: they live here, never in page_datasets, and are
-- only ever returned to that viewer's own requests.
--
-- One row per (page, source, viewer).
--   viewer_id: the per-page viewer id (lib/viewer-identity.ts emailViewerId).
--   owner_id: the page's owner, copied so account deletion and owner changes
--     can remove the rows in one statement. The owner never reads this table
--     beyond counts.
--   email: the address the viewer confirmed at the page's gate, so a change to
--     the people list can drop viewers who are no longer on it (a domain entry
--     can't be listed one person at a time).
--   connection_id: the viewer's sign-in (source_connections, principal_kind
--     'viewer', principal_id '<page>/<source>/<viewer>'), or NULL before it's
--     finished.
--   consent: SHA-256 of what the viewer agreed to (server, tool, arguments,
--     result, transform, rows mode, scope). A run whose source no longer matches it
--     never uses the token.
--   status: pending (connecting), ok, error (last run failed) or reconnect.
--   last_error: the last failed run's message, sealed like rows (a server's
--     error text can repeat the viewer's data).
--   rows: the viewer's last good rows and their facts, AES-GCM sealed with
--     SOURCES_KEY under the viewer's principal (lib/viewer-sources.ts), so
--     the table (and D1 exports) never hold them readable. meta: unused (NULL).
--     The table is also left out of backups (lib/backup.ts).
--   version: goes up with every new set of rows.
--   lease_until: unix ms a run holds it until; host: the server's host, for
--     the per-host cap on runs at once.
--   runs_hour, runs_count: the hour (unix ms, floored) and runs in it.
--   last_used_at: the viewer last opened it; unused sign-ins are removed.
CREATE TABLE viewer_sources (
  page_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  email TEXT NOT NULL,
  connection_id TEXT,
  consent TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  rows TEXT,
  meta TEXT,
  row_count INTEGER,
  version INTEGER NOT NULL DEFAULT 0,
  last_run_at INTEGER,
  last_ok_at INTEGER,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  host TEXT NOT NULL,
  runs_hour INTEGER NOT NULL DEFAULT 0,
  runs_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, source_id, viewer_id)
);

CREATE INDEX viewer_sources_owner ON viewer_sources (owner_id);
CREATE INDEX viewer_sources_source ON viewer_sources (source_id);
CREATE INDEX viewer_sources_lease ON viewer_sources (host, lease_until) WHERE lease_until IS NOT NULL;
