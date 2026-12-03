-- The "Show the aired badge" choice for paid accounts (lib/badge-pref.ts), the
-- link tag a new account came with (lib/ref-tag.ts), and opens through tagged
-- links as daily totals with nothing about the visitor (lib/ref-store.ts).
--
-- Additive. Code that reads or writes these copes with them missing.
ALTER TABLE users ADD COLUMN show_badge INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN signup_source TEXT;

CREATE TABLE ref_visits (
  -- UTC day, YYYY-MM-DD.
  day TEXT NOT NULL,
  tag TEXT NOT NULL,
  page_id TEXT NOT NULL,
  visits INTEGER NOT NULL,
  PRIMARY KEY (day, tag, page_id)
) WITHOUT ROWID;
