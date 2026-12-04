-- A real file store per design system (lib/ds-files.ts, routes/design-files.ts):
-- assets in groups, uploaded fonts, an uploaded cover and extra brand-book
-- sections. The bytes live in R2 under ds/<system id>/..., each under a key
-- made from its SHA-256 and never reused, so a later version history can
-- point at old keys. One row per file.
--
--   path        relative, '/'-separated: assets/<Group>/<file>, fonts/<file>,
--               sections/<slug>.md or cover.<ext> (checked in lib/ds-files.ts)
--   kind        asset | font | cover | section, from the path
--   group_name  an asset's group (the first folder under assets/), else NULL
--   type        the media type read from the file's first bytes, never the
--               name; what the file is served as
--   crc32       the ZIP checksum, so an export can stream the file from R2
--   meta        JSON: a font's family, weight and style; an image's size; a
--               section's title
--   position    a section's place in the brand book's menu
--
-- owner_id / workspace_id: the system's owner, an account or a team
-- workspace (as brand_kits holds it; lib/kit-owner.ts). Exactly one is set.
--
-- Additive. Code that reads these copes with them missing.
CREATE TABLE design_system_files (
  system_id TEXT NOT NULL,
  owner_id INTEGER,
  workspace_id TEXT,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('asset', 'font', 'cover', 'section')),
  group_name TEXT,
  size INTEGER NOT NULL,
  type TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  crc32 INTEGER NOT NULL,
  meta TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  created_by INTEGER,
  PRIMARY KEY (system_id, path),
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
) WITHOUT ROWID;
-- Two paths that differ only in case would overwrite each other on a Mac or
-- Windows disk after an export: one of them is refused.
CREATE UNIQUE INDEX design_system_files_path_nocase ON design_system_files (system_id, lower(path));
CREATE INDEX design_system_files_owner ON design_system_files (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX design_system_files_workspace ON design_system_files (workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX design_system_files_key ON design_system_files (r2_key);

-- Asset groups' settings, in order: the tile size the book draws them at
-- (l, m, s, xs) and an optional README (usage notes). A group with files but
-- no row here is drawn after these, at m.
CREATE TABLE design_system_asset_groups (
  system_id TEXT NOT NULL,
  owner_id INTEGER,
  workspace_id TEXT,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  tile TEXT NOT NULL DEFAULT 'm' CHECK (tile IN ('l', 'm', 's', 'xs')),
  readme TEXT,
  PRIMARY KEY (system_id, name),
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
) WITHOUT ROWID;
CREATE INDEX design_system_asset_groups_owner ON design_system_asset_groups (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX design_system_asset_groups_workspace ON design_system_asset_groups (workspace_id) WHERE workspace_id IS NOT NULL;
