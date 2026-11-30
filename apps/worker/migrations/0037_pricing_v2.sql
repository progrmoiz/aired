-- Pricing v2 (1 Dec 2026): the Team waitlist and Founding Pro places.
--
-- team_waitlist: one row per email that asked to hear when Team opens
-- (POST /api/billing/team-waitlist, lib/team-waitlist.ts). The email is
-- stored trimmed and lowercased; domain is its part after the @, kept so the
-- admin count can tell how many companies (not free-mail addresses) asked.
-- user_id is set when the person was signed in; the row is deleted with that
-- account, and with any account whose email matches. Nothing else: no IP, no
-- user agent.
CREATE TABLE team_waitlist (
  email TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  user_id INTEGER,
  -- How many editors they expect, when they said (1 to 1000).
  editors INTEGER,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX team_waitlist_user ON team_waitlist (user_id);
CREATE INDEX team_waitlist_created ON team_waitlist (created_at);

-- founding_pro: Founding Pro places (lib/founding.ts). A row is written when
-- an account starts a founding checkout (held_at: the place is held while that
-- Stripe Checkout can still be paid, an hour) and marked claimed_at when the
-- checkout completes with the founding coupon. Claimed rows plus live holds
-- are the places taken, capped at 50. Deleted with the account.
CREATE TABLE founding_pro (
  user_id INTEGER PRIMARY KEY,
  held_at INTEGER NOT NULL,
  claimed_at INTEGER,
  checkout_id TEXT
);
