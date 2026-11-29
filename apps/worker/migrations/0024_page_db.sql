-- The page data API (lib/db-store.ts, lib/page-data-write.ts): collections
-- a published page reads and writes with aired.db under rules its owner
-- set, and named datasets server code writes for aired.data.get(name).
--
-- Only pages with an owner have either. owner_id is copied onto every row
-- so account deletion removes them in one statement, and housekeeping
-- drops rows whose page changed hands.

-- One row per page whose owner turned the database on.
--   rules: JSON, { "<path>": { "read": ..., "write": ... } } (lib/db-rules.ts).
--     A page with no row here has no database.
--   rows, bytes: what the page's collections hold now, so a write checks
--     the plan's caps against one row instead of counting.
--   version: goes up by one on every write, so a polling tab can ask
--     "anything new since N?" with one small read.
CREATE TABLE page_db (
  page_id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  rules TEXT NOT NULL,
  rows INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX page_db_owner ON page_db (owner_id);

-- One row per document.
--   collection: the collection's path ("tasks", "votes", "me/checklist").
--   doc_id: unique in its collection. For a "{viewer}" collection it is
--     the author's viewer id; under me/ every viewer has their own rows.
--   author: the viewer id (lib/viewer-identity.ts) of whoever wrote it
--     first, or "owner" for the owner's own writes. Per page: the same
--     person has a different id on every page.
--   author_kind: anonymous, email, aired or owner.
--   author_name, author_email: only for viewers who are known to the
--     page (an "only these people" email, or an aired account the viewer
--     chose to show). Never sent to other viewers; the owner sees them.
--   author_user_id: the aired account behind an aired-kind author, so
--     deleting that account can blank their name and email here. NULL for
--     every other kind. Never sent to anyone.
--   editor, editor_kind, editor_name, editor_email, editor_user_id: whoever
--     wrote the row last (the author until someone else changes it), shown
--     the same way as the author.
--   net: the author's network, hashed (as rate limits hash it), for the
--     per-network row quota. Never sent to anyone.
--   private: 1 when the row was written under a "private": true rule. It
--     stays 1 whatever the rules say later, so turning private off can't
--     show the owner rows written while it was on.
--   data: the document as JSON, checked by lib/collect-validate.ts.
CREATE TABLE page_db_rows (
  page_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  author TEXT NOT NULL,
  author_kind TEXT NOT NULL,
  author_name TEXT,
  author_email TEXT,
  author_user_id INTEGER,
  editor TEXT NOT NULL,
  editor_kind TEXT NOT NULL,
  editor_name TEXT,
  editor_email TEXT,
  editor_user_id INTEGER,
  net TEXT,
  private INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, collection, doc_id)
);

-- A viewer's own rows (self rules, me/ collections).
CREATE INDEX page_db_rows_author ON page_db_rows (page_id, collection, author);
-- Lists in creation order.
CREATE INDEX page_db_rows_created ON page_db_rows (page_id, collection, created_at, doc_id);
-- Account deletion: the owner's pages, and rows an aired viewer wrote elsewhere.
CREATE INDEX page_db_rows_owner ON page_db_rows (owner_id);
CREATE INDEX page_db_rows_author_user ON page_db_rows (author_user_id) WHERE author_user_id IS NOT NULL;
CREATE INDEX page_db_rows_editor_user ON page_db_rows (editor_user_id) WHERE editor_user_id IS NOT NULL;
-- Row quotas per viewer and per network on one page.
CREATE INDEX page_db_rows_page_author ON page_db_rows (page_id, author);
CREATE INDEX page_db_rows_page_net ON page_db_rows (page_id, net) WHERE net IS NOT NULL;

-- Named datasets (lib/page-data-write.ts writePageData), for
-- aired.data.get(name) and aired.data.subscribe(name, fn). Written by
-- server code (data sources), never by the page.
--   data: the JSON value; rows: its length when it's an array, else NULL.
--   meta: small free-form JSON (source, fetched_at, columns) or NULL.
CREATE TABLE page_datasets (
  page_id TEXT NOT NULL,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  data TEXT NOT NULL,
  size INTEGER NOT NULL,
  rows INTEGER,
  meta TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, name)
);

CREATE INDEX page_datasets_owner ON page_datasets (owner_id);
