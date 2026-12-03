-- The "Show the aired badge" choice for paid accounts (lib/badge-pref.ts), the
-- link tag a new account came with (lib/ref-tag.ts), and opens through tagged
-- links as daily totals with nothing about the visitor (lib/ref-store.ts).
--
-- Additive. Code that reads or writes these copes with them missing.
ALTER TABLE users ADD COLUMN show_badge INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN signup_source TEXT;

-- The tags we made (scripts/sources.mjs --add). A link's tag that isn't here is ignored.
CREATE TABLE ref_tags (
  tag TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT INTO ref_tags (tag, created_at) VALUES ('badge', '2026-12-03'), ('embed', '2026-12-03');

CREATE TABLE ref_visits (
  -- UTC day, YYYY-MM-DD.
  day TEXT NOT NULL,
  tag TEXT NOT NULL,
  visits INTEGER NOT NULL,
  PRIMARY KEY (day, tag)
) WITHOUT ROWID;
