-- Projects someone made on purpose (dashboard "New project", `aired projects
-- new`, POST /api/me/projects), so a project can exist before it has pages.
-- Pages still carry their project by name (pages.project); a project is on
-- the dashboard when a live page has its name or it has a row here. Names are
-- unique per owner whatever their case: "Client work" and "client work" are
-- one project (lib/library-store.ts canonicalProject). owner_id is a person's
-- id, or -workspaceId for a team workspace's projects.
CREATE TABLE projects (
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, name)
);
