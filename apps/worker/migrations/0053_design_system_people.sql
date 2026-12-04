-- Design systems for people and teams (lib/design-people.ts,
-- lib/design-comments.ts, routes/design-systems.ts): invites by email,
-- comments on the brand book, and book view counts. Team workspaces own
-- systems through the columns 0032 and 0034 already have
-- (brand_kits.workspace_id, design_system_prefs.workspace_id).
--
-- brand_kits.share gains a third value. It was 'private' or 'link'; now:
--   private  only the owner (or, for a team's system, its members)
--   people   also the people on design_system_people
--   link     also anyone with the share link (read-only), and the people
-- The people list is kept while a system is private, so turning sharing
-- back on brings the same people back; it only counts under people or link.
--
-- link_comments: 1 lets anyone with the share link comment on the book.
-- Off by default: link visitors read comments but can't post.
ALTER TABLE brand_kits ADD COLUMN link_comments INTEGER NOT NULL DEFAULT 0;

-- Who a system is shared with by email. `email` is a lowercase address or
-- "@domain" (lib/access-list.ts rules: no open webmail domains). Viewers
-- open the book and comment; editors also change the system through the
-- API, the MCP tools and the CLI. Removing a row ends access at once: every
-- request reads this table. Rows go with their system (brand-store.ts
-- deleteSystem / deleteOwnerKits).
CREATE TABLE design_system_people (
  system_id TEXT NOT NULL,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (system_id, email)
);
CREATE INDEX design_system_people_email ON design_system_people (email);

-- Comments on a brand book: threads (parent_id NULL) and their replies, in
-- one table. A thread points at a section of the book and, optionally, one
-- named thing in it (a colour, a type style, a component, a logo):
-- anchor_section / anchor_name. Authors are an aired account (user id) or,
-- on a book shared by link with comments on, a visitor with a name and an
-- email (shown only to the system's owner and editors).
--   reply_count, last_activity_at  kept on the thread row
--   resolved_at, resolved_by       set on the thread row only
CREATE TABLE design_system_comments (
  id TEXT PRIMARY KEY,
  system_id TEXT NOT NULL,
  parent_id TEXT,
  anchor_section TEXT NOT NULL DEFAULT 'overview',
  anchor_name TEXT,
  author_user_id INTEGER,
  author_name TEXT,
  author_email TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by INTEGER,
  reply_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER NOT NULL
);
CREATE INDEX design_system_comments_system ON design_system_comments (system_id, parent_id, created_at);
CREATE INDEX design_system_comments_parent ON design_system_comments (parent_id) WHERE parent_id IS NOT NULL;

-- Brand book views per system per UTC day (YYYY-MM-DD). The owner's own
-- views (and a team's members') aren't counted. The dashboard shows the
-- last 30 days; rows older than 90 days are pruned (pruneDesignSystemViews).
CREATE TABLE design_system_views (
  system_id TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (system_id, day)
);
