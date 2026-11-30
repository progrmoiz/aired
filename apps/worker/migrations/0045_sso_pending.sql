-- Company sign-ins waiting for the person to confirm them on aired's page
-- (routes/auth-sso.ts /auth/sso/confirm). In D1, not KV, so a confirm claims
-- one exactly once (an UPDATE that only one request can win): a double
-- click can't make two accounts. Rows are deleted ten minutes after they
-- expire, as new ones go in. Additive: one new table.
CREATE TABLE sso_pending (
  id TEXT PRIMARY KEY,
  -- JSON: { workspaceId, profile, existingUserId }.
  payload TEXT NOT NULL,
  -- Unix ms.
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER
);
CREATE INDEX sso_pending_expires ON sso_pending (expires_at);
