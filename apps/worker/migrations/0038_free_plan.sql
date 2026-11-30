-- Free plan v2 (lib/free-limits.ts). Additive only.
--
-- released_at: unix ms the page's owner deleted their account and the page
-- was released (routes/me.ts account deletion). Such a page stays published
-- as it was, but once it expires it's never restored with its token or
-- claimed back (the restore window is for pages published without an
-- account). Null for every other page.
ALTER TABLE pages ADD COLUMN released_at INTEGER;
