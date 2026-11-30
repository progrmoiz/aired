-- Business features for team workspaces (Phases 12–14): company domains,
-- join requests, SSO and directory sync (SCIM) through WorkOS. The audit log
-- itself is workspace_audit (0044), recorded since Phase 8. Additive only.
--
-- Deploy order: apply after 0044 and before the code that reads it.
-- Rollback: old code ignores every table here. Turn SSO_ENABLED off first so
-- nobody is left mid sign-in.

-- Paid add-ons on a workspace, as a JSON array ("sso", "scim"). Set only by
-- billing or the operator's ADMIN_TOKEN route, like workspaces.plan.
ALTER TABLE workspaces ADD COLUMN addons TEXT;

-- Company domains. A workspace proves it owns one with a DNS TXT record.
-- Several workspaces may claim the same domain while unverified (no
-- squatting); only one can hold it verified (the unique index).
CREATE TABLE workspace_domains (
  workspace_id INTEGER NOT NULL,
  -- Lowercase, no leading @ or dot.
  domain TEXT NOT NULL,
  -- What the TXT record must say: aired-verify=<token>.
  token TEXT NOT NULL,
  verified_at INTEGER,
  -- Last time the TXT record was looked up (Unix ms).
  last_checked_at INTEGER,
  -- What people with a verified address at the domain may do: nothing, ask
  -- to join (an Admin approves), or join straight away.
  join_mode TEXT NOT NULL DEFAULT 'off' CHECK (join_mode IN ('off', 'request', 'auto')),
  join_role TEXT NOT NULL DEFAULT 'viewer' CHECK (join_role IN ('viewer', 'member')),
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, domain)
) WITHOUT ROWID;
CREATE UNIQUE INDEX workspace_domains_verified ON workspace_domains (domain) WHERE verified_at IS NOT NULL;

-- "Ask to join" from someone with a verified address at a verified domain.
CREATE TABLE workspace_join_requests (
  workspace_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- 'approved' | 'declined', with who and when; NULL while open.
  decision TEXT,
  decided_by INTEGER,
  decided_at INTEGER,
  PRIMARY KEY (workspace_id, user_id)
) WITHOUT ROWID;

-- A workspace's WorkOS organization: its SSO connection and directory.
CREATE TABLE workspace_sso (
  workspace_id INTEGER PRIMARY KEY,
  organization_id TEXT NOT NULL UNIQUE,
  -- 1: acting in this workspace needs a session that came through its SSO.
  -- Owners can always sign in another way (break-glass), and it's audited.
  enforce INTEGER NOT NULL DEFAULT 0,
  -- The role a person gets on their first SSO sign-in (JIT), when jit is 1.
  default_role TEXT NOT NULL DEFAULT 'viewer' CHECK (default_role IN ('viewer', 'member')),
  jit INTEGER NOT NULL DEFAULT 1,
  -- The WorkOS directory (SCIM) once one is connected.
  directory_id TEXT UNIQUE,
  created_at INTEGER NOT NULL
);

-- People the company's directory (SCIM) provisioned. user_id is set once
-- they have an aired account (an existing one with that verified email, or
-- their first SSO sign-in); until then the row waits.
CREATE TABLE workspace_scim_users (
  workspace_id INTEGER NOT NULL,
  directory_user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, directory_user_id)
) WITHOUT ROWID;
CREATE INDEX workspace_scim_users_email ON workspace_scim_users (email);

-- Directory group memberships, by directory ids, so they apply when the
-- person's account is linked later.
CREATE TABLE workspace_scim_group_members (
  group_id INTEGER NOT NULL,
  directory_user_id TEXT NOT NULL,
  PRIMARY KEY (group_id, directory_user_id)
) WITHOUT ROWID;

-- Groups made by hand ('manual') or synced from the directory ('scim', read-only in aired).
ALTER TABLE workspace_groups ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE workspace_groups ADD COLUMN external_id TEXT;
CREATE UNIQUE INDEX workspace_groups_external ON workspace_groups (workspace_id, external_id) WHERE external_id IS NOT NULL;

-- Directory Sync webhooks already applied (WorkOS event ids): a replayed one
-- does nothing. Pruned after 30 days.
CREATE TABLE workspace_directory_events (
  event_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE INDEX workspace_directory_events_at ON workspace_directory_events (received_at);

-- The newest event applied per directory object (a user, a group, or a
-- group:user membership), so an older event arriving late is ignored.
CREATE TABLE workspace_directory_objects (
  directory_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  event_at INTEGER NOT NULL,
  PRIMARY KEY (directory_id, object_key)
) WITHOUT ROWID;
