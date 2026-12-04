-- Live components (lib/design-components.ts, lib/design-components-store.ts,
-- routes/design-components.ts): a design system's React components, in the
-- shape of Claude's design systems, that run in previews and on real pages.
-- The snippet components stay in brand_kits.components (0034).
--
-- The files themselves are in R2, named by their content's SHA-256 under the
-- system's id, so a key never changes what it holds (a version history can
-- point at one later):
--   design/<system id>/components/<sha256>.js     bundle.js
--   design/<system id>/components/<sha256>.css    bundle.css
--   design/<system id>/components/<sha256>.d.ts   index.d.ts
--   design/<system id>/components/<sha256>.html   a component's preview.html
-- These tables keep which file is current and what's needed to list them.
--
-- One bundle per system:
--   namespace   what bundle.js assigns: window.<namespace> = {Button, …}
--   serve_key   random, unguessable: the path published pages load the
--               components from (/ds/<serve_key>/components.js), with no
--               cookie, whether or not the brand book is shared. Never the
--               system's id or share token.
--   js_* css_* dts_*  each file's SHA-256 (hex) and size, or NULL for none
CREATE TABLE design_system_bundles (
  system_id TEXT PRIMARY KEY,
  owner_id INTEGER,
  workspace_id TEXT,
  namespace TEXT NOT NULL,
  serve_key TEXT NOT NULL,
  js_hash TEXT,
  js_bytes INTEGER,
  css_hash TEXT,
  css_bytes INTEGER,
  dts_hash TEXT,
  dts_bytes INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
);
CREATE UNIQUE INDEX design_system_bundles_serve ON design_system_bundles (serve_key);
CREATE INDEX design_system_bundles_owner ON design_system_bundles (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX design_system_bundles_workspace ON design_system_bundles (workspace_id) WHERE workspace_id IS NOT NULL;

-- Each live component of a system (at most 200; lib/design-components.ts):
--   name      an ASCII JS identifier, as in window.<namespace>.<name>; unique
--             per system ignoring case (it's a folder name in the export)
--   position  display order
--   grp, height, subtitle  the preview card's @dsCard marker
--   readme    usage notes, Markdown (its first sentence is the summary)
--   preview_hash/_bytes  the preview.html in R2, or NULL for none
CREATE TABLE design_system_components (
  system_id TEXT NOT NULL,
  owner_id INTEGER,
  workspace_id TEXT,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  grp TEXT NOT NULL DEFAULT '',
  height INTEGER NOT NULL DEFAULT 120,
  subtitle TEXT NOT NULL DEFAULT '',
  readme TEXT,
  preview_hash TEXT,
  preview_bytes INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (system_id, name),
  CHECK ((owner_id IS NULL) <> (workspace_id IS NULL))
);
CREATE UNIQUE INDEX design_system_components_name ON design_system_components (system_id, lower(name));
CREATE INDEX design_system_components_owner ON design_system_components (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX design_system_components_workspace ON design_system_components (workspace_id) WHERE workspace_id IS NOT NULL;
