-- Turn outcomes per session and UTC day, so analytics can chart error rates
-- and the spend failed turns cost. A turn is booked on the day it finished.
-- The Session Durable Object restates a session's rows with its index metrics,
-- from its own message history, so a session's history fills in the next time
-- one of its turns settles; there is no backfill.
ALTER TABLE session_usage_daily ADD COLUMN turns INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0);
ALTER TABLE session_usage_daily ADD COLUMN failed_turns INTEGER NOT NULL DEFAULT 0
  CHECK (failed_turns >= 0);
ALTER TABLE session_usage_daily ADD COLUMN failed_cost_usd REAL NOT NULL DEFAULT 0
  CHECK (failed_cost_usd >= 0);

-- Each failed turn, for failure reasons and the recent failures list.
-- reason is the first line of the turn's error, trimmed and capped in length.
CREATE TABLE session_failed_turns (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  failed_at  INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  cost_usd   REAL NOT NULL CHECK (cost_usd >= 0),
  PRIMARY KEY (session_id, message_id),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX idx_session_failed_turns_failed_at
  ON session_failed_turns(failed_at DESC, session_id);
