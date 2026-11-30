-- Pricing v2 (1 Dec 2026): the Team waitlist and Founding Pro places.
--
-- team_waitlist: one row per inbox that asked to hear when Team opens
-- (POST /api/billing/team-waitlist, lib/team-waitlist.ts). email_key is the
-- dedupe key (lib/email-key.ts: lowercased, +tag dropped, Gmail dots
-- dropped); email is the address as typed (normalised), to write to; domain
-- is its part after the @, for the admin count and the per-domain daily cap.
-- user_id is set only when the address is the signed-in account's own email
-- (so it's confirmed); added_by is the account signed in when the row was
-- added. The row is deleted with either account, with any account whose
-- email has this key, when Team launches, or after 12 months (housekeeping).
-- No IP, no user agent.
CREATE TABLE team_waitlist (
  email_key TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  domain TEXT NOT NULL,
  user_id INTEGER,
  added_by INTEGER,
  -- How many editors they expect, when they said (1 to 1000).
  editors INTEGER,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX team_waitlist_user ON team_waitlist (user_id);
CREATE INDEX team_waitlist_added_by ON team_waitlist (added_by);
CREATE INDEX team_waitlist_created ON team_waitlist (created_at);
CREATE INDEX team_waitlist_domain ON team_waitlist (domain, created_at);

-- founding_pro: Founding Pro places (lib/founding.ts), one per email key
-- (email_hash: SHA-256 of the account email's key, lib/email-key.ts), so one
-- inbox gets one place however many accounts it makes. A row is written when
-- an account explicitly starts a founding checkout (held_at: the place is held
-- while that Stripe Checkout can be paid; holds: how many times this account
-- started one, capped) and marked claimed_at when the checkout completes.
-- Claimed rows plus live holds are the places taken, capped at 50. On account
-- deletion an unclaimed row is deleted; a claimed one keeps only the hash and
-- the dates (user_id set to NULL), so the place stays counted and the same
-- inbox can't claim a second one.
CREATE TABLE founding_pro (
  email_hash TEXT PRIMARY KEY,
  user_id INTEGER UNIQUE,
  held_at INTEGER NOT NULL,
  holds INTEGER NOT NULL DEFAULT 1,
  claimed_at INTEGER,
  checkout_id TEXT
);
