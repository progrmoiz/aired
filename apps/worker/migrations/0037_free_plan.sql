-- Free plan v2 (lib/free-limits.ts). Additive only.
--
-- released_at: unix ms the page's owner deleted their account and the page
-- was released (routes/me.ts account deletion). Such a page stays published
-- as it was, but once it expires it's never restored with its token or
-- claimed back (the restore window is for pages published without an
-- account). Null for every other page.
ALTER TABLE pages ADD COLUMN released_at INTEGER;

-- Pages released before this column existed. Account deletion has always set
-- owner_id to NULL (so a deleted account leaves no dangling owner id to match
-- against users; and GitHub-era accounts can be live without a users row
-- until they next sign in, so "owner not in users" would mark live
-- accounts). The released pages that can be told apart are the ones that
-- were claimed into an account: claimed_at is set and the owner is gone,
-- which only an account deletion does. A page published while signed in and
-- then released looks like a page published without an account and stays
-- unmarked.
UPDATE pages SET released_at = updated_at WHERE owner_id IS NULL AND claimed_at IS NOT NULL AND released_at IS NULL;
