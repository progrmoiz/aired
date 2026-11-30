-- Upgrade prompts ("see who opened it: Pro") and their funnel (lib/upgrade-prompts.ts).
--
-- upgrade_prompt_marks: one row per account, place, event and UTC day. It caps
-- each prompt at once a day per place, keeps a dismissed prompt quiet for a
-- week, and attributes a checkout or payment to the last prompt clicked within
-- 14 days. Only the account id: no email, IP, user agent or page. Kept 30 days,
-- and deleted with the account.
CREATE TABLE upgrade_prompt_marks (
  user_id INTEGER NOT NULL,
  -- publish, web_publish, opens, recipient_link, cli, direct
  place TEXT NOT NULL,
  -- shown, dismissed, clicked, alert_on, checkout, paid
  event TEXT NOT NULL,
  -- YYYY-MM-DD, UTC
  day TEXT NOT NULL,
  -- Unix milliseconds of the first time that day
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, place, event, day)
) WITHOUT ROWID;

CREATE INDEX upgrade_prompt_marks_day ON upgrade_prompt_marks (day);

-- upgrade_prompt_counts: the anonymous totals GET /api/admin/upgrade-funnel
-- reads. A signed-in account counts once per place, event and day; a click on
-- /go/pro from a browser that isn't signed in counts each time. No account id.
CREATE TABLE upgrade_prompt_counts (
  day TEXT NOT NULL,
  place TEXT NOT NULL,
  event TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, place, event)
) WITHOUT ROWID;
