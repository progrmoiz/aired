-- Brand kits (lib/brand-kit.ts, lib/brand-store.ts, routes/brand.ts): an
-- account's logo, colours, fonts, footer, radius and density, used by pages
-- its AI tools publish with `brand: true`.
--
-- Owned by an account now (owner_id); workspace_id is there for when
-- workspaces own kits, so a kit row belongs to exactly one of the two. One
-- default kit per owner (the partial unique indexes); more kits per owner
-- can come later without a schema change.
--
--   id          random, also the logo URLs' path (/brand/<id>/<variant>)
--   tokens      the settings as JSON: name, colors, fonts, footer, radius,
--               density (lib/brand-kit.ts BrandSettings), checked on write
--   logo_light  JSON LogoRef for the logo drawn on light backgrounds, or NULL;
--   logo_dark   the file itself is in R2 at brand/<id>/<variant>-<hash>.<ext>
-- Unix ms. Rows go with the owner's account (lib/billing/forget.ts) and their
-- logo files with them (routes/me.ts).
CREATE TABLE brand_kits (
  id TEXT PRIMARY KEY,
  owner_id INTEGER,
  workspace_id TEXT,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 1,
  tokens TEXT NOT NULL,
  logo_light TEXT,
  logo_dark TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
);
CREATE INDEX brand_kits_owner ON brand_kits (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX brand_kits_workspace ON brand_kits (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX brand_kits_owner_default ON brand_kits (owner_id) WHERE owner_id IS NOT NULL AND is_default = 1;
CREATE UNIQUE INDEX brand_kits_workspace_default ON brand_kits (workspace_id) WHERE workspace_id IS NOT NULL AND is_default = 1;
