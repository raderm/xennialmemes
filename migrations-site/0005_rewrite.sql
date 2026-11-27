-- Proposed rewrites of a meme's title and description in the site voice
-- (src/voice.js), reviewed at /admin/rewrites before they replace anything.
--   proposed  waiting for review
--   applied   accepted; xm_post now holds this text
--   skipped   rejected in review; never proposed again
--   manual    edited by hand with the Edit button; the rewrite tool leaves it alone
--   failed    Claude couldn't write one (error says why); retried from the review page
CREATE TABLE IF NOT EXISTS xm_rewrite (
  post_id     INTEGER PRIMARY KEY,
  status      TEXT NOT NULL,
  title       TEXT,
  description TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  decided_at  TEXT
);
CREATE INDEX IF NOT EXISTS xm_rewrite_status ON xm_rewrite (status, post_id);
