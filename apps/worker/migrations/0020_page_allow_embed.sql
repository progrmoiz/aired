-- Embeds (lib/embed.ts, GET /embed/:id and GET /api/oembed). pages.allow_embed:
-- 1, the default, when other sites may show the page in a frame while it's
-- public (no PIN, not "only these people", no view limit); 0 when its owner
-- turned "Allow embedding" off. On the row because every KV cache record is
-- rebuilt from it (metadataFromRow), like allow_pdf.
ALTER TABLE pages ADD COLUMN allow_embed INTEGER NOT NULL DEFAULT 1;
