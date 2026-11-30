-- Design systems (lib/design-system.ts, lib/brand-store.ts,
-- routes/design-systems.ts): the brand kit (0032) grown into several named
-- systems per account, one of them the default, each a small brand book.
--
-- Each brand_kits row is now a design system. New columns:
--   slug         the system's short name in URLs, the CLI and publish
--                (`--brand acme`); unique per owner
--   readme       the brand book, Markdown, or NULL for none yet
--   components   JSON list of component snippets (sanitised on write)
--   share        'private' (owner only) or 'link' (anyone with the book link)
--   share_token  the random part of the shared book link (/ds/<token>), set
--                only while share = 'link'; a new one each time it's shared
--   source       JSON: where an imported system came from (url, file kind)
-- tokens keeps its column: a system's tokens JSON has `v: 2`; a brand kit's
-- settings from before (no `v`) still read as a one-theme system, so the
-- existing kits need no rewrite here and lose nothing.
--
-- Existing kits become each account's default system (is_default stays 1)
-- with a slug from their name. Each owner had at most one kit, so the slug
-- can't collide; names that don't make a clean slug get "brand".
ALTER TABLE brand_kits ADD COLUMN slug TEXT;
ALTER TABLE brand_kits ADD COLUMN readme TEXT;
ALTER TABLE brand_kits ADD COLUMN components TEXT;
ALTER TABLE brand_kits ADD COLUMN share TEXT NOT NULL DEFAULT 'private';
ALTER TABLE brand_kits ADD COLUMN share_token TEXT;
ALTER TABLE brand_kits ADD COLUMN source TEXT;

UPDATE brand_kits SET slug = trim(substr(
  replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(lower(trim(name)),
    ' ', '-'), '_', '-'), '.', '-'), '/', '-'), '&', 'and'), '''', ''), '(', ''), ')', ''), ',', ''), '--', '-'),
  1, 40), '-');
UPDATE brand_kits SET slug = 'brand'
  WHERE slug IS NULL OR slug = '' OR slug GLOB '*[^a-z0-9-]*'
     OR slug IN ('default', 'none', 'import', 'new', 'fonts', 'preview', 'true', 'false', 'all');

CREATE UNIQUE INDEX brand_kits_owner_slug ON brand_kits (owner_id, slug) WHERE owner_id IS NOT NULL;
CREATE UNIQUE INDEX brand_kits_workspace_slug ON brand_kits (workspace_id, slug) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX brand_kits_share_token ON brand_kits (share_token) WHERE share_token IS NOT NULL;

-- An owner's choice about defaults. No row (or no_default = 0): a system is
-- the default if one is marked, else agents ask which to use. no_default = 1:
-- the owner chose "no default", so nothing is applied unless named.
CREATE TABLE design_system_prefs (
  owner_id INTEGER,
  workspace_id TEXT,
  no_default INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
);
CREATE UNIQUE INDEX design_system_prefs_owner ON design_system_prefs (owner_id) WHERE owner_id IS NOT NULL;
CREATE UNIQUE INDEX design_system_prefs_workspace ON design_system_prefs (workspace_id) WHERE workspace_id IS NOT NULL;
