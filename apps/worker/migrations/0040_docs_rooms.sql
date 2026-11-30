-- PDF documents (lib/documents.ts, routes/documents.ts) and data rooms
-- (lib/rooms.ts, routes/rooms.ts). New tables only.

-- A page that is an uploaded PDF. The page itself is an ordinary page whose
-- HTML is aired's document viewer; the original file is in R2 at
-- pages/<id>/file.pdf. This row says the page is a document and is what
-- the viewer checks before it hands out a link to the file, so HTML that
-- only looks like the viewer gets nothing.
--   owner_id  who stored the file (for account deletion); a page that
--             changes hands stays a document, so nothing decides on it.
--   bytes     size of the PDF.
--   pages     page count the upload's quick scan found, or NULL when it
--             couldn't tell (the viewer counts them with pdf.js).
--   name      the uploaded file's name, cleaned, for the download.
-- Goes with the page (lib/page-write.ts deletePage, housekeeping).
CREATE TABLE page_files (
  page_id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'pdf',
  bytes INTEGER NOT NULL,
  pages INTEGER,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX page_files_owner ON page_files (owner_id);

-- A data room: a named set of one owner's pages behind one link and one
-- access rule.
--   access    'public', 'pin' (pin_hash set), 'email' (anyone, after a
--             code sent to their address) or 'people' (only room_people,
--             after a code).
--   allow_download  0: no downloads inside the room, whatever an item allows.
--   gate_v    bumped whenever the PIN, mode or list changes, so every room
--             token and cookie from before stops working.
CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  access TEXT NOT NULL DEFAULT 'public',
  pin_hash TEXT,
  allow_download INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  gate_v INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX rooms_owner ON rooms (owner_id, created_at DESC);

-- The room's index: pages in order. A page is checked against the room's
-- owner every time it's served, so a page that changed hands drops out.
CREATE TABLE room_items (
  room_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, page_id)
) WITHOUT ROWID;
CREATE INDEX room_items_page ON room_items (page_id);

-- The room's list for 'people': emails, and domains as '@domain'
-- (lib/access-list.ts entries).
CREATE TABLE room_people (
  room_id TEXT NOT NULL,
  entry TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, entry)
) WITHOUT ROWID;

-- What each visit to a room looked at: one row per room load and item.
--   visitor   'e:<email>' (a confirmed email) or '' (anonymous).
--   load_id   random per load of the room, so anonymous visits stay apart
--             and nothing follows anyone across loads.
--   ms        time the item was on screen in that load (cumulative, capped
--             at the time since the room was served).
-- Kept 90 days; goes with the room (housekeeping).
CREATE TABLE room_views (
  room_id TEXT NOT NULL,
  load_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  visitor TEXT NOT NULL,
  owner_id INTEGER NOT NULL,
  ms INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, load_id, page_id)
) WITHOUT ROWID;
CREATE INDEX room_views_room ON room_views (room_id, last_at);
CREATE INDEX room_views_time ON room_views (last_at);
CREATE INDEX room_views_owner ON room_views (owner_id);

-- Pages that open only through a data room: /p/<id> refuses anyone but the
-- owner unless they come through a live room that holds the page (a signed
-- item link). Set by default when a page goes into a room that isn't public,
-- kept when it leaves a room or the room is deleted (so taking a page out
-- never opens it up), and cleared only by the page's owner. The lock is the
-- page's: it stays when the page moves to another account (only the new owner
-- sees it until they unlock it) and goes with the page. owner_id is who locked it.
CREATE TABLE page_room_only (
  page_id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX page_room_only_owner ON page_room_only (owner_id);
