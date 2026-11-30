-- Page ownership transfers (lib/transfer.ts, routes/transfers.ts) and custom
-- thumbnails (lib/thumbnail.ts, routes/thumbnail.ts). Additive only.

-- An offer to hand pages to another aired account. Addressed to an email
-- address, not an account: aired never looks up whether the address has an
-- account when the offer is made, so the answer can't say. Nothing moves
-- until someone signed in with that verified address accepts.
--   from_owner   the account offering (the pages' owner when it was made).
--   to_email     the address it was sent to, lower-cased.
--   token_hash   SHA-256 (hex) of the one-use offer code in the email link.
--   status       pending, accepted, declined, cancelled or failed. A pending
--                offer past expires_at is expired (computed, never stored).
--   to_user_id   the account that accepted it.
--   nonce        written by the accept that won, so the rest of its batch
--                only moves pages when that statement did.
--   decided_at   unix ms it was accepted, declined or cancelled.
--   accept_after unix ms before which it can't be accepted: 24 hours after an
--                offer made outside the website (an API key, the CLI, an MCP
--                app), so the owner, who is emailed, can cancel one they didn't
--                make. 0 for offers made on the website.
-- Offers go with the offering account (lib/billing/forget.ts). Decided and
-- expired offers are removed after 30 days (housekeeping).
CREATE TABLE page_transfers (
  id TEXT PRIMARY KEY,
  from_owner INTEGER NOT NULL,
  to_email TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  to_user_id INTEGER,
  nonce TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  accept_after INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX page_transfers_token ON page_transfers (token_hash);
CREATE INDEX page_transfers_owner ON page_transfers (from_owner, created_at DESC);
CREATE INDEX page_transfers_email ON page_transfers (to_email, created_at);
CREATE INDEX page_transfers_expires ON page_transfers (expires_at) WHERE status = 'pending';

-- The pages in an offer, with the title they had when it was made (for the
-- email and the recipient's view). moved: 1 once the accept moved it.
CREATE TABLE page_transfer_items (
  transfer_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  title TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  moved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (transfer_id, page_id)
) WITHOUT ROWID;
CREATE INDEX page_transfer_items_page ON page_transfer_items (page_id);

-- A page's custom thumbnail (lib/thumbnail.ts), as JSON, or NULL for the
-- automatic screenshot:
--   {"v":"<12 chars>","kind":"upload","type":"image/png"}   an uploaded image,
--     stored at pages/<id>/thumb (checked by its bytes, metadata stripped)
--   {"v":"<12 chars>","kind":"moment","scroll":<px>,"slide":<n>|null}
--     the screenshotter's shot taken at that scroll position or slide
-- Copied into the KV record (metadataFromRow) so /og/:id and the viewer's
-- og:image need no extra read. The same link-preview rules apply: a page
-- with a PIN, a list of people or a view limit still shows the title card.
ALTER TABLE pages ADD COLUMN thumb TEXT;
