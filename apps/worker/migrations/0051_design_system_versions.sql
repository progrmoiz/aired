-- Design system history (lib/ds-versions.ts, routes/ds-versions.ts): every
-- change to a design system is a numbered version the owner can list, diff,
-- view and restore. A restore makes a new version, so history only grows.
--
-- owner_id / workspace_id: the system's owner, an account or a team
-- workspace (lib/kit-owner.ts); exactly one is set.
--
-- One row per version, holding a whole snapshot of the system after that
-- change: name, slug, tokens, README, components, logo refs, share, editing
-- and `extras` (other features' manifests of R2 keys). The live state is the
-- row with current = 1.
--
--   n             1, 2, 3 ... per system, never reused while rows remain
--   snapshot      the snapshot JSON, when small; NULL when it's in R2
--   object_key    the snapshot in R2 (ds-versions/<system id>/<random>.json)
--                 when it's too big for the row; NULL otherwise
--   size          the snapshot's length in characters
--   hash          a hash of the snapshot, so a write that changed nothing
--                 makes no new version
--   files         JSON list of R2 keys this version holds: copies of its logos
--                 (ds-versions/<system id>/logos/...) and keys in extras
--   message       the optional short label sent with the change (60 chars)
--   summary       what changed from the version before, in plain words
--   by_user_id    the account that made the change
--   by_name       who, as shown: the display name or email, or an API key's label
--   via           how: dashboard, CLI, MCP · <client>, API, or a caller's
--                 own label starting with "CI"
--   restored_from the version this one copied, for a restore
--   keep_until    unix ms after which hourly housekeeping may drop it (the
--                 plan's days, lib/version-limits.ts); set when replaced
-- Unix ms. Rows go with their system (deleteSystem) or account
-- (deleteOwnerKits), and housekeeping removes any left behind.
CREATE TABLE design_system_versions (
  system_id TEXT NOT NULL,
  owner_id INTEGER,
  workspace_id TEXT,
  n INTEGER NOT NULL,
  current INTEGER NOT NULL DEFAULT 0,
  snapshot TEXT,
  object_key TEXT,
  size INTEGER NOT NULL,
  hash TEXT NOT NULL,
  files TEXT,
  message TEXT,
  summary TEXT,
  by_user_id INTEGER,
  by_name TEXT,
  via TEXT,
  restored_from INTEGER,
  created_at INTEGER NOT NULL,
  keep_until INTEGER,
  PRIMARY KEY (system_id, n),
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
);

-- At most one live version per system, even with two writes at once.
CREATE UNIQUE INDEX design_system_versions_current ON design_system_versions (system_id) WHERE current = 1;
CREATE INDEX design_system_versions_owner ON design_system_versions (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX design_system_versions_workspace ON design_system_versions (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX design_system_versions_keep ON design_system_versions (keep_until) WHERE keep_until IS NOT NULL;

-- Who changed the system last, how and why: JSON {by, at, via, note}, set on
-- every change that makes a version. NULL until the first one.
ALTER TABLE brand_kits ADD COLUMN last_change TEXT;
-- Where the system is edited: 'page' (the dashboard, the API, agents) or
-- 'code' (kept in a repository: the dashboard is read-only, and API and
-- agent writes need sync: true, which a code-sync tool sends).
ALTER TABLE brand_kits ADD COLUMN editing TEXT NOT NULL DEFAULT 'page';
