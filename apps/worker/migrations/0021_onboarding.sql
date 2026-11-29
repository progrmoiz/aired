-- The dashboard's one-time "How do you make pages?" question
-- (lib/onboarding.ts). Additive: two nullable columns on users.
--
-- onboarding: the answer, one of chat | agent | paste | skip. NULL means the
-- account was never asked, so the dashboard asks once (when it has no pages
-- yet). onboarding_at: when it was answered, unix ms.
ALTER TABLE users ADD COLUMN onboarding TEXT;
ALTER TABLE users ADD COLUMN onboarding_at INTEGER;
