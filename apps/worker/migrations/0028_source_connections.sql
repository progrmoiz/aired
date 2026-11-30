-- OAuth connections for mcp data sources (lib/source-connections.ts): an
-- owner signs in to a remote MCP server once, and their mcp sources on that
-- server use the connection (config.connection) to call it as them.
--
-- One row per connection: one principal's credential for one server.
--   owner_id: the account that manages it (and whose pages use it).
--   principal_kind, principal_id: whose account at the MCP server the
--     tokens are. Today always ('owner', the owner's user id): sources run
--     as their page's owner. Kept apart from owner_id so a later per-viewer
--     mode can add ('viewer', <viewer key>) rows without reshaping this table.
--   server: the MCP server's address as the owner gave it.
--   origin: its origin. The tokens are only ever sent there (and to the
--     token endpoint found at sign-in, to refresh them).
--   status: pending (sign-in started, not finished), ok, or reconnect (a
--     refresh failed: the owner signs in again).
--   client_ref: the shared client registration it signed in with
--     (source_oauth_clients.id), or NULL for a client id the owner brought
--     (then kept in secrets).
--   secrets: AES-GCM ciphertext (lib/source-secrets.ts, the connection id
--     as additional data) of the tokens and token endpoint. Never returned
--     by the API.
--   flow_state: SHA-256 of a started sign-in's OAuth state (one use).
--   flow: ciphertext of that sign-in's PKCE verifier, client and endpoints,
--     and, once the server sent the browser back without the owner's aired
--     session, the tokens waiting for the owner to sign in (finish_hash:
--     SHA-256 of that one-use finish token).
--   flow_expires_at: unix ms the started sign-in stops working.
--   version: goes up on every token change, so two runs refreshing at once
--     can't both write.
--   refreshing_until: unix ms a run holds the refresh until. Another run
--     that finds the token expiring meanwhile waits for the new one instead
--     of spending the same refresh token (servers that rotate them revoke
--     the whole sign-in on reuse).
CREATE TABLE source_connections (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  principal_kind TEXT NOT NULL DEFAULT 'owner',
  principal_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'mcp_oauth',
  client_ref TEXT,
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
  refreshing_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX source_connections_owner ON source_connections (owner_id);
CREATE INDEX source_connections_principal ON source_connections (principal_kind, principal_id, origin);
CREATE UNIQUE INDEX source_connections_flow ON source_connections (flow_state) WHERE flow_state IS NOT NULL;
CREATE UNIQUE INDEX source_connections_finish ON source_connections (finish_hash) WHERE finish_hash IS NOT NULL;

-- aired's client registration with an MCP server's authorization server
-- (dynamic client registration), one per server origin and issuer, shared by
-- every sign-in to it: one app, many accounts, as with any OAuth app. Kept
-- apart from the tokens, which are per principal.
--   redirect_uri: this registration's own redirect URI,
--     <site>/connect/mcp/callback/<id>, so a code for one registration can't
--     come back as another's (the callback refuses a flow whose client
--     doesn't match the path).
--   client_id_hash: SHA-256 of the client id, so a registration answer
--     naming a client id aired already holds for another issuer is refused.
--   registration: ciphertext (the row id as additional data, bound to the
--     issuer) of { client_id, client_secret, token_auth }.
CREATE TABLE source_oauth_clients (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id_hash TEXT NOT NULL,
  registration TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX source_oauth_clients_key ON source_oauth_clients (origin, issuer);
CREATE INDEX source_oauth_clients_client ON source_oauth_clients (client_id_hash);
