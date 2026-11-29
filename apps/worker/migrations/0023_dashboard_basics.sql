-- Dashboard library basics (lib/library-store.ts): pins, "Shared with you"
-- and the "Has form" filter. Additive only.

-- Pages an owner pinned to the top of their dashboard. Per owner, so a page
-- that changes owner (a claim, account deletion) isn't pinned for anyone
-- else: the list only shows pins whose page the owner still holds.
-- Unix ms. Deleted with the page and with the account.
CREATE TABLE page_pins (
  owner_id INTEGER NOT NULL,
  page_id TEXT NOT NULL,
  pinned_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, page_id)
) WITHOUT ROWID;
CREATE INDEX page_pins_page ON page_pins (page_id);

-- "Shared with you": the pages whose "only these people" list
-- (0017_page_access.sql) names a signed-in person's verified email or its
-- domain. The primary key starts with page_id, so a lookup by entry needs
-- its own index.
CREATE INDEX page_access_entry ON page_access (entry, page_id);

-- Pages whose HTML uses the data layer (aired.collect / aired.data), set on
-- every publish and update (lib/page-write.ts). Pages published before this
-- have no row; the dashboard then goes by whether they have responses.
CREATE TABLE page_forms (
  page_id TEXT PRIMARY KEY,
  has_form INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
