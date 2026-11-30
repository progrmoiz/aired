-- The public gallery and hearts (lib/gallery.ts, routes/gallery.ts). Opt-in
-- only: a page is listed at /gallery and /trending, and indexed by search
-- engines, only while its signed-in owner has switched "Show in gallery" on
-- and it has no PIN, no list of people and no view limit. Additive only.

-- One row per page that was ever switched on.
--   owner_id     the owner who switched it on. A page that changes hands
--                (transfer, account deletion) no longer matches pages.owner_id
--                and drops out until its new owner switches it on.
--   on_at        unix ms the current run started. New entries show only
--                after GALLERY_WAIT_MS from this AND GALLERY_MIN_NETWORKS
--                networks opened it since (gallery_seen), to slow spam, and
--                /gallery sorts by it. Switched back on within
--                GALLERY_RESUME_MS it stays; after that it starts again.
--   off_at       unix ms it was switched off; NULL while on.
--   listed_at    unix ms it earned its place in this run (wait and visitors);
--                kept on a resume, cleared by a new run or a new owner.
--   hidden_at    unix ms an operator hid it, or reports did (hidden_by:
--                'admin' or 'reports'). The owner can't undo either.
--   reviewed_at  unix ms an operator last looked and kept it listed: it skips
--                the wait while the page is unchanged since (pages.updated_at),
--                only reports after this count towards hiding, and it then
--                takes twice as many. Cleared by a new run or a new owner.
--   hearts       how many hearts it has (page_reactions rows), kept with them.
CREATE TABLE gallery_pages (
  page_id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  on_at INTEGER NOT NULL,
  off_at INTEGER,
  listed_at INTEGER,
  hidden_at INTEGER,
  hidden_by TEXT,
  reviewed_at INTEGER,
  hearts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX gallery_pages_listed ON gallery_pages (on_at DESC) WHERE off_at IS NULL AND hidden_at IS NULL;
CREATE INDEX gallery_pages_owner ON gallery_pages (owner_id);

-- One heart per viewer network per page. who: an HMAC of the page id and the
-- viewer's network (lib/visitor-key.ts keyedHash, the IPv4 address or IPv6
-- /64), keyed by the server secret: never the address, and the same network
-- gets a different value on every page, so rows can't be joined across pages.
CREATE TABLE page_reactions (
  page_id TEXT NOT NULL,
  who TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, who)
) WITHOUT ROWID;

-- Reports from the gallery's Report button, one per network per page (who as
-- above, with its own purpose). REPORTS_TO_HIDE of them since the last review
-- hide the page until an operator looks.
CREATE TABLE gallery_reports (
  page_id TEXT NOT NULL,
  who TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (page_id, who)
) WITHOUT ROWID;
CREATE INDEX gallery_reports_recent ON gallery_reports (created_at DESC);

-- The networks that opened a switched-on entry, one row per network per page
-- (who: a keyed hash of the page and the network, an IPv4 address or an IPv6
-- /48, so one tunnel's many /64s count once). created_at: first seen, for the
-- GALLERY_MIN_NETWORKS a new entry needs; seen_day: the last day (unix ms /
-- 86400000) it was seen, for trending. Pruned by housekeeping.
CREATE TABLE gallery_seen (
  page_id TEXT NOT NULL,
  who TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_day INTEGER NOT NULL,
  PRIMARY KEY (page_id, who)
) WITHOUT ROWID;
CREATE INDEX gallery_seen_created ON gallery_seen (created_at);
