-- Where each page was published from (lib/publish-source.ts): the tool
-- (home, viewer, guide, cli, mcp-remote, mcp-stdio, connector, http) and the
-- OS family (mac, windows, linux, ios, android, other). Written once when
-- the page is made. The raw User-Agent is never stored. NULL: before this.
ALTER TABLE pages ADD COLUMN source TEXT;
ALTER TABLE pages ADD COLUMN os TEXT;

-- A link-preview screenshot put off (lib/og-render.ts): an update that lands
-- within a minute of the page's last render waits until due_at (Unix ms),
-- and the five-minute cron draws the latest version then. NULL: none waiting.
ALTER TABLE page_shots ADD COLUMN due_at INTEGER;
CREATE INDEX idx_page_shots_due ON page_shots (due_at) WHERE due_at IS NOT NULL;
