-- Team workspaces, members, invites, groups and page shares (Phases 8–11).
-- Additive only: new tables and one new nullable column. No existing row is
-- rewritten, so a rollback restores code and loses nothing.
--
-- Every account has a personal workspace. It has no row here: it is the set
-- of pages with owner_id = that user and workspace_id NULL, which is every
-- page that exists today. That is the "migration" of existing pages: they
-- are already in their owner's personal workspace, with no behaviour change
-- (the master plan's Phase 8 decision: derive the personal workspace from
-- owner_id instead of rewriting every record).
--
-- A team workspace's pages have workspace_id = workspaces.id and
-- owner_id = -workspaces.id: the workspace is the owner. User ids are always
-- positive, so no person's id ever equals a team page's owner_id and every
-- older "ownerId === user.id" check fails closed for team pages. Who may do
-- what on them is decided in one place (lib/workspace-access.ts).

CREATE TABLE workspaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Lowercase letters, digits and dashes; what `aired workspace use <slug>` takes.
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- 'team' while it may publish as a team; 'lapsed' when billing ends.
  plan TEXT NOT NULL DEFAULT 'team',
  -- 'month' | 'year' | NULL (not billed yet).
  billing_interval TEXT,
  -- Editor seats bought beyond the 5 the flat price includes.
  extra_seats INTEGER NOT NULL DEFAULT 0,
  -- The billing contact. Can't leave, be demoted or be removed.
  primary_owner_id INTEGER NOT NULL,
  -- Unix milliseconds.
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);

-- One row per person per team workspace. Never hard-deleted, so audit rows
-- and pages.created_by still resolve; removal sets status 'removed'.
CREATE TABLE workspace_members (
  workspace_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  -- 'owner' (made the workspace), 'invite' (email), 'link'.
  source TEXT NOT NULL,
  invited_by INTEGER,
  joined_at INTEGER NOT NULL,
  removed_at INTEGER,
  PRIMARY KEY (workspace_id, user_id)
) WITHOUT ROWID;
CREATE INDEX workspace_members_user ON workspace_members (user_id) WHERE status = 'active';

-- Email and link invites. Only a SHA-256 of the token is stored; every
-- invite works once (accepted_at) and expires.
CREATE TABLE workspace_invites (
  id TEXT PRIMARY KEY,
  workspace_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('email', 'link')),
  -- Lowercased; NULL for a link invite.
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by INTEGER,
  revoked_at INTEGER
);
CREATE INDEX workspace_invites_ws ON workspace_invites (workspace_id) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Hand-made groups ("Design"): share a page with the group once.
CREATE TABLE workspace_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (workspace_id, name)
);

CREATE TABLE workspace_group_members (
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
) WITHOUT ROWID;
CREATE INDEX workspace_group_members_user ON workspace_group_members (user_id);

-- Who a page is shared with, at which level. grantee is a user id, a group
-- id or a workspace id (as text), or a lowercased email for a guest.
CREATE TABLE page_shares (
  page_id TEXT NOT NULL,
  grantee_type TEXT NOT NULL CHECK (grantee_type IN ('user', 'group', 'workspace', 'email')),
  grantee TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('view', 'comment', 'edit', 'full')),
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- Unix ms; guest shares expire (30 days by default). NULL: never.
  expires_at INTEGER,
  PRIMARY KEY (page_id, grantee_type, grantee)
) WITHOUT ROWID;
CREATE INDEX page_shares_grantee ON page_shares (grantee_type, grantee);

-- Append-only record of workspace changes, written in the same batch as the
-- change. Shown later (Business); recorded from day one.
CREATE TABLE workspace_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  actor_id INTEGER,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail TEXT
);
CREATE INDEX workspace_audit_ws ON workspace_audit (workspace_id, at DESC);

-- Who published a team page. owner_id is the workspace; this is the person.
-- NULL on every page from before (personal pages: the owner published them).
ALTER TABLE pages ADD COLUMN created_by INTEGER;
