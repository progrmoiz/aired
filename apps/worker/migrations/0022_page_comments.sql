-- Comments on a page (lib/comments-store.ts, routes/comments.ts): threads
-- people leave from the viewer's comment panel, which the owner and their
-- agents read, answer and resolve (the API, MCP list_comments /
-- reply_comment / resolve_comment, `aired comments`, the dashboard).
--
-- pages.allow_comments: 1 when the owner turned comments on, 0 (the
-- default) when they're off. On the row because every KV cache record is
-- rebuilt from it (metadataFromRow), like allow_pdf. Only pages in an
-- account take comments.
ALTER TABLE pages ADD COLUMN allow_comments INTEGER NOT NULL DEFAULT 0;

-- One row per thread: its first comment, where it points, and whether it's
-- resolved.
--   owner_id: the page's owner when it was written, so account deletion
--     removes every comment on the account's pages in one statement.
--   anchor_slide: the deck slide (1-based) it was left on, or NULL.
--   anchor_quote: the text the commenter had selected, or NULL.
--   author_user_id: the signed-in author (the owner, or an agent with their
--     key). NULL for a viewer, who gives author_name and author_email
--     instead. The email is only ever shown to the owner.
--   resolved_at / resolved_by: unix ms and the user who resolved it; both
--     NULL while it's open.
--   reply_count, last_activity_at: kept here so lists need no join.
CREATE TABLE comment_threads (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  anchor_slide INTEGER,
  anchor_quote TEXT,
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

-- A page's threads, newest first; open ones on their own for counts.
CREATE INDEX comment_threads_page ON comment_threads (page_id, created_at DESC, id DESC);
CREATE INDEX comment_threads_open ON comment_threads (page_id) WHERE resolved_at IS NULL;
CREATE INDEX comment_threads_owner ON comment_threads (owner_id);

-- Replies, oldest first under their thread. Same author rules as a thread.
CREATE TABLE comment_replies (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  author_user_id INTEGER,
  author_name TEXT,
  author_email TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX comment_replies_thread ON comment_replies (thread_id, created_at, id);
CREATE INDEX comment_replies_page ON comment_replies (page_id);
CREATE INDEX comment_replies_owner ON comment_replies (owner_id);
