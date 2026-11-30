-- OAuth connections for mcp data sources (lib/source-connections.ts): an
-- owner signs in to a remote MCP server once, and their mcp sources on that
-- server use the connection (config.connection) to call it as them.
--
-- One row per connection.
--   server: the MCP server's address as the owner gave it.
--   origin: its origin. The tokens are only ever sent there (and to the
--     token endpoint found at sign-in, to refresh them).
--   status: pending (sign-in started, not finished), ok, or reconnect (a
--     refresh failed: the owner signs in again).
--   secrets: AES-GCM ciphertext (lib/source-secrets.ts, the connection id
--     as additional data) of the tokens, client registration and token
--     endpoint. Never returned by the API.
--   flow_state: SHA-256 of a started sign-in's OAuth state (one use).
--   flow: ciphertext of that sign-in's PKCE verifier, client and endpoints,
--     and, once the server sent the browser back without the owner's aired
--     session, the tokens waiting for the owner to sign in (finish_hash:
--     SHA-256 of that one-use finish token).
--   flow_expires_at: unix ms the started sign-in stops working.
--   version: goes up on every token change, so two runs refreshing at once
--     can't both write.
CREATE TABLE source_connections (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'mcp_oauth',
  server TEXT NOT NULL,
  origin TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  secrets TEXT,
  last_error TEXT,
  flow_state TEXT,
  flow TEXT,
  flow_expires_at INTEGER,
  finish_hash TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX source_connections_owner ON source_connections (owner_id);
CREATE UNIQUE INDEX source_connections_flow ON source_connections (flow_state) WHERE flow_state IS NOT NULL;
CREATE UNIQUE INDEX source_connections_finish ON source_connections (finish_hash) WHERE finish_hash IS NOT NULL;
