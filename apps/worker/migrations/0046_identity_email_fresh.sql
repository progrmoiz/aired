-- When a sign-in last vouched for this identity's email (Unix ms), written by
-- lib/users.ts linkIdentity on every sign-in. Joining a team by its company
-- domain needs one in the last 30 days, not a verification from years ago
-- (lib/business-store.ts verifiedEmails). Rows from before stay NULL until
-- the person signs in again. Additive: one nullable column.
--
-- Deploy order: apply before the code that writes it (linkIdentity names
-- the column, so sign-in fails until this is applied).
ALTER TABLE identities ADD COLUMN email_verified_at INTEGER;
