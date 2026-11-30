-- Installable pages (lib/app-install.ts, routes/app.ts). pages.installable:
-- 1, the default, when a public page in an account may be installed as an
-- app (a web app manifest, an app shell and a service worker that keeps an
-- offline copy); 0 when its owner turned "Installable as an app" off. PIN,
-- named-people, view-limited and anonymous pages are never installable,
-- whatever this says. On the row because every KV cache record is rebuilt
-- from it (metadataFromRow), like allow_embed.
ALTER TABLE pages ADD COLUMN installable INTEGER NOT NULL DEFAULT 1;
